// Reads the Authorize.net settlement download (xlsx/csv) and keeps only settled sales and credited refunds.
import * as XLSX from "xlsx";

export type Row = { order: string; type: "sale" | "refund"; amount: number; fileTax: number | null; fileFreight: number; txnId: string; customer: string; date?: string; depositNo?: string; receivedFrom?: string; prefix?: string; sezzle?: { fees: number; net: number; account: string }; reviewReason?: string };
export type Skipped = { txnId: string; order: string; status: string; amount: number; reason: string };
export type Settlement = { rows: Row[]; skipped: Skipped[]; problems: string[]; counts: Record<string, number>; source?: "sezzle" | "authorize" | "seemath"; sheets?: string[] };

const MON: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
/** "09-Sep-2026 06:23:52 PM PDT" -> "09/09/2026" */
function settleDate(v: unknown): string {
  const m = String(v || "").match(/(\d{1,2})-([A-Za-z]{3})[a-z]*-(\d{4})/);
  return m ? `${MON[m[2].toLowerCase()] || "01"}/${m[1].padStart(2, "0")}/${m[3]}` : "";
}

const num = (v: unknown) => {
  const x = Number(String(v ?? "").replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(x) ? Math.round(x * 100) / 100 : 0;
};

/** The team's output workbook ("main" sheet: Linked Transaction Number, File Amount ...). The order number, type, file amount and
 *  the file's tax ("Order Total Tax Amount") are used from it; QuickBooks figures are always read fresh. */
const isSezzleData = (d: Record<string, unknown>[]) => d.length > 0 && "Gross Payout Amount" in d[0];
function parseOutputSheet(data: Record<string, unknown>[]): Settlement {
  const rows: Row[] = [], problems: string[] = [], seen = new Set<string>();
  // Sezzle: the same order can appear on several tabs / rows. Identical copies are ignored; copies with different values are flagged.
  const bySez = new Map<string, { row: Row; sig: string; sheet: string; diffs: { sheet: string; sig: string }[] }>();
  let ignored = 0;
  for (const d of data) {
    const link = String(d["Linked Transaction Number"] || "").trim();
    const order = (link.match(/(\d+)\s*$/) || [])[1];
    if (!order) continue;
    const t = String(d["Linked Transaction Type"] || "").toLowerCase();
    const type: "sale" | "refund" = /refund|credit/.test(t) || /refund/i.test(link) ? "refund" : "sale";
    // Sezzle sheets: QuickBooks holds the gross payout (the order total); "File Amount" there is the payout after Sezzle's fees.
    const isSezzle = "Gross Payout Amount" in d;
    const amount = isSezzle ? num(d["Gross Payout Amount"] !== "" ? d["Gross Payout Amount"] : d["Line Amount"])
      : num(d["File Amount"] !== "" && d["File Amount"] != null ? d["File Amount"] : d["Line Amount"]);
    const k = `${type}:${order}:${amount}`;
    if (!isSezzle) {
      if (seen.has(k)) { problems.push(`Order ${order} appears more than once with the same ${type} amount (${amount.toFixed(2)}). Check the file.`); continue; }
      seen.add(k);
    }
    const row: Row = { order, type, amount: type === "refund" ? -Math.abs(amount) : amount, fileTax: isSezzle && String(d["Order Total Tax Amount"] ?? "").trim() === "" ? null : num(d["Order Total Tax Amount"]), fileFreight: 0, txnId: String(d["Deposit No"] || ""), customer: String(d["Received From"] || "").replace(/\s*\(.*\)\s*$/, ""),
      date: String(d["Date"] || d["Date1"] || ""), depositNo: String(d["Deposit No"] || ""), receivedFrom: String(d["Received From"] || ""),
      ...(isSezzle ? { sezzle: { fees: num(d["Total Fees"]), net: num(d["File Amount"]), account: String(d["Deposit To Account"] || "Sezzle Clearing Account") } } : {}) };
    if (!isSezzle) { rows.push(row); continue; }
    const sheet = String(d.__sheet || "");
    const sig = `gross ${row.amount.toFixed(2)}, tax ${row.fileTax === null ? "blank" : row.fileTax.toFixed(2)}, fees ${row.sezzle!.fees.toFixed(2)}, payout ${row.sezzle!.net.toFixed(2)}`;
    const gk = `${type}:${order}`, prev = bySez.get(gk);
    if (!prev) { bySez.set(gk, { row, sig, sheet, diffs: [] }); rows.push(row); continue; }
    if (prev.sig === sig) { ignored++; continue; }
    if (!prev.diffs.some((x) => x.sig === sig)) prev.diffs.push({ sheet, sig });
  }
  for (const g of bySez.values()) {
    if (!g.diffs.length) continue;
    const list = [`${g.sheet || "first copy"}: ${g.sig}`, ...g.diffs.map((x) => `${x.sheet || "other copy"}: ${x.sig}`)].join("  |  ");
    g.row.reviewReason = `The same order appears more than once in the Sezzle file with different values (${list}). Nothing was changed; decide which is right.`;
    problems.push(`Order ${g.row.order} (${g.row.type}) is in the file more than once with different values. It is flagged and will not be changed.`);
  }
  if (ignored) problems.unshift(`${ignored} repeated row(s) with identical values were ignored (one copy of each order is kept).`);
  return { rows, skipped: [], problems, counts: { "Rows in the output workbook": rows.length }, source: isSezzleData(data) ? "sezzle" : "authorize" };
}

export function parseSettlement(buf: ArrayBuffer): Settlement {
  const wb = XLSX.read(buf, { type: "array" });
  const sheetRows = (name: string) => {
    // the header row is the first row that holds the order-number column (some sheets start with an empty row)
    const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, defval: "", raw: false });
    const at = grid.findIndex((r) => r.some((c) => String(c).trim() === "Linked Transaction Number"));
    return XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[name], { defval: "", raw: false, ...(at > 0 ? { range: at } : {}) });
  };
  // output workbook: use its "main" sheet (or the first sheet that has the columns)
  for (const name of ["main", ...wb.SheetNames]) {
    if (!wb.Sheets[name]) continue;
    const r = sheetRows(name);
    if (r.length && "Linked Transaction Number" in r[0] && ("File Amount" in r[0] || "Line Amount" in r[0])) {
      if (!("Gross Payout Amount" in r[0])) return parseOutputSheet(r);
      // a Sezzle workbook: read EVERY tab that has the Sezzle columns (main sheet, day tabs, refunds ...).
      // The same order on several tabs is compared: identical copies are kept once, different values are flagged.
      const used: string[] = [];
      const all = wb.SheetNames.flatMap((n) => {
        const x = sheetRows(n);
        if (!x.length || !("Gross Payout Amount" in x[0]) || !("Linked Transaction Number" in x[0])) return [];
        used.push(n);
        return x.map((d) => ({ ...d, __sheet: n }));
      });
      const out = parseOutputSheet(all);
      out.sheets = used;
      out.counts = { ...out.counts, "Tabs read": used.length };
      return out;
    }
  }
  const data = sheetRows(wb.SheetNames[0]);
  const problems: string[] = [];
  if (!data.length) return { rows: [], skipped: [], problems: ["The file has no rows."], counts: {}, source: "authorize" };
  const need = ["Transaction ID", "Transaction Status", "Transaction Type", "Settlement Amount", "Invoice Number"];
  const missing = need.filter((h) => !(h in data[0]));
  if (missing.length) return { rows: [], skipped: [], problems: [`This does not look like an Authorize.net settlement download or the output workbook. Missing columns: ${missing.join(", ")}.`], counts: {} };

  const rows: Row[] = [], skipped: Skipped[] = [], counts: Record<string, number> = {};
  const seen = new Map<string, number>();
  for (const d of data) {
    const txnId = String(d["Transaction ID"] || "").trim();
    if (!txnId) continue;
    const status = String(d["Transaction Status"] || "").trim();
    counts[status] = (counts[status] || 0) + 1;
    const order = String(d["Invoice Number"] || "").trim();
    const amount = num(d["Settlement Amount"]);
    const sale = status === "Settled Successfully";
    const refund = status === "Credited";
    if (!sale && !refund) { skipped.push({ txnId, order, status, amount, reason: `${status || "No status"}: not settled` }); continue; }
    if (!/^\d+$/.test(order)) { skipped.push({ txnId, order, status, amount, reason: "No valid order number in Invoice Number" }); continue; }
    const type = refund ? "refund" : "sale";
    const key = `${type}:${order}:${amount}`;
    if (seen.has(key)) { problems.push(`Order ${order} appears more than once with the same ${type} amount (${amount.toFixed(2)}). Check the file.`); continue; }
    seen.set(key, 1);
    rows.push({
      order, type, amount, txnId, fileTax: num(d["L2 - Tax"]), fileFreight: num(d["L2 - Freight"]),
      customer: [d["Customer First Name"], d["Customer Last Name"]].filter(Boolean).join(" "),
      ...(() => {
        const date = settleDate(d["Settlement Date/Time"]);
        const name = [d["Customer First Name"], d["Customer Last Name"]].filter(Boolean).join(" ");
        const email = String(d["Email"] || "").trim();
        return { date, depositNo: date ? "AN" + date.slice(0, 2) + date.slice(3, 5) : "", receivedFrom: name + (email ? ` (${email})` : "") };
      })(),
    });
  }
  return { rows, skipped, problems, counts, source: "authorize" };
}

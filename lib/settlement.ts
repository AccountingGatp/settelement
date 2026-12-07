// Reads the Authorize.net settlement download (xlsx/csv) and keeps only settled sales and credited refunds.
import * as XLSX from "xlsx";

export type Row = { order: string; type: "sale" | "refund"; amount: number; fileTax: number | null; fileFreight: number; txnId: string; customer: string; date?: string; depositNo?: string; receivedFrom?: string; prefix?: string; sezzle?: { fees: number; net: number; account: string } };
export type Skipped = { txnId: string; order: string; status: string; amount: number; reason: string };
export type Settlement = { rows: Row[]; skipped: Skipped[]; problems: string[]; counts: Record<string, number> };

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
function parseOutputSheet(data: Record<string, unknown>[]): Settlement {
  const rows: Row[] = [], problems: string[] = [], seen = new Set<string>();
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
    if (seen.has(k)) { problems.push(`Order ${order} appears more than once with the same ${type} amount (${amount.toFixed(2)}). Check the file.`); continue; }
    seen.add(k);
    rows.push({ order, type, amount: type === "refund" ? -Math.abs(amount) : amount, fileTax: isSezzle && String(d["Order Total Tax Amount"] ?? "").trim() === "" ? null : num(d["Order Total Tax Amount"]), fileFreight: 0, txnId: String(d["Deposit No"] || ""), customer: String(d["Received From"] || "").replace(/\s*\(.*\)\s*$/, ""),
      date: String(d["Date"] || d["Date1"] || ""), depositNo: String(d["Deposit No"] || ""), receivedFrom: String(d["Received From"] || ""),
      ...(isSezzle ? { sezzle: { fees: num(d["Total Fees"]), net: num(d["File Amount"]), account: String(d["Deposit To Account"] || "Sezzle Clearing Account") } } : {}) });
  }
  return { rows, skipped: [], problems, counts: { "Rows in the output workbook": rows.length } };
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
      // a Sezzle workbook has one sheet per payout day: read them all
      // (when the workbook has a combined main sheet, that sheet already holds every day, so only it is read)
      const names = wb.SheetNames.filter((n) => /^main/i.test(n.trim()));
      const all = (names.length ? names : wb.SheetNames).map(sheetRows).filter((x) => x.length && "Gross Payout Amount" in x[0] && "Linked Transaction Number" in x[0]).flat();
      return parseOutputSheet(all);
    }
  }
  const data = sheetRows(wb.SheetNames[0]);
  const problems: string[] = [];
  if (!data.length) return { rows: [], skipped: [], problems: ["The file has no rows."], counts: {} };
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
  return { rows, skipped, problems, counts };
}

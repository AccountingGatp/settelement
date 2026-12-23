// "See the math" tab: a workbook (Authorize.net or Sezzle layout) whose "See the math" column holds the tax amount to enter.
// Rows with a value there get exactly that tax override in QuickBooks. Nothing else on the receipt is touched.
import * as XLSX from "xlsx";
import type { QDoc } from "./qb";
import type { Row, Settlement } from "./settlement";
import { shippingTaxOf, type Verdict } from "./recon";

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => { const x = Number(String(v ?? "").replace(/[^0-9.\-]/g, "")); return Number.isFinite(x) ? r2(x) : NaN; };
const isMath = (h: string) => /see\s*the\s*math/i.test(h);

export function parseSeeMath(buf: ArrayBuffer): Settlement {
  const wb = XLSX.read(buf, { type: "array" });
  const problems: string[] = [];
  const groups = new Map<string, { row: Row; sheet: string; others: { sheet: string; tax: number }[] }>();
  let ignored = 0, used = 0, blank = 0;
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    const grid = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: "", raw: false });
    const at = grid.findIndex((r) => r.some((c) => String(c).trim() === "Linked Transaction Number"));
    if (at < 0) continue;
    const data = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: "", raw: false, ...(at > 0 ? { range: at } : {}) });
    if (!data.length) continue;
    const col = Object.keys(data[0]).find(isMath);
    if (!col) continue;
    used++;
    for (const d of data) {
      const link = String(d["Linked Transaction Number"] || "").trim();
      const order = (link.match(/(\d+)\s*$/) || [])[1];
      if (!order) continue;
      const raw = String(d[col] ?? "").trim();
      if (raw === "") { blank++; continue; }
      const tax = Math.abs(num(raw));
      if (Number.isNaN(tax) || !/\d/.test(raw)) { problems.push(`Order ${order}: “See the math” holds “${raw}”, which is not an amount. Skipped.`); continue; }
      const t = String(d["Linked Transaction Type"] || "").toLowerCase();
      const type: "sale" | "refund" = /refund|credit/.test(t) || /refund/i.test(link) ? "refund" : "sale";
      const amt = [d["Gross Payout Amount"], d["File Amount"], d["Line Amount"]].find((x) => String(x ?? "").trim() !== "");
      const amount = Math.abs(num(amt ?? 0)) || 0;
      const k = `${type}:${order}`, prev = groups.get(k);
      if (!prev) {
        groups.set(k, { row: { order, type, amount: type === "refund" ? -amount : amount, fileTax: tax, fileFreight: 0, txnId: String(d["Deposit No"] || ""), customer: String(d["Received From"] || "").replace(/\s*\(.*\)\s*$/, ""), date: String(d["Date"] || d["Date1"] || ""), depositNo: String(d["Deposit No"] || ""), receivedFrom: String(d["Received From"] || "") }, sheet: name, others: [] });
      } else if (prev.row.fileTax === tax) ignored++;
      else if (!prev.others.some((o) => o.tax === tax)) prev.others.push({ sheet: name, tax });
    }
  }
  if (!used) return { rows: [], skipped: [], problems: ["No “See the math” column was found. The file needs a column with that heading next to “Linked Transaction Number”."], counts: {}, source: "seemath" };
  const rows: Row[] = [];
  for (const g of groups.values()) {
    if (g.others.length) {
      g.row.reviewReason = `The same order has different “See the math” values in the file (${[`${g.sheet}: ${g.row.fileTax!.toFixed(2)}`, ...g.others.map((o) => `${o.sheet}: ${o.tax.toFixed(2)}`)].join(" | ")}). Nothing was changed; decide which is right.`;
      problems.push(`Order ${g.row.order} has different “See the math” values. It is flagged and will not be changed.`);
    }
    rows.push(g.row);
  }
  if (ignored) problems.unshift(`${ignored} repeated row(s) with the same value were ignored.`);
  if (!rows.length) problems.push("The “See the math” column is empty, so there is nothing to do.");
  return { rows, skipped: [], problems, counts: { "Rows with a value": rows.length, "Rows left blank": blank, "Tabs read": used }, source: "seemath", sheets: undefined };
}

/** Compare a receipt with the "See the math" amount. Only the tax is looked at. */
export function checkMath(row: Row, q: QDoc | null): Verdict {
  const target = r2(row.fileTax ?? 0);
  const v: Verdict = { order: row.order, type: row.type, customer: row.customer, date: row.date, depositNo: row.depositNo, receivedFrom: row.receivedFrom, status: "Pending review", scenario: "-",
    settle: Math.abs(row.amount), fileTax: target, qboTotal: 0, qboTax: 0, taxDiff: 0, totalDiff: 0, inDeposit: false, issues: [], plan: {}, blockers: [], notes: [] };
  if (!q) { v.status = "Not found"; v.blockers.push(`${row.type === "sale" ? "Sales receipt" : "Refund receipt"} not found in QuickBooks. Nothing was changed.`); return v; }
  const tax = Math.abs(q.screenTotal - q.total) >= 0.005 || Math.abs(q.taxLinesSum - q.tax) >= 0.005 ? q.taxLinesSum : q.tax;
  const total = Math.abs(q.screenTotal - q.total) >= 0.005 ? q.screenTotal : q.total;
  v.qboCustomer = q.customer; v.qboTotal = total; v.qboTax = tax; v.inDeposit = q.inDeposit;
  v.taxDiff = r2(target - tax);
  if (q.inDeposit) v.notes.push("In deposit");
  if (row.reviewReason) { v.blockers.push(row.reviewReason); return v; }
  if (Math.abs(v.taxDiff) < 0.005) { v.status = "Matched"; v.taxDiff = 0; v.notes.push("The tax already equals the “See the math” amount."); return v; }
  const ship = shippingTaxOf(q), sales = r2(target - ship);
  if (ship > 0) {
    v.notes.push(`Tax on shipping about ${ship.toFixed(2)}: the sales tax to enter in See the math is ${target.toFixed(2)} - ${ship.toFixed(2)} = ${sales.toFixed(2)}; with the shipping tax the total tax is ${target.toFixed(2)}.`);
    if (sales < 0) { v.blockers.push(`The tax on shipping (${ship.toFixed(2)}) is larger than the tax to enter (${target.toFixed(2)}), so the sales tax would be negative. Review by hand.`); return v; }
  }
  v.status = "Needs fix";
  v.issues.push({ field: "Sales tax", file: target.toFixed(2), qbo: tax.toFixed(2), diff: v.taxDiff, note: "Override the tax with the “See the math” amount.", auto: true });
  v.plan = { tax: { mode: "set", total: target }, preview: { taxFrom: tax, taxTo: target, totalFrom: total, totalTo: r2(total - tax + target) } };
  return v;
}

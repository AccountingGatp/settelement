// Run: npm test   (optional: OUT_0908=/path/AuthorizeNet_08_Sep_output.xlsx npm test)
import assert from "node:assert/strict";
import fs from "node:fs";
import ExcelJS from "exceljs";
import { reconcile, scenarioOf } from "../lib/recon";
import { retargetSales } from "../lib/qb";
import { explainFailure, detectPrefix, retargetTax } from "../lib/qb";
import type { QDoc, QLine } from "../lib/qb";
import type { Row } from "../lib/settlement";
import { parseSettlement } from "../lib/settlement";
import { buildOutput } from "../lib/outputSheet";

const row = (order: string, amount: number, fileTax: number, type: "sale" | "refund" = "sale"): Row => ({ order, type, amount, fileTax, fileFreight: 0, txnId: "t" + order, customer: "" });
const line = (name: string, amount: number, taxCode = "TAX"): QLine => ({ kind: "item", itemId: name === "Shipping" ? "9" : "1", name, qty: 1, rate: amount, amount, taxCode });
function doc(order: string, lines: QLine[], tax: number, kind: "sale" | "refund" = "sale"): QDoc {
  const total = Math.round((lines.reduce((t, l) => t + l.amount, 0) + tax) * 100) / 100;
  return { kind, id: "q" + order, syncToken: "0", docNumber: "Woo Order#" + order, total, tax, lines, inDeposit: false, customer: "Some One", raw: {}, screenTotal: total, taxLinesSum: tax };
}

assert.equal(scenarioOf(11.88, 11.88), "C");
assert.equal(scenarioOf(0, 8.62), "A");
assert.equal(scenarioOf(5.02, 5.94), "B");
assert.equal(scenarioOf(5, 0), "D");

// matched
{ const v = reconcile(row("1", 200.07, 12.67), doc("1", [line("Product", 187.4)], 12.67)); assert.equal(v.status, "Matched"); assert.equal(v.plan.tax, undefined); }

// not found: nothing planned, row kept
{ const v = reconcile(row("2", 50, 3), null); assert.equal(v.status, "Not found"); assert.equal(v.fileTax, 3); assert.equal(v.qboTotal, 0); assert.ok(v.blockers[0]); }

// B: QBO tax higher because shipping is taxed (video example: 0.99 on shipping) -> untax shipping
{ const q = doc("73095", [line("Product", 36.15), line("Shipping", 8.84)], 5.04); // shipping tax = 0.99
  const v = reconcile(row("73095", 49.04, 4.05), q);
  assert.equal(v.status, "Needs fix"); assert.equal(v.scenario, "B"); assert.equal(v.taxDiff, -0.99);
  assert.deepEqual(v.plan.tax, { mode: "set", total: 4.05 }); assert.equal(v.plan.untaxShipping?.name, "Shipping"); }

// B: real 85153 shape: discount line, shipping is QuickBooks's shipping field with no tax code, surplus tax 0.91 = tax on shipping
{ const q: QDoc = { kind: "sale", id: "q85153", syncToken: "0", docNumber: "Woo Order#85153", total: 108.47, tax: 7.24, inDeposit: false, customer: "X", raw: {}, screenTotal: 108.47, taxLinesSum: 7.24, lines: [line("Gas Money", 47.49), line("Orange", 47.49), { kind: "discount", itemId: "", name: "Discount", qty: 0, rate: 0, amount: 4.74, taxCode: "" }, { kind: "item", itemId: "SHIPPING_ITEM_ID", name: "Shipping", qty: 1, rate: 10.99, amount: 10.99, taxCode: "" }] };
  const v = reconcile(row("85153", 107.56, 6.33), q);
  assert.equal(v.status, "Needs fix"); assert.equal(v.plan.untaxShipping?.itemId, "SHIPPING_ITEM_ID"); }

// B: QBO tax higher but shipping does not explain it -> plain set (override)
{ const q = doc("3", [line("Product", 60)], 5.94); const v = reconcile(row("3", 65.01, 5.01), q);
  assert.equal(v.status, "Needs fix"); assert.equal(v.plan.untaxShipping, undefined); assert.deepEqual(v.plan.tax, { mode: "set", total: 5.01 }); }

// A: file has no tax, QBO taxed -> remove
{ const q = doc("4", [line("Product", 160.49)], 8.62); const v = reconcile(row("4", 160.49, 0), q);
  assert.equal(v.status, "Needs fix"); assert.equal(v.scenario, "A"); assert.deepEqual(v.plan.tax, { mode: "remove" }); }

// D: file has tax, QBO none -> set
{ const q = doc("5", [line("Product", 100, "NON")], 0); const v = reconcile(row("5", 108, 8), q);
  assert.equal(v.status, "Needs fix"); assert.equal(v.scenario, "D"); assert.deepEqual(v.plan.tax, { mode: "set", total: 8 }); }

// not only tax (a line is missing): review, nothing planned
{ const q = doc("6", [line("Product", 100)], 8); const v = reconcile(row("6", 120, 8), q);
  assert.equal(v.status, "Pending review"); assert.equal(v.plan.tax, undefined); assert.ok(v.blockers[0].includes("not tax")); }
// tax equal but total differs: review
{ const q = doc("7", [line("Product", 100)], 8); const v = reconcile(row("7", 113.99, 8), q); assert.equal(v.status, "Pending review"); }

// refunds are never changed automatically
{ const q = doc("8", [line("Product", 50)], 4, "refund"); const v = reconcile(row("8", -50, 0, "refund"), q);
  assert.equal(v.status, "Pending review"); assert.equal(v.plan.tax, undefined); }
{ const q = doc("9", [line("Product", 50)], 4, "refund"); assert.equal(reconcile(row("9", -54, 4, "refund"), q).status, "Matched"); }

// prefix detection
assert.equal(detectPrefix(["Order#73102", "Order#73103", "X9"], new Set(["73102", "73103"])), "Order#");
assert.equal(detectPrefix(["73102"], new Set(["73102"])), "");
assert.equal(detectPrefix(["A1"], new Set(["73102"])), null);

// tax override: new total is spread over the tax lines, differences recorded as override amounts
{ const td = { TotalTax: 7.24, TaxLine: [{ Amount: 4.0, TaxLineDetail: { OverrideDeltaAmount: 0 } }, { Amount: 3.24, TaxLineDetail: {} }] };
  const t = retargetTax(td, 6.33);
  assert.equal(t.TotalTax, 6.33); assert.equal(Math.round((t.TaxLine[0].Amount + t.TaxLine[1].Amount) * 100) / 100, 6.33);
  assert.equal(Math.round((t.TaxLine[0].TaxLineDetail.OverrideDeltaAmount + t.TaxLine[1].TaxLineDetail.OverrideDeltaAmount) * 100) / 100, -0.91);
  assert.equal(td.TaxLine[0].Amount, 4.0); // the input is not changed
  assert.throws(() => retargetTax({ TotalTax: 1 }, 2), /no tax line/); }

// receipts that already hold an override (the delta is not returned on read): deltas come from the calculated tax
{ const td = { TotalTax: 12.74, TaxLine: [{ Amount: 12.74, TaxLineDetail: { TaxPercent: 6, NetAmountTaxable: 163.67 } }] };
  const t = retargetTax(td, 11.28);
  assert.equal(t.TaxLine[0].Amount, 11.28); assert.equal(t.TaxLine[0].TaxLineDetail.OverrideDeltaAmount, 1.46); }
{ const td = { TotalTax: 6.97, TaxLine: [
    { Amount: 4.23, TaxLineDetail: { TaxPercent: 7, NetAmountTaxable: 49.68 } }, { Amount: 1.67, TaxLineDetail: { TaxPercent: 2.75, NetAmountTaxable: 49.68 } },
    { Amount: 0.77, TaxLineDetail: { TaxPercent: 7, NetAmountTaxable: 10.99 } }, { Amount: 0.3, TaxLineDetail: { TaxPercent: 2.75, NetAmountTaxable: 10.99 } }] };
  const t = retargetTax(td, 5.91);
  const sum = t.TaxLine.reduce((a: number, l: any) => a + l.Amount, 0), delta = t.TaxLine.reduce((a: number, l: any) => a + l.TaxLineDetail.OverrideDeltaAmount, 0);
  assert.equal(Math.round(sum * 100) / 100, 5.91); assert.equal(t.TotalTax, 5.91);
  assert.equal(Math.round(delta * 100) / 100, -0.01); } // calculated 5.92, the file wants 5.91

// failure reasons
assert.match(explainFailure(new Error("Stale object error: syncToken")), /Someone changed/);
assert.match(explainFailure(null, { taxStillWrong: true }), /did not take/);

(async () => {
  // output workbook: same layout, F/M follow the fixed receipt, TaxDiff = L - M
  const before = reconcile(row("73095", 49.04, 4.05), doc("73095", [line("Product", 36.15), line("Shipping", 8.84)], 5.04));
  const after = reconcile(row("73095", 49.04, 4.05), doc("73095", [line("Product", 36.15), line("Shipping", 8.84, "NON")], 4.05));
  const nf = reconcile(row("999", 10, 1), null);
  for (const v of [before, nf]) v.date = "09/08/2026";
  const { buffer, filename } = await buildOutput([{ ...before, after, final: "Corrected, verified" }, nf]);
  assert.equal(filename, "AuthorizeNet_08_Sep_output.xlsx");
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buffer as any);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ["main", "Sales_Authnet", "Changes"]);
  const m = wb.getWorksheet("main")!, o = wb.getWorksheet("Sales_Authnet")!;
  assert.equal(m.getRow(1).getCell(12).value, "Order Total Tax Amount");
  assert.equal(m.getRow(2).getCell(6).value, 49.04); assert.equal(m.getRow(2).getCell(13).value, 4.05); // fixed values
  assert.equal(o.getRow(2).getCell(13).value, 5.04);                                                       // old values kept on the other sheet
  assert.equal(m.getRow(3).getCell(6).value, ""); assert.equal(m.getRow(3).getCell(12).value, 1);          // not found: QBO blank, file tax kept
  console.log("logic + output workbook tests passed");

  const f = process.env.OUT_0908;
  if (f && fs.existsSync(f)) {
    const s = parseSettlement(fs.readFileSync(f).buffer.slice(0) as ArrayBuffer);
    assert.ok(s.rows.length > 0); assert.ok(s.rows.some((r) => (r.fileTax ?? 0) > 0));
    console.log(`parsed ${s.rows.length} rows from ${f}`);
  } else console.log("(skipped parser test: set OUT_0908)");
})();

// The stored total says 35.29 but the receipt's own lines add up to 35.28: the screen is what counts, so this is not a match.
{ const d = doc("88331", [line("Item", 32.67)], 2.62);
  const off: QDoc = { ...d, screenTotal: 35.28, taxLinesSum: 2.61 };
  const v = reconcile({ order: "88331", type: "sale", amount: 35.29, fileTax: 2.62, fileFreight: 0, txnId: "t", customer: "c" } as any, off);
  assert.equal(v.status, "Needs fix"); assert.equal(v.totalDiff, 0.01); assert.equal(v.taxDiff, 0.01); }
console.log("screen-total test passed");

// Sezzle rows without a tax in the file: only the total is checked, nothing is changed
{ const sz = { fees: 4.68, net: 67.21, account: "Sezzle Clearing Account" };
  const same = reconcile({ order: "88784", type: "sale", amount: 71.89, fileTax: null, fileFreight: 0, txnId: "t", customer: "c", sezzle: sz } as any, doc("88784", [line("Item", 68.93)], 2.96));
  assert.equal(same.status, "Matched"); assert.ok(!same.plan.tax);
  const diff = reconcile({ order: "88784", type: "sale", amount: 70.89, fileTax: null, fileFreight: 0, txnId: "t", customer: "c", sezzle: sz } as any, doc("88784", [line("Item", 68.93)], 2.96));
  assert.equal(diff.status, "Pending review"); assert.ok(!diff.plan.tax); }
console.log("sezzle blank tax test passed");

// Sezzle: every tab is read; identical duplicates kept once; different values flagged
{ const XLSX = require("xlsx");
  const head = ["Deposit No", "Deposit To Account", "Date1", "Received From", "Linked Transaction Type", "Line Amount", "Currency Code", "Linked Transaction Number", "filr Dattt", "Gross Payout Amount", "File Amount", "Discount", "Total Fees", "Order Total Tax Amount"];
  const r = (order: string, gross: number, net: number, fees: number) => ["D1", "Sezzle Clearing Account", "12/01/2026", "A B", "Sales Receipt", gross, "USD", "Woo Order#" + order, "", gross, net, gross - net, fees, ""];
  const sheet = (rows: any[][]) => XLSX.utils.aoa_to_sheet([[], head, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet([r("1001", 50, 47, 3), r("1002", 60, 57, 3)]), "main");
  XLSX.utils.book_append_sheet(wb, sheet([r("1001", 50, 47, 3), r("1003", 70, 67, 3)]), "01 Dec");
  XLSX.utils.book_append_sheet(wb, sheet([r("1002", 61, 58, 3), r("1004", 80, 77, 3)]), "02 Dec");
  const out = parseSettlement(XLSX.write(wb, { type: "array", bookType: "xlsx" }));
  assert.equal(out.source, "sezzle"); assert.equal(out.sheets!.length, 3);
  assert.deepEqual(out.rows.map((x) => x.order).sort(), ["1001", "1002", "1003", "1004"]);
  assert.ok(!out.rows.find((x) => x.order === "1001")!.reviewReason);
  assert.ok(out.rows.find((x) => x.order === "1002")!.reviewReason);
  assert.ok(out.problems.some((p) => /1 repeated row/.test(p)));
  const v = reconcile(out.rows.find((x) => x.order === "1002")!, doc("1002", [line("Item", 57)], 3));
  assert.equal(v.status, "Pending review"); assert.ok(!v.plan.tax); }
console.log("sezzle all-tabs duplicate test passed");

// "See the math" tab: only rows with a value; tax-only comparison; conflicting duplicates flagged
{ const XLSX = require("xlsx");
  const { parseSeeMath, checkMath } = require("../lib/seemath");
  const head = ["Linked Transaction Type", "Linked Transaction Number", "File Amount", "See the math"];
  const ws = XLSX.utils.aoa_to_sheet([head, ["SalesReceipt", "Woo Order#1", 50, 4.5], ["SalesReceipt", "Woo Order#2", 60, ""], ["SalesReceipt", "Woo Order#3", 70, "$5.25"], ["SalesReceipt", "Woo Order#1", 50, 4.5], ["SalesReceipt", "Woo Order#3", 70, 5.3]]);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "x");
  const out = parseSeeMath(XLSX.write(wb, { type: "array", bookType: "xlsx" }));
  assert.deepEqual(out.rows.map((r: any) => r.order).sort(), ["1", "3"]);
  assert.ok(out.rows.find((r: any) => r.order === "3").reviewReason); assert.ok(!out.rows.find((r: any) => r.order === "1").reviewReason);
  const d = doc("1", [line("Item", 45.5)], 4.0);
  const v = checkMath(out.rows.find((r: any) => r.order === "1"), d);
  assert.equal(v.status, "Needs fix"); assert.equal(v.plan.tax.total, 4.5); assert.equal(v.plan.preview.totalTo, 50);
  const m = checkMath({ ...out.rows[0], fileTax: 4.0 }, d); assert.equal(m.status, "Matched");
  assert.equal(parseSeeMath(XLSX.write((() => { const w = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(w, XLSX.utils.aoa_to_sheet([["Linked Transaction Number"], ["Woo Order#1"]]), "a"); return w; })(), { type: "array", bookType: "xlsx" })).rows.length, 0); }
console.log("see the math tests passed");

// shipping-tax rule: sales tax to enter = file tax - tax on shipping; review when the extra tax is not the shipping tax
{ const mk = (tax: number) => { const d = doc("90718", [line("Item", 28.68), line("Shipping", 10.99)], tax); d.raw = { TxnTaxDetail: { TaxLine: [
    { Amount: 2.36, TaxLineDetail: { TaxPercent: 6.25, NetAmountTaxable: 39.67 } }, { Amount: 0.2, TaxLineDetail: { TaxPercent: 0.5, NetAmountTaxable: 39.67 } }, { Amount: 0.6, TaxLineDetail: { TaxPercent: 1.5, NetAmountTaxable: 39.67 } }] } }; return d; };
  const row = (amount: number, fileTax: number) => ({ order: "90718", type: "sale" as const, amount, fileTax, fileFreight: 0, txnId: "", customer: "", date: "", depositNo: "", receivedFrom: "" });
  const ok = reconcile(row(42.95, 3.28) as any, mk(4.19));
  assert.equal(ok.status, "Needs fix"); assert.equal(ok.plan.preview!.shippingTax, 0.91); assert.equal(ok.plan.preview!.salesTax, 2.37);
  const bad = reconcile(row(43.17, 3.5) as any, mk(4.19));
  assert.equal(bad.status, "Pending review"); assert.ok(/not explained by the shipping tax/.test(bad.blockers.join(" "))); }
console.log("shipping tax rule tests passed");

// shipping-tax write form (order 90244): items lines -> sales tax, shipping lines untouched, total tax = file tax
{
  const L = (amt: number, rate: number, net: number, id: string) => ({ Amount: amt, DetailType: "TaxLineDetail", TaxLineDetail: { TaxRateRef: { value: id }, PercentBased: true, TaxPercent: rate, NetAmountTaxable: net } });
  const td = { TotalTax: 10.35, TaxLine: [L(7.16, 6.25, 103.48, "a"), L(1.14, 1, 103.48, "b"), L(1.14, 1, 103.48, "c"), L(0.69, 6.25, 10.99, "d"), L(0.11, 1, 10.99, "e"), L(0.11, 1, 10.99, "f")] };
  const r = retargetSales(td, 9.44, 10.99);
  const sum = (a: any[]) => Math.round(a.reduce((x, l) => x + l.Amount, 0) * 100) / 100;
  if (r.sales !== 8.53 || r.shipping !== 0.91) throw new Error("retargetSales split " + r.sales + "/" + r.shipping);
  if (sum(r.td.TaxLine.slice(0, 3)) !== 8.53 || sum(r.td.TaxLine.slice(3)) !== 0.91 || r.td.TotalTax !== 9.44) throw new Error("retargetSales lines");
  if (r.td.TaxLine.slice(3).some((l: any) => l.TaxLineDetail.OverrideDeltaAmount !== 0)) throw new Error("shipping lines must not be overridden");
  console.log("shipping-tax write form ok");
}

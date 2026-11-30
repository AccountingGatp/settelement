// Builds the output workbook in the same layout the team already uses:
//   main           = after the fixes (what QuickBooks holds now)
//   Sales_Authnet  = before the fixes (what QuickBooks held when the check ran)
//   Changes        = what was done or planned for each row, and why a row needs a person
// F preserves the target; P is the QuickBooks total. L is the original file tax; Q is the target tax.
import ExcelJS from "exceljs";
import type { Verdict } from "./recon";

export type OutRow = Verdict & { final?: string; before?: Verdict; reason?: string; error?: string };

const HEAD = ["Deposit No", "Deposit To Account", "Date", "Received From", "Linked Transaction Type", "Line Amount", "Currency Code", "Linked Transaction Number", "dattt", "File Amount", "Discount", "Order Total Tax Amount", "QBSalesTax", "TaxDiff", "Refund Tax Amount", "QuickBooks Total", "Target Tax"];
const NUM = '#,##0.00;\\(#,##0.00\\);"-"';
const WIDTH = [10.875, 26.875, 11.875, 42.875, 22.875, 12.875, 8.875, 24.875, 11.875, 12.875, 10.875, 16.875, 12.875, 10.875, 19, 19, 16];
const r2 = (n: number) => Math.round(n * 100) / 100;

function figures(v: OutRow, when: "before" | "after") {
  const sign = v.type === "refund" ? -1 : 1;
  const receipt = when === "before" ? v.before || v : v;
  const nf = receipt.status === "Not found" || !!v.error;
  const total = nf ? null : sign * receipt.qboTotal;
  const qbTax = nf ? null : sign * receipt.qboTax;
  const fileTax = v.fileTax == null ? null : sign * v.fileTax;
  const target = when === "after" && v.plan.refreshWorkbook && total != null ? total : sign * (v.lineAmount ?? v.settle);
  const targetTax = v.targetTax == null ? fileTax : sign * v.targetTax;
  return { file: sign * Math.abs(v.settle), target, total, qbTax, fileTax, targetTax };
}

function addSheet(wb: ExcelJS.Workbook, name: string, rows: OutRow[], when: "before" | "after", account: string) {
  const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.addRow(HEAD).font = { bold: true };
  WIDTH.forEach((w, i) => (ws.getColumn(i + 1).width = w));
  rows.forEach((v, i) => {
    const f = figures(v, when), n = i + 2;
    const doc = v.docNumber || (v.type === "sale" ? "Woo Order#" : "Woo Refund#") + v.order;
    const row = ws.addRow([
      v.depositNo || "", account, v.date || "", v.qboCustomer || v.receivedFrom || v.customer || "", v.type === "sale" ? "SalesReceipt" : "RefundReceipt",
      f.target, "USD", doc, v.date || "", f.file,
      f.total == null ? "" : { formula: `ROUND(P${n}-F${n},2)`, result: r2(f.total - f.target) },
      f.fileTax ?? "", f.qbTax ?? "",
      f.qbTax == null || f.targetTax == null ? "" : { formula: `ROUND(Q${n}-M${n},2)`, result: r2(f.targetTax - f.qbTax) },
      v.type === "refund" ? f.fileTax ?? "" : "", f.total ?? "", f.targetTax ?? "",
    ]);
    [6, 10, 11, 12, 13, 14, 15, 16, 17].forEach((c) => (row.getCell(c).numFmt = c >= 14 ? "#,##0.00" : NUM));
    const off = v.status === "Pending review" || f.total == null || Math.abs(f.total - f.target) > 0.005 || f.targetTax == null || (f.qbTax != null && Math.abs(f.targetTax - f.qbTax) > 0.005);
    if (off) row.eachCell((c) => (c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDE7E7" } }));
  });
}

function changeText(v: OutRow): string {
  const p = v.plan;
  if (p.refreshWorkbook) return "Refreshed Line Amount from QuickBooks. No receipt update needed.";
  if (p.adjustment) return `Refund adjustment ${p.adjustment.amount.toFixed(2)} to ${p.adjustment.name}` +
    (p.tax ? ` and set tax to ${p.preview?.taxTo.toFixed(2)}` : "");
  if (p.shippingTax !== undefined) return v.issues.find((issue) => issue.field === "Tax")?.note || "";
  if (!p.tax) return "";
  const pv = p.preview ? ` | tax ${p.preview.taxFrom.toFixed(2)} → ${p.preview.taxTo.toFixed(2)}, total ${p.preview.totalFrom.toFixed(2)} → ${p.preview.totalTo.toFixed(2)}` : "";
  return `Override total tax to ${p.tax.mode === "remove" ? "0.00" : p.tax.total.toFixed(2)}` + pv;
}

export async function buildOutput(rows: OutRow[], account = process.env.DEPOSIT_ACCOUNT || "First Citizen Clearing Account"): Promise<{ buffer: Buffer; filename: string }> {
  const wb = new ExcelJS.Workbook();
  wb.calcProperties.fullCalcOnLoad = true; // Excel works the formulas out when the file is opened
  addSheet(wb, "main", rows, "after", account);
  addSheet(wb, "Sales_Authnet", rows, "before", account);

  const ws = wb.addWorksheet("Changes", { views: [{ state: "frozen", ySplit: 1 }] });
  ws.addRow(["Order", "Type", "Difference type", "Result", "Tax scenario", "In deposit", "Changed or planned", "Reason / needs review because", "Uploaded Line Amount", "Line Difference", "QuickBooks Receipt ID", "QuickBooks Read At (UTC)"]).font = { bold: true };
  [10, 10, 22, 22, 12, 11, 70, 70, 20, 18, 23, 28].forEach((w, i) => (ws.getColumn(i + 1).width = w));
  for (const v of rows) {
    const initial = v.before || v;
    const t = initial.issues.some((i) => i.field === "Tax"), o = initial.issues.some((i) => i.field !== "Tax");
    const kind = initial.status === "Matched" ? "Matched" : v.status === "Not found" ? "Not found" : o ? "Amount differs (not tax)" : t ? "Tax" : "Review";
    const reportRow = ws.addRow([v.order, v.type === "sale" ? "Sale" : "Refund", kind, v.final || (v.plan.refreshWorkbook ? "Workbook line refreshed" : v.status), initial.scenario, v.inDeposit ? "Yes" : "",
      v.final === "Skipped" ? "Skipped by the user. Nothing was changed in QuickBooks." : v.final === "Tax to enter by hand" ? `Enter tax ${(v.taxToEnter ?? 0).toFixed(2)} by hand in QuickBooks (Edit sales tax, Apply override).` : changeText(v.plan.refreshWorkbook ? v : initial),
      [v.reason, v.error, ...v.blockers].filter(Boolean).join(" | "),
      v.lineAmount ?? "", v.lineDiff ?? "", v.receiptId ?? "", v.checkedAt ?? ""]);
    reportRow.getCell(9).numFmt = "#,##0.00";
    reportRow.getCell(10).numFmt = "#,##0.00";
  }

  const d = (rows.find((r) => r.date)?.date || "").split("/");
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(d[0]) - 1];
  const filename = d.length === 3 && mon ? `AuthorizeNet_${d[1]}_${mon}_output.xlsx` : "AuthorizeNet_output.xlsx";
  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), filename };
}

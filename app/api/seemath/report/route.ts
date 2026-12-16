// "See the math" tab: one line per receipt with the tax asked for and what QuickBooks held before and after.
import ExcelJS from "exceljs";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  const { results } = (await req.json()) as { results: any[] };
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet("See the math");
  ws.addRow(["Order", "Type", "Result", "See the math tax", "QBO tax before", "QBO tax after", "QBO total before", "QBO total after", "Note"]).font = { bold: true };
  for (const v of results || []) {
    const sign = v.type === "refund" ? -1 : 1, after = v.final === "Corrected, verified" && v.after ? v.after : null;
    ws.addRow([`Woo ${v.type === "refund" ? "Refund" : "Order"}#${v.order}`, v.type === "refund" ? "RefundReceipt" : "SalesReceipt", v.final || v.status, sign * v.fileTax,
      v.status === "Not found" ? null : sign * v.qboTax, after ? sign * after.qboTax : null, v.status === "Not found" ? null : sign * v.qboTotal, after ? sign * after.qboTotal : null,
      [v.message, v.error, ...(v.blockers || [])].filter(Boolean).join(" | ")]);
  }
  ws.columns.forEach((c) => { c.width = 18; }); ws.getColumn(9).width = 70;
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return new Response(new Uint8Array(buffer), { headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="SeeTheMath_output.xlsx"` } });
}

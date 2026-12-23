// Read only. Shows how QuickBooks stores the tax of one receipt (no customer details), so tax overrides can be done through the API correctly.
// Open in the browser while logged in:  /api/taxdetail?order=85153
import { handler } from "@/lib/route";
import { findDoc } from "@/lib/qb";
export const dynamic = "force-dynamic";
export const GET = handler(async (req: Request) => {
  const order = new URL(req.url).searchParams.get("order") || "";
  if (!/^\d+$/.test(order)) throw new Error("Add ?order=<order number> to the address.");
  // the app's number prefix setting may differ from the books, so try the usual ones
  let d = null;
  for (const prefix of [undefined, "Woo Order#", "Woo Order #", "Order#", ""]) { d = await findDoc("sale", order, prefix); if (d) break; }
  if (!d) throw new Error("Receipt not found.");
  const r = d.raw;
  return {
    docNumber: d.docNumber, total: r.TotalAmt, applyTaxAfterDiscount: r.ApplyTaxAfterDiscount, globalTaxCalculation: r.GlobalTaxCalculation,
    shippingTaxIncludedInTotalTax: r.ShippingTaxIncludedInTotalTax, syncToken: r.SyncToken, lastUpdated: r.MetaData?.LastUpdatedTime,
    topLevelFieldsPresent: Object.keys(r).filter((k) => !/Addr|Email|Customer|Phone|Memo/i.test(k)),
    extra: Object.fromEntries(Object.entries(r).filter(([k, v]) => !/Addr|Email|Customer|Phone|Memo|Line|TxnTaxDetail|Ref$|MetaData/i.test(k) && (typeof v !== "object" || v === null))),
    txnTaxDetail: r.TxnTaxDetail,
    lines: (r.Line || []).map((l: any) => ({ detailType: l.DetailType, amount: l.Amount, item: l.SalesItemLineDetail?.ItemRef, taxCode: l.SalesItemLineDetail?.TaxCodeRef || l.DiscountLineDetail?.TaxCodeRef, discount: l.DiscountLineDetail ? { percentBased: l.DiscountLineDetail.PercentBased, percent: l.DiscountLineDetail.DiscountPercent } : undefined })),
  };
});

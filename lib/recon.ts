// The comparison logic. Pure functions: no network, so it can be tested with plain numbers.
// Workbook Line Amount is the receipt target. Raw settlement rows use their settlement amount and tax.
// Refund principal can also be corrected using the company’s designated adjustment item.
import type { QDoc } from "./qb";
import type { Row } from "./settlement";

const cents = (n: number) => Math.round(n * 100);
export const sameMoney = (a: number, b: number) => cents(a) === cents(b);
const difference = (a: number, b: number) => (cents(a) - cents(b)) / 100;

export type Issue = { field: string; file: string; qbo: string; diff: number; note: string; auto: boolean };
export type TaxPlan = { mode: "set"; total: number } | { mode: "remove" };
export type RefundItem = { id: string; name: string };
export type Plan = { adjustment?: RefundItem & { amount: number }; tax?: TaxPlan; preview?: { taxFrom: number; taxTo: number; totalFrom: number; totalTo: number } };
export type Status = "Matched" | "Needs fix" | "Pending review" | "Not found";
export type Scenario = "A" | "B" | "C" | "D" | "-";

export type Verdict = {
  order: string; type: "sale" | "refund"; customer: string; date?: string; depositNo?: string; receivedFrom?: string; qboCustomer?: string; link?: string; docNumber?: string; taxToEnter?: number; status: Status; scenario: Scenario;
  receiptId?: string; checkedAt?: string; lineAmount?: number; lineDiff?: number;
  settle: number; fileTax: number | null; qboTotal: number; qboTax: number;
  targetTax?: number; taxDiff: number | null; totalDiff: number; inDeposit: boolean;
  issues: Issue[]; plan: Plan; blockers: string[]; notes: string[];
};

const blank = (row: Row): Verdict => ({
  order: row.order, type: row.type, customer: row.customer, date: row.date, depositNo: row.depositNo, receivedFrom: row.receivedFrom, status: "Pending review", scenario: "-",
  lineAmount: row.lineAmount, settle: Math.abs(row.amount), fileTax: row.fileTax === null ? null : Math.abs(row.fileTax), qboTotal: 0, qboTax: 0, taxDiff: null, totalDiff: 0, inDeposit: false,
  issues: [], plan: {}, blockers: [], notes: [],
});

/** A: file has no tax but QuickBooks does. B: both have tax, they differ. C: equal. D: file has tax, QuickBooks none. */
export function scenarioOf(fileTax: number, qboTax: number): Scenario {
  if (sameMoney(fileTax, qboTax)) return "C";
  if (fileTax === 0) return "A";
  if (qboTax === 0) return "D";
  return "B";
}

/** QuickBooks can add shipping tax separately in the receipt editor after an AST override. */
function shippingTaxNeedsReview(q: QDoc, targetTax: number, changingReceipt: boolean): boolean {
  const shipping = q.lines.find((line) => line.itemId === "SHIPPING_ITEM_ID" && line.amount > 0 && line.taxCode !== "NON");
  if (!shipping || (targetTax === 0 && q.tax === 0)) return false;

  const detail = q.raw.TxnTaxDetail;
  if (!changingReceipt && detail?.TaxReviewStatus !== "AST_TAX_OVERRIDE") return false;
  if (shipping.taxCode === "TAX" || !Array.isArray(detail?.TaxLine) || detail.TaxLine.length === 0) return true;
  // A jurisdiction line based on the shipping charge can appear separately in the editor.
  return detail.TaxLine.some((line: {
    Amount?: number; TaxLineDetail?: { NetAmountTaxable?: number; TaxPercent?: number };
  }) => {
    const base = line.TaxLineDetail?.NetAmountTaxable;
    return typeof base === "number" && sameMoney(base, shipping.amount) &&
      (Number(line.Amount) > 0 || Number(line.TaxLineDetail?.TaxPercent) > 0);
  });
}

function flagShippingTax(v: Verdict, q: QDoc, total: number, tax: number): boolean {
  if (!shippingTaxNeedsReview(q, tax, v.totalDiff !== 0 || v.taxDiff !== 0)) return false;
  v.blockers.push(`Check the receipt in QuickBooks. Its editor can add shipping tax separately. Confirm the displayed total is ${total.toFixed(2)} with ${tax.toFixed(2)} combined tax before treating this receipt as reconciled.`);
  return true;
}

export function reconcile(row: Row, q: QDoc | null, refundItem?: RefundItem): Verdict {
  const v = blank(row);
  if (!q) {
    // Not in QuickBooks: nothing is created or changed. The row stays as it is for review.
    v.status = "Not found";
    v.blockers.push(`${row.type === "sale" ? "Sales receipt" : "Refund receipt"} not found in QuickBooks. Nothing was changed; review by hand.`);
    return v;
  }
  v.qboCustomer = q.customer; // the customer name QuickBooks holds; the output file's "Received From" uses it
  v.qboTotal = q.total; v.qboTax = q.tax; v.inDeposit = q.inDeposit; v.docNumber = q.docNumber;
  const target = row.lineAmount ?? v.settle;
  v.totalDiff = difference(target, q.total);
  v.receiptId = q.id;
  if (row.lineAmount !== undefined) v.lineDiff = difference(row.lineAmount, q.total);
  if (q.inDeposit) v.notes.push("In deposit");

  if (row.reviewReason) {
    v.blockers.push(row.reviewReason);
    return v;
  }

  if (row.lineAmount !== undefined) {
    const subtotal = difference(q.total, q.tax);
    const targetTax = difference(target, subtotal);
    if (targetTax < 0) {
      v.blockers.push(`The target ${target.toFixed(2)} is below the QuickBooks pre-tax amount ${subtotal.toFixed(2)}. Removing all tax would still leave a difference.`);
      return v;
    }
    v.targetTax = targetTax;
    v.taxDiff = difference(targetTax, q.tax);
    v.scenario = scenarioOf(targetTax, q.tax);
    if (flagShippingTax(v, q, target, targetTax)) return v;
    if (v.totalDiff === 0 && v.taxDiff === 0) {
      v.status = "Matched";
      return v;
    }
    v.plan.tax = targetTax === 0 ? { mode: "remove" } : { mode: "set", total: targetTax };
    v.plan.preview = { taxFrom: q.tax, taxTo: targetTax, totalFrom: q.total, totalTo: target };
    v.issues.push({ field: "Tax", file: targetTax.toFixed(2), qbo: q.tax.toFixed(2), diff: v.taxDiff,
      note: targetTax === 0 ? "Remove tax to match Line Amount." : "Override tax to match Line Amount.", auto: true });
    v.status = "Needs fix";
    return v;
  }

  // A zero from the legacy workbook can confirm a match. It cannot authorize a write.
  if (row.type === "refund" && v.fileTax === null && row.legacyRefundZeroTax &&
      !row.reviewReason && v.totalDiff === 0 && sameMoney(q.tax, 0)) {
    v.fileTax = 0;
  }
  if (v.fileTax === null) {
    v.blockers.push("The file does not identify the refunded tax. Use a settlement export with refund tax or supply Refund Tax Amount in the workbook.");
    return v;
  }
  const fileTax = v.fileTax;
  v.targetTax = fileTax;
  v.taxDiff = difference(fileTax, q.tax);
  v.scenario = scenarioOf(fileTax, q.tax);
  if (flagShippingTax(v, q, target, fileTax)) return v;
  if (v.taxDiff === 0 && v.totalDiff === 0) {
    v.status = "Matched";
    return v;
  }

  const fileSubtotal = difference(v.settle, fileTax);
  const qbSubtotal = difference(q.total, q.tax);
  const principalDiff = difference(fileSubtotal, qbSubtotal);
  if (principalDiff !== 0) {
    const auto = row.type === "refund" && !!refundItem && fileSubtotal >= 0;
    v.issues.push({ field: "Amount before tax", file: fileSubtotal.toFixed(2), qbo: qbSubtotal.toFixed(2), diff: principalDiff, note: auto ? `Post the difference to ${refundItem.name}.` : "Review the pre-tax receipt amount.", auto });
    if (!auto) {
      v.blockers.push(row.type === "refund" && fileSubtotal >= 0
        ? `The pre-tax refund differs by ${principalDiff.toFixed(2)}. A QuickBooks refund adjustment item is required to post it automatically.`
        : `The file amount before tax is ${fileSubtotal.toFixed(2)} and QuickBooks shows ${qbSubtotal.toFixed(2)}. Review the receipt lines before changing the tax.`);
      return v;
    }
    v.plan.adjustment = { ...refundItem, amount: principalDiff };
  }

  if (v.taxDiff !== 0) {
    v.plan.tax = v.scenario === "A" ? { mode: "remove" } : { mode: "set", total: fileTax };
    const note = "Set total tax directly to the file's tax.";
    v.issues.push({ field: "Tax", file: fileTax.toFixed(2), qbo: q.tax.toFixed(2), diff: v.taxDiff, note, auto: true });
  }
  v.plan.preview = { taxFrom: q.tax, taxTo: fileTax, totalFrom: q.total, totalTo: v.settle };
  v.status = "Needs fix";
  return v;
}

/** After a fix is saved and re-read: did QuickBooks end up matching the file? */
export function verified(after: Verdict): boolean {
  return after.status === "Matched" && after.taxDiff === 0 && after.totalDiff === 0;
}

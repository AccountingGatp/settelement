// The comparison logic. Pure functions: no network, so it can be tested with plain numbers.
// The settlement file is the reference: its amount and its tax (column "Order Total Tax Amount") are what QuickBooks must show.
// Only the sales tax is corrected. A row is "Needs fix" only when the tax is the whole difference.
import type { QDoc } from "./qb";
import type { Row } from "./settlement";

export const TOL = 0; // exact to the cent: a one-cent difference is a difference
const r2 = (n: number) => Math.round(n * 100) / 100;
const near = (a: number, b: number, t = TOL) => Math.abs(a - b) <= t + 1e-9;

export type Issue = { field: string; file: string; qbo: string; diff: number; note: string; auto: boolean };
export type TaxPlan = { mode: "set"; total: number } | { mode: "remove" };
export type Plan = { tax?: TaxPlan; untaxShipping?: { itemId: string; name: string }; preview?: { taxFrom: number; taxTo: number; totalFrom: number; totalTo: number; salesTax?: number; shippingTax?: number } };
export type Status = "Matched" | "Needs fix" | "Pending review" | "Not found";
export type Scenario = "A" | "B" | "C" | "D" | "-";

export type Verdict = {
  order: string; type: "sale" | "refund"; customer: string; date?: string; depositNo?: string; receivedFrom?: string; qboCustomer?: string; link?: string; taxToEnter?: number; status: Status; scenario: Scenario; sezzle?: { fees: number; net: number; account: string }; taxUnknown?: boolean;
  settle: number; fileTax: number; qboTotal: number; qboTax: number;
  taxDiff: number; totalDiff: number; inDeposit: boolean;
  issues: Issue[]; plan: Plan; blockers: string[]; notes: string[];
};

const blank = (row: Row): Verdict => ({
  order: row.order, type: row.type, customer: row.customer, date: row.date, depositNo: row.depositNo, receivedFrom: row.receivedFrom, sezzle: row.sezzle, taxUnknown: row.fileTax === null ? true : undefined, status: "Pending review", scenario: "-",
  settle: Math.abs(row.amount), fileTax: Math.abs(row.fileTax || 0), qboTotal: 0, qboTax: 0, taxDiff: 0, totalDiff: 0, inDeposit: false,
  issues: [], plan: {}, blockers: [], notes: [],
});

/** A: file has no tax but QuickBooks does. B: both have tax, they differ. C: equal. D: file has tax, QuickBooks none. */
export function scenarioOf(fileTax: number, qboTax: number): Scenario {
  if (near(fileTax, qboTax)) return "C";
  if (fileTax <= TOL && qboTax > TOL) return "A";
  if (fileTax > TOL && qboTax <= TOL) return "D";
  return "B";
}

/** QuickBooks probably taxed the shipping line: the surplus tax is small and no bigger than a tax rate on the shipping charge.
 *  Return that line so the fix can make it non-taxable (the fix is verified afterwards and undone if it does not give the file's tax).
 *  Shipping may be the QuickBooks shipping field (item SHIPPING_ITEM_ID), which often carries no tax code at all. */
function shippingToUntax(q: QDoc, fileTax: number): { itemId: string; name: string } | undefined {
  const ship = q.lines.find((l) => l.kind === "item" && !!l.itemId && l.taxCode !== "NON" && (l.itemId === "SHIPPING_ITEM_ID" || /ship|freight|deliver/i.test(l.name)));
  if (!ship || ship.amount <= TOL) return undefined;
  // an already-overridden tax is not the natural tax, so removing the shipping tax cannot be expected to land on the file's tax
  if (q.raw?.TxnTaxDetail?.TaxReviewStatus === "AST_TAX_OVERRIDE") return undefined;
  const surplus = r2(q.tax - fileTax);
  return surplus > TOL && surplus <= ship.amount * 0.2 ? { itemId: ship.itemId, name: ship.name || "Shipping" } : undefined;
}


/** QuickBooks shows tax in two parts: the sales tax (the See the math box) and the "tax on shipping", which it adds on its own.
 *  The file tax is the total of both. The tax on shipping is estimated as the shipping charge x the combined tax rate of the receipt
 *  (the API does not return it as a figure). 0 when the receipt has no shipping line or no tax lines. */
export function shippingTaxOf(q: QDoc): number {
  const ship = q.lines.find((l) => l.kind === "item" && (l.itemId === "SHIPPING_ITEM_ID" || /ship|freight|deliver/i.test(l.name)));
  const taxLines: any[] = q.raw?.TxnTaxDetail?.TaxLine || [];
  if (!ship || ship.amount <= 0 || !taxLines.length) return 0;
  const net = Math.max(...taxLines.map((t) => Number(t.TaxLineDetail?.NetAmountTaxable || 0)));
  const rate = taxLines.filter((t) => Number(t.TaxLineDetail?.NetAmountTaxable || 0) === net).reduce((a, t) => a + Number(t.TaxLineDetail?.TaxPercent || 0), 0);
  return r2(ship.amount * rate / 100);
}

export function reconcile(row: Row, q: QDoc | null): Verdict {
  const v = blank(row);
  if (!q) {
    // Not in QuickBooks: nothing is created or changed. The row stays as it is for review.
    v.status = "Not found";
    v.blockers.push(`${row.type === "sale" ? "Sales receipt" : "Refund receipt"} not found in QuickBooks. Nothing was changed; review by hand.`);
    return v;
  }
  // The API's stored total can differ by a cent from what the QuickBooks screen shows (the receipt's lines plus its tax lines).
  // The screen figures are what the books really show, so those are compared with the file.
  if (Math.abs(q.screenTotal - q.total) >= 0.005 || Math.abs(q.taxLinesSum - q.tax) >= 0.005) {
    v.notes.push(`QuickBooks stores total ${q.total.toFixed(2)} / tax ${q.tax.toFixed(2)} but its own lines add up to total ${q.screenTotal.toFixed(2)} / tax ${q.taxLinesSum.toFixed(2)}.`);
    q = { ...q, total: q.screenTotal, tax: q.taxLinesSum };
  }
  v.qboCustomer = q.customer; // the customer name QuickBooks holds; the output file's "Received From" uses it
  v.qboTotal = q.total; v.qboTax = q.tax; v.inDeposit = q.inDeposit;
  v.taxDiff = r2(v.fileTax - q.tax);
  v.totalDiff = r2(v.settle - q.total);
  if (row.reviewReason) {
    // e.g. the same order twice in the file with different values: never written
    v.taxDiff = 0; v.scenario = "-"; v.status = "Pending review"; v.blockers.push(row.reviewReason);
    return v;
  }
  if (row.fileTax === null && row.sezzle) {
    // A Sezzle sheet carries no tax: only the total can be checked, and nothing is changed.
    v.taxDiff = 0; v.scenario = "-";
    if (near(v.totalDiff, 0)) { v.status = "Matched"; v.notes.push("The Sezzle file has no tax for this order. The total matches QuickBooks; the tax was not checked."); return v; }
    v.status = "Pending review";
    v.blockers.push(`The Sezzle gross payout is ${v.settle.toFixed(2)} and the QuickBooks total is ${q.total.toFixed(2)} (difference ${v.totalDiff.toFixed(2)}). The file has no tax, so the receipt was not changed. Review by hand.`);
    return v;
  }
  v.scenario = scenarioOf(v.fileTax, q.tax);
  if (q.inDeposit) v.notes.push("In deposit");

  const pre = r2(q.total - q.tax);            // what QuickBooks holds before tax
  const expected = r2(pre + v.fileTax);       // what the total will be once the tax equals the file's tax

  if (row.type === "refund") {
    // the file's tax column belongs to the original order, so a refund is never changed automatically
    if (!near(v.taxDiff, 0) || !near(v.totalDiff, 0)) {
      if (!near(v.taxDiff, 0)) v.issues.push({ field: "Tax", file: v.fileTax.toFixed(2), qbo: q.tax.toFixed(2), diff: v.taxDiff, note: "Refunds are not changed automatically.", auto: false });
      if (!near(v.totalDiff, 0)) v.issues.push({ field: "Amount", file: v.settle.toFixed(2), qbo: q.total.toFixed(2), diff: v.totalDiff, note: "Refunds are not changed automatically.", auto: false });
      v.blockers.push("Refund receipts are not changed automatically. Review by hand.");
    }
  } else if (!near(expected, v.settle)) {
    // the difference is more than tax (a missing or wrong line, for example): this tool only corrects tax
    v.issues.push({ field: "Amount before tax", file: r2(v.settle - v.fileTax).toFixed(2), qbo: pre.toFixed(2), diff: r2(v.settle - expected), note: "Not a tax difference. Nothing was changed.", auto: false });
    v.blockers.push(`QuickBooks holds ${pre.toFixed(2)} before tax. With the file's tax ${v.fileTax.toFixed(2)} that makes ${expected.toFixed(2)}, but the file amount is ${v.settle.toFixed(2)}. The ${Math.abs(r2(v.settle - expected)).toFixed(2)} difference is not tax (for example a missing or wrong line), so review it by hand.`);
  } else if (v.scenario !== "C") {
    v.plan.tax = v.scenario === "A" ? { mode: "remove" } : { mode: "set", total: v.fileTax };
    let note = v.scenario === "A" ? "File has no tax: remove the tax (untick Taxable on every line)." : v.scenario === "D" ? "Add tax to match the file." : "Set total tax to the file's tax.";
    if (v.scenario === "B" && q.tax > v.fileTax + TOL) {
      const ship = shippingToUntax(q, v.fileTax);
      if (ship) { v.plan.untaxShipping = ship; note = `QuickBooks taxed shipping: make “${ship.name}” non-taxable so the tax becomes the file's tax.`; }
    }
    v.plan.preview = { taxFrom: q.tax, taxTo: v.scenario === "A" ? 0 : v.fileTax, totalFrom: q.total, totalTo: r2(pre + (v.scenario === "A" ? 0 : v.fileTax)) };
    if (v.scenario === "B" || v.scenario === "D") {
      // the team's rule: sales tax to enter = file tax (L) - tax on shipping; where tax on shipping equals the difference (N) that is L + N
      const ship = shippingTaxOf(q), sales = r2(v.fileTax - ship);
      v.plan.preview.shippingTax = ship; v.plan.preview.salesTax = sales;
      if (ship > TOL) {
        v.notes.push(`Tax on shipping about ${ship.toFixed(2)}: the sales tax to enter in See the math is ${v.fileTax.toFixed(2)} - ${ship.toFixed(2)} = ${sales.toFixed(2)}; with the shipping tax the total tax is ${v.fileTax.toFixed(2)}.`);
        if (sales < -TOL) v.blockers.push(`The tax on shipping (${ship.toFixed(2)}) is larger than the file tax (${v.fileTax.toFixed(2)}), so the sales tax would be negative (${sales.toFixed(2)}). Review by hand.`);
        else if (v.scenario === "B" && q.tax > v.fileTax + TOL && Math.abs(r2(q.tax - v.fileTax) - ship) > 0.05)
          v.blockers.push(`QuickBooks holds ${r2(q.tax - v.fileTax).toFixed(2)} more tax than the file, but its tax on shipping is about ${ship.toFixed(2)}. The difference is not explained by the shipping tax, so review by hand.`);
      }
    }
    v.issues.push({ field: "Tax", file: v.fileTax.toFixed(2), qbo: q.tax.toFixed(2), diff: v.taxDiff, note, auto: true });
  }

  const clean = v.issues.length === 0 && near(v.totalDiff, 0) && near(v.taxDiff, 0) && v.blockers.length === 0;
  v.status = clean ? "Matched" : v.blockers.length ? "Pending review" : "Needs fix";
  return v;
}

/** After a fix is saved and re-read: did QuickBooks end up matching the file? */
export function verified(after: Verdict): boolean {
  return after.status === "Matched";
}

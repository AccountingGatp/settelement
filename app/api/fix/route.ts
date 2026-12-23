// Apply the tax fix for one row. The plan is re-computed here from fresh QuickBooks data (the browser's copy is never trusted),
// the receipt is saved, re-read from QuickBooks and compared with the file again. If it does not match, the receipt is put back.
import { handler } from "@/lib/route";
import { checkRow, parseRow } from "@/lib/run";
import { applyFix, assertWritable, overrideTax, overrideSales, splitProblem, recalc, setTotalTax, setTotalTaxAdaptive, reread, restore, explainFailure, qbLink, detachFromDeposit, putBack, type FixPlan } from "@/lib/qb";
import { reconcile, verified } from "@/lib/recon";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = handler(async (req: Request) => {
  assertWritable();
  const row = parseRow(await req.json());
  const { verdict: before, doc } = await checkRow(row);
  if (before.status !== "Needs fix" || !doc || !before.plan.tax) return { before, after: before, verified: false, applied: false, message: `Nothing was changed: status is “${before.status}”.` };
  if (!doc.inDeposit) return fixReceipt(row, before, doc);

  // On a bank deposit: take it off, fix it, put it back on the same deposit, and check the deposit each time.
  const target0 = before.plan.tax, taxToEnter0 = target0.mode === "set" ? target0.total : undefined, link0 = qbLink(row.type, doc.id);
  if (process.env.ALLOW_DEPOSIT_EDITS === "no")
    return { before, after: before, verified: false, applied: false, manualTax: taxToEnter0 !== undefined, taxToEnter: taxToEnter0, link: link0, tried: [], message: "This receipt is on a bank deposit and deposit changes are switched off, so nothing was changed." };
  let hold;
  try { hold = await detachFromDeposit(row.type, doc); }
  catch (e) { return { before, after: before, verified: false, applied: false, link: link0, tried: [], message: `Nothing was changed. The receipt is on a bank deposit and could not be moved off it: ${e instanceof Error ? e.message : String(e)}` }; }
  let result: any, failure = "";
  try { result = await fixReceipt(row, before, doc); } catch (e) { failure = e instanceof Error ? e.message : String(e); }
  try {
    const now = await reread(row.type, doc.id);
    await putBack(row.type, doc.id, hold, now.total);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { before, after: before, verified: false, applied: true, rolledBack: false, rollbackError: why, link: link0, tried: result?.tried || [],
      message: `ATTENTION: the receipt was changed but could not be put back on its deposit (${why}). In QuickBooks open deposit ${hold.depositId} and add receipt ${row.order} back (amount ${hold.oldAmount.toFixed(2)} before the fix). Nothing else was changed.` };
  }
  if (failure) throw new Error(failure);
  return { ...result, message: `${result.message} The receipt was taken off its deposit and put back on the same deposit, and the deposit was checked.` };
});

async function fixReceipt(row: ReturnType<typeof parseRow>, before: Awaited<ReturnType<typeof checkRow>>["verdict"], doc: NonNullable<Awaited<ReturnType<typeof checkRow>>["doc"]>): Promise<any> {

  const link = qbLink(row.type, doc.id);
  const target = before.plan.tax!;
  const taxToEnter = target.mode === "set" ? target.total : undefined;
  // Ways to reach the file's tax, in order. The first one that verifies wins; a failed one is undone before the next is tried.
  //  remove: all lines non-taxable.  untax: the shipping line non-taxable.  override: the exact amount, as the "See the math" screen stores it.
  type Step = { name: string; plan?: FixPlan; override?: boolean; direct?: "whole" | "adaptive" | "sales" };
  const attempts: Step[] = [];
  if (target.mode === "remove") attempts.push({ name: "remove tax", plan: { tax: target } });
  else {
    if (before.plan.untaxShipping) attempts.push({ name: "shipping non-taxable", plan: { untaxItemId: before.plan.untaxShipping.itemId } });
    if (process.env.TAX_OVERRIDE_API !== "no") {
      // plain total tax first (includes shipping tax), then total tax with shipping tax added on top by QuickBooks, then the per-line override
      // the per-line override (calculated tax + a stated difference) is the exact method; the plain total-tax saves are fallbacks
      // QuickBooks's screen shows the tax in two parts: the sales tax (box under See the math) and the tax on shipping, which it adds itself.
      // A receipt whose shipping is taxed gets the sales-tax part saved first (file tax - tax on shipping, with the shipping tax added on top).
      const pv = before.plan.preview;
      if (pv && pv.shippingTax && pv.shippingTax > 0 && pv.salesTax !== undefined && pv.salesTax >= 0) attempts.push({ name: "sales tax + tax on shipping", direct: "sales" });
      if (before.scenario !== "D") attempts.push({ name: "tax override", override: true });
      attempts.push({ name: "total tax", direct: "whole" }, { name: "total tax, shipping on top", direct: "adaptive" });
    }
  }
  if (!attempts.length)
    return { before, after: before, verified: false, applied: false, manualTax: true, taxToEnter, link, tried: [],
      message: `Nothing was changed. Open the receipt, choose Edit sales tax (see the math), enter ${taxToEnter!.toFixed(2)}, reason Other, Apply override, Save. Then check this row again.` };

  const original = JSON.parse(JSON.stringify(doc.raw)); // kept so the receipt can be put back
  let cur = doc, wrote = false, lastReason = "", rolledBack = true, rollbackError = "";
  const tried: string[] = []; // what QuickBooks actually held after each try, to show the person
  for (const step of attempts) {
    cur = await reread(row.type, doc.id); // fresh version number before every try
    try {
      if (step.direct) { const t = target.mode === "set" ? target.total : 0; if (step.direct === "sales") await overrideSales(row.type, doc.id, target.mode === "set" ? target.total : 0); else if (step.direct === "whole") await setTotalTax(row.type, doc.id, t, true); else await setTotalTaxAdaptive(row.type, doc.id, t); wrote = true; }
      else if (step.override) { await overrideTax(row.type, doc.id, target.mode === "set" ? target.total : 0); wrote = true; }
      else { await applyFix(cur, step.plan!); wrote = true; await recalc(row.type, doc.id, step.plan?.tax?.mode === "set"); }
    }
    catch (e) { lastReason = explainFailure(e); tried.push(`${step.name}: QuickBooks refused it (${e instanceof Error ? e.message : String(e)})`); try { const r = await reread(row.type, doc.id); if (Math.abs(r.total - doc.total) > 0.005 || Math.abs(r.tax - doc.tax) > 0.005 || r.syncToken !== doc.syncToken) { cur = await restore(row.type, doc.id, original); } } catch { /* the next step re-reads */ } continue; } // QuickBooks refused: nothing was written
    const again = await reread(row.type, doc.id);
    const after = reconcile(row, again);
    // (The later "has QuickBooks changed it back?" re-reads are done by the page in separate short requests, so this request stays well inside its time limit.)
    const split = target.mode === "set" ? splitProblem(again, after.fileTax) : "";
    if (verified(after) && split) { lastReason = `Tax split is wrong: ${split}.`; tried.push(`${step.name}: totals matched but ${split}`); }
    else if (verified(after)) return { before, after, verified: true, applied: true, link, message: "Saved and verified: QuickBooks tax and total now match the file." };
    if (!split) lastReason = explainFailure(null, { taxStillWrong: Math.abs(after.taxDiff) > 0.01, totalStillWrong: Math.abs(after.totalDiff) > 0.005 });
    tried.push(`${step.name}: QuickBooks showed tax ${again.tax.toFixed(2)}, total ${again.total.toFixed(2)} (needed ${after.fileTax.toFixed(2)} and ${after.settle.toFixed(2)}); its own tax lines add to ${again.taxLinesSum.toFixed(2)}, lines plus tax = ${again.screenTotal.toFixed(2)}`);
    try { // put the receipt back and check that it really is back
      cur = await restore(row.type, doc.id, original);
      rolledBack = Math.abs(cur.total - doc.total) < 0.005 && Math.abs(cur.tax - doc.tax) < 0.005;
      if (!rolledBack) rollbackError = `After the rollback QuickBooks shows total ${cur.total} and tax ${cur.tax}, not the original ${doc.total} and ${doc.tax}.`;
    } catch (e) { rolledBack = false; rollbackError = e instanceof Error ? e.message : String(e); break; }
  }

  if (!rolledBack)
    return { before, after: before, verified: false, applied: true, reason: lastReason, rolledBack: false, rollbackError, link, tried, message: `Not fixed: ${lastReason} The receipt could NOT be put back automatically (${rollbackError}). Open it in QuickBooks and check it. What happened: ${tried.join("; ")}.` };
  if (target.mode === "set")
    return { before, after: before, verified: false, applied: false, manualTax: true, taxToEnter, reason: lastReason, rolledBack: wrote, link,
      tried, message: `QuickBooks would not take this tax through the API (${lastReason}; ${tried.join("; ")}). Nothing was left changed. Open the receipt, choose Edit sales tax, enter ${taxToEnter!.toFixed(2)}, Apply override, Save. Then check this row again.` };
  return { before, after: before, verified: false, applied: false, refused: true, reason: lastReason, rolledBack: wrote, link, tried, message: `Not fixed: ${lastReason}${wrote ? " The receipt was put back to how it was." : " Nothing was changed."}` };
}

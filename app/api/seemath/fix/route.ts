// "See the math" tab: set the receipt's tax to exactly the amount in the file's "See the math" column. Nothing else is changed.
// Receipts on a bank deposit are taken off it and put back. The result is re-read (twice more after a pause); if it is not exactly
// the requested tax, or the pre-tax amount moved, the receipt is put back as it was.
import { handler } from "@/lib/route";
import { parseRow } from "@/lib/run";
import { assertWritable, findDoc, overrideTax, reread, restore, explainFailure, qbLink, detachFromDeposit, putBack, type QDoc } from "@/lib/qb";
import { checkMath } from "@/lib/seemath";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const r2 = (n: number) => Math.round(n * 100) / 100;

export const POST = handler(async (req: Request) => {
  assertWritable();
  const row = parseRow(await req.json());
  const doc = await findDoc(row.type, row.order, row.prefix);
  const before = checkMath(row, doc);
  if (before.status !== "Needs fix" || !doc) return { before, after: before, verified: false, applied: false, message: `Nothing was changed: status is “${before.status}”.` };
  const link = qbLink(row.type, doc.id), target = before.fileTax;
  if (!doc.inDeposit) return override(row, before, doc, target, link);
  let hold;
  try { hold = await detachFromDeposit(row.type, doc); }
  catch (e) { return { before, after: before, verified: false, applied: false, link, tried: [], message: `Nothing was changed. The receipt is on a bank deposit and could not be moved off it: ${e instanceof Error ? e.message : String(e)}` }; }
  let result: any, failure = "";
  try { result = await override(row, before, doc, target, link); } catch (e) { failure = e instanceof Error ? e.message : String(e); }
  try { const now = await reread(row.type, doc.id); await putBack(row.type, doc.id, hold, now.total); }
  catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { before, after: before, verified: false, applied: true, rolledBack: false, link, tried: result?.tried || [],
      message: `ATTENTION: the receipt was changed but could not be put back on its deposit (${why}). In QuickBooks open deposit ${hold.depositId} and add receipt ${row.order} back (amount ${hold.oldAmount.toFixed(2)} before the fix).` };
  }
  if (failure) throw new Error(failure);
  return { ...result, message: `${result.message} The receipt was taken off its deposit and put back on the same deposit.` };
});

async function override(row: ReturnType<typeof parseRow>, before: ReturnType<typeof checkMath>, doc: QDoc, target: number, link: string): Promise<any> {
  const original = JSON.parse(JSON.stringify(doc.raw));
  const pre = r2(before.qboTotal - before.qboTax); // the amount before tax must not move
  const tried: string[] = [];
  let reason = "";
  const good = (d: QDoc) => { const v = checkMath(row, d); return v.status === "Matched" && Math.abs(r2(v.qboTotal - v.qboTax) - pre) < 0.005; };
  try {
    await overrideTax(row.type, doc.id, target);
    let again = await reread(row.type, doc.id);
    let ok = good(again);
    for (const wait of ok ? [3000, 4000] : []) {
      await new Promise((r) => setTimeout(r, wait));
      again = await reread(row.type, doc.id);
      if (!good(again)) { ok = false; tried.push(`tax override: looked right at first, but QuickBooks changed it back (tax ${again.tax.toFixed(2)})`); break; }
    }
    if (ok) return { before, after: checkMath(row, again), verified: true, applied: true, link, message: `Saved and verified: the tax is now ${target.toFixed(2)}, as in “See the math”.` };
    const v = checkMath(row, again);
    reason = `QuickBooks shows tax ${v.qboTax.toFixed(2)}, total ${v.qboTotal.toFixed(2)} (needed tax ${target.toFixed(2)}).`;
    tried.push(`tax override: ${reason}`);
  } catch (e) { reason = explainFailure(e); tried.push(`tax override: QuickBooks refused it (${e instanceof Error ? e.message : String(e)})`); }
  let rolledBack = true, rbErr = "";
  try { const cur = await restore(row.type, doc.id, original); rolledBack = Math.abs(cur.total - doc.total) < 0.005 && Math.abs(cur.tax - doc.tax) < 0.005; if (!rolledBack) rbErr = `After the rollback QuickBooks shows total ${cur.total} and tax ${cur.tax}, not the original ${doc.total} and ${doc.tax}.`; }
  catch (e) { rolledBack = false; rbErr = e instanceof Error ? e.message : String(e); }
  if (!rolledBack) return { before, after: before, verified: false, applied: true, reason, rolledBack: false, link, tried, message: `Not fixed: ${reason} The receipt could NOT be put back automatically (${rbErr}). Open it in QuickBooks and check it.` };
  return { before, after: before, verified: false, applied: false, manualTax: true, taxToEnter: target, reason, rolledBack: true, link, tried,
    message: `QuickBooks would not take this tax through the API (${reason}). The receipt was put back as it was. Open it, choose Edit sales tax (see the math), enter ${target.toFixed(2)}, Apply override, Save. Then check this row again.` };
}

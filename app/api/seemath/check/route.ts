// "See the math" tab, dry run for one row. Writes nothing.
import { handler } from "@/lib/route";
import { parseRow } from "@/lib/run";
import { findDoc, qbLink } from "@/lib/qb";
import { checkMath } from "@/lib/seemath";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const POST = handler(async (req: Request) => {
  const row = parseRow(await req.json());
  const doc = await findDoc(row.type, row.order, row.prefix);
  const v = checkMath(row, doc);
  if (doc) v.link = qbLink(row.type, doc.id);
  return v;
});

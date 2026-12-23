// QuickBooks Online connection + the API calls this tool needs (read receipts, update them).
import { clearConn, readConn, writeConn, type Conn } from "./conn";

export const ENV: "sandbox" | "production" = process.env.QB_ENVIRONMENT === "production" ? "production" : "sandbox";
const API_BASE = ENV === "production" ? "https://quickbooks.api.intuit.com" : "https://sandbox-quickbooks.api.intuit.com";
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const MINOR = "75";

// "none" means the receipts are numbered with the bare order number and no prefix
const pre = (v: string | undefined, d: string) => {
  if (v === undefined) return d;
  const t = v.replace(/^\s*["']|["']\s*$/g, ""); // quotes pasted into the Vercel value are ignored
  return t.trim().toLowerCase() === "none" ? "" : t;
};
export const PREFIX = {
  sale: pre(process.env.DOC_PREFIX_SALE, "Woo Order#"),
  refund: pre(process.env.DOC_PREFIX_REFUND, "Woo Refund#"),
};
export type Kind = "sale" | "refund";
const ENTITY: Record<Kind, string> = { sale: "SalesReceipt", refund: "RefundReceipt" };
const PATH: Record<Kind, string> = { sale: "salesreceipt", refund: "refundreceipt" };
export const docNumberFor = (kind: Kind, order: string, prefix?: string) => `${prefix ?? PREFIX[kind]}${order}`;

// ---------------------------------------------------------------- OAuth
function basicAuth() {
  const id = process.env.QB_CLIENT_ID, secret = process.env.QB_CLIENT_SECRET;
  if (!id || !secret) throw new Error("QB_CLIENT_ID / QB_CLIENT_SECRET are not set.");
  return "Basic " + Buffer.from(`${id}:${secret}`).toString("base64");
}

export function authorizeUrl(state: string) {
  const p = new URLSearchParams({
    client_id: process.env.QB_CLIENT_ID || "",
    response_type: "code",
    scope: "com.intuit.quickbooks.accounting",
    redirect_uri: process.env.QB_REDIRECT_URI || "",
    state,
  });
  return `https://appcenter.intuit.com/connect/oauth2?${p}`;
}

async function tokenRequest(body: Record<string, string>) {
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Authorization: basicAuth(), Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
    cache: "no-store",
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`QuickBooks login failed: ${j.error_description || j.error || r.status}`);
  return j as { access_token: string; refresh_token: string; expires_in: number };
}

export async function finishConnect(code: string, realmId: string) {
  const t = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: process.env.QB_REDIRECT_URI || "" });
  const conn: Conn = { realmId, companyName: "", access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Date.now() + t.expires_in * 1000 };
  await writeConn(conn);
  const info = await api(`companyinfo/${realmId}`, undefined, conn);
  conn.companyName = info.CompanyInfo?.CompanyName || "QuickBooks company";
  await writeConn(conn);
}

export async function disconnect() {
  const c = await readConn();
  if (c)
    await fetch(REVOKE_URL, {
      method: "POST",
      headers: { Authorization: basicAuth(), Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ token: c.refresh_token }),
    }).catch(() => {});
  await clearConn();
}

export async function status() {
  const c = await readConn();
  return {
    connected: !!c,
    companyName: c?.companyName || "",
    realmId: c?.realmId || "",
    environment: ENV,
    writesAllowed: ENV === "sandbox" || process.env.ALLOW_PRODUCTION_WRITES === "yes",
  };
}

async function conn(): Promise<Conn> {
  const c = await readConn();
  if (!c) throw new Error("QuickBooks is not connected. Click “Connect to QuickBooks”.");
  if (c.expires_at - 60_000 < Date.now()) {
    const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: c.refresh_token }).catch(async (e) => {
      await clearConn();
      throw new Error("The QuickBooks connection has expired. Click “Connect to QuickBooks” and log in again. (" + e.message + ")");
    });
    c.access_token = t.access_token;
    c.refresh_token = t.refresh_token; // Intuit rotates refresh tokens: keep the newest
    c.expires_at = Date.now() + t.expires_in * 1000;
    await writeConn(c);
  }
  return c;
}

// ---------------------------------------------------------------- raw API
async function api(path: string, body?: unknown, using?: Conn): Promise<any> {
  const c = using ?? (await conn());
  const sep = path.includes("?") ? "&" : "?";
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${API_BASE}/v3/company/${c.realmId}/${path}${sep}minorversion=${MINOR}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${c.access_token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    // QuickBooks limits how fast it can be called (429): wait and try again
    if (r.status === 429 && attempt < 5) { await new Promise((ok) => setTimeout(ok, Math.max(Number(r.headers.get("retry-after")) * 1000 || 0, 1500 * 2 ** attempt))); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.Fault) {
      const e = j.Fault?.Error?.[0];
      // "another user was ... the same transaction": QuickBooks is still busy with the previous save (automated sales tax recalculates in the background).
      // The write was refused untouched, so wait and send the same request again.
      if (body && attempt < 5 && /another user|being (edited|modified|updated)|in use by/i.test(`${e?.Message || ""} ${e?.Detail || ""}`)) { await new Promise((ok) => setTimeout(ok, 2500 * (attempt + 1))); continue; }
      throw new Error(e ? `${e.Message}${e.Detail ? ": " + e.Detail : ""}` : r.status === 429 ? "QuickBooks is busy (too many requests). Wait a minute and try again." : `QuickBooks error ${r.status}`);
    }
    return j;
  }
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

async function queryAll(entity: string, where = ""): Promise<any[]> {
  const out: any[] = [];
  for (let start = 1; ; start += 1000) {
    const q = `select * from ${entity} ${where} startposition ${start} maxresults 1000`;
    const j = await api(`query?query=${encodeURIComponent(q)}`);
    const rows = j.QueryResponse?.[entity] || [];
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

/** Writes to a production company stay blocked until ALLOW_PRODUCTION_WRITES=yes is set on purpose. */
export function assertWritable() {
  if (ENV === "production" && process.env.ALLOW_PRODUCTION_WRITES !== "yes")
    throw new Error("Changes to the real QuickBooks company are switched off (ALLOW_PRODUCTION_WRITES is not “yes”). Nothing was changed.");
}

// ---------------------------------------------------------------- receipts
export type QLine = { kind: "item" | "discount" | "subtotal" | "other"; itemId: string; name: string; qty: number; rate: number; amount: number; taxCode: string };
export type QDoc = {
  kind: Kind; id: string; syncToken: string; docNumber: string; total: number; tax: number;
  lines: QLine[]; inDeposit: boolean; customer: string; raw: any;
  /** What the QuickBooks screen shows: the receipt's own lines plus its tax lines. Differs from `total` when the stored total and tax lines disagree. */
  screenTotal: number; taxLinesSum: number;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

function view(kind: Kind, raw: any): QDoc {
  const lines: QLine[] = (raw.Line || []).map((l: any): QLine => {
    if (l.DetailType === "SubTotalLineDetail") return { kind: "subtotal", itemId: "", name: "", qty: 0, rate: 0, amount: Number(l.Amount || 0), taxCode: "" };
    if (l.DetailType === "DiscountLineDetail") return { kind: "discount", itemId: "", name: "Discount", qty: 0, rate: 0, amount: Number(l.Amount || 0), taxCode: l.DiscountLineDetail?.TaxCodeRef?.value || "" };
    const d = l.SalesItemLineDetail;
    if (!d) return { kind: "other", itemId: "", name: l.Description || "", qty: 0, rate: 0, amount: Number(l.Amount || 0), taxCode: "" };
    return {
      kind: "item", itemId: d.ItemRef?.value || "", name: d.ItemRef?.name || l.Description || "", qty: Number(d.Qty ?? 1), rate: Number(d.UnitPrice ?? 0),
      amount: Number(l.Amount || 0), taxCode: d.TaxCodeRef?.value || "",
    };
  });
  const taxLines: any[] = Array.isArray(raw.TxnTaxDetail?.TaxLine) ? raw.TxnTaxDetail.TaxLine : [];
  const taxLinesSum = round2(taxLines.reduce((a, l) => a + Number(l.Amount || 0), 0));
  const net = lines.reduce((a, l) => (l.kind === "item" || l.kind === "other" ? a + l.amount : l.kind === "discount" ? a - l.amount : a), 0);
  const inclusive = raw.GlobalTaxCalculation === "TaxInclusive";
  const screenTotal = taxLines.length && !inclusive ? round2(net + taxLinesSum) : round2(Number(raw.TotalAmt || 0));
  const dep = (raw.LinkedTxn || []).some((t: any) => t.TxnType === "Deposit");
  return {
    kind, id: raw.Id, syncToken: raw.SyncToken, docNumber: raw.DocNumber || "",
    total: round2(Number(raw.TotalAmt || 0)), tax: round2(Number(raw.TxnTaxDetail?.TotalTax || 0)),
    lines, inDeposit: dep, customer: raw.CustomerRef?.name || "", raw, screenTotal, taxLinesSum,
  };
}

/** If the books number receipts differently from the setting (for example "Order#73102" instead of "Woo Order#73102"),
 *  find the text in front of the order number that most receipts for orders in the file share. */
export function detectPrefix(numbers: string[], orders: Set<string>): string | null {
  const count = new Map<string, number>();
  for (const n of numbers) {
    const m = n.match(/^(.*?)(\d+)$/);
    if (m && orders.has(m[2])) count.set(m[1], (count.get(m[1]) || 0) + 1);
  }
  let best: string | null = null, top = 0;
  for (const [p, c] of count) if (c > top) { best = p; top = c; }
  return best;
}

/** Which of these exact document numbers exist? One small query per 40 numbers, asking for the number only. */
export async function existingDocNumbers(kind: Kind, docNumbers: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < docNumbers.length; i += 40) {
    const list = docNumbers.slice(i, i + 40).map((d) => `'${esc(d)}'`).join(",");
    const j = await api(`query?query=${encodeURIComponent(`select DocNumber from ${ENTITY[kind]} where DocNumber IN (${list}) maxresults 1000`)}`);
    for (const r of j.QueryResponse?.[ENTITY[kind]] || []) found.add(String(r.DocNumber));
  }
  return found;
}

export async function findDoc(kind: Kind, order: string, prefix?: string): Promise<QDoc | null> {
  const dn = docNumberFor(kind, order, prefix);
  const rows = await queryAll(ENTITY[kind], `where DocNumber = '${esc(dn)}'`);
  if (!rows.length) return null;
  if (rows.length > 1) throw new Error(`More than one ${ENTITY[kind]} has the number “${dn}”. Check QuickBooks.`);
  return view(kind, rows[0]);
}

/** Find any transaction whose number contains the text, in the connected company. Used to see what numbers the books really use. */
export type Found = { type: string; docNumber: string; date: string; total: number; customer: string };
export async function searchDocs(text: string): Promise<Found[]> {
  const t = text.replace(/[^A-Za-z0-9#\- ]/g, "").trim();
  if (!t) return [];
  const out: Found[] = [];
  for (const ent of ["SalesReceipt", "RefundReceipt", "Invoice", "CreditMemo"]) {
    const j = await api(`query?query=${encodeURIComponent(`select * from ${ent} where DocNumber like '%${t}%' maxresults 10`)}`);
    for (const r of j.QueryResponse?.[ent] || []) out.push({ type: ent, docNumber: r.DocNumber || "", date: r.TxnDate || "", total: round2(Number(r.TotalAmt || 0)), customer: r.CustomerRef?.name || "" });
  }
  return out;
}

/** Re-read straight from QuickBooks (used to verify after a save). */
export async function reread(kind: Kind, id: string): Promise<QDoc> {
  const j = await api(`${PATH[kind]}/${id}`);
  return view(kind, j[ENTITY[kind]]);
}

// ---------------------------------------------------------------- changes (approved tax fixes only)
export type FixPlan = {
  /** remove tax (all lines non-taxable), or set the total tax to a number */
  tax?: { mode: "set"; total: number } | { mode: "remove" };
  /** make the shipping line (by its QuickBooks item) non-taxable so QuickBooks recalculates a lower tax */
  untaxItemId?: string;
  /** how the tax amount is sent: "total" = only TotalTax (what Intuit documents for automated sales tax), "lines" = TotalTax and the first tax line */
  style?: "total" | "lines";
};

export async function applyFix(doc: QDoc, plan: FixPlan): Promise<void> {
  assertWritable();
  const raw = doc.raw;
  const body: any = { Id: doc.id, SyncToken: doc.syncToken, sparse: true };
  let lines: any[] = (raw.Line || []).filter((l: any) => l.DetailType !== "SubTotalLineDetail");
  const setCode = (pred: (l: any) => boolean, code: string) =>
    (lines = lines.map((l) => (l.DetailType === "SalesItemLineDetail" && pred(l) ? { ...l, SalesItemLineDetail: { ...l.SalesItemLineDetail, TaxCodeRef: { value: code } } } : l)));

  if (plan.untaxItemId) {
    // only the first line with that item
    const i = lines.findIndex((l) => l.DetailType === "SalesItemLineDetail" && l.SalesItemLineDetail?.ItemRef?.value === plan.untaxItemId);
    if (i >= 0) lines[i] = { ...lines[i], SalesItemLineDetail: { ...lines[i].SalesItemLineDetail, TaxCodeRef: { value: "NON" } } };
  }
  if (plan.tax?.mode === "remove") {
    setCode(() => true, "NON");
    body.TxnTaxDetail = { TotalTax: 0 };
  } else if (plan.tax?.mode === "set") {
    const anyTaxable = lines.some((l) => l.DetailType === "SalesItemLineDetail" && l.SalesItemLineDetail?.TaxCodeRef?.value && l.SalesItemLineDetail.TaxCodeRef.value !== "NON");
    if (!anyTaxable) setCode(() => true, "TAX");
    body.ShippingTaxIncludedInTotalTax = true; // the file's tax is the whole tax, shipping tax included
    if (plan.style === "total") body.TxnTaxDetail = { TotalTax: plan.tax.total };
    else {
      const td = JSON.parse(JSON.stringify(raw.TxnTaxDetail || {}));
      const gap = round2(plan.tax.total - Number(td.TotalTax || 0));
      if (Array.isArray(td.TaxLine) && td.TaxLine.length) td.TaxLine[0].Amount = round2(Number(td.TaxLine[0].Amount || 0) + gap); // the whole change goes on the first tax line
      td.TotalTax = plan.tax.total;
      body.TxnTaxDetail = td;
    }
  }
  body.Line = lines;
  await api(PATH[doc.kind], body);
}

/** Save the receipt's own lines again, unchanged, so QuickBooks recalculates the tax. A tax override stored through the API only shows
 *  in the totals after a second save (seen on a real receipt: it read 7.22 right after the override, then 6.56 after the next save). */
export async function recalc(kind: Kind, id: string, wholeTax = false): Promise<void> {
  assertWritable();
  await new Promise((ok) => setTimeout(ok, 1500)); // let the previous save settle before saving again
  const cur = await reread(kind, id);
  const lines = (cur.raw.Line || []).filter((l: any) => l.DetailType !== "SubTotalLineDetail");
  await api(PATH[kind], { Id: id, SyncToken: cur.syncToken, sparse: true, Line: lines, ...(wholeTax ? { ShippingTaxIncludedInTotalTax: true } : {}) });
}

/** Save only the total tax, as a plain TotalTax with the receipt's tax code (no lines, no per-line override) and read the receipt back.
 *  includeShipping true: the amount is the whole tax. false: the amount is the item tax and QuickBooks adds the shipping tax on top. */
export async function setTotalTax(kind: Kind, id: string, total: number, includeShipping: boolean): Promise<QDoc> {
  assertWritable();
  const cur = await reread(kind, id);
  const code = cur.raw.TxnTaxDetail?.TxnTaxCodeRef;
  await api(PATH[kind], { Id: id, SyncToken: cur.syncToken, sparse: true, ShippingTaxIncludedInTotalTax: includeShipping,
    TxnTaxDetail: { ...(code ? { TxnTaxCodeRef: code } : {}), TotalTax: round2(total) } });
  return reread(kind, id);
}

/** When QuickBooks adds its shipping tax on top of what was sent, read how much it added and send the amount reduced by that. */
export async function setTotalTaxAdaptive(kind: Kind, id: string, total: number): Promise<QDoc> {
  let cur = await setTotalTax(kind, id, total, false);
  const extra = round2(cur.tax - total);
  if (extra > 0.005 && extra < total) cur = await setTotalTax(kind, id, round2(total - extra), false);
  return cur;
}

/** Spread a new total tax over the receipt's tax lines (in proportion to what each holds) and record the difference on each line as the
 *  override amount, which is what the QuickBooks screen stores when tax is overridden with "See the math". Pure: easy to test. */
export function retargetTax(td: any, target: number): any {
  const t = JSON.parse(JSON.stringify(td || {}));
  const lines: any[] = Array.isArray(t.TaxLine) ? t.TaxLine : [];
  if (!lines.length) throw new Error("This receipt has no tax line to override. Enter the tax by hand.");
  // QuickBooks keeps an override as "calculated tax + OverrideDeltaAmount", and does not return the delta when the receipt is read.
  // So the delta is always worked out from the tax QuickBooks calculates (taxable amount x rate), never from the current (maybe already overridden) amount.
  const calc = lines.map((l) => {
    const d = l.TaxLineDetail || {};
    return typeof d.NetAmountTaxable === "number" && typeof d.TaxPercent === "number" ? round2(d.NetAmountTaxable * d.TaxPercent / 100) : Number(l.Amount || 0);
  });
  const sum = calc.reduce((a, c) => a + c, 0);
  let left = target;
  lines.forEach((l, i) => {
    const n = i === lines.length - 1 ? left : round2(sum > 0 ? (calc[i] / sum) * target : target / lines.length);
    left = round2(left - n);
    l.Amount = n;
    l.TaxLineDetail = { ...(l.TaxLineDetail || {}), OverrideDeltaAmount: round2(n - calc[i]) };
  });
  t.TotalTax = target;
  return t;
}

/** Set the total tax of a receipt to an exact amount through the API, then check it by re-reading. A tax override only shows in the
 *  totals after a second save, so each round is: write, save again, read. Up to 3 rounds, each correcting what QuickBooks reports. */
export async function overrideTax(kind: Kind, id: string, target: number): Promise<QDoc> {
  assertWritable();
  let cur = await reread(kind, id);
  for (let round = 0; round < 3 && Math.abs(cur.tax - target) > 0.005; round++) {
    const lines = (cur.raw.Line || []).filter((l: any) => l.DetailType !== "SubTotalLineDetail");
    await api(PATH[kind], { Id: id, SyncToken: cur.syncToken, sparse: true, Line: lines, ShippingTaxIncludedInTotalTax: true, TxnTaxDetail: retargetTax(cur.raw.TxnTaxDetail, target) });
    await recalc(kind, id, true);
    cur = await reread(kind, id);
  }
  return cur;
}


/** Receipts whose shipping is taxed: the QuickBooks screen shows "sales tax" (the box under See the math) plus "tax on shipping", which it adds itself.
 *  The file tax is the total of both. So only the item tax lines are written, spread over the sales tax (file tax - tax on shipping), and the
 *  shipping tax lines are left at what QuickBooks calculates (override 0). The total tax stays the file tax. Pure: easy to test. */
export function retargetSales(td: any, fileTax: number, shippingAmount: number): { td: any; sales: number; shipping: number } {
  const t = JSON.parse(JSON.stringify(td || {}));
  const lines: any[] = Array.isArray(t.TaxLine) ? t.TaxLine : [];
  if (!lines.length) throw new Error("This receipt has no tax line to override. Enter the tax by hand.");
  const net = (l: any) => Number(l.TaxLineDetail?.NetAmountTaxable ?? NaN);
  const calcOf = (l: any) => typeof l.TaxLineDetail?.TaxPercent === "number" && !Number.isNaN(net(l)) ? round2(net(l) * l.TaxLineDetail.TaxPercent / 100) : Number(l.Amount || 0);
  const isShip = (l: any) => Math.abs(net(l) - shippingAmount) < 0.005 && net(l) < Math.max(...lines.map(net));
  const ship = lines.filter(isShip), items = lines.filter((l) => !isShip(l));
  if (!ship.length || !items.length) throw new Error("Could not tell the item tax lines from the shipping tax lines on this receipt.");
  const shipping = round2(ship.reduce((a, l) => a + calcOf(l), 0));
  const sales = round2(fileTax - shipping);
  if (sales < 0) throw new Error("Sales tax would be negative.");
  ship.forEach((l) => { l.Amount = calcOf(l); l.TaxLineDetail = { ...l.TaxLineDetail, OverrideDeltaAmount: 0 }; });
  const calc = items.map(calcOf), sum = calc.reduce((a, c) => a + c, 0);
  let left = sales;
  items.forEach((l, i) => {
    const n = i === items.length - 1 ? left : round2(sum > 0 ? (calc[i] / sum) * sales : sales / items.length);
    left = round2(left - n);
    l.Amount = n;
    l.TaxLineDetail = { ...l.TaxLineDetail, OverrideDeltaAmount: round2(n - calc[i]) };
  });
  t.TotalTax = round2(fileTax);
  return { td: t, sales, shipping };
}

export async function overrideSales(kind: Kind, id: string, fileTax: number): Promise<QDoc> {
  assertWritable();
  let cur = await reread(kind, id);
  const shipLine = (cur.raw.Line || []).find((l: any) => l.DetailType === "SalesItemLineDetail" && l.SalesItemLineDetail?.ItemRef?.value === "SHIPPING_ITEM_ID");
  if (!shipLine) throw new Error("No shipping line found on this receipt.");
  const lines = (cur.raw.Line || []).filter((l: any) => l.DetailType !== "SubTotalLineDetail");
  const { td } = retargetSales(cur.raw.TxnTaxDetail, fileTax, Number(shipLine.Amount));
  await api(PATH[kind], { Id: id, SyncToken: cur.syncToken, sparse: true, Line: lines, ShippingTaxIncludedInTotalTax: true, TxnTaxDetail: td });
  await recalc(kind, id, true);
  return reread(kind, id);
}


/** Strict check for receipts whose shipping is taxed: the item tax lines must add to (file tax - shipping tax lines) and the shipping tax lines
 *  must be what QuickBooks calculates. Returns "" when fine, otherwise what is wrong. Receipts without shipping tax lines pass. */
export function splitProblem(q: QDoc, fileTax: number): string {
  const lines: any[] = q.raw?.TxnTaxDetail?.TaxLine || [];
  const ship = (q.raw?.Line || []).find((l: any) => l.DetailType === "SalesItemLineDetail" && l.SalesItemLineDetail?.ItemRef?.value === "SHIPPING_ITEM_ID");
  if (!ship || !lines.length) return "";
  const net = (l: any) => Number(l.TaxLineDetail?.NetAmountTaxable ?? NaN);
  const top = Math.max(...lines.map(net));
  const sl = lines.filter((l) => Math.abs(net(l) - Number(ship.Amount)) < 0.005 && net(l) < top);
  if (!sl.length) return "";
  const il = lines.filter((l) => !sl.includes(l));
  const sum = (a: any[]) => round2(a.reduce((x, l) => x + Number(l.Amount || 0), 0));
  const calc = round2(sl.reduce((x, l) => x + round2(net(l) * Number(l.TaxLineDetail?.TaxPercent || 0) / 100), 0));
  if (Math.abs(sum(sl) - calc) > 0.005) return `the shipping tax lines add to ${sum(sl).toFixed(2)}, QuickBooks calculates ${calc.toFixed(2)}`;
  if (Math.abs(sum(il) + sum(sl) - fileTax) > 0.005) return `item tax ${sum(il).toFixed(2)} + shipping tax ${sum(sl).toFixed(2)} is not the file tax ${fileTax.toFixed(2)}`;
  return "";
}

// ---------------------------------------------------------------- receipts that sit on a bank deposit
// QuickBooks refuses to change a receipt that is on a deposit ("you must edit the deposit it appears on and remove it first").
// So the receipt is taken off its deposit, fixed, and put back on the same deposit, with every stage checked by re-reading.
const TXN_TYPE: Record<Kind, string> = { sale: "SalesReceipt", refund: "RefundReceipt" };
export type DepositHold = { depositId: string; original: any; line: any; index: number; oldAmount: number };

const linksReceipt = (l: any, kind: Kind, id: string) => (l.LinkedTxn || []).some((t: any) => t.TxnId === id && t.TxnType === TXN_TYPE[kind]);
async function getDeposit(id: string): Promise<any> { return (await api(`deposit/${id}`)).Deposit; }
async function saveDeposit(dep: any, lines: any[]): Promise<any> {
  const body = { ...dep, Line: lines }; delete body.TotalAmt; delete body.MetaData;
  return (await api("deposit", body)).Deposit;
}

/** Take the receipt off its deposit. Returns what is needed to put it back, or throws without having changed anything. */
export async function detachFromDeposit(kind: Kind, doc: QDoc): Promise<DepositHold> {
  assertWritable();
  const links = (doc.raw.LinkedTxn || []).filter((t: any) => t.TxnType === "Deposit");
  if (links.length !== 1) throw new Error(`The receipt is on ${links.length} deposits, so it cannot be moved automatically.`);
  const dep = await getDeposit(String(links[0].TxnId));
  const lines: any[] = dep.Line || [];
  const index = lines.findIndex((l) => linksReceipt(l, kind, doc.id));
  if (index < 0 || lines.filter((l) => linksReceipt(l, kind, doc.id)).length !== 1) throw new Error("Could not find this receipt's own line on its deposit.");
  const line = lines[index];
  if ((line.LinkedTxn || []).length !== 1) throw new Error("The deposit line holds more than one transaction, so it cannot be moved automatically.");
  const hold: DepositHold = { depositId: String(dep.Id), original: JSON.parse(JSON.stringify(dep)), line: JSON.parse(JSON.stringify(line)), index, oldAmount: Number(line.Amount) };
  const after = await saveDeposit(dep, lines.filter((_, i) => i !== index));
  const check = await getDeposit(hold.depositId);
  const expected = round2(Number(hold.original.TotalAmt) - hold.oldAmount);
  if ((check.Line || []).some((l: any) => linksReceipt(l, kind, doc.id)) || Math.abs(Number(check.TotalAmt) - expected) > 0.005) {
    await putBack(kind, doc.id, hold, hold.oldAmount).catch(() => {});
    throw new Error(`The deposit did not change as expected (total ${check.TotalAmt}, expected ${expected}). It was put back.`);
  }
  void after;
  return hold;
}

/** Put the receipt back on its deposit with the receipt's current total, and check the deposit's total and lines. */
export async function putBack(kind: Kind, id: string, hold: DepositHold, receiptTotal: number): Promise<void> {
  assertWritable();
  const dep = await getDeposit(hold.depositId);
  const lines: any[] = (dep.Line || []).filter((l: any) => !linksReceipt(l, kind, id));
  const sign = hold.oldAmount < 0 ? -1 : 1;
  const line = JSON.parse(JSON.stringify(hold.line)); delete line.Id;
  line.Amount = round2(sign * Math.abs(receiptTotal));
  line.LinkedTxn = [{ TxnId: id, TxnType: TXN_TYPE[kind], TxnLineId: hold.line.LinkedTxn?.[0]?.TxnLineId ?? "0" }];
  lines.splice(Math.min(hold.index, lines.length), 0, line);
  await saveDeposit(dep, lines);
  const check = await getDeposit(hold.depositId);
  const expected = round2(Number(hold.original.TotalAmt) - hold.oldAmount + line.Amount);
  const here = (check.Line || []).filter((l: any) => linksReceipt(l, kind, id));
  if (here.length !== 1 || Math.abs(Number(here[0].Amount) - line.Amount) > 0.005 || Math.abs(Number(check.TotalAmt) - expected) > 0.005 || (check.Line || []).length !== (hold.original.Line || []).length)
    throw new Error(`After putting the receipt back, deposit ${hold.depositId} shows total ${check.TotalAmt} (expected ${expected}) and ${(check.Line || []).length} lines (expected ${(hold.original.Line || []).length}).`);
}

// ---------------------------------------------------------------- rollback and failure reasons
/** Put a receipt back to what it was before a fix: its original lines, then its original total tax (worked out the same way as an override,
 *  so a tax that was overridden before stays as it was). Returns the receipt as re-read. */
export async function restore(kind: Kind, id: string, original: any): Promise<QDoc> {
  assertWritable();
  const cur = await reread(kind, id);
  const lines = (original.Line || []).filter((l: any) => l.DetailType !== "SubTotalLineDetail");
  await api(PATH[kind], { Id: id, SyncToken: cur.syncToken, sparse: true, Line: lines });
  await recalc(kind, id);
  const back = await reread(kind, id);
  const wasTax = round2(Number(original.TxnTaxDetail?.TotalTax || 0));
  if (Math.abs(back.tax - wasTax) <= 0.005) return back;
  try { return await overrideTax(kind, id, wasTax); } catch { return back; }
}

/** A short, plain reason for a failed fix, from QuickBooks's message. */
export function explainFailure(err: unknown, ctx?: { taxStillWrong?: boolean; totalStillWrong?: boolean }): string {
  const m = err instanceof Error ? err.message : String(err ?? "");
  if (/activate this item|inactive/i.test(m)) return "A QuickBooks item on the receipt is inactive.";
  if (/stale|syncToken/i.test(m)) return "Someone changed the receipt while the fix was running. Run the check again.";
  if (/period|closing date|closed/i.test(m)) return "The accounting period is closed for this date.";
  if (/not connected|connect/i.test(m)) return "QuickBooks is not connected.";
  if (/writes|ALLOW_PRODUCTION/i.test(m)) return "Saving to the real company is switched off.";
  if (m) return m.length > 160 ? m.slice(0, 160) + "…" : m;
  if (ctx?.taxStillWrong) return "QuickBooks did not take the new tax amount.";
  if (ctx?.totalStillWrong) return "The receipt total still differs from the file after saving.";
  return "Unknown.";
}

/** Where to open a receipt in the QuickBooks web app. */
export function qbLink(kind: Kind, id: string): string {
  const host = ENV === "sandbox" ? "https://app.sandbox.qbo.intuit.com" : "https://app.qbo.intuit.com";
  return `${host}/app/${kind === "sale" ? "salesreceipt" : "refundreceipt"}?txnId=${encodeURIComponent(id)}`;
}

"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { parseSettlement } from "@/lib/settlement";
import { parseSeeMath } from "@/lib/seemath";

type Issue = { field: string; file: string; qbo: string; diff: number; note: string; auto: boolean };
type Verdict = {
  order: string; type: "sale" | "refund"; customer: string; status: "Matched" | "Needs fix" | "Pending review" | "Not found"; scenario: string;
  link?: string; settle: number; fileTax: number | null; qboTotal: number; qboTax: number; taxDiff: number; totalDiff: number; inDeposit: boolean;
  issues: Issue[]; plan: { tax?: { mode: string; total?: number }; untaxShipping?: { name: string }; preview?: { taxFrom: number; taxTo: number; totalFrom: number; totalTo: number; salesTax?: number; shippingTax?: number } }; blockers: string[]; notes: string[];
};
type Row = { order: string; type: "sale" | "refund"; amount: number; fileTax: number | null; fileFreight: number; txnId: string; customer: string; date?: string; depositNo?: string; receivedFrom?: string };
type Result = Verdict & { tried?: string[]; final?: string; after?: Verdict; error?: string; message?: string; reason?: string; rolledBack?: boolean; link?: string; taxToEnter?: number };
type ReadOut = {
  rows: Row[]; skipped: { txnId: string; order: string; status: string; amount: number; reason: string }[]; problems: string[];
  sheets?: string[]; counts: Record<string, number>; missingInQbo: { order: string; type: string; docNumber: string }[]; prefix?: Record<string, string>; notes?: string[]; similar?: { type: string; docNumber: string; date: string; total: number; customer: string }[]; lookedFor?: string;
};
type St = { connected: boolean; companyName: string; environment: string; writesAllowed: boolean };

const money = (n: number | null) => (n === null ? "–" : n.toFixed(2));
const key = (r: { type: string; order: string }) => `${r.type}:${r.order}`;
const chipClass = (s: string) => s.split(/[ ,]/)[0];
async function post(url: string, body: unknown) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: `Server error ${r.status}` }));
  if (!r.ok || j.error) throw new Error(j.error || `Error ${r.status}`);
  return j;
}
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>, stop: () => boolean) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length && !stop()) { const x = items[i++]; await fn(x); } }));
}

const tabs = ["Fixes needed", "Failed", "Review needed", "Matched", "Corrected", "Download"] as const;
type Tab = typeof tabs[number];
function tabFor(v: Result): Tab {
  if (v.error || v.final?.startsWith("Failed") || v.final === "Tax to enter by hand") return "Failed";
  if (v.final === "Skipped") return "Review needed";
  if (v.final === "Corrected, verified") return "Corrected";
  if (v.status === "Needs fix") return v.plan.tax ? "Fixes needed" : "Review needed";
  if (v.status === "Matched") return "Matched";
  return "Review needed";
}

type Mode = "authorize" | "sezzle" | "seemath";
const MODES: Record<Mode, { title: string; hint: string; accept: string }> = {
  authorize: { title: "Authorize.net", hint: "Authorize.net settlement download or output workbook (.xlsx / .csv)", accept: ".xlsx,.xls,.csv" },
  seemath: { title: "See the math", hint: "Any workbook (Authorize.net or Sezzle) with a “See the math” column. Only rows with a value are overridden.", accept: ".xlsx,.xls" },
  sezzle: { title: "Sezzle", hint: "Sezzle workbook (.xlsx). Every tab in it is read.", accept: ".xlsx,.xls" },
};

export default function Home() {
  const [st, setSt] = useState<St | null>(null);
  const [mode, setMode] = useState<Mode>("authorize");
  const [err, setErr] = useState("");
  useEffect(() => {
    fetch("/api/qb/status").then((r) => r.json()).then(setSt).catch(() => {});
    const e = new URLSearchParams(location.search).get("error");
    if (e) setErr(e);
  }, []);
  return (
    <main className="wide">
      <header>
        <div className="brand"><span className="logo">⇄</span><div><h1>Settlement Reconciliation</h1><p className="tagline">Match payment files to QuickBooks, fix differences, download the report</p></div></div>
        <div className="right">
          {st?.connected
            ? <span className="pill"><i className="dot" />{st.companyName} <em>{st.environment}</em></span>
            : <span className="pill off">QuickBooks not connected</span>}
          {st?.connected
            ? <button className="link" onClick={async () => { await post("/api/qb/disconnect", {}); location.reload(); }}>Disconnect</button>
            : <a className="btn small" href="/api/qb/connect">Connect to QuickBooks</a>}
          <button className="link" onClick={async () => { await post("/api/logout", {}); location.href = "/login"; }}>Log out</button>
        </div>
      </header>
      {err && <div className="alert">{err}</div>}
      {st?.connected && !st.writesAllowed && <div className="note">Read-only: changes to this QuickBooks company are switched off. You can still run checks.</div>}
      <nav className="mode-tabs" aria-label="File type">
        {(Object.keys(MODES) as Mode[]).map((m) => <button key={m} aria-current={mode === m ? "page" : undefined} onClick={() => setMode(m)}>{MODES[m].title}</button>)}
      </nav>
      {/* both stay mounted so switching tabs never loses a file that was already checked */}
      {(Object.keys(MODES) as Mode[]).map((m) => <div key={m} hidden={mode !== m}><Processor mode={m} st={st} /></div>)}
    </main>
  );
}

function Processor({ mode, st }: { mode: Mode; st: St | null }) {
  const cfg = MODES[mode];
  const base = mode === "seemath" ? "/api/seemath" : "/api";
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [read, setRead] = useState<ReadOut | null>(null);
  const [popup, setPopup] = useState(false);
  const [res, setRes] = useState<Record<string, Result>>({});
  const [progress, setProgress] = useState<{ done: number; total: number; label: string } | null>(null);
  const [tab, setTab] = useState<Tab | null>(null);
  const [fileName, setFileName] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const cancel = useRef(false);

  useEffect(() => {
    // closing the page in the middle of a run would leave it half done
    if (!progress && !busy) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [progress, busy]);

  async function upload(f: File) {
    setErr(""); setRead(null); setRes({}); setTab(null); setFileName(f.name); setOpen(null); setBusy("Reading the file in your browser…");
    try {
      // The file is read here in the browser (the output workbooks are over 5 MB, more than the server accepts);
      // only the small list of rows goes to the server.
      if (!/\.(xlsx|xls|csv)$/i.test(f.name)) throw new Error("Please choose an .xlsx or .csv file.");
      await new Promise((r) => setTimeout(r, 60)); // let the "please wait" message appear before the heavy work starts
      const settlement = mode === "seemath" ? parseSeeMath(await f.arrayBuffer()) : parseSettlement(await f.arrayBuffer());
      if (mode !== "seemath" && settlement.source && settlement.source !== mode) throw new Error(mode === "sezzle"
        ? "This looks like an Authorize.net file. Please use the Authorize.net tab for it."
        : "This looks like a Sezzle workbook. Please use the Sezzle tab for it.");
      if (mode !== "authorize" && !settlement.rows.length && !settlement.problems.length) throw new Error("No Sezzle orders were found in this file.");
      setBusy(`Looking up ${settlement.rows.length} order(s) in QuickBooks…`);
      const r = await fetch("/api/read", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settlement }) });
      const j = await r.json().catch(() => ({ error: `Server error ${r.status}` }));
      if (!r.ok || j.error) throw new Error(j.error || "Could not read the file.");
      setRead({ ...j, sheets: settlement.sheets });
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setBusy("");
  }

  const withPrefix = (row: Row) => (read?.prefix && read.prefix[row.type] !== undefined ? { ...row, prefix: read.prefix[row.type] } : row);

  async function runChecks() {
    if (!read) return;
    cancel.current = false; setErr(""); setRes({}); setTab(null);
    let done = 0;
    setProgress({ done, total: read.rows.length, label: "Checking against QuickBooks" });
    await pool(read.rows, 2, async (row) => {
      try {
        const v = (await post(`${base}/check`, { row: withPrefix(row) })) as Verdict;
        setRes((p) => ({ ...p, [key(row)]: v }));
      } catch (e) {
        setRes((p) => ({ ...p, [key(row)]: { ...(blankFor(row)), error: e instanceof Error ? e.message : String(e) } }));
      }
      setProgress({ done: ++done, total: read.rows.length, label: "Checking against QuickBooks" });
    }, () => cancel.current);
    setProgress(null);
  }

  function blankFor(row: Row): Result {
    return { order: row.order, type: row.type, customer: row.customer, status: "Pending review", scenario: "-", settle: Math.abs(row.amount), fileTax: row.fileTax, qboTotal: 0, qboTax: 0, taxDiff: 0, totalDiff: 0, inDeposit: false, issues: [], plan: {}, blockers: [], notes: [] };
  }

  async function fixOne(row: Row): Promise<string> {
    const k = key(row);
    try {
      const j = await post(`${base}/fix`, { row: withPrefix(row) });
      if (j.verified) {
        // QuickBooks sometimes changes the tax back a few seconds after saving: read it again (a separate short request) before calling it done
        await new Promise((r) => setTimeout(r, 4000));
        try {
          const v2 = (await post(`${base}/check`, { row: withPrefix(row) })) as Verdict;
          if (v2.status !== "Matched") { j.verified = false; j.applied = true; j.message = `Saved, but QuickBooks changed it back within seconds (tax now ${money(v2.qboTax)}, total ${money(v2.qboTotal)}). Check the receipt and fix again.`; j.after = v2; }
        } catch { /* the final verification at the end of Fix all reads it again */ }
      }
      const fin = j.verified ? "Corrected, verified" : j.manualTax ? "Tax to enter by hand" : j.refused ? "Failed" : j.applied ? "Failed, check by hand" : "";
      setRes((p) => ({ ...p, [k]: { ...j.after, plan: j.before.plan, issues: j.applied ? j.before.issues : j.after.issues, blockers: j.after.blockers, final: fin || undefined, after: j.applied ? j.after : undefined, message: j.message, reason: j.reason, rolledBack: j.rolledBack, link: j.link, taxToEnter: j.taxToEnter, tried: j.tried, taxDiff: j.applied ? j.before.taxDiff : j.after.taxDiff, qboTax: j.before.qboTax, qboTotal: j.before.qboTotal } }));
      return fin;
    } catch (e) {
      // The request can end in an error (for example a timeout) after QuickBooks has already saved the change.
      // So read the receipt again before calling it failed.
      try {
        await new Promise((r) => setTimeout(r, 4000));
        const v = (await post(`${base}/check`, { row: withPrefix(row) })) as Verdict;
        if (v.status === "Matched") {
          setRes((p) => ({ ...p, [k]: { ...v, final: "Corrected, verified", after: v, message: "The page lost the answer (" + (e instanceof Error ? e.message : String(e)) + "), but QuickBooks was read again and now matches the file.", plan: p[k]?.plan ?? v.plan, issues: p[k]?.issues ?? [] } }));
          return "Corrected, verified";
        }
      } catch { /* fall through to Failed */ }
      setRes((p) => ({ ...p, [k]: { ...p[k], final: "Failed", error: e instanceof Error ? e.message : String(e) } }));
      return "Failed";
    }
  }

  async function recheckOne(row: Row) {
    const k = key(row);
    try { const v = (await post(`${base}/check`, { row: withPrefix(row) })) as Verdict; setRes((p) => ({ ...p, [k]: v })); }
    catch (e) { setRes((p) => ({ ...p, [k]: { ...p[k], error: e instanceof Error ? e.message : String(e) } })); }
  }

  function skipOne(row: Row, on: boolean) {
    const k = key(row);
    setRes((p) => ({ ...p, [k]: { ...p[k], final: on ? "Skipped" : undefined } }));
  }

  /** Read every "Corrected" receipt from QuickBooks again (read-only). Anything that no longer matches the file moves back to Fixes needed. */
  async function verifyCorrected(rows?: Row[], settle = false) {
    if (!read) return;
    const todo = rows ?? read.rows.filter((r) => res[key(r)]?.final === "Corrected, verified");
    if (!todo.length) return;
    cancel.current = false; let done = 0, changed = 0;
    setProgress({ done, total: todo.length, label: "Final verification of corrected receipts" });
    if (settle) await new Promise((r) => setTimeout(r, 5000)); // let QuickBooks finish its background recalculation first
    await pool(todo, 2, async (row) => {
      try {
        const v = (await post(`${base}/check`, { row: withPrefix(row) })) as Verdict;
        if (v.status !== "Matched") changed++;
        setRes((p) => (v.status === "Matched" ? { ...p, [key(row)]: { ...p[key(row)], notes: [...(p[key(row)]?.notes || []), "Re-checked: still matches QuickBooks."] } } : { ...p, [key(row)]: v }));
      } catch { /* leave as it was */ }
      setProgress({ done: ++done, total: todo.length, label: "Final verification of corrected receipts" });
    }, () => cancel.current);
    setProgress(null);
    if (changed) setErr(`${changed} corrected receipt(s) no longer match QuickBooks. They are back in Fixes needed / Review needed.`);
  }

  async function fixAll() {
    if (!read) return;
    const todo = read.rows.filter((r) => { const v = res[key(r)]; return v && tabFor(v) === "Fixes needed" && !v.final; });
    if (!todo.length) return;
    if (!confirm(`Apply the planned fix to ${todo.length} receipt(s) in QuickBooks?\n\nEach one is re-checked, saved and verified.`)) return;
    cancel.current = false; setTab(null); let done = 0;
    setProgress({ done, total: todo.length, label: "Fixing receipts in QuickBooks" });
    let failsInARow = 0; const fixed: Row[] = [];
    await pool(todo, 1, async (row) => {
      const f = await fixOne(row);
      setProgress({ done: ++done, total: todo.length, label: "Fixing receipts in QuickBooks" });
      if (f === "Corrected, verified") fixed.push(row);
      if (f === "Failed, check by hand") { cancel.current = true; setErr("Stopped: a receipt could not be put back automatically. Open it in QuickBooks and check it before going on."); }
      failsInARow = f.startsWith("Failed") ? failsInARow + 1 : 0;
      if (failsInARow >= 3) { cancel.current = true; setErr("Stopped: 3 fixes in a row failed. Look at the failed rows before going on."); }
    }, () => cancel.current);
    setProgress(null);
    if (fixed.length) await verifyCorrected(fixed, true); // after all the fixes: read every fixed receipt again
  }

  /** Every row that is not matched or fixed, with the reason and the exact change it needs, so nothing is lost. */
  function needsPerson() {
    const q = (x: string) => `"${String(x ?? "").replace(/"/g, '""')}"`;
    const rows = Object.values(res).filter((v) => tabFor(v) !== "Matched" && tabFor(v) !== "Corrected");
    const head = ["Order", "Type", "Status", "File amount", "File tax", "QBO total", "QBO tax", "TaxDiff", "Change needed", "Reason"];
    const lines = rows.map((v) => [v.order, v.type, v.final || v.status, money(v.settle), money(v.fileTax), v.status === "Not found" ? "" : money(v.qboTotal), v.status === "Not found" ? "" : money(v.qboTax), v.status === "Not found" ? "" : money(v.taxDiff),
      v.final === "Skipped" ? "Skipped: " + summary({ ...v, final: undefined }) : summary(v), [v.reason, v.error, ...v.blockers].filter(Boolean).join(" | ")].map(q).join(","));
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([[head.map(q).join(","), ...lines].join("\n")], { type: "text/csv" })); a.download = "needs-a-person.csv"; a.click();
  }

  async function report() {
    const r = await fetch(`${base}/report`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ results: (read ? read.rows : []).map((r) => res[key(r)]).filter(Boolean) }) });
    if (!r.ok) return setErr("Could not build the report.");
    const a = document.createElement("a"); a.href = URL.createObjectURL(await r.blob()); const cd = r.headers.get("Content-Disposition") || ""; a.download = (cd.match(/filename="([^"]+)"/) || [])[1] || "output.xlsx"; a.click();
  }

  const list = useMemo(() => (read ? read.rows.map((r) => ({ row: r, v: res[key(r)] })) : []), [read, res]);
  const label = (x: Result) => x.final || x.status;
  const groups = useMemo(() => {
    const g: Record<Tab, typeof list> = { "Fixes needed": [], Failed: [], "Review needed": [], Matched: [], Corrected: [], Download: [] };
    for (const e of list) if (e.v) g[tabFor(e.v)].push(e);
    return g;
  }, [list]);
  const needFix = groups["Fixes needed"].length, failed = groups.Failed.length, review = groups["Review needed"].length;
  const matched = groups.Matched.length, corrected = groups.Corrected.length, checked = Object.keys(res).length;
  const activeTab: Tab = progress ? "Fixes needed" : tab ?? (needFix ? "Fixes needed" : failed ? "Failed" : review ? "Review needed" : "Download");
  const tabCounts: Record<Tab, number | null> = { "Fixes needed": needFix, Failed: failed, "Review needed": review, Matched: matched, Corrected: corrected, Download: null };
  const canFix = !!st?.writesAllowed;
  const working = !!progress;

  const renderTable = (items: { row: Row; v?: Result }[], showActions = true) => (
              <div className="table-scroll"><table>
                <thead><tr><th>Order</th><th>Type</th><th>Status</th><th className="num">File amount</th><th className="num">QBO total</th><th className="num">File tax</th><th className="num">QBO tax</th><th className="num">TaxDiff</th><th>What will change</th>{showActions && <th>Actions</th>}</tr></thead>
                <tbody>
                  {items.map(({ row, v }) => v ? (
                    <Fragment2 key={key(row)} open={open === key(row)} columns={showActions ? 10 : 9}
                      cells={<>
                        <td>{v.link ? <a className="receipt-link" href={v.link} target="_blank" rel="noreferrer">{v.order}</a> : <b>{v.order}</b>}</td><td>{v.type === "sale" ? "Sale" : "Refund"}</td>
                        <td><span className={"chip " + chipClass(label(v))}>{label(v)}</span>{v.inDeposit && <span className="chip dep">In deposit</span>}</td>
                        <td className="num">{money(v.settle)}</td><td className="num">{v.qboTotal ? money(v.qboTotal) : "-"}</td>
                        <td className="num">{money(v.fileTax)}</td><td className="num">{money(v.qboTax)}</td>
                        <td className="num">{v.status === "Not found" ? "–" : v.after ? money(v.after.taxDiff) : money(v.taxDiff)}</td>
                        <td className="small">{summary(v)}
                          {(v.final?.startsWith("Failed") || v.final === "Tax to enter by hand" || v.blockers.length > 0 || v.issues.length > 0 || !!v.reason) &&
                            <button type="button" className="link receipt-details" onClick={() => setOpen(open === key(row) ? null : key(row))}>{open === key(row) ? "Hide details" : "View details"}</button>}
                        </td>
                        {showActions && <td className="nowrap">
                          {v.status === "Needs fix" && !v.final && <><button className="btn small" disabled={!canFix || working} onClick={() => fixOne(row)}>Fix</button> <button className="btn small ghost" disabled={working} onClick={() => skipOne(row, true)}>Skip</button></>}
                          {v.final === "Skipped" && <button className="btn small ghost" onClick={() => skipOne(row, false)}>Undo skip</button>}
                          {(v.final?.startsWith("Failed") || v.final === "Tax to enter by hand") && <button className="btn small" disabled={working} onClick={() => recheckOne(row)}>Check again</button>}
                        </td>}
                      </>}
                      detail={<div>
                        {v.error && <div className="alert">{v.error}</div>}
                        {v.message && <p className="small">{v.message}</p>}
                        {v.reason && <p className="small"><b>Reason:</b> {v.reason}</p>}
                        {v.taxToEnter !== undefined && v.link && <p className="small">Open QuickBooks, choose <strong>See the math → Edit tax manually</strong>, enter <strong>{money(v.taxToEnter)}</strong>, reason Other, Apply override, save, then select Check again. <a href={v.link} target="_blank" rel="noreferrer">Open receipt</a></p>}
                        {!!v.tried?.length && <><b>What was tried</b><ul>{v.tried.map((t, n) => <li key={n}>{t}</li>)}</ul></>}
                        {v.blockers.length > 0 && <><b>Needs a person because</b><ul>{v.blockers.map((b, i) => <li key={i}>{b}</li>)}</ul></>}
                        {v.issues.length > 0 && <><b>Differences</b><ul>{v.issues.map((i, n) => <li key={n}>{i.field}: File {i.file}, QuickBooks {i.qbo}. {i.note}{i.auto ? "" : " (manual)"}</li>)}</ul></>}
                        {v.after && <p className="small">After saving: QuickBooks total {money(v.after.qboTotal)}, tax {money(v.after.qboTax)}, TaxDiff {money(v.after.taxDiff)}.</p>}
                      </div>} />
                  ) : null)}
                </tbody>
              </table></div>
  );

  return (
    <>
      {err && <div className="alert">{err}</div>}

      <section className="card">
        <h2><b>1</b> Upload {cfg.title} file</h2>
        <label className={"drop" + (busy ? " busy" : "")}>
          {busy ? <><span className="spinner" /><strong>{busy}</strong><span>Please wait, this can take a little while. Do not close the page.</span><div className="bar indeterminate"><i /></div></>
            : <><strong>{read ? fileName : `Choose the ${cfg.title} file`}</strong><span>{read ? "Click to replace the file" : cfg.hint}</span></>}
          <input type="file" hidden accept={cfg.accept} disabled={!!busy || working || !st?.connected} onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void upload(file); }} />
        </label>
        {!st?.connected && <p className="small muted">Connect to QuickBooks first.</p>}
        {read && (
          <>
            <p className="upload-counts">{read.rows.length} receipts · {read.rows.filter((r) => r.type === "refund").length} refunds{read.skipped.length ? ` · ${read.skipped.length} skipped` : ""}{read.sheets ? ` · ${read.sheets.length} tab(s) read` : ""}</p>
            {read.problems.map((p, i) => <div key={i} className="note">{p}</div>)}
            {read.missingInQbo.length > 0 && <button className="link" onClick={() => setPopup(true)}>{read.missingInQbo.length} order(s) not in QuickBooks – see the list</button>}
            <div className="upload-actions">
              <button className="btn" disabled={working || !read.rows.length} onClick={runChecks}>{working && progress?.label.startsWith("Checking") ? "Checking…" : checked ? "Run check again" : "Run check"}</button>
            </div>
          </>
        )}
      </section>

      {(checked > 0 || progress) && (
        <section className="card reconciliation-results">
          <div className="section-heading">
            <h2><b>2</b> Check against QuickBooks</h2>
            {needFix > 0 && <button className="btn" disabled={!canFix || working} onClick={fixAll}>Fix all ({needFix})</button>}
          </div>
          <nav aria-label="Reconciliation results" className="result-tabs">
            {tabs.map((name) => <button key={name} aria-current={activeTab === name ? "page" : undefined} disabled={working} onClick={() => { setTab(name); setOpen(null); }}>
              {name}{tabCounts[name] !== null && <span>{tabCounts[name]}</span>}
            </button>)}
          </nav>
          {progress && <div className="run-progress">
            <p className="working"><span className="spinner" /> {progress.label}… please wait <b>{Math.round((progress.done / Math.max(1, progress.total)) * 100)}%</b></p>
            <div role="progressbar" aria-valuenow={progress.done} aria-valuemin={0} aria-valuemax={progress.total} className="bar"><i style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }} /></div>
            <div className="section-heading"><p className="small muted">{progress.done} of {progress.total} receipts. Please keep this page open.</p><button className="link" onClick={() => { cancel.current = true; }}>Stop after current receipt</button></div>
          </div>}
          {activeTab === "Download" ? (
            <div className="download-panel">
              <h3>Download results</h3>
              <p>{corrected} corrected · {matched} matched · {failed + review + needFix} unresolved</p>
              <div className="row-actions">
                {corrected > 0 && <button className="btn ghost" disabled={working} onClick={() => verifyCorrected()}>Re-check corrected receipts ({corrected})</button>}
                <button className="btn" disabled={working} onClick={report}>Download output file (Excel)</button>
                {failed + review + needFix > 0 && <button className="btn ghost" disabled={working} onClick={needsPerson}>Download list for a person (CSV)</button>}
              </div>
            </div>
          ) : (
            groups[activeTab].length ? renderTable(groups[activeTab], activeTab !== "Matched" && activeTab !== "Corrected") : !working && <p className="empty-state">No receipts in {activeTab.toLowerCase()}.</p>
          )}
        </section>
      )}

      {popup && read && (
        <div className="modal-bg" onClick={() => setPopup(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Not found in QuickBooks</h2>
            <p className="small">These {read.missingInQbo.length} order(s) from the file are not in QuickBooks. They will not be created. The other rows can still be checked.</p>
            {read.similar && read.similar.length > 0 && <div className="alert">Every order is missing, but QuickBooks has {read.similar.map((f) => `“${f.docNumber}”`).join(", ")} for the first order, while the app looked for “{read.lookedFor}”. The number format is different: set <b>DOC_PREFIX_SALE</b> in Vercel to the text before the order number (or <b>none</b> if there is none) and redeploy.</div>}
            <ul>{read.missingInQbo.map((m) => <li key={m.docNumber}>{m.docNumber} <span className="muted">({m.type})</span></li>)}</ul>
            <button className="btn" onClick={() => setPopup(false)}>OK, continue</button>
          </div>
        </div>
      )}
    </>
  );
}

function summary(v: Result) {
  if (v.final === "Corrected, verified") return "Saved and verified";
  if (v.final && v.final.startsWith("Failed") && v.message) return v.message;
  if (v.final === "Tax to enter by hand") return `Enter tax ${money(v.taxToEnter || 0)} by hand in QuickBooks (see the math, edit tax manually, reason: Other, apply override), then check again`;
  if (v.status === "Pending review" || v.status === "Not found") return v.blockers[0] || v.error || "";
  if (!v.plan.tax) return "";
  const pv = v.plan.preview, d = pv ? pv.taxTo - pv.taxFrom : 0;
  const amt = pv ? ` Tax ${money(pv.taxFrom)} → ${money(pv.taxTo)} (${d >= 0 ? "+" : "−"}${money(Math.abs(d))}); total ${money(pv.totalFrom)} → ${money(pv.totalTo)}.` : "";
  if (v.plan.tax.mode === "remove") return "Remove tax (untick Taxable on every line)." + amt;
  const rule = pv?.shippingTax && pv.shippingTax > 0 && pv.salesTax !== undefined ? ` Enter ${money(pv.salesTax)} as sales tax in See the math (file tax ${money(pv.taxTo)} − tax on shipping ${money(pv.shippingTax)}); QuickBooks adds the shipping tax.` : "";
  return (v.plan.untaxShipping ? `Make ${v.plan.untaxShipping.name} non-taxable.` : "Override the tax amount.") + amt + rule;
}

function Fragment2({ cells, detail, open, columns }: { cells: React.ReactNode; detail: React.ReactNode; open: boolean; columns: number }) {
  return (<><tr>{cells}</tr>{open && <tr className="detail"><td colSpan={columns}>{detail}</td></tr>}</>);
}

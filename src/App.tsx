import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BRIEF_PREFIXES, formatMoney, formatPct, formatUnitPrice, type CompareRow } from "./lib/pricing.ts";
import { SCENARIOS, DEFAULT_SCENARIO } from "./lib/scenarios.ts";
import type { AnalyzeResponse, QueryLogDTO, SavedBriefDTO } from "./lib/types.ts";
import { groupQueries } from "./lib/queryGroups.ts";
import { HISTORY_SQL_SHOWN } from "./lib/sqlShown.ts";
import { fetchBriefs, fetchHistory, runAnalyze, saveBriefApi, type HistoryPointDTO } from "./client/api.ts";

const ROWS_VISIBLE = 5;
type Filter = "all" | "spike" | "drop" | "trap";

const MESSY_PREV = [
  "Whl milk 1 gal x18 @ $4.29 — Northside Dairy Co.",
  "Avos Hass 48ct case x2 @ $72.00 — Pier Street Produce",
  "Cold brew conc 64oz x3 @ $21.50 — Tidewater Coffee Roasters",
  "\"Croissant dough, butter\", 2, 60ct case, 54.00, Gull & Grain Supply",
  "Paper straws 250ct x2 @ $9.80 — Bayline Paper Supply",
  "Sugar-free van syr 750ml x4 @ $8.10 — Gull & Grain Supply",
].join("\n");
const MESSY_CUR = [
  "WHOLE MILK 1gal qty 18  $4.62 — Northside Dairy Co.",
  "Avocados 48 ct x2 @ $61.20 — Pier Street Produce",
  "Cold Brew Concentrate 4 x 64 fl oz case x1 @ $88.40 — Tidewater Coffee Roasters",
  "\"Croissant dough, butter\", 2, 60ct case, 57.60, Gull & Grain Supply",
  "Paper straws 500ct x1 @ $18.90 — Bayline Paper Supply",
  "Vanilla syrup SF 750 ml x4 @ $9.05 — Gull & Grain Supply",
].join("\n");

const fmtMs = (n: number) => n.toLocaleString("en-US") + " ms";

const unitStr = (v: number, unit: string) => (Number.isFinite(v) ? formatUnitPrice(v) + "/" + unit : "—");

function badgeFor(r: CompareRow): { text: string; cls: string } {
  if (r.status === "unit_mismatch") return { text: "Unit mismatch caught", cls: "trap" };
  if (r.packTrap) return { text: "Pack mismatch caught", cls: "trap" };
  if (r.status === "spike") return { text: "Real spike", cls: "spike" };
  if (r.status === "drop") return { text: "Real drop", cls: "drop" };
  if (r.status === "new") return { text: "New item", cls: "muted" };
  if (r.status === "gone") return { text: "Not ordered", cls: "muted" };
  return { text: "Steady", cls: "muted" };
}

const NUM_TOKEN = /([+−-]?\$?\d[\d,]*(?:\.\d+)?%?(?:\/(?:L|lb|ea|wk))?)/g;
/** Keep "−$12.96/wk"-style tokens on one line and give them tabular figures. */
function withNumbers(text: string) {
  // Only the headline figures (percent moves and $/wk impacts) are bold; other numbers stay regular weight.
  return text.split(NUM_TOKEN).map((part, i) => (i % 2 === 1 ? <span key={i} className={"num-tok" + (/%|\/wk/.test(part) ? " key" : "")}>{part}</span> : part));
}

const REASONS: Record<string, string> = {
  "gateway-not-injected": "AI Gateway credentials are not injected in this environment (local preview) — deterministic brief used",
  "rate-limited": "rate limit reached (6 AI calls/min per visitor) — deterministic brief used",
  "all items matched deterministically": "not needed — all items matched deterministically",
};
const reasonText = (r: string | null) => (r ? REASONS[r] ?? r : "");

function initialParams() {
  if (typeof window === "undefined") return { scenario: DEFAULT_SCENARIO.id, paste: false };
  const p = new URLSearchParams(window.location.search);
  const s = p.get("scenario");
  return { scenario: SCENARIOS.some((x) => x.id === s) ? s! : DEFAULT_SCENARIO.id, paste: p.has("paste") };
}
const INITIAL = initialParams();

function scrollToId(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

export default function App() {
  const [scenarioId, setScenarioId] = useState<string>(INITIAL.scenario);
  const [data, setData] = useState<AnalyzeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pasteOpen, setPasteOpen] = useState(INITIAL.paste);
  const [prevText, setPrevText] = useState("");
  const [curText, setCurText] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [showAllRows, setShowAllRows] = useState(false);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [history, setHistory] = useState<Record<string, HistoryPointDTO[] | "loading">>({});
  const [briefs, setBriefs] = useState<SavedBriefDTO[]>([]);
  const [briefTotal, setBriefTotal] = useState(0);
  const [briefsDb, setBriefsDb] = useState<boolean | null>(null);
  const [showAllBriefs, setShowAllBriefs] = useState(false);
  const [openBrief, setOpenBrief] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveMsg, setSaveMsg] = useState("");
  const [hoodOpen, setHoodOpen] = useState(() => typeof window === "undefined" || window.innerWidth > 640);
  const [extraQueries, setExtraQueries] = useState<QueryLogDTO[]>([]);
  const reqId = useRef(0);

  const load = useCallback(async (input: { scenarioId?: string; prevText?: string; curText?: string }) => {
    const id = ++reqId.current;
    setLoading(true);
    setError(null);
    try {
      const r = await runAnalyze(input);
      if (id !== reqId.current) return;
      setData(r);
      setShowAllRows(false);
      setFilter("all");
      setOpenKey(null);
      setSaveState("idle");
      setExtraQueries([]);
    } catch (e) {
      if (id === reqId.current) setError((e as Error).message);
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, []);

  const loadBriefs = useCallback(async () => {
    const r = await fetchBriefs();
    setBriefs(r.briefs);
    setBriefTotal(r.total);
    setBriefsDb(r.dbConnected);
    if (r.queries?.length) setExtraQueries((q) => [...q, ...r.queries]);
  }, []);

  useEffect(() => {
    void load({ scenarioId: INITIAL.scenario });
    void loadBriefs();
  }, [load, loadBriefs]);

  const pickScenario = (id: string) => {
    setScenarioId(id);
    window.history.replaceState(null, "", id === DEFAULT_SCENARIO.id ? "/" : "/?scenario=" + id);
    setPasteOpen(false);
    void load({ scenarioId: id });
  };

  const rowsByKey = useMemo(() => new Map((data?.rows ?? []).map((r) => [r.key, r])), [data]);
  const spike = data?.summary.biggestSpike ? rowsByKey.get(data.summary.biggestSpike) : undefined;
  const drop = data?.summary.biggestDrop ? rowsByKey.get(data.summary.biggestDrop) : undefined;
  const windowLabel = data ? data.context.curLabel + " vs " + data.context.prevLabel : "";

  const filtered = useMemo(() => {
    const rows = data?.rows ?? [];
    if (filter === "spike") return rows.filter((r) => r.status === "spike");
    if (filter === "drop") return rows.filter((r) => r.status === "drop");
    if (filter === "trap") return rows.filter((r) => r.packTrap);
    return rows;
  }, [data, filter]);
  const visibleRows = showAllRows ? filtered : filtered.slice(0, ROWS_VISIBLE);

  const jumpToRow = (key: string | undefined, f: Filter) => {
    setFilter(f);
    setShowAllRows(true);
    if (key) { setHighlight(key); setTimeout(() => setHighlight(null), 2200); }
    setTimeout(() => (key ? document.getElementById("row-" + key)?.scrollIntoView({ behavior: "smooth", block: "center" }) : scrollToId("compare")), 50);
  };

  const toggleRow = async (key: string) => {
    if (openKey === key) { setOpenKey(null); return; }
    setOpenKey(key);
    if (!history[key]) {
      setHistory((h) => ({ ...h, [key]: "loading" }));
      const r = await fetchHistory(key, data?.scenarioId ?? null);
      setHistory((h) => ({ ...h, [key]: r.points }));
      if (r.queries?.length) setExtraQueries((q) => [...q, ...r.queries]);
    }
  };

  const copyBrief = async () => {
    if (!data) return;
    const text = data.context.shop + " — Monday Ops Brief (" + windowLabel + ")\n" + data.brief.lines.join("\n");
    try { await navigator.clipboard.writeText(text); } catch {
      const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const saveBrief = async () => {
    if (!data) return;
    setSaveState("saving");
    try {
      const r = await saveBriefApi({
        shop: data.context.shop, scenario: data.scenarioId ?? "pasted", weekWindow: windowLabel, lines: data.brief.lines,
        facts: data.facts, source: data.brief.source, model: data.brief.model,
        prevSnapshotId: data.snapshots.prevId, curSnapshotId: data.snapshots.curId,
      });
      setSaveState("saved");
      setSaveMsg(r.saved.inserted === false ? "Already saved as brief #" + r.saved.id + " — refreshed, no duplicate stored" : "Saved as brief #" + r.saved.id + " in Netlify Database");
      setExtraQueries((q) => [...q, ...r.queries]);
      await loadBriefs();
    } catch (e) {
      setSaveState("error");
      setSaveMsg((e as Error).message);
    }
  };

  const allQueries = useMemo(() => groupQueries([...(data?.hood.db.queries ?? []), ...extraQueries]), [data, extraQueries]);
  const ai = data?.hood.ai;
  const gwActive = Boolean(ai && (ai.gatewayInjected || ai.viaNetlifyGateway || ai.brief.cacheHit || ai.normalize.cacheHit || ai.brief.source === "ai-gateway"));
  const gwText = !data ? "" : data.hood.offline ? "offline preview" : gwActive
    ? "credentials injected" + (ai!.brief.cacheHit ? " · cache hit" : ai!.brief.ok ? " · live call" : "")
    : "not active here";
  const spikeCls = spike ? "spike-text" : "neutral-text";
  const dropCls = drop ? "drop-text" : "neutral-text";
  const impact = data?.summary.weeklyImpact ?? 0;
  const impactCls = impact >= 10 ? "spike-text" : impact <= -10 ? "drop-text" : "neutral-text";
  const visibleBriefs = showAllBriefs ? briefs : briefs.slice(0, ROWS_VISIBLE);
  const parseErrors = data ? [...data.parse.prev.errors.map((e) => ({ ...e, week: "Last week" })), ...data.parse.cur.errors.map((e) => ({ ...e, week: "This week" }))] : [];

  return (
    <div className="page">
      <header className="masthead">
        <div className="brand">
          <div className="mark" aria-hidden="true"><span /><span /><span /></div>
          <div>
            <h1>Shop Brief</h1>
            <p className="tagline">Vendor price spikes, pack-size traps, and a <span className="nowrap">5-line</span> Monday ops brief.</p>
          </div>
        </div>
        <div className="mast-right">
          <span className="chip shop">Harbor Roast Cafe · fictional demo</span>
          <button className="link-btn" onClick={() => { setHoodOpen(true); scrollToId("hood"); }}>Under the hood ↓</button>
        </div>
      </header>

      <nav className="scenarios" aria-label="Sample scenarios">
        <span className="eyebrow">Try a week:</span>
        {SCENARIOS.map((s) => (
          <button key={s.id} className={"pill" + (!pasteOpen && scenarioId === s.id && data?.scenarioId === s.id ? " active" : "")}
            onClick={() => pickScenario(s.id)} title={s.blurb}>{s.title}</button>
        ))}
        <button className={"pill outline" + (pasteOpen ? " active" : "")} onClick={() => setPasteOpen((o) => !o)}>Paste your own CSV</button>
      </nav>

      <p className="window-line" aria-live="polite">{windowLabel ? <>Comparing <b>{windowLabel}</b><span className="hide-sm"> · fictional demo data</span></> : "Loading this week's comparison…"}</p>

      {pasteOpen && (
        <section className="card paste" aria-label="Paste your own data">
          <div className="paste-head">
            <div>
              <h2>Paste two weeks of vendor lines</h2>
              <p className="muted small">CSV, tab-separated or free-form receipt lines — <code>Item, Qty, Unit/Pack, Price, Vendor</code> or
                {" "}<code>Oat milk 12x1L case x4 @ $45.36 — Northside Dairy</code>. Price is per pack; add a "Total" header column for extended prices.</p>
            </div>
            <button className="btn ghost" onClick={() => { setPrevText(MESSY_PREV); setCurText(MESSY_CUR); }}>Fill a messy example</button>
          </div>
          <div className="paste-grid">
            <label>Last week<textarea value={prevText} onChange={(e) => setPrevText(e.target.value)} rows={7} spellCheck={false}
              placeholder={"Item, Qty, Unit/Pack, Price, Vendor\nWhole milk, 18, 1 gal, 4.29, Northside Dairy"} /></label>
            <label>This week<textarea value={curText} onChange={(e) => setCurText(e.target.value)} rows={7} spellCheck={false}
              placeholder={"Whole milk 12x1L case x2 @ $22.20 — Northside Dairy"} /></label>
          </div>
          <div className="paste-foot">
            <p className="muted small">Sales, labor and bills use Harbor Roast's fictional numbers. Lines you paste are stored in this demo's Netlify Database to build price history — don't paste personal data.</p>
            <button className="btn primary" disabled={!prevText.trim() || !curText.trim() || loading}
              onClick={() => { setScenarioId(""); void load({ prevText, curText }); }}>Compare & write brief</button>
          </div>
        </section>
      )}

      {error && <div className="alert" role="alert">{error}</div>}

      <section className={"stats" + (loading ? " dim" : "")} aria-label="Summary" aria-busy={loading}>
        <button className="stat" onClick={() => jumpToRow(spike?.key, "spike")} disabled={!data}>
          <span className="stat-label">Biggest spike</span>
          <span className={"stat-value " + (data ? spikeCls : "pending")}>{!data ? "…" : spike ? formatPct(spike.truePct!) : "None"}</span>
          <span className="stat-sub">{!data ? "Checking prices…" : spike ? spike.item + " · " + formatMoney(spike.impact, { sign: true }) + "/wk" : "No like-for-like increases"}</span>
        </button>
        <button className="stat" onClick={() => jumpToRow(drop?.key, "drop")} disabled={!data}>
          <span className="stat-label">Biggest drop</span>
          <span className={"stat-value " + (data ? dropCls : "pending")}>{!data ? "…" : drop ? formatPct(drop.truePct!) : "None"}</span>
          <span className="stat-sub">{!data ? "Checking prices…" : drop ? drop.item + " · " + formatMoney(drop.impact, { sign: true }) + "/wk" : "No like-for-like decreases"}</span>
        </button>
        <button className="stat" onClick={() => jumpToRow(undefined, "trap")} disabled={!data}>
          <span className="stat-label">Pack traps caught</span>
          <span className={"stat-value " + (data ? "trap-text" : "pending")}>{data?.summary.packTraps ?? "…"}</span>
          <span className="stat-sub">{data && data.summary.falseAlarmAvoided > 0 ? formatMoney(data.summary.falseAlarmAvoided) + " of fake moves filtered" : "Sticker vs per-unit price checked"}</span>
        </button>
        <button className="stat" onClick={() => { setFilter("all"); scrollToId("compare"); }} disabled={!data}>
          <span className="stat-label">Est. weekly impact</span>
          <span className={"stat-value " + (data ? impactCls : "pending")}>{data ? formatMoney(data.summary.weeklyImpact, { sign: true }) : "…"}</span>
          <span className="stat-sub">{data ? "At this week's volume · " + data.summary.compared + " items compared" : ""}</span>
        </button>
      </section>

      <div className="layout">
        <main className="main-col">
          <section id="brief" className="card brief" aria-busy={loading}>
            <div className="brief-head">
              <div>
                <p className="eyebrow">Monday Ops Brief · {data?.context.shop ?? "Harbor Roast Cafe"}</p>
                <h2>{windowLabel || "Loading…"}</h2>
              </div>
              {data && (
                <span className={"badge " + (data.brief.source === "deterministic" ? "muted" : data.brief.cacheHit ? "cache" : "ai")}>
                  {data.brief.source === "deterministic" ? "Deterministic" : data.brief.cacheHit ? "AI Gateway · cache hit" : "AI Gateway · live"}
                  {data.brief.model ? " · " + data.brief.model : ""}{!data.brief.cacheHit && data.brief.latencyMs !== null ? " · " + fmtMs(data.brief.latencyMs) : ""}
                </span>
              )}
            </div>
            {loading && !data ? <div className="skeleton" /> : data && (
              <ol className={"brief-lines" + (loading ? " dim" : "")}>
                {data.brief.lines.map((l, i) => {
                  const p = BRIEF_PREFIXES[i];
                  const body = l.startsWith(p) ? l.slice(p.length) : l;
                  return <li key={i}><strong>{p}</strong>{withNumbers(body)}</li>;
                })}
              </ol>
            )}
            {data && (
              <>
                <p className="brief-note">
                  {data.brief.source === "deterministic" ? <span className="fallback-label">{data.brief.label}</span> : <span>{data.brief.label}</span>}
                  {" "}· Every number is computed in code; the AI only writes the sentences and is rejected if it adds a number that isn't in the facts.
                </p>
                <div className="brief-actions">
                  <button className="btn primary" onClick={copyBrief}>{copied ? "Copied ✓" : "Copy brief"}</button>
                  <button className="btn" onClick={saveBrief} disabled={saveState === "saving" || saveState === "saved" || !data.hood.db.connected || data.brief.source === "deterministic"}>
                    {saveState === "saving" ? "Saving…" : saveState === "saved" ? "Saved ✓" : "Save to history"}
                  </button>
                  {!data.hood.db.connected && <span className="muted small">Saving needs Netlify Database (live site).</span>}
                  {data.hood.db.connected && data.brief.source === "deterministic" && <span className="muted small">History keeps AI Gateway briefs only — re-run in a minute to save one.</span>}
                  {saveMsg && saveState !== "idle" && <span className={"small " + (saveState === "error" ? "spike-text" : "drop-text")}>{saveMsg}</span>}
                </div>
              </>
            )}
          </section>

          <section id="compare" className="card">
            <div className="section-head">
              <div>
                <h2>Like-for-like comparison</h2>
                <p className="muted small">Per-unit prices ({windowLabel}). Tap a row for its stored price history (Netlify Database).</p>
              </div>
              <div className="filters" role="tablist">
                {(["all", "spike", "drop", "trap"] as Filter[]).map((f) => (
                  <button key={f} role="tab" aria-selected={filter === f} className={"chip-btn" + (filter === f ? " on" : "")}
                    onClick={() => { setFilter(f); setShowAllRows(false); }}>
                    {f === "all" ? "All" : f === "spike" ? "Spikes" : f === "drop" ? "Drops" : "Pack traps"}
                  </button>
                ))}
              </div>
            </div>
            <div className="table" role="table">
              <div className="tr th" role="row">
                <span role="columnheader">Item</span><span role="columnheader">Last week</span><span role="columnheader">This week</span>
                <span role="columnheader">True change</span><span role="columnheader">Weekly impact</span><span role="columnheader">Flag</span>
              </div>
              {visibleRows.map((r) => {
                const b = badgeFor(r);
                const h = history[r.key];
                return (
                  <div key={r.key} id={"row-" + r.key} className={"row-wrap" + (highlight === r.key ? " flash" : "")}>
                    <button className={"tr" + (openKey === r.key ? " open" : "")} role="row" onClick={() => toggleRow(r.key)} aria-expanded={openKey === r.key}>
                      <span className="item" role="cell">
                        <strong>{r.item}</strong>
                        <em>{[...new Set([...(r.prev?.rawNames ?? []), ...(r.cur?.rawNames ?? [])])].join(" · ")}</em>
                        {r.note && <small className={r.packTrap ? "trap-text" : "muted"}>{r.note}</small>}
                      </span>
                      <span className="num" role="cell" data-label="Last week">
                        {r.prev ? <><b>{unitStr(r.prev.unitPrice, r.prev.unitLabel)}</b><small>{r.prev.packLabel} @ {formatMoney(r.prev.packPrice)}</small></> : <small>—</small>}
                      </span>
                      <span className="num" role="cell" data-label="This week">
                        {r.cur ? <><b>{unitStr(r.cur.unitPrice, r.cur.unitLabel)}</b><small>{r.cur.packLabel} @ {formatMoney(r.cur.packPrice)}</small></> : <small>—</small>}
                      </span>
                      <span className="num" role="cell" data-label="True change">
                        <b className={r.status === "spike" ? "spike-text" : r.status === "drop" ? "drop-text" : ""}>{r.truePct === null ? "—" : formatPct(r.truePct)}</b>
                        {r.packChanged && r.naivePct !== null && <small className="strike">sticker {formatPct(r.naivePct)}</small>}
                      </span>
                      <span className="num" role="cell" data-label="Weekly impact"><b>{r.truePct === null ? "—" : formatMoney(r.impact, { sign: true })}</b></span>
                      <span role="cell" className="flag"><span className={"badge " + b.cls}>{b.text}</span></span>
                    </button>
                    {openKey === r.key && (
                      <div className="history">
                        {h === "loading" || h === undefined ? <span className="muted small">Querying Netlify Database…</span> :
                          h.length === 0 ? <span className="muted small">{data?.hood.db.connected ? "No stored history yet." : "Price history lives in Netlify Database on the live site."}</span> : (
                            <ul>
                              {h.map((p) => {
                                const per = p.kind === "volume" ? 1000 : p.kind === "mass" ? 453.592 : 1;
                                const u = p.kind === "volume" ? "L" : p.kind === "mass" ? "lb" : "ea";
                                return (
                                  <li key={p.snapshotId + p.kind}>
                                    <span>{p.weekLabel}</span><span className="muted">{p.vendor} · {p.packLabel}</span>
                                    <b>{p.unitPrice === null ? "—" : formatUnitPrice(p.unitPrice * per) + "/" + u}</b>
                                    <span className={p.changePct === null ? "muted" : p.changePct > 0 ? "spike-text" : p.changePct < 0 ? "drop-text" : "muted"}>
                                      {p.changePct === null ? "first" : formatPct(p.changePct)}</span>
                                  </li>
                                );
                              })}
                              <li className="muted small sqlnote">Week-over-week change computed in Postgres with LAG() over every stored snapshot of this {data?.scenarioId ? "sample" : "pasted"} dataset.</li>
                            </ul>
                          )}
                      </div>
                    )}
                  </div>
                );
              })}
              {filtered.length === 0 && data && <p className="muted empty">Nothing in this filter for {windowLabel}.</p>}
            </div>
            {filtered.length > ROWS_VISIBLE && (
              <button className="show-all" onClick={() => setShowAllRows((s) => !s)}>
                {showAllRows ? "Show fewer" : "Show all " + filtered.length + " items"}
              </button>
            )}
            {parseErrors.length > 0 && (
              <details className="parse-errors">
                <summary>{parseErrors.length} line{parseErrors.length === 1 ? "" : "s"} skipped</summary>
                <ul>{parseErrors.map((e, i) => <li key={i}><b>{e.week} line {e.lineNo}:</b> {e.reason} <code>{e.raw}</code></li>)}</ul>
              </details>
            )}
          </section>
        </main>

        <aside className="side-col">
          <section id="hood" className="card hood">
            <button className="hood-toggle" onClick={() => setHoodOpen((o) => !o)} aria-expanded={hoodOpen}>
              <span><span className="eyebrow">Under the hood</span><h2>Netlify primitives at work</h2></span><span aria-hidden="true">{hoodOpen ? "−" : "+"}</span>
            </button>
            {data && (
              <p className="hood-sum">
                <span className={"badge tiny " + (data.hood.db.connected ? "drop" : "muted")}>Database {data.hood.db.connected ? "connected" : data.hood.offline ? "offline" : "not provisioned"}</span>
                <span className={"badge tiny " + (gwActive ? "drop" : "muted")}>AI Gateway {gwText}</span>
              </p>
            )}
            {hoodOpen && data && ai && (
              <div className="hood-body">
                <ol className="how small">
                  <li><b>Parse &amp; normalize</b> messy lines into exact ml / g / each (TypeScript, no AI).</li>
                  <li><b>Compare per unit</b> to separate real spikes from pack-size traps.</li>
                  <li><b>AI Gateway</b> matches leftover names and writes the brief — cached by SHA-256 in <code>ai_cache</code>, rate-limited per visitor.</li>
                  <li><b>Netlify Database</b> stores snapshots, line items and saved briefs; history uses a SQL window function.</li>
                </ol>
                <div className="prim">
                  <div className="prim-head"><b>Netlify Database</b>
                    <span className={"badge tiny " + (data.hood.db.connected ? "drop" : "muted")}>{data.hood.db.connected ? "connected" : data.hood.offline ? "API offline" : "not provisioned here"}</span></div>
                  <p className="muted small">Managed Postgres via <code>@netlify/database</code>. Migrations <code>{data.hood.db.migrations.join(", ")}</code> applied on deploy.</p>
                  {data.hood.db.counts && (
                    <div className="counts">{Object.entries(data.hood.db.counts).map(([k, v]) => <span key={k}><b>{v}</b>{k}</span>)}</div>
                  )}
                  {data.hood.db.error && <p className="spike-text small">DB error: {data.hood.db.error}</p>}
                  <ul className="queries" aria-label="Queries run for this view">
                    {allQueries.length === 0 && <li className="muted small">No queries ran (database not connected in this environment).</li>}
                    {allQueries.map((q) => (
                      <li key={q.label + q.sql + q.deduped}>
                        <span className="q-top">
                          <b>{q.label}{q.count > 1 && <span className="q-count"> ×{q.count}</span>}</b>
                          {q.deduped ? <span className="badge tiny trap">deduped (already stored)</span> : <span className="muted">{q.ms} ms · {q.rows} row{q.rows === 1 ? "" : "s"}</span>}
                        </span>
                        <code className="sql">{q.sql}</code>
                      </li>
                    ))}
                    <li>
                      <span className="q-top"><b>Week-over-week history (window function)</b><span className="muted">runs when you open a row</span></span>
                      <code className="sql">{HISTORY_SQL_SHOWN}</code>
                    </li>
                  </ul>
                </div>
                <div className="prim">
                  <div className="prim-head"><b>Netlify AI Gateway</b>
                    <span className={"badge tiny " + (gwActive ? "drop" : "muted")}>{gwText}</span></div>
                  <p className="muted small">Official <code>openai</code> SDK with no API key in the repo — Netlify injects the Gateway URL and key. Primary model <code>{ai.primaryModel}</code>.</p>
                  {([["Item-name normalization", ai.normalize], ["5-line brief", ai.brief]] as const).map(([name, call]) => (
                    <div key={name} className="ai-call">
                      <span className="q-top"><b>{name}</b>
                        <span className={"badge tiny " + (call.cacheHit ? "cache" : call.ok ? "ai" : "muted")}>{call.cacheHit ? "cache hit" : call.ok ? "live call" : call.source === "skipped" && call.reason === "all items matched deterministically" ? "not needed" : call.source === "skipped" ? "skipped" : "fallback"}</span></span>
                      <span className="muted small">
                        {call.model ? call.model + " · " : ""}
                        {call.cacheHit && call.latencyMs !== null ? "cached " + fmtMs(call.servedMs ?? 0) + " · originally " + fmtMs(call.latencyMs) + " · " : call.latencyMs !== null ? fmtMs(call.latencyMs) + " · " : ""}
                        {call.reason ? reasonText(call.reason) : call.ok ? "validated ✓ (numbers checked against facts)" : ""}
                      </span>
                    </div>
                  ))}
                  {data.aliasDetails.length > 0 && (
                    <div className="small matched-names">
                      <b>AI matched names</b> <span className="muted">(last week → this week)</span>
                      <ul>{data.aliasDetails.map((d) => (
                        <li key={d.thisWeekKey}>“{d.lastWeekName}” → “{d.thisWeekName}”</li>
                      ))}</ul>
                    </div>
                  )}
                </div>
                <p className="muted small">Request time: {data.hood.totalMs} ms.</p>
              </div>
            )}
          </section>

          <section id="saved" className="card">
            <div className="section-head">
              <div>
                <h2>Saved brief history</h2>
                <p className="muted small">{briefsDb === false ? "Stored in Netlify Database on the live site." : briefTotal + " saved · all time · newest first"}</p>
              </div>
            </div>
            {briefs.length === 0 ? <p className="muted small empty">{briefsDb === false ? "History appears here once deployed to Netlify." : "No saved briefs yet — hit “Save to history”."}</p> : (
              <ul className="saved-list">
                {visibleBriefs.map((b) => (
                  <li key={b.id}>
                    <button className="saved-item" onClick={() => setOpenBrief(openBrief === b.id ? null : b.id)} aria-expanded={openBrief === b.id}>
                      <span className="saved-top"><b>#{b.id} · {b.weekWindow}</b><span className={"badge tiny " + (b.source === "deterministic" ? "muted" : "ai")}>{b.source === "deterministic" ? "deterministic" : "AI Gateway"}</span></span>
                      <span className="muted small">{new Date(b.createdAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} · {b.scenario ?? "pasted"}</span>
                      {openBrief === b.id ? <ol className="mini-lines">{b.lines.map((l, i) => <li key={i}>{l}</li>)}</ol> : <span className="saved-preview">{b.lines[1]}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {briefs.length > ROWS_VISIBLE && (
              <button className="show-all" onClick={() => setShowAllBriefs((s) => !s)}>{showAllBriefs ? "Show fewer" : "Show all " + briefs.length}</button>
            )}
          </section>
        </aside>
      </div>

      <footer className="foot">
        <p>All shop data is fictional — Harbor Roast Cafe, its vendors and numbers are made up for this demo.</p>
        <p>Built for Netlify Unwrapped · <a href="https://github.com/jackvvo2/shop-brief" target="_blank" rel="noreferrer">Source on GitHub</a></p>
      </footer>
    </div>
  );
}

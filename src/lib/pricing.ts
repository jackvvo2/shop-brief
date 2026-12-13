/**
 * Shop Brief — deterministic pricing & pack-mismatch engine.
 *
 * Every number shown in the app (unit prices, % change, weekly $ impact, pack
 * traps) is computed here, in plain TypeScript. The AI only narrates these
 * numbers; it never produces them.
 */

export type MeasureKind = "volume" | "mass" | "count";
export type BaseUnit = "ml" | "g" | "each";

export interface Pack {
  /** Number of inner units in one pack (e.g. 12 for "12x1L case"). */
  count: number;
  /** Size of one inner unit in base units (ml, g or each). */
  size: number;
  baseUnit: BaseUnit;
  kind: MeasureKind;
  /** Human label, normalised: "12 × 1 L", "5 lb", "24 ct". */
  label: string;
  /** false when we could not work out how much is in the pack (e.g. "case"). */
  known: boolean;
}

export interface ParsedLine {
  lineNo: number;
  raw: string;
  name: string;
  qty: number;
  packRaw: string;
  pack: Pack;
  /** Price of ONE pack. */
  packPrice: number;
  lineTotal: number;
  vendor: string;
  canonicalKey: string;
  canonicalName: string;
}

export interface ParseError {
  lineNo: number;
  raw: string;
  reason: string;
}

export interface ParseResult {
  items: ParsedLine[];
  errors: ParseError[];
  format: "csv" | "receipt" | "mixed" | "empty";
}

// ---------------------------------------------------------------- helpers

/** Round half away from zero to d decimals (avoids -0 and float drift). */
export function round(n: number, d = 2): number {
  if (!Number.isFinite(n)) return n;
  const f = 10 ** d;
  const r = Math.sign(n) * Math.round(Math.abs(n) * f + 1e-9) / f;
  return Object.is(r, -0) ? 0 : r;
}

export function pctChange(prev: number, cur: number): number {
  if (prev === 0) return cur === 0 ? 0 : Infinity;
  return round(((cur - prev) / prev) * 100, 1);
}

export function parseMoney(s: string): number | null {
  const m = String(s).replace(/[,\s]/g, "").match(/^\(?-?\$?-?(\d+(?:\.\d+)?|\.\d+)\)?$/);
  if (!m) return null;
  return Number(m[1]);
}

export function formatMoney(n: number, opts: { sign?: boolean } = {}): string {
  const abs = Math.abs(round(n, 2));
  const s = "$" + abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (opts.sign) return (n > 0 ? "+" : n < 0 ? "−" : "") + s;
  return n < 0 ? "−" + s : s;
}

/** Unit prices under $1 (cups, eggs, lids) need a third decimal to show real moves. */
export function formatUnitPrice(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 1) return formatMoney(n);
  return "$" + round(n, 3).toFixed(3);
}

export function formatPct(p: number): string {
  if (!Number.isFinite(p)) return "new";
  const v = round(p, 1);
  const body = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return (v > 0 ? "+" : v < 0 ? "−" : "") + body + "%";
}

// ---------------------------------------------------------------- units

const LIQUID_HINT = /\b(milk|mlk|cream|half\s*&?\s*half|juice|syrup|syr|oil|water|soda|brew|concentrate|conc|chai|lemonade|kombucha|vinegar|sauce|creamer|beverage|bev)\b/i;

interface UnitDef { re: string; kind: MeasureKind; base: BaseUnit; factor: number; label: string }

// Longest alternatives first so "fl oz" wins over "oz", "gal" over "g", etc.
const UNITS: UnitDef[] = [
  { re: "fl\\.?\\s?oz|floz", kind: "volume", base: "ml", factor: 29.5735, label: "fl oz" },
  { re: "gallons?|gal", kind: "volume", base: "ml", factor: 3785.41, label: "gal" },
  { re: "quarts?|qt", kind: "volume", base: "ml", factor: 946.353, label: "qt" },
  { re: "pints?|pt", kind: "volume", base: "ml", factor: 473.176, label: "pt" },
  { re: "liters?|litres?|ltr|l", kind: "volume", base: "ml", factor: 1000, label: "L" },
  { re: "ml", kind: "volume", base: "ml", factor: 1, label: "ml" },
  { re: "pounds?|lbs?|#", kind: "mass", base: "g", factor: 453.592, label: "lb" },
  { re: "kilos?|kgs?", kind: "mass", base: "g", factor: 1000, label: "kg" },
  { re: "ounces?|oz", kind: "mass", base: "g", factor: 28.3495, label: "oz" },
  { re: "grams?|gr|g", kind: "mass", base: "g", factor: 1, label: "g" },
];
const UNIT_ALT = UNITS.map((u) => u.re).join("|");
const NUM = "(\\d+(?:\\.\\d+)?|\\.\\d+|\\d+\\s*\\/\\s*\\d+)";
const COUNT_WORDS = "pk|pack|packs|ct|count|cs|case|cases|pcs|pc|ea|each|units?|rolls?|sleeves?|flat|tray";

function num(s: string): number {
  const frac = s.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (frac) return Number(frac[1]) / Number(frac[2]);
  return Number(s);
}

function unitFor(token: string): UnitDef | undefined {
  const t = token.toLowerCase().replace(/\s+/g, " ").trim();
  return UNITS.find((u) => new RegExp("^(?:" + u.re + ")$", "i").test(t));
}

function resolveUnit(u: UnitDef, itemHint: string): UnitDef {
  // Plain "oz" on a liquid (milk, syrup, cold brew…) means fluid ounces.
  if (u.label === "oz" && LIQUID_HINT.test(itemHint)) return UNITS[0];
  return u;
}

function fmtNum(n: number): string {
  return String(round(n, 2));
}

function makePack(count: number, sizeQty: number, u: UnitDef | null, itemHint: string): Pack {
  if (!u) {
    return { count, size: 1, baseUnit: "each", kind: "count", label: count + " ct", known: true };
  }
  const r = resolveUnit(u, itemHint);
  const size = sizeQty * r.factor;
  const inner = fmtNum(sizeQty) + " " + r.label;
  return {
    count,
    size,
    baseUnit: r.base,
    kind: r.kind,
    label: count > 1 ? count + " × " + inner : inner,
    known: true,
  };
}

/**
 * Parse a pack/unit description into an exact quantity.
 *   "12x1L case" → 12 × 1000 ml       "1L carton" → 1 × 1000 ml
 *   "24pk"       → 24 each            "6pk 12oz"  → 6 × 340.19 g
 *   "5lb bag"    → 1 × 2267.96 g      "15 doz"    → 180 each
 */
export function parsePack(raw: string, itemHint = ""): Pack {
  const s = String(raw || "").toLowerCase().replace(/×/g, "x").replace(/\s+/g, " ").trim();
  const unitTail = "\\s*(" + UNIT_ALT + ")(?![a-z])";

  // half gallon / half gal
  if (/\bhalf[\s-]*gal(lon)?s?\b|\b1\/2\s*gal/.test(s)) {
    const m = s.match(/(\d+)\s*(?:x|\/|\*)\s*(?:half|1\/2)/);
    return makePack(m ? Number(m[1]) : 1, 0.5, UNITS[1], itemHint);
  }

  // N x SIZE UNIT   (12x1L, 12 x 1 L, 36/1lb, 6-12oz, 4 x 64 fl oz)
  let m = s.match(new RegExp("(\\d+)\\s*(?:x|\\/|\\*|-)\\s*" + NUM + unitTail, "i"));
  if (m) {
    const u = unitFor(m[3]);
    if (u) return makePack(Number(m[1]), num(m[2]), u, itemHint);
  }

  // dozens: "15 doz", "dozen", "2 dz"
  m = s.match(/(\d+(?:\.\d+)?)?\s*(?:dozen|doz|dz)\b/);
  if (m) {
    const n = Math.round((m[1] ? Number(m[1]) : 1) * 12);
    return makePack(n, 1, null, itemHint);
  }

  // N pk/ct/case [+ optional SIZE UNIT], e.g. "24pk", "6pk 12oz", "48ct case", "1000 ct"
  m = s.match(new RegExp("(\\d+)\\s*-?\\s*(?:" + COUNT_WORDS + ")\\b", "i"));
  const caseOf = s.match(/(?:case|pack|box|flat|tray)\s+of\s+(\d+)/);
  const count = m ? Number(m[1]) : caseOf ? Number(caseOf[1]) : null;
  const sizeM = s.match(new RegExp("(?:^|[^\\d.])" + NUM + unitTail, "i"));
  if (count !== null && count > 0) {
    if (sizeM) {
      const u = unitFor(sizeM[2]);
      if (u) return makePack(count, num(sizeM[1]), u, itemHint);
    }
    return makePack(count, 1, null, itemHint);
  }

  // SIZE UNIT alone: "1L carton", "5lb bag", "64oz", "1 gal"
  if (sizeM) {
    const u = unitFor(sizeM[2]);
    if (u) return makePack(1, num(sizeM[1]), u, itemHint);
  }
  // bare unit word: "gal", "lb", "L"
  const bare = unitFor(s.replace(/\b(bag|box|jug|bottle|btl|tub|carton|ctn|case|each)\b/g, "").trim());
  if (bare) return makePack(1, 1, bare, itemHint);

  if (s === "" || /^(ea|each|unit|pc|piece|1)$/.test(s)) {
    return { count: 1, size: 1, baseUnit: "each", kind: "count", label: "each", known: true };
  }
  // "case", "box", "bag" with no size → we refuse to guess.
  return { count: 1, size: 1, baseUnit: "each", kind: "count", label: s || "?", known: false };
}

export function baseQtyPerPack(p: Pack): number {
  return p.count * p.size;
}

/** Unit price expressed in a human display unit: per L, per lb, or per each. */
export function displayUnit(kind: MeasureKind): { label: string; perBase: number } {
  if (kind === "volume") return { label: "L", perBase: 1000 };
  if (kind === "mass") return { label: "lb", perBase: 453.592 };
  return { label: "ea", perBase: 1 };
}

export function unitPrice(packPrice: number, p: Pack): number {
  const q = baseQtyPerPack(p);
  return q > 0 ? packPrice / q : NaN;
}

// ---------------------------------------------------------------- canonical names

const PHRASES: [RegExp, string][] = [
  [/\boat\s*mi?lk\b|\boatmilk\b|\boat\s+bev(erage)?\b/g, "oat milk"],
  [/\bheavy\s+whipping\s+cream\b|\bhvy\s+(whip(ping)?\s+)?cream\b|\bwhipping\s+cream\b/g, "heavy cream"],
  [/\bhalf\s*(&|and|n)\s*half\b|\bhalf-and-half\b/g, "half and half"],
  [/\bcold\s*brew\s+conc(entrate)?\b/g, "cold brew concentrate"],
  [/\bh(ou)?se\s+blend\b/g, "house"],
];
const WORDS: Record<string, string> = {
  whl: "whole", wh: "whole", mlk: "milk", hvy: "heavy", avo: "avocado", avos: "avocado",
  esp: "espresso", espr: "espresso", choc: "chocolate", van: "vanilla", syr: "syrup",
  lg: "large", lrg: "large", sm: "small", med: "medium", org: "organic", conc: "concentrate",
  bns: "bean", bn: "bean", unsltd: "unsalted", slt: "salted", grn: "green",
};
const STOP = new Set([
  "case", "cases", "bag", "bags", "box", "boxes", "ctn", "carton", "cartons", "pack", "packs", "pk",
  "btl", "bottle", "bottles", "jug", "tub", "ea", "each", "fresh", "premium", "the", "of", "and",
  "brand", "bulk", "hass", "barista", "edition", "ed", "item", "ct", "count", "flat", "tray", "x",
  "doz", "dozen", "dz", "sleeve", "sleeves", "lb", "lbs", "oz", "gal", "l", "ml", "kg", "g", "qt",
  "grade", "a", "aa", "fl", "blend", "house", "beverage", "bev", "new", "pcs", "pc", "roll", "rolls",
]);

function singular(w: string): string {
  if (w.length > 3 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 4 && w.endsWith("oes")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us")) return w.slice(0, -1);
  return w;
}

export function canonicalize(name: string): { key: string; name: string } {
  let s = " " + String(name || "").toLowerCase().replace(/×/g, "x") + " ";
  s = s.replace(new RegExp("\\d+(?:\\.\\d+)?\\s*(?:x|\\/|\\*)\\s*" + NUM + "\\s*(?:" + UNIT_ALT + ")(?![a-z])", "gi"), " ");
  s = s.replace(new RegExp(NUM + "\\s*(" + UNIT_ALT + ")(?![a-z])", "gi"), (_m, n: string, u: string) => {
    const def = unitFor(u);
    return " " + String(num(n)).replace(".", "p") + (def ? def.label.toLowerCase().replace(/\s/g, "") : u) + " ";
  });
  s = s.replace(/\d+%/g, (m) => " " + m.replace("%", "pct") + " ");
  for (const [re, rep] of PHRASES) s = s.replace(re, " " + rep + " ");
  s = s.replace(/[^a-z0-9%\s]/g, " ");
  const tokens = s.split(/\s+/).filter(Boolean)
    .map((w) => WORDS[w] ?? w)
    .flatMap((w) => w.split(" "))
    .filter((w) => !STOP.has(w) && !/^\d+(\.\d+)?$/.test(w));
  const uniq: string[] = [];
  const keyTokens: string[] = [];
  for (const t of tokens) {
    const k = singular(t);
    if (!keyTokens.includes(k)) { keyTokens.push(k); uniq.push(t); }
  }
  const display = uniq.join(" ").replace(/(\d+)pct/g, "$1%").replace(/\b(\d+)p(\d+)/g, "$1.$2");
  const key = [...keyTokens].sort().join(" ");
  return { key, name: display ? display[0].toUpperCase() + display.slice(1) : "(unnamed)" };
}

// ---------------------------------------------------------------- line parsing

function splitDelimited(line: string, delim: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q;
    } else if (c === delim && !q) { out.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}

function pickDelimiter(lines: string[]): string | null {
  const cands = ["\t", "|", ";", ","];
  for (const d of cands) {
    const hits = lines.filter((l) => splitDelimited(l, d).length >= 4).length;
    if (hits >= Math.max(1, Math.ceil(lines.length * 0.6))) return d;
  }
  return null;
}

type Col = "item" | "qty" | "pack" | "price" | "total" | "vendor";
function headerMap(fields: string[]): Partial<Record<Col, number>> | null {
  const map: Partial<Record<Col, number>> = {};
  fields.forEach((f, i) => {
    const h = f.toLowerCase().trim();
    if (/^(item|description|desc|product|name)/.test(h)) map.item ??= i;
    else if (/^(qty|quantity|units ordered|count|ordered)/.test(h)) map.qty ??= i;
    else if (/(unit\s*\/\s*pack|pack|size|uom|unit)/.test(h) && !/price|cost/.test(h)) map.pack ??= i;
    else if (/(total|ext|extended|amount|line)/.test(h)) map.total ??= i;
    else if (/(price|cost|each|rate)/.test(h)) map.price ??= i;
    else if (/(vendor|supplier|distributor|from)/.test(h)) map.vendor ??= i;
  });
  if (map.item === undefined || (map.price === undefined && map.total === undefined)) return null;
  return map;
}

function finish(lineNo: number, raw: string, name: string, qtyS: string, packRaw: string,
  priceS: string, isTotal: boolean, vendor: string): ParsedLine | ParseError {
  let cleanName = name.replace(/\s+/g, " ").trim();
  const pr = packRaw.trim();
  if (pr && cleanName.toLowerCase().includes(pr.toLowerCase()) && cleanName.length > pr.length) {
    const i = cleanName.toLowerCase().lastIndexOf(pr.toLowerCase());
    cleanName = (cleanName.slice(0, i) + " " + cleanName.slice(i + pr.length)).replace(/\s+/g, " ").trim();
  }
  if (!cleanName) return { lineNo, raw, reason: "missing item name" };
  const qty = qtyS.trim() === "" ? 1 : Number(qtyS.replace(/[^\d.]/g, ""));
  if (!Number.isFinite(qty) || qty <= 0) return { lineNo, raw, reason: "quantity must be a positive number" };
  const price = parseMoney(priceS);
  if (price === null || price < 0) return { lineNo, raw, reason: "could not read a price" };
  const packPrice = isTotal ? price / qty : price;
  const pack = parsePack(packRaw || name, cleanName);
  const c = canonicalize(cleanName);
  return {
    lineNo, raw, name: cleanName, qty, packRaw: packRaw.trim(), pack,
    packPrice: round(packPrice, 4), lineTotal: round(packPrice * qty, 2),
    vendor: vendor.replace(/\s+/g, " ").trim() || "Unknown vendor",
    canonicalKey: c.key, canonicalName: c.name,
  };
}

const PRICE_RE = /\$\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*\.\d{2}\b/g;

/** Free-form receipt line: "Oat milk barista 12x1L case x4 @ $45.36 — Northside Dairy". */
export function parseReceiptLine(lineNo: number, raw: string): ParsedLine | ParseError {
  let s = raw.replace(/×/g, "x").trim();
  let vendor = "";
  const vm = s.match(/\s(?:—|–|--|\||\s-\s|from\s)\s*([A-Za-z][^$\d]*?)\s*$/);
  if (vm && vm.index !== undefined) { vendor = vm[1]; s = s.slice(0, vm.index); }
  const prices = [...s.matchAll(PRICE_RE)];
  if (!prices.length) return { lineNo, raw, reason: "could not find a price (e.g. $12.50)" };
  const last = prices[prices.length - 1];
  const priceS = last[0];
  s = s.slice(0, last.index) + " " + s.slice((last.index ?? 0) + priceS.length);
  let isTotal = /\b(total|ext|=)\s*$/i.test(raw.slice(0, last.index).trim()) || /\btotal\b/i.test(raw);
  let qtyS = "";
  const qtyRe = /(?:\bqty[:\s]*|(?<![\d.]\s?)(?:^|\s)x\s?)(\d+)\b(?!\s*(?:x|\/|\*)?\s*\d*\.?\d*\s*(?:fl|l|ml|oz|lbs?|gal|kg|g|ct|pk|pack|doz|dozen)\b)/gi;
  const qms = [...s.matchAll(qtyRe)];
  const qm = qms.length ? qms[qms.length - 1] : s.match(/\b(\d+)\s*@/);
  if (qm && qm.index !== undefined) { qtyS = qm[1]; s = s.slice(0, qm.index) + " " + s.slice(qm.index + qm[0].length); }
  if (/@/.test(raw) && !isTotal) isTotal = false;
  s = s.replace(/@/g, " ");
  // Pack patterns in priority order: "12x1L" beats "50ct" beats a bare "12oz"
  // (so "12oz lids 50ct sleeve" is a 50-count pack of 12oz lids).
  const packRes = [
    "\\d+\\s*(?:x|\\/|\\*)\\s*" + NUM + "\\s*(?:" + UNIT_ALT + ")(?![a-z])(?:\\s*(?:case|cs|pack|box))?",
    "(?:half|1\\/2)[\\s-]*gal(?:lon)?",
    "\\d+(?:\\.\\d+)?\\s*(?:dozen|doz|dz)\\b(?:\\s*(?:case|flat|tray|box))?",
    "\\d+\\s*-?\\s*(?:" + COUNT_WORDS + ")\\b(?:\\s*(?:case|sleeve|box|flat|tray))?",
    "(?:^|\\s)" + NUM + "\\s*(?:" + UNIT_ALT + ")(?![a-z])(?:\\s*(?:bag|box|jug|bottle|btl|tub|carton|ctn|case))?(?=\\s|$)",
  ].map((r) => new RegExp(r, "i"));
  let packRaw = "";
  let pm: RegExpMatchArray | null = null;
  for (const re of packRes) {
    const all = [...s.matchAll(new RegExp(re.source, "gi"))];
    if (all.length) { pm = all[all.length - 1]; break; }
  }
  if (pm && pm.index !== undefined) { packRaw = pm[0]; s = s.slice(0, pm.index) + " " + s.slice(pm.index + pm[0].length); }
  const name = s.replace(/[,;:]+/g, " ").replace(/\s+/g, " ").trim();
  return finish(lineNo, raw, name, qtyS, packRaw, priceS, isTotal, vendor);
}

const MAX_LINES = 300;

export function parseLines(text: string): ParseResult {
  const all = String(text || "").replace(/\r\n?/g, "\n").split("\n")
    .map((raw, i) => ({ raw, lineNo: i + 1 }))
    .filter((l) => l.raw.trim() !== "" && !/^\s*(\/\/|--)/.test(l.raw));
  const lines = all.slice(0, MAX_LINES);
  const items: ParsedLine[] = [];
  const errors: ParseError[] = [];
  if (all.length > MAX_LINES) errors.push({ lineNo: all[MAX_LINES].lineNo, raw: "", reason: "only the first " + MAX_LINES + " lines are read" });
  if (!lines.length) return { items, errors, format: "empty" };

  const delim = pickDelimiter(lines.map((l) => l.raw));
  let start = 0;
  let map: Partial<Record<Col, number>> | null = null;
  if (delim) {
    map = headerMap(splitDelimited(lines[0].raw, delim));
    if (map) start = 1;
  }
  let csvCount = 0;
  let receiptCount = 0;
  for (const { raw, lineNo } of lines.slice(start)) {
    const lineDelim = delim ?? (splitDelimited(raw, "\t").length >= 4 ? "\t" : splitDelimited(raw, ",").length >= 4 ? "," : null);
    const f = lineDelim ? splitDelimited(raw, lineDelim) : [];
    let r: ParsedLine | ParseError;
    if (lineDelim && f.length >= 4) {
      csvCount++;
      if (map) {
        const m = map;
        const g = (c: Col) => (m[c] !== undefined ? f[m[c]!] ?? "" : "");
        const useTotal = map.price === undefined;
        r = finish(lineNo, raw, g("item"), g("qty"), g("pack"), useTotal ? g("total") : g("price"), useTotal, g("vendor"));
      } else {
        // Positional: Item, Qty, Unit/Pack, Price, Vendor
        r = finish(lineNo, raw, f[0], f[1], f[2], f[3], false, f[4] ?? "");
        if ("reason" in r) { receiptCount++; r = parseReceiptLine(lineNo, f.join(" ")); }
      }
    } else {
      receiptCount++;
      r = parseReceiptLine(lineNo, raw);
    }
    if ("reason" in r) errors.push(r); else items.push(r);
  }
  const format = csvCount && receiptCount ? "mixed" : csvCount ? "csv" : "receipt";
  return { items, errors, format };
}

// ---------------------------------------------------------------- comparison

export type RowStatus = "spike" | "drop" | "steady" | "unit_mismatch" | "new" | "gone";

export interface WeekAgg {
  key: string;
  name: string;
  rawNames: string[];
  vendor: string;
  kind: MeasureKind;
  packLabel: string;
  packPrice: number;
  packs: number;
  baseQty: number;
  spend: number;
  /** price per display unit (per L / per lb / per ea) */
  unitPrice: number;
  unitLabel: string;
  known: boolean;
  packSig: string;
}

export interface CompareRow {
  key: string;
  item: string;
  status: RowStatus;
  prev: WeekAgg | null;
  cur: WeekAgg | null;
  /** % change of the sticker (per-pack) price — what a quick glance at the invoice shows. */
  naivePct: number | null;
  /** % change of the true per-unit price. */
  truePct: number | null;
  /** Weekly $ impact at this week's volume: (cur − prev unit price) × this week's quantity. */
  impact: number;
  packChanged: boolean;
  /** Pack size changed and the sticker price would have misled you. */
  packTrap: boolean;
  /** $ of fake spike/drop the sticker price would have shown. */
  falseAlarm: number;
  vendorChanged: boolean;
  note: string;
}

export const SPIKE_THRESHOLD_PCT = 5;
export const TRAP_GAP_PCT = 10;

function aggregate(items: ParsedLine[], aliases: Record<string, string>): Map<string, WeekAgg> {
  const groups = new Map<string, ParsedLine[]>();
  for (const it of items) {
    const key = aliases[it.canonicalKey] ?? it.canonicalKey;
    const g = groups.get(key) ?? [];
    g.push(it);
    groups.set(key, g);
  }
  const out = new Map<string, WeekAgg>();
  for (const [key, g] of groups) {
    const main = g.reduce((a, b) => (b.lineTotal > a.lineTotal ? b : a));
    const kind = main.pack.kind;
    const same = g.filter((x) => x.pack.kind === kind);
    const known = same.every((x) => x.pack.known);
    const spend = same.reduce((a, x) => a + x.lineTotal, 0);
    const baseQty = same.reduce((a, x) => a + x.qty * baseQtyPerPack(x.pack), 0);
    const packs = same.reduce((a, x) => a + x.qty, 0);
    const du = displayUnit(kind);
    const sigs = [...new Set(same.map((x) => x.pack.kind + ":" + round(baseQtyPerPack(x.pack), 2)))].sort();
    out.set(key, {
      key,
      name: g[0].canonicalName,
      rawNames: [...new Set(g.map((x) => x.name))],
      vendor: main.vendor,
      kind,
      packLabel: main.pack.label,
      packPrice: round(spend / packs, 4),
      packs,
      baseQty,
      spend: round(spend, 2),
      unitPrice: baseQty > 0 ? round((spend / baseQty) * du.perBase, 4) : NaN,
      unitLabel: du.label,
      known,
      packSig: sigs.join("|"),
    });
  }
  return out;
}

export function compareWeeks(prevItems: ParsedLine[], curItems: ParsedLine[], aliases: Record<string, string> = {}): CompareRow[] {
  const P = aggregate(prevItems, aliases);
  const C = aggregate(curItems, aliases);
  const keys = [...new Set([...P.keys(), ...C.keys()])];
  const rows: CompareRow[] = [];
  for (const key of keys) {
    const prev = P.get(key) ?? null;
    const cur = C.get(key) ?? null;
    const base = { key, item: (cur ?? prev)!.name, prev, cur, naivePct: null, truePct: null, impact: 0,
      packChanged: false, packTrap: false, falseAlarm: 0, vendorChanged: false };
    if (!prev || !cur) {
      rows.push({ ...base, status: prev ? "gone" : "new", note: prev ? "Not ordered this week" : "New this week — no last-week price to compare" });
      continue;
    }
    const vendorChanged = prev.vendor.toLowerCase() !== cur.vendor.toLowerCase();
    const naivePct = pctChange(prev.packPrice, cur.packPrice);
    if (prev.kind !== cur.kind || !prev.known || !cur.known) {
      rows.push({ ...base, status: "unit_mismatch", naivePct, vendorChanged, packChanged: true, packTrap: true,
        note: !prev.known || !cur.known
          ? "Pack size unknown (\"" + (!prev.known ? prev.packLabel : cur.packLabel) + "\") — not compared"
          : "Unit mismatch caught: sold by " + (prev.kind === "count" ? "count" : prev.kind) + " last week, by " + (cur.kind === "count" ? "count" : cur.kind) + " this week — not compared" });
      continue;
    }
    const truePct = pctChange(prev.unitPrice, cur.unitPrice);
    const du = displayUnit(cur.kind);
    const impact = round(((cur.unitPrice - prev.unitPrice) / du.perBase) * cur.baseQty, 2);
    const packChanged = prev.packSig !== cur.packSig;
    const packTrap = packChanged && Math.abs(naivePct - truePct) >= TRAP_GAP_PCT;
    const stickerImpact = round((cur.packPrice - prev.packPrice) * cur.packs, 2);
    const status: RowStatus = truePct >= SPIKE_THRESHOLD_PCT ? "spike" : truePct <= -SPIKE_THRESHOLD_PCT ? "drop" : "steady";
    let note = "";
    if (packTrap) {
      note = "Pack mismatch caught, not a real " + (naivePct > 0 ? "spike" : "drop") + "! Sticker " + formatPct(naivePct) +
        " (" + prev.packLabel + " → " + cur.packLabel + "), true " + formatPct(truePct) + " per " + du.label;
    } else if (packChanged) {
      note = "Pack changed (" + prev.packLabel + " → " + cur.packLabel + ") — compared per " + du.label;
    } else if (vendorChanged) {
      note = "Vendor changed: " + prev.vendor + " → " + cur.vendor;
    }
    rows.push({ ...base, status, naivePct, truePct, impact, packChanged, packTrap,
      falseAlarm: packTrap ? round(stickerImpact - impact, 2) : 0, vendorChanged, note });
  }
  const rank = (r: CompareRow) => (r.packTrap ? 1 : 0) * 1e6 + Math.abs(r.impact);
  const order: Record<RowStatus, number> = { spike: 0, drop: 1, unit_mismatch: 2, steady: 3, new: 4, gone: 5 };
  return rows.sort((a, b) => {
    const trapA = a.packTrap ? 0 : 1, trapB = b.packTrap ? 0 : 1;
    if (a.status === "steady" && b.status === "steady" && trapA !== trapB) return trapA - trapB;
    return order[a.status] - order[b.status] || rank(b) - rank(a) || a.item.localeCompare(b.item);
  });
}

/** Keys present in only one week — candidates for AI name normalisation. */
export function unmatchedKeys(rows: CompareRow[]): { newKeys: { key: string; names: string[]; kind: MeasureKind }[]; goneKeys: { key: string; names: string[]; kind: MeasureKind }[] } {
  return {
    newKeys: rows.filter((r) => r.status === "new").map((r) => ({ key: r.key, names: r.cur!.rawNames, kind: r.cur!.kind })),
    goneKeys: rows.filter((r) => r.status === "gone").map((r) => ({ key: r.key, names: r.prev!.rawNames, kind: r.prev!.kind })),
  };
}

/** Only accept AI-proposed aliases that point a "new" key at a "gone" key. */
export function sanitizeAliases(proposed: Record<string, unknown>, rows: CompareRow[]): Record<string, string> {
  const { newKeys, goneKeys } = unmatchedKeys(rows);
  const newSet = new Set(newKeys.map((k) => k.key));
  const goneSet = new Set(goneKeys.map((k) => k.key));
  const used = new Set<string>();
  const out: Record<string, string> = {};
  for (const [from, to] of Object.entries(proposed || {})) {
    if (typeof to !== "string" || !newSet.has(from) || !goneSet.has(to) || used.has(to)) continue;
    out[from] = to;
    used.add(to);
  }
  return out;
}

export interface AliasDetail { lastWeekKey: string; thisWeekKey: string; lastWeekName: string; thisWeekName: string }

/** Turn canonical-key aliases (this week → last week) into the names as they were written on the receipts. */
export function aliasDetails(aliases: Record<string, string>, rows: CompareRow[]): AliasDetail[] {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const out: AliasDetail[] = [];
  for (const [thisKey, lastKey] of Object.entries(aliases)) {
    const cur = byKey.get(thisKey)?.cur;
    const prev = byKey.get(lastKey)?.prev;
    out.push({
      lastWeekKey: lastKey, thisWeekKey: thisKey,
      lastWeekName: (prev?.rawNames[0] ?? lastKey).trim(), thisWeekName: (cur?.rawNames[0] ?? thisKey).trim(),
    });
  }
  return out;
}

// ---------------------------------------------------------------- summary & brief facts

export interface ShopContext {
  shop: string;
  prevLabel: string;
  curLabel: string;
  sales: { prior: number; current: number };
  labor: { cost: number; targetPct: number };
  billsDue: { vendor: string; amount: number; due: string }[];
}

export interface Summary {
  biggestSpike: CompareRow | null;
  biggestDrop: CompareRow | null;
  packTraps: number;
  unitMismatches: number;
  weeklyImpact: number;
  falseAlarmAvoided: number;
  compared: number;
  spikes: CompareRow[];
  drops: CompareRow[];
  traps: CompareRow[];
  spendPrev: number;
  spendCur: number;
}

export function summarize(rows: CompareRow[]): Summary {
  const spikes = rows.filter((r) => r.status === "spike").sort((a, b) => (b.truePct ?? 0) - (a.truePct ?? 0));
  const drops = rows.filter((r) => r.status === "drop").sort((a, b) => (a.truePct ?? 0) - (b.truePct ?? 0));
  const traps = rows.filter((r) => r.packTrap);
  const comparable = rows.filter((r) => r.truePct !== null);
  return {
    biggestSpike: spikes[0] ?? null,
    biggestDrop: drops[0] ?? null,
    packTraps: traps.length,
    unitMismatches: rows.filter((r) => r.status === "unit_mismatch").length,
    weeklyImpact: round(comparable.reduce((a, r) => a + r.impact, 0), 2),
    falseAlarmAvoided: round(traps.reduce((a, r) => a + Math.abs(r.falseAlarm), 0), 2),
    compared: comparable.length,
    spikes, drops, traps,
    spendPrev: round(rows.reduce((a, r) => a + (r.prev?.spend ?? 0), 0), 2),
    spendCur: round(rows.reduce((a, r) => a + (r.cur?.spend ?? 0), 0), 2),
  };
}

export interface BriefFacts {
  shop: string;
  window: string;
  sales: { current: string; prior: string; change: string };
  labor: { cost: string; pctOfSales: string; target: string; overTarget: boolean };
  spikes: { item: string; change: string; unitPrev: string; unitCur: string; weeklyImpact: string; vendor: string }[];
  drops: { item: string; change: string; weeklyImpact: string }[];
  /** Total pack + unit traps caught (same number as the summary strip). */
  packTrapCount: number;
  packTraps: { item: string; stickerChange: string; trueChange: string; packs: string }[];
  unitMismatches: string[];
  billsDue: { vendor: string; amount: string; due: string }[];
  billsTotal: string;
  weeklyImpact: string;
  falseAlarmAvoided: string;
  action: string;
}

const pctPlain = (n: number) => round(n, 1).toFixed(1) + "%";

export function buildFacts(rows: CompareRow[], ctx: ShopContext): BriefFacts {
  const s = summarize(rows);
  const laborPct = ctx.sales.current > 0 ? (ctx.labor.cost / ctx.sales.current) * 100 : 0;
  const billsTotal = ctx.billsDue.reduce((a, b) => a + b.amount, 0);
  const fmtUnit = (_r: CompareRow, w: WeekAgg) => formatUnitPrice(w.unitPrice) + "/" + w.unitLabel;
  const top = [...s.spikes].sort((a, b) => b.impact - a.impact)[0];
  const trap = s.traps[0];
  let action: string;
  if (top && Math.abs(top.impact) >= 5) {
    action = "Call " + top.cur!.vendor + " about " + top.item.toLowerCase() + " (" + formatPct(top.truePct!) + " per " + top.cur!.unitLabel +
      ", " + formatMoney(top.impact, { sign: true }) + "/wk) and price-check one other vendor before the next order.";
  } else if (trap) {
    action = "Ask vendors to quote " + trap.item.toLowerCase() + " in one pack size (" + trap.cur!.packLabel + ") so weekly prices stay comparable.";
  } else if (laborPct > ctx.labor.targetPct) {
    action = "Prices are steady; trim one slow shift to bring labor from " + pctPlain(laborPct) + " toward the " + pctPlain(ctx.labor.targetPct) + " target.";
  } else {
    action = "No price action needed — keep current orders and re-check next Monday.";
  }
  return {
    shop: ctx.shop,
    window: ctx.curLabel + " vs " + ctx.prevLabel,
    sales: { current: formatMoney(ctx.sales.current), prior: formatMoney(ctx.sales.prior), change: formatPct(pctChange(ctx.sales.prior, ctx.sales.current)) },
    labor: { cost: formatMoney(ctx.labor.cost), pctOfSales: pctPlain(laborPct), target: pctPlain(ctx.labor.targetPct), overTarget: laborPct > ctx.labor.targetPct },
    spikes: s.spikes.slice(0, 3).map((r) => ({ item: r.item, change: formatPct(r.truePct!), unitPrev: fmtUnit(r, r.prev!), unitCur: fmtUnit(r, r.cur!), weeklyImpact: formatMoney(r.impact, { sign: true }), vendor: r.cur!.vendor })),
    drops: s.drops.slice(0, 2).map((r) => ({ item: r.item, change: formatPct(r.truePct!), weeklyImpact: formatMoney(r.impact, { sign: true }) })),
    packTraps: s.traps.filter((r) => r.status !== "unit_mismatch").slice(0, 2).map((r) => ({ item: r.item, stickerChange: formatPct(r.naivePct!), trueChange: formatPct(r.truePct!), packs: r.prev!.packLabel + " → " + r.cur!.packLabel })),
    packTrapCount: s.packTraps,
    unitMismatches: rows.filter((r) => r.status === "unit_mismatch").map((r) => r.item),
    billsDue: ctx.billsDue.map((b) => ({ vendor: b.vendor, amount: formatMoney(b.amount), due: b.due })),
    billsTotal: formatMoney(billsTotal),
    weeklyImpact: formatMoney(s.weeklyImpact, { sign: true }),
    falseAlarmAvoided: formatMoney(s.falseAlarmAvoided),
    action,
  };
}

export const BRIEF_PREFIXES = ["Sales & labor:", "Price spikes:", "Drops & pack traps:", "Bills due:", "Action:"] as const;

/** The deterministic 5-line brief. Used as the fallback and as the AI's ground truth. */
export function fallbackBrief(f: BriefFacts): string[] {
  const l1 = BRIEF_PREFIXES[0] + " " + f.sales.current + " sales (" + f.sales.change + " vs " + f.sales.prior + "); labor " + f.labor.cost + " = " +
    f.labor.pctOfSales + " of sales (target " + f.labor.target + ").";
  const l2 = BRIEF_PREFIXES[1] + " " + (f.spikes.length
    ? f.spikes.map((s) => s.item + " " + s.change + " (" + s.unitPrev + " → " + s.unitCur + ", " + s.weeklyImpact + "/wk)").join("; ") + "."
    : "none — every like-for-like item held steady.");
  const dropTxt = f.drops.length ? f.drops.map((d) => d.item + " " + d.change + " (" + d.weeklyImpact + "/wk)").join("; ") : "no real drops";
  const trapCount = f.packTrapCount;
  const trapTxt = trapCount
    ? trapCount + " pack trap" + (trapCount === 1 ? "" : "s") + " caught" + (f.packTraps[0]
      ? " — " + f.packTraps[0].item + " looked " + f.packTraps[0].stickerChange + " but is " + f.packTraps[0].trueChange + " per unit"
      : " — " + f.unitMismatches[0] + " switched units") + "."
    : "no pack traps.";
  const l3 = BRIEF_PREFIXES[2] + " " + dropTxt + "; " + trapTxt;
  const l4 = BRIEF_PREFIXES[3] + " " + (f.billsDue.length
    ? f.billsDue.map((b) => b.vendor + " " + b.amount + " (" + b.due + ")").join("; ") + " — " + f.billsTotal + " total."
    : "nothing due this week.");
  const l5 = BRIEF_PREFIXES[4] + " " + f.action;
  return [l1, l2, l3, l4, l5];
}

export function numbersIn(text: string): string[] {
  return (String(text).match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, "").replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1"));
}

/**
 * Guard against invented numbers: an AI brief is accepted only if it has the
 * 5 expected lines and every number in it appears in the computed facts.
 */
export function validateAiBrief(lines: unknown, facts: BriefFacts): { ok: true; lines: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(lines) || lines.length !== 5 || !lines.every((l) => typeof l === "string")) {
    return { ok: false, reason: "expected exactly 5 lines" };
  }
  const clean = (lines as string[]).map((l) => l.replace(/\s+/g, " ").trim());
  for (let i = 0; i < 5; i++) {
    if (!clean[i].startsWith(BRIEF_PREFIXES[i])) return { ok: false, reason: "line " + (i + 1) + " must start with \"" + BRIEF_PREFIXES[i] + "\"" };
    if (clean[i].length > 320) return { ok: false, reason: "line " + (i + 1) + " too long" };
  }
  const allowed = new Set(numbersIn(JSON.stringify(facts) + " " + fallbackBrief(facts).join(" ")));
  for (const l of clean) {
    for (const n of numbersIn(l)) {
      if (!allowed.has(n)) return { ok: false, reason: "number " + n + " is not in the computed facts" };
    }
  }
  return { ok: true, lines: clean };
}

export interface Analysis {
  prev: ParseResult;
  cur: ParseResult;
  rows: CompareRow[];
  summary: Summary;
  facts: BriefFacts;
  fallback: string[];
}

export function analyze(prevText: string, curText: string, ctx: ShopContext, aliases: Record<string, string> = {}): Analysis {
  const prev = parseLines(prevText);
  const cur = parseLines(curText);
  const rows = compareWeeks(prev.items, cur.items, aliases);
  const facts = buildFacts(rows, ctx);
  return { prev, cur, rows, summary: summarize(rows), facts, fallback: fallbackBrief(facts) };
}

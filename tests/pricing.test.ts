import { describe, expect, it } from "vitest";
import {
  analyze, buildFacts, formatUnitPrice, canonicalize, compareWeeks, fallbackBrief, formatMoney, formatPct, numbersIn, parseLines, parseMoney,
  aliasDetails, parsePack, pctChange, round, sanitizeAliases, summarize, unitPrice, validateAiBrief, BRIEF_PREFIXES,
} from "../src/lib/pricing.ts";
import { SCENARIOS, getScenario, PASTE_CONTEXT } from "../src/lib/scenarios.ts";

const ml = (p: ReturnType<typeof parsePack>) => round(p.count * p.size, 2);

describe("parsePack — unit & pack normalisation", () => {
  it.each([
    ["12x1L case", 12, 12000, "volume"],
    ["12 x 1 L", 12, 12000, "volume"],
    ["1L carton", 1, 1000, "volume"],
    ["750ml btl", 1, 750, "volume"],
    ["1 gal", 1, 3785.41, "volume"],
    ["gal", 1, 3785.41, "volume"],
    ["half gal", 1, 1892.71, "volume"],
    ["1/2 gal", 1, 1892.71, "volume"],
    ["32 fl oz", 1, 946.35, "volume"],
    ["4 x 64 fl oz case", 4, 7570.82, "volume"],
    ["5lb bag", 1, 2267.96, "mass"],
    ["1lb", 1, 453.59, "mass"],
    ["36x1lb case", 36, 16329.31, "mass"],
    ["16 oz", 1, 453.59, "mass"],
    ["2 kg", 1, 2000, "mass"],
    ["24pk", 24, 24, "count"],
    ["6pk", 6, 6, "count"],
    ["48ct case", 48, 48, "count"],
    ["1000 ct", 1000, 1000, "count"],
    ["15 doz case", 180, 180, "count"],
    ["dozen", 12, 12, "count"],
    ["case of 12", 12, 12, "count"],
    ["each", 1, 1, "count"],
  ])("%s → %d units, %d base, %s", (raw, count, base, kind) => {
    const p = parsePack(raw);
    expect(p.known).toBe(true);
    expect(p.count).toBe(count);
    expect(ml(p)).toBeCloseTo(base, 1);
    expect(p.kind).toBe(kind);
  });

  it("treats plain oz on liquids as fluid ounces", () => {
    expect(parsePack("64oz", "Cold brew concentrate").kind).toBe("volume");
    expect(ml(parsePack("64oz", "Cold brew concentrate"))).toBeCloseTo(1892.7, 1);
    expect(parsePack("64oz", "Almonds").kind).toBe("mass");
  });

  it("combines a count with an inner size: 6pk 12oz", () => {
    const p = parsePack("6pk 12oz", "Sparkling water");
    expect(p.count).toBe(6);
    expect(p.kind).toBe("volume");
    expect(ml(p)).toBeCloseTo(6 * 354.88, 1);
  });

  it("refuses to guess an unsized case", () => {
    expect(parsePack("case").known).toBe(false);
    expect(parsePack("box").known).toBe(false);
  });

  it("does not confuse g with gal", () => {
    expect(parsePack("1gal").kind).toBe("volume");
    expect(parsePack("500g").kind).toBe("mass");
  });
});

describe("money, percentages and rounding", () => {
  it("parses money strings", () => {
    expect(parseMoney("$1,234.50")).toBe(1234.5);
    expect(parseMoney("45.36")).toBe(45.36);
    expect(parseMoney("abc")).toBeNull();
  });
  it("computes exact % change", () => {
    expect(pctChange(38.4, 45.36)).toBe(18.1);
    expect(pctChange(100, 100)).toBe(0);
    expect(pctChange(4, 3)).toBe(-25);
    expect(pctChange(0, 5)).toBe(Infinity);
  });
  it("rounds half away from zero without -0", () => {
    expect(round(1.005, 2)).toBe(1.01);
    expect(round(-1.005, 2)).toBe(-1.01);
    expect(Object.is(round(-0.0001, 2), 0)).toBe(true);
  });
  it("shows a third decimal for sub-dollar unit prices", () => {
    expect(formatUnitPrice(0.062)).toBe("$0.062");
    expect(formatUnitPrice(3.78)).toBe("$3.78");
  });
  it("formats signed money and pct", () => {
    expect(formatMoney(29, { sign: true })).toBe("+$29.00");
    expect(formatMoney(-12.96, { sign: true })).toBe("−$12.96");
    expect(formatPct(-6.66)).toBe("−6.7%");
    expect(formatPct(3260)).toBe("+3,260.0%");
  });
  it("unit price = pack price / base quantity", () => {
    expect(unitPrice(45.36, parsePack("12x1L")) * 1000).toBeCloseTo(3.78, 4);
  });
});

describe("canonicalize — messy names to one item", () => {
  it.each([
    ["Whl Milk", "Whole Milk"],
    ["Oat Mlk Barista", "OATMILK barista ed."],
    ["Hvy Whipping Cream", "Heavy Cream"],
    ["Espresso Beans House Blend", "Espresso Beans - House"],
    ["Avocados Hass", "Avocado"],
    ["Cold brew conc", "Cold Brew Concentrate"],
    ["Eggs Large", "Eggs Lg"],
  ])("%s == %s", (a, b) => {
    expect(canonicalize(a).key).toBe(canonicalize(b).key);
  });
  it("keeps size descriptors that distinguish products", () => {
    expect(canonicalize("12oz hot cups").key).not.toBe(canonicalize("16oz hot cups").key);
    expect(canonicalize("2% milk").key).not.toBe(canonicalize("whole milk").key);
  });
});

describe("parseLines — CSV, TSV and free-form receipts", () => {
  it("reads a CSV with a header", () => {
    const r = parseLines("Item, Qty, Unit/Pack, Price, Vendor\nOat milk, 4, 12x1L case, 45.36, Northside Dairy");
    expect(r.format).toBe("csv");
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ name: "Oat milk", qty: 4, packPrice: 45.36, vendor: "Northside Dairy", lineTotal: 181.44 });
  });
  it("reads header columns in any order and Total = extended price", () => {
    const r = parseLines("Vendor,Description,Size,Qty,Total\nPier St,Lemons,36ct,2,18.00");
    expect(r.items[0]).toMatchObject({ name: "Lemons", qty: 2, packPrice: 9, vendor: "Pier St" });
  });
  it("reads TSV and quoted CSV fields with commas", () => {
    expect(parseLines("Item\tQty\tUnit/Pack\tPrice\tVendor\nWhole Milk\t16\t1 gal\t4.41\tNorthside").items[0].packPrice).toBe(4.41);
    const q = parseLines("\"Croissant dough, butter\", 2, 60ct case, 54.00, Gull & Grain");
    expect(q.items[0].name).toBe("Croissant dough, butter");
    expect(q.items[0].pack.count).toBe(60);
  });
  it("reads free-form receipt lines", () => {
    const r = parseLines([
      "Whole Milk 12x1L case x2 @ $22.20 — Northside Dairy Co.",
      "12oz lids 50ct sleeve x20 @ $3.10 — Bayline Paper Supply",
      "Cold Brew Concentrate 4 x 64 fl oz case x1 @ $88.40 — Tidewater",
      "WHOLE MILK 1gal qty 18  $4.62 — Northside",
    ].join("\n"));
    expect(r.format).toBe("receipt");
    expect(r.errors).toEqual([]);
    const [a, b, c, d] = r.items;
    expect(a).toMatchObject({ qty: 2, packPrice: 22.2, vendor: "Northside Dairy Co." });
    expect(a.pack.count * a.pack.size).toBe(12000);
    expect(b).toMatchObject({ name: "12oz lids", qty: 20, packPrice: 3.1 });
    expect(b.pack).toMatchObject({ count: 50, kind: "count" });
    expect(c).toMatchObject({ qty: 1, packPrice: 88.4 });
    expect(c.pack.count).toBe(4);
    expect(d).toMatchObject({ qty: 18, packPrice: 4.62 });
  });
  it("reports unreadable lines instead of crashing", () => {
    const r = parseLines("Item, Qty, Unit/Pack, Price, Vendor\nMilk, two, gal, 4.00, X\nCream, 1, qt, ???, X\nno price here");
    expect(r.items).toHaveLength(0);
    expect(r.errors.map((e) => e.lineNo)).toEqual([2, 3, 4]);
  });
  it("ignores blank lines and comments, and caps very long input", () => {
    expect(parseLines("\n\n// note\n").format).toBe("empty");
    const many = Array.from({ length: 320 }, (_, i) => "Item" + i + " 1lb x1 @ $1.00 — V").join("\n");
    const r = parseLines(many);
    expect(r.items).toHaveLength(300);
    expect(r.errors[0].reason).toMatch(/first 300/);
  });
});

describe("compareWeeks — real spikes vs pack traps", () => {
  const ctx = PASTE_CONTEXT;
  it("flags a 1L carton vs 12-pack case as a pack mismatch, not a spike", () => {
    const a = analyze("Whole milk 1L carton x24 @ $1.89 — Dairy", "Whole Milk 12x1L case x2 @ $22.20 — Dairy", ctx);
    const r = a.rows[0];
    expect(r.packTrap).toBe(true);
    expect(r.status).toBe("steady");
    expect(r.naivePct).toBe(1074.6);
    expect(r.truePct).toBe(-2.1);
    expect(r.note).toMatch(/Pack mismatch caught, not a real spike!/);
    expect(a.summary.packTraps).toBe(1);
    expect(a.summary.biggestSpike).toBeNull();
  });
  it("reports a real spike with exact % and weekly $ impact", () => {
    const a = analyze("Oat milk, 4, 12x1L case, 38.40, Dairy", "Oat milk, 4, 12x1L case, 45.36, Dairy", ctx);
    const r = a.rows[0];
    expect(r.status).toBe("spike");
    expect(r.packTrap).toBe(false);
    expect(r.truePct).toBe(18.1);
    expect(r.impact).toBe(27.84); // (3.78 − 3.20) $/L × 48 L
    expect(r.prev!.unitPrice).toBe(3.2);
    expect(r.cur!.unitPrice).toBe(3.78);
  });
  it("still reports a real change when the pack changed but the per-unit price moved", () => {
    const a = analyze("Chai concentrate 32oz x6 @ $7.20 — G", "Chai Concentrate 1L x6 @ $9.10 — G", ctx);
    expect(a.rows[0]).toMatchObject({ status: "spike", packChanged: true, truePct: 19.6 });
  });
  it("refuses to compare count vs weight (unit mismatch)", () => {
    const a = analyze("Lemons 5lb bag x2 @ $7.50 — P", "Lemons 36ct x2 @ $9.00 — P", ctx);
    expect(a.rows[0]).toMatchObject({ status: "unit_mismatch", truePct: null, impact: 0, packTrap: true });
    expect(a.summary.weeklyImpact).toBe(0);
  });
  it("marks new and discontinued items", () => {
    const a = analyze("Milk 1 gal x1 @ $4 — D", "Bagels 12ct x1 @ $6 — B", ctx);
    expect(a.rows.map((r) => r.status).sort()).toEqual(["gone", "new"]);
  });
  it("aggregates repeated lines into one weighted unit price", () => {
    const rows = compareWeeks(parseLines("Milk 1 gal x1 @ $4.00 — D\nMilk 1 gal x1 @ $5.00 — D").items, parseLines("Milk 1 gal x2 @ $4.50 — D").items);
    expect(rows[0].truePct).toBe(0);
  });
  it("applies only sanitised aliases (new → gone)", () => {
    const prev = parseLines("Sugar-free van syr 750ml x4 @ $8.10 — G").items;
    const cur = parseLines("Vanilla syrup SF 750 ml x4 @ $9.05 — G").items;
    const rows = compareWeeks(prev, cur);
    expect(rows.map((r) => r.status).sort()).toEqual(["gone", "new"]);
    const newKey = rows.find((r) => r.status === "new")!.key;
    const goneKey = rows.find((r) => r.status === "gone")!.key;
    const aliases = sanitizeAliases({ [newKey]: goneKey, bogus: goneKey, [goneKey]: "nope" }, rows);
    expect(aliases).toEqual({ [newKey]: goneKey });
    const merged = compareWeeks(prev, cur, aliases);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ status: "spike", truePct: 11.7 });
  });
  it("reports alias matches with the names as written on the receipts, not canonical keys", () => {
    const prev = parseLines("Sugar-free van syr 750ml x4 @ $8.10 — G").items;
    const cur = parseLines("Vanilla syrup SF 750 ml x4 @ $9.05 — G").items;
    const rows = compareWeeks(prev, cur);
    const newKey = rows.find((r) => r.status === "new")!.key;
    const goneKey = rows.find((r) => r.status === "gone")!.key;
    const d = aliasDetails({ [newKey]: goneKey }, rows);
    expect(d).toEqual([{ lastWeekKey: goneKey, thisWeekKey: newKey, lastWeekName: "Sugar-free van syr", thisWeekName: "Vanilla syrup SF" }]);
    expect(d[0].lastWeekName).not.toBe(goneKey);
    expect(aliasDetails({}, rows)).toEqual([]);
  });
});

describe("sample scenarios — deterministic brief numbers", () => {
  it("every sample parses with zero errors", () => {
    for (const s of SCENARIOS) {
      const a = analyze(s.prevText, s.curText, s.context);
      expect(a.prev.errors, s.id).toEqual([]);
      expect(a.cur.errors, s.id).toEqual([]);
      expect(a.rows.filter((r) => r.status === "new" || r.status === "gone"), s.id).toEqual([]);
    }
  });

  it("Coffee & Dairy Spike: exact summary", () => {
    const s = getScenario("coffee-dairy-spike")!;
    const a = analyze(s.prevText, s.curText, s.context);
    expect(a.summary.biggestSpike!.item).toBe("Heavy cream");
    expect(a.summary.biggestSpike!.truePct).toBe(21.9);
    expect(a.summary.biggestDrop!.item).toBe("Avocado");
    expect(a.summary.biggestDrop!.truePct).toBe(-13.3);
    expect(a.summary.packTraps).toBe(2);
    expect(a.summary.weeklyImpact).toBe(41.36);
    expect(a.rows.find((r) => r.item === "Butter unsalted")).toMatchObject({ packTrap: true, naivePct: 3260, truePct: -6.7, status: "drop" });
    expect(a.rows.find((r) => r.item === "Eggs large")).toMatchObject({ packTrap: true, naivePct: -82.7, truePct: 4, status: "steady" });
    expect(a.fallback).toEqual([
      "Sales & labor: $9,684.00 sales (+5.1% vs $9,215.00); labor $3,050.00 = 31.5% of sales (target 30.0%).",
      "Price spikes: Heavy cream +21.9% ($5.18/L → $6.31/L, +$12.90/wk); Oat milk +18.1% ($3.20/L → $3.78/L, +$27.84/wk); Espresso beans +11.6% ($12.50/lb → $13.95/lb, +$29.00/wk).",
      "Drops & pack traps: Avocado −13.3% (−$19.20/wk); Butter unsalted −6.7% (−$12.96/wk); 2 pack traps caught — Butter unsalted looked +3,260.0% but is −6.7% per unit.",
      "Bills due: Northside Dairy Co. $652.10 (Tue Dec 15); Tidewater Coffee Roasters $345.75 (Thu Dec 17); Bayline Paper Supply $168.00 (Sat Dec 19) — $1,165.85 total.",
      "Action: Call Tidewater Coffee Roasters about espresso beans (+11.6% per lb, +$29.00/wk) and price-check one other vendor before the next order.",
    ]);
  });

  it("Pack-Size Trap: catches 4 traps and keeps the one real spike", () => {
    const s = getScenario("pack-size-trap")!;
    const a = analyze(s.prevText, s.curText, s.context);
    expect(a.facts.packTrapCount).toBe(4);
    expect(a.fallback[2]).toContain("4 pack traps caught");
    expect(a.rows.find((r) => r.item === "12oz lids")!.prev!.unitPrice).toBe(0.062);
    expect(a.summary.packTraps).toBe(4);
    expect(a.summary.unitMismatches).toBe(1);
    expect(a.summary.spikes.map((r) => r.item)).toEqual(["Chai concentrate"]);
    expect(a.summary.falseAlarmAvoided).toBeGreaterThan(100);
  });

  it("Clean Week: no spikes, no drops, no traps", () => {
    const s = getScenario("clean-week")!;
    const a = analyze(s.prevText, s.curText, s.context);
    expect(a.summary.spikes).toHaveLength(0);
    expect(a.summary.drops).toHaveLength(0);
    expect(a.summary.packTraps).toBe(0);
    expect(a.fallback[1]).toBe("Price spikes: none — every like-for-like item held steady.");
    expect(a.fallback[4]).toMatch(/No price action needed/);
  });

  it("brief always has the 5 labelled lines", () => {
    for (const s of SCENARIOS) {
      const lines = analyze(s.prevText, s.curText, s.context).fallback;
      expect(lines).toHaveLength(5);
      lines.forEach((l, i) => expect(l.startsWith(BRIEF_PREFIXES[i])).toBe(true));
    }
  });

  it("is fully deterministic", () => {
    const s = SCENARIOS[0];
    expect(JSON.stringify(analyze(s.prevText, s.curText, s.context))).toBe(JSON.stringify(analyze(s.prevText, s.curText, s.context)));
  });
});

describe("validateAiBrief — the AI may not invent numbers", () => {
  const s = getScenario("coffee-dairy-spike")!;
  const a = analyze(s.prevText, s.curText, s.context);
  const facts = buildFacts(a.rows, s.context);
  it("accepts the deterministic brief and a reworded one using the same numbers", () => {
    expect(validateAiBrief(fallbackBrief(facts), facts).ok).toBe(true);
    const reworded = [
      "Sales & labor: Sales hit $9,684.00, up +5.1%; labor ran 31.5% against a 30.0% target.",
      "Price spikes: Heavy cream is up 21.9% and oat milk 18.1%; espresso beans cost +$29.00/wk more.",
      "Drops & pack traps: Avocado fell 13.3%; the butter 'spike' of 3,260% is a pack-size trap.",
      "Bills due: $1,165.85 due this week, starting with Northside Dairy Co. on Tue Dec 15.",
      "Action: Call Tidewater Coffee Roasters about espresso beans before the next order.",
    ];
    expect(validateAiBrief(reworded, facts)).toMatchObject({ ok: true });
  });
  it("rejects an invented number", () => {
    const bad = fallbackBrief(facts);
    bad[1] = "Price spikes: Heavy cream is up 25% this week.";
    expect(validateAiBrief(bad, facts)).toEqual({ ok: false, reason: "number 25 is not in the computed facts" });
  });
  it("rejects wrong shape or labels", () => {
    expect(validateAiBrief(["a"], facts).ok).toBe(false);
    const swapped = fallbackBrief(facts);
    [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
    expect(validateAiBrief(swapped, facts).ok).toBe(false);
  });
  it("normalises number formats", () => {
    expect(numbersIn("$1,165.85 and 30.0% and 12.90")).toEqual(["1165.85", "30", "12.9"]);
  });
  it("summary matches facts", () => {
    expect(facts.weeklyImpact).toBe(formatMoney(summarize(a.rows).weeklyImpact, { sign: true }));
  });
});

import type { ShopContext } from "./pricing.ts";

/**
 * 100% fictional sample data for "Harbor Roast Cafe", an imaginary
 * neighborhood cafe. Every vendor, price and sales figure is made up.
 */
export interface Scenario {
  id: string;
  title: string;
  blurb: string;
  prevText: string;
  curText: string;
  context: ShopContext;
}

const SHOP = "Harbor Roast Cafe";
const PREV = "Nov 30 – Dec 6";
const CUR = "Dec 7 – Dec 13";

export const SCENARIOS: Scenario[] = [
  {
    id: "coffee-dairy-spike",
    title: "Coffee & Dairy Spike",
    blurb: "Oat milk, cream and espresso jump; avocados drop; two pack-size traps hide in the receipts.",
    prevText: [
      "Item, Qty, Unit/Pack, Price, Vendor",
      "Whl Milk, 18, 1 gal, 4.29, Northside Dairy Co.",
      "Oat Mlk Barista, 4, 12x1L case, 38.40, Northside Dairy Co.",
      "Hvy Whipping Cream, 6, half gal, 9.80, Northside Dairy Co.",
      "Espresso Beans House Blend, 4, 5lb bag, 62.50, Tidewater Coffee Roasters",
      "Decaf Beans, 1, 5lb bag, 66.00, Tidewater Coffee Roasters",
      "Avocados Hass, 2, 48ct case, 72.00, Pier Street Produce",
      "Butter Unsalted, 4, 1lb, 5.40, Northside Dairy Co.",
      "Eggs Large, 1, 15 doz case, 45.00, Pier Street Produce",
      "Vanilla Syrup, 6, 750ml btl, 8.25, Gull & Grain Supply",
      "12oz Hot Cups, 2, 1000ct case, 84.00, Bayline Paper Supply",
    ].join("\n"),
    curText: [
      "Item, Qty, Unit/Pack, Price, Vendor",
      "Whole Milk, 18, gal, 4.45, Northside Dairy Co.",
      "OATMILK barista ed., 4, 12 x 1 L case, 45.36, Northside Dairy Co.",
      "Heavy Cream, 6, 1/2 gal, 11.95, Northside Dairy Co.",
      "Espresso Beans - House, 4, 5 lb, 69.75, Tidewater Coffee Roasters",
      "Decaf beans, 1, 5lb, 66.00, Tidewater Coffee Roasters",
      "Avocado, 2, 48ct, 62.40, Pier Street Produce",
      "Butter unsalted, 1, 36x1lb case, 181.44, Northside Dairy Co.",
      "Eggs Lg, 3, 30ct flat, 7.80, Pier Street Produce",
      "Vanilla syrup, 6, 750ml, 8.25, Gull & Grain Supply",
      "12oz hot cups, 2, 1000ct, 84.00, Bayline Paper Supply",
    ].join("\n"),
    context: {
      shop: SHOP, prevLabel: PREV, curLabel: CUR,
      sales: { prior: 9215, current: 9684 },
      labor: { cost: 3050, targetPct: 30 },
      billsDue: [
        { vendor: "Northside Dairy Co.", amount: 652.1, due: "Tue Dec 15" },
        { vendor: "Tidewater Coffee Roasters", amount: 345.75, due: "Thu Dec 17" },
        { vendor: "Bayline Paper Supply", amount: 168, due: "Sat Dec 19" },
      ],
    },
  },
  {
    id: "pack-size-trap",
    title: "Pack-Size Trap",
    blurb: "Vendors switched pack sizes. The stickers scream spike — the per-unit math says otherwise.",
    prevText: [
      "Whole milk 1L carton x24 @ $1.89 — Northside Dairy Co.",
      "Cold brew conc 64oz x3 @ $21.50 — Tidewater Coffee Roasters",
      "12oz lids 50ct sleeve x20 @ $3.10 — Bayline Paper Supply",
      "Cane sugar 4lb bag x5 @ $3.96 — Gull & Grain Supply",
      "Lemons 5lb bag x2 @ $7.50 — Pier Street Produce",
      "Chai concentrate 32oz x6 @ $7.20 — Gull & Grain Supply",
      "Napkins 500ct x4 @ $6.40 — Bayline Paper Supply",
    ].join("\n"),
    curText: [
      "Whole Milk 12x1L case x2 @ $22.20 — Northside Dairy Co.",
      "Cold Brew Concentrate 2L x5 @ $23.40 — Tidewater Coffee Roasters",
      "12oz Lids 1000ct case x1 @ $58.00 — Bayline Paper Supply",
      "Cane Sugar 25lb bag x1 @ $21.75 — Gull & Grain Supply",
      "Lemons 36ct x2 @ $9.00 — Pier Street Produce",
      "Chai Concentrate 1L x6 @ $9.10 — Gull & Grain Supply",
      "Napkins 500ct x4 @ $6.40 — Bayline Paper Supply",
    ].join("\n"),
    context: {
      shop: SHOP, prevLabel: PREV, curLabel: CUR,
      sales: { prior: 8870, current: 8790 },
      labor: { cost: 2720, targetPct: 30 },
      billsDue: [
        { vendor: "Gull & Grain Supply", amount: 129.85, due: "Wed Dec 16" },
        { vendor: "Bayline Paper Supply", amount: 83.6, due: "Fri Dec 18" },
      ],
    },
  },
  {
    id: "clean-week",
    title: "Clean Week",
    blurb: "Nothing moved more than a couple of percent. A good brief says so in one breath.",
    prevText: [
      "Item\tQty\tUnit/Pack\tPrice\tVendor",
      "Whole Milk\t16\t1 gal\t4.39\tNorthside Dairy Co.",
      "Oat Milk\t3\t12x1L\t44.40\tNorthside Dairy Co.",
      "Espresso Beans\t4\t5 lb bag\t68.00\tTidewater Coffee Roasters",
      "Croissant Dough\t2\t60ct case\t54.00\tGull & Grain Supply",
      "16oz Cold Cups\t1\t1000ct\t96.00\tBayline Paper Supply",
    ].join("\n"),
    curText: [
      "Item\tQty\tUnit/Pack\tPrice\tVendor",
      "Whole Milk\t16\t1 gal\t4.41\tNorthside Dairy Co.",
      "Oat Milk\t3\t12x1L\t44.40\tNorthside Dairy Co.",
      "Espresso Beans\t4\t5 lb bag\t68.90\tTidewater Coffee Roasters",
      "Croissant Dough\t2\t60ct case\t53.10\tGull & Grain Supply",
      "16oz Cold Cups\t1\t1000ct\t96.00\tBayline Paper Supply",
    ].join("\n"),
    context: {
      shop: SHOP, prevLabel: PREV, curLabel: CUR,
      sales: { prior: 9010, current: 9122 },
      labor: { cost: 2690, targetPct: 30 },
      billsDue: [{ vendor: "Northside Dairy Co.", amount: 203.76, due: "Tue Dec 15" }],
    },
  },
];

export const DEFAULT_SCENARIO = SCENARIOS[0];

export function getScenario(id: string | undefined | null): Scenario | undefined {
  return SCENARIOS.find((s) => s.id === id);
}

/** Context used for pasted data: same fictional shop numbers, user supplies the lines. */
export const PASTE_CONTEXT: ShopContext = { ...DEFAULT_SCENARIO.context, prevLabel: "Last week", curLabel: "This week" };

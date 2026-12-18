/**
 * The pack size a product's NAME carries.
 *
 * Solar Seeds' order slip is written in kilograms: VARIETY / PKG / QTY (kg) /
 * RATE per kg. None of that can come from `product_distribution_ext.pack_size`
 * — it is `1` on all 884 of their SKUs — because the pack is written into the
 * SKU name instead ("Aasma 10g", "Alisha 500g (Tin/Packet)", "Carrot F1 Hyb-
 * DAWN -100g"), and `uom` is a free-text mix of KG, gms, gra, Tin, PKTS and
 * Nos. that frequently contradicts the name (an item named "…SUPER HOT -10G"
 * carries uom "KG").
 *
 * So the name is the source of truth, and it is a good one: across those 884
 * names there are 21 distinct sizes, all of them round (10 g, 50 g, 100 g,
 * 500 g, 1 kg, …), and NOT ONE name contains two of them. The parse is
 * therefore unambiguous rather than a guess.
 *
 * Deliberately NOT stored on a column. `order_items` already snapshots
 * `sku_name`, so deriving from that keeps an order's pack size as it was when
 * the order was taken even if the SKU is later renamed — and nothing has to be
 * back-filled or kept in step when Tally renames an item.
 */

/** Grams per unit for each spelling of a weight. */
const GRAMS: Record<string, number> = {
  g: 1, gm: 1, gms: 1, gram: 1, grams: 1, gra: 1,
  kg: 1000, kgs: 1000,
};

/** Millilitres per unit, for the handful of liquids (Solar Neem / Zyme). */
const ML: Record<string, number> = {
  ml: 1, ltr: 1000, ltrs: 1000, lt: 1000, lts: 1000, l: 1000,
};

const UNIT_RE = /(\d+(?:\.\d+)?)\s*(kgs?|gms?|grams?|gra|g|ml|ltrs?|lts?)(?![a-z])/gi;

export interface PackSize {
  /** The pack in grams, when the name states a weight. */
  grams: number | null;
  /** The pack in millilitres, when the name states a volume instead. */
  ml: number | null;
  /** How to write it on a slip: "10 g", "500 g", "1 kg", "500 ml". */
  label: string;
}

/**
 * Read the pack size out of a product name, or null when it does not state one.
 *
 * Returns null rather than a guess for:
 *   - a name with no size at all ("Amaranthus - Deep Red", the kilogram-level
 *     Tally stock items, which are already priced per kg);
 *   - a pack counted in seeds, not weight ("Rica (Cherry) 1000 Seeds");
 *   - a RANGE, which describes the produce and not the pack: "Pumpkin - F1 Hyb
 *     - Success (6-7 Kg)" must not come back as a 7 kg pack. Told apart from a
 *     variety number before the pack ("Bhendi Salar 600 - 500g") by how close
 *     the two numbers are — see the guard below.
 *
 * A name with several sizes is also refused: none exists in the live data, so
 * one appearing means the assumption behind this parser no longer holds and a
 * silent "first match wins" would put a wrong rate on a slip.
 */
export function parsePackSize(name: string | null | undefined): PackSize | null {
  if (!name || typeof name !== 'string') return null;

  const matches: Array<{ qty: number; unit: string; index: number }> = [];
  UNIT_RE.lastIndex = 0;
  for (let m = UNIT_RE.exec(name); m; m = UNIT_RE.exec(name)) {
    const qty = Number(m[1]);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    // "N - <size>" is refused when the N reads as the low end of a RANGE
    // describing the produce rather than a pack: "Pumpkin - F1 Hyb - Success
    // (6-7 Kg)" read as a 7 kg pack puts the rate 7,000x out on the slip.
    //
    // But a hyphen alone does not mean a range — a variety number is written
    // just the same way, and refusing on the hyphen cost three real packs
    // ("Takii Cucumber -KCU 04 - 25g", "Sweet Corn-Hyvrid-Kyoto 100-250gms",
    // and the slip's own "Bhendi Salar 600 - 500g"). What separates the two is
    // that a range's ends are CLOSE — produce is graded "6-7 Kg", never
    // "6-60 Kg" — while a variety number beside a pack size is unrelated
    // (600 → 500 g, 04 → 25 g, 100 → 250 g) and as often larger as smaller.
    //
    // So refuse only when the leading number is smaller than the size and no
    // less than half of it. That refuses every range shape ("6-7 Kg",
    // "2 - 3 kg", "1-2 Kg") and keeps all three real packs.
    const before = name.slice(0, m.index);
    const lead = /(\d+(?:\.\d+)?)\s*[-–]\s*$/.exec(before);
    if (lead) {
      const low = Number(lead[1]);
      if (Number.isFinite(low) && low > 0 && low < qty && qty <= low * 2) return null;
    }
    matches.push({ qty, unit: m[2].toLowerCase(), index: m.index });
  }
  if (matches.length !== 1) return null;

  const { qty, unit } = matches[0];
  if (unit in GRAMS) {
    const grams = qty * GRAMS[unit];
    if (!Number.isFinite(grams) || grams <= 0) return null;
    return { grams, ml: null, label: labelFor(grams, 'g', 'kg') };
  }
  const ml = qty * ML[unit];
  if (!Number.isFinite(ml) || ml <= 0) return null;
  return { grams: null, ml, label: labelFor(ml, 'ml', 'ltr') };
}

/** "10 g" / "500 g" / "1 kg" / "1.5 kg" — the big unit once it divides cleanly. */
function labelFor(amount: number, small: string, big: string): string {
  if (amount < 1000) return `${trim(amount)} ${small}`;
  return `${trim(amount / 1000)} ${big}`;
}

const trim = (n: number) => String(Math.round(n * 1000) / 1000);

/** Just the grams, for callers that only need the number. */
export function parsePackGrams(name: string | null | undefined): number | null {
  return parsePackSize(name)?.grams ?? null;
}

/**
 * The slip's QTY column: how many kilograms `qty` packs comes to.
 *
 * Null when the pack size is unknown, because "20" on a slip whose column says
 * kg, when the 20 is packets, is worse than a blank.
 */
export function quantityInKg(qty: number, grams: number | null | undefined): number | null {
  if (!grams || !Number.isFinite(grams) || !Number.isFinite(qty)) return null;
  return Math.round((qty * grams) / 1000 * 1000) / 1000;
}

/**
 * The slip's RATE column: the price of one kilogram, from the value of the line
 * and the kilograms it holds.
 *
 * Taken from the line value rather than the unit price so a discounted or
 * scheme-priced line reads back the rate actually charged, which is what the
 * dealer is checking the slip against.
 */
export function ratePerKg(lineValue: number, kg: number | null | undefined): number | null {
  if (!kg || !Number.isFinite(kg) || kg <= 0 || !Number.isFinite(lineValue)) return null;
  return Math.round((lineValue / kg) * 100) / 100;
}

/** The PKG column, for anything that has a name but not yet a quantity. */
export interface PackColumns {
  /** The PKG cell: "10 g", "1 kg", "500 ml", or null when the name is silent. */
  pack_label: string | null;
  pack_grams: number | null;
  pack_ml: number | null;
}

/** The three derived cells of the slip, for a priced or stored order line. */
export interface SlipColumns extends PackColumns {
  /** The QTY cell, in kilograms. */
  qty_kg: number | null;
  /** The RATE cell: rupees per kilogram. */
  rate_per_kg: number | null;
}

export function packColumns(name: string | null | undefined): PackColumns {
  const p = parsePackSize(name);
  return { pack_label: p?.label ?? null, pack_grams: p?.grams ?? null, pack_ml: p?.ml ?? null };
}

/**
 * Shape of an order line this needs to read, satisfied by both a `PricedLine`
 * and a stored `order_items` row — which is why the slip can be drawn on a
 * preview and on a saved order from the same code.
 */
export interface SlipLineInput {
  sku_name?: string | null;
  qty?: number | string | null;
  taxable_value?: number | string | null;
  is_free_good?: boolean | null;
}

/**
 * Derive PKG / QTY (kg) / RATE per kg for one line.
 *
 * `rate_per_kg` is null on a free good: the slip writes the scheme's name in
 * that cell ("F.G.O Scheme"), and a free line's value is zero, so a rate of
 * ₹0/kg would read as the goods being worthless rather than given.
 */
export function slipColumns(line: SlipLineInput): SlipColumns {
  const cols = packColumns(line?.sku_name);
  const qty = Number(line?.qty);
  const qty_kg = Number.isFinite(qty) ? quantityInKg(qty, cols.pack_grams) : null;
  const value = Number(line?.taxable_value);
  const rate_per_kg = line?.is_free_good || !Number.isFinite(value) ? null : ratePerKg(value, qty_kg);
  return { ...cols, qty_kg, rate_per_kg };
}

/**
 * Decorate every line of an order with its slip columns, leaving the line
 * otherwise untouched. A null/non-array input comes back as an empty array so a
 * caller can hand this an order with no items.
 */
export function withSlipColumns<T extends SlipLineInput>(lines: T[] | null | undefined): Array<T & SlipColumns> {
  if (!Array.isArray(lines)) return [];
  return lines.map((l) => ({ ...l, ...slipColumns(l) }));
}

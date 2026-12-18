/**
 * Reading the pack size out of a product name.
 *
 * Every case here is a real Solar Seeds SKU name (884 of them, 21 distinct
 * sizes). The ones that matter most are the refusals: a wrong pack size puts a
 * wrong rate-per-kg on the slip a dealer signs, and it does it silently.
 */
import {
  parsePackSize, parsePackGrams, quantityInKg, ratePerKg, packColumns, withSlipColumns,
} from '../src/utils/packSize';

describe('the common shapes, which are most of the catalogue', () => {
  const cases: Array<[string, number, string]> = [
    ['Aasma 10g', 10, '10 g'],                                   // 111 SKUs
    ['Arjun 50g', 50, '50 g'],                                   //  69
    ['Amulya 100g', 100, '100 g'],                               //  67
    ['Amara 500g', 500, '500 g'],                                //  47
    ['All Green  Jyothi 1kg', 1000, '1 kg'],                     //  44
    ['Alka 25g', 25, '25 g'],                                    //  29
    ['Andy 250g', 250, '250 g'],                                 //  21
    ['American Seeds/Solar Pop 5kg', 5000, '5 kg'],              //   7
    ['Carrot - Solar Kuroda Special (200g)', 200, '200 g'],      //   5
    ['Carrot - Early Nantes (300g)', 300, '300 g'],              //   4
  ];
  it.each(cases)('%s → %i g', (name, grams, label) => {
    expect(parsePackSize(name)).toEqual({ grams, ml: null, label });
  });
});

describe('the spellings the catalogue actually uses', () => {
  it('takes gm, gms and gra as grams', () => {
    expect(parsePackGrams('Merisol-MarigoldF1-Sindu Orange-100-Tall-1gm')).toBe(1);
    expect(parsePackGrams('Old-Solar Lal 50 gra')).toBe(50);
    expect(parsePackGrams('OLD-Takii - Cucumber - F1 Hyb - KCU - 05 (10g)')).toBe(10);
  });

  it('is case-blind, which "SUPER HOT -10G" needs', () => {
    expect(parsePackGrams('F1 HYB CHILLI - SUPER HOT -10G')).toBe(10);
    expect(parsePackGrams('SS 345/Sam 295 50G')).toBe(50);
  });

  it('reads a size wherever it sits in the name, not only at the end', () => {
    expect(parsePackGrams('Carrot F1 Hyb- DAWN -100g')).toBe(100);
    expect(parsePackGrams('Beet Root - Solar Ruby Queen (250g Tin)')).toBe(250);
    expect(parsePackGrams('OlTakii - Watermelon F1 Hyb - Phoenix (100gm) Pouch')).toBe(100);
    expect(parsePackGrams('Alisha 500g (Tin/Packet)')).toBe(500);
  });

  it('is not fooled by a variety number that is not a size', () => {
    // "900" then "100g": the variety is Kabini-900, the pack is 100 g.
    expect(parsePackGrams('CUCUMBER- F1 HYB- SCG 909 25g')).toBe(25);
    expect(parsePackGrams('SS Sharanya 25g')).toBe(25);
  });

  it('handles the liquids separately — they are not sold by weight', () => {
    expect(parsePackSize('SOLAR NEEM- 500ML')).toEqual({ grams: null, ml: 500, label: '500 ml' });
    expect(parsePackSize('SOLAR ZYME- 1LTR')).toEqual({ grams: null, ml: 1000, label: '1 ltr' });
    expect(parsePackSize('SOLAR NEEM 5LTR')).toEqual({ grams: null, ml: 5000, label: '5 ltr' });
    expect(parsePackGrams('SOLAR ZYME- 250ML')).toBeNull();
  });
});

describe('what it refuses, which is the point', () => {
  it('says nothing about a kilogram-level stock item', () => {
    // These are already priced per kg; there is no pack to state.
    for (const n of ['Amaranthus - Deep Red', 'Ash Gourd', 'Watermelon - F1 Hyb - SS 345',
                     'Brinjal F1 Hyb- Hardik', 'CARROT - SS Kesari']) {
      expect(parsePackSize(n)).toBeNull();
    }
  });

  it('refuses a range, which is the produce\'s weight and not the pack', () => {
    // The one false positive in the live catalogue: a 7 kg "pack" of pumpkin seed
    // would be 7,000x the real rate per kg on the slip.
    expect(parsePackSize('Pumpkin - F1 Hyb - Success (6-7 Kg)')).toBeNull();
    expect(parsePackSize('Tomato (2 - 3 kg)')).toBeNull();
    expect(parsePackSize('Melon 6–7 Kg')).toBeNull();
    // A range whose ends are exactly double is still a range, not a 2 kg pack.
    expect(parsePackSize('Cabbage (1-2 Kg)')).toBeNull();
  });

  it('reads a variety number before the pack as a variety number', () => {
    // These are the three live names a bare hyphen test wrongly refused. Each
    // is a real pack whose leading number is the VARIETY — told apart from a
    // range because the two numbers are nowhere near each other, or run the
    // other way.
    //
    // 250 gms is the pack and "Kyoto 100" the variety:
    expect(parsePackGrams('Sweet Corn-Hyvrid-Kyoto 100-250gms')).toBe(250);
    // 25 g is the pack and "KCU 04" the variety:
    expect(parsePackGrams('Takii Cucumber -KCU 04 - 25g Pouches')).toBe(25);
    // Line 2 of the attached slip — 500 gm of "Bhendi Salar 600":
    expect(parsePackGrams('Bhendi Salar 600 - 500g')).toBe(500);
    // A space before the hyphen and none after is the same shape, also a pack.
    expect(parsePackGrams('Carrot F1 Hyb - Kabini -900 -100g')).toBe(100);
    expect(parsePackGrams('Carrot F1 Hyb -Nandi 900 -100g')).toBe(100);
  });

  it('refuses a pack counted in seeds rather than weighed', () => {
    expect(parsePackSize('KYOTO 136 (POLY HOUSE) 1000 Seeds')).toBeNull();
    expect(parsePackSize('Rica (Cherry) 1000 Seeds')).toBeNull();
  });

  it('refuses a name with two sizes rather than taking the first', () => {
    // None exists today. If one appears, the assumption this parser rests on is
    // gone, and guessing would put a wrong rate on a slip.
    expect(parsePackSize('Combo 10g + 50g')).toBeNull();
    expect(parsePackSize('Trial 100g and 1kg pouch')).toBeNull();
  });

  it('is not tripped by a unit letter inside a word', () => {
    expect(parsePackSize('Hybrid 10 Gold')).toBeNull();
    expect(parsePackSize('Variety 25 Green')).toBeNull();
    expect(parsePackSize('Solar 5 Kgsomething')).toBeNull();
  });

  it('handles rubbish without throwing', () => {
    for (const n of [null, undefined, '', '   ', '0g', '0 kg', 'g', 'kg']) {
      expect(parsePackSize(n as string)).toBeNull();
    }
  });

  it('does not leak regex state between calls', () => {
    // A module-level /g regex keeps lastIndex; two identical calls must agree.
    expect(parsePackGrams('Aasma 10g')).toBe(10);
    expect(parsePackGrams('Aasma 10g')).toBe(10);
    expect(parsePackGrams('Aasma 10g')).toBe(10);
  });
});

describe('the slip\'s two derived columns', () => {
  it('turns packs into kilograms', () => {
    expect(quantityInKg(20, 500)).toBe(10);      // 20 x 500 g = 10 kg
    expect(quantityInKg(1, 10)).toBe(0.01);      // 1 x 10 g
    expect(quantityInKg(3, 1000)).toBe(3);
    expect(quantityInKg(7, 250)).toBe(1.75);
  });

  it('leaves the quantity blank when the pack is unknown, rather than guessing', () => {
    expect(quantityInKg(20, null)).toBeNull();
    expect(quantityInKg(20, 0)).toBeNull();
  });

  it('reads the rate back off the line value, so a discount shows in it', () => {
    // 20 packets of 500 g = 10 kg; a Rs 49,000 line is Rs 4,900 per kg.
    expect(ratePerKg(49000, quantityInKg(20, 500))).toBe(4900);
    // The same line after a 10% scheme discount reads the discounted rate.
    expect(ratePerKg(44100, quantityInKg(20, 500))).toBe(4410);
  });

  it('gives no rate when there are no kilograms to divide by', () => {
    expect(ratePerKg(4900, null)).toBeNull();
    expect(ratePerKg(4900, 0)).toBeNull();
  });

  it('matches the attached slip: Ash Gourd Pooja, 10 gm, 1 Kg, Rs 4,900', () => {
    // The slip reads: pack 10 gm, quantity 1 kg, rate 4,900/kg. 1 kg of a 10 g
    // pack is 100 packets, and 100 x Rs 49 is the Rs 4,900 the slip states.
    const pack = parsePackSize('Ash Gourd Pooja 10 gm');
    expect(pack).toEqual({ grams: 10, ml: null, label: '10 g' });
    const kg = quantityInKg(100, pack!.grams);
    expect(kg).toBe(1);
    expect(ratePerKg(4900, kg)).toBe(4900);
  });
});

describe('the decorator the API serves', () => {
  it('derives all four slip cells from one order line', () => {
    // Line 1 of the attached slip: "Ash Gourd Pooja | 10 gm | 1 Kg | 4900".
    // 100 pouches of 10 g is the 1 kg, and Rs 4,900 for it is the rate per kg.
    const [line] = withSlipColumns([
      { sku_name: 'Ash Gourd - Pooja 10g', qty: 100, taxable_value: 4900 },
    ]);
    expect(line.pack_label).toBe('10 g');
    expect(line.pack_grams).toBe(10);
    expect(line.qty_kg).toBe(1);
    expect(line.rate_per_kg).toBe(4900);
    // and it leaves the line it was handed intact
    expect(line.sku_name).toBe('Ash Gourd - Pooja 10g');
  });

  it('leaves the rate blank on a free good so the slip can name the scheme', () => {
    // "Bhendi Salar 600 | 500 gm | 20 kg | F.G.O Scheme" — the slip writes the
    // scheme in the rate cell, and a free line's value is 0, so Rs 0/kg would
    // read as worthless rather than free.
    const [line] = withSlipColumns([
      { sku_name: 'Bhendi Salar 600 - 500g', qty: 40, taxable_value: 0, is_free_good: true },
    ]);
    expect(line.qty_kg).toBe(20);
    expect(line.rate_per_kg).toBeNull();
  });

  it('blanks the derived cells for a line whose pack the name never states', () => {
    const [line] = withSlipColumns([
      { sku_name: 'Rica (Cherry) 1000 Seeds', qty: 5, taxable_value: 1200 },
    ]);
    expect(line.pack_label).toBeNull();
    expect(line.qty_kg).toBeNull();
    // No kilograms means no rate per kilogram — not a rate of 1200.
    expect(line.rate_per_kg).toBeNull();
  });

  it('reads a kilogram-level stock line as itself, not as a pack', () => {
    const [line] = withSlipColumns([
      { sku_name: 'Tomato F1 Hyb - Abhinav 1 Kg', qty: 3, taxable_value: 30000 },
    ]);
    expect(line.pack_label).toBe('1 kg');
    expect(line.qty_kg).toBe(3);
    expect(line.rate_per_kg).toBe(10000);
  });

  it('handles a litre pack without claiming it is kilograms', () => {
    const [line] = withSlipColumns([{ sku_name: 'SOLAR NEEM 5LTR', qty: 2, taxable_value: 3000 }]);
    expect(line.pack_label).toBe('5 ltr');
    expect(line.pack_ml).toBe(5000);
    expect(line.pack_grams).toBeNull();
    // A litre is not a kilogram, so the kg columns stay blank rather than guess.
    expect(line.qty_kg).toBeNull();
    expect(line.rate_per_kg).toBeNull();
  });

  it('survives an order with no items at all', () => {
    expect(withSlipColumns(null)).toEqual([]);
    expect(withSlipColumns(undefined)).toEqual([]);
    expect(withSlipColumns([])).toEqual([]);
  });

  it('reads a string qty, which is what PostgREST hands back for numerics', () => {
    const [line] = withSlipColumns([
      { sku_name: 'Carrot F1 Hyb - DAWN -100g', qty: '10' as any, taxable_value: '600' as any },
    ]);
    expect(line.qty_kg).toBe(1);
    expect(line.rate_per_kg).toBe(600);
  });

  it('gives the catalogue a per-kg rate for the listed pack price', () => {
    // SS Kesari: a 500 g pouch at Rs 300 is the Rs 600/kg on the offer card.
    const pack = packColumns('SS Kesari CARROT (Desi) Improved 500g');
    expect(pack.pack_label).toBe('500 g');
    expect(ratePerKg(300, quantityInKg(1, pack.pack_grams))).toBe(600);
  });
});

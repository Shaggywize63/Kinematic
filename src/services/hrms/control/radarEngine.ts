/**
 * HRMS phase 24 — THE RULE RADAR: statutory changes, and what each one does to THIS company's own people.
 *
 * Ported from the dashboard prototype (src/lib/hrms/control/radar.ts), with two deliberate changes and one
 * correction. Read these before trusting anything this file returns.
 *
 * ─────────────────────────────── 1. THE FOUR PLACEHOLDER ADVISORIES ARE GONE ───────────────────────────────
 *
 * The prototype ended its feed with four items carrying `kind: 'sample'` and the source line "Sample advisory
 * written for this preview. It is not a real notification.": a Karnataka PT revision "under review", pending
 * Labour Code state rules, an ESI ceiling rise "discussed, not notified", and a next minimum-wage revision — each
 * dated 2027 with `dateLabel: 'Placeholder date'`.
 *
 * They are not ported. An invented advisory in a compliance feed is worse than an empty feed: somebody plans
 * around a date nobody notified, and the thing that makes it safe in a demo (the word "sample" in small print) is
 * exactly what gets lost the moment the item is counted, sorted by date, or made into a task with a deadline.
 *
 * ─────────────────────────── 2. THE REAL PROBLEM: HALF THE TABLES ARE PREVIEW VALUES ───────────────────────────
 *
 * Dropping those four is not enough, and this is the part worth reading. The rules tables say of themselves:
 *
 *     'indicative' — sample value for the preview; state tables especially change often
 *     A real payroll run must not go live until every 'reported' and 'indicative' row has been confirmed.
 *     LAW_VERSION = 'IN-2026.11 (preview)'
 *
 * PT_RULES, LWF_RULES and MIN_WAGES are `indicative` throughout — and those three feed the min-wage, LWF and
 * PT-February items, which the prototype tagged `kind: 'rule'` as though they were notified law. Their own source
 * strings admit it ("Sample state table in the rules tables"), but a `kind` of 'rule' and a confident title are
 * what a screen reads.
 *
 * So every item here carries `actionable`. An item is actionable only when its figure is `verified` or `reported`
 * — a real notification somebody can be held to. An `indicative` item is still RETURNED, because an admin should
 * see that the product holds a professional-tax table at all and that it needs confirming, but it is marked
 * `actionable: false`, it is excluded from `upcomingCount`, and `whyNotActionable` says in one sentence what has
 * to happen first. A radar that silently promoted preview figures to advisories would be the worst thing this
 * module could be.
 *
 * ──────────────────────────────── 3. ONE CORRECTED CONFIDENCE ────────────────────────────────
 *
 * `tds-new-regime` claimed `confidence: TDS.newRegime.confidence` — 'reported' — while its own source text said
 * "Slabs are sample values in the rules tables". Those two cannot both be true, and the prototype showed the
 * flattering one. It is `indicative` here, with the reason recorded. This is a correction to the port, not a
 * change to the rules tables: if somebody confirms the slabs against the notification and marks them 'reported',
 * this item becomes actionable with no code change.
 *
 * ──────────────────────────────── what is genuinely real here ────────────────────────────────
 *
 * The IMPACT side is real whatever the rule's provenance, because it is computed from the company's own employees
 * through the actual payroll engine: who is a PF member, whose wages cross the new ceiling and by how much, who
 * is within the ESI ceiling, who fails the 50% wages rule and what the add-back costs, which fixed-term people
 * reach gratuity eligibility and when. That is the half worth having on a server, and it is why the indicative
 * items are kept rather than hidden: "nobody works in Karnataka, so this does not touch us" is a true and useful
 * answer even about an unconfirmed table.
 *
 * `today` is a required argument everywhere. The prototype defaulted it to a hard-coded `PREVIEW_TODAY`, which on
 * a server would quietly freeze the whole feed at a date in a fixture.
 */
import {
  ESI, HRA_METROS, isMetroCity, LABOUR_CODES, LAW_VERSION, LWF_RULES, lwfFor, minWageFor, MIN_WAGES, monthEnd, PF,
  PT_RULES, TDS, valueOn,
} from '../payroll/engine/rules';
import { annualTax, buildBreakup } from '../payroll/engine';
import type { HrmsDb, Payslip } from '../payroll/engine';
import { addDays, addMonths, diffDays, fmtDate, fmtMonth, fullName, inr } from '../payroll/engine/format';
import { cleanCopy, hasEsi, slipsForMonth, wageRuleStats } from './simulateEngine';

type Id = string;
type ISODate = string;
type Month = string;
type Confidence = 'verified' | 'reported' | 'indicative';

export type RadarCategory = 'PF' | 'ESI' | 'PT' | 'LWF' | 'TDS' | 'Wages' | 'Labour Codes';
export const RADAR_CATEGORIES: RadarCategory[] = ['PF', 'ESI', 'PT', 'LWF', 'TDS', 'Wages', 'Labour Codes'];
export const RADAR_STATUS_LABEL = { new: 'New', acknowledged: 'Acknowledged', applied: 'Applied in config', not_applicable: 'Not applicable' } as const;
export type RadarStatus = keyof typeof RADAR_STATUS_LABEL;

/** The laws hrms_compliance_tasks accepts (migration_hrms_privacy.sql's hrms_compliance_law_chk). */
export type ComplianceLaw = 'PF' | 'ESI' | 'PT' | 'LWF' | 'TDS' | 'Shops' | 'CLRA' | 'POSH' | 'Gratuity' | 'Bonus';

/** 'Placeholder date' is deliberately absent: the items that used it are not ported. */
export type DateLabel = 'Effective' | 'Notified' | 'Next applies';

export interface RadarItem {
  id: string;
  title: string;
  category: RadarCategory;
  effectiveOn: ISODate;
  dateLabel: DateLabel;
  confidence: Confidence;
  /** The source text as the rules tables have it — including, where true, that the figure is a preview value. */
  source: string;
  summary: string;
  /** The compliance-calendar law a task made from this item is filed under. The closest fit; the calendar's list is fixed. */
  law: ComplianceLaw;
  state?: string;
  /**
   * Whether this is a change somebody can be held to. False for an `indicative` figure — a preview value in the
   * rules tables, not a notification. Only actionable items are counted as upcoming.
   */
  actionable: boolean;
  /** One sentence, present only when `actionable` is false, saying what has to happen before it can be acted on. */
  whyNotActionable?: string;
}

const PREVIEW_VALUE_REASON =
  `This figure is a preview value in the rules tables (${LAW_VERSION}), not a notification. Confirm it against the `
  + 'gazette and mark it reported before planning around it.';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** An item is actionable only on a verified or reported figure. Everything else says why not, in one sentence. */
function gate(confidence: Confidence, reason = PREVIEW_VALUE_REASON): Pick<RadarItem, 'actionable' | 'whyNotActionable'> {
  return confidence === 'indicative' ? { actionable: false, whyNotActionable: reason } : { actionable: true };
}

/** The next first-of-month on or after today when a state fund collects (months are numbers 1 to 12). */
function nextContributionMonth(months: number[], today: ISODate): Month {
  const first = today.slice(0, 7);
  for (let i = 0; i < 24; i++) {
    const m = addMonths(first, i);
    if (months.includes(Number(m.slice(5, 7)))) return m;
  }
  return first;
}

/** Date of the bonus-ceiling notification, from the source note in the rules tables (S.O. 4711(E), 25 Aug 2026, as reported). */
const BONUS_NOTIFIED_ON: ISODate = '2026-08-25';

export const refMonth = (today: ISODate): Month => today.slice(0, 7);

export function buildRadarItems(today: ISODate): RadarItem[] {
  const items: RadarItem[] = [];

  PF.ceiling.forEach((row, i) => {
    const prev = PF.ceiling[i - 1];
    items.push({
      id: `pf-ceiling-${row.from}`, category: 'PF', law: 'PF', effectiveOn: row.from, dateLabel: 'Effective',
      title: prev ? `PF wage ceiling rises from ${inr(prev.value)} to ${inr(row.value)}` : `PF wage ceiling set at ${inr(row.value)}`,
      confidence: row.confidence, source: row.source,
      summary: prev
        ? 'PF is worked out on wages up to the ceiling. When the ceiling rises, the employee and the employer both pay more for everyone whose wages are above the old ceiling.'
        : 'PF is worked out on wages up to the ceiling, unless the company pays on full wages.',
      ...gate(row.confidence),
    });
  });

  ESI.ceiling.forEach((row) => {
    items.push({
      id: `esi-ceiling-${row.from}`, category: 'ESI', law: 'ESI', effectiveOn: row.from, dateLabel: 'Effective',
      title: `ESI wage ceiling ${inr(row.value)} a month`, confidence: row.confidence, source: row.source,
      summary: 'ESI covers people whose gross pay is at or below the ceiling. Above it, the person leaves the scheme.',
      ...gate(row.confidence),
    });
  });

  HRA_METROS.forEach((row, i) => {
    const prev = HRA_METROS[i - 1]?.value ?? [];
    const added = row.value.filter((c) => !prev.includes(c));
    items.push({
      id: `hra-metro-${row.from}`, category: 'TDS', law: 'TDS', effectiveOn: row.from, dateLabel: 'Effective',
      title: i === 0 ? `HRA metro list: ${row.value.join(', ')}` : `${added.join(', ')} join the 50% HRA rate`,
      confidence: row.confidence, source: row.source,
      summary: 'In the old tax regime, someone in a metro city can claim house rent allowance up to 50% of basic instead of 40%. It changes the TDS of people who rent and chose the old regime.',
      ...gate(row.confidence),
    });
  });

  // See the header, point 3: the prototype showed this as 'reported' while its own source said the slabs are
  // sample values. The honest tag is the lower one.
  items.push({
    id: 'tds-new-regime', category: 'TDS', law: 'TDS', effectiveOn: '2026-04-01', dateLabel: 'Effective',
    title: 'Salary TDS under the Income-tax Act 2025, new regime slabs',
    confidence: 'indicative',
    source: 'Income-tax Act 2025, from 1 April 2026 (as reported). The slabs themselves are preview values in the rules tables.',
    summary: 'The new regime is the default. TDS on salary follows the slabs, the standard deduction and the rebate in the rules tables.',
    actionable: false,
    whyNotActionable: `The Act is reported, but the slab figures are preview values (${LAW_VERSION}). Confirm the slabs, the standard deduction and the rebate against the notification before planning around them.`,
  });

  const wageStates = Array.from(new Set(MIN_WAGES.map((m) => m.state)));
  for (const state of wageStates) {
    const rows = MIN_WAGES.filter((m) => m.state === state);
    const un = rows.find((r) => r.skill === 'unskilled');
    const confidence: Confidence = rows.some((r) => r.confidence === 'indicative') ? 'indicative' : 'reported';
    items.push({
      id: `min-wage-${slug(state)}`, category: 'Wages', law: 'Bonus', state,
      effectiveOn: rows.map((r) => r.asOn).sort()[0]!, dateLabel: 'Effective',
      title: `Minimum wage reference, ${state}`,
      confidence,
      source: 'Minimum wage table in the rules tables. Each state revises on its own cycle.',
      summary: `${un ? `Unskilled ${inr(un.monthly)} a month. ` : ''}${rows.filter((r) => r.skill !== 'unskilled').map((r) => `${r.skill.replace('_', '-')} ${inr(r.monthly)}`).join(', ')}${rows.length > 1 ? '. ' : ''}Pay below the minimum is an offence, so the lowest paid person is the one to watch.`,
      ...gate(confidence),
    });
  }

  items.push({
    id: 'labour-codes-in-force', category: 'Labour Codes', law: 'Shops', effectiveOn: LABOUR_CODES.inForceFrom, dateLabel: 'Effective',
    title: 'Labour Codes in force: the 50% wages rule, overtime and settlement time',
    confidence: 'reported', source: `Labour Codes, in force from ${fmtDate(LABOUR_CODES.inForceFrom)} (as reported).`,
    summary: `Wages must be at least ${LABOUR_CODES.minWagePercent}% of total pay. Overtime is paid at not less than ${LABOUR_CODES.overtimeMultiplier} times the rate, up to ${LABOUR_CODES.overtimeQuarterlyCapHours} hours a quarter. Full and final settlement is due within ${LABOUR_CODES.settlementWorkingDays} working days of the last day.`,
    ...gate('reported'),
  });
  items.push({
    id: 'gratuity-fixed-term', category: 'Labour Codes', law: 'Gratuity', effectiveOn: LABOUR_CODES.inForceFrom, dateLabel: 'Effective',
    title: `Gratuity for fixed-term staff after ${LABOUR_CODES.gratuity.fixedTermYears} year`,
    confidence: 'reported', source: `Labour Codes, from ${fmtDate(LABOUR_CODES.inForceFrom)} (as reported).`,
    summary: `Fixed-term employees become eligible for gratuity after ${LABOUR_CODES.gratuity.fixedTermYears} year of service. Permanent staff need ${LABOUR_CODES.gratuity.permanentYears} years.`,
    ...gate('reported'),
  });
  items.push({
    id: 'bonus-ceiling', category: 'Wages', law: 'Bonus', effectiveOn: BONUS_NOTIFIED_ON, dateLabel: 'Notified',
    title: `Bonus eligibility ceiling ${inr(LABOUR_CODES.bonus.eligibilityCeiling)} a month`,
    confidence: 'reported', source: 'S.O. 4711(E), 25 Aug 2026 (as reported).',
    summary: 'People whose monthly wages are at or below the ceiling are eligible for the statutory bonus. The date is the notification date; the start date is not stated in the rules tables.',
    ...gate('reported'),
  });

  for (const rule of LWF_RULES) {
    const month = nextContributionMonth(rule.months, today);
    items.push({
      id: `lwf-${slug(rule.state)}`, category: 'LWF', law: 'LWF', state: rule.state, effectiveOn: `${month}-01`, dateLabel: 'Next applies',
      title: `Labour welfare fund, ${rule.state}: next deduction in ${fmtMonth(month)}`,
      confidence: rule.confidence, source: 'State table in the rules tables (contribution months and amounts).',
      summary: `The fund is collected in month ${rule.months.join(' and ')} of the year. Each state sets its own amount.`,
      ...gate(rule.confidence),
    });
  }

  const febStates = PT_RULES.filter((r) => r.februaryAmount);
  if (febStates.length) {
    const feb = Number(today.slice(5, 7)) >= 2 ? `${Number(today.slice(0, 4)) + 1}-02` : `${today.slice(0, 4)}-02`;
    const confidence: Confidence = febStates.some((r) => r.confidence === 'indicative') ? 'indicative' : 'reported';
    items.push({
      id: 'pt-february-balance', category: 'PT', law: 'PT', effectiveOn: `${feb}-01`, dateLabel: 'Next applies',
      title: `Professional tax: higher February amount in ${febStates.map((r) => r.state).join(' and ')}`,
      confidence,
      source: 'State tables in the rules tables. Some states collect the annual balance in February.',
      summary: 'In February these states charge a different amount from the other eleven months, so the February payroll shows more professional tax.',
      ...gate(confidence),
    });
  }

  return items;
}

// ───────────────────────────── filters and groups ─────────────────────────────
export const daysUntil = (item: Pick<RadarItem, 'effectiveOn'>, today: ISODate): number => diffDays(today, item.effectiveOn);

export function effectiveWithin(items: RadarItem[], days: number, today: ISODate): RadarItem[] {
  return items.filter((i) => { const d = daysUntil(i, today); return d >= 0 && d <= days; });
}

export function sortFeed(items: RadarItem[], today: ISODate): RadarItem[] {
  const rank = (i: RadarItem) => { const d = daysUntil(i, today); return d >= 0 ? d : 100000 - d; };
  return [...items].sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
}

export function whenText(item: RadarItem, today: ISODate): string {
  const d = daysUntil(item, today);
  if (d === 0) return `${item.dateLabel} today`;
  if (d > 0) return `${item.dateLabel} ${fmtDate(item.effectiveOn)}, in ${d} day${d === 1 ? '' : 's'}`;
  return `${item.dateLabel} ${fmtDate(item.effectiveOn)}, ${-d} day${d === -1 ? '' : 's'} ago`;
}

/**
 * How many changes are genuinely coming up. ONLY actionable items are counted: a count that included a preview
 * figure would put a number on a badge that an admin reads as "things I must do".
 */
export function upcomingCount(items: RadarItem[], days: number, today: ISODate): number {
  return effectiveWithin(items.filter((i) => i.actionable), days, today).length;
}

// ───────────────────────────── impact on this company ─────────────────────────────
export interface Impact {
  /** One plain sentence, shown on the card. */
  headline: string;
  /** People the change touches. */
  employees: number;
  /** Rupees a month, each with what it is. */
  money: { label: string; value: number }[];
  lines: { label: string; value: string }[];
  people: { employeeId: Id; detail: string }[];
  /** Names of the legal entities and states touched. */
  scopes: string[];
  /** How it was worked out. */
  basis: string;
  entityId?: Id;
  state?: string;
}

interface Ctx {
  base: HrmsDb;
  today: ISODate;
  ref: Month;
  month: (m: Month) => Payslip[];
  live: HrmsDb['employees'];
  loc: (e: HrmsDb['employees'][number]) => HrmsDb['locations'][number] | undefined;
  entName: (id: Id) => string;
}

function makeCtx(db: HrmsDb, today: ISODate): Ctx {
  const base = cleanCopy(db);
  const cache = new Map<Month, Payslip[]>();
  return {
    base,
    today,
    ref: refMonth(today),
    month: (m) => { let s = cache.get(m); if (!s) { s = slipsForMonth(base, m); cache.set(m, s); } return s; },
    live: base.employees.filter((e) => (e.status === 'active' || e.status === 'on_notice') && !!e.annualCtc && !!e.structureId),
    loc: (e) => base.locations.find((l) => l.id === e.locationId),
    entName: (id) => base.entities.find((x) => x.id === id)?.name ?? id,
  };
}

const sum = (xs: number[]) => xs.reduce((t, x) => t + x, 0);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const topEntity = (c: Ctx, ids: Id[]): Id | undefined => {
  const count = new Map<Id, number>();
  for (const id of ids) count.set(id, (count.get(id) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
};
const none = (headline: string, basis: string): Impact => ({ headline, employees: 0, money: [], lines: [], people: [], scopes: [], basis });

/** A structure may have been deleted under an employee; the prototype's `!` would have thrown on a real database. */
const structOf = (c: Ctx, e: HrmsDb['employees'][number]) => c.base.structures.find((s) => s.id === e.structureId);

function pfImpact(c: Ctx, index: number): Impact {
  const row = PF.ceiling[index]!;
  const prev = PF.ceiling[index - 1];
  const asOn = row.from;
  const basis = prev
    ? `Salary breakup for every PF member on ${fmtDate(addDays(asOn, -1))} and on ${fmtDate(asOn)}, with the ceiling in force on each date.`
    : 'Salary breakup for every PF member on the effective date, with the ceiling in force then.';
  if (!prev) {
    const members = c.live.filter((e) => e.pfMember);
    const capped = members.filter((e) => {
      const st = structOf(c, e);
      if (!st) return false;
      const b = buildBreakup(st, e.annualCtc ?? 0, { asOn: c.today, pfMember: true, pfOnActual: e.pfOnActualWage, overrides: e.structureOverrides });
      return !e.pfOnActualWage && b.wageTest.codeWages > row.value;
    });
    return {
      headline: `${plural(members.length, 'person is a', 'people are')} PF member${members.length === 1 ? '' : 's'}. ${capped.length} of them have wages above this ${inr(row.value)} ceiling. Today's ceiling is ${inr(valueOn(PF.ceiling, c.today))}.`,
      employees: members.length, money: [], lines: [{ label: 'PF members', value: String(members.length) }], people: [], scopes: [], basis,
    };
  }
  let emp = 0; let er = 0;
  const people: Impact['people'] = [];
  const ents: Id[] = [];
  const states = new Set<string>();
  for (const e of c.live.filter((x) => x.pfMember)) {
    const st = structOf(c, e);
    if (!st) continue;
    const o = { pfMember: true, pfOnActual: e.pfOnActualWage, overrides: e.structureOverrides };
    const b0 = buildBreakup(st, e.annualCtc ?? 0, { asOn: addDays(asOn, -1), ...o });
    const b1 = buildBreakup(st, e.annualCtc ?? 0, { asOn, ...o });
    const d = b1.pfWage - b0.pfWage;
    if (!d) continue;
    const dEmp = Math.round((d * PF.employeeRate) / 100);
    const cap0 = valueOn(PF.ceiling, addDays(asOn, -1)); const cap1 = valueOn(PF.ceiling, asOn);
    const dEr = Math.round((d * PF.employerRate) / 100) + Math.round(((Math.min(b1.pfWage, cap1) - Math.min(b0.pfWage, cap0)) * (PF.edliRate + PF.adminRate)) / 100);
    emp += dEmp; er += dEr;
    people.push({ employeeId: e.id, detail: `PF wage ${inr(b0.pfWage)} to ${inr(b1.pfWage)}, employee PF +${inr(dEmp)} a month` });
    ents.push(e.entityId);
    const l = c.loc(e); if (l) states.add(l.state);
  }
  return {
    headline: people.length
      ? `${plural(people.length, 'person pays', 'people pay')} more PF: ${inr(emp + er)} a month in total (${inr(emp)} from employees, ${inr(er)} from the company).`
      : 'Nobody on payroll has wages above the old ceiling, so PF does not change.',
    employees: people.length,
    money: [{ label: 'Employee PF, a month', value: emp }, { label: 'Employer PF and charges, a month', value: er }],
    lines: [{ label: 'Old ceiling', value: inr(prev.value) }, { label: 'New ceiling', value: inr(row.value) }, { label: 'People affected', value: String(people.length) }],
    people: people.slice(0, 12), scopes: [...new Set(ents.map(c.entName)), ...states], basis, entityId: topEntity(c, ents),
  };
}

function esiImpact(c: Ctx): Impact {
  const slips = c.month(c.ref);
  const covered = slips.filter(hasEsi);
  const ceiling = valueOn(ESI.ceiling, monthEnd(c.ref));
  const money = sum(covered.map((s) => (s.deductions.find((d) => d.code === 'ESI')?.amount ?? 0) + (s.employer.find((d) => d.code === 'ESI_ER')?.amount ?? 0)));
  const near = [...slips].sort((a, b) => Math.abs(a.gross - ceiling) - Math.abs(b.gross - ceiling)).slice(0, 4);
  const byId = new Map(c.base.employees.map((e) => [e.id, e]));
  return {
    headline: `${plural(covered.length, 'person is', 'people are')} covered by ESI at the ${inr(ceiling)} ceiling: ${inr(money)} a month, employee and employer together.`,
    employees: covered.length, money: [{ label: 'ESI, employee and employer, a month', value: money }],
    lines: [{ label: 'Ceiling', value: inr(ceiling) }, { label: 'Covered', value: `${covered.length} of ${slips.length}` }],
    people: near.map((s) => ({ employeeId: s.employeeId, detail: `Gross ${inr(s.gross)}, ${s.gross <= ceiling ? `${inr(ceiling - s.gross)} under` : `${inr(s.gross - ceiling)} over`} the ceiling` })),
    scopes: [...new Set(covered.map((s) => c.entName(byId.get(s.employeeId)?.entityId ?? '')))],
    basis: `A standard ${fmtMonth(c.ref)} payroll run through the engine. The four people nearest the ceiling are listed.`,
    entityId: topEntity(c, covered.map((s) => byId.get(s.employeeId)?.entityId ?? '').filter(Boolean)),
  };
}

function hraImpact(c: Ctx, index: number): Impact {
  const row = HRA_METROS[index]!;
  const prev = HRA_METROS[index - 1];
  const slips = c.month(c.ref);
  const slipOf = new Map(slips.map((s) => [s.employeeId, s]));
  if (!prev) {
    const inMetro = c.live.filter((e) => isMetroCity(c.loc(e)?.city ?? '', row.from) || isMetroCity(c.loc(e)?.city ?? '', c.today));
    return {
      headline: `${plural(inMetro.length, 'person works', 'people work')} in a metro city under the first list. The list today has ${valueOn(HRA_METROS, c.today).length} cities.`,
      employees: inMetro.length, money: [], lines: [{ label: 'Cities today', value: valueOn(HRA_METROS, c.today).join(', ') }], people: [],
      scopes: [], basis: "Each person's work city checked against the metro list on the effective date.",
    };
  }
  const flips = c.live.filter((e) => { const city = c.loc(e)?.city ?? ''; return !isMetroCity(city, addDays(row.from, -1)) && isMetroCity(city, row.from); });
  const cities = [...new Set(flips.map((e) => c.loc(e)?.city).filter(Boolean))] as string[];
  let saving = 0; let realOld = 0;
  const people: Impact['people'] = [];
  for (const e of flips) {
    const s = slipOf.get(e.id);
    const l = c.loc(e);
    const st = structOf(c, e);
    if (!l || !s || !st || e.taxRegime !== 'old') { people.push({ employeeId: e.id, detail: `${l?.city ?? 'Unknown city'}, new tax regime: no HRA claim, no change` }); continue; }
    const b = buildBreakup(st, e.annualCtc ?? 0, { asOn: monthEnd(c.ref), pfMember: e.pfMember, pfOnActual: e.pfOnActualWage, overrides: e.structureOverrides });
    const tax = (metro: boolean) => annualTax({
      regime: e.taxRegime, annualGross: s.wages.taxableMonthly * 12, basicAnnual: b.basic * 12, hraAnnual: (s.earnings.find((x) => x.code === 'HRA')?.amount ?? 0) * 12, metro,
      employeePfAnnual: (s.deductions.find((x) => x.code === 'PF')?.amount ?? 0) * 12, ptAnnual: (s.deductions.find((x) => x.code === 'PT')?.amount ?? 0) * 12, declaration: e.declaration,
    }).total / 12;
    const gain = Math.round(tax(false) - tax(true));
    realOld += 1;
    if (l.metro) { people.push({ employeeId: e.id, detail: `${l.city}, old regime: payroll already treats ${l.name} as metro, no change` }); continue; }
    saving += gain;
    people.push({ employeeId: e.id, detail: `${l.city}, old regime: TDS falls by about ${inr(gain)} a month` });
  }
  const flagged = flips.length > 0 && flips.every((e) => c.loc(e)?.metro);
  return {
    headline: flips.length
      ? `${plural(flips.length, 'person works', 'people work')} in ${cities.join(', ')}, which ${cities.length === 1 ? 'joins' : 'join'} the 50% rate. ${flagged ? `The location master already marks ${cities.length === 1 ? 'it' : 'them'} as metro, so payroll shows no TDS change today.` : `Old-regime renters save about ${inr(saving)} a month in TDS.`}`
      : 'Nobody works in the cities that join the list.',
    employees: flips.length, money: saving ? [{ label: 'TDS saved by renters on the old regime, a month', value: saving }] : [],
    lines: [{ label: 'Cities joining', value: cities.join(', ') || 'None of ours' }, { label: 'On the old regime', value: String(realOld) }],
    people: people.slice(0, 12), scopes: cities,
    basis: "Each person's work city checked against the metro list the day before and on the effective date. For the old regime, TDS is worked out with the engine's own tax function, with and without the metro rate.",
    entityId: topEntity(c, flips.map((e) => e.entityId)),
  };
}

function tdsImpact(c: Ctx): Impact {
  const slips = c.month(c.ref);
  const tds = sum(slips.map((s) => s.deductions.find((d) => d.code === 'TDS')?.amount ?? 0));
  const byId = new Map(c.base.employees.map((e) => [e.id, e]));
  const newRegime = slips.filter((s) => byId.get(s.employeeId)?.taxRegime === 'new').length;
  return {
    headline: `${newRegime} of ${slips.length} people are on the new regime. Salary TDS comes to ${inr(tds)} for a standard ${fmtMonth(c.ref)}.`,
    employees: slips.length, money: [{ label: 'Salary TDS, a month', value: tds }],
    lines: [{ label: 'New regime', value: String(newRegime) }, { label: 'Old regime', value: String(slips.length - newRegime) }],
    people: [], scopes: c.base.entities.map((e) => e.name),
    basis: 'A standard payroll run through the engine. This shows the size of what the slabs govern, not a before and after: the rules tables hold only the current slabs.',
    entityId: topEntity(c, slips.map((s) => byId.get(s.employeeId)?.entityId ?? '').filter(Boolean)),
  };
}

function minWageImpact(c: Ctx, item: RadarItem): Impact {
  const state = item.state ?? '';
  const byId = new Map(c.base.employees.map((e) => [e.id, e]));
  const slips = c.month(c.ref).filter((s) => { const e = byId.get(s.employeeId); return e ? c.loc(e)?.state === state : false; });
  const mw = minWageFor(state, 'unskilled');
  if (!slips.length) return none(`Nobody works in ${state}, so this does not touch us today.`, 'Work locations of everyone on payroll.');
  const lowest = [...slips].sort((a, b) => a.gross - b.gross)[0]!;
  const below = mw == null ? [] : slips.filter((s) => s.gross < mw);
  const gap = mw == null ? null : lowest.gross - mw;
  const low = byId.get(lowest.employeeId);
  const who = low ? fullName(low) : 'the lowest paid person';
  return {
    headline: mw == null
      ? `${plural(slips.length, 'person works', 'people work')} in ${state}. The rules tables have no unskilled rate for it.`
      : `Lowest monthly gross in ${state} is ${inr(lowest.gross)} (${who}), ${inr(Math.abs(gap!))} ${gap! >= 0 ? 'above' : 'below'} the unskilled minimum of ${inr(mw)} in the rules tables.`,
    employees: slips.length,
    money: [],
    lines: [{ label: 'People in the state', value: String(slips.length) }, { label: 'Below the minimum', value: String(below.length) }, ...(mw != null ? [{ label: 'Unskilled minimum on file', value: inr(mw) }] : [])],
    people: [...slips].sort((a, b) => a.gross - b.gross).slice(0, 4).map((s) => ({ employeeId: s.employeeId, detail: `Gross ${inr(s.gross)} a month` })),
    scopes: [state], basis: `A standard ${fmtMonth(c.ref)} payroll run through the engine, compared with the table on file for ${state}.`,
    entityId: topEntity(c, slips.map((s) => byId.get(s.employeeId)?.entityId ?? '').filter(Boolean)), state,
  };
}

function labourCodesImpact(c: Ctx): Impact {
  const slips = c.month(c.ref);
  const w = wageRuleStats(c.base, slips, c.ref);
  const byId = new Map(c.base.employees.map((e) => [e.id, e]));
  const ceiling = valueOn(PF.ceiling, monthEnd(c.ref));
  let emp = 0; let er = 0;
  const people: Impact['people'] = [];
  for (const id of w.failing) {
    const e = byId.get(id);
    const st = e ? structOf(c, e) : undefined;
    if (!e || !st) continue;
    const b = buildBreakup(st, e.annualCtc ?? 0, { asOn: monthEnd(c.ref), pfMember: e.pfMember, pfOnActual: e.pfOnActualWage, overrides: e.structureOverrides });
    const without = !e.pfMember ? 0 : e.pfOnActualWage ? b.wageTest.wages : Math.min(b.wageTest.wages, ceiling);
    const d = b.pfWage - without;
    emp += Math.round((d * PF.employeeRate) / 100);
    er += Math.round((d * PF.employerRate) / 100);
    people.push({ employeeId: id, detail: `Wages are ${b.wageTest.wagePct.toFixed(0)}% of pay; ${inr(b.wageTest.addBack)} a month is added back` });
  }
  return {
    headline: `${w.fail} of ${slips.length} people fail the 50% wages rule. Payroll adds ${inr(w.addBack)} a month back to their wages${emp + er ? `, which adds ${inr(emp + er)} a month of PF` : ''}.`,
    employees: w.fail, money: [{ label: 'Wages added back, a month', value: w.addBack }, { label: 'Extra PF caused by the add-back, a month', value: emp + er }],
    lines: [
      { label: 'People failing the rule', value: `${w.fail} of ${slips.length}` },
      { label: 'Structures involved', value: [...new Set(w.failing.map((id) => { const e = byId.get(id); return e ? structOf(c, e)?.name : undefined; }).filter(Boolean))].join(', ') || 'None' },
    ],
    people: people.slice(0, 12), scopes: c.base.entities.map((e) => e.name),
    basis: 'Salary breakup of everyone on payroll, with and without the wages add-back.',
    entityId: topEntity(c, w.failing.map((id) => byId.get(id)?.entityId ?? '').filter(Boolean)),
  };
}

function gratuityImpact(c: Ctx): Impact {
  const years = LABOUR_CODES.gratuity.fixedTermYears;
  const fixed = c.live.filter((e) => e.employmentType === 'fixed_term');
  const people: Impact['people'] = [];
  const lines: Impact['lines'] = [];
  for (const e of fixed) {
    const eligibleOn = `${Number(e.joinDate.slice(0, 4)) + years}${e.joinDate.slice(4)}`;
    const endsFirst = !!e.contractEndDate && e.contractEndDate < eligibleOn;
    people.push({ employeeId: e.id, detail: `Joined ${fmtDate(e.joinDate)}; reaches ${years} year on ${fmtDate(eligibleOn)}${e.contractEndDate ? `; contract ends ${fmtDate(e.contractEndDate)}${endsFirst ? ', before that date. Renewing it would make the person eligible.' : ''}` : ''}` });
    lines.push({ label: fullName(e), value: `eligible from ${fmtDate(eligibleOn)}` });
  }
  return {
    headline: fixed.length ? `${plural(fixed.length, 'fixed-term person', 'fixed-term people')} on payroll. ${people[0] ? people[0].detail : ''}` : 'Nobody on payroll is on a fixed-term contract.',
    employees: fixed.length, money: [], lines, people, scopes: [...new Set(fixed.map((e) => c.entName(e.entityId)))],
    basis: 'Join dates and contract end dates of fixed-term staff, against the one-year rule.', entityId: topEntity(c, fixed.map((e) => e.entityId)),
  };
}

function bonusImpact(c: Ctx): Impact {
  const ceiling = LABOUR_CODES.bonus.eligibilityCeiling;
  const rows = c.live.map((e) => {
    const st = structOf(c, e);
    if (!st) return null;
    const b = buildBreakup(st, e.annualCtc ?? 0, { asOn: c.today, pfMember: e.pfMember, pfOnActual: e.pfOnActualWage, overrides: e.structureOverrides });
    return { e, wages: b.wageTest.codeWages };
  }).filter(Boolean) as { e: HrmsDb['employees'][number]; wages: number }[];
  const eligible = rows.filter((r) => r.wages <= ceiling);
  return {
    headline: `${eligible.length} of ${rows.length} people have monthly wages at or below ${inr(ceiling)}, so they may be eligible for the statutory bonus.`,
    employees: eligible.length, money: [],
    lines: [{ label: 'Eligibility ceiling', value: inr(ceiling) }, { label: 'Eligible', value: `${eligible.length} of ${rows.length}` }],
    people: eligible.slice(0, 12).map((r) => ({ employeeId: r.e.id, detail: `Monthly wages ${inr(r.wages)}` })),
    scopes: [...new Set(eligible.map((r) => c.entName(r.e.entityId)))],
    basis: "Monthly wages after the 50% add-back, from each person's salary breakup. The bonus percentage and calculation ceiling are not applied here.",
    entityId: topEntity(c, eligible.map((r) => r.e.entityId)),
  };
}

function lwfImpact(c: Ctx, item: RadarItem): Impact {
  const state = item.state ?? '';
  const month = item.effectiveOn.slice(0, 7);
  const byId = new Map(c.base.employees.map((e) => [e.id, e]));
  const slips = c.month(month).filter((s) => {
    const e = byId.get(s.employeeId);
    return e ? c.loc(e)?.state === state && s.deductions.some((d) => d.code === 'LWF') : false;
  });
  if (!slips.length) {
    const inState = c.live.filter((e) => c.loc(e)?.state === state).length;
    return none(
      inState ? `${plural(inState, 'person works', 'people work')} in ${state} but none has the fund switched on.` : `Nobody works in ${state}, so this does not apply to us.`,
      `A standard ${fmtMonth(month)} payroll run through the engine.`,
    );
  }
  const emp = sum(slips.map((s) => s.deductions.find((d) => d.code === 'LWF')?.amount ?? 0));
  const er = sum(slips.map((s) => s.employer.find((d) => d.code === 'LWF_ER')?.amount ?? 0));
  const per = lwfFor(state, month);
  return {
    headline: `${plural(slips.length, 'person', 'people')} in ${state}: ${inr(emp)} from employees and ${inr(er)} from the company in ${fmtMonth(month)}.`,
    employees: slips.length, money: [{ label: `Employee share in ${fmtMonth(month)}`, value: emp }, { label: `Employer share in ${fmtMonth(month)}`, value: er }],
    lines: [{ label: 'Per person (employee / employer)', value: `${inr(per.employee)} / ${inr(per.employer)}` }],
    people: slips.slice(0, 12).map((s) => ({ employeeId: s.employeeId, detail: `Employee ${inr(s.deductions.find((d) => d.code === 'LWF')?.amount ?? 0)}` })),
    scopes: [state], basis: `A standard ${fmtMonth(month)} payroll run through the engine.`,
    entityId: topEntity(c, slips.map((s) => byId.get(s.employeeId)?.entityId ?? '').filter(Boolean)), state,
  };
}

function ptFebruaryImpact(c: Ctx, item: RadarItem): Impact {
  const febMonth = item.effectiveOn.slice(0, 7);
  const janMonth = addMonths(febMonth, -1);
  const byId = new Map(c.base.employees.map((e) => [e.id, e]));
  const pt = (m: Month) => new Map(c.month(m).map((s) => [s.employeeId, s.deductions.find((d) => d.code === 'PT')?.amount ?? 0]));
  const jan = pt(janMonth); const feb = pt(febMonth);
  const people: Impact['people'] = [];
  const perState = new Map<string, number>();
  const ents: Id[] = [];
  let extra = 0;
  for (const [id, f] of feb) {
    const j = jan.get(id) ?? 0;
    if (f === j) continue;
    const e = byId.get(id);
    if (!e) continue;
    const st = c.loc(e)?.state ?? '';
    extra += f - j; perState.set(st, (perState.get(st) ?? 0) + (f - j)); ents.push(e.entityId);
    people.push({ employeeId: id, detail: `${st}: ${inr(j)} in ${fmtMonth(janMonth)}, ${inr(f)} in ${fmtMonth(febMonth)}` });
  }
  return {
    headline: people.length
      ? `${plural(people.length, 'person pays', 'people pay')} ${inr(extra)} more professional tax in ${fmtMonth(febMonth)} than in ${fmtMonth(janMonth)}.`
      : `No change in professional tax between ${fmtMonth(janMonth)} and ${fmtMonth(febMonth)}.`,
    employees: people.length, money: [{ label: `Extra PT in ${fmtMonth(febMonth)}`, value: extra }],
    lines: [...perState.entries()].map(([s, v]) => ({ label: s, value: `+${inr(v)}` })),
    people: people.slice(0, 12), scopes: [...perState.keys()],
    basis: `Standard payroll runs for ${fmtMonth(janMonth)} and ${fmtMonth(febMonth)} through the engine; the difference is the February amount.`,
    entityId: topEntity(c, ents),
  };
}

/** Work out "impact on us" for every item, from this company's own data through the real payroll engine. */
export function computeImpacts(db: HrmsDb, items: RadarItem[], today: ISODate): Record<string, Impact> {
  const c = makeCtx(db, today);
  const out: Record<string, Impact> = {};
  for (const item of items) {
    let impact: Impact;
    if (item.id.startsWith('pf-ceiling-')) impact = pfImpact(c, PF.ceiling.findIndex((r) => item.id === `pf-ceiling-${r.from}`));
    else if (item.id.startsWith('esi-ceiling-')) impact = esiImpact(c);
    else if (item.id.startsWith('hra-metro-')) impact = hraImpact(c, HRA_METROS.findIndex((r) => item.id === `hra-metro-${r.from}`));
    else if (item.id === 'tds-new-regime') impact = tdsImpact(c);
    else if (item.id.startsWith('min-wage-')) impact = minWageImpact(c, item);
    else if (item.id === 'labour-codes-in-force') impact = labourCodesImpact(c);
    else if (item.id === 'gratuity-fixed-term') impact = gratuityImpact(c);
    else if (item.id === 'bonus-ceiling') impact = bonusImpact(c);
    else if (item.id.startsWith('lwf-')) impact = lwfImpact(c, item);
    else if (item.id === 'pt-february-balance') impact = ptFebruaryImpact(c, item);
    else impact = none('No impact worked out for this item.', '');
    out[item.id] = impact;
  }
  return out;
}

// ───────────────────────────── turning an item into a compliance task ─────────────────────────────
/** Two weeks before the effective date, never in the past; a week out if it is already in force. */
export function suggestedTaskDue(item: Pick<RadarItem, 'effectiveOn'>, today: ISODate): ISODate {
  if (item.effectiveOn <= today) return addDays(today, 7);
  const prefer = addDays(item.effectiveOn, -14);
  const latest = addDays(item.effectiveOn, -1);
  if (prefer >= today) return prefer;
  return latest >= today ? latest : today;
}

export function validateTaskDue(item: Pick<RadarItem, 'effectiveOn'>, due: string, today: ISODate): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due) || Number.isNaN(new Date(`${due}T00:00:00Z`).getTime())) return 'Enter a valid date.';
  if (due < today) return 'The due date cannot be in the past.';
  if (item.effectiveOn > today && due >= item.effectiveOn) return `The task must be due before the effective date, ${fmtDate(item.effectiveOn)}.`;
  return null;
}

/**
 * The compliance-calendar row for an item. Returns the DB column names, since this is written straight to
 * hrms_compliance_tasks.
 *
 * `entityId` is the entity the impact mostly falls on, so the task lands with whoever has to act. The caller
 * supplies the fallback, because a database with no entities is a real state and the prototype's `db.entities[0]!`
 * would have thrown on it.
 */
export function buildComplianceTask(
  item: RadarItem,
  impact: Impact,
  dueOn: ISODate,
  fallbackEntityId: Id,
): { name: string; law: ComplianceLaw; due_on: ISODate; entity_id: Id; state: string | null } {
  const title = `Rule radar: ${item.title}`;
  return {
    name: title.length > 110 ? `${title.slice(0, 107)}...` : title,
    law: item.law,
    due_on: dueOn,
    entity_id: impact.entityId ?? fallbackEntityId,
    state: item.state ?? impact.state ?? null,
  };
}

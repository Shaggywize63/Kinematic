/**
 * HRMS phase 24 — the rule radar on the server.
 *
 * The feed is DERIVED on every read: items from the effective-dated rules tables, impact from this company's own
 * employees through the real payroll engine. The only thing stored is what a person has decided about each item
 * (see migration_hrms_radar.sql).
 *
 * `actionable` is the flag that matters. An item built on an `indicative` figure — a preview value in the rules
 * tables rather than a notification — is returned but marked unactionable, left out of `upcoming`, and refused as
 * the basis for a compliance task with a deadline. radarEngine.ts's header explains why at length.
 */
import { AppError } from '../../../utils';
import { db, fail, HrmsScope, must, scopeCols, scoped } from '../scope';
import { istNow } from '../kiosk/engine';
import type { Row } from '../payroll/common';
import { loadSimDb } from './simulate.service';
import {
  buildComplianceTask, buildRadarItems, computeImpacts, Impact, RADAR_CATEGORIES, RADAR_STATUS_LABEL, RadarItem,
  RadarStatus, sortFeed, suggestedTaskDue, upcomingCount, validateTaskDue, whenText,
} from './radarEngine';
import { createCompliance } from '../privacy5/compliance.service';

const T = 'hrms_radar_status';
const UPCOMING_DAYS = 90;

const today = (): string => istNow().date;
const nul = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s ? s : null;
};

export interface RadarRow extends RadarItem {
  status: RadarStatus;
  statusLabel: string;
  note: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  when: string;
  daysUntil: number;
  impact: Impact;
}

export interface RadarFeed {
  today: string;
  categories: typeof RADAR_CATEGORIES;
  statusLabels: typeof RADAR_STATUS_LABEL;
  items: RadarRow[];
  counts: {
    total: number;
    actionable: number;
    /** Actionable items taking effect within 90 days. Deliberately excludes preview figures. */
    upcoming: number;
    /** Items whose figure still has to be confirmed against a notification. */
    needsConfirming: number;
    byStatus: Record<RadarStatus, number>;
  };
  /** Present when any item rests on a figure nobody has confirmed, so the screen can say so once, at the top. */
  notice: string | null;
}

async function statuses(s: HrmsScope): Promise<Map<string, Row>> {
  const rows = (must(await scoped(db().from(T).select('*'), s).limit(1000)) as Row[] | null) ?? [];
  return new Map(rows.map((r) => [String(r.item_key), r]));
}

export async function feed(s: HrmsScope): Promise<RadarFeed> {
  const now = today();
  const items = buildRadarItems(now);
  const [d, byKey] = await Promise.all([loadSimDb(s, now.slice(0, 7)), statuses(s)]);
  const impacts = computeImpacts(d, items, now);

  const rows: RadarRow[] = sortFeed(items, now).map((i) => {
    const st = byKey.get(i.id);
    const status = (st?.status as RadarStatus) ?? 'new';
    return {
      ...i,
      status,
      statusLabel: RADAR_STATUS_LABEL[status] ?? status,
      note: st?.note == null ? null : String(st.note),
      decidedBy: st?.decided_by == null ? null : String(st.decided_by),
      decidedAt: st?.decided_at == null ? null : String(st.decided_at),
      when: whenText(i, now),
      daysUntil: Math.round((new Date(`${i.effectiveOn}T00:00:00Z`).getTime() - new Date(`${now}T00:00:00Z`).getTime()) / 86400000),
      impact: impacts[i.id]!,
    };
  });

  const byStatus = { new: 0, acknowledged: 0, applied: 0, not_applicable: 0 } as Record<RadarStatus, number>;
  for (const r of rows) byStatus[r.status] += 1;
  const needsConfirming = rows.filter((r) => !r.actionable).length;

  return {
    today: now,
    categories: RADAR_CATEGORIES,
    statusLabels: RADAR_STATUS_LABEL,
    items: rows,
    counts: {
      total: rows.length,
      actionable: rows.length - needsConfirming,
      upcoming: upcomingCount(items, UPCOMING_DAYS, now),
      needsConfirming,
      byStatus,
    },
    notice: needsConfirming
      ? `${needsConfirming} of these ${rows.length} items rest on figures held as preview values rather than confirmed notifications — mostly the state professional tax, labour welfare fund and minimum wage tables. They are shown so you can see what is on file, but they are not counted as changes coming up, and a task cannot be raised from one. Confirm the figure against the notification first.`
      : null,
  };
}

const findItem = (now: string, key: string): RadarItem => {
  const item = buildRadarItems(now).find((i) => i.id === key);
  if (!item) throw new AppError(404, 'That radar item was not found.', 'NOT_FOUND');
  return item;
};

export interface SetStatusInput { status: RadarStatus; note?: string | null }

export async function setStatus(s: HrmsScope, key: string, i: SetStatusInput): Promise<Row> {
  const now = today();
  findItem(now, key); // refuse a key that names no item, rather than storing a decision about nothing
  if (i.status === 'not_applicable' && !nul(i.note)) {
    throw new AppError(400, 'Say why this does not apply to the company.', 'VALIDATION');
  }

  const existing = must(await scoped(db().from(T).select('id'), s).eq('item_key', key).limit(1)) as Row[] | null;
  const patch = {
    status: i.status,
    note: nul(i.note),
    decided_by: s.user_id ?? null,
    decided_at: new Date().toISOString(),
  };

  if ((existing ?? []).length) {
    const res = await scoped(db().from(T).update(patch), s).eq('id', existing![0]!.id).select('*').single();
    if (res.error) throw fail(res.error);
    return res.data as Row;
  }
  const res = await db().from(T).insert({ ...scopeCols(s), item_key: key, ...patch }).select('*').single();
  if (res.error) throw fail(res.error);
  return res.data as Row;
}

/**
 * Turn a radar item into a row on the compliance calendar.
 *
 * REFUSED for an unactionable item. A calendar entry is a commitment with a date on it; raising one from a figure
 * nobody has confirmed would turn a preview value into a deadline somebody chases.
 */
export async function raiseTask(s: HrmsScope, key: string, dueOn?: string): Promise<{ task: Row; dueOn: string }> {
  const now = today();
  const item = findItem(now, key);
  if (!item.actionable) {
    throw new AppError(400, `A task cannot be raised from this item yet. ${item.whyNotActionable ?? ''}`.trim(), 'NOT_CONFIRMED');
  }

  const d = await loadSimDb(s, now.slice(0, 7));
  const entity = d.entities[0];
  if (!entity) throw new AppError(400, 'Add a legal entity before raising a compliance task.', 'VALIDATION');

  const due = dueOn ?? suggestedTaskDue(item, now);
  const bad = validateTaskDue(item, due, now);
  if (bad) throw new AppError(400, bad, 'VALIDATION');

  const impacts = computeImpacts(d, [item], now);
  const row = buildComplianceTask(item, impacts[item.id]!, due, entity.id);
  const { row: task } = await createCompliance(s, row as unknown as Row);
  return { task, dueOn: due };
}

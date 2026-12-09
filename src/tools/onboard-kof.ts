/* eslint-disable no-console */
/**
 * KOF (Karnataka Co-operative Oilseeds Growers Federation Ltd.) — tenant
 * configuration on the KINEMATIC project.
 *
 * The client + org + client-admin login already exist (created 8 Dec 2026 via
 * the dashboard: client `KOF`, contact Murugesh Patil, 12 field-force modules
 * enabled). This tool adds everything that was still missing:
 *
 *   1. FFM cities for KOF's territory (the "Area" column of User_Details.xlsx).
 *   2. The designation tree (`org_roles`, self-referential `parent_id`) that
 *      implements the reporting hierarchy the client specified:
 *        MD → AGM (HRD & Mktg) → Dy Manager EDP (+ Executive EDP)
 *           → Dy Manager Marketing → Marketing Officers → ISR / Salesman
 *      Each designation carries its module permissions (read + write) and the
 *      territory city cap; `data_scope` drives how much of the team's data the
 *      holder sees ('all' | 'team' | 'own').
 *   3. The 20 staff seats from User_Details.xlsx, each with a login, its
 *      designation and its city scope (`user_city_assignments`).
 *   4. The field activities KOF actually runs, and the per-user activity
 *      assignment (`activity_users`) that decides which activities a rep sees
 *      in the mobile app. The three paper forms are seeded separately by
 *      `seed-kof-forms.ts`, which links each form to an activity created here.
 *
 * Idempotent: every step looks for what it would create first, so a re-run
 * repairs a partial run instead of duplicating it. The existing client admin
 * (kof@kinematicapp.com) is never touched; the AGM seat that already exists as
 * `ampatil@kof.coop` keeps its row and only gains its designation + city scope.
 *
 * Runs as a ONE-OFF ECS task on the backend image (same pattern as
 * onboard-pasa.ts / onboard-aadinath.ts) so it inherits the backend's own
 * service-role connection. Nothing here runs inside the web server.
 *
 * Modes (env ONBOARD_MODE): inspect (default, read-only) | dry | commit.
 * The seat password is injected by reference (env SEAT_PASSWORD) — never in
 * source, never printed.
 *
 *   ONBOARD_MODE=inspect node dist/tools/onboard-kof.js
 *   ONBOARD_MODE=dry     node dist/tools/onboard-kof.js
 *   ONBOARD_MODE=commit  node dist/tools/onboard-kof.js
 */
import { randomUUID } from 'crypto';
import { adminClientFor } from '../lib/projects';

const PROJECT = 'kinematic';
const db = adminClientFor(PROJECT);

const MODE: 'inspect' | 'dry' | 'commit' =
  (process.env.ONBOARD_MODE as string) === 'commit' ? 'commit'
  : (process.env.ONBOARD_MODE as string) === 'dry' ? 'dry'
  : 'inspect';
const dry = MODE !== 'commit';

// Existing KOF tenant (verified against the live kinematic project).
const ORG_ID = 'dc331b20-8205-4b82-8fa3-43799be61105';
const CLIENT_ID = 'cfe0a95b-88a7-4985-bbe7-d095611abbd0';
const CLIENT_ADMIN_EMAIL = 'kof@kinematicapp.com'; // never modified by this tool

const TEMP_PASSWORD = process.env.SEAT_PASSWORD || '';
if (MODE === 'commit' && !TEMP_PASSWORD) {
  console.error('[kof] missing SEAT_PASSWORD — refusing to create logins without a seat password.');
  process.exit(1);
}

// ── Modules KOF is entitled to (client_modules, verified live) ──────────────
const ADMIN_MODULES = [
  'dashboard', 'attendance', 'analytics', 'ffm_analytics', 'ffm_reports', 'live_tracking',
  'activities', 'form_builder', 'orders', 'work_activities', 'activity_feed', 'users',
  'route_plan', 'route_deviation', 'visit_logs',
];
// Executive-EDP: reads everything, writes the operational + master-data modules.
const EDP_EXEC_WRITE = [
  'dashboard', 'attendance', 'activities', 'form_builder', 'orders', 'work_activities',
  'activity_feed', 'users', 'route_plan', 'visit_logs',
];
// Dy Manager Marketing: full marketing reach, but not user administration.
const MKTG_MANAGER_WRITE = ADMIN_MODULES.filter((m) => m !== 'users');
// Marketing Officer / Senior MO: their own team's field work + reporting.
const OFFICER_READ = [
  'dashboard', 'attendance', 'analytics', 'ffm_analytics', 'ffm_reports', 'live_tracking',
  'activities', 'orders', 'work_activities', 'activity_feed', 'route_plan', 'route_deviation', 'visit_logs',
];
const OFFICER_WRITE = ['dashboard', 'attendance', 'activities', 'orders', 'work_activities', 'activity_feed', 'route_plan', 'visit_logs'];
// ISR / Salesman: field execution only.
const FIELD_MODULES = ['dashboard', 'attendance', 'activities', 'orders', 'work_activities', 'activity_feed', 'route_plan', 'visit_logs'];

// Granted on top of the 12 the client was created with: the off-route alert
// (`routeDeviation.service` only notifies a manager for a client that HOLDS this
// module) and the visit log the beat's progress is read from.
//
// The beat plan itself is NOT here: in the module catalogue the Route Plan module's
// id is `orders` — which KOF already holds — and `route_plan` is the app-LAYOUT /
// bottom-bar item id (see lib/appItems.ts), not a module. It stays in the
// permission arrays above for that reason, and must never be sent to
// `client_modules`, where there is no such row to grant.
const EXTRA_MODULES = ['route_deviation', 'visit_logs'];

// ── KOF territory (cities = FFM areas). `area` strings in the roster map here ─
const CITIES: Array<{ name: string; state: string }> = [
  { name: 'Bengaluru', state: 'Karnataka' },        // Head office
  { name: 'Ramanagara', state: 'Karnataka' },
  { name: 'Mandya', state: 'Karnataka' },
  { name: 'Mysore', state: 'Karnataka' },
  { name: 'Chamarajanagara', state: 'Karnataka' },
  { name: 'Kodagu', state: 'Karnataka' },           // Coorg
  { name: 'Chikkamagaluru', state: 'Karnataka' },
  { name: 'Hassan', state: 'Karnataka' },
  { name: 'Shimoga', state: 'Karnataka' },
  { name: 'Bhadravathi', state: 'Karnataka' },
  { name: 'Uttara Kannada', state: 'Karnataka' },   // North Canara
];
const ALL_CITY_NAMES = CITIES.map((c) => c.name);

// ── Designation tree ────────────────────────────────────────────────────────
// `parent` is the key of the designation this one reports to. The client's
// numbered hierarchy is followed literally: Dy Manager Marketing sits under
// Dy Manager EDP, so the EDP line sees the marketing line's data. To make EDP
// a parallel branch instead, change `parent` of 'dm_mktg' to 'agm'.
type DesigSpec = {
  key: string; name: string; parent: string | null;
  scope: 'all' | 'team' | 'own';
  read: string[]; write: string[]; color: string;
};
const DESIGNATIONS: DesigSpec[] = [
  { key: 'md',       name: 'Managing Director',          parent: null,       scope: 'all',  read: ADMIN_MODULES, write: ADMIN_MODULES,      color: '#1d4ed8' },
  { key: 'agm',      name: 'AGM - HRD & Marketing',      parent: 'md',       scope: 'team', read: ADMIN_MODULES, write: ADMIN_MODULES,      color: '#2563eb' },
  { key: 'dm_edp',   name: 'Deputy Manager - EDP',       parent: 'agm',      scope: 'all',  read: ADMIN_MODULES, write: ADMIN_MODULES,      color: '#7c3aed' },
  { key: 'exec_edp', name: 'Executive - EDP',            parent: 'dm_edp',   scope: 'team', read: ADMIN_MODULES, write: EDP_EXEC_WRITE,     color: '#8b5cf6' },
  { key: 'dm_mktg',  name: 'Deputy Manager - Marketing', parent: 'dm_edp',   scope: 'team', read: ADMIN_MODULES, write: MKTG_MANAGER_WRITE, color: '#0891b2' },
  { key: 'smo',      name: 'Senior Marketing Officer',   parent: 'dm_mktg',  scope: 'team', read: OFFICER_READ,  write: OFFICER_WRITE,      color: '#0d9488' },
  { key: 'mo',       name: 'Marketing Officer',          parent: 'dm_mktg',  scope: 'team', read: OFFICER_READ,  write: OFFICER_WRITE,      color: '#16a34a' },
  { key: 'isr',      name: 'ISR - Salesman',             parent: 'mo',       scope: 'own',  read: FIELD_MODULES, write: FIELD_MODULES,      color: '#65a30d' },
];

// ── Activities KOF runs in the field ────────────────────────────────────────
// `type` is the activities.type enum (VISIT | DEMO | SAMPLING | SURVEY | OTHER).
// `forms` notes which of the three paper forms seed-kof-forms.ts attaches here.
type ActivitySpec = { key: string; name: string; type: string; icon: string; color: string; note: string };
const ACTIVITIES: ActivitySpec[] = [
  { key: 'dealer_visit', name: 'Dealer / Distributor Visit', type: 'VISIT',  icon: '🏪', color: '#1d4ed8', note: 'Routine call on a dealer, distributor or retail outlet' },
  { key: 'order',        name: 'Order Booking',              type: 'VISIT',  icon: '🧾', color: '#0891b2', note: 'Booking an indent / order at the party' },
  { key: 'collection',   name: 'Payment Collection',         type: 'OTHER',  icon: '💰', color: '#16a34a', note: 'Cash / cheque / UPI collected against an invoice' },
  { key: 'party_data',   name: 'Party Data Collection',      type: 'OTHER',  icon: '🗂️', color: '#7c3aed', note: 'Party master data — form: KOF Party Data Form' },
  { key: 'membership',   name: 'Nominal Membership Enrolment', type: 'OTHER', icon: '📝', color: '#db2777', note: 'Nominal member enrolment — form: Membership Application' },
  { key: 'evaluation',   name: 'Customer Evaluation',        type: 'SURVEY', icon: '⭐', color: '#ea580c', note: 'Credit-worthiness evaluation — form: Customer Evaluation Form' },
  { key: 'market_survey', name: 'Market Survey',             type: 'SURVEY', icon: '📋', color: '#0f766e', note: 'Competitor price / stock / market feedback' },
  { key: 'receipt',      name: 'Payment Receipt',            type: 'OTHER',  icon: '🧾', color: '#15803d', note: 'Sales Collection Advice — form: KOF Sales Collection Advice' },
  { key: 'travel_remark', name: 'Daily Travel Remark',       type: 'OTHER',  icon: '🛣️', color: '#b45309', note: "The day's journey and remarks — form: Daily Travel Remark" },
];

// Which activities each designation gets (activity_users). Every seat gets at
// least one, so no user opens the app with an empty activity list.
const ACTIVITY_BY_DESIGNATION: Record<string, string[]> = {
  md:       ['evaluation', 'membership'],
  agm:      ['dealer_visit', 'order', 'collection', 'receipt', 'party_data', 'membership', 'evaluation', 'market_survey', 'travel_remark'],
  dm_edp:   ['party_data', 'membership', 'evaluation'],
  exec_edp: ['party_data', 'membership'],
  dm_mktg:  ['dealer_visit', 'order', 'collection', 'receipt', 'party_data', 'membership', 'evaluation', 'market_survey', 'travel_remark'],
  smo:      ['dealer_visit', 'order', 'collection', 'receipt', 'party_data', 'membership', 'evaluation', 'market_survey', 'travel_remark'],
  mo:       ['dealer_visit', 'order', 'collection', 'receipt', 'party_data', 'membership', 'evaluation', 'market_survey', 'travel_remark'],
  isr:      ['dealer_visit', 'order', 'collection', 'receipt', 'party_data', 'market_survey', 'travel_remark'],
};

// ── Roster (User_Details.xlsx, 8 Dec 2026) ──────────────────────────────────
// `cities[0]` becomes users.city; every entry becomes a user_city_assignment.
// Head-office seats carry no mobile in the sheet (the column held their email).
type Seat = {
  name: string; email: string; mobile: string | null; desig: string; area: string; cities: string[];
  // Email of the seat this one reports to — persisted as users.supervisor_id.
  // Field-force surfaces (route plans, live tracking, the travel report) and
  // the route-deviation alert resolve a manager through this chain, not the
  // designation tree, so it is wired explicitly. An area with no Marketing
  // Officer of its own reports to the Deputy Manager - Marketing.
  reportsTo?: string | null; note?: string;
};
const ROSTER: Seat[] = [
  // Head office
  { name: 'G C Reddy',          email: 'md@kof.coop',          mobile: null, desig: 'md',       area: 'Head office', cities: ['Bengaluru'], reportsTo: null },
  { name: 'Murugesh Patil',     email: 'ampatil@kof.coop',     mobile: null, desig: 'agm',      area: 'Head office', cities: ['Bengaluru'], reportsTo: 'md@kof.coop', note: 'already exists as the client login — row kept, designation + city added' },
  { name: 'C P Suresh',         email: 'edp@kof.coop',         mobile: null, desig: 'dm_edp',   area: 'Head office', cities: ['Bengaluru'], reportsTo: 'ampatil@kof.coop' },
  { name: 'Lingappa M Purad',   email: 'lingappamp@kof.coop',  mobile: null, desig: 'dm_mktg',  area: 'Head office', cities: ALL_CITY_NAMES, reportsTo: 'edp@kof.coop', note: 'Dy Manager Marketing, Area 4 & 5 — scoped to the whole territory' },
  { name: 'Bannappagouda',      email: 'mail@kof.coop',        mobile: null, desig: 'exec_edp', area: 'Head office', cities: ['Bengaluru'], reportsTo: 'edp@kof.coop' },
  // Field
  { name: 'Uday Kiran',         email: 'uk661202@gmail.com',             mobile: '9164550841', desig: 'isr', area: 'Ramanagara',            cities: ['Ramanagara'], reportsTo: 'lingappamp@kof.coop' },
  { name: 'Javaraiah',          email: 'javarappajavarappa70@gmail.com', mobile: '9591812067', desig: 'isr', area: 'Mandya',                cities: ['Mandya'], reportsTo: 'lingappamp@kof.coop' },
  { name: 'Umesh',              email: 'umeshcsafal1972@gmail.com',      mobile: '9591812068', desig: 'isr', area: 'Mandya',                cities: ['Mandya'], reportsTo: 'lingappamp@kof.coop' },
  { name: 'Harsh Kalavagol',    email: 'harsh.asstprof@gmail.com',       mobile: '8217816853', desig: 'mo',  area: 'Mysore',                cities: ['Mysore'], reportsTo: 'lingappamp@kof.coop' },
  { name: 'Neelakanteshwara',   email: 'neelthushara13@gmail.com',       mobile: '9591812091', desig: 'isr', area: 'Mysore',                cities: ['Mysore'], reportsTo: 'harsh.asstprof@gmail.com' },
  { name: 'Chinnaswamy',        email: 'chinnaswamy2019@gmail.com',      mobile: '9591812086', desig: 'isr', area: 'Mysore',                cities: ['Mysore'], reportsTo: 'harsh.asstprof@gmail.com' },
  { name: 'Mahesh',             email: 'mahesham99286@gmail.com',        mobile: '9902968053', desig: 'isr', area: 'Mysore',                cities: ['Mysore'], reportsTo: 'harsh.asstprof@gmail.com' },
  { name: 'Shivakumar',         email: 'shivakumarmshivu5045@gmail.com', mobile: '9902400911', desig: 'isr', area: 'Chamarajanagara',       cities: ['Chamarajanagara'], reportsTo: 'lingappamp@kof.coop' },
  { name: 'Abhishek Shetty',    email: 'abhishekthewarrior15@gmail.com', mobile: '7337669882', desig: 'isr', area: 'Chamarajanagara',       cities: ['Chamarajanagara'], reportsTo: 'lingappamp@kof.coop' },
  { name: 'Sharath Kumar B S',  email: 'sharathkumarbskof@gmail.com',    mobile: '9611033146', desig: 'mo',  area: 'Coorg & Mysore-2',      cities: ['Kodagu', 'Mysore'], reportsTo: 'lingappamp@kof.coop' },
  { name: 'Suman Prasad M',     email: 'sumankof@gamil.com',             mobile: '9449266366', desig: 'isr', area: 'Coorg & Mysore-2',      cities: ['Kodagu', 'Mysore'], reportsTo: 'sharathkumarbskof@gmail.com', note: 'email domain reads "gamil.com" in the sheet — likely a typo for gmail.com' },
  { name: 'M V Chandrashekar',  email: 'mvchandru@gmail.com',            mobile: '9591812024', desig: 'smo', area: 'Chikkamagaluru',        cities: ['Chikkamagaluru'], reportsTo: 'lingappamp@kof.coop' },
  { name: 'A N Basavaraju',     email: 'basavarajuan71@gmail.com',       mobile: '9591812027', desig: 'smo', area: 'Hassan',                cities: ['Hassan'], reportsTo: 'lingappamp@kof.coop' },
  { name: 'Somanagouda Hallyal', email: 'somanagouda.hallyal@gmail.com', mobile: '9019916445', desig: 'mo',  area: 'Shimoga & North Canara', cities: ['Shimoga', 'Uttara Kannada'], reportsTo: 'lingappamp@kof.coop' },
  { name: 'Prashant B',         email: '1982prashi@gmail.com',           mobile: '7975295828', desig: 'isr', area: 'Bhadravathi',           cities: ['Bhadravathi'], reportsTo: 'somanagouda.hallyal@gmail.com' },
];

function log(...a: unknown[]) { console.log('[kof]', ...a); }

async function insertChunked(table: string, rows: any[], size = 100) {
  for (let i = 0; i < rows.length; i += size) {
    const { error } = await db.from(table).insert(rows.slice(i, i + size));
    if (error) throw new Error(`${table} insert: ${error.message}`);
  }
}

/** Create or find a GoTrue login; returns the auth user id. */
async function ensureLogin(email: string, name: string): Promise<string> {
  const { data, error } = await db.auth.admin.createUser({
    email, password: TEMP_PASSWORD, email_confirm: true, user_metadata: { name },
  });
  if (!error && data?.user) return data.user.id;
  if (error && String(error.message || '').toLowerCase().includes('already')) {
    const { data: list } = await db.auth.admin.listUsers({ page: 1, perPage: 1000 } as any);
    const found = list?.users?.find((u: any) => (u.email || '').toLowerCase() === email.toLowerCase());
    if (found) return found.id;
  }
  throw new Error(`auth createUser ${email}: ${error?.message || 'unknown'}`);
}

// ── 1. cities ───────────────────────────────────────────────────────────────
async function ensureCities(): Promise<Map<string, string>> {
  const byName = new Map<string, string>();
  const existing = (await db.from('cities').select('id,name').eq('org_id', ORG_ID)).data || [];
  for (const c of existing as any[]) byName.set(String(c.name).toLowerCase(), c.id);
  const toCreate: any[] = [];
  for (const c of CITIES) {
    if (byName.has(c.name.toLowerCase())) continue;
    const id = randomUUID();
    byName.set(c.name.toLowerCase(), id);
    toCreate.push({ id, org_id: ORG_ID, client_id: CLIENT_ID, name: c.name, state: c.state });
  }
  log(`cities: ${CITIES.length} in territory, ${existing.length} present, ${toCreate.length} to create`);
  if (!dry && toCreate.length) await insertChunked('cities', toCreate);
  return byName;
}

// ── 2. designation tree ─────────────────────────────────────────────────────
async function ensureDesignations(): Promise<Map<string, string>> {
  const idByKey = new Map<string, string>();
  const existing = (await db.from('org_roles').select('id,name,parent_id,data_scope')
    .eq('org_id', ORG_ID).is('deleted_at', null)).data || [];
  const existingByName = new Map<string, any>();
  for (const r of existing as any[]) existingByName.set(String(r.name), r);

  // Pass 1 — ids (reuse an existing designation of the same name).
  for (const d of DESIGNATIONS) idByKey.set(d.key, existingByName.get(d.name)?.id || randomUUID());

  // Pass 2 — upsert each row with its resolved parent.
  for (const [i, d] of DESIGNATIONS.entries()) {
    const row = {
      id: idByKey.get(d.key)!, org_id: ORG_ID, client_id: CLIENT_ID, name: d.name,
      parent_id: d.parent ? idByKey.get(d.parent)! : null,
      data_scope: d.scope, position: i, color: d.color,
      permissions: d.read, permissions_write: d.write, assigned_cities: ALL_CITY_NAMES,
    };
    const verb = existingByName.has(d.name) ? 'update' : 'create';
    log(`   · ${verb.padEnd(6)} ${d.name} (scope=${d.scope}, under ${d.parent ? DESIGNATIONS.find((x) => x.key === d.parent)!.name : '—'})`);
    if (dry) continue;
    if (verb === 'update') {
      const { id, ...patch } = row;
      const { error } = await db.from('org_roles').update(patch).eq('id', id);
      if (error) throw new Error(`org_roles update ${d.name}: ${error.message}`);
    } else {
      const { error } = await db.from('org_roles').insert(row);
      if (error) throw new Error(`org_roles insert ${d.name}: ${error.message}`);
    }
  }
  return idByKey;
}

// ── 3. activities ───────────────────────────────────────────────────────────
async function ensureActivities(): Promise<Map<string, string>> {
  const idByKey = new Map<string, string>();
  const existing = (await db.from('activities').select('id,name').eq('org_id', ORG_ID).eq('client_id', CLIENT_ID)).data || [];
  const byName = new Map<string, string>();
  for (const a of existing as any[]) byName.set(String(a.name), a.id);
  const toCreate: any[] = [];
  for (const a of ACTIVITIES) {
    const found = byName.get(a.name);
    if (found) { idByKey.set(a.key, found); log(`   · exists ${a.name}`); continue; }
    const id = randomUUID();
    idByKey.set(a.key, id);
    toCreate.push({ id, org_id: ORG_ID, client_id: CLIENT_ID, name: a.name, type: a.type, icon: a.icon, color: a.color, is_active: true });
    log(`   · create ${a.name} [${a.type}] — ${a.note}`);
  }
  if (!dry && toCreate.length) await insertChunked('activities', toCreate);
  return idByKey;
}

// ── 4. users + city scope + activity assignment ─────────────────────────────
async function ensureUsers(
  desigByKey: Map<string, string>,
  cityByName: Map<string, string>,
  activityByKey: Map<string, string>,
): Promise<Map<string, string>> {
  const uidByEmail = new Map<string, string>();
  let created = 0; let updated = 0; let cityRows = 0; const mapRows: any[] = [];
  for (const s of ROSTER) {
    const desigId = desigByKey.get(s.desig);
    if (!desigId) throw new Error(`roster ${s.email}: unknown designation key ${s.desig}`);
    const desigName = DESIGNATIONS.find((d) => d.key === s.desig)!.name;
    const dup = (await db.from('users').select('id,name,role').eq('org_id', ORG_ID).eq('email', s.email).maybeSingle()).data as any;
    log(`   · ${dup ? 'update' : 'create'} ${s.name} <${s.email}> · ${desigName} · ${s.area}${s.note ? ` — ${s.note}` : ''}`);
    if (dry) {
      dup ? updated++ : created++;
      cityRows += s.cities.length;
      // Record the uid of a seat that already exists, so the dry run can actually CHECK the
      // reporting line (step 5) instead of reporting every manager as "not found". A seat
      // that does not exist yet has no uid to record — its manager resolves on the commit run.
      if (dup?.id) uidByEmail.set(s.email.toLowerCase(), dup.id);
      continue;
    }

    const uid = dup?.id || await ensureLogin(s.email, s.name);
    uidByEmail.set(s.email.toLowerCase(), uid);
    if (dup) updated++; else created++;
    const row: any = {
      id: uid, org_id: ORG_ID, client_id: CLIENT_ID, name: s.name, email: s.email,
      org_role_id: desigId, city: s.cities[0] || null, is_active: true,
    };
    if (s.mobile) row.mobile = s.mobile;
    // Keep an existing seat's system role (the client admin stays `client`);
    // new seats run at sub_admin, the tier every other field tenant uses.
    row.role = dup?.role || 'sub_admin';
    if (!dup) row.must_change_password = true;
    const { error } = await db.from('users').upsert(row, { onConflict: 'id' });
    if (error) throw new Error(`users ${s.email}: ${error.message}`);

    // City scope — replace so a re-run converges.
    const cRows = s.cities.map((c) => ({ user_id: uid, city_id: cityByName.get(c.toLowerCase()) })).filter((r) => r.city_id);
    await db.from('user_city_assignments').delete().eq('user_id', uid);
    if (cRows.length) { await insertChunked('user_city_assignments', cRows); cityRows += cRows.length; }

    // Activity assignment for this designation.
    for (const key of ACTIVITY_BY_DESIGNATION[s.desig] || []) {
      const aid = activityByKey.get(key);
      if (aid) mapRows.push({ activity_id: aid, user_id: uid, org_id: ORG_ID });
    }
  }

  if (!dry && mapRows.length) {
    // Replace this roster's mappings so a re-run converges.
    const userIds = [...new Set(mapRows.map((r) => r.user_id))];
    const { error: delErr } = await db.from('activity_users').delete().eq('org_id', ORG_ID).in('user_id', userIds);
    if (delErr) throw new Error(`activity_users delete: ${delErr.message}`);
    await insertChunked('activity_users', mapRows);
  }
  const plannedMaps = dry
    ? ROSTER.reduce((n, s) => n + (ACTIVITY_BY_DESIGNATION[s.desig] || []).length, 0)
    : mapRows.length;
  log(`users: ${created} created, ${updated} updated · city assignments=${cityRows} · activity assignments=${plannedMaps}`);
  return uidByEmail;
}

/**
 * users.supervisor_id, from the roster's `reportsTo`. A second pass, because a
 * manager's row may be created after one of their reports. Field-force surfaces
 * (route plans, live tracking, the Daily Travel Report) and the route-deviation
 * alert walk THIS chain, not the designation tree — the alert notifies the
 * off-route rep's supervisor_id, so without it nobody is told.
 */
async function ensureSupervisors(uidByEmail: Map<string, string>) {
  let set = 0; let missing = 0;
  for (const s of ROSTER) {
    const self = uidByEmail.get(s.email.toLowerCase());
    const mgrEmail = s.reportsTo ? s.reportsTo.toLowerCase() : null;
    const mgr = mgrEmail ? uidByEmail.get(mgrEmail) : null;
    if (mgrEmail && !mgr) { log(`   ! ${s.email}: manager ${mgrEmail} not found — supervisor left unset`); missing++; continue; }
    log(`   · ${s.name} → ${s.reportsTo || '(top of the tree)'}`);
    if (dry || !self) { set++; continue; }
    const { error } = await db.from('users').update({ supervisor_id: mgr ?? null }).eq('id', self);
    if (error) throw new Error(`users.supervisor_id ${s.email}: ${error.message}`);
    set++;
  }
  log(`supervisors: ${set} set${missing ? `, ${missing} unresolved` : ''}`);
}

/**
 * Grant the modules KOF needs beyond the 12 it was created with. Route plan +
 * route deviation back the beat plan and its off-route alert; visit_logs is
 * what the plan's visits are read from.
 */
async function ensureModules() {
  const catalog = ((await db.from('modules').select('id').limit(1000)).data || []).map((m: any) => m.id);
  const have = ((await db.from('client_modules').select('module_id,enabled').eq('client_id', CLIENT_ID)).data || [])
    .filter((m: any) => m.enabled).map((m: any) => m.module_id);
  const missingFromCatalog = EXTRA_MODULES.filter((m) => !catalog.includes(m));
  const toGrant = EXTRA_MODULES.filter((m) => catalog.includes(m) && !have.includes(m));
  log(`modules: ${have.length} enabled, ${toGrant.length} to grant${toGrant.length ? ` (${toGrant.join(', ')})` : ''}`);
  if (missingFromCatalog.length) log(`   ! not in the module catalogue, skipped: ${missingFromCatalog.join(', ')}`);
  if (dry || !toGrant.length) return;
  const { error } = await db.from('client_modules')
    .upsert(toGrant.map((m) => ({ client_id: CLIENT_ID, module_id: m, enabled: true, source: 'manual' })), { onConflict: 'client_id,module_id' });
  if (error) throw new Error(`client_modules: ${error.message}`);
}

// ── 5. hierarchy RBAC switch ────────────────────────────────────────────────
async function ensureHierarchyFlag() {
  const cur = (await db.from('clients').select('settings').eq('id', CLIENT_ID).maybeSingle()).data as any;
  const settings = { ...((cur?.settings) || {}), uses_hierarchy_rbac: true, uses_supervisor_scope: true };
  log(`clients.settings.uses_hierarchy_rbac = true (was ${String(cur?.settings?.uses_hierarchy_rbac ?? 'unset')})`);
  // Field-force surfaces scope by the supervisor chain rather than "every rep
  // in the org", so a Marketing Officer sees their own ISRs and no one else's.
  log(`clients.settings.uses_supervisor_scope = true (was ${String(cur?.settings?.uses_supervisor_scope ?? 'unset')})`);
  if (dry) return;
  const { error } = await db.from('clients').update({ settings }).eq('id', CLIENT_ID);
  if (error) throw new Error(`clients.settings: ${error.message}`);
}

async function commit() {
  log(`=== KOF configuration (${dry ? 'DRY-RUN — NO WRITES' : 'COMMIT — WRITING'}) · project=${PROJECT} ===`);
  log(`org=${ORG_ID} client=${CLIENT_ID} · client admin ${CLIENT_ADMIN_EMAIL} left untouched`);
  log('1. cities');
  const cityByName = await ensureCities();
  log('2. designations (reporting hierarchy)');
  const desigByKey = await ensureDesignations();
  log('3. activities');
  const activityByKey = await ensureActivities();
  log('4. users + city scope + activity assignment');
  const uidByEmail = await ensureUsers(desigByKey, cityByName, activityByKey);
  log('5. reporting line (users.supervisor_id)');
  await ensureSupervisors(uidByEmail);
  log('6. module grants');
  await ensureModules();
  log('7. hierarchy RBAC');
  await ensureHierarchyFlag();
  log(`DONE (${dry ? 'DRY' : 'COMMIT'})`);
  if (!dry) log('Next: run seed-kof-forms.ts to add the three forms to Form Builder.');
}

async function inspect() {
  const [org, client, users, roles, acts, forms, cities] = await Promise.all([
    db.from('organisations').select('id,name,slug').eq('id', ORG_ID).maybeSingle(),
    db.from('clients').select('id,name,is_active,settings').eq('id', CLIENT_ID).maybeSingle(),
    db.from('users').select('id,name,email,role,org_role_id,city,is_active').eq('org_id', ORG_ID),
    db.from('org_roles').select('id,name,parent_id,data_scope,position').eq('org_id', ORG_ID).is('deleted_at', null),
    db.from('activities').select('id,name,type,is_active').eq('org_id', ORG_ID),
    db.from('builder_forms').select('id,title,status,activity_id').eq('org_id', ORG_ID),
    db.from('cities').select('id,name,state').eq('org_id', ORG_ID),
  ]);
  const modules = ((await db.from('client_modules').select('module_id,enabled').eq('client_id', CLIENT_ID)).data || [])
    .filter((m: any) => m.enabled).map((m: any) => m.module_id);
  const mapped = (await db.from('activity_users').select('activity_id,user_id').eq('org_id', ORG_ID)).data || [];
  console.log('KOF_INSPECT_BEGIN');
  console.log(JSON.stringify({
    org: org.data, client: client.data, modules_enabled: modules,
    cities: cities.data, designations: roles.data, users: users.data,
    activities: acts.data, activity_users: mapped.length, builder_forms: forms.data,
    plan: {
      cities: CITIES.length, designations: DESIGNATIONS.length, roster: ROSTER.length,
      activities: ACTIVITIES.length,
      activity_assignments: ROSTER.reduce((n, s) => n + (ACTIVITY_BY_DESIGNATION[s.desig] || []).length, 0),
    },
  }, null, 2));
  console.log('KOF_INSPECT_END');
}

(async () => {
  log(`start mode=${MODE} node_env=${process.env.NODE_ENV}`);
  if (MODE === 'inspect') await inspect(); else await commit();
  process.exit(0);
})().catch((e) => { console.error('[kof] FAILED', e?.stack || e); process.exit(1); });

/**
 * Onboard Lunamo Cafe — a CALLS-ONLY client under the Kinematic tenant.
 *
 * Lunamo uses the platform for: IVR calling (CallerDesk), call tracking (incoming /
 * outgoing / missed + answer time), call recording + analysis, and the missed-call
 * WhatsApp follow-up. Nothing else, so the client is granted ONLY ALLOW_MODULES.
 * The kinematic project is strict (entitlements.ts): a client sees exactly the modules
 * ticked in client_modules, so every other feature is off. The admin's designation
 * lists the same modules (org_roles.permissions), because the dashboard's hasModule()
 * also checks the role's list.
 *
 * Runs against the **kinematic** project (default tenant), never Tata. Idempotent:
 * re-running converges, and any client_modules row outside ALLOW_MODULES is switched
 * OFF (not deleted). Modes: --inspect (default, read-only), --dry-run, --commit.
 *
 * The admin login comes from env, never the repo:
 *   LUNAMO_ADMIN_NAME, LUNAMO_ADMIN_EMAIL, LUNAMO_ADMIN_MOBILE, LUNAMO_ADMIN_PASSWORD
 * Usage (inside the VPC, backend image):
 *   node dist/tools/onboard-lunamo.js --inspect
 *   node dist/tools/onboard-lunamo.js --commit
 */
import { randomUUID } from 'crypto';
import { adminClientFor } from '../lib/projects';

const PROJECT = 'kinematic';

// Fixed identifiers so re-runs converge on the same rows.
let ORG_ID = '26623fd9-806d-406f-97a8-8412fe0bff15';   // overwritten by the existing client's org when Lunamo was already created in Client Management
let CLIENT_ID = '1b4fd0dc-d895-4bf8-994b-1298f1b092de'; // overwritten by the existing Lunamo client when present
const ORG_NAME = 'Lunamo Cafe';
const ORG_SLUG = 'lunamo-cafe';

// The ONLY modules Lunamo gets. IDs that are not in the catalog are reported and skipped
// (never invented). `crm_leads` / `crm_activities` / `crm_contacts` carry the guest + call
// timeline the call log hangs off; `whatsapp` is the missed-call message; the rest are the
// IVR click-to-call button and recording analysis. Review against --inspect output.
const ALLOW_MODULES = [
  'crm', // the CRM shell itself
  'ivr_call', 'crm_conversation_intel',
  'crm_leads', 'crm_contacts', 'crm_activities',
  'crm_whatsapp', 'crm_settings',
  'users',
];
const ROLE_EXTRA: string[] = [];

const MODE: 'inspect' | 'dry-run' | 'commit' =
  process.argv.includes('--commit') ? 'commit'
  : process.argv.includes('--dry-run') ? 'dry-run'
  : 'inspect';
const dry = MODE !== 'commit';
const db = adminClientFor(PROJECT);

function log(...a: unknown[]) { console.log(...a); }

// Resolve the Kinematic parent org that will OWN this client (so it appears in
// Kinematic's Client Management). Prefer an explicit env, else the org named
// "Kinematic", else the most common owner_org_id across existing clients.
async function resolveOwnerOrg(): Promise<string> {
  if (process.env.LUNAMO_OWNER_ORG) return process.env.LUNAMO_OWNER_ORG;
  const byName = (await db.from('organisations').select('id,name').ilike('name', '%kinematic%')).data as any[] | null;
  if (byName && byName.length === 1) return byName[0].id;
  const cs = (await db.from('clients').select('owner_org_id').not('owner_org_id', 'is', null)).data as any[] | null;
  if (cs && cs.length) {
    const counts = new Map<string, number>();
    for (const c of cs) counts.set(c.owner_org_id, (counts.get(c.owner_org_id) || 0) + 1);
    const [top] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    if (top) return top[0];
  }
  if (byName && byName.length > 1) return byName[0].id;
  throw new Error('Could not resolve Kinematic owner org — set LUNAMO_OWNER_ORG');
}

async function ensureLogin(email: string, password: string, name: string): Promise<string> {
  const { data, error } = await db.auth.admin.createUser({
    email, password, email_confirm: true, user_metadata: { name },
  });
  if (!error && data?.user) return data.user.id;
  if (error && error.message.toLowerCase().includes('already')) {
    const { data: list } = await db.auth.admin.listUsers({ page: 1, perPage: 1000 } as any);
    const found = list?.users?.find((u: any) => u.email?.toLowerCase() === email.toLowerCase());
    if (found) return found.id;
  }
  throw new Error(`auth createUser ${email}: ${error?.message || 'unknown'}`);
}

async function main() {
  log(`[onboard-lunamo] mode=${MODE} project=${PROJECT}`);
  const ownerOrg = await resolveOwnerOrg();
  // Lunamo may already exist (created from Client Management): adopt it, never duplicate it.
  const existing = (await db.from('clients').select('id, org_id').ilike('name', ORG_NAME).maybeSingle()).data as any;
  if (existing) {
    CLIENT_ID = existing.id; ORG_ID = existing.org_id;
    log(`adopting existing client ${CLIENT_ID} (org ${ORG_ID})`);
  }
  const cat = (await db.from('modules').select('id,package').limit(1000)).data as any[] | null;
  if (!cat) throw new Error('modules catalog unreadable');
  const present = ALLOW_MODULES.filter((m) => cat.some((c) => c.id === m));
  const missing = ALLOW_MODULES.filter((m) => !present.includes(m));
  log(`owner_org = ${ownerOrg}`);
  log(`granting (${present.length}): ${present.join(', ')}`);
  if (missing.length) log(`NOT in catalog, skipped: ${missing.join(', ')}`);
  log(`catalog modules left OFF: ${cat.filter((c) => !present.includes(c.id)).length}`);

  if (MODE === 'inspect') {
    const org = (await db.from('organisations').select('id').eq('id', ORG_ID).maybeSingle()).data;
    const cli = (await db.from('clients').select('id').eq('id', CLIENT_ID).maybeSingle()).data;
    log(`INSPECT: org ${org ? 'EXISTS' : 'absent'}, client ${cli ? 'EXISTS' : 'absent'}`);
    return;
  }

  const ADMIN = {
    name: process.env.LUNAMO_ADMIN_NAME || '', email: process.env.LUNAMO_ADMIN_EMAIL || '',
    mobile: process.env.LUNAMO_ADMIN_MOBILE || '', password: process.env.LUNAMO_ADMIN_PASSWORD || '',
  };
  if (!ADMIN.name || !ADMIN.email || !ADMIN.mobile || !ADMIN.password) {
    throw new Error('Set LUNAMO_ADMIN_NAME, LUNAMO_ADMIN_EMAIL, LUNAMO_ADMIN_MOBILE and LUNAMO_ADMIN_PASSWORD');
  }
  log(`\n=== Lunamo onboarding (${dry ? 'DRY-RUN — NO WRITES' : 'COMMIT — WRITING'}) ===`);

  const orgExists = (await db.from('organisations').select('id').eq('id', ORG_ID).maybeSingle()).data;
  log(`1. organisation ${ORG_NAME} — ${orgExists ? 'exists' : 'create'}`);
  if (!dry && !orgExists) {
    const { error } = await db.from('organisations').insert({ id: ORG_ID, name: ORG_NAME, slug: ORG_SLUG });
    if (error) throw new Error(`org: ${error.message}`);
  }

  const clientExists = (await db.from('clients').select('id').eq('id', CLIENT_ID).maybeSingle()).data;
  log(`2. client ${ORG_NAME} owner_org=${ownerOrg} — ${clientExists ? 'exists' : 'create'}`);
  if (!dry && !clientExists) {
    const { error } = await db.from('clients').insert({
      id: CLIENT_ID, org_id: ORG_ID, owner_org_id: ownerOrg, name: ORG_NAME,
      contact_person: ADMIN.name, email: ADMIN.email, is_active: true, settings: {},
    });
    if (error) throw new Error(`client: ${error.message}`);
  }

  // 3. Admin designation — data_scope 'all', permissions limited to the allow-list.
  const roleIds = [...present, ...ROLE_EXTRA];
  log('3. designation Admin (scope=all, permissions = allow-list)');
  let roleId = ((await db.from('org_roles').select('id').eq('org_id', ORG_ID).eq('name', 'Admin').is('deleted_at', null).maybeSingle()).data as any)?.id as string | undefined;
  if (roleId) {
    if (!dry) {
      const { error } = await db.from('org_roles').update({ permissions: roleIds, permissions_write: roleIds }).eq('id', roleId);
      if (error) throw new Error(`org_roles update: ${error.message}`);
    }
  } else {
    roleId = randomUUID();
    if (!dry) {
      const { error } = await db.from('org_roles').insert({
        id: roleId, org_id: ORG_ID, client_id: CLIENT_ID, name: 'Admin', parent_id: null,
        data_scope: 'all', position: 0, color: '#2563eb',
        permissions: roleIds, permissions_write: roleIds, assigned_cities: [],
      });
      if (error) throw new Error(`org_roles: ${error.message}`);
    }
  }

  // 4. Admin user.
  log(`4. admin user <${ADMIN.email}>`);
  if (!dry) {
    const dup = (await db.from('users').select('id').eq('org_id', ORG_ID).eq('email', ADMIN.email).maybeSingle()).data as any;
    const uid = dup?.id || await ensureLogin(ADMIN.email, ADMIN.password, ADMIN.name);
    const { error } = await db.from('users').upsert({
      id: uid, org_id: ORG_ID, client_id: CLIENT_ID, name: ADMIN.name, email: ADMIN.email, mobile: ADMIN.mobile,
      role: 'sub_admin', org_role_id: roleId, city: null, is_active: true, must_change_password: true,
    }, { onConflict: 'id' });
    if (error) throw new Error(`users: ${error.message}`);
  }

  // 5. Client modules — grant the allow-list, switch OFF anything else already on.
  log(`5. client_modules: on=${present.length}, everything else off`);
  if (!dry) {
    if (present.length) {
      const { error } = await db.from('client_modules').upsert(
        present.map((m) => ({ client_id: CLIENT_ID, module_id: m, enabled: true, source: 'manual' })),
        { onConflict: 'client_id,module_id' });
      if (error) throw new Error(`client_modules: ${error.message}`);
    }
    const { error: offErr } = await db.from('client_modules').update({ enabled: false })
      .eq('client_id', CLIENT_ID).not('module_id', 'in', `(${present.join(',')})`);
    if (offErr) throw new Error(`client_modules off: ${offErr.message}`);
  }

  log(`\n=== ${dry ? 'DRY-RUN complete (nothing written)' : 'COMMIT complete'} ===`);
  log(`Lunamo org=${ORG_ID} client=${CLIENT_ID} admin=${ADMIN.email}`);
}

main().then(() => process.exit(0)).catch((e) => { console.error('[onboard-lunamo] FAILED:', e?.message || e); process.exit(1); });

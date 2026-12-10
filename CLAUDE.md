# Kinematic Backend — Agent Guide

Express + TypeScript API over **self-hosted Supabase (PostgREST + GoTrue + storage-api) on AWS**
(see "Where the data lives" below — there are no supabase.com cloud projects; everything runs on
our own ECS/RDS). The public hostnames and env vars were renamed off "supabase" in Dec 2026 — see
`docs/SUPABASE_DEPENDENCY.md` — but the OSS software itself is still Supabase's components.
Consumed by the web dashboard (`kinematic-dashboard`), iOS (`Kinematic-iOS`) and
Android (`Kinematic-App`) apps.

Key conventions:
- CRM routes live in `src/routes/crm.routes.ts`, mounted under `/api/v1/crm`.
- Generic list/CRUD helpers: `src/services/crm/crud.service.ts`. **The generic
  list helper applies any non-reserved query-string key as `.eq(key, value)`** —
  so a filter only works if that column exists and is the *right* one. Examples
  of where this bites:
  - Activities track the person via **`assigned_to`** (often with `owner_id`
    null), so an owner filter must match `owner_id` **OR** `assigned_to`.
  - `crm_activities` has **no geo columns** — filter by city via the linked
    lead (`activity.lead_id → leads.city`), not `.eq('city')`.
- **Multi-tenant.** Use `orgId(req)` + `clientScope(req)` (from `X-Client-Id`).
  `crud.clientScopedList*` adds the client filter; pass `strictClient` for real
  tenant isolation (leads/deals/contacts/accounts) vs shared lookup tables.

## Where the data lives — AWS, not supabase.com

Everything runs in AWS account `023620758744`, region `ap-south-1`, ECS cluster `kinematic`:

| Service (ECS) | What it is | Public host |
|---|---|---|
| `kinematic-backend` | this API (task def `kinematic-backend`) | `api.kinematicapp.com` |
| `kinematic-supabase` | **Kinematic tenant**: PostgREST + GoTrue + storage-api + nginx | `dataapi-kinematic.kinematicapp.com` (legacy alias `supabase-kinematic.kinematicapp.com` still resolves — never remove it, stored `file_url`s may contain it literally) |
| `kinematic-supabase-tata` | **Tata tenant** (the `default` project): same stack | `dataapi.kinematicapp.com` — **client-neutral, use this one**. Legacy aliases `dataapi-tata.kinematicapp.com` and `supabase-tata.kinematicapp.com` still resolve; never remove either, stored `file_url`s contain them literally |

The ECS service/target-group names above still say "supabase" — that's an internal AWS resource
id nobody outside this account sees, and renaming it means recreating the service, so it was left
alone. Only the public hostnames and the env vars below were renamed.

- The backend reaches them via env `KINEMATIC_DATA_API_URL` (Kinematic) and `DATA_API_URL` (Tata) —
  renamed from `KINEMATIC_SUPABASE_URL`/`SUPABASE_URL` in Dec 2026; see `src/lib/projects.ts`.
- **A stack's hostname must never identify a client.** Image URLs are user-visible (attendance
  selfies, signatures, receipts), so a host like `dataapi-tata` told every other tenant whose stack
  they were looking at. The default stack is therefore served at the neutral `dataapi.` and the
  client-named hosts are kept only so old rows keep resolving.
- Renaming a host does NOT move or re-sign anything: a storage token is a JWT over the object PATH
  only, so the same token works on every name a stack answers on, and objects are never touched.
- **Every name a stack has ever answered on must stay mapped to it.** Stored object URLs keep the
  host that was current when the row was written, and `media.controller` reads it to pick which
  project's storage to sign against. `projectHosts()` / `projectKeyForHost()` in `src/lib/projects.ts`
  own that mapping; add retired names to `DATA_API_ALT_HOSTS` (default stack) or
  `<PROJECT>_DATA_API_ALT_HOSTS`. Get this wrong and nothing breaks loudly — signing just falls back
  to probing every project — so `tests/projectHosts.test.ts` guards it.
- Postgres is RDS `kinematic-mumbai-test` (Postgres 17, **database `kinematic`** for the Kinematic tenant,
  master user `kinematic_admin` with an AWS-managed secret `rds!db-…`). It is named "test" but is the live
  Kinematic database. **The Tata tenant is database `tata` on the SAME instance** (verified 3 Dec 2026), and its
  tables are owned by `kinematic_admin` too — so DDL on either tenant uses the one `rds!db-…` master secret, with
  only `-d kinematic` / `-d tata` differing.
- The Tata DSN in `kinematic/supabase-selfhost/tata-jwt-…` (`PGRST_DB_URI`) connects as **`authenticator`**, which
  cannot do DDL ("must be owner of table"). Two traps come with it: it is **keyword/value** form
  (`host=… dbname=… password=…`), not a URL, so URL-shaped parsing silently yields the whole string — and a value
  containing `=` passed to `psql -d` is read as a conninfo string, so you connect as `authenticator` while believing
  you are the master. For DDL, name the database explicitly with `-d tata` and do not touch that DSN.
- The RDS instance is private (not publicly accessible). The **Supabase MCP connector cannot reach any of
  this** (it only sees supabase.com projects) — do not try it; the old project ids
  (`clldjlojtmrrpozydqxk`, `lnvxqjqfsxvtjvbzphou`) are stale.

### Running SQL / migrations (the pattern that works)
PostgREST caches the schema, so after DDL send `NOTIFY pgrst, 'reload schema'`.

1. Register a one-off Fargate task definition (family e.g. `kinematic-migrate`): image `postgres:17-alpine`,
   execution role `kinematic-ecs-task-execution` (it can read Secrets Manager), `awslogs` group
   `/ecs/kinematic`, and the DB login injected **by reference** — `secrets: DB_USER` / `DB_PASS` with
   `valueFrom` = `<rds! secret ARN>:username::` / `:password::` — so credentials never appear in a transcript.
2. The command runs `psql -h kinematic-mumbai-test.cj2yqwsi6udf.ap-south-1.rds.amazonaws.com -U $DB_USER -d kinematic
   -v ON_ERROR_STOP=1` with `PGSSLMODE=require`: **pre-check first** (db name, target table exists, owner), then
   apply with `-1` (single transaction), then verify, then `NOTIFY pgrst, 'reload schema'`.
3. Run it with `RunTask` using the same subnets / security group as the `kinematic-supabase` service
   (`sg-066697baa07f4e402`, public IP on so Docker Hub is reachable), read the result from the log stream,
   then deregister the task definition. Migrations must be additive and idempotent (`IF NOT EXISTS`).
4. Verify through the API, not just SQL: query the new column/table via
   `https://dataapi-kinematic.kinematicapp.com/rest/v1/<table>?select=<col>&limit=1` with the service key.

## Default tenant for changes — Kinematic, not Tata

Unless the user **explicitly names** a tenant, ALL data, schema, config, SQL, and edge/cron operations default to
the **Kinematic** tenant (`kinematic-supabase`, database `kinematic`), NOT Tata. Only touch Tata (or any other
org) when the user names it.

Backend code in this repo is **shared** by both tenants, so when adding
multi-project features keep production behavior for the Tata `default` project
unchanged: route every no-explicit-project fallback through
`fallbackProjectKey()` in `src/lib/projects.ts`, which in production ALWAYS
falls back to `default` (Tata). Dev/tooling may default to Kinematic only
outside production via `DEV_DEFAULT_PROJECT` (never set it on the prod server).

## Golden rule: wire BOTH ends for every new module / feature

A green typecheck does **not** mean a feature works. Most bugs have been
"half-wired". Before calling anything done, verify the whole chain:

1. **DB** — table/columns exist **and are populated** (query real data).
2. **Backend** — route mounted + service implemented; query params applied to
   the **right** columns; UUIDs validated before interpolating into PostgREST
   `.or()`; tenant/client scoping correct; `npx tsc --noEmit` clean.
3. **API client** (in `kinematic-dashboard`) — a typed method points at the
   route and sends the params/headers it needs.
4. **Frontend** — control present and populated; state sent; refetch wired on
   change; global filters (city scope) subscribed to.
5. **Render** — lists sort/group by the persisted field (e.g. `position`).
6. **Parity** — list and CSV-export endpoints share the same filters; the same
   capability is wired on iOS/Android where it should appear.
7. **Verify against real data**; state explicitly what you could not verify.

## Incentives — three engines, pick the right one

There are now three, and they are not interchangeable. Adding a flag to the
wrong one is the mistake to avoid:

| Engine | Shape | Where |
|---|---|---|
| Distribution | flat **percentage of order value** (`incentive_rules.rate_pct`) | `services/distribution/incentive.service.ts` |
| Fieldpay | **marginal bands on monthly revenue attainment %** | dashboard `lib/hrms/field/types.ts` (`IncentivePlan.bands`) |
| Unit slabs | **retrospective per-unit rate on a daily count** | `services/incentive/slabEngine.ts` |

"Retrospective" is the thing to understand about the third: reaching a slab
re-prices EVERY unit sold that day, so 5 packages at the 5-9 rate is 5 x Rs 800
= Rs 4,000, **not** 4 x Rs 500 + 1 x Rs 800. A `kind: 'referral'` plan pays a
manager on **each report's own daily count**, never on the team's combined
total, and `eligible_scopes` (against the user's org-role `data_scope`) decides
which tier earns — that is how "referral is an ASM benefit, not the Operation
Head's" is configured rather than compiled in.

The two SKUs are separate modules and must not be confused: the unit-slab one
is **`crm_incentives`** (package `crm`) and the distribution one is
**`distribution_incentives`** (package `distribution`). `/api/v1/incentives` is
mounted behind `requireModule('crm_incentives')`, so a client without the SKU
gets a 403 rather than an empty plan — the entitlement is the single switch.

Plans are rows in `incentive_slab_plans` (see `migrations/`), per client, so a
tenant's numbers are never in code. Figures are **derived from won deals on
read** (`services/incentive/salesIncentive.service.ts`), which is what makes
"cancelled packages do not qualify" self-enforcing: there is no accrual to
reverse, and a cancellation can drop the day back to a lower slab. Units come
from `crm_deal_line_items.quantity` for the plan's product, attributed to the
deal's `owner_id`, dated by `actual_close_date` (falling back to `close_date`);
a won deal with neither is surfaced as `undatedWonDeals` rather than silently
dropped.

**A plan has VERSIONS, and a version in effect is history.** Because a day's
figure is derived on read from the version in force on that date, editing live
rates would re-price days reps were already shown. So a rate change is a NEW
row with its own `effective_from`; the resolver takes the newest row not in the
future, and earlier days keep resolving to the row that was in force then. The
unique index allows one version per (org, client, kind, product, **day**) —
*not* one active version, which is what the first migration had and what made
editing destructive. `services/incentive/slabPlanAdmin.service.ts` enforces the
rest: a future-dated version edits freely, one already in effect is refused
unless the caller passes `allowRetroactive`, and removing a live version is
refused outright (add a zero-rate version instead). Admin routes are
`/api/v1/incentives/plans` behind `requireRole('admin','super_admin')`; the web
editor is CRM Settings -> Incentive Plans.

## Build / check
- `npx tsc --noEmit`.

## Deploy — AWS ECS (NOT Railway)
Hosting moved to **AWS ECS/Fargate** (ap-south-1): the `.github/workflows/
deploy-aws.yml` workflow builds the multi-arch Docker image, pushes it to ECR
`kinematic-backend:latest`, and force-new-deployments the `kinematic-backend`
ECS service in the `kinematic` cluster. It runs on **push to `main`** (so a
merge auto-deploys; `**.md`-only changes are skipped by `paths-ignore`). The
API is served at **https://api.kinematicapp.com** (`/health` returns 200).
Railway is no longer used — there is no `railway.json`.

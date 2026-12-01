-- HRMS phase 14: Performance on the server (the Talent area's performance slice). It stores the review cycle with its
-- stages and reminders, goals with their key results and progress updates, reviews (the self and manager forms, the 360
-- feedback requests and the calibration moves) and the 1:1 threads with their notes and action items.
--
-- The dashboard's rules (lib/hrms/hiring/perfEngines.ts + store.ts) are reproduced by the API with the same words:
--   - a GOAL needs a title, a weight of 1..100, a start before its due date and at least one key result; a key result's
--     target must differ from its start and its weight must be above zero; a progress update needs a number and a
--     comment ("Add a short comment so the number has context.");
--   - a REVIEW holds two forms. A form is editable only by its author and only until it is submitted, and submitting
--     needs every competency rated, a strength, an area to develop and an overall rating. The EMPLOYEE cannot read the
--     manager's form until the manager submits, and the MANAGER cannot read the self review until the employee submits;
--   - 360 FEEDBACK is asked of at least 3 and at most 8 people, never the person being reviewed, and the answers are
--     shown only once 3 have responded -- below that a single answer could be read back to its author;
--   - a CALIBRATION MOVE needs a rating of 1..5 that differs from the one standing, and a reason of 10+ characters;
--     it never rewrites the manager's own rating, it is appended, so the trail shows what was changed and why;
--   - a 1:1 PRIVATE NOTE belongs to its author alone; the pair is unique, and nobody holds a 1:1 with themselves.
-- The CHECK constraints and unique indexes below are the backstop for the shapes; the plain-sentence rules are applied
-- in the service so the reason is the dashboard's, unprefixed.
--
-- WHAT IS DELIBERATELY NOT HERE. Ratings never touch pay: there is no column linking a rating to a salary, a revision or
-- a payout, and nothing in the performance service reads or writes the compensation tables. A rating is a record of a
-- conversation between two people, and the 9-box on the Talent page is the same. If a later phase ever wants to drive
-- pay from a rating, that is a product decision for a person to take deliberately, not something this schema should make
-- easy by accident.
--
-- Populated demo: like Recruitment and unlike Talent, nothing is seeded. A goal is a commitment someone made and a
-- review is what their manager actually wrote, so inventing either would put words in a real manager's mouth. Live mode
-- starts empty and the page says so; sample mode keeps its generated picture.
--
-- Run AFTER migration_hrms_core.sql (the employee / department tables it references) -- it stops with a clear message if
-- the core migration has not been applied. Independent of the other phase migrations.
--
-- Target: the Kinematic database (`kinematic` on RDS kinematic-mumbai-test; self-hosted Supabase stack on ECS).
-- NOT applied to the Tata database -- only run there if explicitly asked.
-- Apply with the one-off Fargate pattern in CLAUDE.md ("Running SQL / migrations"): pre-check, `psql -1` (single
-- transaction), verify, then PostgREST reloads its schema from the NOTIFY at the bottom.
--
-- ADDITIVE and IDEMPOTENT: every statement is IF NOT EXISTS, CREATE OR REPLACE or a guarded DO block, so running it twice
-- is a no-op. No existing table is touched.
--
-- Tenancy and data protection: exactly as the core migration. Every row carries org_id + client_id (HRMS only writes
-- client_id NULL), RLS is ENABLED with NO policies, anon / authenticated lose their privileges, only the backend's
-- service role uses these tables.

-- ── Pre-check ───────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_performance.sql';
  END IF;
END $$;

-- ── The review cycle: one per org ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_perf_cycle (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  name        text NOT NULL DEFAULT '',
  period_from date NOT NULL,
  period_to   date NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_perf_cycle_name_chk   CHECK (char_length(btrim(name)) <= 160),
  CONSTRAINT hrms_perf_cycle_period_chk CHECK (period_to >= period_from)
);

-- The five stages run in order without overlap; `sort` is the order the dashboard shows them in.
CREATE TABLE IF NOT EXISTS public.hrms_perf_cycle_stages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL,
  client_id  uuid,
  cycle_id   uuid NOT NULL REFERENCES public.hrms_perf_cycle(id) ON DELETE CASCADE,
  key        text NOT NULL,
  label      text NOT NULL DEFAULT '',
  start_date date NOT NULL,
  end_date   date NOT NULL,
  blurb      text NOT NULL DEFAULT '',
  sort       integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_perf_stage_key_chk   CHECK (key IN ('goals', 'self', 'manager', 'calibration', 'results')),
  CONSTRAINT hrms_perf_stage_dates_chk CHECK (end_date >= start_date)
);

-- A reminder is a record that one was MEANT to go out. This preview sends no email or message, and the service says so.
CREATE TABLE IF NOT EXISTS public.hrms_perf_reminders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  client_id     uuid,
  cycle_id      uuid NOT NULL REFERENCES public.hrms_perf_cycle(id) ON DELETE CASCADE,
  on_date       date NOT NULL,
  department_id uuid,
  by_name       text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ── Goals and key results ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_perf_goals (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  employee_id uuid NOT NULL REFERENCES public.hrms_employees(id) ON DELETE CASCADE,
  title       text NOT NULL,
  weight      integer NOT NULL DEFAULT 1,
  start_date  date NOT NULL,
  due_date    date NOT NULL,
  note        text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_perf_goal_title_chk  CHECK (char_length(btrim(title)) BETWEEN 1 AND 300),
  CONSTRAINT hrms_perf_goal_weight_chk CHECK (weight BETWEEN 1 AND 100),
  CONSTRAINT hrms_perf_goal_dates_chk  CHECK (due_date > start_date)
);

-- start_value / target_value / current_value, not start / target / current: the plain words are reserved in SQL.
-- The target must differ from the start, because the pair carries the DIRECTION ("lower is better" is a target below
-- the start), and a zero span would make progress meaningless.
--
-- `unit` is stored in words. The dashboard's own values are 'count', '₹', '%' and 'days'; a currency symbol and a
-- percent sign are poor things to key a CHECK constraint on (they invite encoding and escaping trouble in migrations,
-- logs and shells), so the column holds 'rupees' and 'percent' and the wire maps both ways. That mapping is explicit in
-- services/hrms/performance/mapping.ts and covered by a test, because a silently dropped unit would mislabel a number.
CREATE TABLE IF NOT EXISTS public.hrms_perf_key_results (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  client_id     uuid,
  goal_id       uuid NOT NULL REFERENCES public.hrms_perf_goals(id) ON DELETE CASCADE,
  title         text NOT NULL,
  unit          text NOT NULL DEFAULT 'count',
  start_value   numeric(16,2) NOT NULL DEFAULT 0,
  target_value  numeric(16,2) NOT NULL DEFAULT 0,
  current_value numeric(16,2) NOT NULL DEFAULT 0,
  weight        integer NOT NULL DEFAULT 1,
  sort          integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_perf_kr_title_chk  CHECK (char_length(btrim(title)) BETWEEN 1 AND 300),
  CONSTRAINT hrms_perf_kr_unit_chk   CHECK (unit IN ('count', 'rupees', 'percent', 'days')),
  CONSTRAINT hrms_perf_kr_weight_chk CHECK (weight > 0),
  CONSTRAINT hrms_perf_kr_span_chk   CHECK (target_value <> start_value)
);

-- Append-only: the trail of what the number was said to be, and why.
CREATE TABLE IF NOT EXISTS public.hrms_perf_progress (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL,
  client_id  uuid,
  goal_id    uuid NOT NULL REFERENCES public.hrms_perf_goals(id) ON DELETE CASCADE,
  kr_id      uuid NOT NULL REFERENCES public.hrms_perf_key_results(id) ON DELETE CASCADE,
  on_date    date NOT NULL,
  value      numeric(16,2) NOT NULL,
  comment    text NOT NULL DEFAULT '',
  by_name    text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ── Reviews ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_perf_reviews (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  employee_id uuid NOT NULL REFERENCES public.hrms_employees(id) ON DELETE CASCADE,
  manager_id  uuid REFERENCES public.hrms_employees(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- The two forms of one review, as rows rather than as doubled columns, so "a form" is one thing everywhere: the
-- visibility rule, the lock on submit and the submit checks all read the same shape whichever side wrote it.
-- submitted_on is what locks a form: once it is set, nothing in the service will change that row again.
CREATE TABLE IF NOT EXISTS public.hrms_perf_review_forms (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL,
  client_id    uuid,
  review_id    uuid NOT NULL REFERENCES public.hrms_perf_reviews(id) ON DELETE CASCADE,
  which        text NOT NULL,
  ratings      jsonb NOT NULL DEFAULT '{}'::jsonb,
  strengths    text NOT NULL DEFAULT '',
  development  text NOT NULL DEFAULT '',
  overall      integer,
  submitted_on date,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_perf_form_which_chk   CHECK (which IN ('self', 'manager')),
  CONSTRAINT hrms_perf_form_overall_chk CHECK (overall IS NULL OR overall BETWEEN 1 AND 5),
  CONSTRAINT hrms_perf_form_ratings_chk CHECK (jsonb_typeof(ratings) = 'object')
);

-- 360 feedback. One request per reviewer per review; the ratings and comment arrive only when they answer.
-- reviewer_id has NO cascade to employees: an answer must survive the reviewer leaving, or the aggregate would change
-- retroactively.
CREATE TABLE IF NOT EXISTS public.hrms_perf_feedback (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL,
  client_id    uuid,
  review_id    uuid NOT NULL REFERENCES public.hrms_perf_reviews(id) ON DELETE CASCADE,
  reviewer_id  uuid NOT NULL,
  requested_on date NOT NULL,
  status       text NOT NULL DEFAULT 'requested',
  ratings      jsonb,
  comment      text,
  submitted_on date,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_perf_fb_status_chk  CHECK (status IN ('requested', 'submitted')),
  CONSTRAINT hrms_perf_fb_ratings_chk CHECK (ratings IS NULL OR jsonb_typeof(ratings) = 'object')
);

-- Calibration moves, append-only. The manager's own rating is never overwritten; the standing rating is the last move,
-- so the trail always shows who changed what, to what, and why.
CREATE TABLE IF NOT EXISTS public.hrms_perf_moves (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  review_id   uuid NOT NULL REFERENCES public.hrms_perf_reviews(id) ON DELETE CASCADE,
  from_rating integer NOT NULL,
  to_rating   integer NOT NULL,
  reason      text NOT NULL,
  by_name     text NOT NULL DEFAULT '',
  on_date     date NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_perf_move_from_chk   CHECK (from_rating BETWEEN 1 AND 5),
  CONSTRAINT hrms_perf_move_to_chk     CHECK (to_rating BETWEEN 1 AND 5),
  CONSTRAINT hrms_perf_move_reason_chk CHECK (char_length(btrim(reason)) >= 10)
);

-- ── 1:1 threads ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_perf_threads (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  manager_id  uuid NOT NULL REFERENCES public.hrms_employees(id) ON DELETE CASCADE,
  report_id   uuid NOT NULL REFERENCES public.hrms_employees(id) ON DELETE CASCADE,
  cadence     text NOT NULL DEFAULT 'fortnightly',
  next_on     date,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_perf_thread_cadence_chk CHECK (cadence IN ('weekly', 'fortnightly', 'monthly')),
  CONSTRAINT hrms_perf_thread_pair_chk    CHECK (manager_id <> report_id)
);

-- is_private, not `private`: the plain word is reserved in some SQL dialects and reads ambiguously next to a column.
-- A private note is for its author alone -- the service filters by author_role and never returns another side's.
CREATE TABLE IF NOT EXISTS public.hrms_perf_notes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  thread_id   uuid NOT NULL REFERENCES public.hrms_perf_threads(id) ON DELETE CASCADE,
  on_date     date NOT NULL,
  author_role text NOT NULL,
  text        text NOT NULL,
  is_private  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_perf_note_author_chk CHECK (author_role IN ('manager', 'report')),
  CONSTRAINT hrms_perf_note_text_chk   CHECK (char_length(btrim(text)) BETWEEN 1 AND 10000)
);

CREATE TABLE IF NOT EXISTS public.hrms_perf_actions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL,
  client_id  uuid,
  thread_id  uuid NOT NULL REFERENCES public.hrms_perf_threads(id) ON DELETE CASCADE,
  text       text NOT NULL,
  owner_role text NOT NULL,
  due_date   date,
  status     text NOT NULL DEFAULT 'open',
  created_on date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_perf_action_owner_chk  CHECK (owner_role IN ('manager', 'report')),
  CONSTRAINT hrms_perf_action_status_chk CHECK (status IN ('open', 'in_progress', 'done')),
  CONSTRAINT hrms_perf_action_text_chk   CHECK (char_length(btrim(text)) BETWEEN 1 AND 2000)
);

-- ── Activity log ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_perf_log (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id    uuid NOT NULL,
  client_id uuid,
  at        timestamptz NOT NULL DEFAULT now(),
  by_name   text NOT NULL DEFAULT '',
  action    text NOT NULL,
  detail    text,
  CONSTRAINT hrms_perf_log_action_chk CHECK (char_length(action) BETWEEN 1 AND 120)
);

-- ── Indexes / uniques ────────────────────────────────────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS hrms_perf_cycle_org_uq        ON public.hrms_perf_cycle (org_id);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_perf_stage_cycle_key_uq  ON public.hrms_perf_cycle_stages (cycle_id, key);
CREATE INDEX        IF NOT EXISTS hrms_perf_stage_sort_idx      ON public.hrms_perf_cycle_stages (cycle_id, sort);
CREATE INDEX        IF NOT EXISTS hrms_perf_rem_cycle_idx       ON public.hrms_perf_reminders (cycle_id, on_date DESC, created_at DESC);
CREATE INDEX        IF NOT EXISTS hrms_perf_goal_org_idx        ON public.hrms_perf_goals (org_id, created_at);
CREATE INDEX        IF NOT EXISTS hrms_perf_goal_emp_idx        ON public.hrms_perf_goals (org_id, employee_id);
CREATE INDEX        IF NOT EXISTS hrms_perf_kr_goal_idx         ON public.hrms_perf_key_results (goal_id, sort, created_at);
CREATE INDEX        IF NOT EXISTS hrms_perf_prog_goal_idx       ON public.hrms_perf_progress (goal_id, on_date DESC, created_at DESC);
CREATE INDEX        IF NOT EXISTS hrms_perf_prog_kr_idx         ON public.hrms_perf_progress (kr_id);
-- One review per person per cycle, and there is one cycle per org.
CREATE UNIQUE INDEX IF NOT EXISTS hrms_perf_review_org_emp_uq   ON public.hrms_perf_reviews (org_id, employee_id);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_perf_form_review_which_uq ON public.hrms_perf_review_forms (review_id, which);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_perf_fb_review_rev_uq    ON public.hrms_perf_feedback (review_id, reviewer_id);
CREATE INDEX        IF NOT EXISTS hrms_perf_move_review_idx     ON public.hrms_perf_moves (review_id, on_date, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_perf_thread_pair_uq      ON public.hrms_perf_threads (org_id, manager_id, report_id);
CREATE INDEX        IF NOT EXISTS hrms_perf_note_thread_idx     ON public.hrms_perf_notes (thread_id, on_date DESC, created_at DESC);
CREATE INDEX        IF NOT EXISTS hrms_perf_action_thread_idx   ON public.hrms_perf_actions (thread_id, created_on, created_at);
CREATE INDEX        IF NOT EXISTS hrms_perf_log_org_at_idx      ON public.hrms_perf_log (org_id, at DESC);

-- ── Row-level security: on, no policies; only the service role reaches these tables ──
ALTER TABLE public.hrms_perf_cycle         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_cycle_stages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_reminders     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_goals         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_key_results   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_progress      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_reviews       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_review_forms  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_feedback      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_moves         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_threads       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_notes         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_actions       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_perf_log           ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'hrms_perf_cycle', 'hrms_perf_cycle_stages', 'hrms_perf_reminders', 'hrms_perf_goals', 'hrms_perf_key_results',
    'hrms_perf_progress', 'hrms_perf_reviews', 'hrms_perf_review_forms', 'hrms_perf_feedback', 'hrms_perf_moves',
    'hrms_perf_threads', 'hrms_perf_notes', 'hrms_perf_actions', 'hrms_perf_log'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON public.%I FROM anon', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE format('GRANT ALL ON public.%I TO service_role', t); END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

-- HRMS phase 13: Recruitment on the server (the Talent area's recruitment slice). It stores the job openings with their
-- approval trail, the candidates on each opening with their stage history, the interview scorecards and the offer.
--
-- The dashboard's rules (lib/hrms/hiring/store.ts + engines.ts) are reproduced by the API with the same words:
--   - an OPENING runs draft -> pending_approval -> open -> (on_hold) -> filled. Only a draft can be deleted, and only
--     when no candidate is on it; a filled opening cannot be edited; approving is refused when the workforce plan does
--     not approve that many seats; a hold or a rejection needs a reason of 5+ characters;
--   - a CANDIDATE belongs to one opening, is added only while that opening is `open`, and its email is unique on that
--     opening. Every stage change is appended to its history, and a move to `rejected` must carry a reason code;
--   - a SCORECARD is one round by one interviewer with a rating per competency;
--   - an OFFER is one per candidate: draft -> extended -> accepted | declined. Accepting moves the candidate to `hired`;
--     converting a hired candidate fills one seat and, on the last seat, closes the opening as `filled`.
-- The CHECK constraints and unique indexes below are the backstop for the shapes; the plain-sentence rules are applied in
-- the service so the reason is the dashboard's, unprefixed.
--
-- Blank start, NOT a populated demo: unlike Talent, this slice seeds nothing. An opening is a commitment against a real
-- headcount plan and a candidate is a real person's application, so inventing either would put invented hiring in front
-- of an administrator. Live mode therefore starts empty and the page says so; sample mode keeps its generated picture.
--
-- Workforce planning and Performance (the other two slices of the same area store) stayed browser-local in this phase,
-- so nothing here references a plan row, and the approved-seats check read the plan figure the REQUEST carried.
-- SUPERSEDED by migration_hrms_planning.sql (phase 15): the plan now lives in hrms_planning_lines / _cells and the
-- check reads it from there. Still no foreign key from an opening to a plan line -- an opening names a department and a
-- location, and the plan is looked up by that pair, so a plan line can be added or removed without touching openings.
--
-- Run AFTER migration_hrms_core.sql (the employee / designation / department / location tables it references) -- it stops
-- with a clear message if the core migration has not been applied. Independent of the other phase migrations.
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
-- client_id NULL), RLS is ENABLED with NO policies, anon / authenticated lose their privileges, only the backend's service
-- role uses these tables.
--
-- Candidate data protection: a candidate row carries only what the hiring decision needs -- name, email, mobile, source,
-- experience, expected pay, notice. There is deliberately NO photo, date of birth, age or gender column: the dashboard
-- asks for date of birth and gender only at the moment a person becomes an employee, and those land on hrms_employees
-- through the existing lifecycle path, never here. A reject reason is a code from a fixed list about the role and the
-- process, so the trail can be reviewed without free text standing in for a protected characteristic.

-- ── Pre-check ───────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_recruitment.sql';
  END IF;
END $$;

-- ── Openings ──────────────────────────────────────────────────────────────────
-- band_min / band_max are annual CTC in whole rupees. `filled` counts the seats taken by a converted candidate and is
-- maintained by the service, never by the client.
CREATE TABLE IF NOT EXISTS public.hrms_recruitment_openings (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL,
  client_id         uuid,
  title             text NOT NULL,
  department_id     uuid,
  location_id       uuid,
  designation_id    uuid,
  headcount         integer NOT NULL DEFAULT 1,
  filled            integer NOT NULL DEFAULT 0,
  band_min          bigint NOT NULL DEFAULT 0,
  band_max          bigint NOT NULL DEFAULT 0,
  hiring_manager_id uuid REFERENCES public.hrms_employees(id) ON DELETE SET NULL,
  status            text NOT NULL DEFAULT 'draft',
  created_on        date NOT NULL,
  opened_on         date,
  closed_on         date,
  hold_reason       text NOT NULL DEFAULT '',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_rec_open_title_chk  CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
  CONSTRAINT hrms_rec_open_status_chk CHECK (status IN ('draft', 'pending_approval', 'open', 'on_hold', 'filled')),
  CONSTRAINT hrms_rec_open_head_chk   CHECK (headcount BETWEEN 1 AND 999),
  CONSTRAINT hrms_rec_open_filled_chk CHECK (filled >= 0 AND filled <= headcount),
  CONSTRAINT hrms_rec_open_band_chk   CHECK (band_min >= 0 AND band_max >= band_min)
);

-- ── Approval trail (append-only) ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_recruitment_approvals (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL,
  client_id  uuid,
  opening_id uuid NOT NULL REFERENCES public.hrms_recruitment_openings(id) ON DELETE CASCADE,
  decision   text NOT NULL,
  by_name    text NOT NULL DEFAULT '',
  on_date    date NOT NULL,
  note       text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_rec_appr_decision_chk CHECK (decision IN ('submitted', 'approved', 'rejected', 'held', 'resumed', 'filled'))
);

-- ── Candidates ────────────────────────────────────────────────────────────────
-- converted_employee_id has NO FK ON DELETE CASCADE on purpose: once a candidate has become an employee, the hiring
-- trail must survive that employee row being removed, so the link is SET NULL and the trail stays.
CREATE TABLE IF NOT EXISTS public.hrms_recruitment_candidates (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                uuid NOT NULL,
  client_id             uuid,
  opening_id            uuid NOT NULL REFERENCES public.hrms_recruitment_openings(id) ON DELETE CASCADE,
  name                  text NOT NULL,
  email                 text NOT NULL,
  mobile                text NOT NULL DEFAULT '',
  source                text NOT NULL,
  applied_on            date NOT NULL,
  experience_years      numeric(4,1) NOT NULL DEFAULT 0,
  expected_ctc          bigint NOT NULL DEFAULT 0,
  notice_days           integer NOT NULL DEFAULT 0,
  stage                 text NOT NULL DEFAULT 'applied',
  notes                 text NOT NULL DEFAULT '',
  reject_reason         text,
  converted_employee_id uuid REFERENCES public.hrms_employees(id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_rec_cand_name_chk   CHECK (char_length(btrim(name)) BETWEEN 1 AND 160),
  CONSTRAINT hrms_rec_cand_email_chk  CHECK (char_length(btrim(email)) BETWEEN 3 AND 254),
  CONSTRAINT hrms_rec_cand_source_chk CHECK (source IN ('referral', 'job_board', 'agency', 'campus', 'linkedin')),
  CONSTRAINT hrms_rec_cand_stage_chk  CHECK (stage IN ('applied', 'screen', 'interview', 'offer', 'hired', 'rejected')),
  CONSTRAINT hrms_rec_cand_exp_chk    CHECK (experience_years >= 0 AND experience_years <= 50),
  CONSTRAINT hrms_rec_cand_ctc_chk    CHECK (expected_ctc >= 0),
  CONSTRAINT hrms_rec_cand_notice_chk CHECK (notice_days BETWEEN 0 AND 180),
  CONSTRAINT hrms_rec_cand_reject_chk CHECK (reject_reason IS NULL OR reject_reason IN (
    'skills_gap', 'experience_gap', 'compensation', 'notice_period', 'withdrew', 'no_response', 'role_closed', 'failed_checks'
  ))
);

-- ── Stage history (append-only) ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_recruitment_stage_moves (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL,
  client_id    uuid,
  candidate_id uuid NOT NULL REFERENCES public.hrms_recruitment_candidates(id) ON DELETE CASCADE,
  from_stage   text,
  to_stage     text NOT NULL,
  on_date      date NOT NULL,
  by_name      text NOT NULL DEFAULT '',
  reason       text,
  note         text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_rec_move_from_chk CHECK (from_stage IS NULL OR from_stage IN ('applied', 'screen', 'interview', 'offer', 'hired', 'rejected')),
  CONSTRAINT hrms_rec_move_to_chk   CHECK (to_stage IN ('applied', 'screen', 'interview', 'offer', 'hired', 'rejected'))
);

-- ── Interview scorecards ──────────────────────────────────────────────────────
-- ratings is an array of { competency, rating, comment? }; the per-entry shape is checked in the service.
CREATE TABLE IF NOT EXISTS public.hrms_recruitment_scorecards (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL,
  client_id      uuid,
  candidate_id   uuid NOT NULL REFERENCES public.hrms_recruitment_candidates(id) ON DELETE CASCADE,
  round          text NOT NULL,
  interviewer_id uuid REFERENCES public.hrms_employees(id) ON DELETE SET NULL,
  on_date        date NOT NULL,
  ratings        jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary        text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_rec_score_round_chk   CHECK (char_length(btrim(round)) BETWEEN 1 AND 120),
  CONSTRAINT hrms_rec_score_ratings_chk CHECK (jsonb_typeof(ratings) = 'array')
);

-- ── Offers: one per candidate ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_recruitment_offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL,
  client_id    uuid,
  candidate_id uuid NOT NULL REFERENCES public.hrms_recruitment_candidates(id) ON DELETE CASCADE,
  ctc          bigint NOT NULL,
  joining_date date NOT NULL,
  structure_id uuid,
  status       text NOT NULL DEFAULT 'draft',
  extended_on  date,
  decided_on   date,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_rec_offer_status_chk CHECK (status IN ('draft', 'extended', 'accepted', 'declined')),
  CONSTRAINT hrms_rec_offer_ctc_chk    CHECK (ctc > 0)
);

-- ── Activity log ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_recruitment_log (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id    uuid NOT NULL,
  client_id uuid,
  at        timestamptz NOT NULL DEFAULT now(),
  by_name   text NOT NULL DEFAULT '',
  action    text NOT NULL,
  detail    text,
  CONSTRAINT hrms_rec_log_action_chk CHECK (char_length(action) BETWEEN 1 AND 120)
);

-- ── Indexes / uniques ────────────────────────────────────────────────────────
CREATE INDEX        IF NOT EXISTS hrms_rec_open_org_idx        ON public.hrms_recruitment_openings (org_id, created_at);
CREATE INDEX        IF NOT EXISTS hrms_rec_open_org_status_idx ON public.hrms_recruitment_openings (org_id, status);
CREATE INDEX        IF NOT EXISTS hrms_rec_appr_open_idx       ON public.hrms_recruitment_approvals (opening_id, on_date, created_at);
CREATE INDEX        IF NOT EXISTS hrms_rec_cand_org_idx        ON public.hrms_recruitment_candidates (org_id, created_at);
CREATE INDEX        IF NOT EXISTS hrms_rec_cand_open_idx       ON public.hrms_recruitment_candidates (opening_id);
-- One application per email per opening: the dashboard's "This email is already on this opening."
CREATE UNIQUE INDEX IF NOT EXISTS hrms_rec_cand_open_email_uq  ON public.hrms_recruitment_candidates (org_id, opening_id, lower(btrim(email)));
CREATE INDEX        IF NOT EXISTS hrms_rec_move_cand_idx       ON public.hrms_recruitment_stage_moves (candidate_id, on_date, created_at);
CREATE INDEX        IF NOT EXISTS hrms_rec_score_cand_idx      ON public.hrms_recruitment_scorecards (candidate_id, on_date, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_rec_offer_cand_uq       ON public.hrms_recruitment_offers (org_id, candidate_id);
CREATE INDEX        IF NOT EXISTS hrms_rec_log_org_at_idx      ON public.hrms_recruitment_log (org_id, at DESC);

-- ── Row-level security: on, no policies; only the service role reaches these tables ──
ALTER TABLE public.hrms_recruitment_openings    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_recruitment_approvals   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_recruitment_candidates  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_recruitment_stage_moves ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_recruitment_scorecards  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_recruitment_offers      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_recruitment_log         ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'hrms_recruitment_openings', 'hrms_recruitment_approvals', 'hrms_recruitment_candidates',
    'hrms_recruitment_stage_moves', 'hrms_recruitment_scorecards', 'hrms_recruitment_offers', 'hrms_recruitment_log'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON public.%I FROM anon', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE format('GRANT ALL ON public.%I TO service_role', t); END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

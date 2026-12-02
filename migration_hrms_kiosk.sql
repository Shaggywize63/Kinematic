-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS phase 19: SITE KIOSK on the server (the workforce area's fourth slice).
--
-- What this slice is: a shared tablet at a factory or warehouse gate. Nobody on the floor carries a phone, so a
-- person types their employee number and a PIN and punches IN or OUT. The rules never turn a real person away at the
-- gate: a doubtful punch is RECORDED AND FLAGGED for HR, and only an accidental double tap is ignored. Attendance is
-- what people are paid on, so a refused punch is a wage dispute; a flagged punch is a review.
--
-- NO BIOMETRICS ANYWHERE. The browser mock had a simulated "face match" step; nothing here captures, stores or
-- compares a face, a fingerprint or any other biometric, and there is no column one could go in. A kiosk identifies
-- a person by their employee number and a PIN they know.
--
-- TWO SECRETS LIVE HERE, AND NEITHER IS STORED. The browser prototype kept `pins: Record<id, string>` — every
-- worker's PIN in clear, in localStorage. That does not survive the move to a server:
--
--   * A PIN is stored as a SALTED SCRYPT HASH (`s1:<salt>:<hash>`), never as digits. A four-digit PIN is weak by
--     nature, which is exactly why the lockout below is load-bearing and why the hash is deliberately slow. No
--     endpoint returns a PIN, and nothing in this schema can hold one in clear — a CHECK enforces the `s1:` shape.
--   * A DEVICE TOKEN is stored as a SHA-256 hash of a long random token (`t1:<hex>`). The token itself is shown ONCE,
--     when the device is enrolled or rotated, and never again; `token_hint` keeps its last four characters so a
--     tablet can be identified in a list without revealing it.
--
-- THE LOCKOUT IS SERVER STATE, not the tablet's. Wrong-PIN tries and the lockout clock live on `hrms_kiosk_pins`, so
-- a worker cannot get more tries by restarting the app, and a stolen tablet cannot brute-force a PIN by looping.
--
-- THE PUNCH RULES ARE THE SERVER'S. Whether a punch is accepted, flagged or ignored as a double tap depends on the
-- person's roster, their shift window, the grace minutes and their own last counted punch — all of which the server
-- holds. A kiosk sends only "this employee number, this PIN, IN or OUT". It does not say what the result was, what
-- time it is, or whether the person was late, because a tablet at a gate is the one device in this system that is
-- physically out of our control.
--
-- A punch is stored as the IST date plus minute-of-day the rules reason in, alongside the true instant in `at`, so a
-- night shift that crosses midnight and a device with a wrong clock are both still accountable.
--
-- Blank start, NOT a populated demo: nothing is seeded except the RULES row, once, from the product's own defaults
-- (a 2-minute double-tap window, 3 PIN tries, a 15-minute lockout, 60 minutes early, 120 minutes late, 30 days of
-- retention), because the rules must exist before a punch can be judged. No device, no PIN and no punch is invented:
-- a punch is a claim about where a real person was at a real time, and inventing one would put invented attendance
-- into a payroll.
--
-- RETENTION IS REAL. `retention_days` is not decoration: punches older than it are purgeable, and the purge is a
-- plain idempotent delete the admin (or a cron) runs. The exceptions a punch raised are keyed, so a purge cannot
-- resurrect a resolved exception.
--
-- Run AFTER migration_hrms_core.sql (employees, locations) AND migration_hrms_time.sql (shifts, the weekly roster) --
-- the punch rules are meaningless without a shift window and a roster, and it stops with a clear message if either is
-- missing. Independent of the other phases.
--
-- Target: the Kinematic database (`kinematic` on RDS kinematic-mumbai-test; self-hosted Supabase stack on ECS).
-- NOT applied to the Tata database -- only run there if explicitly asked.
-- Apply with the one-off Fargate pattern in CLAUDE.md ("Running SQL / migrations").
--
-- ADDITIVE and IDEMPOTENT: every statement is IF NOT EXISTS or a guarded DO block.
--
-- Tenancy: exactly as the core migration. Every row carries org_id + client_id (HRMS only writes client_id NULL), RLS
-- is ENABLED with NO policies, anon / authenticated lose their privileges, only the backend's service role uses these.
-- ─────────────────────────────────────────────────────────────────────────────

-- ── Pre-check ───────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_kiosk.sql';
  END IF;
  IF to_regclass('public.hrms_locations') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql (locations) must be applied before migration_hrms_kiosk.sql';
  END IF;
  IF to_regclass('public.hrms_shifts') IS NULL OR to_regclass('public.hrms_roster') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_time.sql (shifts + roster) must be applied before migration_hrms_kiosk.sql';
  END IF;
END $$;

-- ── Rules: one row per org ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_kiosk_rules (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               uuid NOT NULL,
  client_id            uuid,
  duplicate_window_min integer NOT NULL DEFAULT 2,
  max_pin_tries        integer NOT NULL DEFAULT 3,
  lockout_min          integer NOT NULL DEFAULT 15,
  early_window_min     integer NOT NULL DEFAULT 60,
  late_window_min      integer NOT NULL DEFAULT 120,
  retention_days       integer NOT NULL DEFAULT 30,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_kr_dup_chk     CHECK (duplicate_window_min BETWEEN 1 AND 60),
  CONSTRAINT hrms_kr_tries_chk   CHECK (max_pin_tries BETWEEN 3 AND 10),
  CONSTRAINT hrms_kr_lock_chk    CHECK (lockout_min BETWEEN 1 AND 240),
  CONSTRAINT hrms_kr_early_chk   CHECK (early_window_min BETWEEN 0 AND 720),
  CONSTRAINT hrms_kr_late_chk    CHECK (late_window_min BETWEEN 0 AND 720),
  -- Attendance is a statutory record: a retention window shorter than a month would delete a pay period's evidence
  -- before the payslip it supports could be questioned.
  CONSTRAINT hrms_kr_retain_chk  CHECK (retention_days BETWEEN 30 AND 3650)
);

-- ── Devices: the tablets ──────────────────────────────────────────────────────
-- `token_hash` is SHA-256 of a long random token, prefixed `t1:`. The token is displayed ONCE at enrolment or
-- rotation and is not recoverable; `token_hint` is its last four characters, which is enough to tell two tablets
-- apart in a list and not enough to use.
--
-- A high-entropy random token does not need a slow hash (there is nothing to guess), which is why this is SHA-256
-- while a four-digit PIN below is scrypt.
--
-- `location_id` is what decides WHOSE punches this tablet may take: the people who work at that site. There is no
-- hard-coded site here (the browser prototype had one) -- a device without a location can take nobody's punch.
CREATE TABLE IF NOT EXISTS public.hrms_kiosk_devices (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  client_id       uuid,
  name            text NOT NULL,
  location_id     uuid REFERENCES public.hrms_locations(id) ON DELETE SET NULL,
  status          text NOT NULL DEFAULT 'active',
  token_hash      text,
  token_hint      text,
  token_issued_at timestamptz,
  token_issued_by text,
  last_seen_at    timestamptz,
  revoked_at      timestamptz,
  revoked_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_kd_name_chk   CHECK (char_length(name) BETWEEN 1 AND 120),
  CONSTRAINT hrms_kd_status_chk CHECK (status IN ('active', 'revoked')),
  -- Hashed, or absent. Never a token.
  CONSTRAINT hrms_kd_token_chk  CHECK (token_hash IS NULL OR token_hash LIKE 't1:%'),
  CONSTRAINT hrms_kd_hint_chk   CHECK (token_hint IS NULL OR char_length(token_hint) <= 8),
  CONSTRAINT hrms_kd_revoked_chk CHECK (status <> 'revoked' OR revoked_at IS NOT NULL)
);

-- ── PINs and the lockout: one row per employee ────────────────────────────────
-- `pin_hash` is scrypt, salted per employee, prefixed `s1:`. A CHECK refuses anything else, so a code path that
-- forgot to hash cannot write digits into this column.
--
-- `tries` and `locked_until` are SERVER state. Keeping them here rather than on the tablet is the whole defence of a
-- four-digit secret: a worker cannot reset their try count by restarting the app, and a stolen tablet cannot loop
-- through 10,000 PINs.
CREATE TABLE IF NOT EXISTS public.hrms_kiosk_pins (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL,
  client_id    uuid,
  employee_id  uuid NOT NULL REFERENCES public.hrms_employees(id) ON DELETE CASCADE,
  pin_hash     text NOT NULL,
  set_by       text NOT NULL DEFAULT '',
  set_at       timestamptz NOT NULL DEFAULT now(),
  must_change  boolean NOT NULL DEFAULT false,
  tries        integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_used_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_kp_hash_chk  CHECK (pin_hash LIKE 's1:%'),
  CONSTRAINT hrms_kp_tries_chk CHECK (tries >= 0)
);

-- ── Punches ───────────────────────────────────────────────────────────────────
-- `punch_date` + `minute` are the IST day and minute-of-day the rules reason in (see services/hrms/kiosk/engine.ts);
-- `at` is the true instant the server recorded it. Both are kept: the rules need the first, and an argument about a
-- tablet with a wrong clock needs the second.
--
-- `shift_date` is which day's shift the punch was matched to, which is not always `punch_date` -- a night shift that
-- starts at 22:00 and ends at 06:00 puts the OUT on the next calendar day.
--
-- `result` and `flags` are the SERVER's verdict. A kiosk never sends them: a tablet that could declare its own punch
-- accepted could declare an absent person present.
--
-- ON DELETE SET NULL for the device, because retiring a tablet must not delete the attendance taken on it.
CREATE TABLE IF NOT EXISTS public.hrms_kiosk_punches (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  employee_id uuid NOT NULL REFERENCES public.hrms_employees(id) ON DELETE CASCADE,
  device_id   uuid REFERENCES public.hrms_kiosk_devices(id) ON DELETE SET NULL,
  punch_date  date NOT NULL,
  minute      integer NOT NULL,
  at          timestamptz NOT NULL DEFAULT now(),
  direction   text NOT NULL,
  result      text NOT NULL,
  flags       jsonb NOT NULL DEFAULT '[]'::jsonb,
  source      text NOT NULL DEFAULT 'kiosk',
  shift_date  date,
  late_by     integer,
  note        text,
  by_name     text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_kpu_minute_chk CHECK (minute BETWEEN 0 AND 1439),
  CONSTRAINT hrms_kpu_dir_chk    CHECK (direction IN ('in', 'out')),
  CONSTRAINT hrms_kpu_result_chk CHECK (result IN ('accepted', 'flagged', 'ignored')),
  CONSTRAINT hrms_kpu_source_chk CHECK (source IN ('kiosk', 'correction')),
  CONSTRAINT hrms_kpu_flags_chk  CHECK (jsonb_typeof(flags) = 'array'),
  CONSTRAINT hrms_kpu_late_chk   CHECK (late_by IS NULL OR late_by >= 0),
  CONSTRAINT hrms_kpu_note_chk   CHECK (note IS NULL OR char_length(note) <= 1000),
  -- A hand-made correction says who made it; a kiosk punch does not need a human's name.
  CONSTRAINT hrms_kpu_corr_chk   CHECK (source <> 'correction' OR by_name IS NOT NULL)
);

-- ── Exceptions: what HR has to look at ────────────────────────────────────────
-- `key` is a dedupe key, UNIQUE per org, so a sweep run twice (or a page refreshed twice) never raises the same
-- thing again. Resolving an exception keeps it: a resolved row is the record that someone looked.
CREATE TABLE IF NOT EXISTS public.hrms_kiosk_exceptions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL,
  client_id    uuid,
  key          text NOT NULL,
  kind         text NOT NULL,
  employee_id  uuid NOT NULL REFERENCES public.hrms_employees(id) ON DELETE CASCADE,
  exc_date     date NOT NULL,
  detail       text NOT NULL,
  punch_id     uuid REFERENCES public.hrms_kiosk_punches(id) ON DELETE SET NULL,
  status       text NOT NULL DEFAULT 'open',
  resolved_by  text,
  resolved_on  date,
  resolution   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_ke_kind_chk   CHECK (kind IN ('double_in', 'out_without_in', 'outside_shift', 'weekly_off', 'missing_out')),
  CONSTRAINT hrms_ke_status_chk CHECK (status IN ('open', 'resolved')),
  CONSTRAINT hrms_ke_key_chk    CHECK (char_length(key) BETWEEN 1 AND 200),
  CONSTRAINT hrms_ke_detail_chk CHECK (char_length(detail) BETWEEN 1 AND 1000),
  -- A resolved exception names who resolved it, when, and what they decided.
  CONSTRAINT hrms_ke_res_chk    CHECK (
    status = 'open'
    OR (resolved_by IS NOT NULL AND resolved_on IS NOT NULL AND resolution IS NOT NULL AND char_length(resolution) BETWEEN 1 AND 1000)
  )
);

-- ── Activity log: the admin actions on a security surface ─────────────────────
-- Enrolling a tablet, rotating its token, revoking it, setting or clearing a PIN, unlocking a person, correcting a
-- punch and purging old punches are all administrative acts on attendance and on credentials. They are logged.
CREATE TABLE IF NOT EXISTS public.hrms_kiosk_log (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id    uuid NOT NULL,
  client_id uuid,
  at        timestamptz NOT NULL DEFAULT now(),
  by_name   text NOT NULL DEFAULT '',
  action    text NOT NULL,
  detail    text,
  CONSTRAINT hrms_kl_action_chk CHECK (char_length(action) BETWEEN 1 AND 120),
  CONSTRAINT hrms_kl_detail_chk CHECK (detail IS NULL OR char_length(detail) <= 2000)
);

-- ── Indexes / uniques ────────────────────────────────────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS hrms_kr_org_uq        ON public.hrms_kiosk_rules (org_id);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_kp_emp_uq        ON public.hrms_kiosk_pins (org_id, employee_id);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_ke_org_key_uq    ON public.hrms_kiosk_exceptions (org_id, key);
-- A device token must identify exactly one tablet.
CREATE UNIQUE INDEX IF NOT EXISTS hrms_kd_token_uq      ON public.hrms_kiosk_devices (token_hash) WHERE token_hash IS NOT NULL;
CREATE INDEX        IF NOT EXISTS hrms_kd_org_idx       ON public.hrms_kiosk_devices (org_id, status);
-- The punch rules always ask for one person's recent punches, newest last.
CREATE INDEX        IF NOT EXISTS hrms_kpu_emp_idx      ON public.hrms_kiosk_punches (org_id, employee_id, punch_date DESC, minute DESC);
CREATE INDEX        IF NOT EXISTS hrms_kpu_date_idx     ON public.hrms_kiosk_punches (org_id, punch_date DESC);
CREATE INDEX        IF NOT EXISTS hrms_kpu_device_idx   ON public.hrms_kiosk_punches (device_id) WHERE device_id IS NOT NULL;
CREATE INDEX        IF NOT EXISTS hrms_ke_open_idx      ON public.hrms_kiosk_exceptions (org_id, status, exc_date DESC);
CREATE INDEX        IF NOT EXISTS hrms_kl_org_at_idx    ON public.hrms_kiosk_log (org_id, at DESC);

-- ── Row-level security: on, no policies; only the service role reaches these tables ──
ALTER TABLE public.hrms_kiosk_rules      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_kiosk_devices    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_kiosk_pins       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_kiosk_punches    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_kiosk_exceptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_kiosk_log        ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hrms_kiosk_rules', 'hrms_kiosk_devices', 'hrms_kiosk_pins', 'hrms_kiosk_punches', 'hrms_kiosk_exceptions', 'hrms_kiosk_log'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON public.%I FROM anon', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE format('GRANT ALL ON public.%I TO service_role', t); END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

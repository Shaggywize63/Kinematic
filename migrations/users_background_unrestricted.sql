-- Does this rep's phone let Kinematic run unrestricted in the background?
--
-- Phones kill a background location service unless the app is exempt from
-- battery optimisation, and that is the single biggest cause of holes in the GPS
-- trail: measured over 91 KOF shifts (8-16 Dec 2026), vivo on Android 11 lost
-- 25% of its consecutive-fix gaps to silences over 15 minutes, against 1% for a
-- samsung on Android 9. The app already reads the setting (MainActivity's
-- maybeAskToRunInBackground prompts when it is off) but never reported it, so
-- "this rep's phone is restricted" could only ever be INFERRED from gap
-- statistics after the fact. These columns record it.
--
--   background_unrestricted  - Android: PowerManager.isIgnoringBatteryOptimizations;
--                              iOS: backgroundRefreshStatus == .available.
--                              NULL = never reported (old build, or the phone has
--                              not been opened since this shipped).
--   ..._updated_at           - when the value last CHANGED, mirroring
--                              location_status_updated_at, so the dashboard can say
--                              "restricted since 09:42" rather than just "restricted".
--
-- The shared backend writes these from PATCH /api/v1/users/location-status, so the
-- columns MUST exist in every project the code serves (default + kinematic, and any
-- future one). Nullable with no default = zero behaviour change for existing rows.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS background_unrestricted boolean;
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS background_unrestricted_updated_at timestamptz;

COMMENT ON COLUMN public.users.background_unrestricted IS
  'Device reports it may run unrestricted in the background: Android isIgnoringBatteryOptimizations, iOS backgroundRefreshStatus == available. NULL = never reported (old build or phone not opened since).';
COMMENT ON COLUMN public.users.background_unrestricted_updated_at IS
  'When background_unrestricted last CHANGED, mirroring location_status_updated_at, so the dashboard can say "restricted since".';

-- PostgREST caches the schema.
NOTIFY pgrst, 'reload schema';

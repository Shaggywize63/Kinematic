-- GPS and time on the odometer photos — "GPS photos for daily travel verification
-- with opening and closing kms" (client feedback item 5).
--
-- A photo of an odometer proves the reading. It does not prove WHERE or WHEN it was
-- taken, which is what makes a day's travel verifiable: a start reading photographed
-- at home at 9am and an end reading photographed at the last dealer at 6pm tell a
-- story that two bare numbers do not.
--
-- The app sends the device's fix at the moment each photo is taken; these columns
-- hold it beside the photo that was taken there.
--
--   odometer_start_lat / _lng   where the morning reading was photographed
--   odometer_start_at           when it was photographed (device clock, UTC)
--   odometer_end_lat / _lng     where the evening reading was photographed
--   odometer_end_at             when it was photographed
--
-- Additive and nullable, like migrations/expense_odometer.sql. A client that sends
-- no coordinates, and a database that has not run this, both behave exactly as
-- before: the trip is recorded without a location rather than refused.
--
-- Apply with:  npm run db:migrate migrations/expense_odometer_gps.sql

ALTER TABLE public.expense_claim_items
  ADD COLUMN IF NOT EXISTS odometer_start_lat double precision,
  ADD COLUMN IF NOT EXISTS odometer_start_lng double precision,
  ADD COLUMN IF NOT EXISTS odometer_start_at  timestamptz,
  ADD COLUMN IF NOT EXISTS odometer_end_lat   double precision,
  ADD COLUMN IF NOT EXISTS odometer_end_lng   double precision,
  ADD COLUMN IF NOT EXISTS odometer_end_at    timestamptz;

-- A coordinate outside the globe is a bug, not a place. NOT VALID so it never blocks
-- the migration; enforced for every new / updated row.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expense_items_odometer_gps_chk') THEN
    ALTER TABLE public.expense_claim_items
      ADD CONSTRAINT expense_items_odometer_gps_chk
      CHECK (
        (odometer_start_lat IS NULL OR odometer_start_lat BETWEEN -90  AND 90)
        AND (odometer_start_lng IS NULL OR odometer_start_lng BETWEEN -180 AND 180)
        AND (odometer_end_lat   IS NULL OR odometer_end_lat   BETWEEN -90  AND 90)
        AND (odometer_end_lng   IS NULL OR odometer_end_lng   BETWEEN -180 AND 180)
      ) NOT VALID;
  END IF;
END $$;

-- Make PostgREST pick up the new columns straight away.
NOTIFY pgrst, 'reload schema';

-- crm_send_reminders(): stop the daily "Task overdue: …" push for tasks that are already completed.
--
-- The task-overdue block picked tasks by STATUS alone (status IN ('planned','in_progress')). A task can be
-- completed with `completed_at` stamped while its status is left at 'planned' (the rest of the app, e.g. My Tasks
-- and the activities "completed" view, treats completed_at as the source of truth). Those tasks were re-announced
-- every morning at 09:30 IST, forever, to someone whose task list showed nothing overdue.
--
-- The function lives only in the database (not in this repo), so this patches the one predicate in place rather
-- than restating the whole body: it reads the current definition, adds `AND a.completed_at IS NULL` after the task
-- status filter, and re-creates it. Idempotent (no-op once applied); fails loudly if the anchor line has changed.
-- Safe for both tenants (database `kinematic` and `tata`). Run with psql -1, then NOTIFY pgrst, 'reload schema'.

DO $$
DECLARE
  def    text := pg_get_functiondef('public.crm_send_reminders()'::regprocedure);
  anchor text := 'AND a.status IN (''planned'', ''in_progress'')';
BEGIN
  IF position('a.completed_at IS NULL' IN def) > 0 THEN
    RAISE NOTICE 'crm_send_reminders already skips completed tasks — nothing to do';
    RETURN;
  END IF;
  IF position(anchor IN def) = 0 THEN
    RAISE EXCEPTION 'crm_send_reminders: task status filter not found; definition changed, patch by hand';
  END IF;
  EXECUTE replace(def, anchor, anchor || E'\n       AND a.completed_at IS NULL');
END
$$;

-- Lock down public.profiles_tier_backup_20260918.
--
-- Found 2026-12-10 (read-only catalog audit): this one-off backup table was
-- created in the public schema with ROW LEVEL SECURITY OFF and the default
-- Supabase grants, so the anon key alone could SELECT every row (user id +
-- subscription tier for the whole user base) and INSERT / UPDATE / DELETE it
-- through PostgREST:
--
--   relrowsecurity = false, has_table_privilege('anon', ..., 'SELECT') = true
--
-- Nothing in the app reads it (grep: no client or edge-function reference).
-- This migration does NOT drop it or touch its rows -- it only closes the
-- door. Dropping the table is Edward's call once nobody needs the backup.
--
-- Idempotent: ENABLE RLS and REVOKE are no-ops when already applied.
-- Rollback: ALTER TABLE ... DISABLE ROW LEVEL SECURITY; GRANT ... (not advised).

DO $$
BEGIN
  IF to_regclass('public.profiles_tier_backup_20260918') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.profiles_tier_backup_20260918 ENABLE ROW LEVEL SECURITY';
    EXECUTE 'REVOKE ALL ON TABLE public.profiles_tier_backup_20260918 FROM anon, authenticated, PUBLIC';
  END IF;
END
$$;

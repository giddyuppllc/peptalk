-- profiles: close the two remaining client-writable server-owned columns.
--
-- 1. INSERT path for the tier mirror. profiles_protect_tier (BEFORE UPDATE)
--    reverts subscription_tier / is_pro / is_plus for non-privileged callers,
--    but nothing guards INSERT, and the "Own profile insert" policy lets an
--    authenticated user insert their own row with any column values. Today
--    handle_new_user always creates the row first, so a client INSERT hits the
--    primary key -- but that is luck, not a control: any path that leaves a
--    user without a profiles row (a failed trigger, a future cleanup) lets
--    them insert subscription_tier = 'pro'. Anything still reading the mirror
--    would honour it. A BEFORE INSERT guard pins the three columns to their
--    column defaults ('free' / false / false) for non-privileged inserts.
--    handle_new_user never sets them, so its rows are unchanged.
--
-- 2. welcome_email_sent_at. send-welcome-email claims the send by flipping
--    this column from NULL (service role). The column is client-writable, so
--    a user could reset it to NULL and call the function in a loop -- one
--    PepTalk-branded email per call, to an address that (with email
--    auto-confirm on) the caller never had to prove they own. It is now
--    reverted for non-privileged UPDATEs like the tier columns; the client
--    never writes it (grep: src/, app/).
--
-- Same privileged test as the existing trigger. No rows are changed.
-- Idempotent (CREATE OR REPLACE + DROP TRIGGER IF EXISTS).
-- Rollback: DROP TRIGGER profiles_guard_insert ON public.profiles;
--           re-run 20260629000002_fix_profiles_protect_trigger.sql.

CREATE OR REPLACE FUNCTION public.profiles_protect_tier_columns()
RETURNS TRIGGER AS $$
DECLARE
  is_privileged BOOLEAN;
BEGIN
  is_privileged :=
       coalesce(auth.role(), '') = 'service_role'
    OR session_user IN ('postgres', 'supabase_admin');

  IF is_privileged THEN
    RETURN NEW;
  END IF;

  NEW.subscription_tier := OLD.subscription_tier;
  NEW.is_pro := OLD.is_pro;
  NEW.is_plus := OLD.is_plus;
  NEW.welcome_email_sent_at := OLD.welcome_email_sent_at;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION public.profiles_guard_insert()
RETURNS TRIGGER AS $$
BEGIN
  IF coalesce(auth.role(), '') = 'service_role'
     OR session_user IN ('postgres', 'supabase_admin') THEN
    RETURN NEW;
  END IF;

  NEW.subscription_tier := 'free';
  NEW.is_pro := false;
  NEW.is_plus := false;
  NEW.welcome_email_sent_at := NULL;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS profiles_guard_insert ON public.profiles;
CREATE TRIGGER profiles_guard_insert
  BEFORE INSERT ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.profiles_guard_insert();

-- Anonymous community posts/comments: close the base-table side door.
--
-- 20260628000003_anon_author_privacy.sql masked user_id in the
-- community_posts_feed / community_comments_feed views, but left the BASE
-- tables readable with the original "Anyone can read non-deleted ..." policy
-- (roles = {public}, so the bare anon key too) and the default full grants.
-- Verified 2026-12-10 on the live catalog:
--
--   GET /rest/v1/community_posts?is_anonymous=eq.true&select=user_id,body
--
-- returns the real author of every anonymous post to anyone holding the anon
-- key, and public_profiles maps that id to a username. Realtime
-- postgres_changes payloads on the base tables carry user_id the same way
-- (the client scrubs it AFTER it is already on the wire).
--
-- A second leak: the comment-notification trigger stores actor_id =
-- commenter even when the comment is anonymous, so the post author's push /
-- in-app notification names the anonymous commenter.
--
-- Fix (schema/privileges only -- no rows are changed):
--   1. Base tables: anon loses all access; authenticated keeps SELECT on every
--      column EXCEPT user_id, and loses INSERT/UPDATE/DELETE. Every write
--      already goes through the community-* edge functions (service role) --
--      the client has no direct base-table write (grep: src/, app/). Direct
--      PATCH through PostgREST bypassed those functions' validation (R2 URL
--      allowlist, length caps, rate limits) on the caller's own rows.
--      Realtime honours column privileges (realtime.apply_rls checks
--      has_column_privilege), so live payloads stop carrying user_id too.
--   2. The two feed views can no longer read user_id as the caller, so they
--      run as their owner (security_invoker = off) and re-apply the exact
--      base-table SELECT policy in their WHERE clause. security_barrier keeps
--      caller filters from being pushed beneath it. The views are made
--      read-only for clients (a non-invoker auto-updatable view would
--      otherwise let a caller UPDATE through it as the owner).
--   3. community_dispatch_comment_notifications writes actor_id = NULL for an
--      anonymous comment. The client and community-push-fanout already render
--      a NULL actor as "Someone".
--
-- NOTE for future migrations: a column ADDED to community_posts or
-- community_comments is NOT readable by authenticated until it is granted
-- explicitly (GRANT SELECT (col) ...), because SELECT is now column-level.
--
-- Idempotent: every statement can be re-run.

-- ── 1. Base-table privileges ────────────────────────────────────────────────
REVOKE ALL ON TABLE public.community_posts    FROM anon, PUBLIC;
REVOKE ALL ON TABLE public.community_comments FROM anon, PUBLIC;
REVOKE ALL ON TABLE public.community_posts    FROM authenticated;
REVOKE ALL ON TABLE public.community_comments FROM authenticated;

DO $$
DECLARE
  t text;
  cols text;
BEGIN
  FOREACH t IN ARRAY ARRAY['community_posts', 'community_comments'] LOOP
    SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
      INTO cols
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = t
       AND column_name <> 'user_id';
    EXECUTE format('GRANT SELECT (%s) ON TABLE public.%I TO authenticated', cols, t);
  END LOOP;
END
$$;

-- ── 2. Feed views: owner-run, same visibility as the base-table policy ──────
CREATE OR REPLACE VIEW public.community_posts_feed AS
SELECT
  id,
  CASE
    WHEN is_anonymous AND user_id <> auth.uid() THEN NULL
    ELSE user_id
  END AS user_id,
  topic_slug,
  title,
  body,
  reaction_count,
  comment_count,
  is_deleted,
  is_anonymous,
  image_urls,
  last_edited_at,
  moderation_status,
  created_at,
  updated_at
FROM public.community_posts
-- Verbatim copy of policy "Anyone can read non-deleted posts".
WHERE (is_deleted = false)
  AND ((moderation_status <> 'pending'::text)
       OR (image_urls IS NULL)
       OR (array_length(image_urls, 1) IS NULL)
       OR (auth.uid() = user_id));

CREATE OR REPLACE VIEW public.community_comments_feed AS
SELECT
  id,
  post_id,
  CASE
    WHEN is_anonymous AND user_id <> auth.uid() THEN NULL
    ELSE user_id
  END AS user_id,
  parent_comment_id,
  body,
  reaction_count,
  is_deleted,
  is_anonymous,
  image_urls,
  last_edited_at,
  moderation_status,
  created_at
FROM public.community_comments
-- Verbatim copy of policy "Anyone can read non-deleted comments".
WHERE (is_deleted = false)
  AND ((moderation_status <> 'pending'::text)
       OR (image_urls IS NULL)
       OR (array_length(image_urls, 1) IS NULL)
       OR (auth.uid() = user_id));

ALTER VIEW public.community_posts_feed    SET (security_invoker = false, security_barrier = true);
ALTER VIEW public.community_comments_feed SET (security_invoker = false, security_barrier = true);

REVOKE ALL ON public.community_posts_feed    FROM anon, authenticated, PUBLIC;
REVOKE ALL ON public.community_comments_feed FROM anon, authenticated, PUBLIC;
GRANT SELECT ON public.community_posts_feed    TO authenticated;
GRANT SELECT ON public.community_comments_feed TO authenticated;

COMMENT ON VIEW public.community_posts_feed IS
  'Read surface for the community feed/detail. Runs as owner (base table '
  'user_id is not client-readable) and re-applies the base SELECT policy in '
  'WHERE; user_id masked to NULL for other users'' anonymous rows. Read-only.';
COMMENT ON VIEW public.community_comments_feed IS
  'Read surface for comment threads. Runs as owner and re-applies the base '
  'SELECT policy in WHERE; user_id masked for other users'' anonymous rows. '
  'Read-only.';

-- ── 3. Reply notifications never name an anonymous commenter ───────────────
CREATE OR REPLACE FUNCTION public.community_dispatch_comment_notifications()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  post_author UUID;
  parent_author UUID;
  actor UUID;
BEGIN
  IF NEW.is_deleted THEN RETURN NEW; END IF;

  actor := CASE WHEN NEW.is_anonymous THEN NULL ELSE NEW.user_id END;

  SELECT user_id INTO post_author FROM public.community_posts WHERE id = NEW.post_id;
  IF post_author IS NOT NULL AND post_author <> NEW.user_id THEN
    INSERT INTO public.community_notifications (user_id, kind, post_id, comment_id, actor_id)
    VALUES (post_author, 'reply_to_post', NEW.post_id, NEW.id, actor);
  END IF;

  IF NEW.parent_comment_id IS NOT NULL THEN
    SELECT user_id INTO parent_author FROM public.community_comments WHERE id = NEW.parent_comment_id;
    IF parent_author IS NOT NULL
       AND parent_author <> NEW.user_id
       AND parent_author <> COALESCE(post_author, '00000000-0000-0000-0000-000000000000'::uuid) THEN
      INSERT INTO public.community_notifications (user_id, kind, post_id, comment_id, actor_id)
      VALUES (parent_author, 'reply_to_comment', NEW.post_id, NEW.id, actor);
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

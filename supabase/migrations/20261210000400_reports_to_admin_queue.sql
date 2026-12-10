-- Reports go to the admin queue; nothing is auto-deleted by report volume.
--
-- Before: trigger community_auto_moderate_trigger (AFTER INSERT on
-- community_reports) soft-deleted any post or comment the moment 3 DISTINCT
-- members had a pending report against it. With sign-ups that need no proof
-- of email, three throwaway accounts could delete anyone's post.
--
-- After (Edward, 2026-12-10):
--   * the trigger is dropped -- a report only creates a pending row, which the
--     admin queue (community-moderate action 'list') shows with a per-target
--     count of distinct reporters. An admin dismisses or deletes.
--   * the member who filed a report no longer sees that post / comment
--     (community_posts_feed / community_comments_feed exclude targets the
--     caller reported). Everyone else still sees it until an admin acts.
--   * the design's existing 'pending' moderation_status is NOT reused: it
--     hides image posts from everyone, which is not what Edward asked for.
--
-- The trigger FUNCTION is left in place (unused) so rollback is one line:
--   CREATE TRIGGER community_auto_moderate_trigger AFTER INSERT ON
--   public.community_reports FOR EACH ROW EXECUTE FUNCTION
--   public.community_auto_moderate();
--
-- Schema only; no rows changed. Idempotent. Requires 20261210000100.

DROP TRIGGER IF EXISTS community_auto_moderate_trigger ON public.community_reports;

CREATE INDEX IF NOT EXISTS community_reports_reporter_post_idx
  ON public.community_reports (reporter_id, post_id);
CREATE INDEX IF NOT EXISTS community_reports_reporter_comment_idx
  ON public.community_reports (reporter_id, comment_id);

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
       OR (auth.uid() = user_id))
  -- Hidden from the member who reported it (any report status).
  AND NOT EXISTS (
    SELECT 1 FROM public.community_reports r
     WHERE r.post_id = community_posts.id
       AND r.reporter_id = auth.uid()
  );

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
       OR (auth.uid() = user_id))
  -- Hidden from the member who reported it (any report status).
  AND NOT EXISTS (
    SELECT 1 FROM public.community_reports r
     WHERE r.comment_id = community_comments.id
       AND r.reporter_id = auth.uid()
  );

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


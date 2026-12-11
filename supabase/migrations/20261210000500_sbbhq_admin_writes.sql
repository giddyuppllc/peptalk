-- SBB HQ admin writes: idempotency + audit (2026-12-10).
--
-- The SBB HQ command center can now change PepTalk through the
-- sbbhq-federation function's /admin/* routes (HMAC-signed, body included in
-- the signature). Every write carries an Idempotency-Key and an X-SBBHQ-Actor.
--
--   sbbhq_admin_requests -- one row per Idempotency-Key. Claimed
--       ('in_progress') before the write runs; 'done' with the stored answer
--       after. The same key + same body answers the stored result again; the
--       same key + a different body is refused (409). A write that fails
--       (e.g. Square refused a refund) deletes its claim: nothing is recorded.
--   sbbhq_admin_audit -- exactly one row per completed write: actor, key,
--       action, target, before, after.
--   sbbhq_admin_apply() -- the database half of every write, in ONE
--       transaction: the change itself (comp, hide/restore post, setting,
--       subscription revoke), the audit row and the stored answer. Writes whose
--       real change happens elsewhere (Square, Supabase Auth) pass their
--       before/after in and only get the audit + answer here.
--
-- Service-role only: RLS on with NO policies, no grants to anon/authenticated,
-- the function executable by service_role only.
--
-- Schema-additive; no existing rows are changed by this migration. Idempotent.
-- Rollback:
--   DROP FUNCTION IF EXISTS public.sbbhq_admin_apply(text, text, text, jsonb);
--   DROP TABLE IF EXISTS public.sbbhq_admin_audit;
--   DROP TABLE IF EXISTS public.sbbhq_admin_requests;

CREATE TABLE IF NOT EXISTS public.sbbhq_admin_requests (
  idempotency_key text PRIMARY KEY
                  CHECK (length(idempotency_key) BETWEEN 1 AND 100),
  route           text NOT NULL,
  body_sha256     text NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  actor           text NOT NULL CHECK (length(actor) BETWEEN 3 AND 254),
  status          text NOT NULL DEFAULT 'in_progress'
                  CHECK (status IN ('in_progress', 'done')),
  response_status integer,
  response        jsonb,
  claimed_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz
);
ALTER TABLE public.sbbhq_admin_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sbbhq_admin_requests FROM anon, authenticated, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sbbhq_admin_requests TO service_role;

CREATE TABLE IF NOT EXISTS public.sbbhq_admin_audit (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at      timestamptz NOT NULL DEFAULT now(),
  actor           text NOT NULL,
  -- One audit row per write.
  idempotency_key text NOT NULL UNIQUE,
  action          text NOT NULL,
  target_type     text NOT NULL,
  target_id       text NOT NULL,
  before          jsonb,
  after           jsonb,
  detail          jsonb
);
CREATE INDEX IF NOT EXISTS sbbhq_admin_audit_target_idx
  ON public.sbbhq_admin_audit (target_type, target_id, created_at DESC);
ALTER TABLE public.sbbhq_admin_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sbbhq_admin_audit FROM anon, authenticated, PUBLIC;
GRANT SELECT ON TABLE public.sbbhq_admin_audit TO service_role;

-- Errors raised here start with "sbbhq:<code>" so the function can answer
-- the right HTTP status (not_found → 404, anything else → 500).
CREATE OR REPLACE FUNCTION public.sbbhq_admin_apply(
  p_key    text,
  p_action text,
  p_target text,
  p_args   jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r          public.sbbhq_admin_requests%ROWTYPE;
  v_uid      uuid;
  v_post     uuid;
  v_before   jsonb;
  v_after    jsonb;
  v_ids      uuid[];
  v_pending  integer;
  v_resp     jsonb;
  v_item     jsonb;
BEGIN
  SELECT * INTO r FROM public.sbbhq_admin_requests
   WHERE idempotency_key = p_key FOR UPDATE;
  IF NOT FOUND OR r.status <> 'in_progress' THEN
    RAISE EXCEPTION 'sbbhq:claim_missing';
  END IF;
  p_args := coalesce(p_args, '{}'::jsonb);

  CASE p_action

  -- Comp: grant a tier until a date. One row per member, product 'sbbhq_comp'
  -- (the same shape admin_set_user_tier / the goodwill grants use: an active
  -- subscriptions row with a real expiry, no Square subscription id).
  WHEN 'member.comp.set' THEN
    v_uid := p_target::uuid;
    PERFORM 1 FROM auth.users WHERE id = v_uid;
    IF NOT FOUND THEN RAISE EXCEPTION 'sbbhq:not_found'; END IF;
    SELECT jsonb_build_object('tier', tier, 'isActive', is_active, 'expiresAt', expires_at)
      INTO v_before
      FROM public.subscriptions WHERE user_id = v_uid AND product_id = 'sbbhq_comp';
    INSERT INTO public.subscriptions
      (user_id, product_id, tier, platform, is_active, expires_at, last_validated_at)
    VALUES
      (v_uid, 'sbbhq_comp', p_args->>'tier', 'web', true, (p_args->>'until')::timestamptz, now())
    ON CONFLICT (user_id, product_id)
    DO UPDATE SET tier = EXCLUDED.tier,
                  is_active = true,
                  expires_at = EXCLUDED.expires_at,
                  last_validated_at = now();
    SELECT jsonb_build_object('tier', tier, 'isActive', is_active, 'expiresAt', expires_at)
      INTO v_after
      FROM public.subscriptions WHERE user_id = v_uid AND product_id = 'sbbhq_comp';

  WHEN 'member.comp.remove' THEN
    v_uid := p_target::uuid;
    SELECT jsonb_build_object('tier', tier, 'isActive', is_active, 'expiresAt', expires_at)
      INTO v_before
      FROM public.subscriptions
     WHERE user_id = v_uid AND product_id = 'sbbhq_comp' AND is_active = true
     FOR UPDATE;
    IF v_before IS NULL THEN RAISE EXCEPTION 'sbbhq:not_found'; END IF;
    UPDATE public.subscriptions
       SET is_active = false, expires_at = now(), last_validated_at = now()
     WHERE user_id = v_uid AND product_id = 'sbbhq_comp';
    SELECT jsonb_build_object('tier', tier, 'isActive', is_active, 'expiresAt', expires_at)
      INTO v_after
      FROM public.subscriptions WHERE user_id = v_uid AND product_id = 'sbbhq_comp';

  -- Hide = the same soft delete the in-app admin queue uses (is_deleted), and
  -- the pending reports against the post are marked actioned. Restore clears
  -- is_deleted; report history is left as it is.
  WHEN 'post.hide', 'post.restore' THEN
    v_post := p_target::uuid;
    SELECT count(*) INTO v_pending FROM public.community_reports
     WHERE post_id = v_post AND status = 'pending';
    SELECT jsonb_build_object('isDeleted', is_deleted, 'pendingReports', v_pending)
      INTO v_before
      FROM public.community_posts WHERE id = v_post FOR UPDATE;
    IF v_before IS NULL THEN RAISE EXCEPTION 'sbbhq:not_found'; END IF;
    IF p_action = 'post.hide' THEN
      UPDATE public.community_posts SET is_deleted = true, updated_at = now() WHERE id = v_post;
      UPDATE public.community_reports
         SET status = 'actioned', resolved_at = now()
       WHERE post_id = v_post AND status = 'pending';
    ELSE
      UPDATE public.community_posts SET is_deleted = false, updated_at = now() WHERE id = v_post;
    END IF;
    SELECT count(*) INTO v_pending FROM public.community_reports
     WHERE post_id = v_post AND status = 'pending';
    SELECT jsonb_build_object('isDeleted', is_deleted, 'pendingReports', v_pending)
      INTO v_after
      FROM public.community_posts WHERE id = v_post;

  -- Existing settings only: ai_policy_settings.approved_rx_label_info per
  -- platform. p_args.changes = [{ "platform": "ios", "value": true }, ...]
  WHEN 'settings.update' THEN
    v_before := '{}'::jsonb;
    v_after := '{}'::jsonb;
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_args->'changes') LOOP
      IF (v_item->>'platform') NOT IN ('ios', 'android', 'web')
         OR jsonb_typeof(v_item->'value') <> 'boolean' THEN
        RAISE EXCEPTION 'sbbhq:bad_setting';
      END IF;
      v_before := v_before || jsonb_build_object(
        'aimee.approvedRxLabelInfo.' || (v_item->>'platform'),
        (SELECT approved_rx_label_info FROM public.ai_policy_settings
          WHERE platform = v_item->>'platform' FOR UPDATE));
      INSERT INTO public.ai_policy_settings (platform, approved_rx_label_info, updated_by, updated_at)
      VALUES (v_item->>'platform', (v_item->>'value')::boolean, 'sbbhq:' || r.actor, now())
      ON CONFLICT (platform) DO UPDATE
        SET approved_rx_label_info = EXCLUDED.approved_rx_label_info,
            updated_by = EXCLUDED.updated_by,
            updated_at = now();
      v_after := v_after || jsonb_build_object(
        'aimee.approvedRxLabelInfo.' || (v_item->>'platform'),
        (v_item->>'value')::boolean);
    END LOOP;

  -- Square has already cancelled (the function calls Square first). Records
  -- the rows; for "now", also ends access on the rows Square confirmed.
  -- p_args.rowIds = rows sent to Square, p_args.revokeRowIds = rows to end now.
  WHEN 'subscription.cancel' THEN
    v_uid := p_target::uuid;
    SELECT array_agg(x::uuid) INTO v_ids FROM jsonb_array_elements_text(p_args->'rowIds') x;
    SELECT jsonb_agg(jsonb_build_object('id', id, 'productId', product_id, 'tier', tier,
             'isActive', is_active, 'expiresAt', expires_at, 'paymentState', payment_state) ORDER BY id)
      INTO v_before
      FROM public.subscriptions WHERE user_id = v_uid AND id = ANY (coalesce(v_ids, '{}'));
    UPDATE public.subscriptions
       SET is_active = false, expires_at = now(), last_validated_at = now()
     WHERE user_id = v_uid
       AND platform = 'web'
       AND id IN (SELECT x::uuid FROM jsonb_array_elements_text(coalesce(p_args->'revokeRowIds', '[]'::jsonb)) x);
    SELECT jsonb_agg(jsonb_build_object('id', id, 'productId', product_id, 'tier', tier,
             'isActive', is_active, 'expiresAt', expires_at, 'paymentState', payment_state) ORDER BY id)
      INTO v_after
      FROM public.subscriptions WHERE user_id = v_uid AND id = ANY (coalesce(v_ids, '{}'));

  -- The change happened outside the database (Square refund, Supabase Auth
  -- ban / password-reset email): audit + stored answer only.
  WHEN 'payment.refund', 'member.suspend', 'member.unsuspend', 'member.password_reset' THEN
    v_before := p_args->'before';
    v_after := p_args->'after';

  ELSE
    RAISE EXCEPTION 'sbbhq:unknown_action';
  END CASE;

  v_resp := jsonb_build_object(
    'ok', true,
    'result', jsonb_build_object('before', v_before, 'after', v_after)
              || coalesce(p_args->'extra', '{}'::jsonb));

  INSERT INTO public.sbbhq_admin_audit
    (actor, idempotency_key, action, target_type, target_id, before, after, detail)
  VALUES
    (r.actor, p_key, p_action, split_part(p_action, '.', 1), p_target, v_before, v_after, p_args->'detail');

  UPDATE public.sbbhq_admin_requests
     SET status = 'done', response_status = 200, response = v_resp, completed_at = now()
   WHERE idempotency_key = p_key;

  RETURN v_resp;
END;
$$;

REVOKE ALL ON FUNCTION public.sbbhq_admin_apply(text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sbbhq_admin_apply(text, text, text, jsonb) TO service_role;

-- Web (Square) payment integrity -- Edward's decisions 2026-12-10.
--
-- 1. One free trial per CARD. square_trial_cards records the Square card
--    fingerprint of every card that started a trial. square-subscribe claims
--    the fingerprint (INSERT, PK conflict = already used) before creating a
--    trial subscription; a used card still subscribes, just without a trial.
--    Square's card fingerprint identifies the card number across customers
--    within this Square application.
--
-- 2. Access only after payment clears. subscriptions.payment_state records
--    where a WEB row is in its payment life cycle:
--      pending  -- subscription created, first invoice not yet paid (no access)
--      trial    -- genuine first trial on a never-used card (access, no charge)
--      paid     -- an invoice for the current period is PAID (access)
--      failed   -- a scheduled charge failed (access removed)
--      refunded -- the payment was refunded (access removed)
--    NULL for every native (IAP) row and for rows written before this change.
--
-- 3. square_webhook_events: one row per Square event id. Makes the webhook
--    idempotent (an event that finished is acknowledged without re-running)
--    and is the audit log of what each event did.
--
-- Both new tables are service-role only (RLS on, no policies, no grants).
-- Schema-additive; no existing rows are changed. Idempotent.

ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS payment_state text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'subscriptions_payment_state_check'
       AND conrelid = 'public.subscriptions'::regclass
  ) THEN
    ALTER TABLE public.subscriptions
      ADD CONSTRAINT subscriptions_payment_state_check
      CHECK (payment_state IS NULL
             OR payment_state IN ('pending', 'trial', 'paid', 'failed', 'refunded'));
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS public.square_trial_cards (
  fingerprint            text PRIMARY KEY,
  -- SET NULL, not CASCADE: deleting the account must not free the card for
  -- another trial on a new account.
  user_id                uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  square_subscription_id text,
  created_at             timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.square_trial_cards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.square_trial_cards FROM anon, authenticated, PUBLIC;

CREATE TABLE IF NOT EXISTS public.square_webhook_events (
  event_id     text PRIMARY KEY,
  event_type   text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  -- 'done' = handled (or deliberately ignored); 'error' = Square will retry.
  outcome      text NOT NULL DEFAULT 'received'
               CHECK (outcome IN ('received', 'done', 'error')),
  http_status  integer,
  detail       jsonb
);
ALTER TABLE public.square_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.square_webhook_events FROM anon, authenticated, PUBLIC;

/**
 * square-subscribe — start a RECURRING PepTalk web subscription (PWA only).
 *
 * Flow (Square Subscriptions API):
 *   1. auth the user from the Supabase JWT
 *   2. find/create a Square Customer whose reference_id = the PepTalk user id
 *      (so square-webhook can map renewals/cancels back to the user)
 *   3. save the card on file from the Web Payments SDK token (cardToken)
 *   4. create a Subscription on the plan variation for the tier
 *   5. grant access ONLY when the first invoice is PAID, or immediately for a
 *      genuine first trial (one per card fingerprint); otherwise the row is
 *      written 'pending' and square-webhook grants on invoice.payment_made,
 *      and revokes on failed charge / refund / cancel
 *
 * Native IAP is unaffected. Secrets: SQUARE_ACCESS_TOKEN, SQUARE_ENV,
 * SQUARE_LOCATION_ID, SQUARE_PLAN_PLUS_MONTHLY, SQUARE_PLAN_PRO_MONTHLY,
 * SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY.
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { SQUARE_PLANS } from '../_shared/square.ts';
import { reportError } from '../_shared/sentry.ts';
import { sendSubscriptionActiveEmail } from '../_shared/subscriptionEmail.ts';
import { invoiceIsPaid, trialEligible, trialEndsAt } from '../_shared/squarePayments.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const SQUARE_ACCESS_TOKEN = Deno.env.get('SQUARE_ACCESS_TOKEN') ?? '';
const SQUARE_ENV = Deno.env.get('SQUARE_ENV') ?? 'sandbox';
const SQUARE_LOCATION_ID = Deno.env.get('SQUARE_LOCATION_ID') ?? '';
const SQUARE_BASE =
  SQUARE_ENV === 'production' ? 'https://connect.squareup.com' : 'https://connect.squareupsandbox.com';

// Product catalog lives in ../_shared/square.ts (SQUARE_PLANS). Only .tier and
// .planEnv are read here; the extra amountCents/name fields are unused by this
// function. Behaviour is identical to the previous inline map.
const PLAN = SQUARE_PLANS;

// CORS. This function is called from the PWA in a browser, and it had NO cors
// headers and no OPTIONS handler — so the preflight that the browser sends
// before any POST carrying Content-Type and Authorization got no answer, the
// POST was never sent, and supabase.functions.invoke surfaced
// "Failed to send a request to the Edge Function". Web checkout could never
// have worked from a browser. aimee-chat-stream, which the web app calls
// successfully, has had this since it shipped.
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });

async function sq(pathname: string, method: string, body?: unknown) {
  const res = await fetch(`${SQUARE_BASE}${pathname}`, {
    method,
    headers: {
      'Square-Version': '2024-07-17',
      Authorization: `Bearer ${SQUARE_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
}

/**
 * Has the subscription's first invoice been PAID yet? Square charges a card
 * on file asynchronously -- usually within seconds -- so poll briefly
 * (~8s total). false = not yet; square-webhook finishes the job.
 */
async function firstInvoicePaid(
  subscriptionId: string | undefined,
  customerId: string | undefined,
): Promise<boolean> {
  if (!subscriptionId) return false;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 2000));
    // invoice_ids on the subscription when Square provides it; otherwise the
    // customer's invoices filtered to this subscription.
    const s = await sq(`/v2/subscriptions/${subscriptionId}`, 'GET');
    let invoices: unknown[] = [];
    const invoiceId = s.data?.subscription?.invoice_ids?.[0];
    if (invoiceId) {
      const inv = await sq(`/v2/invoices/${invoiceId}`, 'GET');
      if (inv.ok && inv.data?.invoice) invoices = [inv.data.invoice];
    } else if (customerId) {
      const found = await sq('/v2/invoices/search', 'POST', {
        query: { filter: { location_ids: [SQUARE_LOCATION_ID], customer_ids: [customerId] } },
        limit: 10,
      });
      invoices = ((found.data?.invoices ?? []) as { subscription_id?: string }[])
        .filter((i) => i.subscription_id === subscriptionId);
    }
    if (invoices.some((i) => invoiceIsPaid(i))) return true;
  }
  return false;
}

Deno.serve(async (req) => {
  // Answer the preflight before anything else, including auth — a browser
  // sends OPTIONS with no Authorization header by design.
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  try {
    const authHeader = req.headers.get('Authorization') ?? '';
    const supa = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const {
      data: { user },
    } = await supa.auth.getUser();
    if (!user) return json({ error: 'Not authenticated' }, 401);

    const body = await req.json().catch(() => ({}));
    const productId = String(body?.productId ?? '');
    const cardToken = String(body?.cardToken ?? '');
    const plan = PLAN[productId];
    if (!plan) return json({ error: 'Unknown product' }, 400);
    if (!cardToken) return json({ error: 'Missing card token' }, 400);

    const standardVariationId = Deno.env.get(plan.planEnv) ?? '';
    if (!SQUARE_ACCESS_TOKEN || !SQUARE_LOCATION_ID || !standardVariationId) {
      return json({ error: 'Square subscriptions not configured (token/location/plan).' }, 503);
    }

    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

    // Guard against double-charging: refuse if the user already has an active
    // web subscription, or one whose first payment is still PROCESSING (they
    // would otherwise get a second Square subscription + charge).
    //
    // .limit(1) rather than .maybeSingle(): with TWO matching rows
    // maybeSingle() errors with data=null, which read as "no subscription"
    // and charged again. A failed read refuses instead of guessing.
    const nowIsoCheck = new Date().toISOString();
    const { data: existing, error: existingErr } = await admin
      .from('subscriptions')
      .select('tier, payment_state')
      .eq('user_id', user.id)
      .eq('platform', 'web')
      .or(`payment_state.eq.pending,and(is_active.eq.true,expires_at.gt.${nowIsoCheck})`)
      .limit(1);
    if (existingErr) {
      console.error('[square-subscribe] existing-subscription check failed', existingErr);
      return json({ error: 'Subscription error' }, 503);
    }
    if (existing && existing.length > 0) {
      if ((existing[0] as { payment_state?: string | null }).payment_state === 'pending') {
        return json(
          { error: 'Your last payment is still processing. Check back in a few minutes.', pending: true },
          409,
        );
      }
      return json({ error: 'You already have an active subscription. Manage it from your account.' }, 409);
    }

    // ── Launch promotion: 2 weeks free, then the normal monthly price ──────
    //
    // A SEPARATE Square plan variation carries the trial phase, rather than a
    // trial being added to the standard plan. That keeps the promo reversible:
    // clearing SQUARE_LAUNCH_TRIAL_UNTIL ends it immediately, and every
    // subscription already created keeps whatever terms it was sold on.
    //
    // Time-boxed by an explicit end date because "the first month of launch"
    // is a window, not a permanent feature — a promo with no end date is how
    // a launch offer quietly becomes the price.
    const trialUntilRaw = Deno.env.get('SQUARE_LAUNCH_TRIAL_UNTIL') ?? '';
    const trialUntil = trialUntilRaw ? Date.parse(trialUntilRaw) : NaN;
    const promoWindowOpen = Number.isFinite(trialUntil) && Date.now() < trialUntil;
    const trialVariationId = Deno.env.get(`${plan.planEnv}_TRIAL`) ?? '';

    // Only ever a FIRST subscription on the account. A failed read is NOT "no
    // prior subscription" (count is null then).
    let priorSubscriptionCount: number | null = null;
    if (promoWindowOpen && trialVariationId) {
      const { count, error: countErr } = await admin
        .from('subscriptions')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', user.id);
      priorSubscriptionCount = countErr ? null : count ?? null;
    }

    // 1) Find or create the Square Customer (reference_id = PepTalk user id).
    let customerId: string | undefined;
    const search = await sq('/v2/customers/search', 'POST', {
      query: { filter: { reference_id: { exact: user.id } } },
      limit: 1,
    });
    customerId = search.data?.customers?.[0]?.id;
    if (!customerId) {
      const created = await sq('/v2/customers', 'POST', {
        idempotency_key: crypto.randomUUID(),
        reference_id: user.id,
        email_address: user.email ?? undefined,
      });
      if (!created.ok) {
        console.error('[square-subscribe] customer create failed', JSON.stringify(created.data));
        return json({ error: 'Could not create customer' }, 502);
      }
      customerId = created.data?.customer?.id;
    }

    // 2) Save the card on file from the Web Payments token.
    const card = await sq('/v2/cards', 'POST', {
      idempotency_key: crypto.randomUUID(),
      source_id: cardToken,
      card: { customer_id: customerId },
    });
    if (!card.ok) {
      console.error('[square-subscribe] card create failed', JSON.stringify(card.data));
      return json({ error: 'Card could not be saved' }, 402);
    }
    const cardId = card.data?.card?.id;
    // Square's fingerprint identifies the card NUMBER across customers in this
    // application -- the key for "one free trial per card" (Edward 2026-12-10).
    const fingerprint: string | null = card.data?.card?.fingerprint ?? null;

    // 3) Trial decision: one free trial per CARD, on any account. The claim is
    //    an INSERT on the fingerprint primary key, so two accounts racing with
    //    the same card cannot both win. A used card still subscribes -- it
    //    just pays from day one.
    let eligibleForTrial = false;
    if (
      trialEligible({
        promoWindowOpen,
        hasTrialVariation: !!trialVariationId,
        priorSubscriptionCount,
        fingerprint,
        fingerprintAlreadyUsed: false,
      })
    ) {
      const { error: claimErr } = await admin
        .from('square_trial_cards')
        .insert({ fingerprint, user_id: user.id });
      eligibleForTrial = !claimErr; // 23505 = card already had a trial; any other error fails closed
      if (claimErr && (claimErr as { code?: string }).code !== '23505') {
        console.error('[square-subscribe] trial claim failed; no trial', claimErr);
      }
    }
    const planVariationId = eligibleForTrial ? trialVariationId : standardVariationId;

    // 4) Create the recurring subscription.
    const sub = await sq('/v2/subscriptions', 'POST', {
      idempotency_key: crypto.randomUUID(),
      location_id: SQUARE_LOCATION_ID,
      plan_variation_id: planVariationId,
      customer_id: customerId,
      card_id: cardId,
      timezone: 'America/New_York',
    });
    if (!sub.ok) {
      console.error('[square-subscribe] subscription create failed', JSON.stringify(sub.data));
      if (eligibleForTrial) {
        // Nothing was sold -- give the card its trial back.
        await admin.from('square_trial_cards').delete()
          .eq('fingerprint', fingerprint).eq('user_id', user.id).is('square_subscription_id', null);
      }
      return json({ error: 'Subscription could not be started' }, 502);
    }
    const subscriptionId = sub.data?.subscription?.id;
    if (eligibleForTrial) {
      await admin.from('square_trial_cards')
        .update({ square_subscription_id: subscriptionId })
        .eq('fingerprint', fingerprint);
    }

    // 5) Access only after payment clears (Edward 2026-12-10).
    //    - Genuine first trial: there is no charge to wait for, so access
    //      starts now and lasts the trial's free phase (read from the Square
    //      catalog; two weeks if unreadable). The charge at the end of the
    //      trial arrives as invoice.payment_made and extends it.
    //    - Otherwise: the first invoice must be PAID. Square usually charges
    //      a card on file within seconds, so check briefly here; if it has
    //      not cleared yet, the row is written as 'pending' (no access) and
    //      square-webhook grants on invoice.payment_made.
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let paid = false;
    let expiresAt: string | null = null;
    if (eligibleForTrial) {
      const variation = await sq(`/v2/catalog/object/${trialVariationId}`, 'GET');
      expiresAt = trialEndsAt(variation.ok ? variation.data?.object : null, nowMs);
    } else {
      paid = await firstInvoicePaid(subscriptionId, customerId);
      if (paid) expiresAt = new Date(nowMs + 31 * 24 * 60 * 60 * 1000).toISOString();
    }
    const granted = eligibleForTrial || paid;

    const { error: subErr } = await admin.from('subscriptions').upsert(
      {
        user_id: user.id,
        product_id: productId,
        tier: plan.tier,
        platform: 'web',
        expires_at: expiresAt,
        is_active: granted,
        payment_state: eligibleForTrial ? 'trial' : paid ? 'paid' : 'pending',
        last_validated_at: nowIso,
        original_transaction_id: subscriptionId, // Square subscription id as the txn key
      },
      { onConflict: 'user_id,product_id' },
    );
    if (subErr) console.error('[square-subscribe] subscriptions upsert failed', subErr);

    // Purchase confirmation only when access actually started; a pending
    // payment gets the same email from square-webhook once it clears.
    if (granted && user.email) {
      sendSubscriptionActiveEmail({
        to: user.email,
        tier: plan.tier,
        trial: eligibleForTrial,
        amountCents: plan.amountCents,
      });
    }

    return json({
      ok: true,
      subscriptionId,
      tier: plan.tier,
      trial: eligibleForTrial,
      pending: !granted,
    });
  } catch (e) {
    // console.error alone put this in a log nobody reads. A card payment
    // failing on the live PWA produced "failed to call the edge function" on
    // the client and left no way to see which step threw.
    reportError('square-subscribe', e);
    console.error('[square-subscribe] error', e);
    return json({ error: 'Subscription error' }, 500);
  }
});

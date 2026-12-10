/**
 * square-webhook — receives Square events for PepTalk WEB subscriptions and
 * grants entitlement by writing a `platform:'web'` row into `subscriptions`
 * (mirrors what validate-purchase does for IAP). Native IAP is UNAFFECTED.
 *
 * Configure in Square dashboard → Webhooks → subscribe to at least:
 *   payment.updated, order.updated  (invoice.payment_made / subscription.updated
 *   once recurring Catalog plans are wired).
 *
 * Secrets (Supabase edge-fn env):
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 *   SQUARE_ACCESS_TOKEN, SQUARE_ENV
 *   SQUARE_WEBHOOK_SIGNATURE_KEY   (from the webhook subscription)
 *   SQUARE_WEBHOOK_URL             (this function's public URL — signed into the HMAC)
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { timingSafeEqual, parseRef, planForProduct, squareSubscriptionPatch } from '../_shared/square.ts';
import { parseCreditRef } from '../_shared/credits.ts';
import { withErrorReporting } from '../_shared/sentry.ts';
import { resolveEffectiveTier } from '../_shared/effectiveTier.ts';
import {
  invoiceIsPaid,
  paidPatch,
  productForPlanVariation,
  refundIsCompleted,
  revokePatch,
  type RevokeReason,
} from '../_shared/squarePayments.ts';
import { SQUARE_PLANS } from '../_shared/square.ts';
import { sendSubscriptionActiveEmail } from '../_shared/subscriptionEmail.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const SQUARE_ACCESS_TOKEN = Deno.env.get('SQUARE_ACCESS_TOKEN') ?? '';
const SQUARE_ENV = Deno.env.get('SQUARE_ENV') ?? 'sandbox';
const SIGNATURE_KEY = Deno.env.get('SQUARE_WEBHOOK_SIGNATURE_KEY') ?? '';
const WEBHOOK_URL = Deno.env.get('SQUARE_WEBHOOK_URL') ?? '';
const SQUARE_BASE =
  SQUARE_ENV === 'production'
    ? 'https://connect.squareup.com'
    : 'https://connect.squareupsandbox.com';

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

/** Verify Square's HMAC-SHA256 signature over (notificationUrl + rawBody). */
async function verify(rawBody: string, signature: string): Promise<boolean> {
  if (!SIGNATURE_KEY || !WEBHOOK_URL || !signature) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(SIGNATURE_KEY),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(WEBHOOK_URL + rawBody));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return timingSafeEqual(expected, signature);
}

// timingSafeEqual (HMAC signature compare) and parseRef (reference_id parser)
// now live in ../_shared/square.ts so they can be unit-tested. Behaviour is
// identical to the previous inline versions.

async function fetchOrderRef(orderId: string): Promise<string | undefined> {
  const res = await fetch(`${SQUARE_BASE}/v2/orders/${orderId}`, {
    headers: { 'Square-Version': '2024-07-17', Authorization: `Bearer ${SQUARE_ACCESS_TOKEN}` },
  });
  if (!res.ok) return undefined;
  const data = await res.json();
  return data?.order?.reference_id;
}

const ok = () => new Response('ok', { status: 200 });

/**
 * Keep profiles.subscription_tier / is_pro / is_plus in step with the
 * subscriptions rows, as apple-notifications and google-rtdn do. This webhook
 * never touched the mirror, so a web subscription that ended left the profile
 * saying 'plus' (six profiles in production) — and anything still reading the
 * mirror kept serving, or showing, a tier nobody was paying for.
 * Best-effort: the subscriptions row is the source of truth.
 */
// deno-lint-ignore no-explicit-any
async function syncProfileMirror(admin: any, userIds: string[]): Promise<void> {
  for (const userId of [...new Set(userIds)]) {
    try {
      const tier = await resolveEffectiveTier(admin, userId, { profileTier: null });
      const { error } = await admin
        .from('profiles')
        .update({ subscription_tier: tier, is_pro: tier === 'pro', is_plus: tier === 'plus' })
        .eq('id', userId);
      if (error) console.warn('[square-webhook] profile mirror update failed:', error.message);
    } catch (e) {
      console.warn('[square-webhook] profile mirror sync skipped:', (e as Error).message);
    }
  }
}

/** GET a Square object; undefined on any failure. */
// deno-lint-ignore no-explicit-any
async function sqGet(path: string): Promise<any | undefined> {
  const res = await fetch(`${SQUARE_BASE}${path}`, {
    headers: { 'Square-Version': '2024-07-17', Authorization: `Bearer ${SQUARE_ACCESS_TOKEN}` },
  });
  if (!res.ok) return undefined;
  return await res.json().catch(() => undefined);
}

/** Audit notes for the square_webhook_events row of the current event. */
type Audit = { notes: string[] };

/** Best-effort entitlement event row (CRM fan-out + history). Deduped on
 *  (platform, external_event_id) = the Square event id. */
// deno-lint-ignore no-explicit-any
async function logSubEvent(admin: any, row: {
  user_id: string; product_id: string; event_type: string; eventId: string;
  expires_at?: string | null; payload: Record<string, unknown>;
}) {
  await admin.from('subscription_events').insert({
    user_id: row.user_id,
    product_id: row.product_id,
    platform: 'web',
    event_type: row.event_type,
    external_event_id: `${row.eventId}:${row.user_id}:${row.product_id}`,
    raw_payload: { source: 'square-webhook', ...row.payload },
    expires_at: row.expires_at ?? null,
  }).then(({ error }: { error: { message: string } | null }) => {
    if (error) console.warn('[square-webhook] event log skipped:', error.message);
  });
}

type WebRow = { id: string; user_id: string; product_id: string; tier: string; expires_at: string | null; payment_state: string | null };

/**
 * Rows for a Square subscription id. When there is none (square-subscribe's
 * own write lost the race, or failed), rebuild it from Square: the customer's
 * reference_id is the PepTalk user id (square-subscribe sets it) and the plan
 * variation maps back to the product. Without this, a payment that cleared
 * before our row existed would never grant access.
 */
// deno-lint-ignore no-explicit-any
async function rowsForSquareSub(admin: any, subId: string, audit: Audit): Promise<WebRow[] | null> {
  const { data, error } = await admin
    .from('subscriptions')
    .select('id, user_id, product_id, tier, expires_at, payment_state')
    .eq('original_transaction_id', subId)
    .eq('platform', 'web');
  if (error) return null;
  if (data?.length) return data as WebRow[];

  const sub = (await sqGet(`/v2/subscriptions/${subId}`))?.subscription;
  const customer = sub?.customer_id ? (await sqGet(`/v2/customers/${sub.customer_id}`))?.customer : undefined;
  const userId: string | undefined = customer?.reference_id;
  const productId = productForPlanVariation(sub?.plan_variation_id, Deno.env.toObject(), SQUARE_PLANS);
  const plan = productId ? SQUARE_PLANS[productId] : undefined;
  if (!userId || !productId || !plan) {
    audit.notes.push(`unknown subscription ${subId} (not ours or unmappable)`);
    return [];
  }
  const { data: created, error: insErr } = await admin
    .from('subscriptions')
    .upsert({
      user_id: userId, product_id: productId, tier: plan.tier, platform: 'web',
      is_active: false, expires_at: null, payment_state: 'pending',
      original_transaction_id: subId, last_validated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,product_id' })
    .select('id, user_id, product_id, tier, expires_at, payment_state');
  if (insErr) return null;
  audit.notes.push(`rebuilt row for ${subId} from Square (user ${userId})`);
  return (created ?? []) as WebRow[];
}

/** invoice.payment_made: the ONLY event that grants web subscription access
 *  (besides a genuine first trial at sign-up). Only a fully PAID invoice. */
// deno-lint-ignore no-explicit-any
async function onInvoicePaid(invoice: any, eventId: string, audit: Audit): Promise<Response> {
  const subId = invoice?.subscription_id;
  if (!subId) { audit.notes.push('invoice without subscription_id'); return ok(); }
  if (!invoiceIsPaid(invoice)) {
    audit.notes.push(`invoice ${invoice?.id} status ${invoice?.status} -- not PAID, no grant`);
    return ok();
  }
  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const rows = await rowsForSquareSub(admin, subId, audit);
  if (rows === null) return new Response('db error', { status: 500 });

  const nowMs = Date.now();
  for (const row of rows) {
    const { patch, firstPayment } = paidPatch({
      nowMs, existingExpiresAt: row.expires_at, existingState: row.payment_state, monthMs: MONTH_MS,
    });
    const { error } = await admin
      .from('subscriptions')
      .update({ ...patch, last_validated_at: new Date(nowMs).toISOString() })
      .eq('id', row.id);
    if (error) {
      console.error('[square-webhook] invoice grant failed', error);
      return new Response('db error', { status: 500 });
    }
    audit.notes.push(`paid ${subId}: ${row.user_id} ${row.product_id} → ${patch.expires_at}`);
    await logSubEvent(admin, {
      user_id: row.user_id, product_id: row.product_id, eventId,
      event_type: firstPayment && row.payment_state === 'pending' ? 'initial_purchase' : 'renewal',
      expires_at: patch.expires_at, payload: { invoiceId: invoice?.id, subId },
    });
    if (firstPayment && row.payment_state === 'pending') {
      // Same confirmation square-subscribe sends when the charge clears at
      // once; here it cleared after the fact.
      const { data: u } = await admin.auth.admin.getUserById(row.user_id);
      const email = u?.user?.email;
      const plan = SQUARE_PLANS[row.product_id];
      if (email && plan) {
        sendSubscriptionActiveEmail({ to: email, tier: row.tier, trial: false, amountCents: plan.amountCents });
      }
    }
  }
  await syncProfileMirror(admin, rows.map((r) => r.user_id));
  return ok();
}

/** Failed scheduled charge / refunded invoice: remove access now. */
// deno-lint-ignore no-explicit-any
async function onInvoiceRevoke(invoice: any, reason: RevokeReason, eventId: string, audit: Audit): Promise<Response> {
  const subId = invoice?.subscription_id;
  if (!subId) { audit.notes.push('invoice without subscription_id'); return ok(); }
  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const { data: rows, error } = await admin
    .from('subscriptions')
    .select('id, user_id, product_id, tier, expires_at, payment_state')
    .eq('original_transaction_id', subId)
    .eq('platform', 'web');
  if (error) return new Response('db error', { status: 500 });
  const nowIso = new Date().toISOString();
  for (const row of (rows ?? []) as WebRow[]) {
    const { error: upErr } = await admin
      .from('subscriptions')
      .update({ ...revokePatch(reason, nowIso), last_validated_at: nowIso })
      .eq('id', row.id);
    if (upErr) return new Response('db error', { status: 500 });
    audit.notes.push(`${reason} ${subId}: revoked ${row.user_id} ${row.product_id}`);
    await logSubEvent(admin, {
      user_id: row.user_id, product_id: row.product_id, eventId,
      event_type: reason === 'failed' ? 'renewal_failed' : 'refund',
      expires_at: nowIso, payload: { invoiceId: invoice?.id, subId },
    });
  }
  if (!rows?.length) audit.notes.push(`${reason} for unknown sub ${subId}`);
  await syncProfileMirror(admin, ((rows ?? []) as WebRow[]).map((r) => r.user_id));
  return ok();
}

/**
 * refund.created / refund.updated for a ONE-TIME payment-link purchase (the
 * reference_id path). Subscription invoice refunds arrive as
 * invoice.refunded and are handled there; refunds whose order carries no
 * PepTalk reference are not ours to act on.
 */
// deno-lint-ignore no-explicit-any
async function onRefund(refund: any, eventId: string, audit: Audit): Promise<Response> {
  if (!refundIsCompleted(refund)) {
    audit.notes.push(`refund ${refund?.id} status ${refund?.status} -- waiting for COMPLETED`);
    return ok();
  }
  let orderId: string | undefined = refund?.order_id;
  if (!orderId && refund?.payment_id) {
    orderId = (await sqGet(`/v2/payments/${refund.payment_id}`))?.payment?.order_id;
  }
  const referenceId = orderId ? await fetchOrderRef(orderId) : undefined;
  if (parseCreditRef(referenceId)) {
    // Credit packs are consumables already granted; clawing back credits is
    // a business rule nobody has set. Logged for review, not acted on.
    audit.notes.push(`credit-pack refund ${refund?.id} (${referenceId}) -- no automatic claw-back`);
    console.warn('[square-webhook] credit pack refunded -- review manually', referenceId);
    return ok();
  }
  const ref = parseRef(referenceId);
  if (!ref) { audit.notes.push(`refund ${refund?.id}: no PepTalk reference (subscription refunds use invoice.refunded)`); return ok(); }

  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const nowIso = new Date().toISOString();
  const { data: rows, error } = await admin
    .from('subscriptions')
    .update({ ...revokePatch('refunded', nowIso), last_validated_at: nowIso })
    .eq('user_id', ref.userId)
    .eq('product_id', ref.productId)
    .eq('platform', 'web')
    .select('id');
  if (error) return new Response('db error', { status: 500 });
  audit.notes.push(`refund ${refund?.id}: revoked ${ref.userId} ${ref.productId} (${rows?.length ?? 0} rows)`);
  await logSubEvent(admin, {
    user_id: ref.userId, product_id: ref.productId, eventId, event_type: 'refund',
    expires_at: nowIso, payload: { refundId: refund?.id, paymentId: refund?.payment_id },
  });
  await syncProfileMirror(admin, [ref.userId]);
  return ok();
}

/** Subscription lifecycle (subscription.created/updated). Never GRANTS --
 *  see squareSubscriptionPatch in _shared/square.ts (tested). */
// deno-lint-ignore no-explicit-any
async function onSubscription(sub: any, audit: Audit): Promise<Response> {
  const subId = sub?.id;
  if (!subId) return ok();
  const status: string = sub?.status ?? ''; // ACTIVE | PENDING | CANCELED | DEACTIVATED | PAUSED
  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

  const { data: rows, error: readErr } = await admin
    .from('subscriptions')
    .select('id, user_id, expires_at, payment_state')
    .eq('original_transaction_id', subId)
    .eq('platform', 'web');
  if (readErr) {
    console.error('[square-webhook] subscription read failed', readErr);
    return new Response('db error', { status: 500 });
  }
  if (!rows?.length) {
    // Usually subscription.created racing square-subscribe's own write.
    audit.notes.push(`subscription event for unknown sub ${subId} (${status})`);
    return ok();
  }

  for (const row of rows as { id: string; user_id: string; expires_at: string | null; payment_state: string | null }[]) {
    const patch = squareSubscriptionPatch({
      status,
      chargedThroughDate: sub?.charged_through_date ?? null,
      timezone: sub?.timezone ?? null,
      nowMs: Date.now(),
      existingExpiresAt: row.expires_at,
      paymentState: row.payment_state,
    });
    if (Object.keys(patch).length === 0) continue;
    const { error } = await admin
      .from('subscriptions')
      .update({ ...patch, last_validated_at: new Date().toISOString() })
      .eq('id', row.id);
    if (error) {
      console.error('[square-webhook] subscription update failed', error);
      return new Response('db error', { status: 500 });
    }
    audit.notes.push(`sub ${subId} ${status}: ${JSON.stringify(patch)}`);
  }
  await syncProfileMirror(admin, (rows as { user_id: string }[]).map((r) => r.user_id));
  return ok();
}

// Wrapped: this handler had no outer try/catch, so an unexpected throw
// returned an opaque runtime error to Square, which then retries a webhook
// that will fail again — with nothing recorded anywhere.
Deno.serve(withErrorReporting('square-webhook', async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const rawBody = await req.text();
  const signature = req.headers.get('x-square-hmacsha256-signature') ?? '';

  if (!(await verify(rawBody, signature))) {
    console.error('[square-webhook] signature verification failed');
    return new Response('invalid signature', { status: 401 });
  }

  let event: any;
  try { event = JSON.parse(rawBody); } catch { return new Response('bad json', { status: 400 }); }

  const type: string = event?.type ?? '';
  const eventId: string = String(event?.event_id ?? event?.id ?? '');

  // ── Idempotency + audit (square_webhook_events) ──
  // Square retries until it gets a 2xx and may deliver an event more than
  // once. An event that already finished ('done') is acknowledged without
  // running again; one that errored runs again on retry. Every event's
  // outcome and what it changed is recorded.
  const audit: Audit = { notes: [] };
  const ledger = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  if (eventId) {
    const { data: seen } = await ledger
      .from('square_webhook_events').select('outcome').eq('event_id', eventId).maybeSingle();
    if (seen?.outcome === 'done') return ok();
    await ledger.from('square_webhook_events')
      .upsert({ event_id: eventId, event_type: type || 'unknown', outcome: 'received' }, { onConflict: 'event_id' })
      .then(({ error }) => { if (error) console.warn('[square-webhook] ledger write skipped:', error.message); });
  }
  const res = await route(type, event, eventId, audit);
  if (eventId) {
    await ledger.from('square_webhook_events').upsert({
      event_id: eventId,
      event_type: type || 'unknown',
      outcome: res.status < 300 ? 'done' : 'error',
      http_status: res.status,
      processed_at: new Date().toISOString(),
      detail: { notes: audit.notes },
    }, { onConflict: 'event_id' })
      .then(({ error }) => { if (error) console.warn('[square-webhook] ledger write skipped:', error.message); });
  }
  return res;
}));

// deno-lint-ignore no-explicit-any
async function route(type: string, event: any, eventId: string, audit: Audit): Promise<Response> {
  const obj = event?.data?.object ?? {};

  // ── Recurring subscription lifecycle (PRIMARY web path) ──
  // square-subscribe stored original_transaction_id = the Square subscription id.
  if (type === 'subscription.created' || type === 'subscription.updated') {
    return await onSubscription(obj.subscription ?? {}, audit);
  }
  if (type === 'invoice.payment_made') {
    return await onInvoicePaid(obj.invoice ?? {}, eventId, audit);
  }
  if (type === 'invoice.scheduled_charge_failed') {
    return await onInvoiceRevoke(obj.invoice ?? {}, 'failed', eventId, audit);
  }
  if (type === 'invoice.refunded') {
    return await onInvoiceRevoke(obj.invoice ?? {}, 'refunded', eventId, audit);
  }
  if (type === 'refund.created' || type === 'refund.updated') {
    return await onRefund(obj.refund ?? {}, eventId, audit);
  }

  // ── One-time payment-link fallback (payment.updated / order.updated) ──
  let referenceId: string | undefined;
  let paid = false;
  /** Amount actually captured, in cents — used to flag a tier/price mismatch. */
  let paidCents: number | undefined;

  if (type === 'payment.updated') {
    const payment = obj.payment ?? {};
    paidCents = Number(payment.amount_money?.amount ?? NaN);
    // COMPLETED only. APPROVED means Square authorized the card but has NOT
    // captured the funds — an auth that is later voided would otherwise buy a
    // free month. Payment links autocomplete, so COMPLETED is the normal
    // terminal state and arrives seconds later.
    paid = payment.status === 'COMPLETED';
    if (payment.status === 'APPROVED') {
      console.log('[square-webhook] payment APPROVED but not captured — waiting for COMPLETED, not granting');
    }
    if (paid && payment.order_id) referenceId = await fetchOrderRef(payment.order_id);
  } else if (type === 'order.updated') {
    const order = obj.order_updated ?? obj.order ?? {};
    paidCents = Number(order.total_money?.amount ?? NaN);
    paid = order.state === 'COMPLETED';
    referenceId = order.reference_id;
    if (paid && !referenceId && order.order_id) referenceId = await fetchOrderRef(order.order_id);
  } else {
    return ok(); // event we don't act on — ack so Square stops retrying
  }

  if (!paid) return ok();

  // Credit packs, before the subscription parse.
  //
  // A credit ref is "<userId>:credits:<sku>", which parseRef rejects (it
  // requires segment 2 to be exactly 'plus' or 'pro'). Handling it here means
  // a paid credit pack can never fall through to the subscription grant --
  // and the shapes are deliberately distinct so a malformed one fails closed
  // rather than granting the wrong thing.
  const creditRef = parseCreditRef(referenceId);
  if (creditRef) {
    const creditAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
    // The Square payment/order id is the idempotency key. Square retries until
    // it gets a 2xx, so this WILL arrive more than once; grant_ai_credits is
    // keyed on (source, external_id) and a replay moves no balance.
    const externalId = String(
      obj?.payment?.id ?? obj?.order_updated?.order_id ?? obj?.order?.id ?? referenceId,
    );
    const { data, error } = await creditAdmin.rpc('grant_ai_credits', {
      p_user_id: creditRef.userId,
      p_source: 'square',
      p_external_id: externalId,
      p_product_id: creditRef.productId,
      p_microcents: creditRef.microcents,
      p_price_cents: Number.isFinite(paidCents as number) ? paidCents : null,
    });
    if (error) {
      console.error('[square-webhook] CRITICAL grant_ai_credits failed:', error);
      // 500 so Square retries -- dropping a paid grant is the worse outcome.
      return new Response('db error', { status: 500 });
    }
    const row = Array.isArray(data) ? data[0] : data;
    console.log(
      `[square-webhook] credits ${creditRef.productId} for ${creditRef.userId} ` +
        `(duplicate=${row?.was_duplicate === true})`,
    );
    return ok();
  }

  const ref = parseRef(referenceId);
  if (!ref) {
    console.error('[square-webhook] no/invalid reference_id on paid event', type, referenceId);
    return ok();
  }

  /* The granted tier comes from reference_id alone — nothing here checks that
     the money actually captured matches what that tier costs. Deliberately a
     LOUD WARNING and not a rejection: Square totals can legitimately differ
     from the plan price (tax, tips, a partial refund landing first), and
     refusing a real payment is worse than granting one that needs review.
     Promote to a hard reject only with a tolerance that accounts for tax. */
  const expectedCents = planForProduct(ref.productId)?.amountCents;
  if (expectedCents != null && paidCents != null && Number.isFinite(paidCents) && paidCents !== expectedCents) {
    console.warn(
      `[square-webhook] AMOUNT MISMATCH — captured ${paidCents}c but ` +
        `${ref.productId} lists ${expectedCents}c. Granting on reference_id; review this payment.`,
    );
  }

  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + MONTH_MS).toISOString();

  // Authoritative row (mirrors validate-purchase). onConflict (user_id, product_id).
  const { error: subErr } = await admin.from('subscriptions').upsert(
    {
      user_id: ref.userId,
      product_id: ref.productId,
      tier: ref.tier,
      platform: 'web',
      expires_at: expiresAt,
      is_active: true,
      payment_state: 'paid',
      last_validated_at: nowIso,
    },
    { onConflict: 'user_id,product_id' },
  );
  if (subErr) {
    console.error(`[square-webhook] CRITICAL subscriptions upsert failed for ${ref.userId}:`, subErr);
    // 500 so Square retries — better than silently dropping a paid entitlement.
    return new Response('db error', { status: 500 });
  }

  // Best-effort event log (dedupe on platform+external_event_id).
  // Column/value shape MUST match validate-purchase's insert: there is no
  // `tier` column on subscription_events (tier rides in raw_payload), and
  // event_type is constrained to the RevenueCat-style vocabulary — 'purchase'
  // is NOT in it, 'initial_purchase' is.
  await admin
    .from('subscription_events')
    .insert({
      user_id: ref.userId,
      product_id: ref.productId,
      platform: 'web',
      event_type: 'initial_purchase',
      external_event_id: event.event_id ?? event.id ?? crypto.randomUUID(),
      raw_payload: { source: 'square-webhook', tier: ref.tier, expiresAt },
      expires_at: expiresAt,
    })
    .then(({ error }) => { if (error) console.warn('[square-webhook] event log skipped:', error.message); });

  await syncProfileMirror(admin, [ref.userId]);
  audit.notes.push(`one-time grant ${ref.tier} to ${ref.userId} until ${expiresAt}`);
  console.log(`[square-webhook] granted ${ref.tier} (web) to ${ref.userId}`);
  return ok();
}

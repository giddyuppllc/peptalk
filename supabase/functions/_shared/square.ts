/**
 * square (shared) — PURE, dependency-free helpers for the Square web-payment
 * edge functions (square-webhook / square-checkout / square-subscribe).
 *
 * SECURITY-CRITICAL. These functions decide (a) whether a webhook signature is
 * authentic (constant-time compare — a data-dependent early return would leak
 * the expected signature via response timing) and (b) which tier/amount a paid
 * order grants. They are extracted here — with NO Deno / network imports — so
 * they can be unit-tested from the jest suite. The edge functions import these
 * exact implementations; behaviour is identical to the inline versions they
 * replaced.
 */

/** Product catalog for Square WEB subscriptions. Must mirror
 *  src/lib/products.ts PRODUCT_TO_TIER + the displayed prices. */
export interface SquarePlan {
  tier: 'plus' | 'pro';
  /** Charge amount in cents (USD). */
  amountCents: number;
  /** Human-readable name shown on the Square checkout. */
  name: string;
  /** Name of the Supabase env var holding the Catalog plan-variation id. */
  planEnv: string;
}

export const SQUARE_PLANS: Record<string, SquarePlan> = {
  peptalk_plus_monthly: {
    tier: 'plus',
    amountCents: 999,
    name: 'PepTalk+ (Monthly)',
    planEnv: 'SQUARE_PLAN_PLUS_MONTHLY',
  },
  peptalk_pro_monthly: {
    tier: 'pro',
    amountCents: 4999,
    name: 'PepTalk Pro (Monthly)',
    planEnv: 'SQUARE_PLAN_PRO_MONTHLY',
  },
};

/** Resolve a product id to its Square plan, or `undefined` if unknown. Unknown
 *  → undefined is the security contract: never charge/grant for an unknown SKU. */
export function planForProduct(productId: string): SquarePlan | undefined {
  return SQUARE_PLANS[productId];
}

/**
 * Constant-time string compare — avoids leaking the signature via response
 * timing. Returns false immediately on a length mismatch (length is not
 * secret); otherwise XOR-accumulates every char so the loop runs in time
 * proportional to length regardless of where the first difference is.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface ParsedRef {
  userId: string;
  tier: string;
  productId: string;
}

/**
 * Parse the reference_id we set in square-checkout: "<userId>:<tier>:<productId>".
 * Returns null for a missing ref, an empty userId, or a tier that isn't
 * exactly 'plus' or 'pro' (rejects tampered / malformed refs). A missing
 * productId segment defaults to `peptalk_<tier>_monthly`.
 */
export function parseRef(ref: string | undefined | null): ParsedRef | null {
  if (!ref) return null;
  const [userId, tier, productId] = ref.split(':');
  if (!userId || (tier !== 'plus' && tier !== 'pro')) return null;
  return { userId, tier, productId: productId ?? `peptalk_${tier}_monthly` };
}

/**
 * Minutes east of UTC for `timeZone` at `instantMs` (America/New_York in
 * November → -300). Pure Intl, available in Deno and Node.
 */
function tzOffsetMinutes(timeZone: string, instantMs: number): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(instantMs));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    return Math.round((asUtc - instantMs) / 60000);
  } catch {
    return 0;
  }
}

/**
 * End of a Square calendar date (YYYY-MM-DD) in the subscription's timezone.
 *
 * Square dates — charged_through_date, canceled_date — are LOCAL to the
 * subscription's `timezone` (square-subscribe creates them in
 * America/New_York). Reading '2026-10-08' as 23:59:59 UTC ended every paid
 * period four or five hours early, so a renewal or cancel event arriving that
 * evening found the period already "over" and revoked access.
 */
export function squareDateEndMs(date: string, timeZone = 'America/New_York'): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date ?? '');
  if (!m) return null;
  const naive = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59);
  return naive - tzOffsetMinutes(timeZone, naive) * 60000;
}

export interface SquareSubPatch {
  is_active?: boolean;
  expires_at?: string;
}

/**
 * What a Square subscription.created / subscription.updated event should do to
 * our `subscriptions` row. Pure, so the money decision is unit-tested.
 *
 * A subscription event NEVER GRANTS access (Edward, 2026-12-10: access only
 * after payment clears). Access is granted by a PAID invoice
 * (invoice.payment_made) or by a genuine first trial at sign-up. Square keeps
 * a subscription ACTIVE after a failed charge, so treating ACTIVE as "paid"
 * would undo every revoke.
 *
 *  - ACTIVE, PENDING  → never revoke (Square delivers events out of order; the
 *                       Sept 2026 lock-out was a late PENDING revoking a paid
 *                       row). For a row in good standing (paid / trial /
 *                       legacy NULL) the paid-through date may EXTEND expiry;
 *                       a pending / failed / refunded row is left untouched.
 *  - CANCELED         → keep whatever access the row has until the end of the
 *                       paid-through date (never turns access ON), then off.
 *  - DEACTIVATED, PAUSED → off.
 *  - anything else    → no change. Unknown is never a reason to revoke.
 *
 * expires_at never moves BACKWARDS on ACTIVE/PENDING: an older, re-delivered
 * event must not shorten a period a later invoice already extended.
 */
export function squareSubscriptionPatch(input: {
  status?: string | null;
  chargedThroughDate?: string | null;
  timezone?: string | null;
  nowMs: number;
  existingExpiresAt?: string | null;
  /** subscriptions.payment_state of the row (NULL for legacy rows). */
  paymentState?: string | null;
}): SquareSubPatch {
  const status = (input.status ?? '').toUpperCase();
  const endMs = input.chargedThroughDate
    ? squareDateEndMs(input.chargedThroughDate, input.timezone || 'America/New_York')
    : null;
  const existingMs = input.existingExpiresAt ? new Date(input.existingExpiresAt).getTime() : NaN;
  const later = (a: number) =>
    new Date(Number.isFinite(existingMs) ? Math.max(a, existingMs) : a).toISOString();

  if (status === 'ACTIVE' || status === 'PENDING') {
    const state = input.paymentState ?? null;
    if (state === 'pending' || state === 'failed' || state === 'refunded') return {};
    return endMs != null ? { expires_at: later(endMs) } : {};
  }
  if (status === 'CANCELED') {
    if (endMs == null) return { is_active: false };
    if (endMs > input.nowMs) return { expires_at: new Date(endMs).toISOString() };
    return { is_active: false, expires_at: new Date(endMs).toISOString() };
  }
  if (status === 'DEACTIVATED' || status === 'PAUSED') {
    return { is_active: false, ...(endMs != null ? { expires_at: new Date(endMs).toISOString() } : {}) };
  }
  return {};
}

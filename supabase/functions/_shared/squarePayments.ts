/**
 * Pure decisions for the web (Square) payment life cycle -- Edward,
 * 2026-12-10:
 *   1. one free trial per CARD (Square card fingerprint),
 *   2. access only after the payment clears,
 *   3. access removed on refund / failed charge.
 *
 * Everything here is I/O-free so the money rules are unit-tested under jest
 * (src/lib/__tests__/squarePayments.test.ts). The edge functions do the I/O.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Fallback trial length when the trial variation can't be read from the
 *  Square catalog. The live trial variations are two weeks (memory note
 *  2026-09-07; square-subscribe's email says "first two weeks are free"). */
export const DEFAULT_TRIAL_DAYS = 14;

/** Square subscription cadences → length of ONE period, in days. MONTHLY and
 *  longer are approximations; they are only ever used for a trial window. */
const CADENCE_DAYS: Record<string, number> = {
  DAILY: 1,
  WEEKLY: 7,
  EVERY_TWO_WEEKS: 14,
  THIRTY_DAYS: 30,
  SIXTY_DAYS: 60,
  NINETY_DAYS: 90,
  MONTHLY: 30,
  EVERY_TWO_MONTHS: 61,
  QUARTERLY: 91,
  EVERY_FOUR_MONTHS: 122,
  EVERY_SIX_MONTHS: 182,
  ANNUAL: 365,
  EVERY_TWO_YEARS: 730,
};

// deno-lint-ignore no-explicit-any
type Json = any;

function phasePriceCents(phase: Json): number | null {
  const m =
    phase?.pricing?.price_money ??
    phase?.pricing?.price ??
    phase?.recurring_price_money ??
    null;
  const n = Number(m?.amount);
  if (m && Number.isFinite(n)) return n;
  // A phase with pricing type STATIC and no price is not free; unknown.
  return null;
}

/**
 * Length of the FREE first phase of a Square subscription plan variation, in
 * ms, or null when the first phase is not free (or can't be read). Accepts the
 * catalog object (type SUBSCRIPTION_PLAN_VARIATION) or its *_data payload.
 */
export function trialPhaseMs(variation: Json): number | null {
  const data = variation?.subscription_plan_variation_data ?? variation;
  const first = Array.isArray(data?.phases)
    ? [...data.phases].sort((a: Json, b: Json) => (a?.ordinal ?? 0) - (b?.ordinal ?? 0))[0]
    : null;
  if (!first) return null;
  if (phasePriceCents(first) !== 0) return null;
  const days = CADENCE_DAYS[String(first.cadence ?? '').toUpperCase()];
  const periods = Number(first.periods ?? 1);
  if (!days || !Number.isFinite(periods) || periods <= 0) return null;
  return days * periods * DAY_MS;
}

/** When a trial that starts at `startMs` ends: the catalog's free phase when
 *  readable, otherwise DEFAULT_TRIAL_DAYS. */
export function trialEndsAt(variation: Json | null, startMs: number): string {
  const ms = (variation ? trialPhaseMs(variation) : null) ?? DEFAULT_TRIAL_DAYS * DAY_MS;
  return new Date(startMs + ms).toISOString();
}

/**
 * Is this user/card eligible for the launch trial? ALL must hold:
 *   - the promo window is open and a trial variation is configured,
 *   - the account has never had a subscription row (existing rule),
 *   - the card's fingerprint is known (unknown → no trial: fail closed),
 *   - the fingerprint has not been used for a trial on ANY account.
 * The final "claim" (insert into square_trial_cards) is still atomic in the
 * database; this is the decision before it.
 */
export function trialEligible(input: {
  promoWindowOpen: boolean;
  hasTrialVariation: boolean;
  priorSubscriptionCount: number | null;
  fingerprint: string | null | undefined;
  fingerprintAlreadyUsed: boolean;
}): boolean {
  return (
    input.promoWindowOpen &&
    input.hasTrialVariation &&
    input.priorSubscriptionCount === 0 &&
    typeof input.fingerprint === 'string' &&
    input.fingerprint.length > 0 &&
    !input.fingerprintAlreadyUsed
  );
}

/** A Square invoice counts as paid only when it is fully PAID. */
export function invoiceIsPaid(invoice: Json): boolean {
  return String(invoice?.status ?? '').toUpperCase() === 'PAID';
}

/** A refund removes access only once Square has completed it. */
export function refundIsCompleted(refund: Json): boolean {
  return String(refund?.status ?? '').toUpperCase() === 'COMPLETED';
}

export type RevokeReason = 'failed' | 'refunded';

/** The row change that removes web access. */
export function revokePatch(reason: RevokeReason, nowIso: string) {
  return { is_active: false, payment_state: reason, expires_at: nowIso };
}

/**
 * The row change for a PAID invoice: access through one month from now, never
 * SHORTER than the expiry the row already has. Deliberately not "existing +
 * a month": subscription.updated may already have moved expiry to the new
 * paid-through date for this same payment, and stacking would sell two
 * months for one. Returns `firstPayment` when the row had not been paid
 * before (pending / trial) -- that is when the confirmation email goes.
 */
export function paidPatch(input: {
  nowMs: number;
  existingExpiresAt: string | null;
  existingState: string | null;
  monthMs: number;
}) {
  const existing = input.existingExpiresAt ? new Date(input.existingExpiresAt).getTime() : NaN;
  const next = input.nowMs + input.monthMs;
  const end = Number.isFinite(existing) ? Math.max(existing, next) : next;
  return {
    patch: {
      is_active: true,
      payment_state: 'paid' as const,
      expires_at: new Date(end).toISOString(),
    },
    firstPayment: input.existingState === 'pending' || input.existingState === 'trial',
  };
}

/** Map a Square plan-variation id back to our product id using the same env
 *  vars square-subscribe uses (standard and _TRIAL variations). */
export function productForPlanVariation(
  variationId: string | null | undefined,
  env: Record<string, string | undefined>,
  plans: Record<string, { planEnv: string }>,
): string | null {
  if (!variationId) return null;
  for (const [productId, plan] of Object.entries(plans)) {
    if (env[plan.planEnv] === variationId || env[`${plan.planEnv}_TRIAL`] === variationId) {
      return productId;
    }
  }
  return null;
}

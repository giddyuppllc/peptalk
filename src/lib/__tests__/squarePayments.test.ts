/**
 * Web (Square) money rules, Edward 2026-12-10:
 *   one trial per card · access only after payment clears · revoke on
 *   refund / failed charge.
 */
import {
  DEFAULT_TRIAL_DAYS,
  invoiceIsPaid,
  paidPatch,
  productForPlanVariation,
  refundIsCompleted,
  revokePatch,
  trialEligible,
  trialEndsAt,
  trialPhaseMs,
} from '../../../supabase/functions/_shared/squarePayments';
import { SQUARE_PLANS } from '../../../supabase/functions/_shared/square';

const DAY = 24 * 60 * 60 * 1000;
const MONTH = 30 * DAY;

describe('trialEligible -- one free trial per card', () => {
  const base = {
    promoWindowOpen: true,
    hasTrialVariation: true,
    priorSubscriptionCount: 0,
    fingerprint: 'fp_abc',
    fingerprintAlreadyUsed: false,
  };
  it('a first subscription on a never-used card gets the trial', () => {
    expect(trialEligible(base)).toBe(true);
  });
  it('a card that already had a trial on ANY account gets none', () => {
    expect(trialEligible({ ...base, fingerprintAlreadyUsed: true })).toBe(false);
  });
  it('no fingerprint from Square = no trial (fail closed)', () => {
    expect(trialEligible({ ...base, fingerprint: null })).toBe(false);
    expect(trialEligible({ ...base, fingerprint: '' })).toBe(false);
  });
  it('an account with any earlier subscription gets none', () => {
    expect(trialEligible({ ...base, priorSubscriptionCount: 1 })).toBe(false);
  });
  it('an unknown prior count (failed read) is not "zero"', () => {
    expect(trialEligible({ ...base, priorSubscriptionCount: null })).toBe(false);
  });
  it('closed promo window or missing trial variation = no trial', () => {
    expect(trialEligible({ ...base, promoWindowOpen: false })).toBe(false);
    expect(trialEligible({ ...base, hasTrialVariation: false })).toBe(false);
  });
});

describe('trial length from the Square catalog', () => {
  const variation = (phases: unknown[]) => ({
    type: 'SUBSCRIPTION_PLAN_VARIATION',
    subscription_plan_variation_data: { phases },
  });
  it('reads a free first phase (two weeks)', () => {
    const v = variation([
      { ordinal: 0, cadence: 'DAILY', periods: 14, pricing: { type: 'STATIC', price_money: { amount: 0, currency: 'USD' } } },
      { ordinal: 1, cadence: 'MONTHLY', pricing: { type: 'STATIC', price_money: { amount: 4999, currency: 'USD' } } },
    ]);
    expect(trialPhaseMs(v)).toBe(14 * DAY);
  });
  it('orders phases by ordinal, not array position', () => {
    const v = variation([
      { ordinal: 1, cadence: 'MONTHLY', pricing: { price_money: { amount: 999 } } },
      { ordinal: 0, cadence: 'EVERY_TWO_WEEKS', periods: 1, pricing: { price_money: { amount: 0 } } },
    ]);
    expect(trialPhaseMs(v)).toBe(14 * DAY);
  });
  it('a paid first phase is not a trial', () => {
    const v = variation([{ ordinal: 0, cadence: 'MONTHLY', pricing: { price_money: { amount: 999 } } }]);
    expect(trialPhaseMs(v)).toBeNull();
  });
  it('falls back to the configured default when the catalog is unreadable', () => {
    const start = Date.parse('2026-12-10T00:00:00Z');
    expect(trialEndsAt(null, start)).toBe(new Date(start + DEFAULT_TRIAL_DAYS * DAY).toISOString());
    expect(DEFAULT_TRIAL_DAYS).toBe(14);
  });
});

describe('access only after payment clears', () => {
  it('only a fully PAID invoice counts', () => {
    expect(invoiceIsPaid({ status: 'PAID' })).toBe(true);
    for (const status of ['UNPAID', 'SCHEDULED', 'PARTIALLY_PAID', 'PAYMENT_PENDING', 'FAILED', undefined]) {
      expect(invoiceIsPaid({ status })).toBe(false);
    }
  });

  it('first payment on a pending row grants a month and marks it paid', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const r = paidPatch({ nowMs: now, existingExpiresAt: null, existingState: 'pending', monthMs: MONTH });
    expect(r.patch).toEqual({ is_active: true, payment_state: 'paid', expires_at: new Date(now + MONTH).toISOString() });
    expect(r.firstPayment).toBe(true);
  });

  it('a renewal never shortens, and never stacks onto, an already-extended period', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const later = new Date(now + MONTH + 5 * DAY).toISOString();
    expect(paidPatch({ nowMs: now, existingExpiresAt: later, existingState: 'paid', monthMs: MONTH }).patch.expires_at)
      .toBe(later);
    const earlier = new Date(now + 2 * DAY).toISOString();
    expect(paidPatch({ nowMs: now, existingExpiresAt: earlier, existingState: 'paid', monthMs: MONTH }).patch.expires_at)
      .toBe(new Date(now + MONTH).toISOString());
  });

  it('a renewal is not a "first payment" (no second confirmation email)', () => {
    expect(paidPatch({ nowMs: 0, existingExpiresAt: null, existingState: 'paid', monthMs: MONTH }).firstPayment).toBe(false);
  });
});

describe('revoke on refund / failed charge', () => {
  it('removes access now and records why', () => {
    expect(revokePatch('refunded', '2026-12-10T00:00:00.000Z')).toEqual({
      is_active: false, payment_state: 'refunded', expires_at: '2026-12-10T00:00:00.000Z',
    });
    expect(revokePatch('failed', 'x').payment_state).toBe('failed');
  });
  it('only a COMPLETED refund revokes', () => {
    expect(refundIsCompleted({ status: 'COMPLETED' })).toBe(true);
    for (const status of ['PENDING', 'REJECTED', 'FAILED', undefined]) {
      expect(refundIsCompleted({ status })).toBe(false);
    }
  });
});

describe('productForPlanVariation', () => {
  const env = {
    SQUARE_PLAN_PLUS_MONTHLY: 'VAR_PLUS',
    SQUARE_PLAN_PLUS_MONTHLY_TRIAL: 'VAR_PLUS_T',
    SQUARE_PLAN_PRO_MONTHLY: 'VAR_PRO',
  };
  it('maps standard and trial variations back to the product', () => {
    expect(productForPlanVariation('VAR_PLUS', env, SQUARE_PLANS)).toBe('peptalk_plus_monthly');
    expect(productForPlanVariation('VAR_PLUS_T', env, SQUARE_PLANS)).toBe('peptalk_plus_monthly');
    expect(productForPlanVariation('VAR_PRO', env, SQUARE_PLANS)).toBe('peptalk_pro_monthly');
  });
  it('an unknown variation maps to nothing (never guess a tier)', () => {
    expect(productForPlanVariation('SOMEONE_ELSE', env, SQUARE_PLANS)).toBeNull();
    expect(productForPlanVariation(null, env, SQUARE_PLANS)).toBeNull();
  });
});

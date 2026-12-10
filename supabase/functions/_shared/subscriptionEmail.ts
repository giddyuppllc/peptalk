/**
 * "Your <plan> subscription is active" -- moved verbatim out of
 * square-subscribe so square-webhook can send the SAME email when a
 * subscription's first payment clears after the fact (access is now granted
 * only once the payment is paid -- Edward, 2026-12-10). Wording unchanged.
 *
 * Fire-and-forget: sendEmail never throws and no-ops without a provider key.
 */
import { sendEmail, wrap } from './email.ts';

export function sendSubscriptionActiveEmail(opts: {
  to: string;
  tier: string;
  trial: boolean;
  amountCents: number;
}): void {
  const planLabel = opts.tier === 'pro' ? 'PepTalk Pro' : 'PepTalk+';
  // When a trial applies, say WHEN billing starts. "Active" is true either
  // way, but a free fortnight that silently becomes a $49.99 charge is the
  // kind of surprise that produces chargebacks and one-star reviews.
  const priceLine = opts.trial
    ? `Your first two weeks are free. After that it renews monthly at ` +
      `$${(opts.amountCents / 100).toFixed(2)}.`
    : `It renews monthly.`;
  void sendEmail({
    to: opts.to,
    subject: `Your ${planLabel} subscription is active`,
    text:
      `Your ${planLabel} subscription is active.

` +
      `${priceLine} You can change or cancel it any time from ` +
      `Profile > Subscription in the app.

` +
      `PepTalk is for educational purposes only and does not provide ` +
      `medical advice. Consult your healthcare provider before making ` +
      `health decisions.`,
    html: wrap(
      `Your ${planLabel} subscription is active`,
      `<p style="margin:0 0 12px;font-size:15px;line-height:1.55;">${priceLine}</p>
           <p style="margin:0;font-size:15px;line-height:1.55;">You can change or cancel it any time from <strong>Profile &rsaquo; Subscription</strong> in the app.</p>`,
    ),
  });
}

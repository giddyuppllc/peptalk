/**
 * Square calls for the SBB HQ admin routes: read a payment, refund it, list
 * payments / refunds for the finance summary, find a member's Square customer.
 *
 * Same client pattern as squareCancel.ts / square-subscribe (fetch, Bearer
 * SQUARE_ACCESS_TOKEN, Square-Version 2024-07-17, squareBase(SQUARE_ENV)),
 * with fetch injectable so it is unit-tested. PepTalk's own Square account
 * only -- nothing here charges anyone.
 */

export interface SquareOpts {
  token: string;
  base: string;
  fetchImpl?: typeof fetch;
}

export interface SquareResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
}

// deno-lint-ignore no-explicit-any
type Json = any;

export async function squareCall(opts: SquareOpts, path: string, method = 'GET', body?: unknown): Promise<SquareResult<Json>> {
  const f = opts.fetchImpl ?? fetch;
  try {
    const res = await f(`${opts.base}${path}`, {
      method,
      headers: {
        'Square-Version': '2024-07-17',
        Authorization: `Bearer ${opts.token}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    return res.ok
      ? { ok: true, status: res.status, data }
      : { ok: false, status: res.status, data, error: data?.errors?.[0]?.detail ?? data?.errors?.[0]?.code ?? `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: (e as Error).message };
  }
}

export interface PaymentView {
  id: string;
  status: string;
  amountCents: number;
  refundedCents: number;
  currency: string;
  createdAt: string;
  customerId: string | null;
  orderId: string | null;
}

export function paymentView(p: Json): PaymentView {
  return {
    id: String(p?.id ?? ''),
    status: String(p?.status ?? ''),
    amountCents: Number(p?.amount_money?.amount ?? 0),
    refundedCents: Number(p?.refunded_money?.amount ?? 0),
    currency: String(p?.amount_money?.currency ?? 'USD'),
    createdAt: String(p?.created_at ?? ''),
    customerId: p?.customer_id ?? null,
    orderId: p?.order_id ?? null,
  };
}

export async function getSquarePayment(opts: SquareOpts, paymentId: string): Promise<SquareResult<PaymentView>> {
  const r = await squareCall(opts, `/v2/payments/${encodeURIComponent(paymentId)}`);
  if (!r.ok) return { ...r, data: null };
  return { ok: true, status: r.status, data: paymentView(r.data?.payment) };
}

export interface RefundView {
  id: string;
  status: string;
  amountCents: number;
  paymentId: string;
}

/**
 * Square idempotency key for a refund, derived from the center's
 * Idempotency-Key: a retried request after a lost answer gets Square's first
 * refund back instead of a second one. Square allows at most 45 characters.
 */
export async function squareRefundKey(idempotencyKey: string, sha256Hex: (s: string) => Promise<string>): Promise<string> {
  return (await sha256Hex(`sbbhq-refund:${idempotencyKey}`)).slice(0, 45);
}

export async function refundSquarePayment(
  opts: SquareOpts,
  input: { paymentId: string; amountCents: number; currency: string; reason: string; squareIdempotencyKey: string },
): Promise<SquareResult<RefundView>> {
  const r = await squareCall(opts, '/v2/refunds', 'POST', {
    idempotency_key: input.squareIdempotencyKey,
    payment_id: input.paymentId,
    amount_money: { amount: input.amountCents, currency: input.currency },
    reason: input.reason,
  });
  if (!r.ok || !r.data?.refund?.id) return { ok: false, status: r.status, data: null, error: r.error ?? 'no refund in Square answer' };
  const f = r.data.refund;
  return {
    ok: true,
    status: r.status,
    data: { id: String(f.id), status: String(f.status ?? ''), amountCents: Number(f.amount_money?.amount ?? input.amountCents), paymentId: String(f.payment_id ?? input.paymentId) },
  };
}

/** Pages through a Square list endpoint (cursor pagination), up to maxPages. */
async function listAll(opts: SquareOpts, path: string, params: Record<string, string>, key: string, maxPages: number): Promise<SquareResult<Json[]>> {
  const out: Json[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const q = new URLSearchParams({ ...params, ...(cursor ? { cursor } : {}) });
    const r = await squareCall(opts, `${path}?${q}`);
    if (!r.ok) return { ...r, data: null };
    out.push(...((r.data?.[key] ?? []) as Json[]));
    cursor = r.data?.cursor;
    if (!cursor) return { ok: true, status: 200, data: out };
  }
  return { ok: true, status: 200, data: out, error: 'truncated' };
}

export function listSquarePayments(opts: SquareOpts, p: { beginTime: string; endTime: string; locationId?: string; maxPages?: number }) {
  return listAll(opts, '/v2/payments', {
    begin_time: p.beginTime, end_time: p.endTime, sort_order: 'DESC', limit: '100',
    ...(p.locationId ? { location_id: p.locationId } : {}),
  }, 'payments', p.maxPages ?? 50);
}

export function listSquareRefunds(opts: SquareOpts, p: { beginTime: string; endTime: string; locationId?: string; maxPages?: number }) {
  return listAll(opts, '/v2/refunds', {
    begin_time: p.beginTime, end_time: p.endTime, sort_order: 'DESC', limit: '100',
    ...(p.locationId ? { location_id: p.locationId } : {}),
  }, 'refunds', p.maxPages ?? 50);
}

/** square-subscribe creates each Square customer with reference_id = PepTalk user id. */
export async function findSquareCustomerId(opts: SquareOpts, userId: string): Promise<SquareResult<string | null>> {
  const r = await squareCall(opts, '/v2/customers/search', 'POST', {
    query: { filter: { reference_id: { exact: userId } } },
    limit: 1,
  });
  if (!r.ok) return { ...r, data: null };
  return { ok: true, status: r.status, data: r.data?.customers?.[0]?.id ?? null };
}

export interface FinanceTotals {
  grossCents: number;
  refundsCents: number;
  netCents: number;
  payments: number;
  byDay: { date: string; grossCents: number; payments: number }[];
}

/** Totals from Square payment + refund rows. COMPLETED only; USD only. */
export function financeTotals(payments: Json[], refunds: Json[]): FinanceTotals {
  let gross = 0;
  let n = 0;
  const days = new Map<string, { grossCents: number; payments: number }>();
  for (const p of payments) {
    if (String(p?.status) !== 'COMPLETED' || (p?.amount_money?.currency ?? 'USD') !== 'USD') continue;
    const amt = Number(p?.amount_money?.amount ?? 0);
    if (!Number.isFinite(amt)) continue;
    gross += amt;
    n++;
    const d = String(p?.created_at ?? '').slice(0, 10);
    const cur = days.get(d) ?? { grossCents: 0, payments: 0 };
    cur.grossCents += amt;
    cur.payments++;
    days.set(d, cur);
  }
  let ref = 0;
  for (const r of refunds) {
    if (String(r?.status) !== 'COMPLETED' || (r?.amount_money?.currency ?? 'USD') !== 'USD') continue;
    const amt = Number(r?.amount_money?.amount ?? 0);
    if (Number.isFinite(amt)) ref += amt;
  }
  return {
    grossCents: gross,
    refundsCents: ref,
    netCents: gross - ref,
    payments: n,
    byDay: [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, v]) => ({ date, ...v })),
  };
}

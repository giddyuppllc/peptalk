/**
 * SBB HQ admin routes for PepTalk (2026-12-10) -- the WRITE side of the
 * sbbhq-federation function, mapped from the SBB HQ write contract onto what
 * PepTalk actually has (members, subscriptions, community, Aimee settings,
 * Square money). PepTalk is an app, not a store: no catalog, orders,
 * discounts or content routes (they answer 404 not_supported).
 *
 * Every route is HMAC-signed (sbbhqSignature.ts); writes sign the body hash.
 * Every write needs Idempotency-Key + X-SBBHQ-Actor, is claimed in
 * sbbhq_admin_requests before it runs, and is finished by
 * sbbhq_admin_apply() -- change + audit row + stored answer in one
 * transaction. A write whose outside call fails (Square, Supabase Auth)
 * releases its claim: nothing is recorded.
 *
 * All I/O is injected (AdminDeps) so this file has no Deno / network imports
 * and the whole request path -- signature, validation, idempotency, audit,
 * failure handling -- is tested under jest (supabase/functions/_shared/__tests__/sbbhqAdmin.test.ts).
 */

import { sha256Hex, verifySignature } from './sbbhqSignature.ts';
import { withReporterCounts } from './reportCounts.ts';
import type { CancelResult } from './squareCancel.ts';
import { financeTotals, squareRefundKey, type PaymentView, type RefundView, type SquareResult } from './squareAdmin.ts';

// deno-lint-ignore no-explicit-any
type Json = any;

export const MAX_BODY_BYTES = 64 * 1024;
export const CLAIM_STALE_MS = 120_000;
export const COMP_PRODUCT_ID = 'sbbhq_comp';
const BAN_FOREVER = '876000h'; // ~100 years: Supabase Auth's own ban
const TEN_YEARS_MS = 3653 * 86_400_000;

// ─── Ports ────────────────────────────────────────────────────────────────

export interface RequestRow {
  route: string;
  body_sha256: string;
  status: 'in_progress' | 'done';
  response_status: number | null;
  response: Json;
  claimed_at: string;
}

export type ClaimResult =
  | { state: 'claimed' }
  | { state: 'replay'; status: number; response: Json }
  | { state: 'mismatch' }
  | { state: 'in_progress' };

export class AdminApplyError extends Error {
  constructor(public code: string) {
    super(code);
  }
}

export interface AdminStore {
  claim(key: string, route: string, bodySha256: string, actor: string): Promise<ClaimResult>;
  release(key: string): Promise<void>;
  /** sbbhq_admin_apply(); throws AdminApplyError('not_found') for a missing target. */
  apply(key: string, action: string, target: string, args: Json): Promise<Json>;
  /** Best-effort: re-derive profiles.subscription_tier from the rows. */
  syncProfileMirror(userId: string): Promise<void>;
  cancellableWebSubs(userId: string): Promise<{ id: string; product_id: string; original_transaction_id: string }[]>;
  memberDetail(userId: string): Promise<{
    profile: Json | null;
    subscriptions: Json[];
    events: Json[];
    posts: { total: number; hidden: number };
    audit: Json[];
  }>;
  pendingPostReports(limit: number): Promise<Json[]>;
  settings(): Promise<{ platform: string; approved_rx_label_info: boolean; updated_at: string | null; updated_by: string | null }[]>;
  subscriptionRows(fromIso: string, toIso: string): Promise<{ active: Json[]; events: Json[] }>;
}

export interface AuthUser {
  id: string;
  email: string | null;
  bannedUntil: string | null;
  emailConfirmedAt: string | null;
  lastSignInAt: string | null;
  createdAt: string | null;
}

export interface AuthPort {
  getUser(id: string): Promise<{ ok: true; user: AuthUser | null } | { ok: false; error: string }>;
  setBan(id: string, duration: string): Promise<{ ok: true; bannedUntil: string | null } | { ok: false; error: string }>;
  /** Supabase Auth's own recovery email (auth.resetPasswordForEmail). */
  sendPasswordReset(email: string): Promise<{ ok: true } | { ok: false; status: number; error: string }>;
}

export interface SquarePort {
  configured: boolean;
  locationId?: string;
  cancel(rows: { product_id: string; original_transaction_id: string }[]): Promise<CancelResult[]>;
  getPayment(id: string): Promise<SquareResult<PaymentView>>;
  refund(input: { paymentId: string; amountCents: number; currency: string; reason: string; squareIdempotencyKey: string }): Promise<SquareResult<RefundView>>;
  listPayments(p: { beginTime: string; endTime: string; maxPages?: number }): Promise<SquareResult<Json[]>>;
  listRefunds(p: { beginTime: string; endTime: string; maxPages?: number }): Promise<SquareResult<Json[]>>;
  findCustomerId(userId: string): Promise<SquareResult<string | null>>;
}

export interface AdminDeps {
  secret: string;
  shareEmails: boolean;
  store: AdminStore;
  auth: AuthPort;
  square: SquarePort;
  now?: () => number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });

const no = (status: number, error: string, reason: string) => json({ error, reason }, status);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SQUARE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,100}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,}$/;

class BadRequest extends Error {}

/** Strict body: an object whose keys are all in `allowed`; `required` must be present. */
function strictBody(body: Json, allowed: string[], required: string[] = []): Record<string, Json> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequest('body must be a JSON object');
  for (const k of Object.keys(body)) if (!allowed.includes(k)) throw new BadRequest(`unknown field: ${k}`);
  for (const k of required) if (!(k in body)) throw new BadRequest(`missing field: ${k}`);
  return body;
}

function optReason(v: Json): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > 500) throw new BadRequest('reason must be 1-500 characters');
  return v.trim();
}

export function decideExisting(existing: RequestRow, route: string, bodySha256: string, nowMs: number): 'mismatch' | 'replay' | 'in_progress' | 'stale' {
  if (existing.route !== route || existing.body_sha256 !== bodySha256) return 'mismatch';
  if (existing.status === 'done') return 'replay';
  const claimed = Date.parse(existing.claimed_at);
  return Number.isFinite(claimed) && nowMs - claimed > CLAIM_STALE_MS ? 'stale' : 'in_progress';
}

const SETTING_PREFIX = 'aimee.approvedRxLabelInfo.';
const SETTING_PLATFORMS = ['ios', 'android', 'web'] as const;
const PLATFORM_LABEL: Record<string, string> = { ios: 'iOS', android: 'Android', web: 'Web' };

// ─── Write pipeline ───────────────────────────────────────────────────────

interface WriteCtx {
  deps: AdminDeps;
  key: string;
  actor: string;
  route: string;
  bodySha256: string;
}

type Perform = () => Promise<
  | { fail: Response }
  | { action: string; target: string; args: Json; mirrorUserId?: string }
>;

async function runWrite(ctx: WriteCtx, perform: Perform): Promise<Response> {
  const { store } = ctx.deps;
  const claim = await store.claim(ctx.key, ctx.route, ctx.bodySha256, ctx.actor);
  if (claim.state === 'replay') return json(claim.response, claim.status, { 'Idempotent-Replayed': 'true' });
  if (claim.state === 'mismatch') return no(409, 'idempotency_mismatch', 'This Idempotency-Key was already used for a different request.');
  if (claim.state === 'in_progress') return no(503, 'in_progress', 'A request with this Idempotency-Key is still running; retry shortly.');

  let step: Awaited<ReturnType<Perform>>;
  try {
    step = await perform();
  } catch (e) {
    await store.release(ctx.key).catch(() => {});
    throw e;
  }
  if ('fail' in step) {
    await store.release(ctx.key);
    return step.fail;
  }
  let answer: Json;
  try {
    answer = await store.apply(ctx.key, step.action, step.target, { ...step.args, detail: { ...(step.args.detail ?? {}), route: ctx.route } });
  } catch (e) {
    await store.release(ctx.key).catch(() => {});
    if (e instanceof AdminApplyError && e.code === 'not_found') return no(404, 'not_found', 'Nothing to change for that id.');
    throw e;
  }
  if (step.mirrorUserId) await store.syncProfileMirror(step.mirrorUserId).catch(() => {});
  return json(answer, 200);
}

// ─── Reads ────────────────────────────────────────────────────────────────

async function memberDetail(deps: AdminDeps, userId: string): Promise<Response> {
  const au = await deps.auth.getUser(userId);
  if (!au.ok) return no(502, 'auth_failed', au.error);
  if (!au.user) return no(404, 'not_found', 'No member with that id.');
  const d = await deps.store.memberDetail(userId);
  const nowMs = (deps.now ?? Date.now)();
  const comp = d.subscriptions.find((s) => s.product_id === COMP_PRODUCT_ID && s.is_active) ?? null;
  return json({
    id: userId,
    email: deps.shareEmails ? (au.user.email ?? null) : null,
    username: d.profile?.username ?? null,
    displayName: d.profile?.display_name ?? null,
    tier: d.profile?.subscription_tier ?? 'free',
    memberSince: d.profile?.created_at ?? au.user.createdAt,
    emailConfirmed: !!au.user.emailConfirmedAt,
    lastSignInAt: au.user.lastSignInAt,
    suspended: !!au.user.bannedUntil && Date.parse(au.user.bannedUntil) > nowMs,
    suspendedUntil: au.user.bannedUntil,
    comp: comp ? { tier: comp.tier, until: comp.expires_at } : null,
    subscriptions: d.subscriptions.map((s) => ({
      id: s.id,
      productId: s.product_id,
      tier: s.tier,
      platform: s.platform,
      isActive: !!s.is_active,
      expiresAt: s.expires_at,
      paymentState: s.payment_state ?? null,
      createdAt: s.created_at,
    })),
    events: d.events.map((e) => ({ type: e.event_type, platform: e.platform, productId: e.product_id, at: e.created_at })),
    community: d.posts,
    adminHistory: d.audit.map((a) => ({ at: a.created_at, actor: a.actor, action: a.action, before: a.before, after: a.after })),
  });
}

async function memberPayments(deps: AdminDeps, userId: string): Promise<Response> {
  if (!deps.square.configured) return no(503, 'square_not_configured', 'Square is not configured.');
  const c = await deps.square.findCustomerId(userId);
  if (!c.ok) return no(502, 'processor_failed', c.error ?? 'Square error');
  if (!c.data) return json({ payments: [] });
  const now = (deps.now ?? Date.now)();
  const list = await deps.square.listPayments({
    beginTime: new Date(now - 366 * 86_400_000).toISOString(),
    endTime: new Date(now).toISOString(),
    maxPages: 10,
  });
  if (!list.ok) return no(502, 'processor_failed', list.error ?? 'Square error');
  return json({
    payments: (list.data ?? [])
      .filter((p) => p?.customer_id === c.data)
      .map((p) => ({
        id: p.id,
        status: p.status,
        amountCents: Number(p.amount_money?.amount ?? 0),
        refundedCents: Number(p.refunded_money?.amount ?? 0),
        currency: p.amount_money?.currency ?? 'USD',
        createdAt: p.created_at,
      })),
    truncated: list.error === 'truncated',
  });
}

async function reports(deps: AdminDeps, url: URL): Promise<Response> {
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 200);
  const rows = withReporterCounts(await deps.store.pendingPostReports(limit));
  return json({
    reports: rows.map((r) => ({
      reportId: r.id,
      postId: r.post_id,
      reason: r.reason,
      notes: r.notes ?? null,
      createdAt: r.created_at,
      reporterCount: r.reporter_count,
      post: r.post_snapshot
        ? { id: r.post_snapshot.id, title: r.post_snapshot.title, body: r.post_snapshot.body, hidden: !!r.post_snapshot.is_deleted }
        : null,
    })),
  });
}

async function settings(deps: AdminDeps): Promise<Response> {
  const rows = await deps.store.settings();
  const out: Record<string, Json> = {};
  for (const p of SETTING_PLATFORMS) {
    const r = rows.find((x) => x.platform === p);
    out[`${SETTING_PREFIX}${p}`] = {
      value: r ? r.approved_rx_label_info : null,
      type: 'boolean',
      label: `Aimee may describe FDA-approved Rx label info (${PLATFORM_LABEL[p]})`,
      updatedAt: r?.updated_at ?? null,
      updatedBy: r?.updated_by ?? null,
    };
  }
  return json(out);
}

/** Pure: subscription + app-store counts from the rows. */
export function subscriptionStats(active: Json[], events: Json[], nowMs: number) {
  const byTier: Record<string, number> = {};
  const byPlatform: Record<string, number> = {};
  let comps = 0;
  let paidWeb = 0;
  for (const s of active) {
    if (s.expires_at && Date.parse(s.expires_at) <= nowMs) continue;
    if (s.product_id === COMP_PRODUCT_ID) {
      comps++;
      continue;
    }
    byTier[s.tier] = (byTier[s.tier] ?? 0) + 1;
    const p = s.platform ?? 'unknown';
    byPlatform[p] = (byPlatform[p] ?? 0) + 1;
    if (p === 'web' && s.payment_state === 'paid') paidWeb++;
  }
  const eventsByType: Record<string, number> = {};
  for (const e of events) {
    const k = `${e.platform ?? 'unknown'}:${e.event_type}`;
    eventsByType[k] = (eventsByType[k] ?? 0) + 1;
  }
  return { activeByTier: byTier, activeByPlatform: byPlatform, comps, paidWeb, eventsInWindow: eventsByType };
}

async function finance(deps: AdminDeps, url: URL): Promise<Response> {
  const now = (deps.now ?? Date.now)();
  const toQ = url.searchParams.get('to');
  const fromQ = url.searchParams.get('from');
  const to = toQ ? Date.parse(toQ) : now;
  const from = fromQ ? Date.parse(fromQ) : to - 30 * 86_400_000;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return no(400, 'bad_range', 'from and to must be ISO 8601 times with from < to.');
  if (to - from > 366 * 86_400_000) return no(400, 'bad_range', 'At most 366 days per request.');
  const fromIso = new Date(from).toISOString();
  const toIso = new Date(to).toISOString();

  let totals: ReturnType<typeof financeTotals> | null = null;
  let truncated = false;
  if (deps.square.configured) {
    const [p, r] = await Promise.all([
      deps.square.listPayments({ beginTime: fromIso, endTime: toIso }),
      deps.square.listRefunds({ beginTime: fromIso, endTime: toIso }),
    ]);
    if (!p.ok || !r.ok) return no(502, 'processor_failed', (p.ok ? r.error : p.error) ?? 'Square error');
    totals = financeTotals(p.data ?? [], r.data ?? []);
    truncated = p.error === 'truncated' || r.error === 'truncated';
  }
  const rows = await deps.store.subscriptionRows(fromIso, toIso);
  return json({
    from: fromIso,
    to: toIso,
    currency: 'USD',
    // Web (Square) money. App Store / Google Play money is paid out by the
    // stores and is not in PepTalk's data, so it is not in these totals.
    grossCents: totals?.grossCents ?? null,
    refundsCents: totals?.refundsCents ?? null,
    netCents: totals?.netCents ?? null,
    discountsCents: null,
    shippingCents: 0,
    taxCents: null,
    costOfGoodsCents: null,
    orders: totals?.payments ?? null,
    byDay: (totals?.byDay ?? []).map((d) => ({ date: d.date, grossCents: d.grossCents, orders: d.payments })),
    byProduct: [],
    subscriptions: subscriptionStats(rows.active, rows.events, now),
    source: { web: deps.square.configured ? 'square' : null, truncated },
  });
}

// ─── Writes ───────────────────────────────────────────────────────────────

function compSet(ctx: WriteCtx, userId: string, body: Json, nowMs: number) {
  const b = strictBody(body, ['tier', 'until', 'reason'], ['tier', 'until']);
  if (b.tier !== 'plus' && b.tier !== 'pro') throw new BadRequest('tier must be "plus" or "pro"');
  const until = typeof b.until === 'string' ? Date.parse(b.until) : NaN;
  if (!Number.isFinite(until) || !/^\d{4}-\d{2}-\d{2}T/.test(b.until)) throw new BadRequest('until must be an ISO 8601 time');
  if (until <= nowMs) throw new BadRequest('until must be in the future');
  if (until > nowMs + TEN_YEARS_MS) throw new BadRequest('until must be within 10 years');
  const reason = optReason(b.reason);
  return runWrite(ctx, async () => ({
    action: 'member.comp.set',
    target: userId,
    args: { tier: b.tier, until: new Date(until).toISOString(), detail: { reason } },
    mirrorUserId: userId,
  }));
}

function compRemove(ctx: WriteCtx, userId: string, body: Json) {
  const b = strictBody(body, ['reason']);
  const reason = optReason(b.reason);
  return runWrite(ctx, async () => ({ action: 'member.comp.remove', target: userId, args: { detail: { reason } }, mirrorUserId: userId }));
}

function suspend(ctx: WriteCtx, userId: string, body: Json, on: boolean) {
  const b = strictBody(body, ['reason']);
  const reason = optReason(b.reason);
  const { auth } = ctx.deps;
  return runWrite(ctx, async () => {
    const u = await auth.getUser(userId);
    if (!u.ok) return { fail: no(502, 'auth_failed', u.error) };
    if (!u.user) return { fail: no(404, 'not_found', 'No member with that id.') };
    const r = await auth.setBan(userId, on ? BAN_FOREVER : 'none');
    if (!r.ok) return { fail: no(502, 'auth_failed', r.error) };
    return {
      action: on ? 'member.suspend' : 'member.unsuspend',
      target: userId,
      args: { before: { bannedUntil: u.user.bannedUntil }, after: { bannedUntil: r.bannedUntil }, detail: { reason } },
    };
  });
}

function passwordReset(ctx: WriteCtx, userId: string, body: Json, nowMs: number) {
  strictBody(body, []);
  const { auth } = ctx.deps;
  return runWrite(ctx, async () => {
    const u = await auth.getUser(userId);
    if (!u.ok) return { fail: no(502, 'auth_failed', u.error) };
    if (!u.user) return { fail: no(404, 'not_found', 'No member with that id.') };
    if (!u.user.email) return { fail: no(422, 'no_email', 'This member has no email address to send a reset to.') };
    const r = await auth.sendPasswordReset(u.user.email);
    if (!r.ok) {
      return { fail: r.status === 429 ? no(429, 'rate_limited', 'Supabase limits reset emails; try again in a minute.') : no(502, 'auth_failed', r.error) };
    }
    return {
      action: 'member.password_reset',
      target: userId,
      args: { before: null, after: { resetEmailRequestedAt: new Date(nowMs).toISOString() } },
    };
  });
}

function cancelSub(ctx: WriteCtx, userId: string, body: Json) {
  const b = strictBody(body, ['when', 'reason'], ['when']);
  if (b.when !== 'period_end' && b.when !== 'now') throw new BadRequest('when must be "period_end" or "now"');
  const reason = optReason(b.reason);
  const { store, square } = ctx.deps;
  return runWrite(ctx, async () => {
    if (!square.configured) return { fail: no(503, 'square_not_configured', 'Square is not configured.') };
    const rows = await store.cancellableWebSubs(userId);
    if (!rows.length) {
      return { fail: no(404, 'no_web_subscription', 'No web (Square) subscription to cancel. App Store / Google Play subscriptions are cancelled by the member in the store.') };
    }
    const results = await square.cancel(rows);
    if (results.every((r) => !r.ok)) {
      return { fail: json({ error: 'processor_failed', reason: results.map((r) => r.error).filter(Boolean).join('; ') || 'Square could not cancel' }, 502) };
    }
    const okSubIds = new Set(results.filter((r) => r.ok).map((r) => r.subscriptionId));
    return {
      action: 'subscription.cancel',
      target: userId,
      args: {
        rowIds: rows.map((r) => r.id),
        revokeRowIds: b.when === 'now' ? rows.filter((r) => okSubIds.has(r.original_transaction_id)).map((r) => r.id) : [],
        extra: {
          when: b.when,
          square: results.map((r) => ({ subscriptionId: r.subscriptionId, ok: r.ok, canceledDate: r.canceledDate, ...(r.error ? { error: r.error } : {}) })),
        },
        detail: { reason, when: b.when },
      },
      mirrorUserId: b.when === 'now' ? userId : undefined,
    };
  });
}

function refund(ctx: WriteCtx, paymentId: string, body: Json) {
  const b = strictBody(body, ['amountCents', 'reason'], ['amountCents', 'reason']);
  if (!Number.isSafeInteger(b.amountCents) || b.amountCents <= 0) throw new BadRequest('amountCents must be a positive integer');
  if (typeof b.reason !== 'string' || !b.reason.trim() || b.reason.length > 192) throw new BadRequest('reason must be 1-192 characters');
  const { square } = ctx.deps;
  return runWrite(ctx, async () => {
    if (!square.configured) return { fail: no(503, 'square_not_configured', 'Square is not configured.') };
    const p = await square.getPayment(paymentId);
    if (!p.ok || !p.data) {
      return { fail: p.status === 404 ? no(404, 'not_found', 'No Square payment with that id.') : json({ error: 'processor_failed', reason: p.error ?? 'Square error' }, 502) };
    }
    const pay = p.data;
    if (pay.status !== 'COMPLETED') return { fail: no(422, 'not_refundable', `Payment status is ${pay.status}.`) };
    if (b.amountCents > pay.amountCents - pay.refundedCents) {
      return { fail: no(422, 'amount_exceeds_refundable', `At most ${pay.amountCents - pay.refundedCents} cents can be refunded.`) };
    }
    const sqKey = await squareRefundKey(ctx.key, sha256Hex);
    const r = await square.refund({ paymentId, amountCents: b.amountCents, currency: pay.currency, reason: b.reason.trim(), squareIdempotencyKey: sqKey });
    if (!r.ok || !r.data) return { fail: json({ error: 'processor_failed', reason: r.error ?? 'Square refused the refund' }, 502) };
    return {
      action: 'payment.refund',
      target: paymentId,
      args: {
        before: { paymentId, amountCents: pay.amountCents, refundedCents: pay.refundedCents },
        after: { paymentId, amountCents: pay.amountCents, refundedCents: pay.refundedCents + r.data.amountCents },
        extra: { refund: { id: r.data.id, amountCents: r.data.amountCents, method: 'square', processorRef: r.data.id, status: r.data.status } },
        detail: { reason: b.reason.trim() },
      },
    };
  });
}

function postModerate(ctx: WriteCtx, postId: string, body: Json, hide: boolean) {
  const b = strictBody(body, ['reason']);
  const reason = optReason(b.reason);
  return runWrite(ctx, async () => ({ action: hide ? 'post.hide' : 'post.restore', target: postId, args: { detail: { reason } } }));
}

function settingsUpdate(ctx: WriteCtx, body: Json) {
  const allowed = SETTING_PLATFORMS.map((p) => `${SETTING_PREFIX}${p}`);
  const b = strictBody(body, allowed);
  const keys = Object.keys(b);
  if (!keys.length) throw new BadRequest('no settings given');
  const changes = keys.map((k) => {
    if (typeof b[k] !== 'boolean') throw new BadRequest(`${k} must be true or false`);
    return { platform: k.slice(SETTING_PREFIX.length), value: b[k] };
  });
  return runWrite(ctx, async () => ({ action: 'settings.update', target: 'ai_policy_settings', args: { changes } }));
}

// ─── Entry ────────────────────────────────────────────────────────────────

/**
 * Serves /admin/*. `path` is the part after /sbbhq-federation (starts "/admin").
 * Reads the raw body itself so the signature covers exactly those bytes.
 */
export async function serveAdmin(deps: AdminDeps, req: Request, path: string, url: URL): Promise<Response> {
  if (deps.secret.length < 32) return no(503, 'federation_disabled', 'SBBHQ_FEDERATION_SECRET is not set.');
  const method = req.method.toUpperCase();
  if (!['GET', 'POST', 'PATCH'].includes(method)) return no(405, 'method_not_allowed', 'GET, POST or PATCH.');

  const raw = method === 'GET' ? '' : await req.text();
  if (raw.length > MAX_BODY_BYTES) return no(413, 'body_too_large', 'Body over 64 KB.');
  const bodySha256 = await sha256Hex(raw);
  const ok = await verifySignature({
    secret: deps.secret,
    method,
    pathAndQuery: `${path}${url.search}`,
    timestamp: req.headers.get('x-sbbhq-timestamp'),
    signature: req.headers.get('x-sbbhq-signature'),
    bodySha256,
    nowMs: (deps.now ?? Date.now)(),
  });
  if (!ok) return json({ error: 'unauthorized' }, 401);

  const seg = path.replace(/^\/admin\/?/, '').split('/').filter(Boolean);
  const nowMs = (deps.now ?? Date.now)();

  try {
    if (method === 'GET') {
      if (seg[0] === 'members' && seg.length === 2 && UUID.test(seg[1])) return await memberDetail(deps, seg[1].toLowerCase());
      if (seg[0] === 'members' && seg.length === 3 && UUID.test(seg[1]) && seg[2] === 'payments') return await memberPayments(deps, seg[1].toLowerCase());
      if (seg.join('/') === 'reports') return await reports(deps, url);
      if (seg.join('/') === 'settings') return await settings(deps);
      if (seg.join('/') === 'finance/summary') return await finance(deps, url);
      return no(404, 'not_supported', 'PepTalk has no such admin route.');
    }

    // Writes: headers, then strict JSON.
    if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      return no(415, 'bad_content_type', 'Content-Type must be application/json.');
    }
    const key = req.headers.get('idempotency-key') ?? '';
    if (!IDEMPOTENCY_KEY.test(key)) return no(400, 'bad_idempotency_key', 'Idempotency-Key is required (1-100 visible ASCII characters).');
    const actor = (req.headers.get('x-sbbhq-actor') ?? '').trim().toLowerCase();
    if (actor.length > 254 || !EMAIL.test(actor)) return no(400, 'bad_actor', 'X-SBBHQ-Actor must be the email of the person who applied the change.');
    let body: Json;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return no(400, 'bad_json', 'Body is not valid JSON.');
    }
    const ctx: WriteCtx = { deps, key, actor, route: `${method} ${path}`, bodySha256 };

    if (seg[0] === 'members' && UUID.test(seg[1] ?? '')) {
      const id = seg[1].toLowerCase();
      const rest = seg.slice(2).join('/');
      if (method === 'POST' && rest === 'comp') return await compSet(ctx, id, body, nowMs);
      if (method === 'POST' && rest === 'comp/remove') return await compRemove(ctx, id, body);
      if (method === 'POST' && rest === 'suspend') return await suspend(ctx, id, body, true);
      if (method === 'POST' && rest === 'unsuspend') return await suspend(ctx, id, body, false);
      if (method === 'POST' && rest === 'password-reset') return await passwordReset(ctx, id, body, nowMs);
      if (method === 'POST' && rest === 'subscription/cancel') return await cancelSub(ctx, id, body);
    }
    if (method === 'POST' && seg[0] === 'payments' && seg.length === 3 && SQUARE_ID.test(seg[1]) && seg[2] === 'refund') {
      return await refund(ctx, seg[1], body);
    }
    if (method === 'POST' && seg[0] === 'posts' && seg.length === 3 && UUID.test(seg[1])) {
      if (seg[2] === 'hide') return await postModerate(ctx, seg[1].toLowerCase(), body, true);
      if (seg[2] === 'restore') return await postModerate(ctx, seg[1].toLowerCase(), body, false);
    }
    if ((method === 'POST' || method === 'PATCH') && seg.join('/') === 'settings') return await settingsUpdate(ctx, body);
    return no(404, 'not_supported', 'PepTalk has no such admin route.');
  } catch (e) {
    if (e instanceof BadRequest) return no(400, 'invalid', e.message);
    throw e;
  }
}

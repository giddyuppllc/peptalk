/**
 * @jest-environment node
 *
 * SBB HQ admin routes (supabase/functions/_shared/sbbhqAdmin.ts): signature
 * (body included for writes), idempotency, one audit row per write, and
 * "processor failure = nothing recorded". The whole request path runs; only
 * the database / Auth / Square are in-memory fakes with the same contract as
 * migration 20261210000500 and sbbhq-federation/adminDeps.ts.
 */
import {
  AdminApplyError,
  type AdminDeps,
  type AdminStore,
  type ClaimResult,
  decideExisting,
  type RequestRow,
  serveAdmin,
  subscriptionStats,
} from '../sbbhqAdmin';
import { constantTimeEqual, hmacHex, sha256Hex, signRequest, verifySignature } from '../sbbhqSignature';
import { financeTotals, squareRefundKey } from '../squareAdmin';

const SECRET = 'x'.repeat(40);
const NOW = Date.parse('2026-12-10T12:00:00Z');
const USER = '11111111-1111-4111-8111-111111111111';
const POST = '22222222-2222-4222-8222-222222222222';
const BASE = 'https://proj.supabase.co/functions/v1/sbbhq-federation';

// ─── Fakes ───────────────────────────────────────────────────────────────

function fakeStore() {
  const requests = new Map<string, RequestRow & { actor: string }>();
  const audit: { actor: string; key: string; action: string; target: string; before: unknown; after: unknown }[] = [];
  const users = new Set([USER]);
  const comps = new Map<string, { tier: string; isActive: boolean; expiresAt: string }>();
  const posts = new Map([[POST, { isDeleted: false, pendingReports: 2 }]]);
  const mirrored: string[] = [];
  const applied: { action: string; args: any }[] = [];

  const store: AdminStore = {
    async claim(key, route, bodySha256, actor): Promise<ClaimResult> {
      const ex = requests.get(key);
      if (!ex) {
        requests.set(key, { route, body_sha256: bodySha256, actor, status: 'in_progress', response_status: null, response: null, claimed_at: new Date(NOW).toISOString() });
        return { state: 'claimed' };
      }
      const d = decideExisting(ex, route, bodySha256, NOW);
      if (d === 'replay') return { state: 'replay', status: ex.response_status ?? 200, response: ex.response };
      if (d === 'stale') return { state: 'claimed' };
      return { state: d };
    },
    async release(key) {
      if (requests.get(key)?.status === 'in_progress') requests.delete(key);
    },
    async apply(key, action, target, args) {
      // Mirrors sbbhq_admin_apply: change + audit + stored answer together.
      const r = requests.get(key);
      if (!r || r.status !== 'in_progress') throw new AdminApplyError('claim_missing');
      let before: any = null;
      let after: any = null;
      if (action === 'member.comp.set') {
        if (!users.has(target)) throw new AdminApplyError('not_found');
        before = comps.get(target) ?? null;
        comps.set(target, { tier: args.tier, isActive: true, expiresAt: args.until });
        after = comps.get(target);
      } else if (action === 'member.comp.remove') {
        before = comps.get(target);
        if (!before?.isActive) throw new AdminApplyError('not_found');
        after = { ...before, isActive: false };
        comps.set(target, after);
      } else if (action === 'post.hide' || action === 'post.restore') {
        before = posts.get(target);
        if (!before) throw new AdminApplyError('not_found');
        after = action === 'post.hide' ? { isDeleted: true, pendingReports: 0 } : { ...before, isDeleted: false };
        posts.set(target, after);
      } else {
        before = args.before ?? null;
        after = args.after ?? null;
      }
      applied.push({ action, args });
      const response = { ok: true, result: { before, after, ...(args.extra ?? {}) } };
      audit.push({ actor: r.actor, key, action, target, before, after });
      requests.set(key, { ...r, status: 'done', response_status: 200, response });
      return response;
    },
    async syncProfileMirror(userId) {
      mirrored.push(userId);
    },
    async cancellableWebSubs(userId) {
      return userId === USER ? [{ id: 'row-1', product_id: 'peptalk_pro_monthly', original_transaction_id: 'sq-sub-1' }] : [];
    },
    async memberDetail() {
      return {
        profile: { username: 'pep', display_name: 'Pep', subscription_tier: 'pro', created_at: '2026-01-01T00:00:00Z' },
        subscriptions: [],
        events: [],
        posts: { total: 3, hidden: 1 },
        audit: [],
      };
    },
    async pendingPostReports() {
      return [
        { id: 'r1', reporter_id: 'a', post_id: POST, comment_id: null, reason: 'spam', notes: null, created_at: 't', post_snapshot: { id: POST, title: 'T', body: 'B', is_deleted: false } },
        { id: 'r2', reporter_id: 'b', post_id: POST, comment_id: null, reason: 'spam', notes: null, created_at: 't', post_snapshot: { id: POST, title: 'T', body: 'B', is_deleted: false } },
      ];
    },
    async settings() {
      return [{ platform: 'ios', approved_rx_label_info: false, updated_at: null, updated_by: 'migration' }];
    },
    async subscriptionRows() {
      return { active: [], events: [] };
    },
  };
  return { store, requests, audit, comps, posts, mirrored, applied };
}

function fakeSquare(over: Partial<AdminDeps['square']> = {}) {
  const calls = { refund: [] as any[], cancel: 0 };
  const square: AdminDeps['square'] = {
    configured: true,
    async cancel(rows) {
      calls.cancel++;
      return rows.map((r) => ({ productId: r.product_id, subscriptionId: r.original_transaction_id, ok: true, canceledDate: '2026-12-31' }));
    },
    async getPayment(id) {
      return { ok: true, status: 200, data: { id, status: 'COMPLETED', amountCents: 4999, refundedCents: 0, currency: 'USD', createdAt: 't', customerId: 'c', orderId: null } };
    },
    async refund(input) {
      calls.refund.push(input);
      return { ok: true, status: 200, data: { id: 'rf-1', status: 'PENDING', amountCents: input.amountCents, paymentId: input.paymentId } };
    },
    async listPayments() {
      return { ok: true, status: 200, data: [] };
    },
    async listRefunds() {
      return { ok: true, status: 200, data: [] };
    },
    async findCustomerId() {
      return { ok: true, status: 200, data: null };
    },
    ...over,
  };
  return { square, calls };
}

function fakeAuth(): AdminDeps['auth'] & { resets: string[] } {
  const resets: string[] = [];
  let banned: string | null = null;
  return {
    resets,
    async getUser(id) {
      return { ok: true, user: id === USER ? { id, email: 'member@example.com', bannedUntil: banned, emailConfirmedAt: 't', lastSignInAt: null, createdAt: 't' } : null };
    },
    async setBan(_id, d) {
      banned = d === 'none' ? null : '2126-12-10T12:00:00Z';
      return { ok: true, bannedUntil: banned };
    },
    async sendPasswordReset(email) {
      resets.push(email);
      return { ok: true };
    },
  };
}

function setup(opts: { shareEmails?: boolean; square?: Partial<AdminDeps['square']> } = {}) {
  const s = fakeStore();
  const sq = fakeSquare(opts.square);
  const auth = fakeAuth();
  const deps: AdminDeps = { secret: SECRET, shareEmails: !!opts.shareEmails, store: s.store, auth, square: sq.square, now: () => NOW };
  return { deps, ...s, sq, auth };
}

async function call(
  deps: AdminDeps,
  method: string,
  pathAndQuery: string,
  body?: unknown,
  o: { key?: string | null; actor?: string | null; signBody?: string; secret?: string; signPath?: string; signMethod?: string; nowMs?: number } = {},
) {
  const raw = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const sig = await signRequest(o.secret ?? SECRET, o.signMethod ?? method, o.signPath ?? pathAndQuery, o.signBody ?? raw, o.nowMs ?? NOW);
  const headers: Record<string, string> = { ...sig, 'Content-Type': 'application/json' };
  if (o.key !== null) headers['Idempotency-Key'] = o.key ?? 'center-1';
  if (o.actor !== null) headers['X-SBBHQ-Actor'] = o.actor ?? 'edward@example.com';
  const url = new URL(BASE + pathAndQuery);
  const req = new Request(url, { method, headers, body: method === 'GET' ? undefined : raw });
  const res = await serveAdmin(deps, req, url.pathname.replace(/^.*\/sbbhq-federation/, ''), url);
  return { status: res.status, body: await res.json(), headers: res.headers };
}

const compBody = { tier: 'pro', until: '2027-01-31T00:00:00Z', reason: 'partner' };

// ─── Signature ───────────────────────────────────────────────────────────

describe('signature', () => {
  it('accepts a correctly signed write', async () => {
    const t = setup();
    const r = await call(t.deps, 'POST', `/admin/members/${USER}/comp`, compBody);
    expect(r.status).toBe(200);
    expect(r.body.result.after).toEqual({ tier: 'pro', isActive: true, expiresAt: '2027-01-31T00:00:00.000Z' });
  });

  it('body tamper → 401 and nothing claimed or written', async () => {
    const t = setup();
    const signed = JSON.stringify(compBody);
    const r = await call(t.deps, 'POST', `/admin/members/${USER}/comp`, { ...compBody, tier: 'plus' }, { signBody: signed });
    expect(r.status).toBe(401);
    expect(t.requests.size).toBe(0);
    expect(t.audit).toHaveLength(0);
    expect(t.comps.size).toBe(0);
  });

  it('a single extra space in the body breaks the signature', async () => {
    const t = setup();
    const raw = JSON.stringify(compBody);
    const r = await call(t.deps, 'POST', `/admin/members/${USER}/comp`, raw + ' ', { signBody: raw });
    expect(r.status).toBe(401);
  });

  it('path, method, secret and clock tamper → 401', async () => {
    const t = setup();
    const p = `/admin/members/${USER}/suspend`;
    expect((await call(t.deps, 'POST', p, {}, { signPath: `/admin/members/${USER}/unsuspend` })).status).toBe(401);
    expect((await call(t.deps, 'POST', p, {}, { signMethod: 'PATCH' })).status).toBe(401);
    expect((await call(t.deps, 'POST', p, {}, { secret: 'y'.repeat(40) })).status).toBe(401);
    expect((await call(t.deps, 'POST', p, {}, { nowMs: NOW - 301_000 })).status).toBe(401);
    expect(t.audit).toHaveLength(0);
  });

  it('missing / malformed signature headers → 401', async () => {
    const t = setup();
    const url = new URL(`${BASE}/admin/settings`);
    const res = await serveAdmin(t.deps, new Request(url, { method: 'GET' }), '/admin/settings', url);
    expect(res.status).toBe(401);
  });

  it('a write signed the read way (no body line) is refused', async () => {
    const ts = String(Math.floor(NOW / 1000));
    const sig = await hmacHex(SECRET, `${ts}\nPOST\n/admin/settings`);
    const ok = await verifySignature({ secret: SECRET, method: 'POST', pathAndQuery: '/admin/settings', timestamp: ts, signature: sig, bodySha256: await sha256Hex('{}'), nowMs: NOW });
    expect(ok).toBe(false);
  });

  it('GET reads keep the original message (no body line) -- the live read connector still verifies', async () => {
    const ts = String(Math.floor(NOW / 1000));
    const sig = await hmacHex(SECRET, `${ts}\nGET\n/summary`);
    expect(await verifySignature({ secret: SECRET, method: 'GET', pathAndQuery: '/summary', timestamp: ts, signature: sig, nowMs: NOW })).toBe(true);
  });

  it('constantTimeEqual: equal only for identical strings (length differences included)', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
    expect(constantTimeEqual('', 'a')).toBe(false);
  });

  it('short secret → 503 for every admin route', async () => {
    const t = setup();
    t.deps.secret = 'short';
    expect((await call(t.deps, 'GET', '/admin/settings', undefined, { secret: 'short' })).status).toBe(503);
  });
});

// ─── Idempotency ─────────────────────────────────────────────────────────

describe('idempotency', () => {
  it('same key + same body → the first answer again, one write, one audit row', async () => {
    const t = setup();
    const a = await call(t.deps, 'POST', `/admin/payments/PAY1/refund`, { amountCents: 1000, reason: 'goodwill' });
    const b = await call(t.deps, 'POST', `/admin/payments/PAY1/refund`, { amountCents: 1000, reason: 'goodwill' });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(b.headers.get('Idempotent-Replayed')).toBe('true');
    expect(t.sq.calls.refund).toHaveLength(1);
    expect(t.audit).toHaveLength(1);
  });

  it('same key + different body → 409 idempotency_mismatch, nothing written', async () => {
    const t = setup();
    await call(t.deps, 'POST', `/admin/payments/PAY1/refund`, { amountCents: 1000, reason: 'goodwill' });
    const b = await call(t.deps, 'POST', `/admin/payments/PAY1/refund`, { amountCents: 2000, reason: 'goodwill' });
    expect(b.status).toBe(409);
    expect(b.body.error).toBe('idempotency_mismatch');
    expect(t.sq.calls.refund).toHaveLength(1);
    expect(t.audit).toHaveLength(1);
  });

  it('same key on a different route → 409', async () => {
    const t = setup();
    await call(t.deps, 'POST', `/admin/posts/${POST}/hide`, {});
    const b = await call(t.deps, 'POST', `/admin/posts/${POST}/restore`, {});
    expect(b.status).toBe(409);
    expect(t.posts.get(POST)?.isDeleted).toBe(true);
  });

  it('different keys → two writes', async () => {
    const t = setup();
    await call(t.deps, 'POST', `/admin/posts/${POST}/hide`, {}, { key: 'k1' });
    await call(t.deps, 'POST', `/admin/posts/${POST}/restore`, {}, { key: 'k2' });
    expect(t.audit.map((a) => a.action)).toEqual(['post.hide', 'post.restore']);
  });

  it('a running claim → 503 in_progress (center retries)', async () => {
    const t = setup();
    t.requests.set('center-1', { route: `POST /admin/posts/${POST}/hide`, body_sha256: await sha256Hex('{}'), actor: 'a@b.co', status: 'in_progress', response_status: null, response: null, claimed_at: new Date(NOW - 5_000).toISOString() });
    const r = await call(t.deps, 'POST', `/admin/posts/${POST}/hide`, {});
    expect(r.status).toBe(503);
    expect(t.posts.get(POST)?.isDeleted).toBe(false);
  });

  it('decideExisting: mismatch / replay / in_progress / stale', () => {
    const row: RequestRow = { route: 'R', body_sha256: 'h', status: 'in_progress', response_status: null, response: null, claimed_at: new Date(NOW - 1_000).toISOString() };
    expect(decideExisting(row, 'R', 'other', NOW)).toBe('mismatch');
    expect(decideExisting(row, 'R2', 'h', NOW)).toBe('mismatch');
    expect(decideExisting(row, 'R', 'h', NOW)).toBe('in_progress');
    expect(decideExisting({ ...row, claimed_at: new Date(NOW - 121_000).toISOString() }, 'R', 'h', NOW)).toBe('stale');
    expect(decideExisting({ ...row, status: 'done' }, 'R', 'h', NOW)).toBe('replay');
  });

  it('Idempotency-Key and X-SBBHQ-Actor are required', async () => {
    const t = setup();
    expect((await call(t.deps, 'POST', `/admin/posts/${POST}/hide`, {}, { key: null })).body.error).toBe('bad_idempotency_key');
    expect((await call(t.deps, 'POST', `/admin/posts/${POST}/hide`, {}, { key: 'k'.repeat(101) })).body.error).toBe('bad_idempotency_key');
    expect((await call(t.deps, 'POST', `/admin/posts/${POST}/hide`, {}, { actor: null })).body.error).toBe('bad_actor');
    expect((await call(t.deps, 'POST', `/admin/posts/${POST}/hide`, {}, { actor: 'not-an-email' })).body.error).toBe('bad_actor');
    expect(t.requests.size).toBe(0);
  });
});

// ─── Audit ───────────────────────────────────────────────────────────────

describe('audit', () => {
  it('every write leaves exactly one audit row with actor, before and after', async () => {
    const t = setup();
    await call(t.deps, 'POST', `/admin/members/${USER}/comp`, compBody, { key: 'a1', actor: 'Edward@Example.com' });
    await call(t.deps, 'POST', `/admin/members/${USER}/comp/remove`, {}, { key: 'a2' });
    await call(t.deps, 'POST', `/admin/members/${USER}/suspend`, { reason: 'abuse' }, { key: 'a3' });
    await call(t.deps, 'POST', `/admin/members/${USER}/unsuspend`, {}, { key: 'a4' });
    await call(t.deps, 'POST', `/admin/members/${USER}/password-reset`, {}, { key: 'a5' });
    await call(t.deps, 'POST', `/admin/members/${USER}/subscription/cancel`, { when: 'period_end' }, { key: 'a6' });
    await call(t.deps, 'POST', `/admin/posts/${POST}/hide`, {}, { key: 'a7' });
    await call(t.deps, 'POST', '/admin/settings', { 'aimee.approvedRxLabelInfo.ios': true }, { key: 'a8' });
    await call(t.deps, 'POST', '/admin/payments/PAY1/refund', { amountCents: 500, reason: 'x' }, { key: 'a9' });
    expect(t.audit.map((a) => [a.key, a.action])).toEqual([
      ['a1', 'member.comp.set'],
      ['a2', 'member.comp.remove'],
      ['a3', 'member.suspend'],
      ['a4', 'member.unsuspend'],
      ['a5', 'member.password_reset'],
      ['a6', 'subscription.cancel'],
      ['a7', 'post.hide'],
      ['a8', 'settings.update'],
      ['a9', 'payment.refund'],
    ]);
    expect(t.audit[0].actor).toBe('edward@example.com');
    expect(t.audit[2].before).toEqual({ bannedUntil: null });
    expect(t.audit[2].after).toEqual({ bannedUntil: '2126-12-10T12:00:00Z' });
    expect(t.audit[6]).toMatchObject({ before: { isDeleted: false, pendingReports: 2 }, after: { isDeleted: true, pendingReports: 0 } });
    expect(t.audit[8]).toMatchObject({ before: { refundedCents: 0 }, after: { refundedCents: 500 } });
    expect(t.auth.resets).toEqual(['member@example.com']);
    // comp set / remove re-derive the profile mirror
    expect(t.mirrored).toEqual([USER, USER]);
  });

  it('a missing target answers 404 and records nothing (claim released)', async () => {
    const t = setup();
    const r = await call(t.deps, 'POST', `/admin/members/${USER}/comp/remove`, {});
    expect(r.status).toBe(404);
    expect(t.audit).toHaveLength(0);
    expect(t.requests.size).toBe(0);
  });
});

// ─── Money: failure records nothing ──────────────────────────────────────

describe('refund', () => {
  it('Square refuses → 502 processor_failed, nothing recorded; same key retried later succeeds', async () => {
    let fail = true;
    const t = setup({
      square: {
        async refund(input) {
          if (fail) return { ok: false, status: 500, data: null, error: 'INTERNAL_SERVER_ERROR' };
          return { ok: true, status: 200, data: { id: 'rf-9', status: 'COMPLETED', amountCents: input.amountCents, paymentId: input.paymentId } };
        },
      },
    });
    const r = await call(t.deps, 'POST', '/admin/payments/PAY1/refund', { amountCents: 1000, reason: 'dup charge' });
    expect(r.status).toBe(502);
    expect(r.body.error).toBe('processor_failed');
    expect(t.audit).toHaveLength(0);
    expect(t.requests.size).toBe(0);
    expect(t.applied).toHaveLength(0);

    fail = false;
    const ok = await call(t.deps, 'POST', '/admin/payments/PAY1/refund', { amountCents: 1000, reason: 'dup charge' });
    expect(ok.status).toBe(200);
    expect(ok.body.result.refund).toEqual({ id: 'rf-9', amountCents: 1000, method: 'square', processorRef: 'rf-9', status: 'COMPLETED' });
    expect(t.audit).toHaveLength(1);
  });

  it('payment lookup failure → 502, nothing recorded, no refund attempted', async () => {
    const t = setup({ square: { async getPayment() { return { ok: false, status: 503, data: null, error: 'down' }; } } });
    const r = await call(t.deps, 'POST', '/admin/payments/PAY1/refund', { amountCents: 1000, reason: 'x' });
    expect(r.status).toBe(502);
    expect(t.sq.calls.refund).toHaveLength(0);
    expect(t.audit).toHaveLength(0);
  });

  it('more than is refundable → 422 before Square is called', async () => {
    const t = setup();
    const r = await call(t.deps, 'POST', '/admin/payments/PAY1/refund', { amountCents: 5000, reason: 'x' });
    expect(r.status).toBe(422);
    expect(t.sq.calls.refund).toHaveLength(0);
    expect(t.requests.size).toBe(0);
  });

  it('Square gets a stable idempotency key derived from the center key (≤ 45 chars)', async () => {
    const t = setup();
    await call(t.deps, 'POST', '/admin/payments/PAY1/refund', { amountCents: 100, reason: 'x' }, { key: 'K-1' });
    const k = await squareRefundKey('K-1', sha256Hex);
    expect(t.sq.calls.refund[0].squareIdempotencyKey).toBe(k);
    expect(k.length).toBeLessThanOrEqual(45);
    expect(await squareRefundKey('K-2', sha256Hex)).not.toBe(k);
  });

  it('strict body: unknown field / non-integer cents → 400, nothing claimed', async () => {
    const t = setup();
    expect((await call(t.deps, 'POST', '/admin/payments/PAY1/refund', { amountCents: 100, reason: 'x', restock: true })).status).toBe(400);
    expect((await call(t.deps, 'POST', '/admin/payments/PAY1/refund', { amountCents: 10.5, reason: 'x' })).status).toBe(400);
    expect(t.requests.size).toBe(0);
  });
});

describe('cancel', () => {
  it('every Square cancel failing → 502, nothing recorded', async () => {
    const t = setup({ square: { async cancel(rows) { return rows.map((r) => ({ productId: r.product_id, subscriptionId: r.original_transaction_id, ok: false, canceledDate: null, error: 'nope' })); } } });
    const r = await call(t.deps, 'POST', `/admin/members/${USER}/subscription/cancel`, { when: 'now' });
    expect(r.status).toBe(502);
    expect(t.audit).toHaveLength(0);
    expect(t.requests.size).toBe(0);
  });

  it('"now" ends access on the rows Square confirmed; "period_end" leaves access', async () => {
    const t = setup();
    await call(t.deps, 'POST', `/admin/members/${USER}/subscription/cancel`, { when: 'now' }, { key: 'c1' });
    await call(t.deps, 'POST', `/admin/members/${USER}/subscription/cancel`, { when: 'period_end' }, { key: 'c2' });
    expect(t.applied[0].args.revokeRowIds).toEqual(['row-1']);
    expect(t.applied[1].args.revokeRowIds).toEqual([]);
    expect(t.mirrored).toEqual([USER]);
  });
});

// ─── Reads ───────────────────────────────────────────────────────────────

describe('reads', () => {
  it('member email only with SBBHQ_SHARE_EMAILS=true', async () => {
    expect((await call(setup().deps, 'GET', `/admin/members/${USER}`)).body.email).toBeNull();
    expect((await call(setup({ shareEmails: true }).deps, 'GET', `/admin/members/${USER}`)).body.email).toBe('member@example.com');
  });

  it('reports carry the distinct reporter count', async () => {
    const r = await call(setup().deps, 'GET', '/admin/reports');
    expect(r.body.reports.map((x: any) => x.reporterCount)).toEqual([2, 2]);
  });

  it('settings lists only the existing Aimee switches; unknown keys refused', async () => {
    const t = setup();
    const s = await call(t.deps, 'GET', '/admin/settings');
    expect(Object.keys(s.body)).toEqual(['aimee.approvedRxLabelInfo.ios', 'aimee.approvedRxLabelInfo.android', 'aimee.approvedRxLabelInfo.web']);
    expect(s.body['aimee.approvedRxLabelInfo.ios'].value).toBe(false);
    expect((await call(t.deps, 'POST', '/admin/settings', { freeMessageCap: 99 })).status).toBe(400);
    expect((await call(t.deps, 'POST', '/admin/settings', { 'aimee.approvedRxLabelInfo.ios': 'yes' }, { key: 'z' })).status).toBe(400);
  });

  it('store routes answer 404 not_supported', async () => {
    expect((await call(setup().deps, 'GET', '/admin/products')).body.error).toBe('not_supported');
  });

  it('finance totals: COMPLETED USD only, refunds netted, by day', () => {
    const t = financeTotals(
      [
        { status: 'COMPLETED', amount_money: { amount: 999, currency: 'USD' }, created_at: '2026-12-01T10:00:00Z' },
        { status: 'COMPLETED', amount_money: { amount: 4999, currency: 'USD' }, created_at: '2026-12-01T11:00:00Z' },
        { status: 'FAILED', amount_money: { amount: 4999, currency: 'USD' }, created_at: '2026-12-02T11:00:00Z' },
      ],
      [{ status: 'COMPLETED', amount_money: { amount: 999, currency: 'USD' } }, { status: 'PENDING', amount_money: { amount: 50, currency: 'USD' } }],
    );
    expect(t).toEqual({ grossCents: 5998, refundsCents: 999, netCents: 4999, payments: 2, byDay: [{ date: '2026-12-01', grossCents: 5998, payments: 2 }] });
  });

  it('subscription stats count comps separately and skip expired rows', () => {
    const s = subscriptionStats(
      [
        { tier: 'pro', platform: 'web', product_id: 'peptalk_pro_monthly', payment_state: 'paid', expires_at: '2027-01-01T00:00:00Z' },
        { tier: 'pro', platform: 'web', product_id: 'sbbhq_comp', payment_state: null, expires_at: '2027-01-01T00:00:00Z' },
        { tier: 'plus', platform: 'ios', product_id: 'peptalk_plus_monthly', payment_state: null, expires_at: '2026-01-01T00:00:00Z' },
      ],
      [{ event_type: 'renewal', platform: 'ios' }],
      NOW,
    );
    expect(s).toEqual({ activeByTier: { pro: 1 }, activeByPlatform: { web: 1 }, comps: 1, paidWeb: 1, eventsInWindow: { 'ios:renewal': 1 } });
  });
});

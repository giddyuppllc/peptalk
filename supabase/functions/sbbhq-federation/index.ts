/**
 * SBB HQ federation (2026-12-10): read-only numbers for the SBB HQ command center.
 * Contract: docs/peptalk-federation-contract.md in giddyuppllc/brand-command.
 *
 * Reads: GET /health, /summary, /members. HMAC-signed requests from SBB HQ.
 * Admin (2026-12-10): /admin/* -- member detail, comps, suspend, password
 * reset, Square cancel / refund, community moderation, Aimee settings, finance.
 * See _shared/sbbhqAdmin.ts. Writes sign the body hash too (_shared/sbbhqSignature.ts)
 * and need Idempotency-Key + X-SBBHQ-Actor (migration 20261210000500).
 * Deploy with verify_jwt = false for this function (the signature is its auth).
 *
 * Env:
 *   SBBHQ_FEDERATION_SECRET   required, >= 32 chars (same value as the center's PepTalk connector secret)
 *   SBBHQ_TIER_PRICES_CENTS   optional, e.g. {"plus":999,"pro":1999} — PepTalk's own monthly prices; omit = mrrCents null
 *   SBBHQ_SHARE_EMAILS        optional, "true" only if the partners agreed to share member emails
 *   SQUARE_ACCESS_TOKEN, SQUARE_ENV, SQUARE_LOCATION_ID   (already set for square-*; admin money routes)
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (provided by Supabase)
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { verifySignature } from '../_shared/sbbhqSignature.ts';
import { serveAdmin } from '../_shared/sbbhqAdmin.ts';
import { adminDeps } from './adminDeps.ts';

const SECRET = Deno.env.get('SBBHQ_FEDERATION_SECRET') ?? '';
const SHARE_EMAILS = Deno.env.get('SBBHQ_SHARE_EMAILS') === 'true';
const PRICES: Record<string, number> | null = (() => {
  try {
    const v = JSON.parse(Deno.env.get('SBBHQ_TIER_PRICES_CENTS') ?? 'null');
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
})();

const db = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', { auth: { persistSession: false } });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

/** GET reads: "<ts>\n<METHOD>\n<path?query>", where path is the part after /functions/v1/sbbhq-federation. */
function verified(req: Request, _url: URL, pathAndQuery: string): Promise<boolean> {
  return verifySignature({
    secret: SECRET,
    method: req.method,
    pathAndQuery,
    timestamp: req.headers.get('x-sbbhq-timestamp'),
    signature: req.headers.get('x-sbbhq-signature'),
  });
}

type Sub = { user_id: string; tier: string; platform: string | null; expires_at: string | null; created_at: string };
type Status = 'active' | 'grace' | 'cancelling' | 'expired' | 'none';

async function activeSubs(userIds?: string[]): Promise<Map<string, Sub>> {
  const nowIso = new Date().toISOString();
  let q = db.from('subscriptions').select('user_id,tier,platform,expires_at,created_at').eq('is_active', true).or(`expires_at.is.null,expires_at.gt.${nowIso}`);
  if (userIds) q = q.in('user_id', userIds);
  const { data, error } = await q;
  if (error) throw error;
  const best = new Map<string, Sub>();
  for (const s of (data ?? []) as Sub[]) {
    const cur = best.get(s.user_id);
    if (!cur || (cur.tier !== 'pro' && s.tier === 'pro')) best.set(s.user_id, s);
  }
  return best;
}

/** Newest subscription event type per user (chunks of 500 ids). */
async function newestEvent(userIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < userIds.length; i += 500) {
    const { data, error } = await db
      .from('subscription_events')
      .select('user_id,event_type,created_at')
      .in('user_id', userIds.slice(i, i + 500))
      .order('created_at', { ascending: false });
    if (error) throw error;
    for (const e of data ?? []) if (!out.has(e.user_id)) out.set(e.user_id, e.event_type);
  }
  return out;
}

function statusOf(sub: Sub | undefined, event: string | undefined, everSubscribed: boolean): Status {
  if (!sub) return everSubscribed ? 'expired' : 'none';
  if (event === 'grace_period_started' || event === 'on_hold') return 'grace';
  if (event === 'cancellation') return 'cancelling';
  return 'active';
}

async function summary() {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const [{ count: total, error: e1 }, { count: new30d, error: e2 }] = await Promise.all([
    db.from('profiles').select('id', { count: 'exact', head: true }),
    db.from('profiles').select('id', { count: 'exact', head: true }).gte('created_at', since),
  ]);
  if (e1 || e2) throw e1 ?? e2;
  const subs = await activeSubs();
  const events = await newestEvent([...subs.keys()]);
  const byTier: Record<string, number> = {};
  const byPlatform: Record<string, number> = {};
  let pastDue = 0;
  let cancelling = 0;
  let mrr = 0;
  for (const [uid, s] of subs) {
    byTier[s.tier] = (byTier[s.tier] ?? 0) + 1;
    const p = s.platform ?? 'unknown';
    byPlatform[p] = (byPlatform[p] ?? 0) + 1;
    const st = statusOf(s, events.get(uid), true);
    if (st === 'grace') pastDue++;
    if (st === 'cancelling') cancelling++;
    if (PRICES && typeof PRICES[s.tier] === 'number') mrr += PRICES[s.tier];
  }
  return {
    asOf: new Date().toISOString(),
    members: { total: total ?? 0, new30d: new30d ?? 0 },
    subscriptions: { active: subs.size, byTier, byPlatform, pastDue, cancelling },
    revenue: { currency: 'USD', mrrCents: PRICES ? mrr : null, last30dCents: null },
  };
}

async function members(url: URL) {
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 200);
  const tier = url.searchParams.get('tier');
  const cursor = url.searchParams.get('cursor');
  let q = db.from('profiles').select('id,email,subscription_tier,created_at').order('created_at', { ascending: false }).order('id', { ascending: false }).limit(limit + 1);
  if (tier && /^(free|plus|pro)$/.test(tier)) q = q.eq('subscription_tier', tier);
  if (cursor) {
    const [ts, id] = atob(cursor).split('|');
    if (!ts || !id) return json({ error: 'bad_cursor' }, 400);
    q = q.or(`created_at.lt.${ts},and(created_at.eq.${ts},id.lt.${id})`);
  }
  const { data, error } = await q;
  if (error) throw error;
  const rows = (data ?? []).slice(0, limit);
  const ids = rows.map((r) => r.id);
  const subs = await activeSubs(ids);
  const events = await newestEvent(ids);
  const { data: anySub } = await db.from('subscriptions').select('user_id').in('user_id', ids);
  const ever = new Set((anySub ?? []).map((r) => r.user_id));
  const last = rows.at(-1);
  return json({
    members: rows.map((r) => {
      const s = subs.get(r.id);
      return {
        id: r.id,
        email: SHARE_EMAILS ? (r.email ?? null) : null,
        tier: s?.tier ?? r.subscription_tier ?? 'free',
        status: statusOf(s, events.get(r.id), ever.has(r.id)),
        platform: s?.platform ?? null,
        memberSince: r.created_at,
        renewsAt: s?.expires_at ?? null,
      };
    }),
    nextCursor: (data ?? []).length > limit && last ? btoa(`${last.created_at}|${last.id}`) : null,
  });
}

const ADMIN = adminDeps(db, SECRET, SHARE_EMAILS);

Deno.serve(async (req) => {
  const url = new URL(req.url);
  // Path after the function name, e.g. "/summary".
  const path = url.pathname.replace(/^.*\/sbbhq-federation/, '') || '/';
  if (path === '/admin' || path.startsWith('/admin/')) {
    try {
      return await serveAdmin(ADMIN, req, path, url);
    } catch (e) {
      console.error(JSON.stringify({ scope: 'sbbhq-federation-admin', msg: (e as Error).message }));
      return json({ error: 'server_error' }, 500);
    }
  }
  if (req.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
  if (SECRET.length < 32) return json({ error: 'federation_disabled' }, 503);
  const pathAndQuery = `${path}${url.search}`;
  if (!(await verified(req, url, pathAndQuery))) return json({ error: 'unauthorized' }, 401);
  try {
    if (path === '/health') return json({ ok: true, version: 1 });
    if (path === '/summary') return json(await summary());
    if (path === '/members') return await members(url);
    return json({ error: 'not_found' }, 404);
  } catch (e) {
    console.error(JSON.stringify({ scope: 'sbbhq-federation', msg: (e as Error).message }));
    return json({ error: 'server_error' }, 500);
  }
});

/**
 * Real I/O for the SBB HQ admin routes (_shared/sbbhqAdmin.ts): Supabase
 * (service role) for the database and Auth, Square for money.
 */
// deno-lint-ignore-file no-explicit-any
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { AdminApplyError, type AdminDeps, type AdminStore, type AuthPort, type ClaimResult, decideExisting, type RequestRow, type SquarePort } from '../_shared/sbbhqAdmin.ts';
import { cancellableWebSubs, cancelSquareSubscriptions, squareBase } from '../_shared/squareCancel.ts';
import { findSquareCustomerId, getSquarePayment, listSquarePayments, listSquareRefunds, refundSquarePayment } from '../_shared/squareAdmin.ts';
import { resolveEffectiveTier } from '../_shared/effectiveTier.ts';

function store(db: SupabaseClient): AdminStore {
  return {
    async claim(key, route, bodySha256, actor): Promise<ClaimResult> {
      const { data: ins, error: insErr } = await db
        .from('sbbhq_admin_requests')
        .upsert({ idempotency_key: key, route, body_sha256: bodySha256, actor }, { onConflict: 'idempotency_key', ignoreDuplicates: true })
        .select('idempotency_key');
      if (insErr) throw insErr;
      if (ins?.length) return { state: 'claimed' };
      const { data: ex, error } = await db
        .from('sbbhq_admin_requests')
        .select('route, body_sha256, status, response_status, response, claimed_at')
        .eq('idempotency_key', key)
        .maybeSingle();
      if (error) throw error;
      if (!ex) return this.claim(key, route, bodySha256, actor); // released between the two calls
      const d = decideExisting(ex as RequestRow, route, bodySha256, Date.now());
      if (d === 'mismatch') return { state: 'mismatch' };
      if (d === 'replay') return { state: 'replay', status: ex.response_status ?? 200, response: ex.response };
      if (d === 'in_progress') return { state: 'in_progress' };
      // A claim left behind by a crashed run: take it over, only if nobody else did.
      const { data: took, error: takeErr } = await db
        .from('sbbhq_admin_requests')
        .update({ claimed_at: new Date().toISOString(), actor })
        .eq('idempotency_key', key)
        .eq('status', 'in_progress')
        .eq('claimed_at', ex.claimed_at)
        .select('idempotency_key');
      if (takeErr) throw takeErr;
      return took?.length ? { state: 'claimed' } : { state: 'in_progress' };
    },

    async release(key) {
      const { error } = await db.from('sbbhq_admin_requests').delete().eq('idempotency_key', key).eq('status', 'in_progress');
      if (error) throw error;
    },

    async apply(key, action, target, args) {
      const { data, error } = await db.rpc('sbbhq_admin_apply', { p_key: key, p_action: action, p_target: target, p_args: args });
      if (error) {
        const m = /sbbhq:([a-z_]+)/.exec(error.message ?? '');
        if (m) throw new AdminApplyError(m[1]);
        throw error;
      }
      return data;
    },

    async syncProfileMirror(userId) {
      // Same mirror upkeep as square-webhook / apple-notifications.
      const tier = await resolveEffectiveTier(db, userId, { profileTier: null });
      const { error } = await db
        .from('profiles')
        .update({ subscription_tier: tier, is_pro: tier === 'pro', is_plus: tier === 'plus' })
        .eq('id', userId);
      if (error) console.warn('[sbbhq-federation] profile mirror update failed:', error.message);
    },

    async cancellableWebSubs(userId) {
      const { data, error } = await cancellableWebSubs(db, userId);
      if (error) throw error;
      return data ?? [];
    },

    async memberDetail(userId) {
      const [p, s, e, total, hidden, a] = await Promise.all([
        db.from('profiles').select('username, display_name, subscription_tier, created_at').eq('id', userId).maybeSingle(),
        db.from('subscriptions').select('id, product_id, tier, platform, is_active, expires_at, payment_state, created_at').eq('user_id', userId).order('created_at', { ascending: false }),
        db.from('subscription_events').select('event_type, platform, product_id, created_at').eq('user_id', userId).order('created_at', { ascending: false }).limit(20),
        db.from('community_posts').select('id', { count: 'exact', head: true }).eq('user_id', userId),
        db.from('community_posts').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('is_deleted', true),
        db.from('sbbhq_admin_audit').select('created_at, actor, action, before, after').eq('target_type', 'member').eq('target_id', userId).order('created_at', { ascending: false }).limit(20),
      ]);
      const err = p.error ?? s.error ?? e.error ?? total.error ?? hidden.error;
      if (err) throw err;
      // Audit rows for subscription.* also target the member id.
      const { data: subAudit } = await db.from('sbbhq_admin_audit').select('created_at, actor, action, before, after').eq('target_type', 'subscription').eq('target_id', userId).order('created_at', { ascending: false }).limit(20);
      const audit = [...(a.data ?? []), ...(subAudit ?? [])].sort((x, y) => String(y.created_at).localeCompare(String(x.created_at))).slice(0, 20);
      return {
        profile: p.data,
        subscriptions: s.data ?? [],
        events: e.data ?? [],
        posts: { total: total.count ?? 0, hidden: hidden.count ?? 0 },
        audit,
      };
    },

    async pendingPostReports(limit) {
      const { data, error } = await db
        .from('community_reports')
        .select(`
          id, reporter_id, reason, notes, status, created_at, post_id, comment_id,
          post_snapshot:community_posts!community_reports_post_id_fkey ( id, title, body, is_deleted )
        `)
        .eq('status', 'pending')
        .not('post_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) throw error;
      return data ?? [];
    },

    async settings() {
      const { data, error } = await db.from('ai_policy_settings').select('platform, approved_rx_label_info, updated_at, updated_by');
      if (error) throw error;
      return data ?? [];
    },

    async subscriptionRows(fromIso, toIso) {
      const [a, e] = await Promise.all([
        db.from('subscriptions').select('tier, platform, product_id, payment_state, expires_at').eq('is_active', true),
        db.from('subscription_events').select('event_type, platform').gte('created_at', fromIso).lt('created_at', toIso).limit(10000),
      ]);
      if (a.error || e.error) throw a.error ?? e.error;
      return { active: a.data ?? [], events: e.data ?? [] };
    },
  };
}

function auth(db: SupabaseClient): AuthPort {
  const view = (u: any) => ({
    id: u.id,
    email: u.email ?? null,
    bannedUntil: u.banned_until ?? null,
    emailConfirmedAt: u.email_confirmed_at ?? null,
    lastSignInAt: u.last_sign_in_at ?? null,
    createdAt: u.created_at ?? null,
  });
  return {
    async getUser(id) {
      const { data, error } = await db.auth.admin.getUserById(id);
      if (error) {
        if ((error as any).status === 404 || /not.?found/i.test(error.message)) return { ok: true, user: null };
        return { ok: false, error: error.message };
      }
      return { ok: true, user: data?.user ? view(data.user) : null };
    },
    async setBan(id, duration) {
      const { data, error } = await db.auth.admin.updateUserById(id, { ban_duration: duration });
      if (error) return { ok: false, error: error.message };
      return { ok: true, bannedUntil: (data?.user as any)?.banned_until ?? null };
    },
    async sendPasswordReset(email) {
      // Supabase Auth's own recovery email and template; no custom mail.
      const { error } = await db.auth.resetPasswordForEmail(email);
      if (error) return { ok: false, status: (error as any).status ?? 500, error: error.message };
      return { ok: true };
    },
  };
}

function square(): SquarePort {
  const token = Deno.env.get('SQUARE_ACCESS_TOKEN') ?? '';
  const base = squareBase(Deno.env.get('SQUARE_ENV') ?? 'sandbox');
  const locationId = Deno.env.get('SQUARE_LOCATION_ID') || undefined;
  const opts = { token, base };
  return {
    configured: token.length > 0,
    locationId,
    cancel: (rows) => cancelSquareSubscriptions(rows, { token, base, tag: 'sbbhq-federation' }),
    getPayment: (id) => getSquarePayment(opts, id),
    refund: (input) => refundSquarePayment(opts, input),
    listPayments: (p) => listSquarePayments(opts, { ...p, locationId }),
    listRefunds: (p) => listSquareRefunds(opts, { ...p, locationId }),
    findCustomerId: (userId) => findSquareCustomerId(opts, userId),
  };
}

export function adminDeps(db: SupabaseClient, secret: string, shareEmails: boolean): AdminDeps {
  return { secret, shareEmails, store: store(db), auth: auth(db), square: square() };
}

/**
 * community-moderate — admin-only review queue actions.
 *
 * Admins identified by BETA_TESTER_EMAILS allowlist (same allowlist as
 * the AI features — keeps "internal team" semantics consistent without
 * a separate admins table). Actions:
 *   - dismiss: mark report as dismissed, leave content visible
 *   - delete:  soft-delete the reported content + mark report actioned
 *   - approve_topic / reject_topic: handle pending topic suggestions
 *
 * Deploy: supabase functions deploy community-moderate
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { reportError } from '../_shared/sentry.ts';
import { withReporterCounts } from '../_shared/reportCounts.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Unauthorized' }, 401);
    const token = authHeader.replace('Bearer ', '');

    const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
    if (authErr || !user) return json({ error: 'Invalid session' }, 401);

    // Admin gate — reads ADMIN_EMAILS secret (separate from
    // BETA_TESTER_EMAILS). The previous version conflated the two,
    // which meant any beta tester added for free Grok access could
    // also soft-delete arbitrary community posts. P0 from Wave 76.10
    // schema audit.
    //
    // NO BETA_TESTER_EMAILS fallback: if ADMIN_EMAILS is unset the gate fails
    // CLOSED (zero admins) rather than promoting every beta tester (the broad
    // free-Grok allowlist) to a moderator who could soft-delete arbitrary posts
    // or manipulate the topic taxonomy.
    const adminCsv = Deno.env.get('ADMIN_EMAILS') ?? '';
    const ADMIN_EMAILS = new Set<string>(
      adminCsv.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    );
    const isAdmin = !!user.email && ADMIN_EMAILS.has(user.email.toLowerCase());
    if (!isAdmin) return json({ error: 'Admin only' }, 403);

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action ?? '');
    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
    const nowIso = new Date().toISOString();

    // ── Queue read ───────────────────────────────────────────────────────
    // The admin screen used to read community_reports / community_topics /
    // community_live_message_reports with the ADMIN'S OWN client, where RLS
    // only returns the reports that admin filed and only approved topics --
    // so the queue showed (almost) nothing. Reports no longer auto-delete at
    // 3 (migration 20261210000400), which makes this queue the only path, so
    // it now reads with the service role behind the admin gate above.
    if (action === 'list') {
      const [rep, top, live] = await Promise.all([
        admin
          .from('community_reports')
          .select(`
            id, reporter_id, reason, notes, status, created_at,
            post_id, comment_id,
            post_snapshot:community_posts!community_reports_post_id_fkey ( id, title, body, is_deleted ),
            comment_snapshot:community_comments!community_reports_comment_id_fkey ( id, body, is_deleted )
          `)
          .eq('status', 'pending')
          .order('created_at', { ascending: false })
          .limit(200),
        admin
          .from('community_topics')
          .select('id, slug, name, description, status, suggested_by, created_at')
          .eq('status', 'pending_review')
          .order('created_at', { ascending: false }),
        admin
          .from('community_live_message_reports')
          .select(`
            id, message_id, reason, status, created_at,
            message_snapshot:community_live_messages!community_live_message_reports_message_id_fkey ( id, body, user_id, is_deleted, event_id )
          `)
          .eq('status', 'pending')
          .order('created_at', { ascending: false })
          .limit(100),
      ]);
      if (rep.error || top.error || live.error) {
        throw rep.error ?? top.error ?? live.error;
      }
      return json({
        reports: withReporterCounts(rep.data ?? []),
        topics: top.data ?? [],
        liveReports: live.data ?? [],
      });
    }

    if (action === 'dismiss') {
      const reportId = String(body?.reportId ?? '');
      if (!reportId) return json({ error: 'reportId required' }, 400);
      // Dismiss every pending report against the same target, not just this
      // row -- with several reporters the rest would sit pending forever
      // (same sweep 'delete' already does).
      const { data: rep } = await admin
        .from('community_reports')
        .select('post_id, comment_id')
        .eq('id', reportId)
        .maybeSingle();
      if (!rep) return json({ error: 'Report not found' }, 404);
      let q = admin
        .from('community_reports')
        .update({ status: 'dismissed', resolved_at: nowIso, resolved_by: user.id })
        .eq('status', 'pending');
      q = rep.post_id ? q.eq('post_id', rep.post_id)
        : rep.comment_id ? q.eq('comment_id', rep.comment_id)
        : q.eq('id', reportId);
      const { error } = await q;
      if (error) throw error;
      return json({ ok: true });
    }

    // ── Live-chat reports ────────────────────────────────────────────────
    // community_live_message_reports had a writer (community-live-report-
    // message) and no reader anywhere in the repo. Reports piled up where
    // nobody could see them while the live room told users "moderators review
    // every report" — a claim an App Store reviewer can check, and a promise
    // we were not keeping. These two actions give that table a reader.
    if (action === 'dismiss_live') {
      const reportId = String(body?.reportId ?? '');
      if (!reportId) return json({ error: 'reportId required' }, 400);
      const { error } = await admin
        .from('community_live_message_reports')
        .update({ status: 'dismissed', resolved_at: nowIso, resolved_by: user.id })
        .eq('id', reportId);
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === 'delete_live') {
      const reportId = String(body?.reportId ?? '');
      if (!reportId) return json({ error: 'reportId required' }, 400);

      const { data: report } = await admin
        .from('community_live_message_reports')
        .select('message_id')
        .eq('id', reportId)
        .maybeSingle();
      if (!report) return json({ error: 'Report not found' }, 404);

      // Soft-delete, matching what the in-room host delete does. Realtime is
      // subscribed to UPDATEs on this table, so every client watching the
      // event sees the message disappear immediately rather than on reload.
      if (report.message_id) {
        const { error: delErr } = await admin
          .from('community_live_messages')
          .update({ is_deleted: true })
          .eq('id', report.message_id);
        if (delErr) throw delErr;
      }

      // Resolve every report against that message, not just the one actioned —
      // otherwise a message reported by five people leaves four rows pending
      // forever and the queue never drains.
      const { error } = await admin
        .from('community_live_message_reports')
        .update({ status: 'actioned', resolved_at: nowIso, resolved_by: user.id })
        .eq('message_id', report.message_id);
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === 'delete') {
      const reportId = String(body?.reportId ?? '');
      if (!reportId) return json({ error: 'reportId required' }, 400);
      const { data: report } = await admin
        .from('community_reports').select('post_id, comment_id, reason').eq('id', reportId).maybeSingle();
      if (!report) return json({ error: 'Report not found' }, 404);

      // Look up the author up-front so we can both soft-delete and notify.
      // We do this before the delete because soft-delete + RLS could mask
      // the row from later SELECTs depending on policy ordering.
      let authorId: string | null = null;
      if (report.post_id) {
        const { data: row } = await admin
          .from('community_posts').select('user_id').eq('id', report.post_id).maybeSingle();
        authorId = row?.user_id ?? null;
        await admin.from('community_posts')
          .update({ is_deleted: true, updated_at: nowIso })
          .eq('id', report.post_id);
      }
      if (report.comment_id) {
        const { data: row } = await admin
          .from('community_comments').select('user_id').eq('id', report.comment_id).maybeSingle();
        authorId = row?.user_id ?? null;
        await admin.from('community_comments')
          .update({ is_deleted: true })
          .eq('id', report.comment_id);
      }
      // Mark all reports against this target as actioned in one sweep.
      if (report.post_id) {
        await admin.from('community_reports')
          .update({ status: 'actioned', resolved_at: nowIso, resolved_by: user.id })
          .eq('post_id', report.post_id).eq('status', 'pending');
      }
      if (report.comment_id) {
        await admin.from('community_reports')
          .update({ status: 'actioned', resolved_at: nowIso, resolved_by: user.id })
          .eq('comment_id', report.comment_id).eq('status', 'pending');
      }

      // Notify the author so the post doesn't just silently vanish from
      // their feed. Reuses the same moderation_action kind the AI vision
      // pipeline writes — push-fanout + the in-app notification screen
      // already render this kind with a "Content was hidden" copy.
      if (authorId) {
        try {
          await admin.from('community_notifications').insert({
            user_id: authorId,
            actor_id: null,
            kind: 'moderation_action',
            post_id: report.post_id ?? null,
            comment_id: report.comment_id ?? null,
            body: report.reason
              ? `Reported by community: ${report.reason}`
              : 'A post or comment of yours was removed by a moderator.',
          });
        } catch (notifyErr) {
          console.warn('[community-moderate] notify failed:', notifyErr);
        }
      }
      return json({ ok: true });
    }

    if (action === 'approve_topic') {
      const slug = String(body?.slug ?? '');
      if (!slug) return json({ error: 'slug required' }, 400);
      const { error } = await admin
        .from('community_topics').update({ status: 'approved' }).eq('slug', slug);
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === 'reject_topic') {
      const slug = String(body?.slug ?? '');
      if (!slug) return json({ error: 'slug required' }, 400);
      const { error } = await admin
        .from('community_topics').update({ status: 'rejected', is_active: false }).eq('slug', slug);
      if (error) throw error;
      return json({ ok: true });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (err) {
    reportError('community-moderate', err);
    console.error('[community-moderate]', err);
    return json({ error: 'Internal error' }, 500);
  }
});

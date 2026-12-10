/**
 * Per-target report counts for the admin moderation queue.
 *
 * Reports no longer auto-delete anything (migration 20261210000400); the
 * admin sees each pending report with how many DISTINCT members have a
 * pending report against the same post / comment. Pure, jest-tested.
 */
export interface PendingReport {
  reporter_id: string;
  post_id: string | null;
  comment_id: string | null;
}

export function targetKey(r: { post_id: string | null; comment_id: string | null }): string | null {
  if (r.post_id) return `post:${r.post_id}`;
  if (r.comment_id) return `comment:${r.comment_id}`;
  return null;
}

/** Map of target key → number of distinct reporters. */
export function distinctReporterCounts(reports: PendingReport[]): Map<string, number> {
  const seen = new Map<string, Set<string>>();
  for (const r of reports) {
    const k = targetKey(r);
    if (!k) continue;
    if (!seen.has(k)) seen.set(k, new Set());
    seen.get(k)!.add(r.reporter_id);
  }
  const out = new Map<string, number>();
  for (const [k, s] of seen) out.set(k, s.size);
  return out;
}

/** Attach `reporter_count` to each report (1 for user / AI-message reports). */
export function withReporterCounts<T extends PendingReport>(reports: T[]): (T & { reporter_count: number })[] {
  const counts = distinctReporterCounts(reports);
  return reports.map((r) => {
    const k = targetKey(r);
    return { ...r, reporter_count: k ? counts.get(k) ?? 1 : 1 };
  });
}

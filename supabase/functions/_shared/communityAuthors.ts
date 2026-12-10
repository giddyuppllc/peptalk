/**
 * Author attribution for community rows read WITHOUT user_id.
 *
 * Since migration 20261210000100, `user_id` on community_posts /
 * community_comments is not readable by the `authenticated` role (it was the
 * de-anonymisation hole for anonymous posts). A function that searches with
 * the caller's client -- so RLS still decides which rows are visible --
 * therefore gets rows without an author, and looks the authors up with the
 * service role for exactly those ids.
 *
 * This is the one place the anonymity rule is applied to that lookup:
 * an anonymous row's author is returned ONLY to the author themself.
 * Pure: no I/O, so it is unit-tested under jest.
 */

export interface AuthorRow {
  id: string;
  user_id: string | null;
  is_anonymous: boolean | null;
}

export function attachMaskedAuthors<T extends { id: string }>(
  rows: T[],
  authors: AuthorRow[],
  viewerId: string,
): (T & { user_id: string | null })[] {
  const byId = new Map<string, AuthorRow>();
  for (const a of authors) byId.set(a.id, a);
  return rows.map((r) => {
    const a = byId.get(r.id);
    const owner = a?.user_id ?? null;
    const visible = !a ? null : a.is_anonymous && owner !== viewerId ? null : owner;
    return { ...r, user_id: visible };
  });
}

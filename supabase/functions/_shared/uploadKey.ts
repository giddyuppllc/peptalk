/**
 * R2 object key for a community image upload.
 *
 * The key used to be `${kind}/${userId}/${date}/${uuid}.${ext}`. The public
 * URL of an image IS its key, and that URL is stored on the post -- so every
 * image on an ANONYMOUS post published its author's user id to every reader.
 * The key now carries no user identifier; who uploaded what is recorded in
 * the database row that references the URL, not in the URL itself.
 *
 * Pure (randomness injected) so it is unit-tested under jest.
 */
export function communityImageKey(
  kind: string,
  ext: string,
  now: Date,
  uuid: string,
): string {
  const datePrefix = now.toISOString().slice(0, 10); // YYYY-MM-DD
  return `${kind}/${datePrefix}/${uuid}.${ext}`;
}

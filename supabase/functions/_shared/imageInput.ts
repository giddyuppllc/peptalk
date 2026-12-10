/**
 * Vision inputs: the app sends bare base64, but the PWA camera used to send a
 * whole data URL ("data:image/png;base64,…"), which these functions wrapped in
 * a SECOND "data:image/jpeg;base64," prefix — an image the vision model
 * rejects. Accept either shape and build the data URL once, with the right
 * media type.
 */

export interface ImageInput {
  /** Bare base64, no prefix. */
  base64: string;
  /** The media type declared by a data URL, else image/jpeg. */
  mediaType: string;
}

export function parseImageInput(raw: string): ImageInput {
  const s = raw.trim();
  const m = /^data:(image\/[a-z0-9.+-]+)?(;[^,]*)?,/i.exec(s);
  if (!m) return { base64: s, mediaType: 'image/jpeg' };
  return { base64: s.slice(m[0].length), mediaType: (m[1] ?? 'image/jpeg').toLowerCase() };
}

export function toDataUrl(input: ImageInput): string {
  return `data:${input.mediaType};base64,${input.base64}`;
}

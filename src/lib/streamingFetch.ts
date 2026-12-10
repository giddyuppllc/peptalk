/**
 * The fetch used for Aimee's SSE stream.
 *
 * React Native's global fetch is the whatwg-fetch polyfill over XMLHttpRequest:
 * its Response has no `body` stream, so on Android and iOS the chat fell back
 * to `res.text()` and saw NOTHING until the whole turn — every model round,
 * every tool call, the closing answer — had finished on the server. The chat
 * screen aborts a stream that shows no event within 35 s, so on native a
 * complete reply that took longer was thrown away and replaced by the backup
 * endpoint (which refuses free accounts) and then the on-device bot, while the
 * server went on to save the real answer nobody saw.
 *
 * `expo/fetch` (Expo SDK 52+) streams the response body on native and honours
 * AbortSignal. Browsers already stream with their own fetch, so web keeps it.
 */
export type FetchLike = (input: string, init?: any) => Promise<any>;

export function pickStreamingFetch(
  os: string,
  expoFetch: unknown,
  globalFetch: FetchLike,
): FetchLike {
  if (os === 'web') return globalFetch;
  return typeof expoFetch === 'function' ? (expoFetch as FetchLike) : globalFetch;
}

/** Resolve the streaming fetch for this platform; never throws. */
export async function resolveStreamingFetch(os: string): Promise<FetchLike> {
  const globalFetch: FetchLike = (input, init) => fetch(input, init);
  if (os === 'web') return globalFetch;
  try {
    const mod: any = await import('expo/fetch');
    return pickStreamingFetch(os, mod?.fetch, globalFetch);
  } catch {
    return globalFetch;
  }
}

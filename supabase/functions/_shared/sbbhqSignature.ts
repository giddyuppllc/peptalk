/**
 * SBB HQ request signature (shared by every sbbhq-federation route).
 *
 *   X-SBBHQ-Timestamp: unix seconds (within 300 s of now)
 *   X-SBBHQ-Signature: hex HMAC-SHA256(SBBHQ_FEDERATION_SECRET, message)
 *
 *   GET (reads):            "<ts>\n<METHOD>\n<path?query>"
 *   POST / PATCH (writes):  "<ts>\n<METHOD>\n<path?query>\n<sha256hex(raw body)>"
 *
 * path is the part after /functions/v1/sbbhq-federation (e.g. "/admin/settings").
 * The body hash makes a captured write unusable with a different body.
 *
 * Pure WebCrypto, no Deno imports: runs in Deno and is tested under jest.
 */

export const SIGNATURE_WINDOW_S = 300;

const enc = new TextEncoder();

function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  return hex(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
}

export async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Methods whose body is part of the signature. */
export function signsBody(method: string): boolean {
  const m = method.toUpperCase();
  return m === 'POST' || m === 'PATCH';
}

export function signatureMessage(ts: string, method: string, pathAndQuery: string, bodySha256?: string): string {
  const base = `${ts}\n${method.toUpperCase()}\n${pathAndQuery}`;
  return signsBody(method) ? `${base}\n${bodySha256 ?? ''}` : base;
}

export async function verifySignature(input: {
  secret: string;
  method: string;
  pathAndQuery: string;
  timestamp: string | null;
  signature: string | null;
  /** sha256 hex of the raw body; required for POST / PATCH. */
  bodySha256?: string;
  nowMs?: number;
}): Promise<boolean> {
  const ts = input.timestamp ?? '';
  const sig = (input.signature ?? '').toLowerCase();
  if (!/^\d{9,12}$/.test(ts) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const now = (input.nowMs ?? Date.now()) / 1000;
  if (Math.abs(now - Number(ts)) > SIGNATURE_WINDOW_S) return false;
  if (signsBody(input.method) && !/^[0-9a-f]{64}$/.test(input.bodySha256 ?? '')) return false;
  const want = await hmacHex(input.secret, signatureMessage(ts, input.method, input.pathAndQuery, input.bodySha256));
  return constantTimeEqual(want, sig);
}

/** What the center sends: { timestamp, signature } headers for a request. */
export async function signRequest(secret: string, method: string, pathAndQuery: string, body = '', nowMs = Date.now()) {
  const ts = String(Math.floor(nowMs / 1000));
  const bodySha = signsBody(method) ? await sha256Hex(body) : undefined;
  return { 'X-SBBHQ-Timestamp': ts, 'X-SBBHQ-Signature': await hmacHex(secret, signatureMessage(ts, method, pathAndQuery, bodySha)) };
}

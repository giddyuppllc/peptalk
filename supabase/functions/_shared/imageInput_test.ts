// Deno tests: vision inputs accept bare base64 or a data URL, and are sent
// with exactly one prefix.  Run: npm run test:edge
import { assertEquals } from 'jsr:@std/assert@1';
import { parseImageInput, toDataUrl } from './imageInput.ts';

Deno.test('bare base64 passes through as JPEG', () => {
  assertEquals(parseImageInput('/9j/4AAQ'), { base64: '/9j/4AAQ', mediaType: 'image/jpeg' });
  assertEquals(toDataUrl(parseImageInput('/9j/4AAQ')), 'data:image/jpeg;base64,/9j/4AAQ');
});

Deno.test('a PWA data URL is unwrapped, keeping its media type', () => {
  const p = parseImageInput('data:image/png;base64,iVBORw0KGgo');
  assertEquals(p, { base64: 'iVBORw0KGgo', mediaType: 'image/png' });
  // One prefix, not "data:image/jpeg;base64,data:image/png;base64,…".
  assertEquals(toDataUrl(p), 'data:image/png;base64,iVBORw0KGgo');
});

Deno.test('data URL without a media type defaults to JPEG', () => {
  assertEquals(parseImageInput('data:;base64,AAAA'), { base64: 'AAAA', mediaType: 'image/jpeg' });
});

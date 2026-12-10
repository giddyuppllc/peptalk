/**
 * Aimee's stream must use a fetch that actually streams on native — see
 * src/lib/streamingFetch.ts. RN's polyfilled fetch has no response body
 * stream, so a native chat saw no event until the turn was over.
 */
import fs from 'node:fs';
import path from 'node:path';

import { pickStreamingFetch } from '../streamingFetch';

const globalFetch = jest.fn();
const expoFetch = jest.fn();

describe('pickStreamingFetch', () => {
  it('uses expo/fetch on Android and iOS', () => {
    expect(pickStreamingFetch('android', expoFetch, globalFetch)).toBe(expoFetch);
    expect(pickStreamingFetch('ios', expoFetch, globalFetch)).toBe(expoFetch);
  });

  it("keeps the browser's own (already streaming) fetch on web", () => {
    expect(pickStreamingFetch('web', expoFetch, globalFetch)).toBe(globalFetch);
  });

  it('falls back to the global fetch if expo/fetch is unavailable', () => {
    expect(pickStreamingFetch('android', undefined, globalFetch)).toBe(globalFetch);
  });
});

describe('RN global fetch really cannot stream (why this exists)', () => {
  it('the whatwg-fetch polyfill RN installs has no body stream', () => {
    const src = fs.readFileSync(require.resolve('whatwg-fetch'), 'utf8');
    expect(src).not.toContain('getReader');
    expect(src).not.toContain('ReadableStream');
  });

  it('expo/fetch is installed and exports fetch', () => {
    const pkg = require('expo/package.json');
    expect(Number(String(pkg.version).split('.')[0])).toBeGreaterThanOrEqual(52);
    expect(fs.existsSync(path.join(path.dirname(require.resolve('expo/package.json')), 'fetch.js'))).toBe(true);
  });
});

describe('the Aimee stream goes through it', () => {
  it('llmService opens the SSE stream with the streaming fetch, not the global one', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'services', 'llmService.ts'), 'utf8');
    const start = src.indexOf('export async function* generateAIResponseStream');
    const body = src.slice(start, src.indexOf('function parseSseBlock', start));
    expect(body).toContain('await resolveStreamingFetch(Platform.OS)');
    expect(body).toContain('res = await streamFetch(`${SUPABASE_URL}/functions/v1/aimee-chat-stream`');
  });
});

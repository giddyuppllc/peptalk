import {
  MAX_HISTORY_CHARS,
  MAX_HISTORY_TURNS,
  buildModelHistory,
  wrapObservation,
} from '../aimeeHistory';
import { shouldCloudSyncMessage } from '../chatSync';
import type { ChatMessage } from '../../types';

const msg = (over: Partial<ChatMessage>): ChatMessage => ({
  id: Math.random().toString(36).slice(2),
  role: 'user',
  content: 'hello',
  timestamp: '2026-12-10T00:00:00.000Z',
  ...over,
});

describe('wrapObservation', () => {
  it('frames a tapped caption as context, never as a typed question', () => {
    expect(wrapObservation('118 doses across 3 peptides.')).toBe(
      "The user tapped the card that reads: '118 doses across 3 peptides.'. Explain what it shows for them and suggest a next step.",
    );
  });

  it('collapses whitespace and bounds the caption', () => {
    const w = wrapObservation(`  a\n\nb  ${'x'.repeat(1000)}`);
    expect(w.startsWith("The user tapped the card that reads: 'a b ")).toBe(true);
    expect(w.length).toBeLessThan(520);
  });
});

describe('buildModelHistory', () => {
  it('sends a tapped caption wrapped, a typed message as typed', () => {
    const h = buildModelHistory([
      msg({ content: 'Welcome — I’ll start learning soon.', source: 'observation' }),
      msg({ role: 'bot', content: 'Here is what that card means.' }),
      msg({ content: 'What dose of BPC-157?' }),
    ]);
    expect(h).toEqual([
      { role: 'user', content: wrapObservation('Welcome — I’ll start learning soon.') },
      { role: 'assistant', content: 'Here is what that card means.' },
      { role: 'user', content: 'What dose of BPC-157?' },
    ]);
  });

  it('leaves out on-device replies, empty bubbles and in-flight placeholders', () => {
    const h = buildModelHistory([
      msg({ content: 'q1' }),
      msg({ role: 'bot', content: 'canned', source: 'local' }),
      msg({ role: 'bot', content: '   ' }),
      msg({ role: 'bot', content: 'partial', streaming: true }),
      msg({ role: 'bot', content: 'real answer' }),
    ]);
    expect(h.map((t) => t.content)).toEqual(['q1', 'real answer']);
  });

  it('treats a restored server row with role assistant as the model', () => {
    const restored = msg({ role: 'assistant' as ChatMessage['role'], content: 'from server' });
    expect(buildModelHistory([restored])).toEqual([{ role: 'assistant', content: 'from server' }]);
  });

  it('keeps the newest 20 turns, not 10', () => {
    const many = Array.from({ length: 50 }, (_, i) => msg({ content: `m${i}` }));
    const h = buildModelHistory(many);
    expect(MAX_HISTORY_TURNS).toBe(20);
    expect(h).toHaveLength(20);
    expect(h[0].content).toBe('m30');
    expect(h[19].content).toBe('m49');
  });

  it('stops at the character budget, newest first', () => {
    const big = 'x'.repeat(10_000);
    const h = buildModelHistory([msg({ content: `a${big}` }), msg({ content: `b${big}` }), msg({ content: `c${big}` })]);
    expect(MAX_HISTORY_CHARS).toBe(24_000);
    expect(h.map((t) => t.content[0])).toEqual(['b', 'c']);
  });
});

describe('shouldCloudSyncMessage', () => {
  it('never saves a tapped caption as a typed chat row', () => {
    expect(shouldCloudSyncMessage(msg({ source: 'observation' }))).toBe(false);
    expect(shouldCloudSyncMessage(msg({}))).toBe(true);
  });

  it('never saves an empty bot bubble', () => {
    expect(shouldCloudSyncMessage(msg({ role: 'bot', content: '' }))).toBe(false);
    expect(shouldCloudSyncMessage(msg({ role: 'bot', content: 'answer' }))).toBe(true);
  });
});

describe('chat screen wiring (source check)', () => {
  // The screen is too heavy to render here; these pin the two lines that
  // decide what the model receives for a tapped caption.
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../../app/(tabs)/peptalk.tsx'), 'utf8') as string;

  it('sends the wrapped caption, not the caption, for an observation tap', () => {
    expect(src).toMatch(/const modelText = isObservation \? wrapObservation\(prefillMessage\) : prefillMessage;/);
    expect(src).toMatch(/stream: \(\) => streamAimeeResponse\(modelText, context, turn\)/);
    expect(src).toMatch(/return generateAIResponse\(modelText, context\);/);
    expect(src).not.toMatch(/streamAimeeResponse\(prefillMessage, context\)/);
  });

  it('marks the caption bubble so it is never synced as typed text', () => {
    expect(src).toMatch(/isObservation \? \{ source: 'observation' as const \}/);
  });

  it('tells the server which chat and bubble the reply belongs to', () => {
    expect(src).toMatch(/assistantMessageId: placeholderId/);
    expect(src).toMatch(/conversationId: useChatStore\.getState\(\)\.activeChatId/);
  });
});

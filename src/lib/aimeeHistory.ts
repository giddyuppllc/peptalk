/**
 * What Aimee's model is sent as conversation history — pure, so it can be
 * unit-tested.
 *
 * Two problems this fixes (production chat_messages, 2026-12-04..09):
 *
 * 1. Screen captions were sent as if the user had typed them. Tapping the orb
 *    on a card sent its copy — "Welcome — I'll start learning soon.", "Pick a
 *    peptide and I will pre-fill the math.", "118 doses across 3 peptides." —
 *    as a bare user message, and the model answered the caption as if it were
 *    a question. A caption is now sent wrapped as context (wrapObservation)
 *    and is never saved as a typed chat row.
 *
 * 2. Only the last 10 messages were sent, including empty bubbles. History is
 *    now the last MAX_HISTORY_TURNS real messages within a character budget
 *    (the server rejects more than 30 messages or 40 000 characters).
 */
import type { ChatMessage } from '../types';

export const MAX_HISTORY_TURNS = 20;
/** Leaves room under the server's 40 000-character cap for the new message. */
export const MAX_HISTORY_CHARS = 24_000;

/** The message the model receives when the user taps a card's caption. */
export function wrapObservation(caption: string): string {
  const c = caption.replace(/\s+/g, ' ').trim().slice(0, 400);
  return `The user tapped the card that reads: '${c}'. Explain what it shows for them and suggest a next step.`;
}

export interface ModelTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * The model-facing history for a chat:
 * - drops the on-device bot's replies (source 'local'), empty bubbles and
 *   in-flight placeholders;
 * - sends a tapped caption (source 'observation') in its wrapped form;
 * - keeps the newest turns that fit MAX_HISTORY_TURNS and MAX_HISTORY_CHARS.
 */
export function buildModelHistory(
  history: ChatMessage[],
  opts: { maxTurns?: number; maxChars?: number } = {},
): ModelTurn[] {
  const maxTurns = opts.maxTurns ?? MAX_HISTORY_TURNS;
  const maxChars = opts.maxChars ?? MAX_HISTORY_CHARS;
  const turns: ModelTurn[] = [];
  for (const m of history) {
    if (m.source === 'local' || m.streaming) continue;
    const text = (m.content ?? '').trim();
    if (!text) continue;
    turns.push({
      // Server rows restored from the cloud may carry 'assistant'; only 'user' is the user.
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.source === 'observation' ? wrapObservation(text) : m.content,
    });
  }
  const out: ModelTurn[] = [];
  let chars = 0;
  for (let i = turns.length - 1; i >= 0 && out.length < maxTurns; i--) {
    const len = turns[i].content.length;
    if (chars + len > maxChars) break;
    chars += len;
    out.unshift(turns[i]);
  }
  return out;
}

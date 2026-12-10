/**
 * Pure decisions for one Aimee turn — kept out of index.ts so they can be
 * unit-tested without a model.
 *
 * Production chat_messages (2026-12-08) held an answer that was ONLY the
 * preamble: "I'll pull your recent patterns and 14-day trends now. One moment
 * while I check the data." — the model announced a lookup and stopped without
 * calling the tool, so the loop treated the announcement as the answer. Other
 * turns (2026-12-05) saved nothing at all: a round with no text and no tool
 * call ended the turn silently.
 */

/** Text that only announces work ("one moment, let me check") and answers nothing. */
export function looksLikeDeferral(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 320) return false;
  // Only the LAST sentence decides: "Let me check — BPC-157 is…" is an answer;
  // "…14-day trends now. One moment while I check the data." is not.
  const sentences = t.split(/(?<=[.!?…])\s+/).filter(Boolean);
  const last = sentences[sentences.length - 1] ?? t;
  return /\b(one moment|one sec(ond)?|just a (moment|sec(ond)?)|give me a (moment|sec(ond)?)|hold on|let me (check|pull|look|grab|fetch|see)|i'?ll (now )?(pull|check|look|grab|fetch|run)|i'?m (pulling|checking|looking|fetching|grabbing)|checking (that|your|the) [\w\s-]{0,30}now|pulling (up )?(your|the) [\w\s-]{0,40}now)\b/i.test(
    last,
  );
}

export type RoundDecision =
  /** The round answered. Done. */
  | 'answered'
  /** Run another tool round (the model announced a lookup without making it). */
  | 'retry_with_tools'
  /** Leave the loop and run one closing round that must answer in text. */
  | 'close';

/**
 * What to do after a round that made NO tool calls.
 *
 * @param text      the round's text
 * @param roundsLeft tool rounds still available after this one
 * @param canUseTools whether tools are offered on this tier
 */
export function decideAfterTextRound(text: string, roundsLeft: number, canUseTools: boolean): RoundDecision {
  if (!text.trim()) return 'close';
  if (looksLikeDeferral(text)) return canUseTools && roundsLeft > 0 ? 'retry_with_tools' : 'close';
  return 'answered';
}

/** Nudge after an announcement with no lookup — the model must act or answer. */
export const DEFERRAL_NUDGE =
  "Don't announce a lookup — do it now. If a tool fits, call it in this reply; otherwise answer my question directly.";

/** The closing round's instruction, depending on whether tools ran this turn. */
export function closingInstruction(toolsRanThisTurn: boolean): string {
  return toolsRanThisTurn
    ? 'Answer my question now using the tool results above. Do not call any more tools.'
    : 'Answer my question now, directly, in plain text. Do not announce a lookup.';
}

/** Join the text of successive rounds the way the client displays them. */
export function appendRoundText(sofar: string, next: string): string {
  if (!next.trim()) return sofar;
  return sofar ? `${sofar}\n\n${next}` : next;
}

/** A client-supplied message id the server may reuse for the saved reply. */
export function safeClientMessageId(v: unknown): string | null {
  return typeof v === 'string' && /^[\w-]{1,80}$/.test(v) ? v : null;
}

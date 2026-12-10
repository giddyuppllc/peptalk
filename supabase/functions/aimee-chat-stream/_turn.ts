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

/**
 * A tool call written out as prose instead of made: "invoke summarize_pattern
 * with 0 parameters", "run tool get_user_metrics with  is true", "call tool
 * suggest_workout with is today". Production chat_messages 2026-10-13..12-04
 * held 8 of these as the whole saved answer — every one on the free plan, where
 * the model is offered NO tools but the prompt still told it to call them.
 */
const PSEUDO_TOOL_CALL =
  /(?:^|\s)(?:invoke|invoking|run(?:ning)? tool|call(?:ing)? tool|tool call|function call|calling)\s+`?(?:suggest_workout|summarize_pattern|get_user_metrics|draft_meal_template|propose_log_field|log_meal|log_dose|log_water|log_appetite|schedule_workout|open_dosing_calculator|navigate_to_screen|add_to_pantry)\b[^\n]*/gi;

/** True when the text contains a tool call written out as prose. */
export function hasPseudoToolCall(text: string): boolean {
  PSEUDO_TOOL_CALL.lastIndex = 0;
  return PSEUDO_TOOL_CALL.test(text);
}

/** The text with any prose tool calls removed (see PSEUDO_TOOL_CALL). */
export function stripPseudoToolCalls(text: string): string {
  PSEUDO_TOOL_CALL.lastIndex = 0;
  return text.replace(PSEUDO_TOOL_CALL, '').replace(/[ \t]+$/gm, '').trim();
}

/** Text that only announces work ("one moment, let me check") and answers nothing. */
export function looksLikeDeferral(text: string): boolean {
  // "I'll pull your trends now. One moment.   invoke summarize_pattern with 0
  // parameters". The model meant to call a tool instead of answering, so what
  // is left ("I'll suggest a workout for today.") is a lead-in, not an answer —
  // unless it is a full answer in its own right.
  if (hasPseudoToolCall(text)) {
    return stripPseudoToolCalls(text).length <= 320;
  }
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

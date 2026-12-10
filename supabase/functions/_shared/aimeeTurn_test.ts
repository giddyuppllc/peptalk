// Deno tests: the per-round decisions that guarantee every Aimee turn ends in
// a text answer.  Run: npm run test:edge
import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@1';
import {
  appendRoundText,
  closingInstruction,
  decideAfterTextRound,
  hasPseudoToolCall,
  looksLikeDeferral,
  safeClientMessageId,
  stripPseudoToolCalls,
} from '../aimee-chat-stream/_turn.ts';

Deno.test('deferral: the production preamble-only answer is caught', () => {
  assert(looksLikeDeferral("I'll pull your recent patterns and 14-day trends now. One moment while I check the data."));
  assert(looksLikeDeferral('Let me check your recent doses.'));
  assert(looksLikeDeferral("I'm pulling your 7-day trends now."));
});

Deno.test('deferral: real answers are not', () => {
  assertFalse(looksLikeDeferral(''));
  assertFalse(looksLikeDeferral('BPC-157 is a research peptide studied mainly in animal models for tissue repair.'));
  assertFalse(looksLikeDeferral('Let me check — no. Your protein target is about 140 g a day based on your weight and goal, split across 4 meals.'));
  // A long answer that mentions a lookup in passing is an answer.
  assertFalse(looksLikeDeferral(`${'Your sleep averaged 6.1 hours this week, down from 7.0. '.repeat(6)}One moment of context: that dip lines up with your late workouts.`));
});

Deno.test('after a round with no tool call', () => {
  assertEquals(decideAfterTextRound('', 2, true), 'close');
  assertEquals(decideAfterTextRound('   ', 0, false), 'close');
  assertEquals(decideAfterTextRound('One moment while I check the data.', 2, true), 'retry_with_tools');
  // No rounds left, or no tools on this tier: answer in a closing round instead.
  assertEquals(decideAfterTextRound('One moment while I check the data.', 0, true), 'close');
  assertEquals(decideAfterTextRound('One moment while I check the data.', 2, false), 'close');
  assertEquals(decideAfterTextRound('Creatine is typically 3-5 g a day on product labels.', 2, true), 'answered');
});

Deno.test('closing instruction matches whether tools ran', () => {
  assert(closingInstruction(true).includes('tool results above'));
  assertFalse(closingInstruction(false).includes('tool results above'));
});

Deno.test('round text accumulates the way the client shows it', () => {
  assertEquals(appendRoundText('', 'Hi'), 'Hi');
  assertEquals(appendRoundText('Checking.', 'Your average is 7 h.'), 'Checking.\n\nYour average is 7 h.');
  assertEquals(appendRoundText('Kept', '  '), 'Kept');
});

Deno.test('client message ids: only short safe ids are reused', () => {
  assertEquals(safeClientMessageId('bot-stream-1765400000000-abc123'), 'bot-stream-1765400000000-abc123');
  assertEquals(safeClientMessageId('x'.repeat(81)), null);
  assertEquals(safeClientMessageId("a'; drop table"), null);
  assertEquals(safeClientMessageId(42), null);
});

// Production chat_messages 2026-10-13..12-04: free-plan answers that were only a
// lead-in plus a tool call written out as text (the model is offered no tools
// on free). Verbatim from the rows.
const PROSE_TOOL_ANSWERS = [
  "I'll pull your 14-day trends now. One moment.   invoke summarize_pattern with 0 parameters",
  "I'll pull your latest metrics snapshot to see what's updated. One moment.   run tool get_user_metrics with 0 parameters",
  "I'll suggest a workout for today.   invoke suggest_workout with last_days is 14 goal is Healthy",
  "I'll pull some workout ideas for today.   call tool suggest_workout with is today",
  "I'll pull your trends now.   tool call summarize_pattern with last_days is 14",
  "I'll check your latest metrics snapshot.   run tool get_user_metrics with  is true",
];

Deno.test('prose tool calls: every production example is caught and needs a real answer', () => {
  for (const t of PROSE_TOOL_ANSWERS) {
    assert(hasPseudoToolCall(t), t);
    assert(looksLikeDeferral(t), t);
    // Free tier (no tools): close with a round that must answer in text.
    assertEquals(decideAfterTextRound(t, 2, false), 'close', t);
    // Paid tier: go round again and make the call for real.
    assertEquals(decideAfterTextRound(t, 2, true), 'retry_with_tools', t);
  }
});

Deno.test('prose tool calls are stripped from the saved reply', () => {
  assertEquals(
    stripPseudoToolCalls("I'll pull your 14-day trends now. One moment.   invoke summarize_pattern with 0 parameters\n\nYour sleep is up 40 minutes."),
    "I'll pull your 14-day trends now. One moment.\n\nYour sleep is up 40 minutes.",
  );
  assertEquals(stripPseudoToolCalls('BPC-157 is a research peptide.'), 'BPC-157 is a research peptide.');
});

Deno.test('prose tool calls: ordinary words are not tool calls', () => {
  assertFalse(hasPseudoToolCall('Calling your doctor is the right step; I can summarize the research.'));
  assertFalse(hasPseudoToolCall('You can log a dose from the calculator.'));
  // A full answer that happens to end with a written-out call is still an answer.
  assertFalse(looksLikeDeferral(`${'Your protein averaged 92 g against a 140 g target this week. '.repeat(6)} invoke summarize_pattern with 0 parameters`));
});

// Deno tests: the per-round decisions that guarantee every Aimee turn ends in
// a text answer.  Run: npm run test:edge
import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@1';
import {
  appendRoundText,
  closingInstruction,
  decideAfterTextRound,
  looksLikeDeferral,
  safeClientMessageId,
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

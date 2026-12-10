// Deno tests: Aimee's dosing policy, the per-platform switch, the paywall
// notice filter, and token accounting.  Run: npm run test:edge
import { assert, assertEquals, assertFalse, assertMatch } from 'jsr:@std/assert@1';
import { buildAimeeSystemPrompt as streamPrompt } from '../aimee-chat-stream/_prompt.ts';
import { buildAimeeSystemPrompt as legacyPrompt } from '../aimee-chat/_prompt.ts';
import {
  APPROVED_RX,
  DEFAULT_POLICY,
  classifyCompound,
  clearPolicyCache,
  defaultPolicyFor,
  loadAiPolicy,
  normalizePlatform,
  parseDosingMode,
  resolveDosingMode,
  type AiPolicy,
} from './rxPolicy.ts';
import { isSystemNoticeText } from './chatNotices.ts';
import { usageFromWire } from '../aimee-chat-stream/_grok.ts';

const ctx = { tier: 'pro', hasConsent: true };
const ON: AiPolicy = { ...DEFAULT_POLICY, approvedRxLabelInfo: true, dosingMode: 'refuse' };
const OFF: AiPolicy = { ...DEFAULT_POLICY, approvedRxLabelInfo: false, dosingMode: 'refuse' };
const REF_ON: AiPolicy = { ...DEFAULT_POLICY, approvedRxLabelInfo: true, dosingMode: 'approved_reference' };
const REF_OFF: AiPolicy = { ...DEFAULT_POLICY, approvedRxLabelInfo: false, dosingMode: 'approved_reference' };
const builders = [streamPrompt, legacyPrompt];

/** Figures that used to be in the prompts for research compounds. */
const RESEARCH_DOSE_SNIPPETS = [
  'Retatrutide (5 mg vial) — [Rx]', 'Start 1 mg (20 units) weekly', 'KLOW (GHK-Cu / KPV / BPC-157 / TB-500 blend) — 10 units',
  'PROTOCOL TEMPLATES', 'Titration: wks', 'Mild = min of typicalDose', 'typicalDose range', 'Aggressive',
  '9-ME-BC — 15-30 mg', 'MK-677 (Ibutamoren, oral) — [Rx] 10-25 mg',
];

Deno.test('classifier: approved drugs vs research compounds vs supplements', () => {
  for (const n of ['semaglutide', 'Wegovy', 'tirzepatide', 'Zepbound', 'PT-141', 'tesamorelin']) assertEquals(classifyCompound(n), 'approved_rx', n);
  for (const n of ['BPC-157', 'TB-500', 'retatrutide', 'GHK-Cu', 'ipamorelin', 'MK-677', 'something-unheard-of']) assertEquals(classifyCompound(n), 'research', n);
  for (const n of ['L-Carnitine', 'alpha-gpc', 'creatine']) assertEquals(classifyCompound(n), 'supplement', n);
});

Deno.test('refuse mode, every prompt: no research-compound protocols or doses', () => {
  for (const build of builders) {
    for (const policy of [ON, OFF]) {
      const p = build(ctx, policy);
      for (const s of RESEARCH_DOSE_SNIPPETS) assertFalse(p.includes(s), `prompt still contains: ${s}`);
      assertMatch(p, /RESEARCH \/ UNAPPROVED COMPOUNDS[\s\S]*MUST NOT give any human dose, dose range, frequency, cycle, titration, stack, reconstitution recipe or protocol/);
      assertMatch(p, /BPC-157/);
    }
  }
});

Deno.test('every prompt, every setting: never personalised', () => {
  for (const build of builders) {
    for (const policy of [ON, OFF, REF_ON, REF_OFF]) {
      const p = build(ctx, policy);
      assertMatch(p, /NEVER PERSONALISE\. Never use the user's labs, weight, age, sex, medications, conditions, goals or any profile data to suggest, choose or adjust a dose/);
      assertFalse(/You CAN share specific dose figures/.test(p));
      assertFalse(/pick a tier "for them"/.test(p));
    }
  }
});

Deno.test('label info ON: approved drugs only, cited, with the disclaimer', () => {
  for (const build of builders) {
    const p = build(ctx, ON);
    assertMatch(p, /US prescribing information/);
    assertMatch(p, /per the Wegovy prescribing information/);
    assert(p.includes("I'm not a doctor — follow your prescriber's instructions."));
    for (const r of APPROVED_RX) assert(p.includes(`- ${r.display} — ${r.brands}: ${r.label}`), r.display);
    assertMatch(p, /0\.25 mg weekly for 4 weeks/);
  }
});

Deno.test('label info OFF for a platform removes the label section from that prompt', () => {
  for (const build of builders) {
    const p = build(ctx, OFF);
    assertFalse(p.includes('APPROVED DRUGS — LABEL SUMMARIES'));
    assertFalse(/0\.25 mg weekly for 4 weeks/.test(p));
    assertFalse(/2\.5 mg weekly for 4 weeks/.test(p));
    assertMatch(p, /give NO doses or titration on this platform/);
  }
});

function fakeDb(row: unknown, error: unknown = null) {
  let reads = 0;
  return {
    get reads() { return reads; },
    from: (_t: string) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => { reads++; return { data: row, error }; } }) }),
    }),
  };
}

Deno.test('defaults: iOS off, Android and web on, unknown = iOS', () => {
  assertFalse(defaultPolicyFor('ios').approvedRxLabelInfo);
  assertFalse(defaultPolicyFor('unknown').approvedRxLabelInfo);
  assert(defaultPolicyFor('android').approvedRxLabelInfo);
  assert(defaultPolicyFor('web').approvedRxLabelInfo);
  // A prompt built without a loaded policy uses the platform default.
  assertFalse(streamPrompt({ ...ctx, platform: 'ios' }).includes('APPROVED DRUGS — LABEL SUMMARIES'));
  assert(streamPrompt({ ...ctx, platform: 'web' }).includes('APPROVED DRUGS — LABEL SUMMARIES'));
});

Deno.test('settings: a missing table or row uses that platform\'s default', async () => {
  clearPolicyCache();
  assertEquals(await loadAiPolicy(fakeDb(null, { code: '42P01', message: 'relation does not exist' }), 'ios'), defaultPolicyFor('ios'));
  clearPolicyCache();
  assertEquals(await loadAiPolicy(fakeDb(null), 'web'), DEFAULT_POLICY);
  clearPolicyCache();
  assertEquals(await loadAiPolicy({ from: () => { throw new Error('network'); } }, 'android'), DEFAULT_POLICY);
});

Deno.test('data is kept; the prompt filters it', () => {
  const src = Deno.readTextFileSync(new URL('../aimee-chat-stream/_prompt.ts', import.meta.url));
  // The dosing reference is still in the file, unedited...
  for (const s of ['Retatrutide (5 mg vial) — [Rx]', 'KLOW (GHK-Cu / KPV / BPC-157 / TB-500 blend) — 10 units', 'L-Carnitine — 300-1000 mg']) {
    assert(src.includes(s), `data line missing from source: ${s}`);
  }
  // ...and in refuse mode only the over-the-counter supplement lines reach the model.
  const p = streamPrompt(ctx, ON);
  assert(p.includes('L-Carnitine — 300-1000 mg'));
  assertFalse(p.includes('Retatrutide (5 mg vial)'));
  assertFalse(p.includes('KLOW (GHK-Cu'));
  const pantry = Deno.readTextFileSync(new URL('../aimee-pantry-meal/index.ts', import.meta.url));
  assert(pantry.includes("'User is on ipamorelin: no high-glycemic carbs in the evening dose window.'"), 'pantry table unchanged');
});

Deno.test('settings: a row turns label info off, is cached, and unknown platforms read iOS', async () => {
  clearPolicyCache();
  const db = fakeDb({ approved_rx_label_info: false });
  assertFalse((await loadAiPolicy(db, 'ios')).approvedRxLabelInfo);
  await loadAiPolicy(db, 'ios');
  assertEquals(db.reads, 1);
  assertFalse((await loadAiPolicy(db, normalizePlatform('windows'))).approvedRxLabelInfo);
  assertEquals(db.reads, 1);
  // The two locked switches cannot be read as on.
  // Personalised dosing cannot be read as on, and the DB row cannot set the dosing mode.
  const p = await loadAiPolicy(fakeDb({ approved_rx_label_info: true, research_compound_protocols: true, dosing_mode: 'refuse' }), 'web');
  assertEquals(p.personalisedRxDosing, false);
  assertEquals(p.dosingMode, resolveDosingMode('web'));
});

Deno.test('paywall notices are recognised; Aimee answers are not', () => {
  for (const t of [
    'AI chat requires PepTalk+ or Pro subscription',
    "You've used your 3 free Aimee messages this month. Upgrade to PepTalk+ or Pro to keep going.",
    'Monthly message limit reached (750). It resets at the start of next month.',
  ]) assert(isSystemNoticeText(t), t);
  for (const t of ["I'll pull your 14-day trends now.", 'Tirzepatide is a dual GIP/GLP-1 receptor agonist.']) assertFalse(isSystemNoticeText(t), t);
});

Deno.test('usage: output counts every non-prompt token, reasoning included', () => {
  assertEquals(usageFromWire({ prompt_tokens: 10000, completion_tokens: 300, total_tokens: 12300 }), { input_tokens: 10000, output_tokens: 2300 });
  assertEquals(usageFromWire({ prompt_tokens: 10000, completion_tokens: 2300, total_tokens: 12300 }), { input_tokens: 10000, output_tokens: 2300 });
  assertEquals(usageFromWire({ prompt_tokens: 100, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 200 } }), { input_tokens: 100, output_tokens: 250 });
});

// ─── Dosing mode switch (AIMEE_DOSING_MODE) ─────────────────────────────

const APPROVED_REFERENCE_SNIPPETS = [
  'BPC-157 — 10 mg vial + 3 ml bac water (3.33 mg/ml). Daily: 333 mcg (10 units).',
  'Retatrutide (5 mg vial) — [Rx] 1 ml bac water (5 mg/ml).',
  'KLOW (GHK-Cu / KPV / BPC-157 / TB-500 blend) — 10 units',
  'Cardarine (GW-501516) — [Rx] [KNOWN ANIMAL CARCINOGEN — DO NOT USE]',
  'IGF-1 LR3 — 10 mg vial + 3 ml ACETIC ACID water',
  'DOSING-QUESTION RULES',
  'L-Carnitine — 300-1000 mg',
];

Deno.test('mode parsing: only the two literal values; anything else is the default', () => {
  assertEquals(parseDosingMode('refuse'), 'refuse');
  assertEquals(parseDosingMode(' REFUSE\n'), 'refuse');
  assertEquals(parseDosingMode('approved_reference'), 'approved_reference');
  for (const v of [undefined, null, '', 'off', 'true', 1]) assertEquals(parseDosingMode(v), 'approved_reference', String(v));
});

Deno.test('approved_reference mode, every prompt: quotes the approved reference, nothing outside it', () => {
  for (const build of builders) {
    for (const policy of [REF_ON, REF_OFF]) {
      const p = build(ctx, policy);
      for (const s of APPROVED_REFERENCE_SNIPPETS) assert(p.includes(s), `missing from prompt: ${s}`);
      assertMatch(p, /answer FROM THE PEPTALK APPROVED DOSING REFERENCE/);
      assertMatch(p, /isn't in PepTalk's approved reference yet/);
      assertMatch(p, /give NO figure from any other source and do not estimate one/);
      assertFalse(p.includes('PepTalk does not provide dosing or protocols for research compounds'));
      assertFalse(p.includes('MUST NOT give any human dose'));
    }
  }
});

Deno.test('approved_reference mode: FDA-approved drug lines stay under the label section', () => {
  for (const build of builders) {
    const off = build(ctx, REF_OFF);
    // Reference lines for approved drugs are not in the prompt — the label section decides.
    for (const s of ['Semaglutide — [Rx] 10 mg vial', 'Tesamorelin — [Rx] 10 mg vial', 'PT-141 — [Rx]', 'Methylene Blue — [Rx]', 'HCG — [Rx] 500-1000 IU', 'SS-31 (Elamipretide) — FDA-APPROVED']) {
      assertFalse(off.includes(s), `approved-drug reference line leaked: ${s}`);
    }
    assertMatch(off, /give NO doses or titration on this platform/);
    assert(build(ctx, REF_ON).includes('APPROVED DRUGS — LABEL SUMMARIES'));
  }
});

Deno.test('the switch is the only difference: flipping it flips the research rule both ways', () => {
  for (const build of builders) {
    const ref = build(ctx, REF_ON);
    const refuse = build(ctx, ON);
    assert(ref.includes('BPC-157 — 10 mg vial'));
    assertFalse(refuse.includes('BPC-157 — 10 mg vial'));
    assertMatch(refuse, /MUST NOT give any human dose/);
    assertFalse(/MUST NOT give any human dose/.test(ref));
  }
});

Deno.test('AIMEE_DOSING_MODE secret drives the platform defaults', () => {
  const prev = Deno.env.get('AIMEE_DOSING_MODE');
  try {
    Deno.env.set('AIMEE_DOSING_MODE', 'refuse');
    assertEquals(defaultPolicyFor('web').dosingMode, 'refuse');
    assertMatch(streamPrompt({ ...ctx, platform: 'web' }), /MUST NOT give any human dose/);
    Deno.env.delete('AIMEE_DOSING_MODE');
    assertEquals(defaultPolicyFor('ios').dosingMode, 'approved_reference');
    assert(streamPrompt({ ...ctx, platform: 'ios' }).includes('BPC-157 — 10 mg vial'));
  } finally {
    if (prev === undefined) Deno.env.delete('AIMEE_DOSING_MODE');
    else Deno.env.set('AIMEE_DOSING_MODE', prev);
  }
});

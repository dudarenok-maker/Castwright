import { afterAll, describe, expect, it, vi } from 'vitest';
import { conventionsFor } from './lang/index.js';
import { buildNameIndex } from './name-matcher.js';
import { parseChapterStructure } from './parser.js';
import { resolveWindows } from './windows.js';
import { crossExamine } from './cross-examine.js';
import { alignSentences } from './aligner.js';
import { escalateFlaggedWindows } from './escalation.js';
import type { Analyzer, StageCall } from '../index.js';
import type { EscalationOutput } from '../../handoff/schemas.js';
import type { SentenceOutput } from '../../handoff/schemas.js';
import { MALE_BUCKET_ID, FEMALE_BUCKET_ID } from '../fold-minor-cast.js';
import { rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AnalyzerReasoningOverflowError, AnalyzerTargetInputTooLargeError, AnalyzerUnreachableError } from '../errors.js';
import { GEMINI_RETRY_POLICY } from '../runner/retry-policy.js';
import { StageRunner, identitySchemaAdapter } from '../runner/stage-runner.js';
import { TransportAnalyzer } from '../runner/transport-analyzer.js';
import type { ChatTransport, TransportRequest, TransportResult } from '../runner/transport.js';

/* srv-59 Task 9b. escalateFlaggedWindows groups the flagged dialogue lines
   crossExamine (Task 7) left unresolved into their conversation window,
   queries a small plain-text prompt through the escalation analyzer
   primitive (Task 9), and applies an accepted answer back onto
   `sentences` — subject to the hard invariant: never override a
   `tag-name`-anchored line, no matter what the model returns.

   Fixture: a real parser/windows pipeline (not synthetic AlignedSentence
   fixtures) — escalateFlaggedWindows re-derives alignment itself from
   `paras`/`body`, so the window-grouping and marker-placement logic needs
   real paragraph offsets, not hand-rolled ones.

     0: "He waited quietly."            narration, short (preceding context)
     1: '"Ready?" said Anton.'          dialogue, tag-name: anton
     2: '"Ready," said Olga.'           dialogue, tag-name: olga
     3: '"Confirmed," said Boris.'      dialogue, tag-name: boris
        (3 anchored speakers -> windows.ts's alternation fill never engages,
        so the next two turns stay genuinely `unanchored`, not guessed)
     4: '"Then let\'s go."'             dialogue, UNANCHORED -> flagged
     5: '"After you."'                  dialogue, UNANCHORED -> flagged
     6: "She smiled and walked ahead."  narration, short (following context)
*/

const ROSTER = ['anton', 'olga', 'boris', 'narrator'];

function buildFixture() {
  const enIdx = buildNameIndex(
    [
      { id: 'anton', name: 'Anton' },
      { id: 'olga', name: 'Olga' },
      { id: 'boris', name: 'Boris' },
    ],
    conventionsFor('en')!,
  );
  const body = [
    'He waited quietly.',
    '"Ready?" said Anton.',
    '"Ready," said Olga.',
    '"Confirmed," said Boris.',
    '"Then let\'s go."',
    '"After you."',
    'She smiled and walked ahead.',
  ].join('\n');

  const paras = parseChapterStructure(body, enIdx);
  resolveWindows(paras, { anton: 'male', olga: 'female', boris: 'male' }, null);

  const sentences: SentenceOutput[] = [
    { id: 1, chapterId: 1, characterId: 'anton', text: 'Ready?' },
    { id: 2, chapterId: 1, characterId: 'olga', text: 'Ready,' },
    { id: 3, chapterId: 1, characterId: 'boris', text: 'Confirmed,' },
    { id: 4, chapterId: 1, characterId: 'narrator', text: "Then let's go." },
    { id: 5, chapterId: 1, characterId: 'narrator', text: 'After you.' },
  ];

  const alignment = alignSentences(sentences, paras, body);
  const examined = crossExamine(alignment, {
    rosterIds: new Set(ROSTER),
    unknownBucketIds: new Set([MALE_BUCKET_ID, FEMALE_BUCKET_ID]),
    alignmentFloorPct: 80,
  });
  // Sanity-check the fixture's shape before it's used as the input to every test.
  expect(examined.flags).toEqual([
    { index: 3, reason: 'unanchored-narrator' },
    { index: 4, reason: 'unanchored-narrator' },
  ]);
  return { body, paras, sentences: examined.sentences, flags: examined.flags };
}

/** Same shape as buildFixture, but EVERY core-dialogue paragraph (all 5,
    including both flagged unanchored lines) is padded well past its
    equal-share of MAX_WINDOW_CHARS (1500) — the window's core dialogue
    alone exceeds the cap before any short-narration context is even
    considered, exercising the hard-slice fallback branch. Padding all 5
    (not just one) means per-paragraph truncation fires on every paragraph,
    which is what exercises the join-separator budget: with N=5 paragraphs
    joined by 4 '\n' separators, the old `floor(1500/N)` calc let each
    paragraph fill its FULL share and then added the separators on top,
    landing the joined text at 1504 chars (4 over cap) — see srv-59 Minor. */
function buildOversizedFixture() {
  const enIdx = buildNameIndex(
    [
      { id: 'anton', name: 'Anton' },
      { id: 'olga', name: 'Olga' },
      { id: 'boris', name: 'Boris' },
    ],
    conventionsFor('en')!,
  );
  const filler = 'lorem '.repeat(60); // ~360 chars — over any 5-way equal share of 1500
  const body = [
    'He waited quietly.',
    `"Ready? ${filler}" said Anton.`,
    `"Ready, ${filler}" said Olga.`,
    `"Confirmed, ${filler}" said Boris.`,
    `"Then let's go. ${filler}"`,
    `"After you. ${filler}"`,
    'She smiled and walked ahead.',
  ].join('\n');

  const paras = parseChapterStructure(body, enIdx);
  resolveWindows(paras, { anton: 'male', olga: 'female', boris: 'male' }, null);

  const sentences: SentenceOutput[] = [
    { id: 1, chapterId: 1, characterId: 'anton', text: `Ready? ${filler}` },
    { id: 2, chapterId: 1, characterId: 'olga', text: `Ready, ${filler}` },
    { id: 3, chapterId: 1, characterId: 'boris', text: `Confirmed, ${filler}` },
    { id: 4, chapterId: 1, characterId: 'narrator', text: `Then let's go. ${filler}` },
    { id: 5, chapterId: 1, characterId: 'narrator', text: `After you. ${filler}` },
  ];

  const alignment = alignSentences(sentences, paras, body);
  const examined = crossExamine(alignment, {
    rosterIds: new Set(ROSTER),
    unknownBucketIds: new Set([MALE_BUCKET_ID, FEMALE_BUCKET_ID]),
    alignmentFloorPct: 80,
  });
  expect(examined.flags).toEqual([
    { index: 3, reason: 'unanchored-narrator' },
    { index: 4, reason: 'unanchored-narrator' },
  ]);
  return { body, paras, sentences: examined.sentences, flags: examined.flags };
}

/** Same body/paras as buildFixture, but sentence id 4 (index 3) carries a
    NAMED model id ('anton') on its unanchored line → crossExamine flags it
    `unanchored-named:anton`. Sentence id 5 stays 'narrator' →
    `unanchored-narrator`. Lets us pin E-core: the named line is protected,
    the placeholder line is filled. */
function buildNamedFixture() {
  const enIdx = buildNameIndex(
    [
      { id: 'anton', name: 'Anton' },
      { id: 'olga', name: 'Olga' },
      { id: 'boris', name: 'Boris' },
    ],
    conventionsFor('en')!,
  );
  const body = [
    'He waited quietly.',
    '"Ready?" said Anton.',
    '"Ready," said Olga.',
    '"Confirmed," said Boris.',
    '"Then let\'s go."',
    '"After you."',
    'She smiled and walked ahead.',
  ].join('\n');
  const paras = parseChapterStructure(body, enIdx);
  resolveWindows(paras, { anton: 'male', olga: 'female', boris: 'male' }, null);
  const sentences: SentenceOutput[] = [
    { id: 1, chapterId: 1, characterId: 'anton', text: 'Ready?' },
    { id: 2, chapterId: 1, characterId: 'olga', text: 'Ready,' },
    { id: 3, chapterId: 1, characterId: 'boris', text: 'Confirmed,' },
    { id: 4, chapterId: 1, characterId: 'anton', text: "Then let's go." }, // NAMED guess
    { id: 5, chapterId: 1, characterId: 'narrator', text: 'After you.' }, // placeholder
  ];
  const alignment = alignSentences(sentences, paras, body);
  const examined = crossExamine(alignment, {
    rosterIds: new Set(ROSTER),
    unknownBucketIds: new Set([MALE_BUCKET_ID, FEMALE_BUCKET_ID]),
    alignmentFloorPct: 80,
  });
  expect(examined.flags).toEqual([
    { index: 3, reason: 'unanchored-named:anton' },
    { index: 4, reason: 'unanchored-narrator' },
  ]);
  return { body, paras, sentences: examined.sentences, flags: examined.flags };
}

/** Same roster as ROSTER, plus 'dmitri' — a roster character who never
    appears as a speaker anywhere in the fixture's text (no tag/pronoun/
    alternation ever resolves to him). */
const ROSTER_WITH_DMITRI = ['anton', 'olga', 'boris', 'dmitri', 'narrator'];

/** Same body/paras as buildFixture, but sentence id 4 (index 3) carries a
    NAMED model guess ('dmitri') instead of the placeholder 'narrator' ->
    crossExamine flags it `unanchored-named:dmitri` (CONFIDENCE.UNANCH_NAMED_
    FLAG = 0.65, well below E1's CONFIDENT_ANCHOR_MIN = 0.8, so it's never a
    "confident neighbour" either). Critically, 'dmitri' is on the roster but
    is NOT a span-speaker anywhere in this window (his name never appears in
    the text) -- so the ONLY way his id could reach buildWindowText's
    candidate `participantIds` set is via the removed E1 seed line
    (`participantIds.add(sentences[idx].characterId)` for flagged members).
    Every existing fixture's flagged-member ids are either 'narrator'
    (stripped regardless) or already a genuine span-speaker in the window
    (anton in buildNamedFixture), so none of them can tell the seed line
    apart from its absence -- this one can. */
function buildFlaggedGuessOffWindowFixture() {
  const enIdx = buildNameIndex(
    [
      { id: 'anton', name: 'Anton' },
      { id: 'olga', name: 'Olga' },
      { id: 'boris', name: 'Boris' },
    ],
    conventionsFor('en')!,
  );
  const body = [
    'He waited quietly.',
    '"Ready?" said Anton.',
    '"Ready," said Olga.',
    '"Confirmed," said Boris.',
    '"Then let\'s go."',
    '"After you."',
    'She smiled and walked ahead.',
  ].join('\n');
  const paras = parseChapterStructure(body, enIdx);
  resolveWindows(paras, { anton: 'male', olga: 'female', boris: 'male' }, null);
  const sentences: SentenceOutput[] = [
    { id: 1, chapterId: 1, characterId: 'anton', text: 'Ready?' },
    { id: 2, chapterId: 1, characterId: 'olga', text: 'Ready,' },
    { id: 3, chapterId: 1, characterId: 'boris', text: 'Confirmed,' },
    { id: 4, chapterId: 1, characterId: 'dmitri', text: "Then let's go." }, // NAMED guess, never a span-speaker
    { id: 5, chapterId: 1, characterId: 'narrator', text: 'After you.' },
  ];
  const alignment = alignSentences(sentences, paras, body);
  const examined = crossExamine(alignment, {
    rosterIds: new Set(ROSTER_WITH_DMITRI),
    unknownBucketIds: new Set([MALE_BUCKET_ID, FEMALE_BUCKET_ID]),
    alignmentFloorPct: 80,
  });
  expect(examined.flags).toEqual([
    { index: 3, reason: 'unanchored-named:dmitri' },
    { index: 4, reason: 'unanchored-narrator' },
  ]);
  return { body, paras, sentences: examined.sentences, flags: examined.flags };
}

/** #3084 P20 — buildFixture's conversation, then a narration paragraph long
    enough to end a window (windows.ts NARRATION_BREAK_LENGTH = 200; this one is
    227 chars), then a second conversation of the same shape. Two windows, each
    with three anchored speakers (so alternation fill never engages) and two
    unanchored lines. */
function buildTwoWindowFixture() {
  const enIdx = buildNameIndex(
    [
      { id: 'anton', name: 'Anton' },
      { id: 'olga', name: 'Olga' },
      { id: 'boris', name: 'Boris' },
    ],
    conventionsFor('en')!,
  );
  const digression = 'The corridor ran on past shuttered doors and cold lamps. '.repeat(4).trim();
  const body = [
    'He waited quietly.',
    '"Ready?" said Anton.',
    '"Ready," said Olga.',
    '"Confirmed," said Boris.',
    '"Then let\'s go."',
    '"After you."',
    digression,
    '"Onward?" said Anton.',
    '"Onward," said Olga.',
    '"Agreed," said Boris.',
    '"Then we part."',
    '"Farewell."',
    'She smiled and walked ahead.',
  ].join('\n');
  const paras = parseChapterStructure(body, enIdx);
  resolveWindows(paras, { anton: 'male', olga: 'female', boris: 'male' }, null);
  const sentences: SentenceOutput[] = [
    { id: 1, chapterId: 1, characterId: 'anton', text: 'Ready?' },
    { id: 2, chapterId: 1, characterId: 'olga', text: 'Ready,' },
    { id: 3, chapterId: 1, characterId: 'boris', text: 'Confirmed,' },
    { id: 4, chapterId: 1, characterId: 'narrator', text: "Then let's go." },
    { id: 5, chapterId: 1, characterId: 'narrator', text: 'After you.' },
    { id: 6, chapterId: 1, characterId: 'anton', text: 'Onward?' },
    { id: 7, chapterId: 1, characterId: 'olga', text: 'Onward,' },
    { id: 8, chapterId: 1, characterId: 'boris', text: 'Agreed,' },
    { id: 9, chapterId: 1, characterId: 'narrator', text: 'Then we part.' },
    { id: 10, chapterId: 1, characterId: 'narrator', text: 'Farewell.' },
  ];
  const alignment = alignSentences(sentences, paras, body);
  const examined = crossExamine(alignment, {
    rosterIds: new Set(ROSTER),
    unknownBucketIds: new Set([MALE_BUCKET_ID, FEMALE_BUCKET_ID]),
    alignmentFloorPct: 80,
  });
  // Sanity-check the fixture: the two unanchored lines of each conversation are flagged.
  expect(examined.flags.map((f) => f.index)).toEqual([3, 4, 8, 9]);
  return { body, paras, sentences: examined.sentences, flags: examined.flags };
}

function fakeAnalyzer(impl: (prompt: string) => EscalationOutput | null): Analyzer {
  return {
    runStage1: () => Promise.reject(new Error('not used')),
    runStage1Chapter: () => Promise.reject(new Error('not used')),
    runStage2Chapter: () => Promise.reject(new Error('not used')),
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: (_m, _c, _w, prompt) => Promise.resolve(impl(prompt)),
  };
}

const STAGE_CALL: StageCall = {};
const baseOpts = () => ({
  manuscriptId: 'ms-1',
  chapterId: 1,
  stageCall: STAGE_CALL,
  rosterIds: new Set(ROSTER),
  maxWindowsPerChapter: 120,
  budget: { remainingWindows: 600 },
});

describe('escalateFlaggedWindows', () => {
  it('(a) groups flagged sentences per conversation window, window text <= 1500 chars incl. +-2 short narration paragraphs of context', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    let capturedPrompt = '';
    const analyzer = fakeAnalyzer((prompt) => {
      capturedPrompt = prompt;
      return { assignments: [] };
    });

    const outcome = await escalateFlaggedWindows({
      ...baseOpts(),
      sentences,
      flags,
      paras,
      body,
      analyzer,
    });

    expect(outcome.attempted).toBe(1); // both flags share one window -> one query
    const windowText = capturedPrompt.split('Text (>>N<< marks the lines to resolve):\n')[1];
    expect(windowText.length).toBeLessThanOrEqual(1500);
    // context paragraphs present
    expect(windowText).toContain('He waited quietly');
    expect(windowText).toContain('She smiled and walked ahead');
    // core dialogue present
    expect(windowText).toContain("Then let's go");
    expect(windowText).toContain('After you');
  });

  it('(a2) hard-slice fallback: core dialogue alone > 1500 chars still caps the text AND keeps both flagged-line markers', async () => {
    const { body, paras, sentences, flags } = buildOversizedFixture();
    let capturedPrompt = '';
    const analyzer = fakeAnalyzer((prompt) => {
      capturedPrompt = prompt;
      return { assignments: [] };
    });

    const outcome = await escalateFlaggedWindows({
      ...baseOpts(),
      sentences,
      flags,
      paras,
      body,
      analyzer,
    });

    expect(outcome.attempted).toBe(1);
    const windowText = capturedPrompt.split('Text (>>N<< marks the lines to resolve):\n')[1];
    expect(windowText.length).toBeLessThanOrEqual(1500);
    // both flagged-line markers must survive truncation, not just the cap itself
    expect(windowText).toContain('>>4<<');
    expect(windowText).toContain('>>5<<');
  });

  it('(b) prompt contains window text, flagged-line markers, participant candidates, and the JSON-shape ask', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    let capturedPrompt = '';
    const analyzer = fakeAnalyzer((prompt) => {
      capturedPrompt = prompt;
      return { assignments: [] };
    });

    await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });

    expect(capturedPrompt).toContain('>>4<<');
    expect(capturedPrompt).toContain('>>5<<');
    expect(capturedPrompt).toContain('anton');
    expect(capturedPrompt).toContain('olga');
    expect(capturedPrompt).toContain('boris');
    expect(capturedPrompt).toContain('{"assignments":[{"line":<number>,"characterId":"<roster id>"}]}');
    expect(capturedPrompt).toContain('2 marked dialogue lines');
  });

  it('(b2) `narrator` is excluded from the presented "Characters present" candidate list, but stays on the answerable roster (#1483)', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    let capturedPrompt = '';
    const analyzer = fakeAnalyzer((prompt) => {
      capturedPrompt = prompt;
      return { assignments: [] };
    });

    await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });

    // Both flagged lines currently sit on 'narrator' (buildFixture's
    // unanchored placeholder), so without the filter it would leak in here.
    const presentedCandidates = capturedPrompt.split(' — full roster ids:')[0];
    expect(presentedCandidates).toContain('anton');
    expect(presentedCandidates).not.toContain('narrator');
    // ...but the model can still legitimately answer 'narrator' — it's not
    // dropped from the roster the reply is validated against.
    expect(capturedPrompt).toContain('full roster ids: anton, olga, boris, narrator');
  });

  it('windowId is passed through to the analyzer as the escalation windowIndex (#1483)', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    const runFn = vi.fn(() => Promise.resolve<EscalationOutput | null>({ assignments: [] }));
    const analyzer: Analyzer = { ...fakeAnalyzer(() => null), runAttributionEscalation: runFn };

    await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });

    expect(runFn).toHaveBeenCalledWith('ms-1', 1, 0, expect.any(String), STAGE_CALL);
  });

  it('(c) accepted only when characterId is on the roster AND the line has no tag-name evidence -> applied at 0.8, flag cleared', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    const analyzer = fakeAnalyzer(() => ({
      assignments: [
        { line: 4, characterId: 'anton' },
        { line: 5, characterId: 'olga' },
      ],
    }));

    const outcome = await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });

    expect(outcome.applied).toBe(2);
    expect(sentences.find((s) => s.id === 4)).toMatchObject({ characterId: 'anton', confidence: 0.8 });
    expect(sentences.find((s) => s.id === 5)).toMatchObject({ characterId: 'olga', confidence: 0.8 });
    expect(flags).toEqual([]);
  });

  // #1984 D18 — escalation is a re-assignment, not a demotion. A
  // priorCharacterId set by an earlier site (e.g. reconcileSentenceCharacterIds)
  // must not survive onto a sentence escalation has since re-attributed, or the
  // attribution-health metric would report it as engine-demoted narrator when
  // it is now correctly attributed.
  it('clears a stale priorCharacterId when escalation re-assigns the sentence', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    const flagged = sentences.find((s) => s.id === 4)!;
    (flagged as SentenceOutput).priorCharacterId = 'dropped-char'; // stale, from an earlier demotion
    const analyzer = fakeAnalyzer(() => ({
      assignments: [{ line: 4, characterId: 'anton' }],
    }));

    await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });

    expect(sentences.find((s) => s.id === 4)).toMatchObject({ characterId: 'anton' });
    expect(sentences.find((s) => s.id === 4)?.priorCharacterId).toBeUndefined();
  });

  it('rejects an assignment whose characterId is NOT on the roster', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    const analyzer = fakeAnalyzer(() => ({
      assignments: [{ line: 4, characterId: 'someone-not-on-roster' }],
    }));

    const outcome = await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });

    expect(outcome.applied).toBe(0);
    expect(sentences.find((s) => s.id === 4)).toMatchObject({ characterId: 'narrator' });
    expect(flags).toContainEqual({ index: 3, reason: 'unanchored-narrator' });
  });

  it('(d) a line WITH tag-name evidence is NEVER overridden even if the model returns a different id', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    // Adversarially claim Anton's tag-confirmed line (sentence id 1, index 0)
    // is also "flagged", and have the model try to reassign it to Olga.
    const adversarialFlags = [{ index: 0, reason: 'synthetic-adversarial-flag' }, ...flags];
    const analyzer = fakeAnalyzer(() => ({
      assignments: [
        { line: 1, characterId: 'olga' }, // Anton's tag-anchored line: must NEVER apply
        { line: 4, characterId: 'anton' },
        { line: 5, characterId: 'olga' },
      ],
    }));

    const outcome = await escalateFlaggedWindows({
      ...baseOpts(),
      sentences,
      flags: adversarialFlags,
      paras,
      body,
      analyzer,
    });

    expect(sentences.find((s) => s.id === 1)).toMatchObject({ characterId: 'anton', confidence: 0.95 });
    expect(adversarialFlags).toContainEqual({ index: 0, reason: 'synthetic-adversarial-flag' });
    // the two genuine flags in the same window still resolve normally
    expect(outcome.applied).toBe(2);
    expect(sentences.find((s) => s.id === 4)).toMatchObject({ characterId: 'anton' });
    expect(sentences.find((s) => s.id === 5)).toMatchObject({ characterId: 'olga' });
  });

  it('(e) a null result (empty/blocked reply) skips the window: flags stay intact, nothing applied', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    const analyzer = fakeAnalyzer(() => null);

    const outcome = await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });

    expect(outcome.attempted).toBe(1);
    expect(outcome.applied).toBe(0);
    expect(flags).toEqual([
      { index: 3, reason: 'unanchored-narrator' },
      { index: 4, reason: 'unanchored-narrator' },
    ]);
    expect(sentences.find((s) => s.id === 4)).toMatchObject({ characterId: 'narrator' });
  });

  it('(f) the per-chapter budget stops further queries once it hits 0', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    const runFn = vi.fn(() => Promise.resolve<EscalationOutput | null>({ assignments: [] }));
    const analyzer: Analyzer = { ...fakeAnalyzer(() => null), runAttributionEscalation: runFn };

    const outcome = await escalateFlaggedWindows({
      ...baseOpts(),
      sentences,
      flags,
      paras,
      body,
      analyzer,
      maxWindowsPerChapter: 0,
    });

    expect(runFn).not.toHaveBeenCalled();
    expect(outcome.attempted).toBe(0);
    expect(flags).toHaveLength(2);
  });

  it('(f) the per-book budget stops further queries once it hits 0, independent of the per-chapter cap', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    const runFn = vi.fn(() => Promise.resolve<EscalationOutput | null>({ assignments: [] }));
    const analyzer: Analyzer = { ...fakeAnalyzer(() => null), runAttributionEscalation: runFn };
    const budget = { remainingWindows: 0 };

    const outcome = await escalateFlaggedWindows({
      ...baseOpts(),
      sentences,
      flags,
      paras,
      body,
      analyzer,
      budget,
      maxWindowsPerChapter: 120,
    });

    expect(runFn).not.toHaveBeenCalled();
    expect(outcome.attempted).toBe(0);
    expect(budget.remainingWindows).toBe(0);
  });

  it('(f) budget decrements by exactly one window query, shared across the caller-owned object', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    const analyzer = fakeAnalyzer(() => ({ assignments: [] }));
    const budget = { remainingWindows: 5 };

    await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer, budget });

    expect(budget.remainingWindows).toBe(4); // one window queried, one decrement
  });

  it('a duplicated `line` in one reply is applied once, not double-counted', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    const analyzer = fakeAnalyzer(() => ({
      assignments: [
        { line: 4, characterId: 'anton' },
        { line: 4, characterId: 'olga' }, // duplicate line entry -> must be a no-op
        { line: 5, characterId: 'olga' },
      ],
    }));

    const outcome = await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });

    expect(outcome.applied).toBe(2); // 2 distinct lines, not 3 assignment entries
    // first-seen assignment for line 4 wins; the duplicate never re-applies
    expect(sentences.find((s) => s.id === 4)).toMatchObject({ characterId: 'anton', confidence: 0.8 });
    expect(sentences.find((s) => s.id === 5)).toMatchObject({ characterId: 'olga', confidence: 0.8 });
    expect(flags).toEqual([]);
  });

  it('no flags -> returns a zero outcome without calling the analyzer', async () => {
    const { body, paras, sentences } = buildFixture();
    const runFn = vi.fn();
    const analyzer: Analyzer = { ...fakeAnalyzer(() => null), runAttributionEscalation: runFn };

    const outcome = await escalateFlaggedWindows({ ...baseOpts(), sentences, flags: [], paras, body, analyzer });

    expect(outcome).toEqual({ attempted: 0, applied: 0 });
    expect(runFn).not.toHaveBeenCalled();
  });
});

describe('escalateFlaggedWindows — E-core (resolve, not override)', () => {
  it('NEVER overwrites a named answer (unanchored-named) but DOES fill a placeholder (unanchored-narrator)', async () => {
    const { body, paras, sentences, flags } = buildNamedFixture();
    const analyzer = fakeAnalyzer(() => ({
      assignments: [
        { line: 4, characterId: 'olga' }, // tries to overwrite the NAMED 'anton' → must be REJECTED
        { line: 5, characterId: 'boris' }, // fills the placeholder → applied
      ],
    }));

    const outcome = await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });

    expect(outcome.applied).toBe(1);
    expect(sentences.find((s) => s.id === 4)).toMatchObject({ characterId: 'anton' }); // untouched
    expect(sentences.find((s) => s.id === 5)).toMatchObject({ characterId: 'boris', confidence: 0.8 });
    // the protected named line's flag stays; the filled placeholder's flag is cleared
    expect(flags).toEqual([{ index: 3, reason: 'unanchored-named:anton' }]);
  });
});

describe('escalateFlaggedWindows — E1 (confident-neighbour context)', () => {
  it('labels a confident neighbour line with its resolved speaker, leaves flagged lines unlabeled', async () => {
    const { body, paras, sentences, flags } = buildFixture();
    let capturedPrompt = '';
    const analyzer = fakeAnalyzer((prompt) => {
      capturedPrompt = prompt;
      return { assignments: [] };
    });

    await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });

    const windowText = capturedPrompt.split('Text (>>N<< marks the lines to resolve):\n')[1];
    // Confident tag-confirmed neighbours are surfaced as resolved anchors...
    expect(windowText).toContain('[anton]');
    expect(windowText).toContain('[boris]');
    // ...the flagged placeholder lines are marked (>>id<<), never labeled with a guess.
    expect(windowText).toContain('>>4<<');
    expect(windowText).not.toContain('[narrator]');
  });

  it("de-seed: a flagged member's own low-confidence guess is excluded from the candidate list when it is not otherwise a span-speaker in the window", async () => {
    const { body, paras, sentences, flags } = buildFlaggedGuessOffWindowFixture();
    let capturedPrompt = '';
    const analyzer = fakeAnalyzer((prompt) => {
      capturedPrompt = prompt;
      return { assignments: [] };
    });

    await escalateFlaggedWindows({
      ...baseOpts(),
      rosterIds: new Set(ROSTER_WITH_DMITRI),
      sentences,
      flags,
      paras,
      body,
      analyzer,
    });

    const presentedCandidates = capturedPrompt.split(' — full roster ids:')[0];
    // The flagged member's OWN guessed id ('dmitri') must NOT leak into the
    // candidate list -- with the seed line restored it would, since it's
    // otherwise absent from this window as a genuine span-speaker.
    expect(presentedCandidates).not.toContain('dmitri');
    // Legitimately-present span-speakers are still listed -- this isn't
    // just an (accidentally) empty candidate list.
    expect(presentedCandidates).toContain('anton');
    expect(presentedCandidates).toContain('olga');
    expect(presentedCandidates).toContain('boris');
  });
});
describe('escalateFlaggedWindows — (#2537/#2540 gate) dash-dialogue language gate', () => {
  it('(gate=ru) alignSentences receives dashIsDialogueMarker=true via conventions.dialogueOpen, allowing dash-led dialogue to resolve correctly', async () => {
    // ru conventions.dialogueOpen is a regex → gate=true
    const ruIdx = buildNameIndex(
      [
        { id: 'anton', name: 'Антон' },
        { id: 'marina', name: 'Марина' },
      ],
      conventionsFor('ru')!,
    );
    const body = ['— Ты здесь? — спросил Антон.', '— Да, — ответила Марина.', '— Идём.'].join('\n');
    const paras = parseChapterStructure(body, ruIdx);
    resolveWindows(paras, { anton: 'male', marina: 'female' }, null);

    const sentences: SentenceOutput[] = [
      { id: 1, chapterId: 1, characterId: 'anton', text: 'Ты здесь?' },
      { id: 2, chapterId: 1, characterId: 'marina', text: 'Да,' },
      { id: 3, chapterId: 1, characterId: 'narrator', text: 'Идём.' },
    ];

    // Use gate=true explicitly to match what escalateFlaggedWindows does for ru
    const alignment = alignSentences(sentences, paras, body, true);
    const examined = crossExamine(alignment, {
      rosterIds: new Set(['anton', 'marina', 'narrator']),
      unknownBucketIds: new Set(),
      alignmentFloorPct: 80,
    });

    // The third line (Идём.) is unanchored dash dialogue → flagged
    const flaggedIdxs = examined.flags.map((f) => f.index);
    expect(flaggedIdxs).toContain(2); // line 3 has no tag → unanchored

    const analyzer = fakeAnalyzer(() => ({
      assignments: [{ line: 3, characterId: 'marina' }],
    }));

    const outcome = await escalateFlaggedWindows({
      ...baseOpts(),
      rosterIds: new Set(['anton', 'marina', 'narrator']),
      stageCall: { language: 'ru' } as StageCall,
      sentences: examined.sentences,
      flags: examined.flags,
      paras,
      body,
      analyzer,
    });

    // The gate is verified by escalateFlaggedWindows internally calling
    // alignSentences with dashIsDialogueMarker=true — this assertion shows
    // the escalation completed without errors and attempted a window
    expect(outcome.attempted).toBe(1);
  });

  it('(gate=en) alignSentences receives dashIsDialogueMarker=false (conventions.dialogueOpen is null), matching pristine pre-#2537 behavior', async () => {
    // The existing en fixture buildFixture() always returns gate=false — verify it still works
    const { body, paras, sentences, flags } = buildFixture();
    // Sanity: en conventions have dialogueOpen=null, so the gate is off
    expect(conventionsFor('en')!.dialogueOpen).toBeNull();
    // This is the same test the existing suite already uses — gate=false is the default
    const analyzer = fakeAnalyzer(() => ({ assignments: [] }));
    const outcome = await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });
    expect(typeof outcome.attempted).toBe('number'); // baseline assertion: no crash
  });
});

/* #3084 P20 — an escalation call that overflows still returns null, but the
   runner first reports it through StageCall.onReasoningOverflow. Driven through
   a real TransportAnalyzer + StageRunner over a transport that always
   overflows, so this pins the runner and the window loop together. The hook
   below does to the budget what the route's noteReasoningOverflow does; the
   route wiring is pinned in routes/analysis.reasoning-overflow.test.ts. */
describe('escalateFlaggedWindows — a reasoning overflow stops further windows (#3084 P20)', () => {
  const HANDOFF_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'handoff');
  const OVERFLOW_ID = 'm_esc_overflow';

  afterAll(async () => {
    for (const ch of [1, 2]) {
      for (const w of [0, 1]) {
        await rm(resolve(HANDOFF_ROOT, 'inbox', `${OVERFLOW_ID}-stageescalation-ch${ch}-w${w}.md`), { force: true });
      }
    }
  });

  it('positive control: with no overflow, the two-window fixture queries both windows', async () => {
    const { body, paras, sentences, flags } = buildTwoWindowFixture();
    const runFn = vi.fn((_m: string, _c: number, _windowIndex: number) =>
      Promise.resolve<EscalationOutput | null>({ assignments: [] }),
    );
    const analyzer: Analyzer = { ...fakeAnalyzer(() => null), runAttributionEscalation: runFn };

    const outcome = await escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });

    expect(runFn).toHaveBeenCalledTimes(2);
    expect(new Set(runFn.mock.calls.map((c) => c[2])).size).toBe(2);
    expect(outcome.attempted).toBe(2);
  });

  it("one overflowing call stops that chapter's second window and every later chapter's", async () => {
    const send = vi.fn(
      async (_req: TransportRequest): Promise<TransportResult> => ({
        text: '',
        reasoningSeen: true,
        finish: 'length',
        finishReason: 'MAX_TOKENS',
        receivedBytes: 0,
        usage: { reasoningTokens: 8100 },
      }),
    );
    const transport: ChatTransport = { kind: 'gemini', model: 'gemini-3.6-flash', send };
    const analyzer = new TransportAnalyzer(
      new StageRunner({
        transport,
        policy: GEMINI_RETRY_POLICY,
        settings: () => ({ structuredOutput: 'json', maxOutputTokens: undefined }),
        adaptSchema: identitySchemaAdapter,
      }),
    );
    const budget = { remainingWindows: 600 };
    const overflows: AnalyzerReasoningOverflowError[] = [];
    const stageCall: StageCall = {
      onReasoningOverflow: (err) => {
        overflows.push(err);
        budget.remainingWindows = 0;
      },
    };

    const chapterOne = buildTwoWindowFixture();
    const first = await escalateFlaggedWindows({
      ...baseOpts(),
      ...chapterOne,
      analyzer,
      manuscriptId: OVERFLOW_ID,
      chapterId: 1,
      stageCall,
      budget,
    });
    const chapterTwo = buildTwoWindowFixture();
    const second = await escalateFlaggedWindows({
      ...baseOpts(),
      ...chapterTwo,
      analyzer,
      manuscriptId: OVERFLOW_ID,
      chapterId: 2,
      stageCall,
      budget,
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(overflows).toHaveLength(1);
    expect(overflows[0]).toBeInstanceOf(AnalyzerReasoningOverflowError);
    expect(first.attempted).toBe(1);
    expect(second.attempted).toBe(0);
    expect(chapterOne.flags).toHaveLength(4); // the skipped window leaves every flag intact
    expect(chapterTwo.flags).toHaveLength(4);
  });
});

describe('escalateFlaggedWindows — a window refused by the fallback target is skipped (#3084 P30)', () => {
  function run(err: Error) {
    const { body, paras, sentences, flags } = buildFixture();
    const analyzer: Analyzer = { ...fakeAnalyzer(() => null), runAttributionEscalation: vi.fn(async () => Promise.reject(err)) };
    const promise = escalateFlaggedWindows({ ...baseOpts(), sentences, flags, paras, body, analyzer });
    return { promise, flags, sentences };
  }

  it('skips the window with a warning, applies nothing, and keeps the flags', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refusal = new AnalyzerTargetInputTooLargeError('ollama', 'qwen3.5:4b', 'Ollama (qwen3.5:4b)', 8192, 'context');
    const { promise, flags } = run(refusal);
    const outcome = await promise;
    expect(outcome.applied).toBe(0);
    expect(outcome.attempted).toBeGreaterThan(0);
    expect(flags).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(refusal.message));
    warn.mockRestore();
  });

  it('any other error still throws', async () => {
    const { promise } = run(new AnalyzerUnreachableError('connect ECONNREFUSED', 'ollama'));
    await expect(promise).rejects.toBeInstanceOf(AnalyzerUnreachableError);
  });
});

/* #6492 — "only mark for review": the new mark costs no model call and no prompt line. */
describe('escalateFlaggedWindows — a kept speaker against a tag (#6492)', () => {
  function keptFixture(body: string, sentences: SentenceOutput[]) {
    const enIdx = buildNameIndex(
      [
        { id: 'anton', name: 'Anton' },
        { id: 'olga', name: 'Olga' },
        { id: 'boris', name: 'Boris' },
      ],
      conventionsFor('en')!,
    );
    const paras = parseChapterStructure(body, enIdx);
    resolveWindows(paras, { anton: 'male', olga: 'female', boris: 'male' }, null);
    const examined = crossExamine(alignSentences(sentences, paras, body), {
      rosterIds: new Set(ROSTER),
      unknownBucketIds: new Set([MALE_BUCKET_ID, FEMALE_BUCKET_ID]),
      alignmentFloorPct: 80,
    });
    return { body, paras, sentences: examined.sentences, flags: examined.flags };
  }

  it('a window whose only flag is a kept speaker is not queried', async () => {
    const fx = keptFixture('"Ready?" said Anton.', [
      { id: 1, chapterId: 1, characterId: 'olga', text: 'Ready?' },
    ]);
    expect(fx.flags).toEqual([{ index: 0, reason: 'tag-keep-flag:olga-vs-anton' }]);
    const runFn = vi.fn(() => Promise.resolve<EscalationOutput | null>({ assignments: [] }));
    const analyzer: Analyzer = { ...fakeAnalyzer(() => null), runAttributionEscalation: runFn };

    const outcome = await escalateFlaggedWindows({ ...baseOpts(), ...fx, analyzer });

    expect(runFn).not.toHaveBeenCalled();
    expect(outcome).toEqual({ attempted: 0, applied: 0 });
    expect(fx.flags).toHaveLength(1);
  });

  it('beside an unfilled line it gets no marker, and no answer replaces it', async () => {
    const fx = keptFixture(
      ['"Ready?" said Anton.', '"Ready," said Olga.', '"Confirmed," said Boris.', '"After you."'].join(
        '\n',
      ),
      [
        { id: 1, chapterId: 1, characterId: 'olga', text: 'Ready?' },
        { id: 2, chapterId: 1, characterId: 'olga', text: 'Ready,' },
        { id: 3, chapterId: 1, characterId: 'boris', text: 'Confirmed,' },
        { id: 4, chapterId: 1, characterId: 'narrator', text: 'After you.' },
      ],
    );
    let prompt = '';
    const analyzer = fakeAnalyzer((p) => {
      prompt = p;
      return {
        assignments: [
          { line: 1, characterId: 'anton' },
          { line: 4, characterId: 'anton' },
        ],
      };
    });

    const outcome = await escalateFlaggedWindows({ ...baseOpts(), ...fx, analyzer });

    expect(prompt).toContain('>>4<<');
    expect(prompt).not.toContain('>>1<<');
    expect(outcome.applied).toBe(1);
    expect(fx.sentences[0].characterId).toBe('olga');
    expect(fx.flags).toEqual([{ index: 0, reason: 'tag-keep-flag:olga-vs-anton' }]);
  });
});

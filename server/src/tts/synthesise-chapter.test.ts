/* Regression coverage for the chapter synthesis voice-routing contract.

   The Elwyn/Ro bug: synthesiseChapter dropped every hint field from the cast
   before calling pickVoiceForEngine. The picker then had nothing to work with
   beyond id/name/attributes, inferGender returned 'unknown' for any character
   whose attributes didn't contain a gendered noun, and the fallback was
   narrator-cool. Net effect: Oduvan (male) and Ro (female) both came out
   sounding like the narrator.

   These tests pin the contract so a future refactor cannot silently revert
   the hint plumbing. They use a fake provider (no real synthesis) and assert
   on the voiceName argument the picker resolves for each speaker. */

import { describe, it, expect, vi } from 'vitest';
import {
  buildSentenceGroups,
  synthesiseChapter,
  toVoiceLike,
  ChapterSynthTimeoutError,
  MissingDesignedVoiceError,
  RecycleStormError,
  buildHintFromCast,
  type CastCharacter,
} from './synthesise-chapter.js';
import { VoiceLoadFailedError } from './tts-errors.js';
import { pickVoiceForEngine } from './voice-mapping.js';
import { normaliseForTts } from './text-normalize.js';
import { textHashForStale } from '../audio/segments-io.js';
import type { SentenceOutput } from '../handoff/schemas.js';
import type {
  SynthesizeInput,
  SynthesizeOutput,
  SynthesizeBatchInput,
  SynthesizeBatchOutput,
  TtsProvider,
} from './index.js';

const GEMINI_MALE_VOICES = new Set(['Charon', 'Algieba', 'Puck', 'Orus', 'Iapetus', 'Sadachbia']);
const GEMINI_FEMALE_VOICES = new Set([
  'Despina',
  'Vindemiatrix',
  'Kore',
  'Leda',
  'Aoede',
  'Callirrhoe',
]);
const GEMINI_NARRATOR_VOICES = new Set(['Zephyr', 'Sulafat', 'Algenib', 'Achernar']);

function makeProvider(): TtsProvider & { calls: Array<SynthesizeInput> } {
  const calls: SynthesizeInput[] = [];
  return {
    calls,
    async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
      calls.push(input);
      /* Minimum-viable PCM (one stereo-equivalent 16-bit sample at 24 kHz).
         synthesiseChapter only inspects sampleRate and length; content is
         irrelevant. */
      return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
    },
  };
}

function sentence(id: number, characterId: string, text = 'Line.'): SentenceOutput {
  return { id, chapterId: 1, characterId, text };
}

describe('synthesiseChapter voice routing', () => {
  it('routes a male character to the male voice bucket when gender is set on the cast', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'oduvan',
        name: 'Oduvan',
        gender: 'male',
        ageRange: 'adult',
        attributes: ['caring', 'firm', 'patient'],
        description: 'A medical professional balancing genuine care with firmness.',
      },
    ];
    const provider = makeProvider();

    await synthesiseChapter({
      sentences: [sentence(1, 'oduvan')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
    });

    expect(provider.calls).toHaveLength(1);
    const used = provider.calls[0].voiceName;
    expect(GEMINI_MALE_VOICES, `Expected ${used} in male bucket`).toContain(used);
    expect(GEMINI_NARRATOR_VOICES, `Got narrator voice ${used} for male cast`).not.toContain(used);
  });

  it('routes a female character to the female voice bucket when gender is set on the cast', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'nim',
        name: 'Nim',
        gender: 'female',
        ageRange: 'adult',
        attributes: ['sarcastic', 'blunt', 'intimidating'],
        description: 'A sharp-tongued goblin with brutal honesty.',
      },
    ];
    const provider = makeProvider();

    await synthesiseChapter({
      sentences: [sentence(1, 'nim')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
    });

    const used = provider.calls[0].voiceName;
    expect(GEMINI_FEMALE_VOICES, `Expected ${used} in female bucket`).toContain(used);
    expect(GEMINI_NARRATOR_VOICES, `Got narrator voice ${used} for female cast`).not.toContain(
      used,
    );
  });

  it('keeps the narrator on a narrator voice', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        attributes: ['observational'],
        tone: { warmth: 24, pace: 65, authority: 70, emotion: 59 },
      },
    ];
    const provider = makeProvider();

    await synthesiseChapter({
      sentences: [sentence(1, 'narrator')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
    });

    expect(GEMINI_NARRATOR_VOICES).toContain(provider.calls[0].voiceName);
  });

  it('uses different voice buckets per speaker within the same chapter (multi-character regression)', async () => {
    /* The exact bug scenario from Day One of the Coalfall Commission: three
       speakers, only the narrator gendered by id. Without the hint plumbing,
       Oduvan and Ro both collapsed onto the narrator-cool bucket. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
      {
        id: 'oduvan',
        name: 'Oduvan',
        gender: 'male',
        ageRange: 'adult',
        attributes: ['caring', 'firm'],
      },
      {
        id: 'nim',
        name: 'Nim',
        gender: 'female',
        ageRange: 'adult',
        attributes: ['sarcastic', 'blunt'],
      },
    ];
    const provider = makeProvider();

    await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'And it made Marlow queasier.'),
        sentence(2, 'oduvan', 'Lifetime of pain if you do not listen.'),
        sentence(3, 'nim', 'Moving from denial mode to sulky boy.'),
      ],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
    });

    expect(provider.calls).toHaveLength(3);
    const [narratorVoice, oduvanVoice, roVoice] = provider.calls.map((c) => c.voiceName);

    expect(GEMINI_NARRATOR_VOICES, `narrator → ${narratorVoice}`).toContain(narratorVoice);
    expect(GEMINI_MALE_VOICES, `oduvan → ${oduvanVoice}`).toContain(oduvanVoice);
    expect(GEMINI_FEMALE_VOICES, `ro → ${roVoice}`).toContain(roVoice);

    /* All three must be distinct — the original bug collapsed them onto the
       same narrator voice. */
    expect(new Set([narratorVoice, oduvanVoice, roVoice]).size).toBe(3);
  });

  it('honours an abort signal between groups (per-bookId mutex regression)', async () => {
    /* The per-bookId server mutex aborts the prior handler's controller when a
       new POST arrives for the same book. The synthesis loop must check the
       signal between groups so a stale handler stops within seconds instead
       of running the chapter to completion (each Coqui group can be minutes
       on CPU). This is what unstuck the pause→resume loop. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
      { id: 'oduvan', name: 'Oduvan', gender: 'male', attributes: ['caring'] },
      { id: 'nim', name: 'Nim', gender: 'female', attributes: ['blunt'] },
    ];
    const controller = new AbortController();
    const provider = makeProvider();
    const originalSynth = provider.synthesize.bind(provider);
    provider.synthesize = async (input) => {
      const out = await originalSynth(input);
      if (provider.calls.length === 1) controller.abort();
      return out;
    };

    await expect(
      synthesiseChapter({
        sentences: [
          sentence(1, 'narrator', 'First group.'),
          sentence(2, 'oduvan', 'Second group.'),
          sentence(3, 'nim', 'Third group.'),
        ],
        cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    /* Group 1 ran (and fired abort); groups 2 and 3 must NOT have run. */
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].voiceName).toBeTruthy();
  });

  it('forwards the abort signal into each provider call so a mid-call abort cancels the fetch', async () => {
    /* The sidecar's /synthesize call can take a minute on CPU; the
       between-groups check alone isn't enough if we're inside a slow call
       when the user pauses or a fresh POST displaces us. The provider must
       receive the same signal so the underlying fetch rejects with
       AbortError mid-flight. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
    ];
    const controller = new AbortController();
    const provider = makeProvider();

    await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'Line.')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      signal: controller.signal,
      /* Watchdog OFF: with no per-call timeout the parent signal is forwarded
         verbatim, which is what this identity assertion pins. The derived-child
         path (callTimeoutMs > 0) is covered by the plan-148 timeout tests. */
      callTimeoutMs: 0,
    });

    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].signal).toBe(controller.signal);
  });

  it('fires onGroupStart BEFORE the provider call for each group (stall-timer reset regression)', async () => {
    /* The "Worker has gone quiet" bug: a single same-speaker group can be a
       multi-minute synth call on CPU. The client's 30s stall detector fires
       if no tick arrives in that window. Without onGroupStart we only ticked
       at group completion, which made every long call look like a hang.

       This test pins the *ordering*: onGroupStart must run before the
       provider.synthesize call, so the SSE route can emit a "started" tick
       that resets the stall timer at the start of each group. Future
       refactors that move the callback after the synth would silently
       regress the stall UX. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
      { id: 'oduvan', name: 'Oduvan', gender: 'male', attributes: ['caring'] },
    ];
    const events: string[] = [];
    const provider: TtsProvider = {
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        events.push(`synth:${input.voiceName}`);
        return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };

    await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'First.'), sentence(2, 'oduvan', 'Second.')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      onGroupStart: ({ group }) => events.push(`start:${group.characterId}`),
      onGroupComplete: ({ group }) => events.push(`complete:${group.characterId}`),
    });

    /* Strict ordering per group: start → synth → complete. The exact voice
       name chosen by pickVoiceForEngine isn't load-bearing here — only that
       a synth event is sandwiched between start and complete for each group. */
    expect(events).toHaveLength(6);
    expect(events[0]).toBe('start:narrator');
    expect(events[1]).toMatch(/^synth:/);
    expect(events[2]).toBe('complete:narrator');
    expect(events[3]).toBe('start:oduvan');
    expect(events[4]).toMatch(/^synth:/);
    expect(events[5]).toBe('complete:oduvan');
  });

  it('scrubs all-caps openers and em-dashes before handing text to the provider (chapter-2 regression)', async () => {
    /* The canonical The Hollow Tide chapter-2 opener fed XTTS
       a 3-sentence narrator group whose first sentence was all-caps
       ("THE NEXT SECOND WAS A HAZE.") with two em-dashes in the
       follow-on. XTTS spelled the all-caps letter-by-letter and looped
       around the dashes, producing ~60s of garbled audio for what
       should have been ~13s of speech.

       The synth path now runs `normaliseForTts` immediately before each
       provider call. This test pins that contract end-to-end: assert on
       what the provider actually received, not on the helper alone, so
       a future refactor that bypasses the normalizer fails here. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
    ];
    const provider = makeProvider();

    await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'THE NEXT SECOND WAS A HAZE.'),
        sentence(
          2,
          'narrator',
          'The car swerved right—missing Wren by inches—then jumped the curb and sideswiped a streetlight.',
        ),
        sentence(
          3,
          'narrator',
          'The heavy steel lantern cracked from its base and plummeted toward Wren.',
        ),
      ],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
    });

    /* Plan 70d: one provider call per sentence (no same-speaker folding).
       The normalisation contract still applies to every group — assert
       per-call so a future regression to either the folding or the
       normaliser surfaces here. */
    expect(provider.calls).toHaveLength(3);
    for (const call of provider.calls) {
      expect(call.text, `provider received: ${call.text}`).not.toMatch(/[A-Z]{3,}/);
      expect(call.text, `provider received: ${call.text}`).not.toMatch(/[—–]/);
    }
    expect(provider.calls[0].text).toBe('The Next Second Was A Haze.');
    expect(provider.calls[1].text).toContain('Wren by inches, then');
  });

  it('resamples mid-chapter sample-rate mismatches to the first-group anchor (Kokoro/Coqui co-cast regression)', async () => {
    /* Per-character engine overrides allow a chapter to mix Kokoro (24 kHz)
       and Coqui (22.05 kHz) speakers. Before resampling landed, the synth
       loop threw on the first mismatched group, bricking the chapter for a
       recoverable condition. Pin: a chapter whose second group returns a
       different sampleRate completes without throwing, and the segments
       array stays monotonic. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
      { id: 'oduvan', name: 'Oduvan', gender: 'male', attributes: ['caring'] },
    ];
    let callIndex = 0;
    const provider: TtsProvider = {
      async synthesize(_input: SynthesizeInput): Promise<SynthesizeOutput> {
        /* First group: 24 kHz (Kokoro anchor). Second group: 22.05 kHz —
           the synth loop must resample group 2 to the 24 kHz anchor. The
           PCM payload here is real enough to flow through the resampler
           (10 samples each), so we exercise the actual resample path. */
        const sampleRate = callIndex++ === 0 ? 24000 : 22050;
        const pcm = Buffer.alloc(10 * 2);
        for (let i = 0; i < 10; i++) pcm.writeInt16LE(1000 + i * 100, i * 2);
        return { pcm, sampleRate, mimeType: 'audio/pcm' };
      },
    };

    const result = await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'First group.'),
        sentence(2, 'oduvan', 'Second group with a different rate.'),
      ],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
    });

    /* No throw, chapter anchors on the first group's rate. */
    expect(result.sampleRate).toBe(24000);
    expect(result.segments).toHaveLength(2);
    /* Segments are monotonic and contiguous — the resampled group's byte
       count contributes to the second segment's endSec, which must be
       strictly greater than the first segment's endSec. */
    expect(result.segments[1].startSec).toBe(result.segments[0].endSec);
    expect(result.segments[1].endSec).toBeGreaterThan(result.segments[1].startSec);
    /* Concatenated PCM length is consistent with the duration at the
       anchor rate (2 bytes per sample at 24 kHz). */
    const expectedBytes = Math.round(result.durationSec * 24000) * 2;
    expect(Math.abs(result.pcm.length - expectedBytes)).toBeLessThanOrEqual(2);
  });

  it('falls back to gendered inference from description when explicit gender is absent', async () => {
    /* Belt-and-braces: if the analyzer cached an older shape without
       `gender:`, the prose description still carries enough signal to land
       in the right bucket. */
    const cast: CastCharacter[] = [
      {
        id: 'marlow',
        name: 'Marlow',
        attributes: ['playful', 'witty'],
        description:
          'A witty young man recovering from his injuries. He often grins and jokes when he is scared. He keeps trying to reassure himself.',
      },
    ];
    const provider = makeProvider();

    await synthesiseChapter({
      sentences: [sentence(1, 'marlow')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
    });

    const used = provider.calls[0].voiceName;
    expect(
      GEMINI_MALE_VOICES,
      `Expected description-based fallback to male, got ${used}`,
    ).toContain(used);
  });
});

/* ── Transient-failure auto-retry ──────────────────
   End-to-end coverage of the retry wiring: when the provider throws a
   transient error, synthesiseChapter must NOT fail the chapter — it must
   re-call the provider after a short backoff. When the failure persists
   past the retry budget, the chapter must fail with the last underlying
   error. The retry helper's own contract is unit-tested in
   `retry.test.ts`; these tests pin the wiring at the call site. */

describe('synthesiseChapter auto-retry on transient TTS failures', () => {
  it("absorbs two transient 503s and returns the third attempt's audio", async () => {
    /* The headline plan-13 scenario: sidecar returns 503 twice (e.g. brief
       CUDA OOM, mid-restart 502 surfaced as 503), then a 200. The retry
       wrapper inside the per-group loop must replay the call so the
       chapter completes without the user clicking Retry. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
    ];
    const events: string[] = [];
    let attemptIndex = 0;
    const provider: TtsProvider = {
      async synthesize(_input: SynthesizeInput): Promise<SynthesizeOutput> {
        attemptIndex += 1;
        events.push(`attempt:${attemptIndex}`);
        if (attemptIndex < 3) {
          throw Object.assign(new Error(`Local TTS sidecar returned 503: model loading`), {
            transient: true as const,
            status: 503,
          });
        }
        return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };
    const retries: number[] = [];

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'Line.')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      onGroupRetry: ({ attempt }) => retries.push(attempt),
    });

    /* Three provider invocations total (1 primary + 2 retries). */
    expect(events).toEqual(['attempt:1', 'attempt:2', 'attempt:3']);
    /* onGroupRetry fired twice — once before attempt 2, once before attempt 3. */
    expect(retries).toEqual([2, 3]);
    /* Chapter completed normally; PCM round-trips through. */
    expect(result.pcm.length).toBe(2);
    expect(result.segments).toHaveLength(1);
  });

  it('throws the last transient error when all retries fail', async () => {
    /* Retry budget exhausts → the underlying error bubbles out so the
       route can flip the chapter to chapter_failed with a meaningful
       message. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
    ];
    let attemptIndex = 0;
    const provider: TtsProvider = {
      async synthesize(_input: SynthesizeInput): Promise<SynthesizeOutput> {
        attemptIndex += 1;
        throw Object.assign(
          new Error(`Local TTS sidecar returned 503: persistent #${attemptIndex}`),
          { transient: true as const, status: 503 },
        );
      },
    };

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'narrator', 'Line.')],
        cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
      }),
    ).rejects.toThrow(/persistent #3/);

    /* 3 attempts = 1 primary + 2 retries. */
    expect(attemptIndex).toBe(3);
  });

  it('does NOT retry a non-transient error (4xx fails immediately)', async () => {
    /* A 400 (bad request — model name unknown) won't get better on
       retry. Bail on the first throw so the user sees the actionable
       error fast instead of waiting through two needless backoffs. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
    ];
    let attemptIndex = 0;
    const provider: TtsProvider = {
      async synthesize(_input: SynthesizeInput): Promise<SynthesizeOutput> {
        attemptIndex += 1;
        throw Object.assign(new Error(`Local TTS sidecar returned 400: unknown model 'wat'`), {
          transient: false as const,
          status: 400,
        });
      },
    };

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'narrator', 'Line.')],
        cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
      }),
    ).rejects.toThrow(/unknown model/);

    expect(attemptIndex).toBe(1);
  });

  it('does NOT retry a poisoned-CUDA 503 (poisoned bodies need a restart, not a retry)', async () => {
    /* The sidecar's CUDA-poison fast-fail (`{ "detail": "...", "poisoned":
       true }` body) won't recover until the sidecar restarts. SidecarTtsProvider
       annotates these with `transient: false`; even though the status code
       is 503, the retry wrapper must bail immediately so the UI can
       surface the "restart the sidecar" banner without delay. This test
       simulates that annotation. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
    ];
    let attemptIndex = 0;
    const provider: TtsProvider = {
      async synthesize(_input: SynthesizeInput): Promise<SynthesizeOutput> {
        attemptIndex += 1;
        throw Object.assign(
          new Error(`Local TTS sidecar returned 503: TTS sidecar is in a poisoned CUDA state…`),
          { transient: false as const, status: 503, poisoned: true },
        );
      },
    };

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'narrator', 'Line.')],
        cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
      }),
    ).rejects.toThrow(/poisoned/);

    expect(attemptIndex).toBe(1);
  });

  it('honours an abort signal mid-retry (caller Stop wins over the retry sleep)', async () => {
    /* The user clicks Stop while the queue is mid-retry. The retry's
       backoff sleep must reject promptly with AbortError so the route
       can tear down the handler instead of waiting out the full delay. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
    ];
    const controller = new AbortController();
    let attemptIndex = 0;
    const provider: TtsProvider = {
      async synthesize(_input: SynthesizeInput): Promise<SynthesizeOutput> {
        attemptIndex += 1;
        /* Trigger abort once the first transient has thrown — the retry
           wrapper's sleep should pick this up immediately. */
        setTimeout(() => controller.abort(), 5);
        throw Object.assign(new Error(`Local TTS sidecar returned 503: brief flake`), {
          transient: true as const,
          status: 503,
        });
      },
    };

    const start = Date.now();
    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'narrator', 'Line.')],
        cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    const elapsed = Date.now() - start;

    /* Only the primary attempt ran; the retry sleep was aborted before
       a second provider invocation could fire. Bound is generous (200 ms)
       to absorb slow CI but tight enough that a full backoff (500 ms
       primary + jitter) would fail it. */
    expect(attemptIndex).toBe(1);
    expect(elapsed).toBeLessThan(200);
  });
});

/* ── Chapter-title beat + leading/trailing silence ───────────────────
   Production bug: chapter titles were never voiced and chapters
   concatenated gaplessly. The synth path now prepends
   `[1.5s silence] + [narrator voicing the title] + [1.5s silence]`
   when the caller supplies a `chapterTitleNarration`. These tests pin
   the contract: title is narrator-voiced, silences bracket it at the
   title's sample rate, body segments stay monotonic after the prepend,
   and the legacy no-title path keeps the original zero-padding shape. */
describe('synthesiseChapter chapter-title beat', () => {
  it('prepends a narrator-voiced title segment with leading + trailing silence', async () => {
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
      { id: 'marlow', name: 'Marlow', gender: 'male', attributes: ['witty'] },
    ];
    const provider = makeProvider();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'marlow', 'Body line one.')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      chapterTitleNarration: 'Chapter 2. Moolark.',
    });

    /* Two provider calls: title first, then body. The title's voiceName
       comes from the narrator bucket — confirms the narrator routing
       runs for the synthetic title beat the same way it runs for the
       narrator's own sentences. */
    expect(provider.calls).toHaveLength(2);
    /* fs-53: the title is synthesised through `normaliseForTts(text, 'en')`
       (langCode defaults to 'en'), so the bare "2" reads as the spoken "two". */
    expect(provider.calls[0].text).toBe('Chapter two. Moolark.');
    expect(GEMINI_NARRATOR_VOICES, `title voiced by ${provider.calls[0].voiceName}`).toContain(
      provider.calls[0].voiceName,
    );

    /* Title segment lands first with kind: 'title', empty sentenceIds[],
       and starts AFTER the 1.5s leading silence. */
    expect(result.segments[0].kind).toBe('title');
    expect(result.segments[0].characterId).toBe('narrator');
    expect(result.segments[0].sentenceIds).toEqual([]);
    expect(result.segments[0].startSec).toBeCloseTo(1.5, 3);

    /* Body segment starts AFTER the title beat + the 1.5s post-title
       silence. The fake provider returns a 1-sample (≈ 41.7 µs at
       24 kHz) PCM for the title, so titleEndSec ≈ 1.5 + 0.0000417 and
       body startSec ≈ 1.5 + 0.0000417 + 1.5 ≈ 3.0. */
    expect(result.segments[1].kind).toBeUndefined();
    expect(result.segments[1].characterId).toBe('marlow');
    expect(result.segments[1].startSec).toBeCloseTo(3.0, 2);
  });

  it('skips the title beat AND silence when chapterTitleNarration is empty/blank', async () => {
    /* Legacy path: callers that don't opt in get the original zero-padding
       shape. Body segment starts at t=0 exactly. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
    ];
    const provider = makeProvider();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'Body only.')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      chapterTitleNarration: '   ',
    });

    expect(provider.calls).toHaveLength(1);
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].startSec).toBe(0);
    expect(result.segments[0].kind).toBeUndefined();
  });

  it('anchors the chapter sample rate on the title response (Kokoro/Coqui co-cast with title)', async () => {
    /* When a title is prepended, the title's sampleRate becomes the chapter
       anchor — NOT the first body group's. Pin: title at 24 kHz, body at
       22.05 kHz → the final concatenated buffer stays at 24 kHz throughout
       (the body group gets resampled). Catches a future refactor that
       accidentally lets the body loop re-anchor mid-chapter. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
      { id: 'oduvan', name: 'Oduvan', gender: 'male', attributes: ['caring'] },
    ];
    let callIndex = 0;
    const provider: TtsProvider = {
      async synthesize(_input: SynthesizeInput): Promise<SynthesizeOutput> {
        const sampleRate = callIndex++ === 0 ? 24000 : 22050;
        const pcm = Buffer.alloc(10 * 2);
        for (let i = 0; i < 10; i++) pcm.writeInt16LE(1000 + i * 100, i * 2);
        return { pcm, sampleRate, mimeType: 'audio/pcm' };
      },
    };

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'oduvan', 'Body line at a mismatched rate.')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      chapterTitleNarration: 'Chapter 1.',
    });

    expect(result.sampleRate).toBe(24000);
    /* Two segments: title (kind: 'title') + one body group. Both timed
       against the 24 kHz anchor. */
    expect(result.segments).toHaveLength(2);
    expect(result.segments[0].kind).toBe('title');
    expect(result.segments[1].startSec).toBeGreaterThanOrEqual(result.segments[0].endSec);
  });

  it('fires onTitleStart and onTitleComplete around the title synth call', async () => {
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
    ];
    const events: string[] = [];
    const provider: TtsProvider = {
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        events.push(`synth:${input.text}`);
        return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };

    await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'Body.')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      chapterTitleNarration: 'Chapter 1.',
      onTitleStart: () => events.push('title-start'),
      onTitleComplete: ({ accumulatedSec }) =>
        events.push(`title-complete:${accumulatedSec > 1 ? 'past-leading-silence' : 'too-early'}`),
    });

    /* Ordering: onTitleStart fires BEFORE the title synth (so the SSE
       stall timer resets), onTitleComplete fires AFTER. Body synth
       follows. The accumulatedSec at title-complete must be past the
       1.5 s leading silence — sanity-check that the silence padding
       actually contributed to runningBytes. */
    expect(events[0]).toBe('title-start');
    /* fs-53: title synth runs through `normaliseForTts(text, 'en')`, so the
       bare "1" reads as the spoken "one". */
    expect(events[1]).toBe('synth:Chapter one.');
    expect(events[2]).toBe('title-complete:past-leading-silence');
    expect(events[3]).toBe('synth:Body.');
  });

  it('uses the fallback narrator hint when the cast has no narrator row', async () => {
    /* Defensive: a cast without a `narrator` row still gets a narrator-bucket
       voice for the title beat. The fallback character is constructed inline
       with no gender/age hints; pickVoiceForEngine routes that to the
       narrator-cool bucket (which IS what we want for chapter titles). */
    const cast: CastCharacter[] = [
      { id: 'marlow', name: 'Marlow', gender: 'male', attributes: ['witty'] },
    ];
    const provider = makeProvider();

    await synthesiseChapter({
      sentences: [sentence(1, 'marlow', 'Body.')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      chapterTitleNarration: 'Chapter 1.',
    });

    expect(provider.calls).toHaveLength(2);
    expect(GEMINI_NARRATOR_VOICES, `title voiced by ${provider.calls[0].voiceName}`).toContain(
      provider.calls[0].voiceName,
    );
  });
});

/* ── plan 70d — buildSentenceGroups emits one group per sentence ─────
   Earlier code folded consecutive same-speaker sentences into one
   synth call to cut HTTP roundtrips. That folding produced a 207-
   sentence narrator group on the canonical The Hollow Tide book that ran past
   the 30 s "Worker has gone quiet" watchdog and either timed out or
   hung at very large context sizes. Per-sentence groups: continuous
   progress ticks (one per sentence), bounded synth duration, no voice
   drift from large-context prosody pressure. */
describe('buildSentenceGroups (plan 70d — per-sentence)', () => {
  function s(id: number, characterId: string, text: string): SentenceOutput {
    return { id, chapterId: 1, characterId, text };
  }

  it('emits one group per sentence even when consecutive sentences share a speaker', () => {
    const groups = buildSentenceGroups([
      s(1, 'narrator', 'A.'),
      s(2, 'narrator', 'B.'),
      s(3, 'narrator', 'C.'),
    ]);
    expect(groups).toHaveLength(3);
    expect(groups.map((g) => g.text)).toEqual(['A.', 'B.', 'C.']);
    expect(groups.map((g) => g.sentenceIds)).toEqual([[1], [2], [3]]);
    expect(groups.map((g) => g.index)).toEqual([0, 1, 2]);
  });

  it('fs-25 — carries each sentence\'s emotion onto its group (undefined when absent)', () => {
    const groups = buildSentenceGroups([
      { id: 1, chapterId: 1, characterId: 'wren', text: 'Stop!', emotion: 'angry' },
      { id: 2, chapterId: 1, characterId: 'wren', text: 'okay.' },
    ]);
    expect(groups.map((g) => g.emotion)).toEqual(['angry', undefined]);
  });

  it('preserves order across mixed speakers', () => {
    const groups = buildSentenceGroups([
      s(1, 'narrator', 'Open.'),
      s(2, 'wren', 'Hi.'),
      s(3, 'wren', 'Are you there?'),
      s(4, 'narrator', 'Close.'),
    ]);
    expect(groups.map((g) => g.characterId)).toEqual(['narrator', 'wren', 'wren', 'narrator']);
    expect(groups.map((g) => g.text)).toEqual(['Open.', 'Hi.', 'Are you there?', 'Close.']);
  });

  it('scales to a 207-sentence all-narrator chapter (the regression case)', () => {
    /* Chapter 4 of the canonical The Hollow Tide book is a structured registry
       file — 207 narrator-only sentences. Pre-fix this collapsed to 1
       giant group; post-fix each becomes its own bounded synth call. */
    const sentences = Array.from({ length: 207 }, (_, i) =>
      s(i + 1, 'narrator', `Sentence ${i + 1}.`),
    );
    const groups = buildSentenceGroups(sentences);
    expect(groups).toHaveLength(207);
    expect(groups[0].text).toBe('Sentence 1.');
    expect(groups[206].text).toBe('Sentence 207.');
  });

  /* The 2026-05-31 ch14 failure: a blank/whitespace sentence reached a synth
     batch and the sidecar rejected it with `400 "item 0: text is required."`,
     failing the whole chapter. Empty-after-normalisation sentences are dropped
     here so they never become a synth item. */
  it('drops sentences whose text is empty/whitespace after normalisation', () => {
    const groups = buildSentenceGroups([
      s(1, 'narrator', 'Open.'),
      s(2, 'narrator', '   '), // whitespace-only → no spoken audio
      s(3, 'wren', 'Hi.'),
      s(4, 'narrator', ''), // empty → dropped
      s(5, 'narrator', 'Close.'),
    ]);
    expect(groups.map((g) => g.text)).toEqual(['Open.', 'Hi.', 'Close.']);
    expect(groups.map((g) => g.sentenceIds)).toEqual([[1], [3], [5]]);
    // index is re-sequenced contiguously over the kept groups (scatter-back key)
    expect(groups.map((g) => g.index)).toEqual([0, 1, 2]);
  });

  it('drops excluded sentences and re-sequences index with no gap (fs-58 Unit B)', () => {
    const groups = buildSentenceGroups([
      { id: 1, chapterId: 1, characterId: 'narrator', text: 'Kept one.' },
      { id: 2, chapterId: 1, characterId: 'narrator', text: 'p. 42', excludeFromSynthesis: true },
      { id: 3, chapterId: 1, characterId: 'narrator', text: 'Kept two.' },
    ] as any);
    expect(groups.map((g) => g.sentenceIds[0])).toEqual([1, 3]);
    expect(groups.map((g) => g.index)).toEqual([0, 1]); // no hole at the dropped slot
  });
});

/* ── plan 107 — within-chapter sentence parallelism ──────────────────────
   The body-group dispatch is a bounded-concurrency worker pool whose width
   defaults to `DEFAULT_SENTENCE_CONCURRENCY` (1), the flag-OFF safety
   invariant — one synth call in flight at a time per render, so production
   behaviour is unchanged unless a caller passes an explicit width (mainly
   tests). This pool only governs Node-layer in-flight count.

   These tests pin the three determinism invariants the parallel dispatch must
   never break, using a deterministic fake provider whose PCM is derived from
   the input text and which can finish groups OUT OF narrative order. */
describe('synthesiseChapter within-chapter parallelism (plan 107)', () => {
  /* Deterministic fake: each call returns PCM derived from the text (one int16
     LE sample per character) at a fixed sample rate, and can delay completion
     so later-dispatched groups finish first. Tracks call order vs. completion
     order so a test can prove the pool actually reordered completion while the
     output stayed in narrative order. */
  function makeDeterministicProvider(opts?: {
    /** Map text → artificial completion delay in ms. Lets a test make group 2
        finish before group 1, exercising the "completion order != index order"
        path that a naive `chunks.push` would corrupt. */
    delayForText?: (text: string) => number;
    sampleRate?: number;
  }): TtsProvider & {
    completionOrder: string[];
    startOrder: string[];
    peakInFlight: number;
  } {
    const sampleRate = opts?.sampleRate ?? 24000;
    const completionOrder: string[] = [];
    const startOrder: string[] = [];
    let inFlight = 0;
    let peakInFlight = 0;
    const provider = {
      completionOrder,
      startOrder,
      get peakInFlight() {
        return peakInFlight;
      },
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        startOrder.push(input.text);
        inFlight += 1;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        const delay = opts?.delayForText?.(input.text) ?? 0;
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        inFlight -= 1;
        completionOrder.push(input.text);
        /* PCM derived from text: one int16 LE sample per char (positive
           range). Identical text → identical bytes, so a width-2 vs width-1
           byte comparison is meaningful. */
        const pcm = Buffer.alloc(input.text.length * 2);
        for (let i = 0; i < input.text.length; i++) {
          pcm.writeInt16LE(input.text.charCodeAt(i) & 0x7fff, i * 2);
        }
        return { pcm, sampleRate, mimeType: 'audio/pcm' };
      },
    };
    return provider as TtsProvider & {
      completionOrder: string[];
      startOrder: string[];
      peakInFlight: number;
    };
  }

  const cast: CastCharacter[] = [
    { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
  ];

  /* Distinct per-sentence text so each group's PCM is unique — a reorder bug
     would change byte content, not just length. Different lengths too, so an
     off-by-one concat would shift the segment timings detectably. */
  const SENTENCES = [
    sentence(1, 'narrator', 'First sentence here.'),
    sentence(2, 'narrator', 'Two.'),
    sentence(3, 'narrator', 'A noticeably longer third sentence to vary byte length.'),
    sentence(4, 'narrator', 'Fourth!'),
    sentence(5, 'narrator', 'Fifth and final sentence of the chapter.'),
  ];

  it('produces byte-identical PCM at sentenceConcurrency 2 vs 1 even when groups complete out of order', async () => {
    /* INVARIANT 1 (PCM order) + INVARIANT 2 (deterministic anchor). The delay
       map makes earlier-index groups finish LAST, so a width-2 run completes
       in a different order than it dispatched. The output must still match the
       serial width-1 baseline byte-for-byte: results are collected by
       group.index and concatenated in index order, never completion order. */
    const delayForText = (text: string) => {
      // Longer text → shorter delay, so the long group 3 finishes before the
      // short groups 2/4 it was dispatched alongside.
      return Math.max(0, 60 - text.length);
    };

    const serialProvider = makeDeterministicProvider({ delayForText });
    const serial = await synthesiseChapter({
      sentences: SENTENCES,
      cast,
      provider: serialProvider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      sentenceConcurrency: 1,
    });

    const parallelProvider = makeDeterministicProvider({ delayForText });
    const parallel = await synthesiseChapter({
      sentences: SENTENCES,
      cast,
      provider: parallelProvider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      sentenceConcurrency: 2,
    });

    /* The parallel run actually overlapped (peak > 1) AND completed at least
       one group out of dispatch order — otherwise the test wouldn't be
       exercising the reorder hazard it claims to. */
    expect(parallelProvider.peakInFlight).toBeGreaterThanOrEqual(2);
    expect(parallelProvider.completionOrder).not.toEqual(parallelProvider.startOrder);

    /* The headline assertion: byte-identical audio + identical sample rate +
       identical segment timing regardless of pool width. */
    expect(parallel.pcm.equals(serial.pcm)).toBe(true);
    expect(parallel.sampleRate).toBe(serial.sampleRate);
    expect(parallel.durationSec).toBe(serial.durationSec);
    expect(parallel.segments).toEqual(serial.segments);

    /* Segments stay in narrative order with monotonic, contiguous timing. */
    for (let i = 0; i < parallel.segments.length; i++) {
      expect(parallel.segments[i].groupIndex).toBe(i);
      expect(parallel.segments[i].sentenceIds).toEqual([SENTENCES[i].id]);
      if (i > 0) {
        expect(parallel.segments[i].startSec).toBe(parallel.segments[i - 1].endSec);
      }
    }
  });

  it('defaults poolWidth to 1 for a GPU engine when sentenceConcurrency is omitted (flag-OFF safety invariant)', async () => {
    /* No `sentenceConcurrency` passed — this pins the module's default width
       for a GPU engine (kokoro here) at exactly 1, the safety invariant the
       whole capacity-aware-placement feature's flag-OFF path relies on: one
       synth call in flight at a time per render. A delay makes overlap
       observable (peakInFlight > 1) if the default ever crept above 1. */
    const provider = makeDeterministicProvider({ delayForText: () => 20 });
    await synthesiseChapter({
      sentences: SENTENCES,
      cast,
      provider,
      modelKey: 'kokoro-v1',
      engine: 'kokoro',
    });

    expect(provider.peakInFlight).toBe(1);
    expect(provider.completionOrder).toEqual(provider.startOrder);
  });

  it('anchors the sample rate on the lowest-index group, not the first to complete (deterministic anchor)', async () => {
    /* INVARIANT 2. groups[0] returns 24 kHz but is made to finish LAST; a
       later group returns 22.05 kHz and finishes FIRST. The chapter must
       anchor on groups[0]'s 24 kHz (lowest index), NOT the first completer's
       22.05 kHz. The old `chunks.length === 0` "first to finish" rule would
       have anchored on whichever group raced in first. */
    let callIndex = 0;
    const provider: TtsProvider = {
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        const myIndex = callIndex++;
        // group[0] (first dispatched) returns 24k; make it finish last.
        // group[1] returns 22.05k and finishes first.
        const sampleRate = myIndex === 0 ? 24000 : 22050;
        const delay = myIndex === 0 ? 40 : 0;
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        const pcm = Buffer.alloc(input.text.length * 2);
        for (let i = 0; i < input.text.length; i++) {
          pcm.writeInt16LE(1000 + i, i * 2);
        }
        return { pcm, sampleRate, mimeType: 'audio/pcm' };
      },
    };

    const result = await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'Anchor group at 24k.'),
        sentence(2, 'narrator', 'Later group at 22050.'),
      ],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      sentenceConcurrency: 2,
    });

    /* Anchored on the lowest-index group regardless of completion order. */
    expect(result.sampleRate).toBe(24000);
    expect(result.segments).toHaveLength(2);
    expect(result.segments[0].startSec).toBe(0);
    expect(result.segments[1].startSec).toBe(result.segments[0].endSec);
  });

  it('fires onGroupStart for every group at sentenceConcurrency 2', async () => {
    /* INVARIANT 3 (stall watchdog). Every group must fire onGroupStart as it
       begins its synth so the 30 s client watchdog keeps resetting — under
       parallelism just as under the serial loop. */
    const provider = makeDeterministicProvider();
    const started: number[] = [];
    const completed: number[] = [];

    await synthesiseChapter({
      sentences: SENTENCES,
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      sentenceConcurrency: 2,
      onGroupStart: ({ group }) => started.push(group.index),
      onGroupComplete: ({ group }) => completed.push(group.index),
    });

    /* All five groups fired start AND complete (order may interleave under
       the pool, so compare as sets). */
    expect(new Set(started)).toEqual(new Set([0, 1, 2, 3, 4]));
    expect(new Set(completed)).toEqual(new Set([0, 1, 2, 3, 4]));
    expect(started).toHaveLength(5);
    expect(completed).toHaveLength(5);
  });

  it('exposes a monotonic `completed` count even when groups finish out of order (progress-bounce fix)', async () => {
    /* The "17 ↔ 25, stalled" bug: under poolWidth > 1 the route reported
       currentLine/progress from each in-flight group's narrative POSITION, so
       two concurrent items (plus the 10 s heartbeat re-firing onGroupStart)
       ping-ponged the displayed line backward. Both callbacks now also carry
       `completed` — one counter incremented only on completion, shared by every
       worker — and the route reports currentLine/progress from THAT. This pins
       that `completed` is monotonic regardless of completion order, while
       group.index (the old source) bounces in the very same fire order. */
    const delayForText = (text: string) => Math.max(0, 60 - text.length);
    const provider = makeDeterministicProvider({ delayForText });

    /* `completed` value + group position (1-based, == the OLD currentLine),
       captured in fire order across BOTH callbacks. */
    const completedInFireOrder: number[] = [];
    const positionInFireOrder: number[] = [];
    const record = (completedSoFar: number, index: number) => {
      completedInFireOrder.push(completedSoFar);
      positionInFireOrder.push(index + 1);
    };

    await synthesiseChapter({
      sentences: SENTENCES,
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      sentenceConcurrency: 2,
      onGroupStart: ({ group, completed }) => record(completed, group.index),
      onGroupComplete: ({ group, completed }) => record(completed, group.index),
    });

    /* The hazard was actually exercised: the pool overlapped and at least one
       group completed out of dispatch order. */
    expect(provider.peakInFlight).toBeGreaterThanOrEqual(2);
    expect(provider.completionOrder).not.toEqual(provider.startOrder);

    const isMonotonic = (xs: number[]): boolean => xs.every((x, i) => i === 0 || x >= xs[i - 1]);

    /* The fix: the count only ever climbs. */
    expect(isMonotonic(completedInFireOrder)).toBe(true);
    /* …whereas the OLD position-based source bounced in the same fire order —
       exactly the backward jump (e.g. 25 → 17) we removed. */
    expect(isMonotonic(positionInFireOrder)).toBe(false);
    /* Ends at the full group count. */
    expect(completedInFireOrder[completedInFireOrder.length - 1]).toBe(SENTENCES.length);
  });

  it('throws AbortError when aborted mid-run at sentenceConcurrency 2', async () => {
    /* INVARIANT 4 (abort). Aborting while the pool is running must reject with
       AbortError and stop dispatching further groups. */
    const controller = new AbortController();
    let calls = 0;
    const provider: TtsProvider = {
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        calls += 1;
        // Abort once a couple of groups have started, before all five run.
        if (calls === 2) controller.abort();
        await new Promise((r) => setTimeout(r, 5));
        const pcm = Buffer.alloc(input.text.length * 2);
        return { pcm, sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };

    await expect(
      synthesiseChapter({
        sentences: SENTENCES,
        cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        sentenceConcurrency: 2,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    /* The pool stopped early — not all five groups dispatched. */
    expect(calls).toBeLessThan(SENTENCES.length);
  });

  it('keeps the chapter-title beat before the parallel dispatch (anchor = title rate)', async () => {
    /* INVARIANT 5. The title beat stays ahead of the body dispatch; its
       sample rate anchors the chapter even when body groups run in parallel
       at a mismatched rate. */
    let callIndex = 0;
    const provider: TtsProvider = {
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        // First call is the title (24k anchor); body groups return 22.05k.
        const sampleRate = callIndex++ === 0 ? 24000 : 22050;
        const pcm = Buffer.alloc(input.text.length * 2);
        for (let i = 0; i < input.text.length; i++) pcm.writeInt16LE(500 + i, i * 2);
        return { pcm, sampleRate, mimeType: 'audio/pcm' };
      },
    };

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'Body one.'), sentence(2, 'narrator', 'Body two.')],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      chapterTitleNarration: 'Chapter 1.',
      sentenceConcurrency: 2,
    });

    /* Title rate wins as the anchor; segments[0] is the title beat. */
    expect(result.sampleRate).toBe(24000);
    expect(result.segments[0].kind).toBe('title');
    expect(result.segments[1].groupIndex).toBe(0);
    expect(result.segments[2].groupIndex).toBe(1);
    expect(result.segments[1].startSec).toBeGreaterThanOrEqual(result.segments[0].endSec);
    expect(result.segments[2].startSec).toBe(result.segments[1].endSec);
  });
});

describe('synthesiseChapter per-character engine routing (plan 108)', () => {
  function taggedProvider(sampleRate = 24000): TtsProvider & { calls: SynthesizeInput[] } {
    const calls: SynthesizeInput[] = [];
    return {
      calls,
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        calls.push(input);
        return { pcm: Buffer.alloc(4), sampleRate, mimeType: 'audio/pcm' };
      },
    };
  }

  it('routes each character to its own engine via resolveForEngine, reassembling in narrative order', async () => {
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator' },
      {
        id: 'maerin',
        name: 'Maerin',
        gender: 'female',
        ageRange: 'teen',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'maerin-designed' } },
      },
    ];
    const kokoro = taggedProvider(24000); // default engine + anchor rate
    const qwen = taggedProvider(16000); // different rate → must resample to anchor

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'narrator'), sentence(2, 'maerin'), sentence(3, 'narrator')],
      cast,
      provider: kokoro,
      modelKey: 'kokoro-v1',
      engine: 'kokoro',
      resolveForEngine: (e) =>
        e === 'qwen'
          ? { provider: qwen, modelKey: 'qwen3-tts-0.6b' }
          : { provider: kokoro, modelKey: 'kokoro-v1' },
    });

    // Maerin's line went to the Qwen provider with her storage key + qwen modelKey.
    // srv-43: voiceUuid absent → storage key = qwen-<voice.id> = qwen-maerin.
    expect(qwen.calls).toHaveLength(1);
    expect(qwen.calls[0].voiceName).toBe('qwen-maerin');
    expect(qwen.calls[0].modelKey).toBe('qwen3-tts-0.6b');
    // The narrator's two lines used the default (kokoro) provider + a kokoro voice.
    expect(kokoro.calls).toHaveLength(2);
    for (const c of kokoro.calls) {
      expect(c.modelKey).toBe('kokoro-v1');
      expect(c.voiceName).toMatch(/^(af_|am_|bf_|bm_)/);
    }
    // Anchor rate is groups[0] (narrator/kokoro = 24000); the 16k qwen group resamples up.
    expect(result.sampleRate).toBe(24000);
    // Narrative order preserved across engines.
    expect(result.segments.map((s) => s.characterId)).toEqual(['narrator', 'maerin', 'narrator']);
  });

  it('without resolveForEngine + no per-character ttsEngine, everything uses the default provider (byte-identical to pre-108)', async () => {
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator' },
      { id: 'brann', name: 'Brann', gender: 'male', ageRange: 'teen' },
    ];
    const provider = taggedProvider(24000);
    const result = await synthesiseChapter({
      sentences: [sentence(1, 'narrator'), sentence(2, 'brann')],
      cast,
      provider,
      modelKey: 'kokoro-v1',
      engine: 'kokoro',
    });
    expect(provider.calls).toHaveLength(2);
    for (const c of provider.calls) expect(c.modelKey).toBe('kokoro-v1');
    expect(result.segments).toHaveLength(2);
  });
});

describe('synthesiseChapter GPU-FIFO false-stall guard (queue-sole)', () => {
  const cast: CastCharacter[] = [
    { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
  ];

  it('re-fires onGroupStart on the heartbeat interval while a group is blocked in the GPU FIFO', async () => {
    /* Regression: the GPU token is acquired INSIDE provider.synthesize, so a
       group blocked behind a sibling chapter in the semaphore FIFO emits its
       initial onGroupStart, then goes silent until the token frees. If that
       exceeds the 30 s client watchdog (STALL_THRESHOLD_MS) the chapter
       false-trips "Worker has gone quiet". The fix re-fires onGroupStart on a
       heartbeat (well under 30 s) until synthesize resolves.

       Here a single group's synthesize stays pending (simulating the FIFO
       block); we advance fake timers across several heartbeat intervals and
       assert onGroupStart fired more than once for that group, then release. */
    vi.useFakeTimers();
    try {
      let releaseSynth: (out: SynthesizeOutput) => void = () => {};
      const provider: TtsProvider = {
        synthesize(): Promise<SynthesizeOutput> {
          return new Promise<SynthesizeOutput>((resolve) => {
            releaseSynth = resolve;
          });
        },
      };

      const startsByGroup: number[] = [];
      const promise = synthesiseChapter({
        sentences: [sentence(1, 'narrator', 'A long blocked group.')],
        cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        groupHeartbeatMs: 1_000,
        onGroupStart: ({ group }) => startsByGroup.push(group.index),
      });

      /* One immediate start tick (before the synth call). */
      expect(startsByGroup.filter((i) => i === 0)).toHaveLength(1);

      /* Advance across 3 heartbeat intervals while the synth stays pending —
         each fires another onGroupStart so lastTickAt stays fresh. */
      await vi.advanceTimersByTimeAsync(3_500);
      expect(startsByGroup.filter((i) => i === 0).length).toBeGreaterThan(1);

      /* Release the synth → heartbeat stops; finish the chapter. */
      releaseSynth({ pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' });
      await vi.runAllTimersAsync();
      await promise;

      /* No further heartbeats after the synth settled. */
      const countAfterRelease = startsByGroup.filter((i) => i === 0).length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(startsByGroup.filter((i) => i === 0).length).toBe(countAfterRelease);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does NOT fire extra heartbeats when groupHeartbeatMs <= 0 (opt-out for exact-count callers)', async () => {
    vi.useFakeTimers();
    try {
      let releaseSynth: (out: SynthesizeOutput) => void = () => {};
      const provider: TtsProvider = {
        synthesize(): Promise<SynthesizeOutput> {
          return new Promise<SynthesizeOutput>((resolve) => {
            releaseSynth = resolve;
          });
        },
      };
      const starts: number[] = [];
      const promise = synthesiseChapter({
        sentences: [sentence(1, 'narrator', 'Blocked but heartbeat disabled.')],
        cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        groupHeartbeatMs: 0,
        onGroupStart: ({ group }) => starts.push(group.index),
      });
      expect(starts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      /* No heartbeat fired despite a long block. */
      expect(starts).toHaveLength(1);
      releaseSynth({ pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' });
      await vi.runAllTimersAsync();
      await promise;
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ── plan 112 — Qwen true batching (scatter/gather) ──────────────────────
   Qwen sentences across a chapter are packed into size-capped batches sent as
   ONE `synthesizeBatch` call, then each returned PCM chunk is scattered back to
   its own sentence index. The dispatch change must NOT alter the reassembly:
   batched output is byte-identical to the per-call (kill-switch) baseline, and
   the index-order concat keeps narrative order + timing. Non-Qwen sentences,
   and Qwen providers without `synthesizeBatch`, stay one-per-call. */
describe('synthesiseChapter Qwen true batching (plan 112)', () => {
  /* Fake provider implementing BOTH paths with the SAME text-derived PCM, so a
     batched run can be compared byte-for-byte against a per-call run. Records
     single vs batch calls (with per-item voices + the forwarded signal) so the
     packing + scatter contract is assertable. */
  function makeBatchProvider(opts?: { sampleRate?: number }): TtsProvider & {
    singleCalls: SynthesizeInput[];
    batchCalls: { items: SynthesizeBatchInput['items']; signal?: AbortSignal }[];
  } {
    const sampleRate = opts?.sampleRate ?? 24000;
    const singleCalls: SynthesizeInput[] = [];
    const batchCalls: { items: SynthesizeBatchInput['items']; signal?: AbortSignal }[] = [];
    const pcmFor = (text: string): Buffer => {
      const pcm = Buffer.alloc(text.length * 2);
      for (let i = 0; i < text.length; i++) pcm.writeInt16LE(text.charCodeAt(i) & 0x7fff, i * 2);
      return pcm;
    };
    return {
      singleCalls,
      batchCalls,
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        singleCalls.push(input);
        return { pcm: pcmFor(input.text), sampleRate, mimeType: 'audio/pcm' };
      },
      async synthesizeBatch({
        items,
        signal,
      }: SynthesizeBatchInput): Promise<SynthesizeBatchOutput> {
        batchCalls.push({ items, signal });
        return { pcms: items.map((it) => pcmFor(it.text)), sampleRate };
      },
    };
  }

  const QWEN_CAST: CastCharacter[] = [
    {
      id: 'narrator',
      name: 'Narrator',
      ttsEngine: 'qwen',
      /* srv-43: storage key format = qwen-<id>; voiceUuid absent so fallback. */
      overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
    },
    {
      id: 'maerin',
      name: 'Maerin',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-maerin' } },
    },
  ];

  const MIXED_SENTENCES = [
    sentence(1, 'narrator', 'First sentence here.'),
    sentence(2, 'maerin', 'Two.'),
    sentence(3, 'narrator', 'A noticeably longer third sentence to vary the byte length.'),
    sentence(4, 'maerin', 'Fourth!'),
    sentence(5, 'narrator', 'Fifth and final sentence.'),
  ];

  it('is byte-identical batched (size 8) vs per-call (size 1), and mixes voices in one batch', async () => {
    const serialP = makeBatchProvider();
    const serial = await synthesiseChapter({
      sentences: MIXED_SENTENCES,
      cast: QWEN_CAST,
      provider: serialP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 1,
    });

    const batchP = makeBatchProvider();
    const batched = await synthesiseChapter({
      sentences: MIXED_SENTENCES,
      cast: QWEN_CAST,
      provider: batchP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      /* Pin index-order composition so the voiceName-order assertion below is
         deterministic — length-bucketing (default ON, plan 128) reorders batch
         items by length; that path has its own coverage further down. */
      qwenBatchBucket: false,
    });

    /* The headline guarantee: batching changes throughput, not output. */
    expect(batched.pcm.equals(serial.pcm)).toBe(true);
    expect(batched.sampleRate).toBe(serial.sampleRate);
    expect(batched.durationSec).toBe(serial.durationSec);
    expect(batched.segments).toEqual(serial.segments);

    /* size 1 is the kill-switch: every Qwen sentence is its own synth call. */
    expect(serialP.batchCalls).toHaveLength(0);
    expect(serialP.singleCalls).toHaveLength(5);

    /* size 8: groups[0] is the up-front anchor (single); groups[1..4] batch in
       one call, MIXING narrator + dialogue voices via the per-element list. */
    expect(batchP.singleCalls).toHaveLength(1);
    expect(batchP.batchCalls).toHaveLength(1);
    expect(batchP.batchCalls[0].items.map((i) => i.voiceName)).toEqual([
      'qwen-maerin',
      'qwen-narrator',
      'qwen-maerin',
      'qwen-narrator',
    ]);
  });

  it('re-records suspect sentences in one batch, not one single call each (signal-QA)', async () => {
    // makeBatchProvider returns tiny text-length PCM → every sentence renders far
    // below its expected duration → all flagged suspect by the signal-QA gate.
    const provider = makeBatchProvider();
    await synthesiseChapter({
      sentences: MIXED_SENTENCES,
      cast: QWEN_CAST,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      qwenBatchTokenBudget: 0,
      maxSegmentRerecords: 1,
    });
    // Anchor (groups[0]) is the single up-front call. All five sentences are
    // suspect, so the re-record round re-synths them in ONE batched call — NOT
    // five single `synthesize` calls (the unbatched per-suspect re-record was
    // the ~2x RTF regression).
    expect(provider.singleCalls).toHaveLength(1);
    // initial body batch (groups 1-4) + one re-record batch (all 5 suspect).
    expect(provider.batchCalls).toHaveLength(2);
  });

  it('scatters each batched chunk back to its own sentence index (narrative order preserved)', async () => {
    const provider = makeBatchProvider();
    const result = await synthesiseChapter({
      sentences: MIXED_SENTENCES,
      cast: QWEN_CAST,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
    });
    expect(result.segments.map((s) => s.groupIndex)).toEqual([0, 1, 2, 3, 4]);
    expect(result.segments.map((s) => s.sentenceIds)).toEqual([[1], [2], [3], [4], [5]]);
    /* Segment timing is monotonic + contiguous despite the batch landing as one
       call — the index-order concat owns timing, not completion order. */
    for (let i = 1; i < result.segments.length; i++) {
      expect(result.segments[i].startSec).toBe(result.segments[i - 1].endSec);
    }
  });

  it('fires onBatchComplete with the sidecar perf (genMs/audioMs) for live RTF', async () => {
    const provider: TtsProvider = {
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        return { pcm: Buffer.alloc(input.text.length * 2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
      async synthesizeBatch({ items }: SynthesizeBatchInput): Promise<SynthesizeBatchOutput> {
        return {
          pcms: items.map((it) => Buffer.alloc(it.text.length * 2)),
          sampleRate: 24000,
          genMs: 1234,
          audioMs: 567,
        };
      },
    };
    const batches: { batchSize: number; genMs: number; audioMs: number }[] = [];
    await synthesiseChapter({
      sentences: MIXED_SENTENCES,
      cast: QWEN_CAST,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      onBatchComplete: (e) => batches.push(e),
    });
    /* groups[1..4] land as ONE batch (groups[0] is the up-front anchor single,
       which does not fire onBatchComplete). */
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ batchSize: 4, genMs: 1234, audioMs: 567 });
  });

  it('does not fire onBatchComplete when the sidecar omits perf fields (older sidecar)', async () => {
    const provider = makeBatchProvider(); // batch output carries no genMs/audioMs
    const batches: unknown[] = [];
    await synthesiseChapter({
      sentences: MIXED_SENTENCES,
      cast: QWEN_CAST,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      onBatchComplete: (e) => batches.push(e),
    });
    expect(batches).toHaveLength(0);
  });

  it('keeps non-Qwen sentences one-per-call while batching the Qwen ones (mixed-engine chapter)', async () => {
    const cast: CastCharacter[] = [
      /* Narrator carries a DESIGNED Qwen voice so it stays on Qwen — an
         undesigned Qwen character now falls back to Kokoro (see the
         "Qwen→Kokoro graceful fallback" suite), which would otherwise leave
         no Qwen sentences for this batching test to exercise. */
      { id: 'narrator', name: 'Narrator', overrideTtsVoices: { qwen: { name: 'narrator-q' } } },
      {
        id: 'kobo',
        name: 'Kobo',
        ttsEngine: 'kokoro',
        overrideTtsVoices: { kokoro: { name: 'af_heart' } },
      },
    ];
    const qwenP = makeBatchProvider();
    const kokoroP = makeBatchProvider();

    const result = await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'Body one.'),
        sentence(2, 'kobo', 'Kokoro line.'),
        sentence(3, 'narrator', 'Body three.'),
        sentence(4, 'narrator', 'Body four.'),
      ],
      cast,
      provider: qwenP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      resolveForEngine: (e) =>
        e === 'kokoro'
          ? { provider: kokoroP, modelKey: 'kokoro-v1' }
          : { provider: qwenP, modelKey: 'qwen3-tts-0.6b' },
    });

    /* Kobo (Kokoro) never batched — one single call, no batch on that engine. */
    expect(kokoroP.batchCalls).toHaveLength(0);
    expect(kokoroP.singleCalls).toHaveLength(1);
    /* Qwen: groups[0] anchor (single) + the two later narrator groups batched. */
    expect(qwenP.singleCalls).toHaveLength(1);
    expect(qwenP.batchCalls).toHaveLength(1);
    expect(qwenP.batchCalls[0].items).toHaveLength(2);
    /* Narrative order intact across engines. */
    expect(result.segments.map((s) => s.characterId)).toEqual([
      'narrator',
      'kobo',
      'narrator',
      'narrator',
    ]);
  });

  it('splits a long Qwen run into batchSize-capped batches', async () => {
    /* With a title beat, all body groups partition (no up-front anchor consumes
       group 0). 5 Qwen body groups at batchSize 2 → [2, 2] full batches + a
       trailing single (a size-1 slice is sent as a plain synth, not a batch). */
    const cast: CastCharacter[] = [{ id: 'narrator', name: 'Narrator', ttsEngine: 'qwen' }];
    const provider = makeBatchProvider();
    const result = await synthesiseChapter({
      sentences: Array.from({ length: 5 }, (_, i) => sentence(i + 1, 'narrator', `Sentence ${i + 1}.`)),
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      chapterTitleNarration: 'Chapter 1.',
      qwenBatchSize: 2,
    });

    expect(provider.batchCalls.map((b) => b.items.length)).toEqual([2, 2]);
    /* All 5 body sentences accounted for: 2 batches (4) + 1 trailing single. */
    const batched = provider.batchCalls.reduce((n, b) => n + b.items.length, 0);
    expect(batched).toBe(4);
    /* Title segment + 5 body segments, in order. */
    expect(result.segments).toHaveLength(6);
    expect(result.segments[0].kind).toBe('title');
    expect(result.segments.slice(1).map((s) => s.groupIndex)).toEqual([0, 1, 2, 3, 4]);
  });

  it('falls back to per-call when a Qwen provider lacks synthesizeBatch (back-compat)', async () => {
    /* A provider that only implements `synthesize` (Gemini, or a future
       non-batch backend) must never be routed through the batch path — the
       dispatcher feature-detects the optional method. */
    const provider = makeProvider();
    const cast: CastCharacter[] = [{ id: 'narrator', name: 'Narrator', ttsEngine: 'qwen' }];
    await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'A.'),
        sentence(2, 'narrator', 'B.'),
        sentence(3, 'narrator', 'C.'),
      ],
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
    });
    expect(provider.calls).toHaveLength(3);
  });

  it('forwards the abort signal into the batch call and propagates a mid-batch AbortError', async () => {
    const controller = new AbortController();
    const provider = makeBatchProvider();
    const recordBatch = provider.synthesizeBatch!.bind(provider);
    provider.synthesizeBatch = async (input: SynthesizeBatchInput) => {
      await recordBatch(input); // record the call (incl. the forwarded signal)
      throw Object.assign(new Error('batch aborted mid-flight'), { name: 'AbortError' });
    };

    await expect(
      synthesiseChapter({
        sentences: [
          sentence(1, 'narrator', 'Anchor.'),
          sentence(2, 'maerin', 'Batched one.'),
          sentence(3, 'maerin', 'Batched two.'),
        ],
        cast: QWEN_CAST,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        qwenBatchSize: 8,
        signal: controller.signal,
        /* Watchdog OFF so the parent signal is forwarded verbatim (the identity
           this test pins). The derived-child path is covered by plan 148. */
        callTimeoutMs: 0,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    /* The batch call received the SAME signal the chapter was given, so a real
       fetch would cancel mid-flight. */
    expect(provider.batchCalls[0].signal).toBe(controller.signal);
  });

  it('re-fires onGroupStart on the heartbeat while a batch call is pending (stall watchdog)', async () => {
    vi.useFakeTimers();
    try {
      let releaseBatch: (out: SynthesizeBatchOutput) => void = () => {};
      const provider: TtsProvider = {
        async synthesize(): Promise<SynthesizeOutput> {
          return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
        },
        synthesizeBatch(): Promise<SynthesizeBatchOutput> {
          return new Promise<SynthesizeBatchOutput>((resolve) => {
            releaseBatch = resolve;
          });
        },
      };
      const cast: CastCharacter[] = [{ id: 'narrator', name: 'Narrator', ttsEngine: 'qwen' }];
      const startsByGroup: number[] = [];
      const promise = synthesiseChapter({
        sentences: [
          sentence(1, 'narrator', 'Anchor.'),
          sentence(2, 'narrator', 'Batched A.'),
          sentence(3, 'narrator', 'Batched B.'),
        ],
        cast,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        qwenBatchSize: 8,
        groupHeartbeatMs: 1_000,
        onGroupStart: ({ group }) => startsByGroup.push(group.index),
      });

      /* Let the anchor (group 0) settle and the batch (lead = group 1) dispatch:
         one immediate start tick for the batch's lead group. */
      await vi.advanceTimersByTimeAsync(0);
      expect(startsByGroup.filter((i) => i === 1).length).toBeGreaterThanOrEqual(1);

      /* The batch stays pending across heartbeat intervals → repeated ticks keep
         the 30 s client watchdog from tripping on a long batched call. */
      await vi.advanceTimersByTimeAsync(3_500);
      expect(startsByGroup.filter((i) => i === 1).length).toBeGreaterThan(1);

      releaseBatch({ pcms: [Buffer.alloc(2), Buffer.alloc(2)], sampleRate: 24000 });
      await vi.runAllTimersAsync();
      await promise;
    } finally {
      vi.useRealTimers();
    }
  });

  /* ── Length-bucketing (plan 128) ────────────────────────────────────────
     A high-variance chapter whose sentences alternate short/long in narrative
     order. groups[0] is the up-front anchor (single); groups[1..8] are the
     batchable body. With batchSize 2 that's 4 batches: index-order batching
     pairs each short with a long (max per-batch spread); length-bucketing
     groups the shorts together and the longs together (min spread). */
  const long = (n: number) =>
    `A deliberately long sentence number ${n} engineered to be the decode long-pole in whatever batch it lands in.`;
  const VARIED_SENTENCES = [
    sentence(1, 'narrator', 'Anchor sentence sets the sample rate.'),
    sentence(2, 'narrator', 'Hi.'),
    sentence(3, 'maerin', long(3)),
    sentence(4, 'narrator', 'Yo!'),
    sentence(5, 'maerin', long(5)),
    sentence(6, 'narrator', 'Ok.'),
    sentence(7, 'maerin', long(7)),
    sentence(8, 'narrator', 'Go.'),
    sentence(9, 'maerin', long(9)),
  ];
  const batchSpreads = (p: ReturnType<typeof makeBatchProvider>): number[] =>
    p.batchCalls.map((c) => {
      const lens = c.items.map((i) => i.text.length);
      return Math.max(...lens) - Math.min(...lens);
    });
  const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

  it('produces byte-identical audio with bucketing ON vs OFF (output-preserving)', async () => {
    const onP = makeBatchProvider();
    const on = await synthesiseChapter({
      sentences: VARIED_SENTENCES,
      cast: QWEN_CAST,
      provider: onP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 2,
      qwenBatchBucket: true,
    });
    const offP = makeBatchProvider();
    const off = await synthesiseChapter({
      sentences: VARIED_SENTENCES,
      cast: QWEN_CAST,
      provider: offP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 2,
      qwenBatchBucket: false,
    });

    /* Headline guarantee: which batch a sentence lands in never changes its
       audio (per-sentence prompts) nor the concat order (index scatter-back). */
    expect(on.pcm.equals(off.pcm)).toBe(true);
    expect(on.sampleRate).toBe(off.sampleRate);
    expect(on.durationSec).toBe(off.durationSec);
    expect(on.segments).toEqual(off.segments);
    /* Same batch *count* either way — only the composition differs. */
    expect(onP.batchCalls).toHaveLength(offP.batchCalls.length);
  });

  it('shrinks the per-batch length spread when bucketing (the mechanism)', async () => {
    const onP = makeBatchProvider();
    await synthesiseChapter({
      sentences: VARIED_SENTENCES,
      cast: QWEN_CAST,
      provider: onP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 2,
      qwenBatchBucket: true,
    });
    const offP = makeBatchProvider();
    await synthesiseChapter({
      sentences: VARIED_SENTENCES,
      cast: QWEN_CAST,
      provider: offP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 2,
      qwenBatchBucket: false,
    });
    /* Bucketing packs similar lengths together → tighter max-length per batch,
       which is exactly the padding-waste the plan targets. */
    expect(mean(batchSpreads(onP))).toBeLessThan(mean(batchSpreads(offP)));
  });

  it('kill-switch (bucketing OFF) keeps index-order batch composition', async () => {
    const offP = makeBatchProvider();
    await synthesiseChapter({
      sentences: VARIED_SENTENCES,
      cast: QWEN_CAST,
      provider: offP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 2,
      qwenBatchBucket: false,
    });
    /* Flatten the batched items in call order; OFF must reproduce the body
       sentences in narrative order (groups[1..8] — anchor excluded). */
    const flatTexts = offP.batchCalls.flatMap((c) => c.items.map((i) => i.text));
    /* fs-53: synth-input text is `normaliseForTts(text, 'en')` (langCode
       defaults to 'en'), so the bare "number 3/5/7/9" reads as spoken words.
       The composition/ordering invariant under test is unchanged — compare
       against the SAME normalised form the synth path emits. */
    expect(flatTexts).toEqual(VARIED_SENTENCES.slice(1).map((s) => normaliseForTts(s.text, 'en')));

    /* ON instead emits length-homogeneous batches (shorts paired with shorts,
       longs with longs) — proves the default flips the composition. (Batch
       *dispatch* order stays index-sorted via the work-item sort, so it's the
       per-batch tightness, not a global sort, that bucketing guarantees.) */
    const onP = makeBatchProvider();
    await synthesiseChapter({
      sentences: VARIED_SENTENCES,
      cast: QWEN_CAST,
      provider: onP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 2,
      qwenBatchBucket: true,
    });
    expect(batchSpreads(onP)).toEqual([0, 0, 0, 0]);
  });

  /* ── Token-budget packing (plan 136) ───────────────────────────────────────
     Variable batch width: pack short/dialogue sentences wide (toward the hard
     cap = qwenBatchSize) and long sentences narrow, bounded by
     `count × maxLenInBatch <= budget`. Fake PCM is one int16 sample per char,
     so a sentence's `normaliseForTts(text).length` IS the model-side length the
     packer and the sidecar both use. Repeated-char strings avoid the all-caps /
     dash scrubbing in `normaliseForTts`, so length === text.length exactly. */
  const batchWidths = (p: ReturnType<typeof makeBatchProvider>): number[] =>
    p.batchCalls.map((c) => c.items.length);
  const SHORT = 'a'.repeat(10);
  const LONG = 'b'.repeat(28);
  /* anchor (group 0, synthed as an up-front single) + 8 shorts + 4 longs. */
  const TB_SENTENCES = [
    sentence(1, 'narrator', 'Anchor sentence sets the sample rate.'),
    ...Array.from({ length: 8 }, (_, i) =>
      sentence(i + 2, i % 2 ? 'maerin' : 'narrator', SHORT),
    ),
    ...Array.from({ length: 4 }, (_, i) =>
      sentence(i + 10, i % 2 ? 'maerin' : 'narrator', LONG),
    ),
  ];

  it('is output-preserving: token-budget ON is byte-identical to fixed-width OFF', async () => {
    const onP = makeBatchProvider();
    const on = await synthesiseChapter({
      sentences: TB_SENTENCES,
      cast: QWEN_CAST,
      provider: onP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 4,
      qwenBatchTokenBudget: 60,
    });
    const offP = makeBatchProvider();
    const off = await synthesiseChapter({
      sentences: TB_SENTENCES,
      cast: QWEN_CAST,
      provider: offP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 4,
      qwenBatchTokenBudget: 0, // fixed-width fallback
    });
    /* Packing only changes which groups co-occur — never the audio (per-item
       prompts) nor the concat order (index scatter-back). */
    expect(on.pcm.equals(off.pcm)).toBe(true);
    expect(on.sampleRate).toBe(off.sampleRate);
    expect(on.durationSec).toBe(off.durationSec);
    expect(on.segments).toEqual(off.segments);
  });

  it('packs short batches to the cap and long batches narrower, never violating the budget', async () => {
    const budget = 60;
    const hardMax = 4;
    const p = makeBatchProvider();
    await synthesiseChapter({
      sentences: TB_SENTENCES,
      cast: QWEN_CAST,
      provider: p,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: hardMax,
      qwenBatchTokenBudget: budget,
    });
    /* The invariant the packer guarantees on EVERY batch — this is the VRAM
       backstop, so it must hold without exception. */
    for (const c of p.batchCalls) {
      const maxLen = Math.max(...c.items.map((i) => i.text.length));
      expect(c.items.length * maxLen).toBeLessThanOrEqual(budget);
      expect(c.items.length).toBeLessThanOrEqual(hardMax);
    }
    /* Short batches (maxLen 10) hit the cap; long batches (maxLen 28) are forced
       narrower by the budget (2×28=56 ≤ 60 but 3×28 > 60). */
    const shortBatches = p.batchCalls.filter((c) => Math.max(...c.items.map((i) => i.text.length)) === 10);
    const longBatches = p.batchCalls.filter((c) => Math.max(...c.items.map((i) => i.text.length)) === 28);
    expect(shortBatches.length).toBeGreaterThan(0);
    expect(longBatches.length).toBeGreaterThan(0);
    for (const c of shortBatches) expect(c.items.length).toBe(hardMax);
    for (const c of longBatches) expect(c.items.length).toBeLessThan(hardMax);
  });

  it('budget=0 falls back to exact fixed-width slicing (kill-switch + back-compat)', async () => {
    const p = makeBatchProvider();
    await synthesiseChapter({
      sentences: TB_SENTENCES,
      cast: QWEN_CAST,
      provider: p,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 4,
      qwenBatchTokenBudget: 0,
      qwenBatchBucket: false, // index-order, so composition is fully pinned
    });
    /* 12 batchable body groups (anchor excluded), fixed width 4 → 3 full
       batches, no token-budget reshaping. */
    expect(batchWidths(p)).toEqual([4, 4, 4]);
    const flatTexts = p.batchCalls.flatMap((c) => c.items.map((i) => i.text));
    expect(flatTexts).toEqual(TB_SENTENCES.slice(1).map((s) => s.text));
  });

  it('emits a single sentence that alone exceeds the budget as its own work item', async () => {
    const HUGE = 'c'.repeat(200);
    const sentences = [
      sentence(1, 'narrator', 'Anchor sentence sets the sample rate.'),
      ...Array.from({ length: 6 }, (_, i) => sentence(i + 2, 'narrator', SHORT)),
      sentence(8, 'maerin', HUGE),
    ];
    const p = makeBatchProvider();
    const out = await synthesiseChapter({
      sentences,
      cast: QWEN_CAST,
      provider: p,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      qwenBatchTokenBudget: 50, // 1×200 alone > 50
    });
    /* The over-budget sentence is never co-batched; a length-1 work item routes
       to the single path, so it lands in singleCalls, not batchCalls. */
    expect(p.batchCalls.every((c) => c.items.every((i) => i.text !== HUGE))).toBe(true);
    expect(p.singleCalls.some((c) => c.text === HUGE)).toBe(true);
    /* Audio still byte-identical to the fixed-width baseline. */
    const refP = makeBatchProvider();
    const ref = await synthesiseChapter({
      sentences,
      cast: QWEN_CAST,
      provider: refP,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      qwenBatchTokenBudget: 0,
    });
    expect(out.pcm.equals(ref.pcm)).toBe(true);
    expect(out.segments).toEqual(ref.segments);
  });

  it('is deterministic: same input twice yields identical batch composition', async () => {
    const run = async () => {
      const p = makeBatchProvider();
      await synthesiseChapter({
        sentences: TB_SENTENCES,
        cast: QWEN_CAST,
        provider: p,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        qwenBatchSize: 4,
        qwenBatchTokenBudget: 60,
      });
      return p;
    };
    const a = await run();
    const b = await run();
    expect(batchWidths(a)).toEqual(batchWidths(b));
    expect(a.batchCalls.map((c) => c.items.map((i) => i.text))).toEqual(
      b.batchCalls.map((c) => c.items.map((i) => i.text)),
    );
  });

  /* ── 1.7B implies prosody: budget accounting (is17b gate) ──────────────
     On the 1.7B tier (is17b=true) the per-item effective length fed to the
     token-budget packer must include the resolved instruct text length, so a
     batch of long-instruct items doesn't overflow the per-forward budget.
     0.6B groups ignore instruct length entirely (is17b=false → text-only). */

  /* Cast for 1.7B budget tests: all 1.7B Qwen voices. */
  const INSTRUCT_CAST: CastCharacter[] = [
    {
      id: 'narrator',
      name: 'Narrator',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
      ttsModelKey: 'qwen3-tts-1.7b',
    },
  ];

  /* Build a sentence with an explicit instruct phrase (fs-57). */
  function instructSentence(id: number, text: string, instruct: string): SentenceOutput {
    return { id, chapterId: 1, characterId: 'narrator', text, instruct };
  }

  it('1.7B packer counts instruct length (is17b=true) — splits when text+instruct exceeds budget', async () => {
    /* TEXT alone is short (10 chars each). INSTRUCT is long (30 chars each).
       budget=50: text-only packing → 5×10=50 ≤ 50 (5 items per batch);
       text+instruct packing → 5×(10+30)=200 > 50, 1×40=40 ≤ 50 (1 per batch).
       Anchor is group 0 (synthed as single), so body = 4 more sentences.
       With text-only: all 4 bodies fit one batch (4×10=40 ≤ 50).
       With text+instruct: 4×40=160 > 50 → each must split to width 1 → singles.
       (A budget-1 item → single call, not batch.) */
    const INSTRUCT = 'i'.repeat(30); // 30-char instruct
    const TEXT = 'a'.repeat(10);     // 10-char text → effective length 40 with instruct
    const budget = 50;
    const sentences: SentenceOutput[] = [
      instructSentence(1, TEXT, INSTRUCT), // anchor
      instructSentence(2, TEXT, INSTRUCT),
      instructSentence(3, TEXT, INSTRUCT),
      instructSentence(4, TEXT, INSTRUCT),
      instructSentence(5, TEXT, INSTRUCT),
    ];

    const p = makeBatchProvider();
    await synthesiseChapter({
      sentences,
      cast: INSTRUCT_CAST, // ttsModelKey: 'qwen3-tts-1.7b' → is17b=true → instruct counted
      provider: p,
      modelKey: 'qwen3-tts-1.7b',
      engine: 'qwen',
      qwenBatchSize: 8,
      /* 1.7B bucket reads the tier-specific budget (the generic one is the 0.6B
         budget now), so drive that to exercise the 1.7B instruct-aware packing. */
      qwenBatchTokenBudget17b: budget,
    });
    /* With instruct accounted (is17b=true), effective length per item = 40; 2×40=80 > 50, so
       every body group gets its own work item → no batch calls; only singles. */
    expect(p.batchCalls).toHaveLength(0);
    expect(p.singleCalls.length).toBeGreaterThanOrEqual(4); // 4 body groups
  });

  it('0.6B packer uses text-only (is17b=false) — bodies fit one batch even with long instruct', async () => {
    /* 0.6B tier (ttsModelKey absent → is17b=false) → packer ignores instruct length;
       text-only: 4×10=40 ≤ 50 → all 4 bodies in a single batch call.
       Proves the is17b gate in the packer: instruct carries through the data but
       doesn't inflate the budget for a 0.6B group. */
    const INSTRUCT = 'i'.repeat(30);
    const TEXT = 'a'.repeat(10);
    const budget = 50;
    const cast06b: CastCharacter[] = [{
      id: 'narrator',
      name: 'Narrator',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
      /* no ttsModelKey → 0.6B default, is17b=false */
    }];
    const sentences: SentenceOutput[] = [
      instructSentence(1, TEXT, INSTRUCT),
      instructSentence(2, TEXT, INSTRUCT),
      instructSentence(3, TEXT, INSTRUCT),
      instructSentence(4, TEXT, INSTRUCT),
      instructSentence(5, TEXT, INSTRUCT),
    ];

    const p = makeBatchProvider();
    await synthesiseChapter({
      sentences,
      cast: cast06b,
      provider: p,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      qwenBatchTokenBudget: budget,
    });
    /* text-only: 4×10=40 ≤ 50 → all 4 bodies in a single batch call. */
    expect(p.batchCalls).toHaveLength(1);
    expect(p.batchCalls[0].items).toHaveLength(4);
  });

  it('0.6B packer never splits even when run-level modelKey is 1.7b (per-cast is17b gate)', async () => {
    /* A character with no ttsModelKey (0.6B) resolves is17b=false from its OWN route,
       even when the run-default modelKey is 1.7b. Verifies the per-group is17b
       derivation in the packer (not the run-level modelKey). */
    const INSTRUCT = 'i'.repeat(30);
    const TEXT = 'a'.repeat(10);
    const budget = 50;
    const cast06b: CastCharacter[] = [{
      id: 'narrator',
      name: 'Narrator',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
      /* no ttsModelKey → 0.6B default regardless of run modelKey */
    }];
    const sentences: SentenceOutput[] = [
      instructSentence(1, TEXT, INSTRUCT),
      instructSentence(2, TEXT, INSTRUCT),
      instructSentence(3, TEXT, INSTRUCT),
      instructSentence(4, TEXT, INSTRUCT),
      instructSentence(5, TEXT, INSTRUCT),
    ];

    const p = makeBatchProvider();
    await synthesiseChapter({
      sentences,
      cast: cast06b,
      provider: p,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      qwenBatchTokenBudget: budget,
    });
    /* text-only: 4×10=40 ≤ 50 → bodies batched together. */
    expect(p.batchCalls).toHaveLength(1);
    expect(p.batchCalls[0].items).toHaveLength(4);
  });

  /* ── fs-56 Quality tier: 1.7B batch partitioning (critical bug fix) ──────
     A chapter mixing 0.6B and 1.7B characters MUST NOT co-batch them — the
     sidecar runs a single-model forward and mixing tiers causes a prompt-tensor
     dim mismatch. The partition must put 0.6B groups into 0.6B-only batches and
     1.7B groups into 1.7B-only batches; the modelKey forwarded to synthesizeBatch
     for every batch must match every member of that batch. */

  it('never co-batches 1.7B and 0.6B characters (critical: single-model forward)', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
        /* 0.6B tier (default) — no ttsModelKey */
      },
      {
        id: 'quality',
        name: 'Quality',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-quality' } },
        ttsModelKey: 'qwen3-tts-1.7b',
      },
    ];
    const batchModelKeys: string[] = [];
    const provider: TtsProvider & { batchCalls: SynthesizeBatchInput['items'][] } = {
      batchCalls: [],
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        return { pcm: Buffer.alloc(input.text.length * 2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
      async synthesizeBatch({ items, modelKey }: SynthesizeBatchInput): Promise<SynthesizeBatchOutput> {
        provider.batchCalls.push(items);
        if (modelKey) batchModelKeys.push(modelKey);
        return { pcms: items.map((it) => Buffer.alloc(it.text.length * 2)), sampleRate: 24000 };
      },
    };

    /* Interleave narrator (0.6B) and quality (1.7B) sentences so a naive
       single-bucket implementation would mix them. */
    await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'Narrator anchor.'),
        sentence(2, 'quality', 'Quality one.'),
        sentence(3, 'narrator', 'Narrator body.'),
        sentence(4, 'quality', 'Quality two.'),
        sentence(5, 'narrator', 'Narrator end.'),
      ],
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      qwenBatchBucket: false, // index-order so composition is deterministic
    });

    /* Every batch must be homogeneous: no batch may contain both 0.6B narrator
       voices and 1.7B quality voices. */
    expect(provider.batchCalls.length).toBeGreaterThan(0);
    for (const batchItems of provider.batchCalls) {
      const voiceNames = batchItems.map((it) => it.voiceName);
      const has06b = voiceNames.some((v) => v === 'qwen-narrator');
      const has17b = voiceNames.some((v) => v === 'qwen-quality');
      expect(has06b && has17b).toBe(false);
    }

    /* The modelKey forwarded to synthesizeBatch must match the tier of every
       member: 0.6B batches carry 'qwen3-tts-0.6b', 1.7B batches 'qwen3-tts-1.7b'. */
    for (const mk of batchModelKeys) {
      expect(['qwen3-tts-0.6b', 'qwen3-tts-1.7b']).toContain(mk);
    }
    /* At least one 1.7B batch must have been dispatched. */
    expect(batchModelKeys.some((mk) => mk === 'qwen3-tts-1.7b')).toBe(true);
  });

  /* ── 1.7B tier-aware batch width (8 GB OOM guard) ───────────────────────
     The 1.7B-Base is ~3.4 GB resident; a batch as wide as the 0.6B default
     (size 32 / budget 3600 chars) blows past an 8 GB card's VRAM during the
     batched forward → supervisor recycle storm → RecycleStormError. The packer
     must apply a SMALLER, tier-specific width to 1.7B batches while leaving
     0.6B batches on the default. */
  it('caps 1.7B batches at the smaller tier-specific batch size', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'q',
        name: 'Q',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-q' } },
        ttsModelKey: 'qwen3-tts-1.7b',
      },
    ];
    const provider: TtsProvider & { batchSizes: number[] } = {
      batchSizes: [],
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        return { pcm: Buffer.alloc(input.text.length * 2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
      async synthesizeBatch({ items }: SynthesizeBatchInput): Promise<SynthesizeBatchOutput> {
        provider.batchSizes.push(items.length);
        return { pcms: items.map((it) => Buffer.alloc(it.text.length * 2)), sampleRate: 24000 };
      },
    };
    await synthesiseChapter({
      sentences: [1, 2, 3, 4, 5, 6].map((i) => sentence(i, 'q', `Line ${i}.`)),
      cast,
      provider,
      modelKey: 'qwen3-tts-1.7b',
      engine: 'qwen',
      qwenBatchSize: 8, // 0.6B-tier cap (large)
      qwenBatchSize17b: 2, // 1.7B-tier cap (small)
      qwenBatchTokenBudget: 0, // fixed-width slicing isolates the size cap
      qwenBatchBucket: false,
    });
    expect(provider.batchSizes.length).toBeGreaterThan(0);
    for (const n of provider.batchSizes) expect(n).toBeLessThanOrEqual(2);
  });

  it('applies the smaller 1.7B token budget to 1.7B batches only', async () => {
    /* 0.6B narrator + 1.7B quality, all short uniform-length lines. With a tiny
       1.7B budget but a generous 0.6B budget, the 1.7B groups pack narrow while
       the 0.6B groups pack wide — proving the budget is tier-scoped. */
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-narrator' } } },
      {
        id: 'quality',
        name: 'Quality',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-quality' } },
        ttsModelKey: 'qwen3-tts-1.7b',
      },
    ];
    const batches: { is17b: boolean; size: number }[] = [];
    const provider: TtsProvider = {
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        return { pcm: Buffer.alloc(input.text.length * 2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
      async synthesizeBatch({ items }: SynthesizeBatchInput): Promise<SynthesizeBatchOutput> {
        batches.push({ is17b: items[0].voiceName === 'qwen-quality', size: items.length });
        return { pcms: items.map((it) => Buffer.alloc(it.text.length * 2)), sampleRate: 24000 };
      },
    };
    /* 4 of each speaker, each "Word." = 5 normalised chars. 0.6B budget 1000 →
       packs all 4 (4×5=20 ≤ 1000). 1.7B budget 10 → each batch holds at most
       2 (2×5=10 ≤ 10, 3×5=15 > 10). */
    await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'Word.'),
        sentence(2, 'narrator', 'Word.'),
        sentence(3, 'narrator', 'Word.'),
        sentence(4, 'narrator', 'Word.'),
        sentence(5, 'quality', 'Word.'),
        sentence(6, 'quality', 'Word.'),
        sentence(7, 'quality', 'Word.'),
        sentence(8, 'quality', 'Word.'),
      ],
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      qwenBatchTokenBudget: 1000, // 0.6B budget (wide)
      qwenBatchTokenBudget17b: 10, // 1.7B budget (narrow)
      qwenBatchBucket: false,
    });
    const seventeen = batches.filter((b) => b.is17b);
    const six = batches.filter((b) => !b.is17b);
    expect(seventeen.length).toBeGreaterThan(0);
    for (const b of seventeen) expect(b.size).toBeLessThanOrEqual(2);
    /* The 0.6B groups packed WIDER than the 1.7B cap — budget is tier-scoped.
       (The first body group is the sample-rate anchor single, so the 4 narrator
       sentences become anchor + a batch of 3; the 1.7B batches stay ≤ 2.) */
    const maxSix = Math.max(...six.map((b) => b.size));
    const maxSeventeen = Math.max(...seventeen.map((b) => b.size));
    expect(maxSix).toBeGreaterThan(maxSeventeen);
  });

  it('dispatches a 1.7B batch with modelKey qwen3-tts-1.7b (not 0.6b)', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
        ttsModelKey: 'qwen3-tts-1.7b',
      },
    ];
    const batchModelKeys: string[] = [];
    const provider: TtsProvider = {
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        return { pcm: Buffer.alloc(input.text.length * 2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
      async synthesizeBatch({ items, modelKey }: SynthesizeBatchInput): Promise<SynthesizeBatchOutput> {
        if (modelKey) batchModelKeys.push(modelKey);
        return { pcms: items.map((it) => Buffer.alloc(it.text.length * 2)), sampleRate: 24000 };
      },
    };

    await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'First sentence.'),
        sentence(2, 'narrator', 'Second sentence.'),
        sentence(3, 'narrator', 'Third sentence.'),
      ],
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b', // chapter-level default is 0.6b
      engine: 'qwen',
      qwenBatchSize: 8,
    });

    /* Every batch for a 1.7B character must carry the 1.7B key, not the
       chapter-level 0.6B default. */
    expect(batchModelKeys.length).toBeGreaterThan(0);
    for (const mk of batchModelKeys) {
      expect(mk).toBe('qwen3-tts-1.7b');
    }
  });
});

describe('synthesiseChapter — Qwen→Kokoro graceful fallback', () => {
  const KOKORO_VOICE_RE = /^(af|am|bf|bm)_/;

  function multiEngine() {
    const qwen = makeProvider();
    const kokoro = makeProvider();
    const resolveForEngine = (e: string) =>
      e === 'kokoro'
        ? { provider: kokoro, modelKey: 'kokoro-v1' as const }
        : { provider: qwen, modelKey: 'qwen3-tts-0.6b' as const };
    return { qwen, kokoro, resolveForEngine };
  }

  it('falls an undesigned Qwen character back to Kokoro and stamps the segment', async () => {
    const cast: CastCharacter[] = [{ id: 'wren', name: 'Wren', gender: 'female' }];
    const { qwen, kokoro, resolveForEngine } = multiEngine();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'wren')],
      cast,
      provider: qwen,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      resolveForEngine,
    });

    // No designed Qwen voice → the Qwen provider is never asked to synth it.
    expect(qwen.calls).toHaveLength(0);
    expect(kokoro.calls).toHaveLength(1);
    expect(kokoro.calls[0].voiceName).toMatch(KOKORO_VOICE_RE);
    const body = result.segments.find((s) => s.kind !== 'title');
    expect(body?.renderedFallbackEngine).toBe('kokoro');
  });

  it('does NOT fall back a designed Qwen voice when the engine is available', async () => {
    const cast: CastCharacter[] = [
      /* srv-43: storage key = qwen-<id> when no voiceUuid. */
      { id: 'marlow', name: 'Marlow', gender: 'male', overrideTtsVoices: { qwen: { name: 'qwen-marlow' } } },
    ];
    const { qwen, kokoro, resolveForEngine } = multiEngine();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'marlow')],
      cast,
      provider: qwen,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      resolveForEngine,
    });

    expect(qwen.calls).toHaveLength(1);
    expect(qwen.calls[0].voiceName).toBe('qwen-marlow');
    expect(kokoro.calls).toHaveLength(0);
    const body = result.segments.find((s) => s.kind !== 'title');
    expect(body?.renderedFallbackEngine).toBeUndefined();
  });

  it('falls a designed Qwen voice back to Kokoro when the engine is unavailable', async () => {
    const cast: CastCharacter[] = [
      /* srv-43: storage key = qwen-<id> when no voiceUuid. */
      { id: 'marlow', name: 'Marlow', gender: 'male', overrideTtsVoices: { qwen: { name: 'qwen-marlow' } } },
    ];
    const { qwen, kokoro, resolveForEngine } = multiEngine();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'marlow')],
      cast,
      provider: qwen,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      resolveForEngine,
      qwenUnavailable: true,
    });

    expect(qwen.calls).toHaveLength(0);
    expect(kokoro.calls).toHaveLength(1);
    expect(kokoro.calls[0].voiceName).toMatch(KOKORO_VOICE_RE);
    const body = result.segments.find((s) => s.kind !== 'title');
    expect(body?.renderedFallbackEngine).toBe('kokoro');
  });

  it('never stamps a fallback on a non-Qwen character', async () => {
    const cast: CastCharacter[] = [{ id: 'eliza', name: 'Eliza', gender: 'female' }];
    const provider = makeProvider();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'eliza')],
      cast,
      provider,
      modelKey: 'kokoro-v1',
      engine: 'kokoro',
    });

    expect(provider.calls).toHaveLength(1);
    const body = result.segments.find((s) => s.kind !== 'title');
    expect(body?.renderedFallbackEngine).toBeUndefined();
  });
});

/* fs-2 — never-cross-language: on a non-English book the Kokoro fallback is
   FORBIDDEN. An undesigned Qwen voice (or unavailable Qwen) must fail the
   chapter loudly (MissingDesignedVoiceError), never read the book's language
   through an English-only Kokoro voice. */
describe('synthesiseChapter — forbidKokoroFallback (fs-2 never-cross-language)', () => {
  function multiEngine() {
    const qwen = makeProvider();
    const kokoro = makeProvider();
    const resolveForEngine = (e: string) =>
      e === 'kokoro'
        ? { provider: kokoro, modelKey: 'kokoro-v1' as const }
        : { provider: qwen, modelKey: 'qwen3-tts-0.6b' as const };
    return { qwen, kokoro, resolveForEngine };
  }

  it('throws MissingDesignedVoiceError for an undesigned Qwen character (no Kokoro render)', async () => {
    const cast: CastCharacter[] = [{ id: 'sofiya', name: 'Sofiya', gender: 'female' }];
    const { qwen, kokoro, resolveForEngine } = multiEngine();

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'sofiya')],
        cast,
        provider: qwen,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        resolveForEngine,
        forbidKokoroFallback: true,
        bookLanguage: 'ru',
      }),
    ).rejects.toBeInstanceOf(MissingDesignedVoiceError);

    /* Neither engine renders the body — no cross-language Kokoro audio leaks. */
    expect(qwen.calls).toHaveLength(0);
    expect(kokoro.calls).toHaveLength(0);
  });

  it('throws when Qwen is unavailable even for a designed voice (no silent Kokoro downgrade)', async () => {
    const cast: CastCharacter[] = [
      { id: 'sofiya', name: 'Sofiya', gender: 'female', overrideTtsVoices: { qwen: { name: 'sofiya-q' } } },
    ];
    const { kokoro, resolveForEngine, qwen } = multiEngine();

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'sofiya')],
        cast,
        provider: qwen,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        resolveForEngine,
        qwenUnavailable: true,
        forbidKokoroFallback: true,
        bookLanguage: 'ru',
      }),
    ).rejects.toBeInstanceOf(MissingDesignedVoiceError);
    expect(kokoro.calls).toHaveLength(0);
  });

  it('renders a designed Qwen voice normally when Qwen is available (no throw)', async () => {
    const cast: CastCharacter[] = [
      /* srv-43: storage key = qwen-<id> when no voiceUuid. */
      { id: 'sofiya', name: 'Sofiya', gender: 'female', overrideTtsVoices: { qwen: { name: 'qwen-sofiya' } } },
    ];
    const { qwen, kokoro, resolveForEngine } = multiEngine();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'sofiya')],
      cast,
      provider: qwen,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      resolveForEngine,
      forbidKokoroFallback: true,
      bookLanguage: 'ru',
    });

    expect(qwen.calls).toHaveLength(1);
    expect(qwen.calls[0].voiceName).toBe('qwen-sofiya');
    expect(kokoro.calls).toHaveLength(0);
    const body = result.segments.find((s) => s.kind !== 'title');
    expect(body?.renderedFallbackEngine).toBeUndefined();
  });

  it('blocks the title beat too — an undesigned Qwen narrator throws before any synth', async () => {
    const cast: CastCharacter[] = [
      { id: 'narrator', name: 'Narrator', ttsEngine: 'qwen' },
      /* srv-43: storage key = qwen-<id> when no voiceUuid. */
      { id: 'sofiya', name: 'Sofiya', gender: 'female', overrideTtsVoices: { qwen: { name: 'qwen-sofiya' } } },
    ];
    const { qwen, kokoro, resolveForEngine } = multiEngine();

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'sofiya')],
        cast,
        provider: qwen,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        resolveForEngine,
        forbidKokoroFallback: true,
        bookLanguage: 'ru',
        chapterTitleNarration: 'Chapter One.',
      }),
    ).rejects.toBeInstanceOf(MissingDesignedVoiceError);
    /* The narrator title beat is the first synth — it must throw before either
       engine is called. */
    expect(qwen.calls).toHaveLength(0);
    expect(kokoro.calls).toHaveLength(0);
  });
});

/* Orphaned characterId — a sentence references an id with no entry in `cast`
   at all (data drift, e.g. a stray front-matter attribution to a real-world
   person quoted in a foreword — see the "Юный дрессировщик" ch3 incident,
   sentence attributed to "radiy-pogodin" with no matching cast.json entry).
   This must degrade to the narrator voice for that line, never hard-throw
   MissingDesignedVoiceError naming an id the user has never seen in Cast
   view. Distinct from the "known character, no voice designed" case above,
   which is a real, actionable error and must keep throwing. */
describe('synthesiseChapter — orphaned characterId falls back to narrator', () => {
  it('falls back to the narrator voice instead of throwing, and warns once', async () => {
    const cast: CastCharacter[] = [{ id: 'narrator', name: 'Alice', gender: 'female' }];
    const provider = makeProvider();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const expectedVoice = pickVoiceForEngine('kokoro', toVoiceLike(cast[0]), buildHintFromCast(cast[0]));

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'ghost-character')],
      cast,
      provider,
      modelKey: 'kokoro-v1',
      engine: 'kokoro',
    });

    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].voiceName).toBe(expectedVoice);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('ghost-character');
    const body = result.segments.find((s) => s.kind !== 'title');
    expect(body?.characterId).toBe('ghost-character');

    warnSpy.mockRestore();
  });

  /* #2023 Piece 1 — before this fix, the ONLY record of an orphaned-id
     substitution was the console.warn line above (once per orphan id per
     render, covering every affected line). `renderedFallbackByCharacter`
     stayed `{}` even after a render that substituted dozens of segments —
     there was no way to discover it short of diffing cast.json ids against
     rendered segments.json ids by hand. This test fails before the fix
     (no `renderedFallbackCharacterId` field exists on the segment at all)
     and passes after. */
  it('#2023 Piece 1: records WHO actually spoke an orphaned-characterId line on the segment', async () => {
    const cast: CastCharacter[] = [{ id: 'narrator', name: 'Alice', gender: 'female' }];
    const provider = makeProvider();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'ghost-character')],
      cast,
      provider,
      modelKey: 'kokoro-v1',
      engine: 'kokoro',
    });

    const body = result.segments.find((s) => s.kind !== 'title');
    // characterId stays the ORIGINAL (orphaned) attribution — every existing
    // consumer (revisions drift detector, srv-36 anchors) keys off it — the
    // new field is the only place the substitution itself is recorded.
    expect(body?.characterId).toBe('ghost-character');
    expect(body?.renderedFallbackCharacterId).toBe('narrator');

    warnSpy.mockRestore();
  });

  /* #2023 Piece 1 — a NORMAL fallback (Qwen character with no designed
     voice, character IS in cast) must not be mistaken for an orphaned-id
     substitution: `renderedFallbackCharacterId` names WHO spoke, which is
     unrelated to `renderedFallbackEngine` (WHICH ENGINE rendered it) — a
     regular Qwen→Kokoro reroute must leave the new field undefined. */
  it('#2023 Piece 1: leaves renderedFallbackCharacterId undefined for a normal (non-orphaned) Qwen→Kokoro fallback', async () => {
    const cast: CastCharacter[] = [{ id: 'wren', name: 'Wren', gender: 'female' }];
    const provider = makeProvider();
    const kokoro = makeProvider();
    const resolveForEngine = (e: string) =>
      e === 'kokoro' ? { provider: kokoro, modelKey: 'kokoro-v1' as const } : { provider, modelKey: 'qwen3-tts-0.6b' as const };

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'wren')],
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      resolveForEngine,
    });

    const body = result.segments.find((s) => s.kind !== 'title');
    expect(body?.renderedFallbackEngine).toBe('kokoro');
    expect(body?.renderedFallbackCharacterId).toBeUndefined();
  });

  it('still throws MissingDesignedVoiceError for a KNOWN undesigned character (unaffected by the fallback)', async () => {
    const cast: CastCharacter[] = [{ id: 'sofiya', name: 'Sofiya', gender: 'female' }];
    const qwen = makeProvider();
    const kokoro = makeProvider();
    const resolveForEngine = (e: string) =>
      e === 'kokoro'
        ? { provider: kokoro, modelKey: 'kokoro-v1' as const }
        : { provider: qwen, modelKey: 'qwen3-tts-0.6b' as const };

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'sofiya')],
        cast,
        provider: qwen,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        resolveForEngine,
        forbidKokoroFallback: true,
        bookLanguage: 'ru',
      }),
    ).rejects.toBeInstanceOf(MissingDesignedVoiceError);
  });

  it('names the orphaned characterId in the error when the substituted narrator ALSO has no designed voice', async () => {
    /* Narrow double-failure case (found in review): the book's narrator has no
       designed Qwen voice either, so the substitution still throws — but the
       error text must carry the original orphaned id, not just "narrator",
       so the real data-consistency bug stays debuggable. */
    const cast: CastCharacter[] = [{ id: 'narrator', name: 'Narrator', gender: 'neutral' }];
    const qwen = makeProvider();
    const kokoro = makeProvider();
    const resolveForEngine = (e: string) =>
      e === 'kokoro'
        ? { provider: kokoro, modelKey: 'kokoro-v1' as const }
        : { provider: qwen, modelKey: 'qwen3-tts-0.6b' as const };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'radiy-pogodin')],
        cast,
        provider: qwen,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        resolveForEngine,
        forbidKokoroFallback: true,
        bookLanguage: 'ru',
      }),
    ).rejects.toThrow(/radiy-pogodin/);

    warnSpy.mockRestore();
  });
});

/* Plan 148 — defensive per-call synth timeout. The Hollow Tide stall: a Qwen call
   ran away on degenerate back-matter and never returned, hanging the chapter
   (and the queue) for an hour. The watchdog must turn that into a chapter
   failure the queue rides past. */
describe('synthesiseChapter per-call timeout (plan 148)', () => {
  const soloCast: CastCharacter[] = [
    {
      id: 'narrator',
      name: 'Narrator',
      gender: 'neutral',
      ageRange: 'adult',
      attributes: [],
      description: '',
    },
  ];

  it('fails with ChapterSynthTimeoutError and aborts the call when a synth call never returns', async () => {
    let captured: AbortSignal | undefined;
    const provider: TtsProvider = {
      synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        captured = input.signal;
        /* Never settles — mimics a runaway/hung provider call. Without the
           watchdog this would hang the test (and, in prod, the queue). */
        return new Promise<SynthesizeOutput>(() => {});
      },
    };

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'narrator')],
        cast: soloCast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        callTimeoutMs: 40,
        groupHeartbeatMs: 0,
      }),
    ).rejects.toBeInstanceOf(ChapterSynthTimeoutError);

    // The derived signal was aborted, so an honouring provider cancels its fetch.
    expect(captured?.aborted).toBe(true);
  });

  it('does not fire for a fast call — callTimeoutMs is a ceiling, not a delay', async () => {
    const provider = makeProvider();
    await synthesiseChapter({
      sentences: [sentence(1, 'narrator')],
      cast: soloCast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      callTimeoutMs: 50_000,
      groupHeartbeatMs: 0,
    });
    expect(provider.calls.length).toBe(1);
  });

  it('fails with ChapterSynthTimeoutError and aborts the title call when title-narration synth never returns', async () => {
    let captured: AbortSignal | undefined;
    const provider: TtsProvider = {
      synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        captured = input.signal;
        /* Never settles — mimics a runaway/hung provider call on the title beat.
           Without the timeout this would hang the chapter (and, in prod, the queue). */
        return new Promise<SynthesizeOutput>(() => {});
      },
    };

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'narrator')],
        cast: soloCast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        chapterTitleNarration: 'Chapter One.',
        callTimeoutMs: 40,
        groupHeartbeatMs: 0,
      }),
    ).rejects.toBeInstanceOf(ChapterSynthTimeoutError);

    // The derived signal was aborted, so the provider cancels its call.
    expect(captured?.aborted).toBe(true);
  });
});

/* Pre-assembly per-sentence QA gate: a sentence whose rendered PCM fails the
   signal-based checks (here: dead/near-silent) is re-recorded in place via the
   same single-call synth path BEFORE the chapter is concatenated, and the good
   retake is what assembles. Exhausting the retries keeps the best take and
   stamps the segment `suspect` — it never blocks completion. Thresholds are
   pinned per test (only the RMS/dead check matters) so the cases isolate the
   gate from the duration/silence-run signals exercised in segment-qa.test.ts. */
describe('synthesiseChapter pre-assembly QA gate', () => {
  const RMS_ONLY = {
    silenceRms: 0.01,
    noiseFloor: 0.02,
    maxInternalSilenceSec: 999,
    minDurationRatio: 0,
    maxDurationRatio: Number.POSITIVE_INFINITY,
    minRunawaySec: 0,
  };
  const gateCast: CastCharacter[] = [{ id: 'narrator', name: 'Narrator' }];

  function tonePcm(seconds = 0.5, amp = 0.3): Buffer {
    const sr = 24000;
    const n = Math.round(seconds * sr);
    const buf = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i += 1) {
      buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 200 * i) / sr) * amp * 32767), i * 2);
    }
    return buf;
  }
  const silencePcm = (seconds = 0.5): Buffer => Buffer.alloc(Math.round(seconds * 24000) * 2);

  /** Provider that returns silence or a tone per call, decided by `pick`. */
  function makeContentProvider(
    pick: (text: string, nthForText: number) => 'silence' | 'tone',
  ): TtsProvider & { calls: SynthesizeInput[] } {
    const calls: SynthesizeInput[] = [];
    const seen = new Map<string, number>();
    return {
      calls,
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        calls.push(input);
        const nth = (seen.get(input.text) ?? 0) + 1;
        seen.set(input.text, nth);
        const pcm = pick(input.text, nth) === 'silence' ? silencePcm() : tonePcm();
        return { pcm, sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };
  }

  it('re-records a bad segment in place and keeps the good retake', async () => {
    // "troublesome" sentence renders silence on its first call, a tone on retry.
    const provider = makeContentProvider((text, nth) =>
      text.includes('troublesome') && nth === 1 ? 'silence' : 'tone',
    );
    const result = await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'The anchor sentence is perfectly fine today.'),
        sentence(2, 'narrator', 'This troublesome line keeps dropping out.'),
      ],
      cast: gateCast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      groupHeartbeatMs: 0,
      maxSegmentRerecords: 2,
      segmentQaThresholds: RMS_ONLY,
    });

    const badCalls = provider.calls.filter((c) => c.text.includes('troublesome'));
    expect(badCalls).toHaveLength(2); // 1 initial + 1 re-record
    const badSeg = result.segments.find((s) => s.sentenceIds.includes(2));
    expect(badSeg?.qa?.status).toBe('ok');
    expect(badSeg?.suspect).toBeFalsy();
    // The kept take is the tone, so that segment's audio is not silent.
    expect(badSeg?.qa?.rms).toBeGreaterThan(0.05);
  });

  it('keeps the best take and flags suspect after exhausting re-records', async () => {
    const provider = makeContentProvider((text) => (text.includes('broken') ? 'silence' : 'tone'));
    const result = await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'The anchor sentence is perfectly fine today.'),
        sentence(2, 'narrator', 'This broken line never recovers at all.'),
      ],
      cast: gateCast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      groupHeartbeatMs: 0,
      maxSegmentRerecords: 2,
      segmentQaThresholds: RMS_ONLY,
    });

    const badCalls = provider.calls.filter((c) => c.text.includes('broken'));
    expect(badCalls).toHaveLength(3); // 1 initial + 2 re-records, all bad
    const badSeg = result.segments.find((s) => s.sentenceIds.includes(2));
    expect(badSeg?.qa?.status).toBe('suspect');
    expect(badSeg?.suspect).toBe(true);
    // Still assembled — the chapter completes regardless.
    expect(result.pcm.length).toBeGreaterThan(0);
    expect(result.segments.some((s) => s.sentenceIds.includes(1))).toBe(true);
  });

  /* #5578 — a take that ran to the sidecar's decode cap on a 1000-char line is
     163.84 s against ~71 s expected: a ratio of 2.29, under the QA's 2.5, so the
     duration check passes it. The sidecar's `decodeCapHit` / `capHits` is what
     makes the gate see it. */
  describe('decode-cap hit (#5578)', () => {
    const LONG_LINE = 'word '.repeat(200).trim();
    const CAP_SEC = 163.84;
    const realThresholds = {
      silenceRms: 0.003,
      noiseFloor: 0.01,
      maxInternalSilenceSec: 1.5,
      minDurationRatio: 0.4,
      maxDurationRatio: 2.5,
      minRunawaySec: 3.0,
    };

    it('re-records a capped single take that the duration ratio alone would pass', async () => {
      const calls: SynthesizeInput[] = [];
      const provider: TtsProvider = {
        async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
          calls.push(input);
          const capped = calls.length === 1;
          return {
            pcm: tonePcm(CAP_SEC),
            sampleRate: 24000,
            mimeType: 'audio/pcm',
            ...(capped ? { decodeCapHit: true } : {}),
          };
        },
      };
      const result = await synthesiseChapter({
        sentences: [sentence(1, 'narrator', LONG_LINE)],
        cast: gateCast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        groupHeartbeatMs: 0,
        maxSegmentRerecords: 2,
        segmentQaThresholds: realThresholds,
      });
      expect(calls).toHaveLength(2);
      expect(result.segments[0].qa?.status).toBe('ok');
      expect(result.segments[0].qaRetries).toBe(1);
    });

    it('flags a take that is still capped after the re-records suspect', async () => {
      const provider: TtsProvider = {
        async synthesize(): Promise<SynthesizeOutput> {
          return { pcm: tonePcm(CAP_SEC), sampleRate: 24000, mimeType: 'audio/pcm', decodeCapHit: true };
        },
      };
      const result = await synthesiseChapter({
        sentences: [sentence(1, 'narrator', LONG_LINE)],
        cast: gateCast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        groupHeartbeatMs: 0,
        maxSegmentRerecords: 1,
        segmentQaThresholds: realThresholds,
      });
      expect(result.segments[0].qa?.status).toBe('suspect');
      expect(result.segments[0].suspect).toBe(true);
    });

    it('marks only the capped item of a batch suspect', async () => {
      const lines = ['The first line is perfectly ordinary here.', LONG_LINE];
      const batchCalls: number[] = [];
      const provider: TtsProvider = {
        /* The re-record of the capped line runs as a single call and caps again. */
        async synthesize(input): Promise<SynthesizeOutput> {
          const capped = input.text.length > 500;
          return {
            pcm: tonePcm(capped ? CAP_SEC : 3),
            sampleRate: 24000,
            mimeType: 'audio/pcm',
            ...(capped ? { decodeCapHit: true } : {}),
          };
        },
        async synthesizeBatch(input): Promise<SynthesizeBatchOutput> {
          batchCalls.push(input.items.length);
          return {
            pcms: input.items.map((it) => tonePcm(it.text.length > 500 ? CAP_SEC : 3)),
            sampleRate: 24000,
            capHits: input.items.flatMap((it, k) => (it.text.length > 500 ? [k] : [])),
          };
        },
      };
      const result = await synthesiseChapter({
        sentences: [
          sentence(1, 'narrator', 'The anchor line is perfectly ordinary here.'),
          sentence(2, 'narrator', lines[0]),
          sentence(3, 'narrator', lines[1]),
        ],
        cast: [{ id: 'narrator', name: 'Narrator', overrideTtsVoices: { qwen: { name: 'narrator-q' } } }],
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        groupHeartbeatMs: 0,
        qwenBatchSize: 8,
        maxSegmentRerecords: 1,
        segmentQaThresholds: realThresholds,
      });
      expect(batchCalls.length).toBeGreaterThan(0);
      const byId = (id: number) => result.segments.find((s) => s.sentenceIds.includes(id));
      expect(byId(2)?.qa?.status).toBe('ok');
      expect(byId(3)?.qa?.status).toBe('suspect');
    });
  });

  it('stamps qaRetries counting actual re-record attempts for a segment that recovers', async () => {
    // 1-sentence chapter: first take renders silence (flagged suspect), the
    // retry renders a clean tone. Mirrors the "re-records a bad segment in
    // place" fixture above but with a single sentence so segments[0] is
    // unambiguous — a retry that fixed the line must still count.
    const provider = makeContentProvider((_text, nth) => (nth === 1 ? 'silence' : 'tone'));
    const result = await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'This troublesome line keeps dropping out.')],
      cast: gateCast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      groupHeartbeatMs: 0,
      maxSegmentRerecords: 2,
      segmentQaThresholds: RMS_ONLY,
    });

    expect(result.segments[0].qa?.status).toBe('ok');
    expect(result.segments[0].qaRetries).toBe(1);
    // ASR gate wasn't configured for this chapter, so its counter never fires.
    expect(result.segments[0].asrRetries).toBeUndefined();
  });

  it('is disabled by default (no re-records, no qa stamp) — back-compat', async () => {
    const provider = makeContentProvider(() => 'silence');
    const result = await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'A line that renders as silence.')],
      cast: gateCast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      groupHeartbeatMs: 0,
      // maxSegmentRerecords omitted → gate off
    });
    expect(provider.calls).toHaveLength(1);
    expect(result.segments[0].qa).toBeUndefined();
    expect(result.segments[0].suspect).toBeUndefined();
  });

  it('B1: returns QA-cost fields; rerecordMs is 0 when no re-records run', async () => {
    // Build a chapter that synthesises clean on the first take with the QA
    // re-record budget at 0 (maxSegmentRerecords = 0, asr absent) — no re-record
    // synth happens, so rerecordMs must be exactly 0.
    const provider = makeContentProvider(() => 'tone');
    const result = await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'A line that renders cleanly.')],
      cast: gateCast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      groupHeartbeatMs: 0,
      maxSegmentRerecords: 0, // no re-records
      // asr omitted → no transcribe
    });
    expect(typeof result.rerecordMs).toBe('number');
    expect(typeof result.transcribeMs).toBe('number');
    expect(typeof result.embedMs).toBe('number');
    expect(result.rerecordMs).toBe(0); // no re-record synth occurred
    expect(result.transcribeMs).toBe(0); // asr not configured → no transcribe
    expect(result.embedMs).toBe(0); // qa.speaker.enabled off → no embed
  });

  // B1 "embedMs accounts for wall time on the failure path via finally
  // block" used to live here but was a placebo — qa.speaker.enabled is off
  // by default in this file (and the test never overrode it), so the gated
  // embed pass (and the finally block under test) never executed; the
  // assertions were trivially satisfied by embedMs's initial value of 0.
  // The real regression test lives in the dedicated
  // synthesise-chapter.embed-failure.test.ts, which forces
  // qa.speaker.enabled:true and the embed call to throw after a controlled
  // delay — isolated there so it doesn't risk changing this file's other
  // ~97 tests, which all assume qa.speaker.enabled defaults to false.

  it('stamps voiceSubstitutedFrom on the segment when the provider reports a fallback', async () => {
    /* A silent voice fallback (sidecar X-Voice-Substituted-From) must reach the
       segment so the golden-audio gate can fail on it — previously it was only
       logged. */
    const provider: TtsProvider & { calls: SynthesizeInput[] } = {
      calls: [],
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        provider.calls.push(input);
        return {
          pcm: tonePcm(),
          sampleRate: 24000,
          mimeType: 'audio/pcm',
          voiceSubstitutedFrom: 'Requested Voice',
        };
      },
    };
    const result = await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'A line whose voice the sidecar could not honour.')],
      cast: gateCast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      groupHeartbeatMs: 0,
    });
    const body = result.segments.find((s) => s.sentenceIds.includes(1));
    expect(body?.voiceSubstitutedFrom).toBe('Requested Voice');
  });

  it('leaves voiceSubstitutedFrom undefined on a clean render', async () => {
    const provider = makeContentProvider(() => 'tone');
    const result = await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'A perfectly ordinary line.')],
      cast: gateCast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      groupHeartbeatMs: 0,
    });
    const body = result.segments.find((s) => s.sentenceIds.includes(1));
    expect(body?.voiceSubstitutedFrom).toBeUndefined();
  });
});

/* ── C1 (Wave 3): in-loop recycle recovery ───────────────────────────
   A transient sidecar-down mid-pool must recover WITHOUT discarding the
   already-completed groups: synthesiseChapter calls the injected
   `onRecoverRecycle` hook (the readiness wait, in production) and re-attempts
   ONLY the failed work item; every filled `results[]` slot survives because the
   function never restarts. On budget exhaustion it throws the named
   `RecycleStormError`; an abort or a non-transient error never recovers; and
   with no hook a transient bubbles out unchanged (the pre-C1 passthrough every
   other caller relies on).

   NOTE ON CALL COUNTS: each synth site wraps `withTtsRetry` (1 primary + 2
   retries on a persistent transient), so a single recovery attempt makes up to
   3 provider calls. These tests therefore assert on the RECOVERY count
   (`onRecoverRecycle` invocations / `RecycleStormError.recoveries`), which is
   the contract C1 introduces — independent of the inner retry budget. */
describe('synthesiseChapter C1 in-loop recycle recovery', () => {
  const c1Cast: CastCharacter[] = [
    { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
  ];

  function transientErr(): Error {
    return Object.assign(new Error('sidecar not reachable (fetch failed)'), {
      transient: true as const,
      cause: 'network' as const,
    });
  }

  it('recovers a transient mid-pool failure WITHOUT re-rendering completed groups', async () => {
    /* 3 single-sentence groups, serial (sentenceConcurrency 1). The middle
       group's first synthGroup throws a persistent transient (drains its whole
       withTtsRetry budget → 3 provider calls), which trips ONE in-loop recovery;
       on the re-attempt the provider succeeds. Groups 0 + 2 synth exactly once
       (never re-rendered). */
    const calls = new Map<string, number>();
    let g1Budget = 3; // throw for the first synthGroup's full retry budget, then succeed
    const provider: TtsProvider = {
      synthesize: vi.fn(async (input: SynthesizeInput): Promise<SynthesizeOutput> => {
        calls.set(input.text, (calls.get(input.text) ?? 0) + 1);
        if (input.text.includes('middle') && g1Budget > 0) {
          g1Budget -= 1;
          throw transientErr();
        }
        return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
      }),
    };
    const onRecoverRecycle = vi.fn(async () => {});

    const result = await synthesiseChapter({
      sentences: [
        sentence(1, 'narrator', 'first line.'),
        sentence(2, 'narrator', 'middle line.'),
        sentence(3, 'narrator', 'last line.'),
      ],
      cast: c1Cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'kokoro',
      sentenceConcurrency: 1,
      groupHeartbeatMs: 0,
      onRecoverRecycle,
      maxRecycleRecoveries: 2,
    });

    expect(onRecoverRecycle).toHaveBeenCalledTimes(1); // exactly one recovery
    expect(onRecoverRecycle).toHaveBeenCalledWith({ engine: 'kokoro', attempt: 1 });
    expect(calls.get('first line.')).toBe(1); // completed group NOT re-rendered
    expect(calls.get('last line.')).toBe(1); // completed group NOT re-rendered
    expect(result.segments.length).toBe(3); // chapter completed
  }, 15_000);

  it('throws RecycleStormError after the shared budget is exhausted', async () => {
    const onRecoverRecycle = vi.fn(async () => {});
    const provider: TtsProvider = {
      synthesize: vi.fn(async (): Promise<SynthesizeOutput> => {
        throw transientErr();
      }),
    };

    const err = await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'a line.')],
      cast: c1Cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'kokoro',
      sentenceConcurrency: 1,
      groupHeartbeatMs: 0,
      onRecoverRecycle,
      maxRecycleRecoveries: 2,
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RecycleStormError);
    expect((err as RecycleStormError).recoveries).toBe(2);
    // 1 primary attempt + 2 recoveries = 3 synth attempts → hook fired twice.
    expect(onRecoverRecycle).toHaveBeenCalledTimes(2);
  }, 30_000);

  it('a non-transient error does NOT recover (re-throws immediately)', async () => {
    const onRecoverRecycle = vi.fn(async () => {});
    const provider: TtsProvider = {
      synthesize: vi.fn(async (): Promise<SynthesizeOutput> => {
        throw new Error('index out of range in self');
      }),
    };

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'narrator', 'a line.')],
        cast: c1Cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'kokoro',
        sentenceConcurrency: 1,
        groupHeartbeatMs: 0,
        onRecoverRecycle,
        maxRecycleRecoveries: 2,
      }),
    ).rejects.toThrow('index out of range');
    expect(onRecoverRecycle).not.toHaveBeenCalled(); // non-transient → no recovery
    expect(provider.synthesize).toHaveBeenCalledTimes(1); // withTtsRetry bails on non-transient
  });

  it('passthrough — with no onRecoverRecycle a transient bubbles out unchanged (pre-C1)', async () => {
    const provider: TtsProvider = {
      synthesize: vi.fn(async (): Promise<SynthesizeOutput> => {
        throw transientErr();
      }),
    };

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'narrator', 'a line.')],
        cast: c1Cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'kokoro',
        sentenceConcurrency: 1,
        groupHeartbeatMs: 0,
        // NO onRecoverRecycle → no in-loop recovery; transient bubbles out.
      }),
    ).rejects.toMatchObject({ transient: true });
  }, 15_000);
});

describe('synthesiseChapter — a voice that cannot load fails at once, naming its characters (#6423)', () => {
  const voiceCast: CastCharacter[] = [
    {
      id: 'narrator',
      name: 'Storyteller',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
    },
    {
      id: 'maerin',
      name: 'Maerin',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-maerin' } },
    },
    {
      id: 'brann',
      name: 'Brann',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-brann' } },
    },
  ];
  const sentences = [
    sentence(1, 'narrator', 'First line.'),
    sentence(2, 'maerin', 'Second line.'),
    sentence(3, 'brann', 'Third line.'),
    sentence(4, 'maerin', 'Fourth line.'),
  ];
  const ok = (): SynthesizeOutput => ({
    pcm: Buffer.alloc(2),
    sampleRate: 24000,
    mimeType: 'audio/pcm',
  });
  const run = (
    provider: TtsProvider,
    onRecoverRecycle: () => Promise<void>,
    chapterTitleNarration?: string,
  ): Promise<unknown> =>
    synthesiseChapter({
      sentences,
      cast: voiceCast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      chapterTitleNarration,
      groupHeartbeatMs: 0,
      onRecoverRecycle,
    }).then(
      () => undefined,
      (e: unknown) => e,
    );

  it("a batch failure on one character's voice is not retried or recovered, and names that character", async () => {
    const onRecoverRecycle = vi.fn(async () => {});
    const synthesize = vi.fn(async (): Promise<SynthesizeOutput> => ok());
    const synthesizeBatch = vi.fn(async (): Promise<SynthesizeBatchOutput> => {
      throw new VoiceLoadFailedError('qwen-maerin');
    });

    const err = await run({ synthesize, synthesizeBatch }, onRecoverRecycle);

    expect(err).toBeInstanceOf(VoiceLoadFailedError);
    expect((err as VoiceLoadFailedError).characterNames).toEqual(['Maerin']);
    expect(onRecoverRecycle).not.toHaveBeenCalled();
    expect(synthesize).toHaveBeenCalledTimes(1); // the anchor group
    expect(synthesizeBatch).toHaveBeenCalledTimes(1); // no retry
  });

  it("a title-beat failure on the narrator's voice names the narrator", async () => {
    const onRecoverRecycle = vi.fn(async () => {});
    const synthesize = vi.fn(async (): Promise<SynthesizeOutput> => {
      throw new VoiceLoadFailedError('qwen-narrator');
    });

    const err = await run({ synthesize }, onRecoverRecycle, 'Chapter One.');

    expect(err).toBeInstanceOf(VoiceLoadFailedError);
    expect((err as VoiceLoadFailedError).characterNames).toEqual(['Storyteller']);
    expect(onRecoverRecycle).not.toHaveBeenCalled();
    expect(synthesize).toHaveBeenCalledTimes(1);
  });
});

describe('srv-43 — toVoiceLike carries voiceUuid (blocker fix)', () => {
  it('toVoiceLike carries voiceUuid so generation resolves qwen-<uuid>', () => {
    const c = { id: 'wren', voiceUuid: 'V1StGXR8Z5', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
    expect(pickVoiceForEngine('qwen', toVoiceLike(c as never))).toBe('qwen-V1StGXR8Z5');
  });
});

describe('fs-56 — per-character 1.7B Quality-tier model key routing', () => {
  /* When a Qwen character carries ttsModelKey:'qwen3-tts-1.7b', synthesiseChapter
     must forward modelKey:'qwen3-tts-1.7b' to the provider so the sidecar routes
     to the 1.7B-Base model instead of the 0.6B default. */
  it('routes a Qwen character with ttsModelKey qwen3-tts-1.7b through the 1.7B model key', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        ttsEngine: 'qwen',
        ttsModelKey: 'qwen3-tts-1.7b',
        overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
      },
    ];
    const calls: Array<{ modelKey: string }> = [];
    const provider: TtsProvider = {
      async synthesize(input) {
        calls.push({ modelKey: input.modelKey });
        return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };

    await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'A line.')],
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].modelKey).toBe('qwen3-tts-1.7b');
  });

  /* side-11 follow-up: a per-regenerate/run override at 1.7B must never be
     dragged back down to 0.6B by a character whose stored ttsModelKey is the
     lower tier (stale, or never elevated) — the field is an ELEVATE-only
     lever. Without this, choosing "Qwen3-TTS 1.7B" in the Regenerate modal
     silently did nothing for any already-cast character. */
  it('never downgrades a 1.7B run/regenerate override for a character stuck on the 0.6B tier', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        ttsEngine: 'qwen',
        ttsModelKey: 'qwen3-tts-0.6b',
        overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
      },
    ];
    const calls: Array<{ modelKey: string }> = [];
    const provider: TtsProvider = {
      async synthesize(input) {
        calls.push({ modelKey: input.modelKey });
        return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };

    await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'A line.')],
      cast,
      provider,
      modelKey: 'qwen3-tts-1.7b',
      engine: 'qwen',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].modelKey).toBe('qwen3-tts-1.7b');
  });

  /* Same elevate-only guarantee, but through the CROSS-engine routeFor branch
     (resolveForEngine) — the character's own ttsEngine differs from the run's
     default engine (Kokoro narrator, Qwen side character), which resolveGroup
     routes via `resolveForEngine` instead of the top-level `modelKey`/`provider`.
     Both branches must apply the same never-downgrade rule (workflow-review
     finding: they were previously covered by only one of the two branches). */
  it('never downgrades a 1.7B override for a stale-0.6B character on the resolveForEngine (cross-engine) path', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'sidekick',
        name: 'Sidekick',
        ttsEngine: 'qwen',
        ttsModelKey: 'qwen3-tts-0.6b',
        overrideTtsVoices: { qwen: { name: 'qwen-sidekick' } },
      },
    ];
    const calls: Array<{ modelKey: string }> = [];
    const qwenProvider: TtsProvider = {
      async synthesize(input) {
        calls.push({ modelKey: input.modelKey });
        return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };
    const kokoroProvider: TtsProvider = {
      async synthesize() {
        throw new Error('kokoro should not be called in this test');
      },
    };

    await synthesiseChapter({
      sentences: [sentence(1, 'sidekick', 'A line.')],
      cast,
      provider: kokoroProvider,
      modelKey: 'kokoro-v1',
      engine: 'kokoro',
      resolveForEngine: (e) =>
        e === 'qwen'
          ? { provider: qwenProvider, modelKey: 'qwen3-tts-1.7b' }
          : { provider: kokoroProvider, modelKey: 'kokoro-v1' },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].modelKey).toBe('qwen3-tts-1.7b');
  });

  it('routes a Qwen character without ttsModelKey through the default 0.6B model key', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
      },
    ];
    const calls: Array<{ modelKey: string }> = [];
    const provider: TtsProvider = {
      async synthesize(input) {
        calls.push({ modelKey: input.modelKey });
        return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };

    await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'A line.')],
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].modelKey).toBe('qwen3-tts-0.6b');
  });

  it('does not affect non-Qwen characters — ttsModelKey on a Kokoro character is ignored', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        // ttsModelKey set but engine resolves to kokoro (no ttsEngine override)
        ttsModelKey: 'qwen3-tts-1.7b',
      },
    ];
    const calls: Array<{ modelKey: string }> = [];
    const provider: TtsProvider = {
      async synthesize(input) {
        calls.push({ modelKey: input.modelKey });
        return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };

    await synthesiseChapter({
      sentences: [sentence(1, 'narrator', 'A line.')],
      cast,
      provider,
      modelKey: 'kokoro-v1',
      engine: 'kokoro',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].modelKey).toBe('kokoro-v1');
  });
});

/* Module-level batch-provider factory used by fs-57 C1 and Task 3 (1.7B implies
   prosody) tests. Captures both single and batch calls for assertion. */
function makeLiveInstructBatchProvider(): TtsProvider & {
  batchCalls: SynthesizeBatchInput[];
  singleCalls: SynthesizeInput[];
} {
  const batchCalls: SynthesizeBatchInput[] = [];
  const singleCalls: SynthesizeInput[] = [];
  return {
    batchCalls,
    singleCalls,
    async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
      singleCalls.push(input);
      return { pcm: Buffer.alloc(input.text.length * 2), sampleRate: 24000, mimeType: 'audio/pcm' };
    },
    async synthesizeBatch(input: SynthesizeBatchInput): Promise<SynthesizeBatchOutput> {
      batchCalls.push(input);
      return {
        pcms: input.items.map((it) => Buffer.alloc(it.text.length * 2)),
        sampleRate: 24000,
      };
    },
  };
}

/* ── 1.7B implies prosody: C1 — 1.7B with is17b-derived instruct gate ──
   REGRESSION LOCK: On the 1.7B tier, prosody (instruct) is derived purely
   from the resolved model key (is17b). Specifically:
     (1) the sidecar batch carries liveInstruct=true (is17b) and per-item instruct,
     (2) pickEmotionVariantVoice returns the BASE voice (no __emotion suffix) on
         the 1.7B tier — emotion travels as instruct, not as a variant voice key.
   This is a CODE-PATH / request-shape assertion (GPU-free). */
describe('1.7B implies prosody — C1 request shape', () => {
  /* A character on the 1.7B tier with a designed __angry variant. */
  const CAST_17B: CastCharacter[] = [
    {
      id: 'narrator',
      name: 'Narrator',
      ttsEngine: 'qwen',
      ttsModelKey: 'qwen3-tts-1.7b',
      overrideTtsVoices: {
        qwen: {
          name: 'qwen-narrator',
          variants: { angry: { name: 'qwen-narrator__angry' } },
        },
      },
    },
  ];

  it('sends liveInstruct=true (is17b) + per-item instruct, and uses base voice (not __emotion variant)', async () => {
    /* Sentence 1 = anchor (single, groups[0] always synthed solo for the sample-rate
       anchor). Sentences 2+3 = two angry-tagged body sentences → a size-2 batch.
       A size-1 slice routes to synthGroup (single), not synthBatch, so we need at
       least 2 batchable body groups to exercise the batch path.

       With is17b=true the C1 contract (1.7B implies prosody) requires:
         (1) batch carries liveInstruct=true (is17b) and per-item instruct phrases,
         (2) pickEmotionVariantVoice returns the BASE voice (no __emotion suffix) —
             emotion travels as an instruct phrase on the 1.7B tier. */
    const provider = makeLiveInstructBatchProvider();

    await synthesiseChapter({
      sentences: [
        // groups[0] → anchor single (no emotion).
        { id: 1, chapterId: 1, characterId: 'narrator', text: 'The opening line.' },
        // groups[1]+[2] → batched together; both angry-tagged with a designed variant.
        { id: 2, chapterId: 1, characterId: 'narrator', text: 'Stop right there.', emotion: 'angry' },
        { id: 3, chapterId: 1, characterId: 'narrator', text: 'I said stop.', emotion: 'angry' },
      ],
      cast: CAST_17B,
      provider,
      modelKey: 'qwen3-tts-1.7b',
      engine: 'qwen',
      qwenBatchSize: 8,
    });

    // Anchor was a single call (first group in Qwen batching, synthesized solo).
    expect(provider.singleCalls).toHaveLength(1);
    // The two angry body sentences batched into one call.
    expect(provider.batchCalls).toHaveLength(1);

    const batchCall = provider.batchCalls[0];
    expect(batchCall.items).toHaveLength(2);

    // (1) Batch-level flag: liveInstruct=true (is17b) — the 1.7B tier drives gain.
    expect(batchCall.liveInstruct).toBe(true);

    // (2) Per-item instruct is present — is17b=true so emotion→instruct phrase.
    for (const item of batchCall.items) {
      expect(item).toHaveProperty('instruct');
    }

    // (3) Voice selection: 1.7B uses BASE voice (no __emotion variant suffix);
    //     emotion is carried as instruct, not as a variant voice key.
    for (const item of batchCall.items) {
      expect(item.voiceName).toBe('qwen-narrator'); // base, NOT qwen-narrator__angry
    }

    // (4) The 1.7B modelKey reaches the batch call — the tier override is wired.
    expect(batchCall.modelKey).toBe('qwen3-tts-1.7b');
  });
});

/* fs-58 (#1041) — per-group instructHash stamp on the qwen-1.7b tier.
   The stamp lets the frontend flag a chapter whose per-line instruct was
   edited after it rendered (the instruct sibling of #1105's textHash), but only
   where the instruct actually shaped the audio: an explicit instruct rendered on
   a 1.7b group. Everything else (0.6B tier, emotion-only, or a 1.7b group that
   fell back to Kokoro) is correctly un-stamped. */
describe('synthesiseChapter — instructHash stamp (fs-58 #1041)', () => {
  /* A 1.7b Qwen cast with a designed voice, so the only way to force a Kokoro
     fallback (test iv) is qwenUnavailable, not a missing voice. */
  const INSTRUCT_17B_CAST: CastCharacter[] = [
    {
      id: 'narrator',
      name: 'Narrator',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
      ttsModelKey: 'qwen3-tts-1.7b',
    },
  ];

  const instructLine = (id: number, text: string, instruct: string): SentenceOutput => ({
    id,
    chapterId: 1,
    characterId: 'narrator',
    text,
    instruct,
  });

  // Helper: synthesise sentences using the given cast. Run modelKey defaults to
  // 1.7B but can be overridden — required when testing a 0.6B cast where the
  // per-character route must also resolve to 0.6B.
  const runInstruct = (
    sentences: SentenceOutput[],
    cast = INSTRUCT_17B_CAST,
    runModelKey: 'qwen3-tts-1.7b' | 'qwen3-tts-0.6b' = 'qwen3-tts-1.7b',
  ) =>
    synthesiseChapter({
      sentences,
      cast,
      provider: makeProvider(),
      modelKey: runModelKey,
      engine: 'qwen',
    });

  it('stamps instructHash for a 1.7b group with an explicit instruct', async () => {
    const res = await runInstruct(
      [instructLine(1, 'She closed her eyes.', 'a tired sigh')],
    );
    expect(res.segments.find((s) => s.sentenceIds?.includes(1))?.instructHash).toBe(
      textHashForStale('a tired sigh'),
    );
  });

  it('omits instructHash for a 0.6B group (tier gate, not liveInstruct)', async () => {
    const cast06b: CastCharacter[] = [{
      id: 'narrator',
      name: 'Narrator',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
      /* no ttsModelKey → 0.6B default */
    }];
    const res = await runInstruct(
      [instructLine(1, 'She closed her eyes.', 'a tired sigh')],
      cast06b,
      'qwen3-tts-0.6b', // run at 0.6B so per-character route resolves is17b=false
    );
    expect(res.segments.find((s) => s.sentenceIds?.includes(1))?.instructHash).toBeUndefined();
  });

  it('omits instructHash for an emotion-only group (no explicit instruct)', async () => {
    const res = await runInstruct(
      // emotion set, but NO explicit instruct → must not stamp (and must not crash
      // on textHashForStale(undefined)).
      [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'x', emotion: 'sad' }],
    );
    expect(res.segments.find((s) => s.sentenceIds?.includes(1))?.instructHash).toBeUndefined();
  });

  /* The mixed-engine case (round-2): a Qwen-1.7b group that FELL BACK to Kokoro
     must NOT be stamped — its audio ignored the instruct. The fallback is driven
     by a real route rewrite (qwenUnavailable + resolveForEngine), NOT a throwing
     provider, so resolveGroup().route.modelKey is the Kokoro key post-fallback. */
  function multiEngine() {
    const qwen = makeProvider();
    const kokoro = makeProvider();
    const resolveForEngine = (e: string) =>
      e === 'kokoro'
        ? { provider: kokoro, modelKey: 'kokoro-v1' as const }
        : { provider: qwen, modelKey: 'qwen3-tts-1.7b' as const };
    return { qwen, kokoro, resolveForEngine };
  }

  it('omits instructHash for a 1.7b group that fell back to Kokoro', async () => {
    const { qwen, kokoro, resolveForEngine } = multiEngine();
    const res = await synthesiseChapter({
      sentences: [instructLine(1, 'She closed her eyes.', 'a tired sigh')],
      cast: INSTRUCT_17B_CAST,
      provider: qwen,
      modelKey: 'qwen3-tts-1.7b',
      engine: 'qwen',
      resolveForEngine,
      qwenUnavailable: true, // forces the designed 1.7b voice to fall back to Kokoro
    });

    // Prove the fallback is REAL, not a vacuous pass: the Qwen provider was never
    // asked, Kokoro rendered the line, and the segment is flagged as a fallback.
    expect(qwen.calls).toHaveLength(0);
    expect(kokoro.calls).toHaveLength(1);
    const seg = res.segments.find((s) => s.sentenceIds?.includes(1));
    expect(seg?.renderedFallbackEngine).toBe('kokoro');
    // post-fallback route.modelKey is kokoro-v1 ≠ 'qwen3-tts-1.7b' → un-stamped.
    expect(seg?.instructHash).toBeUndefined();
  });
});

/* 1.7B implies prosody — Task 3: derive is17b in resolveGroup; no liveInstruct option.
   Uses the real batch harness (makeLiveInstructBatchProvider) to assert the batch
   call shape when per-cast ttsModelKey drives the tier. */
describe('synthesiseChapter — 1.7B implies prosody (is17b derives from ttsModelKey)', () => {
  it('a 1.7B group gets an instruct phrase (no liveInstruct option exists)', async () => {
    const provider = makeLiveInstructBatchProvider();
    await synthesiseChapter({
      sentences: [
        { id: 1, chapterId: 1, characterId: 'narrator', text: 'Anchor line.' },        // anchor → solo
        { id: 2, chapterId: 1, characterId: 'narrator', text: 'Stop.', emotion: 'angry' },
        { id: 3, chapterId: 1, characterId: 'narrator', text: 'Now.', emotion: 'angry' },
      ],
      cast: [{ id: 'narrator', ttsModelKey: 'qwen3-tts-1.7b', overrideTtsVoices: { qwen: { name: 'wren' } } }],
      provider, modelKey: 'qwen3-tts-0.6b', engine: 'qwen', qwenBatchSize: 8,
    });
    expect(provider.batchCalls[0].items[0].instruct).toBeTruthy();
  });

  it('a 0.6B group gets no instruct phrase', async () => {
    const provider = makeLiveInstructBatchProvider();
    await synthesiseChapter({
      sentences: [
        { id: 1, chapterId: 1, characterId: 'n', text: 'Anchor.' },
        { id: 2, chapterId: 1, characterId: 'n', text: 'Stop.', emotion: 'angry' },
        { id: 3, chapterId: 1, characterId: 'n', text: 'Now.', emotion: 'angry' },
      ],
      cast: [{ id: 'n', overrideTtsVoices: { qwen: { name: 'wren' } } }],
      provider, modelKey: 'qwen3-tts-0.6b', engine: 'qwen', qwenBatchSize: 8,
    });
    expect(provider.batchCalls[0].items[0].instruct).toBeUndefined();
  });

  it('a 1.7B group with a designed emotion variant routes emotion via instruct, not the __emotion voice', async () => {
    const provider = makeLiveInstructBatchProvider();
    await synthesiseChapter({
      sentences: [
        { id: 1, chapterId: 1, characterId: 'n', text: 'Anchor.' },
        { id: 2, chapterId: 1, characterId: 'n', text: 'Stop.', emotion: 'angry' },
        { id: 3, chapterId: 1, characterId: 'n', text: 'Now.', emotion: 'angry' },
      ],
      cast: [{ id: 'n', ttsModelKey: 'qwen3-tts-1.7b',
               overrideTtsVoices: { qwen: { name: 'wren', variants: { angry: { name: 'wren__angry' } } } } }],
      provider, modelKey: 'qwen3-tts-0.6b', engine: 'qwen', qwenBatchSize: 8,
    });
    // Qwen storage key for character id 'n' with no voiceUuid/voiceId = qwen-n
    expect(provider.batchCalls[0].items[0].voiceName).toBe('qwen-n'); // base, not qwen-n__angry
    expect(provider.batchCalls[0].items[0].instruct).toBeTruthy();
  });

  /* M1 (#1972 follow-up) — on the 0.6B tier (no liveInstruct), the emotion
     DOES travel as a `__<emotion>` voice suffix (unlike the 1.7B case just
     above). The provider must still hear the exact suffixed voice, but the
     segment's OWN `baseVoiceName` must strip it — that's the field
     finalize-chapter-write.ts collects into the per-character snapshot, so a
     character whose last segment happens to be this tagged quote doesn't get
     `qwen-n__angry` stamped as its resolved voice. */
  it('#1972 M1 — a 0.6B group with a designed emotion variant sends the SUFFIXED voice to the provider but stamps baseVoiceName WITHOUT it', async () => {
    const provider = makeLiveInstructBatchProvider();
    // Same 3-sentence shape as the 1.7B sibling test above (anchor + two
    // same-emotion lines) — the anchor synthesises solo, so the batch
    // (`batchCalls[0]`) is the two emotion-tagged lines.
    const res = await synthesiseChapter({
      sentences: [
        { id: 1, chapterId: 1, characterId: 'n', text: 'Anchor.' },
        { id: 2, chapterId: 1, characterId: 'n', text: 'Stop.', emotion: 'angry' },
        { id: 3, chapterId: 1, characterId: 'n', text: 'Now.', emotion: 'angry' },
      ],
      cast: [{ id: 'n', overrideTtsVoices: { qwen: { name: 'wren', variants: { angry: { name: 'wren__angry' } } } } }],
      provider, modelKey: 'qwen3-tts-0.6b', engine: 'qwen', qwenBatchSize: 8,
    });
    // Sent to the provider WITH the suffix — the sidecar must hear the variant.
    expect(provider.batchCalls[0].items[0].voiceName).toBe('qwen-n__angry');
    const seg = res.segments.find((s) => s.sentenceIds?.includes(2));
    expect(seg?.voiceName).toBe('qwen-n__angry');
    // The character-snapshot-facing field strips the suffix.
    expect(seg?.baseVoiceName).toBe('qwen-n');
  });
});

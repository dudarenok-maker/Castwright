/* ASR content-QA pass wiring inside synthesiseChapter (srv-31).
   Uses a fake provider (constant PCM) and an INJECTED transcribeFn (so no
   sidecar) whose verdict is driven by a per-call queue of transcripts. Pins:
     - a `drift` verdict re-records and keeps the better take,
     - persistent drift after the retry budget → asrSuspect, ship best take,
     - a clean transcript → no re-record, asr verdict ok,
     - `inconclusive` (untrusted transcript) → no re-record,
     - sampleEvery strides the pass. */

import { describe, it, expect, vi } from 'vitest';
import { synthesiseChapter, type CastCharacter } from './synthesise-chapter.js';
import type { SentenceOutput } from '../handoff/schemas.js';
import type {
  SynthesizeInput,
  SynthesizeOutput,
  SynthesizeBatchInput,
  SynthesizeBatchOutput,
  TtsProvider,
} from './index.js';
import type { TranscribeResult } from './transcribe-client.js';
import { expectedSpeechSec } from './expected-speech.js';
import { DEFAULT_SEGMENT_QA_THRESHOLDS } from './segment-qa.js';

const TEXT = 'The quick brown fox jumped over the lazy dog in the moonlit yard.';
const CLEAN = { language: 'en', avgLogprob: -0.2, noSpeechProb: 0.02, compressionRatio: 1.3, words: null };

function makeProvider(): TtsProvider & { calls: SynthesizeInput[] } {
  const calls: SynthesizeInput[] = [];
  return {
    calls,
    async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
      calls.push(input);
      return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
    },
  };
}

/* transcribeFn that returns the next transcript from a queue, repeating the
   last entry once drained. Records how many times it was called. */
function makeTranscriber(transcripts: string[]) {
  const state = { calls: 0 };
  const fn = async (): Promise<TranscribeResult> => {
    const text = transcripts[Math.min(state.calls, transcripts.length - 1)];
    state.calls += 1;
    return { text, ...CLEAN };
  };
  return { fn, state };
}

const cast: CastCharacter[] = [{ id: 'narrator', name: 'Narrator' }];
function sentence(id: number, text = TEXT): SentenceOutput {
  return { id, chapterId: 1, characterId: 'narrator', text };
}

describe('synthesiseChapter ASR content-QA pass', () => {
  it('re-records a drift segment and keeps the clean retake', async () => {
    const provider = makeProvider();
    // Take 1 transcribes wrong; the re-record transcribes correctly.
    const { fn, state } = makeTranscriber(['totally unrelated nonsense words appear here instead now', TEXT]);
    const res = await synthesiseChapter({
      sentences: [sentence(1)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      asr: { maxRerecords: 2, transcribeFn: fn },
    });
    // 1 pool synth + 1 re-record.
    expect(provider.calls).toHaveLength(2);
    // 1 initial verify + 1 verify of the retake.
    expect(state.calls).toBe(2);
    const seg = res.segments.find((s) => s.kind !== 'title');
    expect(seg?.asr?.verdict).toBe('ok');
    expect(seg?.asrSuspect).toBeUndefined();
    expect(seg?.asrRetries).toBe(1);
  });

  it('flags asrSuspect and ships the best take when drift persists', async () => {
    const provider = makeProvider();
    const { fn } = makeTranscriber(['always the wrong words spoken aloud across this line']);
    const res = await synthesiseChapter({
      sentences: [sentence(1)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      asr: { maxRerecords: 1, transcribeFn: fn },
    });
    // 1 pool synth + 1 re-record (budget 1), still drift.
    expect(provider.calls).toHaveLength(2);
    const seg = res.segments.find((s) => s.kind !== 'title');
    expect(seg?.asr?.verdict).toBe('drift');
    expect(seg?.asrSuspect).toBe(true);
  });

  it('does not re-record a clean segment', async () => {
    const provider = makeProvider();
    const { fn } = makeTranscriber([TEXT]);
    const res = await synthesiseChapter({
      sentences: [sentence(1)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      asr: { maxRerecords: 2, transcribeFn: fn },
    });
    expect(provider.calls).toHaveLength(1);
    expect(res.segments.find((s) => s.kind !== 'title')?.asr?.verdict).toBe('ok');
  });

  it('does not re-record an inconclusive (untrusted transcript) segment', async () => {
    const provider = makeProvider();
    let calls = 0;
    const fn = async (): Promise<TranscribeResult> => {
      calls += 1;
      return { text: 'mumble', language: 'en', avgLogprob: -2.0, noSpeechProb: 0.02, compressionRatio: 1.3, words: null };
    };
    const res = await synthesiseChapter({
      sentences: [sentence(1)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      asr: { maxRerecords: 2, transcribeFn: fn },
    });
    expect(provider.calls).toHaveLength(1); // no re-record
    expect(calls).toBe(1);
    expect(res.segments.find((s) => s.kind !== 'title')?.asr?.verdict).toBe('inconclusive');
  });

  it('strides the pass with sampleEvery', async () => {
    const provider = makeProvider();
    const { fn, state } = makeTranscriber([TEXT]);
    await synthesiseChapter({
      sentences: [sentence(1), sentence(2), sentence(3), sentence(4)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      asr: { maxRerecords: 0, sampleEvery: 2, transcribeFn: fn },
    });
    // 4 sentences, stride 2 → only sentences 0 and 2 transcribed.
    expect(state.calls).toBe(2);
  });

  it('fires onProgress once per sampled group, including ok verdicts', async () => {
    const provider = makeProvider();
    const { fn } = makeTranscriber([TEXT]); // always clean → all ok, no re-record
    const calls: Array<{ verified: number; total: number }> = [];
    const res = await synthesiseChapter({
      sentences: [sentence(1), sentence(2), sentence(3)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      asr: { maxRerecords: 0, transcribeFn: fn, onProgress: (e) => calls.push(e) },
    });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual({ verified: 0, total: 3 });
    expect(calls[2]).toEqual({ verified: 2, total: 3 });
    // All clean → no re-records → one pool synth per sentence.
    expect(provider.calls).toHaveLength(3);
    // Sanity: every body segment verified ok.
    for (const seg of res.segments.filter((s) => s.kind !== 'title')) {
      expect(seg.asr?.verdict).toBe('ok');
    }
  });

  it('strides onProgress with sampleEvery', async () => {
    const provider = makeProvider();
    const { fn } = makeTranscriber([TEXT]);
    const calls: Array<{ verified: number; total: number }> = [];
    await synthesiseChapter({
      sentences: [sentence(1), sentence(2), sentence(3), sentence(4)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      asr: { maxRerecords: 0, sampleEvery: 2, transcribeFn: fn, onProgress: (e) => calls.push(e) },
    });
    // 4 groups, stride 2 → groups 0 and 2 sampled → 2 onProgress calls.
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.total)).toEqual([2, 2]);
    expect(calls.map((c) => c.verified)).toEqual([0, 1]);
  });

  it('quarantines a calibration-bleed segment instead of shipping the pangram (#1083)', async () => {
    const provider = makeProvider();
    // A runaway clone bled its ICL ref_text (the calibration pangram) into the
    // audio. The narration line is ordinary, but every take transcribes as the
    // pangram → drift that never recovers → must be quarantined, not shipped.
    const NARRATION = 'Sophie hurried down the long museum hallway toward the exit.';
    const PANGRAM =
      'The quick brown fox jumps over the lazy dog, and she wondered what tomorrow would bring.';
    const { fn } = makeTranscriber([PANGRAM]);
    const res = await synthesiseChapter({
      sentences: [sentence(1, NARRATION)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      asr: { maxRerecords: 1, transcribeFn: fn },
    });
    // Re-recorded up to budget (initial + 1) before quarantining.
    expect(provider.calls).toHaveLength(2);
    const seg = res.segments.find((s) => s.kind !== 'title');
    expect(seg?.quarantined).toBe(true);
    expect(seg?.suspect).toBe(true);
    // The bleeding take is NOT shipped — replaced with silence (a distinct,
    // non-trivial length vs the 2-byte stub the provider returns).
    expect(seg!.endSec - seg!.startSec).toBeGreaterThan(0.2);
    // Forensics retained for the QA report.
    expect(seg?.asr?.transcript).toContain('quick brown fox');
  });

  it('does not quarantine when the manuscript legitimately quotes the pangram', async () => {
    const provider = makeProvider();
    // Both the line AND the transcript are the pangram → faithful render, ship it.
    const PANGRAM =
      'The quick brown fox jumps over the lazy dog, and she wondered what tomorrow would bring.';
    const { fn } = makeTranscriber([PANGRAM]);
    const res = await synthesiseChapter({
      sentences: [sentence(1, PANGRAM)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      asr: { maxRerecords: 1, transcribeFn: fn },
    });
    const seg = res.segments.find((s) => s.kind !== 'title');
    expect(seg?.quarantined).toBeUndefined();
    expect(seg?.asr?.verdict).toBe('ok');
  });

  it('fs-53: a faithful render of an expanded number is ok, not drift (ASR-QA alignment)', async () => {
    /* The sentence carries "$1,200"; fs-53 synthesises it as "one thousand two
       hundred dollars", and Whisper transcribes that spoken form. Without the
       ASR-QA alignment (expected text normalised with the book langCode) the
       gate would WER the transcript against the raw "$1,200" and false-flag a
       perfect render as drift. With it, expected == spoken → verdict ok. */
    const provider = makeProvider();
    const SENTENCE = 'He paid $1,200 for the rare old book.';
    const SPOKEN = 'He paid one thousand two hundred dollars for the rare old book.';
    const { fn } = makeTranscriber([SPOKEN]);
    const res = await synthesiseChapter({
      sentences: [sentence(1, SENTENCE)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      bookLanguage: 'en',
      asr: { maxRerecords: 2, transcribeFn: fn },
    });
    // No re-record — the take is faithful once the expected text is aligned.
    expect(provider.calls).toHaveLength(1);
    const seg = res.segments.find((s) => s.kind !== 'title');
    expect(seg?.asr?.verdict).toBe('ok');
    expect(seg?.asrSuspect).toBeUndefined();
  });

  it('is a no-op when asr is absent (byte-identical to today)', async () => {
    const provider = makeProvider();
    const res = await synthesiseChapter({
      sentences: [sentence(1)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
    });
    expect(res.segments.find((s) => s.kind !== 'title')?.asr).toBeUndefined();
  });

  it('a hung ASR verify() call times out and is retried via onRecoverRecycle, instead of hanging forever', async () => {
    const provider = makeProvider();
    // transcribeFn never resolves — simulates the 2026-07-03 wedged-sidecar
    // incident (a worker thread stuck mid-transcribe).
    const hangingTranscribe = (): Promise<TranscribeResult> => new Promise(() => {});
    const onRecoverRecycle = vi.fn(async () => {});

    const err = await synthesiseChapter({
      sentences: [sentence(1)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      callTimeoutMs: 40,
      asr: { maxRerecords: 0, transcribeFn: hangingTranscribe },
      onRecoverRecycle,
      maxRecycleRecoveries: 2,
    }).then(
      () => undefined,
      (e: unknown) => e,
    );

    // Exhausts the shared recovery budget (2) since the transcribe call keeps
    // hanging on every retry — same shape as a hung synth call.
    expect(onRecoverRecycle).toHaveBeenCalledTimes(2);
    expect(err).toMatchObject({ name: 'RecycleStormError' });
  }, 15_000);

  it('a normal in-budget ASR call is unaffected by the timeout wrap', async () => {
    const provider = makeProvider();
    const { fn } = makeTranscriber([TEXT]);
    const res = await synthesiseChapter({
      sentences: [sentence(1)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      callTimeoutMs: 50_000,
      asr: { maxRerecords: 2, transcribeFn: fn },
    });
    expect(res.segments.find((s) => s.kind !== 'title')?.asr?.verdict).toBe('ok');
  });

  it('#2011: a transcribe rejection is logged and skipped, not fatal to the chapter', async () => {
    // Mirrors the sidecar-side failure the issue traces (main.py's
    // WhisperModel(...) raising on an unresolvable ASR_MODEL -> /transcribe
    // 500 -> transcribe-client.ts throws) without needing a real sidecar:
    // an injected transcribeFn that rejects outright, exactly what
    // verifySegmentTranscript would surface from transcribeSegment.
    const provider = makeProvider();
    const failingTranscribe = async (): Promise<TranscribeResult> => {
      throw new Error('TTS sidecar /transcribe returned 500: unresolvable ASR_MODEL repo');
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const res = await synthesiseChapter({
        sentences: [sentence(1), sentence(2)],
        cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        asr: { maxRerecords: 2, transcribeFn: failingTranscribe },
      });

      // Non-fatal: the chapter completes with real audio for both sentences,
      // it does not abort mid-render.
      expect(res.pcm.length).toBeGreaterThan(0);
      const bodySegments = res.segments.filter((s) => s.kind !== 'title');
      expect(bodySegments).toHaveLength(2);
      // The QA verdict comes out "unavailable" — the segment's `asr` field is
      // undefined, the same shape a chapter synthesised without ASR produces
      // (see the 'is a no-op when asr is absent' test above) — not a fatal
      // rejection out of synthesiseChapter.
      for (const seg of bodySegments) {
        expect(seg.asr).toBeUndefined();
        expect(seg.asrSuspect).toBeUndefined();
      }
      // Matches the SPK embed pass's documented behaviour: logged, not silent.
      // (R2 review fix — the warning now names the specific failing group,
      // narrowed from a whole-pass-level message.)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('ASR verify failed for group'),
      );
    } finally {
      // F5 review fix (PR #2126) — moved into `finally` so an assertion
      // failure above can't leave `console.warn` mocked for the rest of the
      // file (it previously ran only on the success path).
      warnSpy.mockRestore();
    }
  });

  /* #2131 — the real sidecar error shape, with the recycle handler the
     generation route always supplies. `transient` decides the outcome. */
  function renderWithLoadFailure(transient: boolean) {
    const state = { transcribeCalls: 0 };
    const transcribeFn = async (): Promise<TranscribeResult> => {
      state.transcribeCalls += 1;
      throw Object.assign(
        new Error('TTS sidecar /transcribe returned 500: {"detail":"Internal error.","asrLoadFailed":true}'),
        { transient, code: 'asr-model-load-failed' },
      );
    };
    const onRecoverRecycle = vi.fn(async () => {});
    const run = (count: number) =>
      synthesiseChapter({
        sentences: Array.from({ length: count }, (_, i) => sentence(i + 1)),
        cast,
        provider: makeProvider(),
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        asr: { maxRerecords: 2, transcribeFn },
        onRecoverRecycle,
        maxRecycleRecoveries: 2,
      });
    return { run, state, onRecoverRecycle };
  }

  it('#2131: a load-failure rejection with a recycle handler completes the chapter', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const two = renderWithLoadFailure(false);
      const res = await two.run(2);
      const bodySegments = res.segments.filter((s) => s.kind !== 'title');
      expect(bodySegments).toHaveLength(2);
      for (const seg of bodySegments) expect(seg.asr).toBeUndefined();
      expect(two.onRecoverRecycle).not.toHaveBeenCalled();

      const four = renderWithLoadFailure(false);
      await four.run(4);
      expect(four.state.transcribeCalls).toBe(3);
      expect(four.onRecoverRecycle).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('#2131: contrast — the same rejection marked transient ends in a recycle storm', async () => {
    const { run, onRecoverRecycle } = renderWithLoadFailure(true);
    await expect(run(2)).rejects.toMatchObject({ name: 'RecycleStormError' });
    expect(onRecoverRecycle).toHaveBeenCalledTimes(2);
  });

  it('R1: a sibling group verify failure cannot make a group ship a take that disagrees with its stamped verdict', async () => {
    // Independent review finding (R1, PR #2126): the round-based re-record
    // loop used to defer `results[group.index] = best.get(...)` to a single
    // pass run AFTER every group in the round finished. That was safe pre-
    // #2011 (any throw killed the whole chapter before the deferred pass
    // ever ran), but #2011's narrower catch let the loop carry on past a
    // failed verify for ONE group while a SIBLING group in the same round
    // had already been committed to `segmentAsrByIndex` — with the commit
    // to `results[]` still pending. This proves that can no longer happen:
    // group A (index 0) improves in round 1 and must ship the FRESH,
    // verified-ok take; group B (index 1)'s round-1 verify THROWS, and B
    // must ship its original seed take (still stamped `drift`, from the
    // seed verify) — never the fresh-but-unverified round-1 retake, and
    // never a mismatch between B's shipped bytes and B's stamped verdict.
    //
    // Each synth call returns a 2-byte PCM buffer carrying its own call
    // index as a marker (`Buffer.alloc(2)` with the index written in), and
    // transcribeFn keys its behaviour off THAT marker (not call order),
    // so the assertions below can identify exactly which take shipped.
    //   idx 0 = A's pool/seed synth   -> seed verify: WRONG text -> drift
    //   idx 1 = B's pool/seed synth   -> seed verify: WRONG text -> drift
    //   idx 2 = A's round-1 re-synth  -> re-verify: CORRECT text -> ok (ships)
    //   idx 3 = B's round-1 re-synth  -> re-verify: THROWS (never ships)
    const calls: SynthesizeInput[] = [];
    const provider: TtsProvider = {
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        const idx = calls.length;
        calls.push(input);
        const buf = Buffer.alloc(2);
        buf.writeUInt16LE(idx, 0);
        return { pcm: buf, sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };
    const A_TEXT = 'Alpha spoke first in the quiet hall.';
    const B_TEXT = 'Beta answered from the far corner.';
    const WRONG = 'totally unrelated nonsense words appear here instead now';
    const transcribeFn = async (pcm: Buffer): Promise<TranscribeResult> => {
      const idx = pcm.readUInt16LE(0);
      if (idx === 0 || idx === 1) return { text: WRONG, ...CLEAN }; // both seeds drift
      if (idx === 2) return { text: A_TEXT, ...CLEAN }; // A's re-record verifies clean
      if (idx === 3) throw new Error('TTS sidecar /transcribe returned 500: simulated'); // B's re-record verify fails
      throw new Error(`unexpected pcm marker ${idx}`);
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const res = await synthesiseChapter({
        sentences: [sentence(1, A_TEXT), sentence(2, B_TEXT)],
        cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        // poolWidth defaults to 1 (DEFAULT_SENTENCE_CONCURRENCY) — a serial
        // walk in narrative order, which is what makes the call-index markers
        // above deterministic.
        asr: { maxRerecords: 1, transcribeFn },
      });

      // Non-fatal: the chapter completes (B's re-verify failure is logged and
      // skipped, not thrown out of synthesiseChapter).
      expect(res.pcm.length).toBeGreaterThan(0);
      expect(calls).toHaveLength(4); // A seed, B seed, A re-record, B re-record

      const segA = res.segments.find((s) => s.sentenceIds.includes(1));
      const segB = res.segments.find((s) => s.sentenceIds.includes(2));
      expect(segA).toBeDefined();
      expect(segB).toBeDefined();

      // The core R1 assertion: each group's SHIPPED PCM marker must match what
      // its OWN stamped verdict was actually computed from.
      // A: verified idx-2 as 'ok' -> idx-2 must be what shipped.
      expect(res.pcm.readUInt16LE(0)).toBe(2);
      expect(segA?.asr?.verdict).toBe('ok');
      // B: idx-3 (the round-1 retake) was NEVER successfully verified (its
      // verify threw) -> it must NOT ship. idx-1 (the seed take, stamped
      // 'drift' by the seed verify) must still be what shipped.
      expect(res.pcm.readUInt16LE(2)).toBe(1);
      expect(segB?.asr?.verdict).toBe('drift');

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('ASR verify failed for group 1'),
      );
    } finally {
      // F5 review fix (PR #2126) — moved into `finally`, same rationale as
      // the #2011 test above.
      warnSpy.mockRestore();
    }
  });

  it('F3: abandons the ASR pass after 3 consecutive verify failures instead of attempting every sampled group', async () => {
    // A non-transient failure (#2011's literal repro: a misconfigured
    // qa.asr.model) fails identically on every call. Without a guard, the
    // pass would attempt a doomed round-trip for every sampled group — for
    // an 800-sentence chapter that is 800 identical failed /transcribe calls
    // and 800 identical warn lines, where the pre-#2011 code bailed after
    // one. This pins the cheap fix: give up after 3 consecutive failures,
    // logging one summary warning instead of one per remaining group.
    const provider = makeProvider();
    let transcribeCalls = 0;
    const alwaysFailingTranscribe = async (): Promise<TranscribeResult> => {
      transcribeCalls += 1;
      throw new Error('TTS sidecar /transcribe returned 500: unresolvable ASR_MODEL repo');
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const res = await synthesiseChapter({
        sentences: [sentence(1), sentence(2), sentence(3), sentence(4), sentence(5)],
        cast,
        provider,
        modelKey: 'gemini-2.5-flash',
        engine: 'gemini',
        asr: { maxRerecords: 0, transcribeFn: alwaysFailingTranscribe },
      });

      // Still non-fatal: every sentence ships real audio.
      const bodySegments = res.segments.filter((s) => s.kind !== 'title');
      expect(bodySegments).toHaveLength(5);
      for (const seg of bodySegments) {
        expect(seg.asr).toBeUndefined();
      }

      // Only 3 doomed round-trips were attempted, not 5 — groups 4 and 5
      // never call transcribeFn at all once the pass abandons itself.
      expect(transcribeCalls).toBe(3);

      // Exactly one "abandoning" summary warning...
      const abandonWarnings = warnSpy.mock.calls.filter((c) =>
        String(c[0]).includes('abandoning the ASR content-QA pass'),
      );
      expect(abandonWarnings).toHaveLength(1);
      // ...on top of the 3 per-failure warnings — bounded at 4 total, not
      // one per sentence in the chapter.
      expect(warnSpy.mock.calls).toHaveLength(4);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

/* ASR drift re-records must flow through the SAME batched path as the initial
   synth (one `synthesizeBatch` call for the whole round) instead of one
   single `synthesize` call per drift sentence — the unbatched per-group
   re-record was the ~2x RTF regression on Qwen chapters. */
describe('synthesiseChapter ASR re-records are batched (Qwen)', () => {
  function makeQwenBatchProvider(): TtsProvider & {
    singleCalls: SynthesizeInput[];
    batchCalls: { items: SynthesizeBatchInput['items'] }[];
  } {
    const singleCalls: SynthesizeInput[] = [];
    const batchCalls: { items: SynthesizeBatchInput['items'] }[] = [];
    return {
      singleCalls,
      batchCalls,
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        singleCalls.push(input);
        return { pcm: Buffer.alloc(2), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
      async synthesizeBatch({ items }: SynthesizeBatchInput): Promise<SynthesizeBatchOutput> {
        batchCalls.push({ items });
        return { pcms: items.map(() => Buffer.alloc(2)), sampleRate: 24000 };
      },
    };
  }

  const qwenCast: CastCharacter[] = [
    { id: 'narrator', name: 'Narrator', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-narrator' } } },
  ];

  it('re-records all drift sentences in one batch, not one single call each', async () => {
    const provider = makeQwenBatchProvider();
    // Every sentence transcribes wrong → every sentence drifts → every sentence
    // is re-recorded once (maxRerecords: 1).
    const { fn } = makeTranscriber(['totally wrong unrelated words across this whole line now']);
    await synthesiseChapter({
      sentences: [sentence(1), sentence(2), sentence(3)],
      cast: qwenCast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      asr: { maxRerecords: 1, transcribeFn: fn },
    });

    // Initial dispatch: groups[0] is the up-front anchor (1 single call);
    // groups[1..2] synth in one batch. The 3 drift re-records must then go
    // through ONE more batched call — NOT three single `synthesize` calls.
    expect(provider.singleCalls).toHaveLength(1); // anchor only; zero single re-records
    expect(provider.batchCalls).toHaveLength(2); // initial body batch + one re-record batch
  });

  it('stops re-recording groups that recover — no wasted second round', async () => {
    const provider = makeQwenBatchProvider();
    // All three drift on the first verify, then transcribe clean on the retake.
    const { fn } = makeTranscriber(['wrong words one', 'wrong words two', 'wrong words three', TEXT]);
    const res = await synthesiseChapter({
      sentences: [sentence(1), sentence(2), sentence(3)],
      cast: qwenCast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenBatchSize: 8,
      asr: { maxRerecords: 2, transcribeFn: fn },
    });

    // Round 1 re-records all three (one batch) and they recover, so round 2
    // finds nothing pending and never dispatches: exactly ONE re-record batch
    // despite a budget of 2.
    expect(provider.batchCalls).toHaveLength(2); // initial body batch + one re-record round
    for (const seg of res.segments.filter((s) => s.kind !== 'title')) {
      expect(seg.asr?.verdict).toBe('ok');
      expect(seg.asrSuspect).toBeUndefined();
    }
  });
});

/* #5930 — the ASR pass installs a re-recorded take; the segment's signal-QA
   verdict (`qa` / `suspect`) must describe the INSTALLED take, not the one it
   replaced. Providers are keyed on call count; the sequence is stated per test. */
describe('synthesiseChapter ASR re-record re-runs segment QA (#5930)', () => {
  const SR = 24000;
  const DRIFT = 'totally unrelated nonsense words appear here instead now';
  // ~4.7 s for TEXT, so a tone of this length passes the duration checks.
  const SPEECH_SEC = expectedSpeechSec(TEXT);

  function tonePcm(seconds = SPEECH_SEC, amp = 0.3): Buffer {
    const n = Math.round(seconds * SR);
    const buf = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i += 1) {
      buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 200 * i) / SR) * amp * 32767), i * 2);
    }
    return buf;
  }
  const silencePcm = (seconds = SPEECH_SEC): Buffer => Buffer.alloc(Math.round(seconds * SR) * 2);

  type Take = { pcm: Buffer; decodeCapHit?: boolean };
  /** Provider returning `takes[n]` for its n-th call (last entry repeats). */
  function makeSequenceProvider(takes: Take[]): TtsProvider & { calls: SynthesizeInput[] } {
    const calls: SynthesizeInput[] = [];
    return {
      calls,
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        const take = takes[Math.min(calls.length, takes.length - 1)];
        calls.push(input);
        return {
          pcm: take.pcm,
          sampleRate: SR,
          mimeType: 'audio/pcm',
          ...(take.decodeCapHit ? { decodeCapHit: true } : {}),
        };
      },
    };
  }

  async function run(provider: TtsProvider, transcripts: string[], opts: { gate: boolean; asrBudget?: number }) {
    const { fn } = makeTranscriber(transcripts);
    const res = await synthesiseChapter({
      sentences: [sentence(1)],
      cast,
      provider,
      modelKey: 'gemini-2.5-flash',
      engine: 'gemini',
      ...(opts.gate ? { maxSegmentRerecords: 1, segmentQaThresholds: DEFAULT_SEGMENT_QA_THRESHOLDS } : {}),
      asr: { maxRerecords: opts.asrBudget ?? 1, transcribeFn: fn },
    });
    return res.segments.find((s) => s.kind !== 'title');
  }

  it('(a) a re-record that hits the decode cap is marked suspect', async () => {
    // call 1: loud ok take (drifts per ASR); call 2: loud take with the cap flag.
    const provider = makeSequenceProvider([{ pcm: tonePcm() }, { pcm: tonePcm(), decodeCapHit: true }]);
    const seg = await run(provider, [DRIFT, TEXT], { gate: true });
    expect(provider.calls).toHaveLength(2);
    expect(seg?.asr?.verdict).toBe('ok');
    expect(seg?.asrRetries).toBe(1);
    expect(seg?.decodeCapHit).toBe(true);
    expect(seg?.suspect).toBe(true);
    expect(seg?.qa?.status).toBe('suspect');
    expect(seg?.qa?.reasons.join(' ')).toMatch(/Decode cap hit/);
  });

  it('(b) a re-record that fails signal QA gets the new verdict', async () => {
    // call 1: loud ok take (drifts per ASR); call 2: near-silent, no cap flag.
    const provider = makeSequenceProvider([{ pcm: tonePcm() }, { pcm: silencePcm() }]);
    const seg = await run(provider, [DRIFT, TEXT], { gate: true });
    expect(provider.calls).toHaveLength(2);
    expect(seg?.asr?.verdict).toBe('ok');
    expect(seg?.suspect).toBe(true);
    expect(seg?.qa?.status).toBe('suspect');
    expect(seg?.qa?.reasons.join(' ')).toMatch(/Near-silent/);
  });

  it('(c) a clean re-record clears the prior flag', async () => {
    // call 1: near-silent (suspect); call 2: the signal-QA re-record, still
    // near-silent so it is not better and the segment stays suspect; call 3: the
    // ASR re-record, loud and clean.
    const provider = makeSequenceProvider([{ pcm: silencePcm() }, { pcm: silencePcm() }, { pcm: tonePcm() }]);
    const seg = await run(provider, [DRIFT, TEXT], { gate: true });
    expect(provider.calls).toHaveLength(3);
    expect(seg?.asr?.verdict).toBe('ok');
    expect(seg?.qa?.status).toBe('ok');
    expect(seg?.qa?.reasons).toEqual([]);
    expect(seg?.suspect).toBeUndefined();
  });

  it('(d) a re-record that is NOT installed leaves the verdict alone', async () => {
    // call 1: loud ok take; call 2: capped take, but persistent drift means
    // asrBetter is false so the original stays shipped.
    const provider = makeSequenceProvider([{ pcm: tonePcm() }, { pcm: tonePcm(), decodeCapHit: true }]);
    const seg = await run(provider, [DRIFT], { gate: true });
    expect(provider.calls).toHaveLength(2);
    expect(seg?.asr?.verdict).toBe('drift');
    expect(seg?.qa?.status).toBe('ok');
    expect(seg?.suspect).toBeUndefined();
    expect(seg?.decodeCapHit).toBeUndefined();
  });

  it('(e) gate off is unchanged: a capped ASR re-record installs and qa stays undefined', async () => {
    const provider = makeSequenceProvider([{ pcm: tonePcm() }, { pcm: tonePcm(), decodeCapHit: true }]);
    const seg = await run(provider, [DRIFT, TEXT], { gate: false });
    expect(provider.calls).toHaveLength(2);
    expect(seg?.asr?.verdict).toBe('ok');
    expect(seg?.decodeCapHit).toBe(true);
    expect(seg?.qa).toBeUndefined();
    expect(seg?.suspect).toBeUndefined();
  });
});

/* fs-38 Wave 3b2, Task 6 — the async cloned-voice resolver pre-pass wired
   into `synthesiseChapter`. Drives the REAL `synthesiseChapter` with a fake
   synth backend (records every call) and a fake resolver dep set (no real
   disk/sidecar), proving three invariants:

     1. fail-fast: a Broken (revoked) cloned voice aborts the WHOLE chapter
        BEFORE any synth call fires — never a silent substitution.
     2. readiness gate: a cloned voice whose character doesn't speak in this
        chapter (not in `groups`, no title beat) is never even looked at.
     3. repairable: a cloned voice with a stale/missing `.pt` but a retained
        `master.wav` re-derives once, then the chapter synthesises normally.
     4. readiness gate, orphaned-characterId narrator path (Task 6 review,
        IMPORTANT-1): the gate also catches a cloned narrator that only
        renders via the orphaned-characterId safety net (resolveGroup's
        `resolveNarratorChar()` fallback) — not just the title-beat trigger.

   See `synthesise-chapter-cloned-exemption.test.ts` for the sibling 3b1 C1
   coverage (Qwen-unavailable exemption), which this pre-pass sits in front
   of but does not replace — except that, per the Task 6 review, the pre-pass
   now fully subsumes C1 for every character `applyQwenFallback` sees (case 4
   above pins the last gap that let C1 stay reachable). */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { synthesiseChapter, type CastCharacter } from './synthesise-chapter.js';
import { UnresolvableClonedVoiceError, type ResolveChapterDeps } from './clone-voice-resolver.js';
import type { VoiceLibraryEntry } from '../workspace/voice-library.js';
import type { SentenceOutput } from '../handoff/schemas.js';
import type { SynthesizeInput, SynthesizeOutput, TtsProvider } from './index.js';
import {
  setLastKnownCoquiInstallState,
  _resetUserSettingsCache,
} from '../workspace/user-settings.js';

afterEach(() => {
  vi.restoreAllMocks();
  // fs-38 Wave 3c, Task 20 — several cases below flip the module-level coqui
  // install-state singleton (Task 19's store) so `engineUnavailableFor('coqui')`
  // reads 'ready'; reset it so that never leaks into a later test/file.
  _resetUserSettingsCache();
});

function makeProvider(): TtsProvider & { calls: SynthesizeInput[] } {
  const calls: SynthesizeInput[] = [];
  return {
    calls,
    async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
      calls.push(input);
      return { pcm: Buffer.alloc(4800, 0), sampleRate: 24000, mimeType: 'audio/pcm' };
    },
  };
}

function sentence(id: number, characterId: string): SentenceOutput {
  return { id, chapterId: 1, characterId, text: 'Hello, this is an English test sentence.' };
}

const clonedCast: CastCharacter[] = [
  {
    id: 'wren',
    name: 'Wren',
    gender: 'female',
    overrideTtsVoices: {
      qwen: { name: 'Wren (unused)', libraryUuid: 'lib-clone', provenance: 'cloned' },
    },
  },
];

function baseEntry(overrides: Partial<VoiceLibraryEntry> = {}): VoiceLibraryEntry {
  return {
    voiceUuid: 'lib-clone',
    name: 'Wren clone',
    provenance: 'cloned',
    tags: [],
    pinned: false,
    engines: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('synthesiseChapter — cloned-voice resolver pre-pass (fs-38 Wave 3b2)', () => {
  it('fail-fast: a revoked cloned voice aborts the chapter BEFORE any synth call', async () => {
    const provider = makeProvider();
    const revokedEntry = baseEntry({
      consent: {
        personName: 'Real Person',
        relationship: 'self',
        permittedUse: 'personal',
        attestedAt: '2026-01-01T00:00:00.000Z',
        attestedBy: 'Real Person',
        revokedAt: '2026-02-01T00:00:00.000Z', // revoked — must fail-fast
      },
    });
    const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-clone' ? revokedEntry : null));
    const deriveEngineArtifact = vi.fn();
    const writeEntry = vi.fn();
    const deps: Partial<ResolveChapterDeps> = {
      readEntry,
      writeEntry,
      ptExists: async () => true,
      deriveEngineArtifact: deriveEngineArtifact as unknown as ResolveChapterDeps['deriveEngineArtifact'],
    };

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'wren')],
        cast: clonedCast,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        cloneResolverDepsOverride: deps,
      }),
    ).rejects.toBeInstanceOf(UnresolvableClonedVoiceError);

    // The invariant, directly: NO synth call fired at all — no title beat,
    // no body-group synth. Placebo-proof: if the pre-pass were deleted, this
    // chapter would render normally on a stale-but-present provider call
    // count > 0 instead of rejecting.
    expect(provider.calls).toHaveLength(0);
    expect(readEntry).toHaveBeenCalledWith('lib-clone');
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
  });

  it('readiness gate: a cloned voice whose character does not speak this chapter is never resolved', async () => {
    const provider = makeProvider();
    // Cast carries the SAME revoked voice as above, but this chapter's only
    // sentence belongs to 'other', not 'wren' — and there's no title beat,
    // so 'wren' never enters the pre-pass's in-chapter set. If the readiness
    // gate were removed, this readEntry would be called and throw,
    // deterministically failing the test differently (still failing) —
    // proving the gate is load-bearing, not merely untested.
    const readEntry = vi.fn(async () => {
      throw new Error('resolver must not run for a cloned voice absent from this chapter');
    });
    const cast: CastCharacter[] = [
      ...clonedCast,
      { id: 'other', name: 'Other', gender: 'male' },
    ];

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'other')],
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      cloneResolverDepsOverride: { readEntry: readEntry as unknown as ResolveChapterDeps['readEntry'] },
    });

    expect(readEntry).not.toHaveBeenCalled();
    expect(provider.calls.length).toBeGreaterThan(0); // the chapter rendered normally
    expect(result.segments.length).toBeGreaterThan(0);
  });

  it('repairable: a cloned voice with a missing .pt but a retained master.wav re-derives once, then renders', async () => {
    const provider = makeProvider();
    const repairableEntry = baseEntry({
      master: {
        clipFile: 'master.wav',
        sampleRate: 24000,
        durationSeconds: 8,
        transcript: 'A retained reference clip.',
        transcriptSource: 'whisper',
        captureMethod: 'upload',
      },
    });
    const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-clone' ? repairableEntry : null));
    const writeEntry = vi.fn(async (_entry: VoiceLibraryEntry) => {});
    const readMasterPcm = vi.fn(async (_uuid: string, _entry: VoiceLibraryEntry) => ({
      pcm: Buffer.alloc(1000),
      sampleRate: 24000,
      refText: 'A retained reference clip.',
    }));
    const deriveEngineArtifact = vi.fn(async (..._args: unknown[]) => ({
      previewPcm: Buffer.alloc(10),
      sampleRate: 24000,
      baseModel: 'qwen3-tts-0.6b',
    }));

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'wren')],
      cast: clonedCast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      cloneResolverDepsOverride: {
        readEntry,
        writeEntry,
        ptExists: async () => false, // missing — triggers repairable, not healthy
        readMasterPcm,
        deriveEngineArtifact: deriveEngineArtifact as unknown as ResolveChapterDeps['deriveEngineArtifact'],
        currentArtifactVersion: () => 'qwen3-tts-0.6b',
      },
    });

    expect(deriveEngineArtifact).toHaveBeenCalledTimes(1);
    expect(readMasterPcm).toHaveBeenCalledWith('lib-clone', repairableEntry);
    expect(writeEntry).toHaveBeenCalledTimes(1);
    const written = writeEntry.mock.calls[0][0] as VoiceLibraryEntry;
    expect(written.engines.qwen?.status).toBe('ready');
    expect(provider.calls.length).toBeGreaterThan(0); // then the chapter synthesises normally
    expect(result.segments.length).toBeGreaterThan(0);
  });

  /* #1813 heartbeat — mirrors the GPU-FIFO false-stall guard's own
     re-fire-on-interval test (describe block below, onGroupStart): a derive
     can pull the VoiceDesign model in cold, which can exceed the client's
     30 s stall threshold, so the LAST onVoicePrepare payload must keep
     re-firing on the groupHeartbeatMs cadence while the derive is pending —
     never the group-heartbeat's own onGroupStart channel, which hasn't
     started yet (the resolver pre-pass runs before any group synth). */
  it('re-fires the last onVoicePrepare payload on the groupHeartbeatMs cadence while a repair derive is pending', async () => {
    vi.useFakeTimers();
    try {
      const provider = makeProvider();
      const repairableEntry = baseEntry({
        master: {
          clipFile: 'master.wav',
          sampleRate: 24000,
          durationSeconds: 8,
          transcript: 'A retained reference clip.',
          transcriptSource: 'whisper',
          captureMethod: 'upload',
        },
      });
      const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-clone' ? repairableEntry : null));
      const writeEntry = vi.fn(async (_entry: VoiceLibraryEntry) => {});
      const readMasterPcm = vi.fn(async (_uuid: string, _entry: VoiceLibraryEntry) => ({
        pcm: Buffer.alloc(1000),
        sampleRate: 24000,
        refText: 'A retained reference clip.',
      }));
      let releaseDerive: (out: { previewPcm: Buffer; sampleRate: number; baseModel: string }) => void =
        () => {};
      const deriveEngineArtifact = vi.fn(
        () =>
          new Promise((resolve) => {
            releaseDerive = resolve;
          }),
      );

      const events: Array<{ characterId: string; characterName: string }> = [];
      const promise = synthesiseChapter({
        sentences: [sentence(1, 'wren')],
        cast: clonedCast,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        groupHeartbeatMs: 1_000,
        onVoicePrepare: (e) => events.push(e),
        cloneResolverDepsOverride: {
          readEntry,
          writeEntry,
          ptExists: async () => false,
          readMasterPcm,
          deriveEngineArtifact: deriveEngineArtifact as unknown as ResolveChapterDeps['deriveEngineArtifact'],
          currentArtifactVersion: () => 'qwen3-tts-0.6b',
        },
      });

      /* One immediate fire before the (pending) derive call. */
      await vi.advanceTimersByTimeAsync(0);
      expect(events).toEqual([{ characterId: 'wren', characterName: 'Wren' }]);

      /* Advance across 3 heartbeat intervals while the derive stays pending —
         each re-fires the SAME last payload. */
      await vi.advanceTimersByTimeAsync(3_500);
      expect(events.length).toBeGreaterThan(1);
      expect(events.every((e) => e.characterId === 'wren')).toBe(true);

      /* Release the derive → heartbeat stops; finish the chapter. */
      releaseDerive({ previewPcm: Buffer.alloc(10), sampleRate: 24000, baseModel: 'qwen3-tts-0.6b' });
      await vi.runAllTimersAsync();
      await promise;

      const countAfterRelease = events.length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(events.length).toBe(countAfterRelease); // no further heartbeats once settled.
    } finally {
      vi.useRealTimers();
    }
  });

  it('Task 6b: a cloned character routed to a non-qwen engine (book default) rejects as wrong-engine, with ZERO synth calls', async () => {
    // 'wren' carries no per-character `ttsEngine`, so she rides the run's
    // default engine — here that's 'kokoro', NOT 'qwen'. Her cloned qwen
    // slot therefore can never actually render: the character simply isn't
    // routed to Qwen this run. Qwen itself is untouched (qwenUnavailable is
    // left at its default false) — this must be diagnosed as 'wrong-engine',
    // not 'engine-unavailable', which would misleadingly suggest Qwen is down.
    const provider = makeProvider();
    const readEntry = vi.fn(async (uuid: string) =>
      uuid === 'lib-clone' ? baseEntry() : null,
    );
    const deriveEngineArtifact = vi.fn();

    let thrown: UnresolvableClonedVoiceError | undefined;
    try {
      await synthesiseChapter({
        sentences: [sentence(1, 'wren')],
        cast: clonedCast,
        provider,
        modelKey: 'kokoro-v1',
        engine: 'kokoro',
        cloneResolverDepsOverride: {
          readEntry,
          deriveEngineArtifact: deriveEngineArtifact as unknown as ResolveChapterDeps['deriveEngineArtifact'],
        },
      });
    } catch (e) {
      thrown = e as UnresolvableClonedVoiceError;
    }

    expect(thrown).toBeInstanceOf(UnresolvableClonedVoiceError);
    // GATE 1 I-2 — `engine` is now carried on a wrong-engine entry too (it
    // names the engine the clone LIVES on, i.e. the one to switch the book
    // to). Here the clone is on qwen, so the remedy still reads "Qwen".
    expect(thrown?.broken).toEqual([{ name: 'Wren', reason: 'wrong-engine', engine: 'qwen' }]);
    expect(thrown?.message).toContain('switch the book to Qwen');
    expect(provider.calls).toHaveLength(0);
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
  });

  it('IMPORTANT-1 (Task 6 review): an orphaned-characterId sentence pulls a cloned narrator into the readiness gate even with no title beat', async () => {
    // 'ghost' is deliberately absent from `cast` — the orphaned-characterId
    // safety net in resolveGroup() substitutes resolveNarratorChar() for
    // this line. There is NO chapterTitleNarration, so before the
    // IMPORTANT-1 fix the narrator's characterId was never added to the
    // pre-pass's in-chapter set for this chapter, and a cloned-but-stale
    // narrator voice would render past the gate untouched.
    const provider = makeProvider();
    const narratorCast: CastCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        overrideTtsVoices: {
          qwen: { name: 'Narrator (unused)', libraryUuid: 'lib-narrator-clone', provenance: 'cloned' },
        },
      },
    ];
    const readEntry = vi.fn(async (uuid: string) =>
      uuid === 'lib-narrator-clone' ? baseEntry({ voiceUuid: 'lib-narrator-clone' }) : null,
    );
    const deriveEngineArtifact = vi.fn();

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'ghost')],
        cast: narratorCast,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        // Global Qwen-unavailable, same as the C1 exemption tests — this is
        // the condition that must reach EITHER the pre-pass's
        // 'engine-unavailable' classification OR (pre-fix)
        // applyQwenFallback's C1 throw. It must reach one of the two, never
        // silently render.
        qwenUnavailable: true,
        cloneResolverDepsOverride: {
          readEntry,
          deriveEngineArtifact: deriveEngineArtifact as unknown as ResolveChapterDeps['deriveEngineArtifact'],
        },
      }),
    ).rejects.toBeInstanceOf(UnresolvableClonedVoiceError);

    // Placebo-proof: NO synth call at all, and the resolver DID look up the
    // narrator's cloned entry — proving the gate (not some unrelated path)
    // caught this. Reverting the IMPORTANT-1 fix makes this test fail: the
    // chapter renders the 'ghost' line on the narrator's stale cloned voice
    // via applyQwenFallback instead of rejecting (see task report for the
    // revert-and-confirm-fail verification).
    expect(provider.calls).toHaveLength(0);
    expect(readEntry).toHaveBeenCalledWith('lib-narrator-clone');
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
  });

  it('#2023 Piece 2: a HEALTHY cloned narrator still refuses to speak an orphaned-characterId line', async () => {
    /* Distinct from the IMPORTANT-1 case above: THAT case only proves the
       gate fires when the cloned narrator is itself BROKEN (qwenUnavailable).
       This one proves the gate ALSO fires when the cloned voice is perfectly
       healthy and available — the actual guarantee gap #2023 found: every
       affected narrator in the five wrong-voice-audio books was a healthy
       cloned or designed voice, so "the resolver pre-pass would have caught
       it anyway" was never true. A real person's voice must never be
       substituted for another character's attributed line, healthy or not. */
    const provider = makeProvider();
    const narratorCast: CastCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        overrideTtsVoices: {
          qwen: { name: 'Narrator (unused)', libraryUuid: 'lib-narrator-clone', provenance: 'cloned' },
        },
      },
    ];
    const readEntry = vi.fn(async (uuid: string) =>
      uuid === 'lib-narrator-clone' ? baseEntry({ voiceUuid: 'lib-narrator-clone' }) : null,
    );
    const deriveEngineArtifact = vi.fn();

    let thrown: UnresolvableClonedVoiceError | undefined;
    try {
      await synthesiseChapter({
        sentences: [sentence(1, 'ghost')],
        cast: narratorCast,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        // Qwen IS available this run (no qwenUnavailable) and the cloned
        // voice IS healthy (ptExists true, no consent revocation, no stale
        // artifact) — the resolver pre-pass alone would let this render.
        cloneResolverDepsOverride: {
          readEntry,
          ptExists: async () => true,
          deriveEngineArtifact: deriveEngineArtifact as unknown as ResolveChapterDeps['deriveEngineArtifact'],
        },
      });
    } catch (e) {
      thrown = e as UnresolvableClonedVoiceError;
    }

    expect(thrown).toBeInstanceOf(UnresolvableClonedVoiceError);
    // #2023 fix round 2 — the review's exact finding: this call site used to
    // throw the BARE constructor unconditionally, which hardcodes "the Qwen
    // engine is not available this run… Re-enable Qwen or reassign the
    // character" — every clause false here (Qwen IS available, the voice IS
    // healthy, and 'ghost' has no cast row to reassign). Pin the accurate
    // reason and message instead.
    expect(thrown?.broken).toEqual([
      { name: 'Narrator', reason: 'misattributed-substitution', orphanedCharacterId: 'ghost' },
    ]);
    expect(thrown?.message).toContain('orphaned characterId "ghost"');
    expect(thrown?.message).toContain(
      'Re-attribute the affected sentence(s) to the correct character in the Manuscript view',
    );
    expect(thrown?.message).not.toContain('Re-enable Qwen');
    expect(thrown?.message).not.toContain('unavailable this');
    expect(thrown?.message).not.toContain('reassign the character(s)');

    // Placebo-proof: no synth call, and no derive was ever needed (the voice
    // really was healthy) — the throw comes from the misattribution guard,
    // not from an availability failure.
    expect(provider.calls).toHaveLength(0);
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
  });

  /* fs-38 Wave 3c, Task 23 — the narrator stub must resolve its REAL cast
     row when one exists. Every entry point (generation.ts, chapter-splice
     .ts, chapter-qa-repair.ts) hardcoded `narratorCharacterId: 'narrator'`,
     while `voice-mapping.ts`'s `inferProfile` treats 'char-narrator' as an
     equally valid narrator id. On a book whose narrator row carries THAT id,
     `castById.get('narrator')` found nothing and fell through to a
     synthetic `{ id: 'narrator', name: 'Narrator' }` stub with NO overrides:
     the stub's id can never appear in `cast`, so `cast.filter(…)` in the
     pre-pass's readiness gate can't match it either — a cloned narrator on
     such a book silently rendered as a stock catalogue voice, with the
     cloned-voice validation gate never even looking at it. `char-narrator`
     is the ONLY fixture id that can distinguish the fix from the bug: a
     plain `'narrator'`-id book resolves the same row before and after,
     proving nothing. Neither test below passes `narratorCharacterId`
     explicitly — matching every real caller after this task, which all
     dropped the literal override and rely on `synthesiseChapter`'s own
     default resolution. */
  it('Task 23: a char-narrator book validates a cloned narrator reached only via the orphaned-characterId net (revoked)', async () => {
    const provider = makeProvider();
    const revokedEntry = baseEntry({
      voiceUuid: 'lib-char-narrator-clone',
      consent: {
        personName: 'Real Person',
        relationship: 'self',
        permittedUse: 'personal',
        attestedAt: '2026-01-01T00:00:00.000Z',
        attestedBy: 'Real Person',
        revokedAt: '2026-02-01T00:00:00.000Z',
      },
    });
    const narratorCast: CastCharacter[] = [
      {
        id: 'char-narrator',
        name: 'Narrator',
        overrideTtsVoices: {
          qwen: {
            name: 'Narrator (unused)',
            libraryUuid: 'lib-char-narrator-clone',
            provenance: 'cloned',
          },
        },
      },
    ];
    const readEntry = vi.fn(async (uuid: string) =>
      uuid === 'lib-char-narrator-clone' ? revokedEntry : null,
    );
    const deriveEngineArtifact = vi.fn();

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'ghost')],
        cast: narratorCast,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        cloneResolverDepsOverride: {
          readEntry,
          deriveEngineArtifact: deriveEngineArtifact as unknown as ResolveChapterDeps['deriveEngineArtifact'],
        },
      }),
    ).rejects.toBeInstanceOf(UnresolvableClonedVoiceError);

    // Validation actually reached the real row. A still-hardcoded
    // narratorCharacterId ('narrator') makes this fail two ways at once:
    // readEntry is never called (the pre-pass's `cast.filter` can't match
    // the id-less synthetic stub against 'char-narrator'), and the chapter
    // RENDERS the 'ghost' line — via `applyQwenFallback`'s Kokoro/Qwen
    // catalogue picker on the stub's absent overrides — instead of
    // rejecting, so `provider.calls` would be non-empty rather than 0.
    expect(readEntry).toHaveBeenCalledWith('lib-char-narrator-clone');
    expect(provider.calls).toHaveLength(0);
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
  });

  it('Task 23 / #2023 Piece 2: a char-narrator book\'s cloned voice resolves its REAL row via the orphaned-characterId net, and now correctly refuses to speak the substituted line', async () => {
    /* Pre-#2023 this asserted the OPPOSITE: a healthy cloned char-narrator
       rendered the orphaned 'ghost' line on its own cloned voice. That WAS
       the guarantee gap #2023 found — every affected narrator in the five
       wrong-voice-audio books was a healthy voice, so "the render used the
       cloned voice's own storage key" was the bug, not proof the resolver
       worked. The resolver's OWN job (validating narratorCharacterId
       resolves the real 'char-narrator' row, not a synthetic stub) is now
       proven by `readEntry` still firing with the real uuid — it's the
       OUTCOME once that row resolves healthy that flipped, from "renders"
       to "refuses". */
    const provider = makeProvider();
    const narratorCast: CastCharacter[] = [
      {
        id: 'char-narrator',
        name: 'Narrator',
        overrideTtsVoices: {
          qwen: {
            name: 'Narrator (unused)',
            libraryUuid: 'lib-char-narrator-clone',
            provenance: 'cloned',
          },
        },
      },
    ];
    const entry = baseEntry({ voiceUuid: 'lib-char-narrator-clone' });
    const readEntry = vi.fn(async (uuid: string) =>
      uuid === 'lib-char-narrator-clone' ? entry : null,
    );

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'ghost')],
        cast: narratorCast,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        cloneResolverDepsOverride: { readEntry, ptExists: async () => true },
      }),
    ).rejects.toBeInstanceOf(UnresolvableClonedVoiceError);

    // The resolver validated the REAL row (not a no-op against a stub it
    // could never match) — a still-hardcoded narratorCharacterId would make
    // `readEntry` never fire at all (the gate never sees 'char-narrator').
    // Zero synth calls: the substitution is refused, never rendered on any
    // voice.
    expect(readEntry).toHaveBeenCalledWith('lib-char-narrator-clone');
    expect(provider.calls).toHaveLength(0);
  });

  it("#2023 replacement coverage: a char-narrator book's cloned narrator renders its OWN (non-orphaned) line on its own clone storage key", async () => {
    /* The Task 23 case above lost `expect(provider.calls[0].voiceName).toBe(
       'qwen-lib-char-narrator-clone')` because that scenario's line is an
       orphaned-characterId substitution, which #2023 now correctly refuses
       — there is no rendered call left to assert a voiceName against there.
       This is the replacement: same char-narrator cloned-voice setup, but
       the sentence carries the NARRATOR'S OWN characterId (not an orphaned
       one), so the #2023 misattribution guard never fires and the chapter
       renders normally — still pinning "a cloned narrator renders on its
       own clone storage key, not a stock catalogue pick" (the narrator-
       row-resolution half of Task 23) somewhere in this suite. */
    const provider = makeProvider();
    const narratorCast: CastCharacter[] = [
      {
        id: 'char-narrator',
        name: 'Narrator',
        overrideTtsVoices: {
          qwen: {
            name: 'Narrator (unused)',
            libraryUuid: 'lib-char-narrator-clone',
            provenance: 'cloned',
          },
        },
      },
    ];
    const entry = baseEntry({ voiceUuid: 'lib-char-narrator-clone' });
    const readEntry = vi.fn(async (uuid: string) =>
      uuid === 'lib-char-narrator-clone' ? entry : null,
    );

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'char-narrator')],
      cast: narratorCast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      cloneResolverDepsOverride: { readEntry, ptExists: async () => true },
    });

    expect(readEntry).toHaveBeenCalledWith('lib-char-narrator-clone');
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(provider.calls[0].voiceName).toBe('qwen-lib-char-narrator-clone');
    expect(result.segments.length).toBeGreaterThan(0);
  });

  it('[#1891] fail-fast: a legacy libraryUuid-with-no-provenance slot still gets revocation-checked', async () => {
    /* Discriminating fixture: NO `provenance` field at all on the qwen slot
       (pre-dates the provenance dimension) — unlike every other cloned
       fixture in this file, `characterHasClonedSlot` does NOT count this as
       cloned (deliberately — see clone-engines.ts), so the pre-existing
       pre-pass filter alone would never even look at this character. Yet
       `pickVoiceForEngine`'s qwen branch resolves the bare `libraryUuid`
       directly (Review I-3's exemption) and would render from the real
       library artifact with no revocation check at all if this legacy
       shape weren't separately fed into the resolver. */
    const provider = makeProvider();
    const legacyCast: CastCharacter[] = [
      {
        id: 'wren',
        name: 'Wren',
        gender: 'female',
        overrideTtsVoices: {
          qwen: { name: 'Wren (legacy)', libraryUuid: 'lib-legacy-clone' }, // no `provenance` at all
        },
      },
    ];
    const revokedEntry = baseEntry({
      voiceUuid: 'lib-legacy-clone',
      consent: {
        personName: 'Real Person',
        relationship: 'self',
        permittedUse: 'personal',
        attestedAt: '2026-01-01T00:00:00.000Z',
        attestedBy: 'Real Person',
        revokedAt: '2026-02-01T00:00:00.000Z', // revoked — must fail-fast
      },
    });
    const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-legacy-clone' ? revokedEntry : null));
    const deriveEngineArtifact = vi.fn();
    const deps: Partial<ResolveChapterDeps> = {
      readEntry,
      writeEntry: vi.fn(),
      ptExists: async () => true,
      deriveEngineArtifact: deriveEngineArtifact as unknown as ResolveChapterDeps['deriveEngineArtifact'],
    };

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'wren')],
        cast: legacyCast,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        cloneResolverDepsOverride: deps,
      }),
    ).rejects.toBeInstanceOf(UnresolvableClonedVoiceError);

    expect(provider.calls).toHaveLength(0);
    expect(readEntry).toHaveBeenCalledWith('lib-legacy-clone');
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
  });
});

/* fs-38 Wave 3c, Task 20 [ADV-C1] — the load-bearing generalisation: the
   pre-pass filter above (`clonedVoiceRequests` in synthesise-chapter.ts) was,
   until this task, a literal `engine: 'qwen'` — every coqui code path this
   whole wave built (Tasks 7-19) was capable but UNREACHABLE from
   `synthesiseChapter`. This suite proves the coqui arm is now live: a healthy
   coqui clone validates and renders; a coqui-routed clone with no coqui slot
   fails loud (never a stock catalogue voice); an all-non-cloned chapter never
   touches the resolver at all; and — the brief's explicit ask — one test per
   Phase-0 upstream mutator (Tasks 3/4/5/6) proving a clone marker those tasks
   preserve actually reaches (and is correctly classified by) this pre-pass. */
describe('synthesiseChapter — cloned-voice resolver pre-pass, coqui generalisation (fs-38 Wave 3c Task 20)', () => {
  /* fs-38 Wave 3c, Task 22 — the pre-pass now brackets any coqui-engine
     cloned-voice request with an `evictQwenForCoquiPhase()` sidecar
     `/unload` call BEFORE the resolver even runs (VRAM co-residency guard —
     see synthesise-chapter.ts's Task 22 comment), so every test below whose
     character resolves to a COQUI-engine request now hits `global.fetch`
     even when the voice turns out to be healthy (no derive at all). Mock it
     here so that new, unrelated network call doesn't ECONNREFUSED against a
     real (absent) sidecar — same pattern synthesise-chapter-coqui-fallback
     .test.ts already uses for the render-phase evict. */
  beforeEach(() => {
    vi.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
  });

  it('a cloned coqui slot is validated by the pre-pass and renders normally (healthy, no derive)', async () => {
    setLastKnownCoquiInstallState('ready'); // Task 19 signal — coqui usable this run
    const provider = makeProvider();
    const coquiCloned: CastCharacter[] = [
      {
        id: 'wren',
        name: 'Wren',
        gender: 'female',
        overrideTtsVoices: {
          coqui: { name: 'Wren (unused)', libraryUuid: 'lib-coqui-1', provenance: 'cloned' },
        },
      },
    ];
    const entry = baseEntry({ voiceUuid: 'lib-coqui-1' });
    const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-coqui-1' ? entry : null));

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'wren')],
      cast: coquiCloned,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      cloneResolverDepsOverride: { readEntry, ptExists: async () => true },
    });

    // Placebo-proof: the resolver DID look up the coqui uuid (the union
    // filter reached it), the voice resolved to the storage key (never the
    // display `name`, never a catalog pick — pickVoiceForEngine's coqui
    // branch), and the chapter actually rendered.
    expect(readEntry).toHaveBeenCalledWith('lib-coqui-1');
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(provider.calls[0].voiceName).toBe('xtts-lib-coqui-1');
    expect(result.segments.length).toBeGreaterThan(0);
  });

  /* fs-38 Wave 3c, Task 20 fix round 1 (MINOR-2) — split from a single `for`
     loop into `it.each` so a whole-feature revert (or any other regression)
     reports EACH malformed-uuid sub-case's pass/fail independently instead
     of the suite stopping at the first failing iteration and leaving the
     other two unproven for that run. Under the pre-Task-20 baseline all
     three fail — a coqui-only-cloned character never even entered the old
     qwen-only filter (`c.overrideTtsVoices?.qwen?.provenance === 'cloned'`),
     so the specific malformation of `.coqui.libraryUuid` was never reached
     regardless of shape — confirmed by running each case individually
     against that baseline (task-20-report.md, "Fix round 1"). */
  it.each([
    ['empty', { name: 'Real Person Clone', libraryUuid: '', provenance: 'cloned' as const }],
    ['missing', { name: 'Real Person Clone', provenance: 'cloned' as const }],
    [
      'truthy non-string (data corruption)',
      {
        name: 'Real Person Clone',
        libraryUuid: 12345 as unknown as string,
        provenance: 'cloned' as const,
      },
    ],
  ])(
    'Property-1 hole (Task 16 review) — a cloned coqui slot with a malformed libraryUuid (%s) hard-fails loud, never falls through to a stock catalogue voice',
    async (_label, malformed) => {
      // Task 16's pinning test (voice-mapping.test.ts) proves pickVoiceForEngine
      // itself — a pure, synchronous function with no way to check whether an
      // artifact exists — still falls through to the human-readable `name` for
      // a malformed libraryUuid; that is unchanged and by design. What Task 20
      // closes is that `synthesiseChapter`'s pre-pass now hard-fails the WHOLE
      // chapter BEFORE pickVoiceForEngine('coqui', ...) is ever reached for
      // such a character in production: `libraryUuid` is extracted here via
      // `libraryVoiceForEngine` (the same RESOLUTION predicate pickVoiceForEngine
      // gates on), so a malformed uuid resolves to `undefined` and
      // `resolveClonedVoicesForChapter`'s existing `!libraryUuid` guard reports
      // 'misconfigured' — never silently rendering the catalogue pick.
      //
      // The 'truthy non-string' case is the one that actually distinguishes
      // this fix from the pre-existing `!libraryUuid` check alone: `''`/missing
      // are already falsy and would hard-fail even via a raw `.libraryUuid`
      // read; a truthy non-string (the type system declares `libraryUuid?:
      // string`, but nothing enforces that on disk) is NOT falsy, so a raw
      // read would sail straight through to `readEntry(<garbage>)`. Only
      // routing extraction through `libraryVoiceForEngine`'s `typeof
      // libraryUuid !== 'string'` check catches it.
      const provider = makeProvider();
      const cast: CastCharacter[] = [
        { id: 'wren', name: 'Wren', overrideTtsVoices: { coqui: malformed } },
      ];
      const readEntry = vi.fn();

      let thrown: UnresolvableClonedVoiceError | undefined;
      try {
        await synthesiseChapter({
          sentences: [sentence(1, 'wren')],
          cast,
          provider,
          modelKey: 'coqui-xtts-v2',
          engine: 'coqui',
          cloneResolverDepsOverride: { readEntry: readEntry as unknown as ResolveChapterDeps['readEntry'] },
        });
      } catch (e) {
        thrown = e as UnresolvableClonedVoiceError;
      }

      expect(thrown).toBeInstanceOf(UnresolvableClonedVoiceError);
      expect(thrown?.broken).toEqual([{ name: 'Wren', reason: 'misconfigured' }]);
      // Never even reaches the voice-library lookup, and never a stock voice.
      expect(readEntry).not.toHaveBeenCalled();
      expect(provider.calls).toHaveLength(0);
    },
  );

  it('a coqui-routed clone with no coqui slot fails loud as wrong-engine — never a catalog voice', async () => {
    // 'wren' is cloned on QWEN only, but THIS run's book default is 'coqui'
    // (no per-character ttsEngine override, so she rides it). Before Task 20
    // this character never entered the pre-pass at all (the old filter only
    // recognised a qwen-cloned+qwen-routed slot); now the union filter picks
    // her up, resolves to her qwen entry (for the revoked check), and must
    // still hard-fail — a coqui-routed render must NEVER fall through
    // pickVoiceForEngine('coqui', ...) to a stock catalogue pick just because
    // her clone lives on the other engine.
    const provider = makeProvider();
    const cast: CastCharacter[] = [
      {
        id: 'wren',
        name: 'Wren',
        overrideTtsVoices: {
          qwen: { name: 'Wren (unused)', libraryUuid: 'lib-clone', provenance: 'cloned' },
        },
      },
    ];
    const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-clone' ? baseEntry() : null));
    const deriveEngineArtifact = vi.fn();

    let thrown: UnresolvableClonedVoiceError | undefined;
    try {
      await synthesiseChapter({
        sentences: [sentence(1, 'wren')],
        cast,
        provider,
        modelKey: 'coqui-xtts-v2',
        engine: 'coqui',
        cloneResolverDepsOverride: {
          readEntry,
          deriveEngineArtifact: deriveEngineArtifact as unknown as ResolveChapterDeps['deriveEngineArtifact'],
        },
      });
    } catch (e) {
      thrown = e as UnresolvableClonedVoiceError;
    }

    expect(thrown).toBeInstanceOf(UnresolvableClonedVoiceError);
    expect(thrown?.broken).toEqual([{ name: 'Wren', reason: 'wrong-engine', engine: 'qwen' }]);
    expect(provider.calls).toHaveLength(0); // never a catalog voice
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
  });

  /* GATE 1 I-2 — the mirror of the case above, and the one the hardcoded
     remedy got exactly backwards. 'Wren' is cloned on COQUI; the book was
     switched to Qwen, so `routeFor(c).engine === 'qwen'`, `clonedEngineFor`
     resolves 'coqui', and the chapter fails `wrong-engine`. The old copy
     said "switch the book to Qwen" — the book is ALREADY on Qwen, so
     following the remedy was a no-op while the real fix (switch back to
     Coqui) went unsaid. Asserting the message text is what distinguishes
     fixed from reverted here: the `broken` list and the thrown type are
     identical either way. */
  it('GATE 1 I-2: a COQUI-cloned character on a Qwen book reports wrong-engine with the remedy naming Coqui, not Qwen', async () => {
    const provider = makeProvider();
    const cast: CastCharacter[] = [
      {
        id: 'wren',
        name: 'Wren',
        overrideTtsVoices: {
          coqui: { name: 'xtts-lib-clone', libraryUuid: 'lib-clone', provenance: 'cloned' },
        },
      },
    ];
    const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-clone' ? baseEntry() : null));
    const deriveEngineArtifact = vi.fn();

    let thrown: UnresolvableClonedVoiceError | undefined;
    try {
      await synthesiseChapter({
        sentences: [sentence(1, 'wren')],
        cast,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        cloneResolverDepsOverride: {
          readEntry,
          deriveEngineArtifact: deriveEngineArtifact as unknown as ResolveChapterDeps['deriveEngineArtifact'],
        },
      });
    } catch (e) {
      thrown = e as UnresolvableClonedVoiceError;
    }

    expect(thrown).toBeInstanceOf(UnresolvableClonedVoiceError);
    expect(thrown?.broken).toEqual([{ name: 'Wren', reason: 'wrong-engine', engine: 'coqui' }]);
    expect(thrown?.message).toContain('switch the book to Coqui');
    expect(thrown?.message).not.toContain('switch the book to Qwen');
    expect(provider.calls).toHaveLength(0);
  });

  it('a chapter with no clones at all runs the resolver pre-pass zero times', async () => {
    const provider = makeProvider();
    const cast: CastCharacter[] = [
      { id: 'wren', name: 'Wren', gender: 'female' },
      { id: 'other', name: 'Other', gender: 'male' },
    ];
    const readEntry = vi.fn(async () => {
      throw new Error('resolver must not run when nothing in the cast is cloned');
    });

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'wren'), sentence(2, 'other')],
      cast,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      cloneResolverDepsOverride: { readEntry: readEntry as unknown as ResolveChapterDeps['readEntry'] },
    });

    expect(readEntry).not.toHaveBeenCalled();
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(result.segments.length).toBeGreaterThan(0);
  });

  /* --- one test per Phase-0 upstream mutator (Tasks 3/4/5/6) ------------
     Each proves TWO things in one test: (1) the real, unmodified mutator
     function this branch shipped earlier in the wave genuinely preserves a
     clone marker in the scenario its own fix protects (calling the actual
     exported function, not a re-implementation of its guard), and (2) the
     SURVIVING character then reaches and is correctly classified by THIS
     task's (now coqui-capable) pre-pass — the specific continuity Task 20
     closes, since before it a preserved coqui marker still had nowhere to
     go. */

  it('Task 3 (verify-designed-voice-language.clearMismatchedDesignedVoices) — a qwen-cloned marker survives the language-clear sweep and still validates in the pre-pass', async () => {
    const { clearMismatchedDesignedVoices } = await import('./verify-designed-voice-language.js');
    const cast: CastCharacter[] = [
      {
        id: 'wren',
        name: 'Wren',
        overrideTtsVoices: {
          qwen: { name: 'Wren (unused)', libraryUuid: 'lib-qwen-t3', provenance: 'cloned' },
        },
      },
    ];

    // Task 3's own bug: pre-fix, this deleted `overrideTtsVoices.qwen` on any
    // language mismatch because it resolved the wrong manifest path for a
    // cloned voice. Real call, real mutation-in-place.
    const cleared = await clearMismatchedDesignedVoices(cast, 'russian', 'ru');
    expect(cleared).toEqual([]);
    expect(cast[0].overrideTtsVoices?.qwen).toEqual({
      name: 'Wren (unused)',
      libraryUuid: 'lib-qwen-t3',
      provenance: 'cloned',
    });

    const provider = makeProvider();
    const entry = baseEntry({ voiceUuid: 'lib-qwen-t3' });
    const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-qwen-t3' ? entry : null));
    const result = await synthesiseChapter({
      sentences: [sentence(1, 'wren')],
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      cloneResolverDepsOverride: { readEntry, ptExists: async () => true },
    });
    expect(readEntry).toHaveBeenCalledWith('lib-qwen-t3');
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(provider.calls[0].voiceName).toBe('qwen-lib-qwen-t3');
    expect(result.segments.length).toBeGreaterThan(0);
  });

  it('Task 4 (voice-override-linked.applyToBook, driven for real) — a coqui-cloned character blocks BOTH the SET and the CLEAR rebaseline write, and the untouched-on-disk marker still validates in the pre-pass', async () => {
    // fs-38 Wave 3c, Task 20 fix round 1 (MINOR-1) — the earlier version of
    // this test re-stated applyToBook's own predicates
    // (characterHasClonedSlot/hasClonedProvenance) next to a fixture built
    // one line earlier: a tautology that would stay green even if the route
    // collapsed onto the uuid-validating clonedSlotForEngine (the exact
    // substitution-bug regression 5 reviewers have proposed on this branch).
    // This drives the REAL exported applyToBook (voice-override-linked.ts)
    // against a real temp bookDir + cast.json on disk — the same mutator
    // Tasks 3/5/6's tests drive for their own guards.
    const { applyToBook } = await import('../routes/voice-override-linked.js');
    const bookDir = mkdtempSync(join(tmpdir(), 'task20-fixround1-task4-'));
    const castPath = join(bookDir, '.audiobook', 'cast.json');
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    const clonedSlot = { name: 'Wren (unused)', libraryUuid: 'lib-coqui-t4', provenance: 'cloned' as const };
    writeFileSync(
      castPath,
      JSON.stringify({
        characters: [{ id: 'wren', name: 'Wren', overrideTtsVoices: { coqui: clonedSlot } }],
      }),
    );

    try {
      // CLEAR path (override === null) refuses.
      await expect(applyToBook(bookDir, ['wren'], 'canonical-voice-id', undefined, null)).rejects.toThrow(
        /consented cloned voice/,
      );
      // SET path (override.engine === 'coqui') refuses too.
      await expect(
        applyToBook(bookDir, ['wren'], 'canonical-voice-id', undefined, {
          engine: 'coqui',
          name: 'Someone Else',
        }),
      ).rejects.toThrow(/consented cloned voice/);

      // Both refusals happen BEFORE any write (applyToBook checks every
      // targeted character up front) — cast.json on disk must be
      // byte-identical to what was written above.
      const onDisk = JSON.parse(readFileSync(castPath, 'utf8')) as {
        characters: Array<{ overrideTtsVoices?: { coqui?: typeof clonedSlot } }>;
      };
      expect(onDisk.characters[0].overrideTtsVoices?.coqui).toEqual(clonedSlot);

      setLastKnownCoquiInstallState('ready');
      const provider = makeProvider();
      const entry = baseEntry({ voiceUuid: 'lib-coqui-t4' });
      const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-coqui-t4' ? entry : null));
      const cast: CastCharacter[] = [
        { id: 'wren', name: 'Wren', overrideTtsVoices: onDisk.characters[0].overrideTtsVoices },
      ];
      const result = await synthesiseChapter({
        sentences: [sentence(1, 'wren')],
        cast,
        provider,
        modelKey: 'coqui-xtts-v2',
        engine: 'coqui',
        cloneResolverDepsOverride: { readEntry, ptExists: async () => true },
      });
      expect(readEntry).toHaveBeenCalledWith('lib-coqui-t4');
      expect(provider.calls.length).toBeGreaterThan(0);
      expect(provider.calls[0].voiceName).toBe('xtts-lib-coqui-t4');
      expect(result.segments.length).toBeGreaterThan(0);
    } finally {
      rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('Task 4, malformed-libraryUuid case — the SET/CLEAR guard still refuses a cloned slot with NO usable uuid (closes the M2 gap; the one input that actually distinguishes the fail-safe guard from the collapse onto clonedSlotForEngine)', async () => {
    // The prior test's fixture uses a WELL-FORMED libraryUuid, so it can't
    // tell characterHasClonedSlot/hasClonedProvenance (provenance-only, fail
    // safe) apart from clonedSlotForEngine (uuid-validating) — both agree on
    // a well-formed uuid. This is the one input where they diverge: a
    // malformed (missing) libraryUuid still counts as cloned for the
    // fail-safe pair, but clonedSlotForEngine would return undefined for it,
    // making `blocked` false and letting the write through — the exact
    // silent-substitution regression the M2 minor-roll-up flagged as
    // untested on this route's SET path.
    const { applyToBook } = await import('../routes/voice-override-linked.js');
    const bookDir = mkdtempSync(join(tmpdir(), 'task20-fixround1-task4-malformed-'));
    const castPath = join(bookDir, '.audiobook', 'cast.json');
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    const malformedClonedSlot = { name: 'Wren (unused)', provenance: 'cloned' as const }; // no libraryUuid
    writeFileSync(
      castPath,
      JSON.stringify({
        characters: [{ id: 'wren', name: 'Wren', overrideTtsVoices: { coqui: malformedClonedSlot } }],
      }),
    );

    try {
      await expect(applyToBook(bookDir, ['wren'], 'canonical-voice-id', undefined, null)).rejects.toThrow(
        /consented cloned voice/,
      );
      await expect(
        applyToBook(bookDir, ['wren'], 'canonical-voice-id', undefined, {
          engine: 'coqui',
          name: 'Someone Else',
        }),
      ).rejects.toThrow(/consented cloned voice/);

      const onDisk = JSON.parse(readFileSync(castPath, 'utf8')) as {
        characters: Array<{ overrideTtsVoices?: { coqui?: typeof malformedClonedSlot } }>;
      };
      expect(onDisk.characters[0].overrideTtsVoices?.coqui).toEqual(malformedClonedSlot);
    } finally {
      rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('Task 5 (hydrate-reused-voice.hydrateCharacterVoice) — a coqui-cloned reused character is not rerouted onto the source’s qwen slot, and still validates in the pre-pass', async () => {
    const { hydrateCharacterVoice } = await import('./hydrate-reused-voice.js');
    const character = {
      id: 'wren',
      name: 'Wren',
      matchedFrom: { bookId: 'book-a', characterId: 'wren-a' },
      overrideTtsVoices: {
        coqui: { name: 'Wren (unused)', libraryUuid: 'lib-coqui-t5', provenance: 'cloned' as const },
      },
    };
    const load = vi.fn(async (bookId: string) =>
      bookId === 'book-a'
        ? [
            {
              id: 'wren-a',
              ttsEngine: 'qwen' as const,
              overrideTtsVoices: { qwen: { name: 'qwen-source-designed-voice' } },
            },
          ]
        : null,
    );

    // Real call: resolveReusedVoiceFields's characterHasClonedSlot guard must
    // return the character UNCHANGED — never inheriting/defaulting the
    // source's qwen engine or slot onto a character that already owns a
    // coqui clone (that would launder a foreign designed voice onto a real
    // person's likeness).
    const hydrated = await hydrateCharacterVoice(character, load);
    expect(hydrated.ttsEngine).toBeUndefined();
    expect(hydrated.overrideTtsVoices?.qwen).toBeUndefined();
    expect(hydrated.overrideTtsVoices?.coqui).toEqual({
      name: 'Wren (unused)',
      libraryUuid: 'lib-coqui-t5',
      provenance: 'cloned',
    });

    setLastKnownCoquiInstallState('ready');
    const provider = makeProvider();
    const entry = baseEntry({ voiceUuid: 'lib-coqui-t5' });
    const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-coqui-t5' ? entry : null));
    const cast: CastCharacter[] = [
      { id: 'wren', name: 'Wren', overrideTtsVoices: hydrated.overrideTtsVoices },
    ];
    const result = await synthesiseChapter({
      sentences: [sentence(1, 'wren')],
      cast,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      cloneResolverDepsOverride: { readEntry, ptExists: async () => true },
    });
    expect(readEntry).toHaveBeenCalledWith('lib-coqui-t5');
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(provider.calls[0].voiceName).toBe('xtts-lib-coqui-t5');
    expect(result.segments.length).toBeGreaterThan(0);
  });

  it('Task 6 (clone-engines.resolveClonedRetargetEngine) — a coqui-cloned character is RETARGETED (not skipped) off a non-owning book default, and renders via her own clone', async () => {
    const { resolveClonedRetargetEngine } = await import('./clone-engines.js');
    const c: CastCharacter = {
      id: 'wren',
      name: 'Wren',
      overrideTtsVoices: {
        coqui: { name: 'Wren (unused)', libraryUuid: 'lib-coqui-t6', provenance: 'cloned' },
      },
    };

    // Mirrors the force-loop's own call shape (generation.ts/chapter-splice.ts/
    // chapter-qa-repair.ts): the book's request-default engine is 'kokoro'
    // (fs-2's non-English enforcement runs regardless of what the account
    // default happens to be), and 'coqui' is eligible for this book's
    // language. Task 6's fix: SET ttsEngine to the eligible clone-capable
    // engine that actually carries the clone — never skip (which would leave
    // ttsEngine unset and strand her on the request default).
    const retarget = resolveClonedRetargetEngine(c, ['qwen', 'coqui'], 'kokoro');
    expect(retarget).toBe('coqui');
    c.ttsEngine = retarget ?? 'qwen'; // the exact assignment the three mutators perform

    setLastKnownCoquiInstallState('ready');
    const kokoroProvider = makeProvider();
    const coquiProvider = makeProvider();
    const resolveForEngine = (e: string) =>
      e === 'coqui'
        ? { provider: coquiProvider, modelKey: 'coqui-xtts-v2' as const }
        : { provider: kokoroProvider, modelKey: 'kokoro-v1' as const };
    const entry = baseEntry({ voiceUuid: 'lib-coqui-t6' });
    const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-coqui-t6' ? entry : null));

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'wren')],
      cast: [c],
      provider: kokoroProvider,
      modelKey: 'kokoro-v1',
      engine: 'kokoro',
      resolveForEngine,
      cloneResolverDepsOverride: { readEntry, ptExists: async () => true },
    });

    // Not wrong-engine: her own ttsEngine ('coqui', from the retarget) is
    // the engine her clone actually lives on, so wrongEngine is false and
    // she renders on her OWN provider, never the book-default Kokoro one.
    expect(readEntry).toHaveBeenCalledWith('lib-coqui-t6');
    expect(coquiProvider.calls.length).toBeGreaterThan(0);
    expect(coquiProvider.calls[0].voiceName).toBe('xtts-lib-coqui-t6');
    expect(kokoroProvider.calls).toHaveLength(0);
    expect(result.segments.length).toBeGreaterThan(0);
  });
});

/* fs-38 Wave 3b2, Task 12 (§2.3) — the designed-voice orphan self-heal
   pre-pass wired into `synthesiseChapter`, mirroring
   `synthesise-chapter-cloned-resolver.test.ts`'s wiring-level coverage.
   Drives the REAL `synthesiseChapter` with a fake synth backend (records
   every call) and a fake designed-resolver dep set (no real disk/sidecar),
   proving:

     1. .pt missing + a retained clip present -> the resolver re-derives ONCE
        before any synth call, then the chapter renders normally.
     2. .pt present -> no re-derive attempted, no needless GPU work.
     3. .pt missing + NO retained clip -> no crash, no re-derive; the chapter
        still renders (today's behaviour, unchanged — this test's fake
        provider doesn't care whether the real .pt exists, so it stands in
        for "whatever the sidecar does today for a missing designed voice").
     4. a stale-baseModel designed entry (.pt present) -> no re-derive; the
        pre-pass never even reads a VoiceLibraryEntry, so this is provably
        the same code path as case 2 — pinned here too so nobody widens the
        wiring to cover the stale case without a conscious test change.
     5. readiness gate: a designed voice whose character doesn't speak this
        chapter is never resolved.
     6. skipped entirely when the character doesn't route to Qwen this run
        (book default engine != qwen) — no wasted self-heal attempt. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { synthesiseChapter, type CastCharacter } from './synthesise-chapter.js';
import {
  UnresolvableClonedVoiceError,
  type ResolveChapterDeps,
  type ResolveDesignedVoiceDeps,
} from './clone-voice-resolver.js';
import { COQUI_PROFILE_VOICES } from './voice-mapping.js';
import { VoiceLoadFailedError } from './tts-errors.js';
import type { SentenceOutput } from '../handoff/schemas.js';
import type { SynthesizeInput, SynthesizeOutput, TtsProvider } from './index.js';
import {
  setLastKnownCoquiInstallState,
  _resetUserSettingsCache,
} from '../workspace/user-settings.js';

/* The phase-evict POST to the sidecar's /unload uses undici's fetch, not the
   global one — it needs a dispatcher so a legitimate 600s queue behind another
   book's synth isn't cut off at undici's hidden 300s headersTimeout (see
   EVICT_DISPATCHER in synthesise-chapter.ts). A global-fetch spy therefore no
   longer observes it. `importOriginal` keeps the real `Agent`, which the
   module constructs at import time. */
const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: fetchMock };
});

afterEach(() => {
  fetchMock.mockReset();
  vi.restoreAllMocks();
  _resetUserSettingsCache();
});

const COQUI_CATALOG_NAMES = new Set(Object.values(COQUI_PROFILE_VOICES).flat());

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

const designedCast: CastCharacter[] = [
  {
    id: 'orin',
    name: 'Orin',
    gender: 'male',
    overrideTtsVoices: {
      qwen: { name: 'Orin (unused)', libraryUuid: 'lib-designed', provenance: 'designed' },
    },
  },
];

describe('synthesiseChapter — designed-voice orphan self-heal pre-pass (fs-38 Wave 3b2, Task 12)', () => {
  it('repairable: a designed voice with a missing .pt but a retained clip re-derives once, then renders', async () => {
    const provider = makeProvider();
    const ptExists = vi.fn(async () => false);
    const readDesignedMasterPcm = vi.fn(async (uuid: string) =>
      uuid === 'lib-designed'
        ? {
            pcm: Buffer.alloc(1000),
            sampleRate: 24000,
            refText: 'A retained calibration clip.',
            manifest: { refText: 'A retained calibration clip.' },
          }
        : null,
    );
    const deriveEngineArtifact = vi.fn(async (..._args: unknown[]) => ({
      previewPcm: Buffer.alloc(10),
      sampleRate: 24000,
      baseModel: 'qwen3-tts-0.6b',
    }));
    // C-1/I-2 (review) — a successful derive now also restores the sidecar
    // manifest and stamps the voice-library entry ready. Mock these too so
    // this wiring test doesn't hit the real on-disk workspace.
    const writeSidecarManifest = vi.fn(async () => {});
    const readEntry = vi.fn(async () => null);
    const writeEntry = vi.fn(async () => {});
    /* #1951 — the restore is followed by a sidecar prompt-cache evict. Supplied
       here so this wiring test exercises the same dep set production wires. */
    const evictSidecarVoice = vi.fn(async () => ({ ok: true }));

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: designedCast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      designedResolverDepsOverride: {
        ptExists,
        readDesignedMasterPcm,
        deriveEngineArtifact:
          deriveEngineArtifact as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
        writeSidecarManifest,
        evictSidecarVoice,
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        writeEntry,
      },
    });

    expect(ptExists).toHaveBeenCalledWith('qwen-lib-designed');
    expect(readDesignedMasterPcm).toHaveBeenCalledWith('lib-designed', 'qwen');
    expect(deriveEngineArtifact).toHaveBeenCalledTimes(1);
    expect(deriveEngineArtifact).toHaveBeenCalledWith(
      'lib-designed',
      'qwen',
      {
        masterPcm: expect.any(Buffer),
        sampleRate: 24000,
        refText: 'A retained calibration clip.',
        // Review I1 — the self-heal derive discards previewPcm, so it must
        // never voice the full retained ref_text on the GPU hot path.
        auditionText: expect.any(String),
      },
      expect.objectContaining({}),
    );
    expect(writeSidecarManifest).toHaveBeenCalledTimes(1);
    expect(provider.calls.length).toBeGreaterThan(0); // the chapter synthesises normally
    expect(result.segments.length).toBeGreaterThan(0);
  });

  /* #1951 — the self-heal's cache/disk divergence. The re-derive routes through
     the sidecar's `clone_voice`, which warms `_prompt_cache[voiceId] =
     (prompt, "English")` AND truncate-rewrites the manifest. The restore above
     then puts the designed `"language"` back on DISK — but nothing invalidates
     the warm cache, and a designed voice DOES read the manifest language. So
     the next synth speaks English while disk says otherwise, and a sidecar
     RESTART silently changes the audio. `/qwen/evict-voice`'s own docstring
     names the cause: "the cache has no on-disk mtime check". */
  it('evicts the sidecar prompt cache AFTER restoring the manifest, so disk and cache cannot diverge', async () => {
    const provider = makeProvider();
    const order: string[] = [];
    const writeSidecarManifest = vi.fn(async () => {
      order.push('write');
    });
    const evictSidecarVoice = vi.fn(async () => {
      order.push('evict');
      return { ok: true };
    });

    await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: designedCast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      designedResolverDepsOverride: {
        ptExists: vi.fn(async () => false),
        readDesignedMasterPcm: vi.fn(async (uuid: string) =>
          uuid === 'lib-designed'
            ? {
                pcm: Buffer.alloc(1000),
                sampleRate: 24000,
                refText: 'A retained calibration clip.',
                /* The designed-only fields clone_voice would truncate — the
                   `language` here is precisely what the evict makes effective. */
                manifest: {
                  refText: 'A retained calibration clip.',
                  language: 'German',
                  instruct: 'a warm baritone',
                },
              }
            : null,
        ),
        deriveEngineArtifact: vi.fn(async () => ({
          previewPcm: Buffer.alloc(10),
          sampleRate: 24000,
          baseModel: 'qwen3-tts-0.6b',
        })) as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
        writeSidecarManifest,
        evictSidecarVoice,
        readEntry: vi.fn(async () => null) as unknown as ResolveDesignedVoiceDeps['readEntry'],
        writeEntry: vi.fn(async () => {}),
      },
    });

    expect(evictSidecarVoice).toHaveBeenCalledTimes(1);
    expect(evictSidecarVoice).toHaveBeenCalledWith('lib-designed');
    /* Ordering is load-bearing, not incidental: evicting BEFORE the restore
       would let any synth racing between the two calls re-warm the cache with
       the derive's own "English". */
    expect(order).toEqual(['write', 'evict']);
  });

  it('.pt present -> no re-derive attempted (no needless GPU work), chapter renders normally', async () => {
    const provider = makeProvider();
    const ptExists = vi.fn(async () => true);
    const readDesignedMasterPcm = vi.fn(async () => null);
    const deriveEngineArtifact = vi.fn();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: designedCast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      designedResolverDepsOverride: {
        ptExists,
        readDesignedMasterPcm,
        deriveEngineArtifact:
          deriveEngineArtifact as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
      },
    });

    expect(ptExists).toHaveBeenCalledWith('qwen-lib-designed');
    expect(readDesignedMasterPcm).not.toHaveBeenCalled();
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(result.segments.length).toBeGreaterThan(0);
  });

  it(".pt missing + NO retained clip -> no crash, no re-derive, chapter still renders (today's behaviour unchanged)", async () => {
    const provider = makeProvider();
    const ptExists = vi.fn(async () => false);
    const readDesignedMasterPcm = vi.fn(async () => null); // no retained clip at all
    const deriveEngineArtifact = vi.fn();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: designedCast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      designedResolverDepsOverride: {
        ptExists,
        readDesignedMasterPcm,
        deriveEngineArtifact:
          deriveEngineArtifact as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
      },
    });

    expect(readDesignedMasterPcm).toHaveBeenCalledWith('lib-designed', 'qwen');
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
    expect(provider.calls.length).toBeGreaterThan(0); // never a new failure mode
    expect(result.segments.length).toBeGreaterThan(0);
  });

  it('a stale-baseModel designed entry (.pt present) -> NO re-derive — explicitly out of scope', async () => {
    // Same wiring as the ".pt present" case above — the pre-pass never reads
    // a VoiceLibraryEntry's baseModel/status at all, so a "stale" designed
    // voice is indistinguishable from a healthy one to this pass by design.
    const provider = makeProvider();
    const ptExists = vi.fn(async () => true); // present, even though "conceptually stale"
    const deriveEngineArtifact = vi.fn();

    await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: designedCast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      designedResolverDepsOverride: {
        ptExists,
        deriveEngineArtifact:
          deriveEngineArtifact as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
      },
    });

    expect(deriveEngineArtifact).not.toHaveBeenCalled();
  });

  it('readiness gate: a designed voice whose character does not speak this chapter is never resolved', async () => {
    const provider = makeProvider();
    const ptExists = vi.fn(async () => {
      throw new Error('resolver must not run for a designed voice absent from this chapter');
    });
    const cast: CastCharacter[] = [
      ...designedCast,
      { id: 'other', name: 'Other', gender: 'female' },
    ];

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'other')],
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      designedResolverDepsOverride: {
        ptExists: ptExists as unknown as ResolveDesignedVoiceDeps['ptExists'],
      },
    });

    expect(ptExists).not.toHaveBeenCalled();
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(result.segments.length).toBeGreaterThan(0);
  });

  it('skipped when the character does not route to Qwen this run (book default engine != qwen)', async () => {
    const provider = makeProvider();
    const ptExists = vi.fn(async () => false);
    const readDesignedMasterPcm = vi.fn();
    const deriveEngineArtifact = vi.fn();

    // 'orin' carries no per-character ttsEngine override, so he rides the
    // run's default engine — here 'kokoro', not 'qwen'. His designed qwen
    // slot is irrelevant this render; self-healing it would be pure waste.
    await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: designedCast,
      provider,
      modelKey: 'kokoro-v1',
      engine: 'kokoro',
      designedResolverDepsOverride: {
        ptExists,
        readDesignedMasterPcm,
        deriveEngineArtifact:
          deriveEngineArtifact as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
      },
    });

    expect(ptExists).not.toHaveBeenCalled();
    expect(readDesignedMasterPcm).not.toHaveBeenCalled();
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
  });
});

/* fs-38 Wave 3c, Task 20a — the coqui arm: designed voices derive on Coqui
   too, but fail SOFT (D-B/D-F), never loud like the cloned resolver. Every
   test here drives the REAL `synthesiseChapter`, asserting on the RENDERED
   voiceName (not merely "no error"), per this branch's own lesson: a
   fail-soft path's placebo trap is "nothing bad happened" reading as green
   even when the fix never ran (the fake `TtsProvider` here happily
   "renders" ANY voiceName it's handed, including a dangling
   `xtts-<uuid>` — so the assertion that actually distinguishes fixed from
   reverted is the voiceName itself, not the absence of a thrown error). */
describe('synthesiseChapter — designed-voice coqui self-heal, fail-SOFT (fs-38 Wave 3c, Task 20a)', () => {
  /* fs-38 Wave 3c, Task 22 — the pre-pass now brackets any coqui-engine
     designed-voice self-heal request with an `evictQwenForCoquiPhase()`
     sidecar `/unload` call BEFORE the resolver runs (VRAM co-residency
     guard — see synthesise-chapter.ts's Task 22 comment), so every test
     below now hits `global.fetch`. Mock it here so that new, unrelated
     network call doesn't ECONNREFUSED against a real (absent) sidecar. */
  beforeEach(() => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
  });

  function designedEntry() {
    return {
      voiceUuid: 'lib-designed',
      name: 'Orin',
      provenance: 'designed' as const,
      tags: [],
      pinned: false,
      engines: {},
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
  }

  const coquiDesignedCast: CastCharacter[] = [
    {
      id: 'orin',
      name: 'Orin',
      gender: 'male',
      overrideTtsVoices: {
        coqui: { name: 'xtts-lib-designed', libraryUuid: 'lib-designed', provenance: 'designed' },
      },
    },
  ];

  it('missing xtts .pt but a retained clip present -> derives once, renders as xtts-<uuid>', async () => {
    const provider = makeProvider();
    const entry = designedEntry();
    const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-designed' ? entry : null));
    const ptExists = vi.fn(async () => false);
    const readDesignedMasterPcm = vi.fn(async () => ({
      pcm: Buffer.alloc(1000),
      sampleRate: 24000,
      refText: '',
      manifest: {},
    }));
    const deriveEngineArtifact = vi.fn(async (..._args: unknown[]) => ({
      previewPcm: Buffer.alloc(10),
      sampleRate: 24000,
      coquiVersion: 'v2.0.5',
      modelId: 'tts_models/multilingual/multi-dataset/xtts_v2',
    }));
    const writeEntry = vi.fn(async () => {});

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: coquiDesignedCast,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists,
        readDesignedMasterPcm,
        deriveEngineArtifact:
          deriveEngineArtifact as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
        writeEntry,
      },
    });

    expect(ptExists).toHaveBeenCalledWith('xtts-lib-designed');
    expect(deriveEngineArtifact).toHaveBeenCalledTimes(1);
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(provider.calls[0].voiceName).toBe('xtts-lib-designed');
    expect(result.segments.length).toBeGreaterThan(0);
  });

  /* #6423 — a present, current `.pt` the sidecar cannot load is skipped by the
     pre-pass, so the repair has to come from the load failure itself. */
  describe('a corrupt derived xtts file', () => {
    const run = async (opts: { badLoads: number; clip?: boolean }) => {
      const provider = makeProvider();
      const synth = provider.synthesize.bind(provider);
      let bad = opts.badLoads;
      provider.synthesize = async (input) => {
        const out = await synth(input);
        if (bad-- > 0) throw new VoiceLoadFailedError(input.voiceName);
        return out;
      };
      const entry = designedEntry();
      const deriveEngineArtifact = vi.fn(async (..._args: unknown[]) => ({
        previewPcm: Buffer.alloc(10),
        sampleRate: 24000,
        coquiVersion: 'v2.0.5',
      }));
      const outcome = await synthesiseChapter({
        sentences: [sentence(1, 'orin')],
        cast: coquiDesignedCast,
        provider,
        modelKey: 'coqui-xtts-v2',
        engine: 'coqui',
        designedResolverDepsOverride: {
          readEntry: vi.fn(async () => entry) as unknown as ResolveDesignedVoiceDeps['readEntry'],
          ptExists: vi.fn(async () => true),
          readDesignedMasterPcm: vi.fn(async () =>
            opts.clip === false
              ? null
              : { pcm: Buffer.alloc(1000), sampleRate: 24000, refText: '', manifest: {} },
          ),
          deriveEngineArtifact:
            deriveEngineArtifact as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
          updateEntry: vi.fn(async () => null),
        },
      }).then(
        (result) => ({ result, error: undefined }),
        (error: Error) => ({ result: undefined, error }),
      );
      return { ...outcome, provider, deriveEngineArtifact };
    };

    it('is re-derived from the retained clip and the load retried', async () => {
      const { error, result, provider, deriveEngineArtifact } = await run({ badLoads: 1 });

      expect(error).toBeUndefined();
      expect(deriveEngineArtifact).toHaveBeenCalledTimes(1);
      expect(deriveEngineArtifact.mock.calls[0].slice(0, 2)).toEqual(['lib-designed', 'coqui']);
      expect(provider.calls.map((c) => c.voiceName)).toEqual([
        'xtts-lib-designed',
        'xtts-lib-designed',
      ]);
      expect(result!.segments.length).toBeGreaterThan(0);
    });

    it('surfaces voice_load_failed when the re-derived file fails too, after one retry', async () => {
      const { error, provider, deriveEngineArtifact } = await run({ badLoads: Infinity });

      expect(error).toBeInstanceOf(VoiceLoadFailedError);
      expect((error as VoiceLoadFailedError).characterNames).toEqual(['Orin']);
      expect(deriveEngineArtifact).toHaveBeenCalledTimes(1);
      expect(provider.calls).toHaveLength(2);
    });

    it('surfaces voice_load_failed when there is no retained clip', async () => {
      const { error, deriveEngineArtifact } = await run({ badLoads: Infinity, clip: false });

      expect(error).toBeInstanceOf(VoiceLoadFailedError);
      expect(deriveEngineArtifact).not.toHaveBeenCalled();
    });
  });

  /* The load-bearing case (brief's own words). */
  it('a derive failure never surfaces as a chapter error: the chapter completes, rendering a stock COQUI_PROFILE_VOICES catalogue name instead of the never-derived clone', async () => {
    const provider = makeProvider();
    const entry = designedEntry();
    const readEntry = vi.fn(async () => entry);
    const ptExists = vi.fn(async () => false);
    const readDesignedMasterPcm = vi.fn(async () => ({
      pcm: Buffer.alloc(10),
      sampleRate: 24000,
      refText: '',
      manifest: {},
    }));
    const deriveEngineArtifact = vi.fn(async () => {
      throw Object.assign(new Error('sidecar rejected the clip'), { status: 422 });
    });

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: coquiDesignedCast,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists,
        readDesignedMasterPcm,
        deriveEngineArtifact:
          deriveEngineArtifact as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
      },
    });

    expect(provider.calls.length).toBeGreaterThan(0); // the chapter completed — no exception escaped.
    // The load-bearing assertion — NOT "no error", but the RENDERED voice:
    // a revert that stops removing the slot still renders fine here (the
    // fake provider accepts any voiceName), so only this line distinguishes
    // fixed from reverted.
    expect(provider.calls[0].voiceName).not.toBe('xtts-lib-designed');
    expect(COQUI_CATALOG_NAMES.has(provider.calls[0].voiceName)).toBe(true);
    expect(result.segments.length).toBeGreaterThan(0);
  });

  it('no retained clip -> no derive attempted, the coqui slot is removed, and the chapter renders on a catalogue voice', async () => {
    const provider = makeProvider();
    const entry = designedEntry();
    const readEntry = vi.fn(async () => entry);
    const ptExists = vi.fn(async () => false);
    const readDesignedMasterPcm = vi.fn(async () => null); // no retained clip at all.
    const deriveEngineArtifact = vi.fn();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: coquiDesignedCast,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists,
        readDesignedMasterPcm,
        deriveEngineArtifact:
          deriveEngineArtifact as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
      },
    });

    expect(deriveEngineArtifact).not.toHaveBeenCalled();
    expect(provider.calls[0].voiceName).not.toBe('xtts-lib-designed');
    expect(COQUI_CATALOG_NAMES.has(provider.calls[0].voiceName)).toBe(true);
    expect(result.segments.length).toBeGreaterThan(0);
  });

  /* Task 20a fix round 1 (F1, the blocker) — a stale-but-PRESENT artifact
     renders correctly today; a failed refresh attempt must never downgrade
     it. Wiring-level proof (the unit-level pin lives in
     clone-voice-resolver.test.ts): the character still renders as
     xtts-<uuid>, on the SAME latents it had before this chapter, not a
     catalogue name. */
  it('[F1] a stale-but-present artifact survives a failed derive: still renders as xtts-<uuid>, never downgraded to a catalogue voice', async () => {
    const provider = makeProvider();
    const entry = designedEntry();
    entry.engines = { xtts: { status: 'ready', coquiVersion: 'v2.0.3' } };
    const readEntry = vi.fn(async () => entry);
    const ptExists = vi.fn(async () => true); // present!
    const currentArtifactVersion = vi.fn(() => 'v2.0.5'); // stale against "current".
    const readDesignedMasterPcm = vi.fn(async () => null); // nothing to refresh from (e.g. pre-Task-11 voice).
    const deriveEngineArtifact = vi.fn();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: coquiDesignedCast,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists,
        currentArtifactVersion:
          currentArtifactVersion as unknown as ResolveDesignedVoiceDeps['currentArtifactVersion'],
        readDesignedMasterPcm,
        deriveEngineArtifact:
          deriveEngineArtifact as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
      },
    });

    expect(deriveEngineArtifact).not.toHaveBeenCalled();
    // The load-bearing assertion — the slot survived, so this still renders
    // on the existing (stale) latents rather than a catalogue pick.
    expect(provider.calls[0].voiceName).toBe('xtts-lib-designed');
    expect(result.segments.length).toBeGreaterThan(0);
  });

  /* GATE 1 I-3 — the `!entry` / non-`designed` early-continue used to bail
     BEFORE `ptExists` was consulted and without reporting the uuid, so the
     dangling `xtts-<uuid>` slot survived into the render and the sidecar's
     no-fallback cached-latents branch hard-failed the chapter — a NEW hard
     failure on the fail-SOFT arm (D-F). Reachable in production: `/assign`
     does not require `castConfirmed` while `clearLibraryVoiceReferences`
     only walks CONFIRMED casts, so deleting the library voice between
     assign and confirm leaves exactly this state.

     Load-bearing assertion is the RENDERED voiceName, not "no error": the
     fake provider happily renders a dangling `xtts-<uuid>`, so only the
     catalogue name distinguishes fixed from reverted. */
  it('[I-3] a missing voice-library entry with no artifact on disk soft-fails: the chapter renders a catalogue voice instead of hard-failing on a dangling xtts-<uuid>', async () => {
    const provider = makeProvider();
    const readEntry = vi.fn(async () => null); // library entry deleted out from under the cast slot.
    const ptExists = vi.fn(async () => false); // …and nothing on disk backs it.
    const readDesignedMasterPcm = vi.fn(async () => null);
    const deriveEngineArtifact = vi.fn();

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: coquiDesignedCast,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists,
        readDesignedMasterPcm,
        deriveEngineArtifact:
          deriveEngineArtifact as unknown as ResolveDesignedVoiceDeps['deriveEngineArtifact'],
      },
    });

    expect(readEntry).toHaveBeenCalledWith('lib-designed');
    expect(ptExists).toHaveBeenCalledWith('xtts-lib-designed'); // consulted, not skipped past.
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
    expect(provider.calls[0].voiceName).not.toBe('xtts-lib-designed');
    expect(COQUI_CATALOG_NAMES.has(provider.calls[0].voiceName)).toBe(true);
    expect(result.segments.length).toBeGreaterThan(0);
  });

  it('[I-3] a library entry whose provenance drifted to `imported` soft-fails the same way', async () => {
    const provider = makeProvider();
    const entry = { ...designedEntry(), provenance: 'imported' as const };
    const readEntry = vi.fn(async () => entry);
    const ptExists = vi.fn(async () => false);

    await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: coquiDesignedCast,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists,
      },
    });

    expect(COQUI_CATALOG_NAMES.has(provider.calls[0].voiceName)).toBe(true);
  });

  /* The carve-out, and the reason the I-3 fix is not an unconditional
     soft-fail: `[DELTA-verified]` gives this arm slot-REMOVAL power and
     explicitly forbids it reaching a CLONED voice. If the library entry says
     `cloned` while the cast slot says `designed` (out-of-band drift),
     removing the slot would substitute a catalogue voice for a real
     person — Property 1. D-F's answer for a cloned voice is fail LOUD, i.e.
     leave the slot in place and let the sidecar raise. */
  it('[I-3] a library entry that is CLONED keeps its slot — never soft-removed into a catalogue substitution', async () => {
    const provider = makeProvider();
    const entry = {
      ...designedEntry(),
      provenance: 'cloned' as const,
      consent: {
        personName: 'Ada',
        relationship: 'self' as const,
        permittedUse: 'personal' as const,
        attestedAt: 'x',
        attestedBy: 'Ada',
      },
    };
    const readEntry = vi.fn(async () => entry);
    const ptExists = vi.fn(async () => false);

    await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: coquiDesignedCast,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists,
      },
    });

    // The slot survived: the render still reaches for the real artifact key
    // (which the sidecar then fails loud on) rather than a stranger's voice.
    expect(provider.calls[0].voiceName).toBe('xtts-lib-designed');
    expect(COQUI_CATALOG_NAMES.has(provider.calls[0].voiceName)).toBe(false);
  });

  /* The other half of the F1 rule, applied to the I-3 branches: a
     stale-but-PRESENT artifact renders correctly today, so a missing library
     entry must not downgrade it either. */
  it('[I-3] a missing library entry with the artifact still ON DISK keeps its slot (F1 rule), rendering the existing latents', async () => {
    const provider = makeProvider();
    const readEntry = vi.fn(async () => null);
    const ptExists = vi.fn(async () => true); // present!

    await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: coquiDesignedCast,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists,
      },
    });

    expect(provider.calls[0].voiceName).toBe('xtts-lib-designed');
  });

  /* Task 20a fix round 1 (F3) — the removal loop must re-check provenance,
     not just match on a bare libraryUuid. Two characters share the SAME
     uuid: one carries it as `cloned`, the other as `designed`. Only the
     designed one's self-heal fails (soft); the cloned one's slot must
     survive untouched — a bare uuid match in the removal loop would delete
     BOTH, silently swapping a real person's clone for a catalogue voice. */
  it('[F3] the removal loop never touches a CLONED slot that happens to share a failed uuid with a designed one', async () => {
    setLastKnownCoquiInstallState('ready'); // Task 19 signal — coqui usable this run, so Wren's clone validates.
    const provider = makeProvider();
    const sharedUuid = 'lib-shared';
    const entry = designedEntry();
    entry.voiceUuid = sharedUuid;
    const readEntry = vi.fn(async (uuid: string) => (uuid === sharedUuid ? entry : null));
    const readDesignedMasterPcm = vi.fn(async () => null); // no clip -> soft fail for the designed character.
    const castWithSharedUuid: CastCharacter[] = [
      {
        id: 'orin',
        name: 'Orin',
        gender: 'male',
        overrideTtsVoices: {
          coqui: { name: 'xtts-lib-shared', libraryUuid: sharedUuid, provenance: 'designed' },
        },
      },
      {
        id: 'wren',
        name: 'Wren',
        gender: 'female',
        overrideTtsVoices: {
          coqui: { name: 'xtts-lib-shared', libraryUuid: sharedUuid, provenance: 'cloned' },
        },
      },
    ];

    await synthesiseChapter({
      sentences: [sentence(1, 'orin'), sentence(2, 'wren')],
      cast: castWithSharedUuid,
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists: vi.fn(async () => false),
        readDesignedMasterPcm,
      },
      // The cloned resolver must see Wren's slot as healthy so the chapter
      // completes (this test is about the DESIGNED resolver's removal loop,
      // not the cloned resolver's own gate) — real ptExists=true.
      cloneResolverDepsOverride: {
        readEntry: (async (uuid: string) =>
          uuid === sharedUuid
            ? {
                voiceUuid: sharedUuid,
                name: 'Wren',
                provenance: 'cloned' as const,
                tags: [],
                pinned: false,
                engines: {},
                createdAt: '2026-01-01T00:00:00Z',
                updatedAt: '2026-01-01T00:00:00Z',
              }
            : null) as unknown as ResolveChapterDeps['readEntry'],
        ptExists: (async () => true) as unknown as ResolveChapterDeps['ptExists'],
      },
    });

    // Exactly ONE of the two characters ends up rendering the shared-uuid
    // clone: Orin (designed, soft-failed) lost his slot to a catalogue
    // voice; Wren (cloned) kept hers. A provenance-blind removal would
    // either delete both (count 0) or, on the pre-fix bug, wrongly delete
    // Wren's too if she happened to be iterated after Orin.
    expect(provider.calls).toHaveLength(2);
    const sharedVoiceRenders = provider.calls.filter((c) => c.voiceName === 'xtts-lib-shared');
    expect(sharedVoiceRenders).toHaveLength(1);
  });

  /* [DELTA-C2] vector 1 — fs-60's Qwen->Coqui fallback reroutes a
     QWEN-ROUTED character onto coqui. This character has NO qwen slot at
     all (voiceName resolves empty), so `applyQwenFallback`'s `needsFallback`
     fires; with `forbidKokoroFallback` + `coquiEligible`, it reroutes to
     coqui and calls `pickVoiceForEngine('coqui', …)`. A `routeFor`-based
     selection (the qwen arm's own filter) would never have queued this
     character's coqui slot for self-heal, because `routeFor(c).engine` is
     'qwen' here, not 'coqui'. */
  it('[DELTA-C2] vector 1 — fs-60 Qwen->Coqui reroute: a qwen-routed character with no qwen slot is still self-healed on coqui before the reroute renders it', async () => {
    const qwenProvider = makeProvider();
    const coquiProvider = makeProvider();
    const entry = designedEntry();
    const readEntry = vi.fn(async () => entry);
    const ptExists = vi.fn(async () => true); // present + current — healthy, no derive needed for this vector.
    const resolveForEngine = (e: string) =>
      e === 'coqui'
        ? { provider: coquiProvider, modelKey: 'coqui-xtts-v2' as const }
        : { provider: qwenProvider, modelKey: 'qwen3-tts-0.6b' as const };

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: coquiDesignedCast, // no qwen slot at all.
      provider: qwenProvider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      resolveForEngine,
      forbidKokoroFallback: true,
      coquiEligible: true,
      bookLanguage: 'ru',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists,
      },
    });

    expect(ptExists).toHaveBeenCalledWith('xtts-lib-designed'); // the coqui arm DID queue this character.
    expect(coquiProvider.calls.length).toBeGreaterThan(0);
    expect(coquiProvider.calls[0].voiceName).toBe('xtts-lib-designed'); // rendered via the reroute, on her own clone.
    expect(qwenProvider.calls).toHaveLength(0);
    expect(result.segments.length).toBeGreaterThan(0);
  });

  /* Task 20a fix round 1 (F5) — vector 1 above only proves the arm QUEUES
     the character (voiceName passes identically if the arm never ran at
     all, since `ptExists: true` short-circuits to healthy). This is the
     missing half: an ACTUAL soft failure on the SAME reroute shape, proving
     the reroute renders a catalogue voice instead of the 409 a
     `routeFor`-gated selection (never queuing this character at all) would
     have produced by reaching `pickVoiceForEngine('coqui', …)` with a
     dangling `xtts-<uuid>` slot still in place. */
  it('[DELTA-C2] vector 1 + a real soft failure — the reroute renders a catalogue voice, never a 409, when the coqui self-heal actually fails', async () => {
    const qwenProvider = makeProvider();
    const coquiProvider = makeProvider();
    const entry = designedEntry();
    const readEntry = vi.fn(async () => entry);
    const ptExists = vi.fn(async () => false); // missing — the self-heal must actually attempt, then fail.
    const readDesignedMasterPcm = vi.fn(async () => null); // no retained clip -> soft fail.
    const resolveForEngine = (e: string) =>
      e === 'coqui'
        ? { provider: coquiProvider, modelKey: 'coqui-xtts-v2' as const }
        : { provider: qwenProvider, modelKey: 'qwen3-tts-0.6b' as const };

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: coquiDesignedCast,
      provider: qwenProvider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      resolveForEngine,
      forbidKokoroFallback: true,
      coquiEligible: true,
      bookLanguage: 'ru',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists,
        readDesignedMasterPcm,
      },
    });

    expect(coquiProvider.calls.length).toBeGreaterThan(0); // the reroute still rendered — no 409.
    expect(coquiProvider.calls[0].voiceName).not.toBe('xtts-lib-designed'); // the slot WAS removed.
    expect(COQUI_CATALOG_NAMES.has(coquiProvider.calls[0].voiceName)).toBe(true);
    expect(result.segments.length).toBeGreaterThan(0);
  });

  /* [DELTA-C2] vector 2 — `qwenUnavailable` has nothing to do with whether
     COQUI is usable. This character HAS a healthy qwen slot too, but Qwen
     is globally unavailable this run, so `applyQwenFallback` reroutes her
     anyway (forbidKokoroFallback+coquiEligible). A selection gated on
     `!qwenUnavailable` (the qwen arm's own filter) would skip her coqui
     self-heal entirely, on every run where Qwen merely happens to be off. */
  it('[DELTA-C2] vector 2 — qwenUnavailable: the coqui self-heal still runs (and the reroute still renders the clone) even though the qwen arm is skipped', async () => {
    const qwenProvider = makeProvider();
    const coquiProvider = makeProvider();
    const entry = designedEntry();
    const ptExists = vi.fn(async (_key: string) => true);
    const qwenPtExists = vi.fn(async (_key: string) => false); // the qwen arm must never even be queued.
    const resolveForEngine = (e: string) =>
      e === 'coqui'
        ? { provider: coquiProvider, modelKey: 'coqui-xtts-v2' as const }
        : { provider: qwenProvider, modelKey: 'qwen3-tts-0.6b' as const };
    const castWithBothSlots: CastCharacter[] = [
      {
        id: 'orin',
        name: 'Orin',
        gender: 'male',
        overrideTtsVoices: {
          qwen: { name: 'qwen-lib-qwen', libraryUuid: 'lib-qwen', provenance: 'designed' },
          coqui: { name: 'xtts-lib-designed', libraryUuid: 'lib-designed', provenance: 'designed' },
        },
      },
    ];

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: castWithBothSlots,
      provider: qwenProvider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      qwenUnavailable: true,
      resolveForEngine,
      forbidKokoroFallback: true,
      coquiEligible: true,
      bookLanguage: 'ru',
      designedResolverDepsOverride: {
        readEntry: ((uuid: string) =>
          uuid === 'lib-designed'
            ? Promise.resolve(entry)
            : Promise.resolve(null)) as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists: (async (key: string) =>
          key === 'xtts-lib-designed'
            ? ptExists(key)
            : qwenPtExists(key)) as unknown as ResolveDesignedVoiceDeps['ptExists'],
      },
    });

    expect(ptExists).toHaveBeenCalledWith('xtts-lib-designed');
    expect(qwenPtExists).not.toHaveBeenCalled(); // qwen arm skipped — `!qwenUnavailable` filter, unchanged.
    expect(coquiProvider.calls.length).toBeGreaterThan(0);
    expect(coquiProvider.calls[0].voiceName).toBe('xtts-lib-designed');
    expect(result.segments.length).toBeGreaterThan(0);
  });

  /* [DELTA-C2] vector 3 — the aftermath of `clearMismatchedDesignedVoices`
     (verify-designed-voice-language.ts), which deletes only `overrideTtsVoices
     .qwen` on a language mismatch, leaving a stranded coqui slot behind with
     NO qwen slot at all. This cast fixture IS that aftermath directly —
     proving the selection set never depends on a qwen slot's presence. */
  it('[DELTA-C2] vector 3 — post-clearMismatchedDesignedVoices: a character with ONLY a coqui slot (qwen slot already gone) still self-heals and renders', async () => {
    const provider = makeProvider();
    const entry = designedEntry();
    const readEntry = vi.fn(async () => entry);
    const ptExists = vi.fn(async () => true);

    const result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: coquiDesignedCast, // no overrideTtsVoices.qwen at all.
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui', // the book's own default, post-retarget — no reroute needed for this vector.
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists,
      },
    });

    expect(ptExists).toHaveBeenCalledWith('xtts-lib-designed');
    expect(provider.calls[0].voiceName).toBe('xtts-lib-designed');
    expect(result.segments.length).toBeGreaterThan(0);
  });

  /* Placebo-proof, half 2 (half 1 — UnresolvableClonedVoiceError is never
     constructed on the designed path — is pinned above by every test in
     this describe block completing without a rejection). This is the
     "two policies coexisting" regression this task exists to guard: a
     cloned voice in the SAME codebase (a different chapter, since a
     REVOKED cloned voice aborts a chapter before the designed pre-pass
     ever runs) must still fail loud, unaffected by this task's fail-soft
     additions to the sibling function. */
  it("placebo-proof — a cloned voice still fails loud (UnresolvableClonedVoiceError), unaffected by the designed resolver's new fail-soft coqui arm", async () => {
    const provider = makeProvider();
    const revokedEntry = {
      voiceUuid: 'lib-clone',
      name: 'Wren clone',
      provenance: 'cloned' as const,
      tags: [],
      pinned: false,
      engines: {},
      consent: {
        personName: 'Real Person',
        relationship: 'self' as const,
        permittedUse: 'personal' as const,
        attestedAt: '2026-01-01T00:00:00.000Z',
        attestedBy: 'Real Person',
        revokedAt: '2026-02-01T00:00:00.000Z',
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const readEntry = vi.fn(async (uuid: string) => (uuid === 'lib-clone' ? revokedEntry : null));
    const clonedCast: CastCharacter[] = [
      {
        id: 'wren',
        name: 'Wren',
        overrideTtsVoices: {
          qwen: { name: 'Wren (unused)', libraryUuid: 'lib-clone', provenance: 'cloned' },
        },
      },
    ];

    await expect(
      synthesiseChapter({
        sentences: [sentence(1, 'wren')],
        cast: clonedCast,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        cloneResolverDepsOverride: {
          readEntry: readEntry as unknown as ResolveChapterDeps['readEntry'],
        },
      }),
    ).rejects.toBeInstanceOf(UnresolvableClonedVoiceError);

    expect(provider.calls).toHaveLength(0); // fail-fast — the loud policy is untouched.
  });

  /* [D-I2] — scope the drop to the chapter, not the run. A soft failure in
     chapter 1 must not silently downgrade the SAME character's voice for
     the rest of the book: chapter 2 (the SAME `cast` array reference, a
     fresh `synthesiseChapter` call — mirroring how generation.ts reuses one
     `cast` across every chapter) must see the coqui slot exactly as it was
     handed in, not the chapter-1-mutated version. */
  it('[D-I2] a soft failure in chapter 1 does not persist into chapter 2 — the same cast array, reused, is untouched', async () => {
    const entry = designedEntry();
    const readEntry = vi.fn(async () => entry);
    const sharedCast = coquiDesignedCast; // the SAME array reference across both calls.

    // Chapter 1 — derive fails -> catalogue voice this chapter only.
    const ch1Provider = makeProvider();
    const ch1Result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: sharedCast,
      provider: ch1Provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      designedResolverDepsOverride: {
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists: vi.fn(async () => false),
        readDesignedMasterPcm: vi.fn(async () => null), // no retained clip -> soft fail.
      },
    });
    expect(ch1Provider.calls[0].voiceName).not.toBe('xtts-lib-designed');
    expect(ch1Result.segments.length).toBeGreaterThan(0);

    // Chapter 2 — the SAME cast array, a fresh call, this time healthy.
    // If chapter 1 had mutated `sharedCast[0].overrideTtsVoices` in place,
    // this chapter would ALSO render a catalogue voice — it doesn't.
    const ch2Provider = makeProvider();
    const ch2ReadEntry = vi.fn(async () => entry);
    const ch2Result = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: sharedCast,
      provider: ch2Provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      designedResolverDepsOverride: {
        readEntry: ch2ReadEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
        ptExists: vi.fn(async () => true), // healthy this time.
      },
    });
    expect(ch2Provider.calls[0].voiceName).toBe('xtts-lib-designed');
    expect(ch2Result.segments.length).toBeGreaterThan(0);
    // The original array's character object is unchanged too — proof this
    // task never mutates `c.overrideTtsVoices` in place.
    expect(sharedCast[0].overrideTtsVoices?.coqui?.libraryUuid).toBe('lib-designed');
  });
});

describe('synthesiseChapter — designed slot whose library entry is a revoked clone (#4952)', () => {
  it('refuses the chapter with the revoked reason, renders nothing, even though the .pt survives', async () => {
    const provider = makeProvider();
    const readEntry = vi.fn(async () => ({
      voiceUuid: 'lib-designed',
      name: 'copy',
      provenance: 'cloned',
      consent: { personName: 'Ada', revokedAt: '2026-03-01T00:00:00.000Z' },
    }));
    const err = await synthesiseChapter({
      sentences: [sentence(1, 'orin')],
      cast: designedCast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      designedResolverDepsOverride: {
        ptExists: vi.fn(async () => true),
        readEntry: readEntry as unknown as ResolveDesignedVoiceDeps['readEntry'],
      },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(UnresolvableClonedVoiceError);
    expect((err as Error).message).toContain('"Orin" (revoked)');
    expect(provider.calls).toHaveLength(0);
  });
});

/* #6423 — the cloned twin of "a corrupt derived xtts file": the clone resolver
   finds the present `.pt` healthy, so the repair comes from the load failure. */
describe('synthesiseChapter — a cloned voice with a corrupt derived xtts file (#6423)', () => {
  const run = async (opts: {
    badLoads: number;
    recording?: 'none' | 'unreadable';
    deriveStatus?: number;
    revokeOnLoad?: boolean;
  }) => {
    setLastKnownCoquiInstallState('ready');
    fetchMock.mockResolvedValue({ ok: true }); // the Qwen evict ahead of a Coqui derive.
    const provider = makeProvider();
    const synth = provider.synthesize.bind(provider);
    let bad = opts.badLoads;
    provider.synthesize = async (input) => {
      const out = await synth(input);
      if (bad-- > 0) {
        /* Revoked after the pre-pass read the entry, before the repair does. */
        if (opts.revokeOnLoad) {
          Object.assign(entry.consent, { revokedAt: '2026-01-02T00:00:00.000Z' });
        }
        throw new VoiceLoadFailedError(input.voiceName);
      }
      return out;
    };
    const entry = {
      voiceUuid: 'lib-clone',
      name: 'Wren clone',
      provenance: 'cloned' as const,
      tags: [],
      pinned: false,
      engines: { xtts: { status: 'ready' as const } },
      master: opts.recording === 'none' ? undefined : { durationSeconds: 8 },
      consent: {
        personName: 'Real Person',
        relationship: 'self' as const,
        permittedUse: 'personal' as const,
        attestedAt: '2026-01-01T00:00:00.000Z',
        attestedBy: 'Real Person',
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const deriveEngineArtifact = vi.fn(async (..._args: unknown[]) => {
      if (opts.deriveStatus !== undefined) {
        throw Object.assign(new Error('derive failed'), { status: opts.deriveStatus });
      }
      return {
        previewPcm: Buffer.alloc(10),
        sampleRate: 24000,
        coquiVersion: 'v2.0.5',
        modelId: '',
      };
    });
    const written: unknown[] = [];
    const updateEntry = vi.fn(
      async (_uuid: string, mutate: (fresh: typeof entry) => Promise<unknown>) => {
        const next = await mutate(entry);
        written.push(next);
        return next;
      },
    );
    const outcome = await synthesiseChapter({
      sentences: [sentence(1, 'wren')],
      cast: [
        {
          id: 'wren',
          name: 'Wren',
          overrideTtsVoices: {
            coqui: { name: 'xtts-lib-clone', libraryUuid: 'lib-clone', provenance: 'cloned' },
          },
        },
      ],
      provider,
      modelKey: 'coqui-xtts-v2',
      engine: 'coqui',
      cloneResolverDepsOverride: {
        readEntry: vi.fn(async () => entry) as unknown as ResolveChapterDeps['readEntry'],
        ptExists: vi.fn(async () => true),
        readMasterPcm: vi.fn(async () => {
          if (opts.recording === 'unreadable') throw new Error('ENOENT: master.wav');
          return { pcm: Buffer.alloc(1000), sampleRate: 24000, refText: '' };
        }),
        deriveEngineArtifact:
          deriveEngineArtifact as unknown as ResolveChapterDeps['deriveEngineArtifact'],
        updateEntry: updateEntry as unknown as ResolveChapterDeps['updateEntry'],
      },
    }).then(
      (result) => ({ result, error: undefined }),
      (error: Error) => ({ result: undefined, error }),
    );
    return { ...outcome, provider, deriveEngineArtifact, written };
  };

  it('is re-derived from the retained recording and the load retried', async () => {
    const { error, result, provider, deriveEngineArtifact } = await run({ badLoads: 1 });

    expect(error).toBeUndefined();
    expect(deriveEngineArtifact).toHaveBeenCalledTimes(1);
    expect(deriveEngineArtifact.mock.calls[0].slice(0, 2)).toEqual(['lib-clone', 'coqui']);
    expect(provider.calls.map((c) => c.voiceName)).toEqual(['xtts-lib-clone', 'xtts-lib-clone']);
    expect(result!.segments.length).toBeGreaterThan(0);
  });

  it('surfaces voice_load_failed when the re-derived file fails too, after one retry', async () => {
    const { error, provider, deriveEngineArtifact } = await run({ badLoads: Infinity });

    expect(error).toBeInstanceOf(VoiceLoadFailedError);
    expect((error as VoiceLoadFailedError).characterNames).toEqual(['Wren']);
    expect(deriveEngineArtifact).toHaveBeenCalledTimes(1);
    expect(provider.calls).toHaveLength(2);
  });

  it.each(['none', 'unreadable'] as const)(
    'surfaces voice_load_failed when the retained recording is %s',
    async (recording) => {
      const { error, deriveEngineArtifact } = await run({ badLoads: Infinity, recording });

      expect(error).toBeInstanceOf(VoiceLoadFailedError);
      expect(deriveEngineArtifact).not.toHaveBeenCalled();
    },
  );

  it('fails the chapter as derive-failed, unstamped, when the re-derive fails transiently', async () => {
    const { error, provider, deriveEngineArtifact, written } = await run({
      badLoads: Infinity,
      deriveStatus: 0,
    });

    expect(error).toBeInstanceOf(UnresolvableClonedVoiceError);
    expect((error as UnresolvableClonedVoiceError).broken).toEqual([
      { name: 'Wren', reason: 'derive-failed', engine: 'coqui' },
    ]);
    expect(deriveEngineArtifact).toHaveBeenCalledTimes(1);
    expect(provider.calls).toHaveLength(1);
    expect(written).toEqual([]);
  });

  it('fails the chapter and stamps the slot failed when the sidecar rejects the recording', async () => {
    const { error, provider, written } = await run({ badLoads: Infinity, deriveStatus: 400 });

    expect(error).toBeInstanceOf(UnresolvableClonedVoiceError);
    expect((error as UnresolvableClonedVoiceError).broken).toEqual([
      { name: 'Wren', reason: 'derive-failed', engine: 'coqui' },
    ]);
    expect(provider.calls).toHaveLength(1);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ engines: { xtts: { status: 'failed' } } });
  });

  it('fails the chapter as revoked when consent is revoked mid-chapter', async () => {
    const { error, provider, deriveEngineArtifact } = await run({
      badLoads: Infinity,
      revokeOnLoad: true,
    });

    expect(error).toBeInstanceOf(UnresolvableClonedVoiceError);
    expect((error as UnresolvableClonedVoiceError).broken).toEqual([
      { name: 'Wren', reason: 'revoked' },
    ]);
    expect(deriveEngineArtifact).not.toHaveBeenCalled();
    expect(provider.calls).toHaveLength(1);
  });
});

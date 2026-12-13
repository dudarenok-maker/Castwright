/* #5766 — a cast slot still labelled `designed` whose library entry is a clone
   (the #4952 auto-link relabels the entry, never the slot). Drives the REAL
   `synthesiseChapter` on a Russian book through the same prep the three render
   routes run (`markLinkedCloneSlots` -> `clearMismatchedDesignedVoices`), so
   every "is this a clone?" reader sees the same answer:

     1. an unrevoked linked copy renders with `cloned: true` and the book's
        language (it is NOT cleared, and not sent without a language);
     2. a revoked linked copy stops the chapter (UnresolvableClonedVoiceError),
        with Qwen available AND with `qwenUnavailable: true` (no silent swap to
        Coqui/Kokoro). */
import { describe, it, expect } from 'vitest';
import { synthesiseChapter, type CastCharacter } from './synthesise-chapter.js';
import { UnresolvableClonedVoiceError, type ResolveChapterDeps } from './clone-voice-resolver.js';
import { markLinkedCloneSlots } from './mark-linked-clone-slots.js';
import { clearMismatchedDesignedVoices } from './verify-designed-voice-language.js';
import type { VoiceLibraryEntry } from '../workspace/voice-library.js';
import type { SentenceOutput } from '../handoff/schemas.js';
import type { SynthesizeInput, SynthesizeOutput, TtsProvider } from './index.js';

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

const sentence = (id: number, characterId: string): SentenceOutput => ({
  id,
  chapterId: 1,
  characterId,
  text: 'Привет, это тестовое предложение.',
});

const linkedCast = (): CastCharacter[] => [
  {
    id: 'wren',
    name: 'Wren',
    gender: 'female',
    ttsEngine: 'qwen',
    overrideTtsVoices: {
      qwen: { name: 'qwen-lib-copy', libraryUuid: 'lib-copy', provenance: 'designed' },
    },
  },
];

/* #5858: the row an old book-2 keeps after the stale-link prune (owner decision 2026-12-13) - generated,
   no matchedFrom/matchFactors, voiceId its own id, voice fields kept, slot still 'designed'. */
const bookTwoPrunedCast = (): CastCharacter[] => [
  {
    id: 'wren-new',
    name: 'Wren',
    gender: 'female',
    voiceId: 'wren-new',
    voiceState: 'generated',
    ttsEngine: 'qwen',
    overrideTtsVoices: {
      qwen: { name: 'qwen-lib-copy', libraryUuid: 'lib-copy', provenance: 'designed' },
    },
  } as CastCharacter,
];

const entry = (revoked: boolean): VoiceLibraryEntry => ({
  voiceUuid: 'lib-copy',
  name: 'Wren copy',
  provenance: 'cloned',
  tags: [],
  pinned: false,
  engines: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  consent: {
    personName: 'Real Person',
    relationship: 'self',
    permittedUse: 'personal',
    attestedAt: '2026-01-01T00:00:00.000Z',
    attestedBy: 'Real Person',
    ...(revoked ? { revokedAt: '2026-02-01T00:00:00.000Z' } : {}),
  },
});

async function render(
  revoked: boolean,
  extra: { qwenUnavailable?: boolean } = {},
  build: () => CastCharacter[] = linkedCast,
) {
  const lib = entry(revoked);
  const cast = build();
  await markLinkedCloneSlots(cast, async (u) => (u === 'lib-copy' ? lib : null));
  const cleared = await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');
  const provider = makeProvider();
  const deps: Partial<ResolveChapterDeps> = {
    readEntry: async (u: string) => (u === 'lib-copy' ? lib : null),
    writeEntry: (async () => {}) as unknown as ResolveChapterDeps['writeEntry'],
    ptExists: async () => true,
  };
  const run = () =>
    synthesiseChapter({
      sentences: [sentence(1, cast[0].id)],
      cast,
      provider,
      modelKey: 'qwen3-tts-0.6b',
      engine: 'qwen',
      forbidKokoroFallback: true,
      coquiEligible: true,
      bookLanguage: 'ru',
      cloneResolverDepsOverride: deps,
      ...extra,
    });
  return { run, provider, cleared };
}

describe('#5766 linked clone copy on a Russian book — render', () => {
  it('an unrevoked linked copy is kept and renders cloned:true with the book language', async () => {
    const { run, provider, cleared } = await render(false);
    expect(cleared).toEqual([]);
    await run();
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(provider.calls[0].cloned).toBe(true);
    expect(provider.calls[0].language).toBe('ru');
  });

  it('a revoked linked copy stops the chapter with Qwen available', async () => {
    const { run, provider } = await render(true);
    await expect(run()).rejects.toBeInstanceOf(UnresolvableClonedVoiceError);
    expect(provider.calls).toHaveLength(0);
  });

  it('a revoked linked copy stops the chapter with qwenUnavailable (no swap to another voice)', async () => {
    const { run, provider } = await render(true, { qwenUnavailable: true });
    await expect(run()).rejects.toBeInstanceOf(UnresolvableClonedVoiceError);
    expect(provider.calls).toHaveLength(0);
  });
});

/* #5858 - the book-2 row the owner decision keeps: it renders only while the source clone's consent
   holds and stops the chapter once revoked (#5789). Pin only; no render code changes. */
describe('#5858 pruned book-2 linked-copy row — render', () => {
  it('(a) with an unrevoked copy renders cloned:true with the book language', async () => {
    const { run, provider, cleared } = await render(false, {}, bookTwoPrunedCast);
    expect(cleared).toEqual([]);
    await run();
    expect(provider.calls.length).toBeGreaterThan(0);
    expect(provider.calls[0].cloned).toBe(true);
    expect(provider.calls[0].language).toBe('ru');
  });

  it('(b) with a revoked copy stops the chapter with Qwen available', async () => {
    const { run, provider } = await render(true, {}, bookTwoPrunedCast);
    await expect(run()).rejects.toBeInstanceOf(UnresolvableClonedVoiceError);
    expect(provider.calls).toHaveLength(0);
  });

  it('(c) with a revoked copy and qwenUnavailable still stops (no swap to another voice)', async () => {
    const { run, provider } = await render(true, { qwenUnavailable: true }, bookTwoPrunedCast);
    await expect(run()).rejects.toBeInstanceOf(UnresolvableClonedVoiceError);
    expect(provider.calls).toHaveLength(0);
  });
});

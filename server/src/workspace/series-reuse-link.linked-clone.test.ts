/* #5811 — series-reuse linking through its DEFAULT cast loader. A book-1
   character whose qwen slot links to a `cloned` voice-library entry (a linked
   copy, #5766) must not denormalise its voice onto the matching book-2
   character: the link is stamped, the voice fields are not ("have to be cast").
   No `castLoader` is injected, so the real `createWorkspaceCastLoader()` runs
   with its `markLinkedCloneSlots` relabel; only the three workspace edges are
   mocked. Lives in its own file because vi.mock applies to a whole file. */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const findBookByBookId = vi.fn();
const readJson = vi.fn();
const readEntry = vi.fn();

vi.mock('./scan.js', () => ({
  findBookByBookId: (...a: unknown[]) => findBookByBookId(...a),
}));
vi.mock('./state-io.js', () => ({
  readJson: (...a: unknown[]) => readJson(...a),
}));
vi.mock('./voice-library.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./voice-library.js')>()),
  readEntry: (...a: unknown[]) => readEntry(...a),
}));

/* The fail-closed arm asks whether the voice's `.pt` exists; point it at a path the test controls. */
const ptDir = mkdtempSync(join(tmpdir(), 'series-reuse-pt-'));
vi.mock('./paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./paths.js')>();
  return { ...actual, qwenVoicePtPath: (name: string) => join(ptDir, `${name}.pt`) };
});
afterAll(() => rmSync(ptDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

import { applyStaleLinkPrune, linkSeriesReuseAtAnalysis, type LinkableCharacter } from './series-reuse-link.js';
import type { LibraryCharacterRecord } from './library-cast-scan.js';
import { synthesiseChapter, type CastCharacter } from '../tts/synthesise-chapter.js';
import { UnresolvableClonedVoiceError, type ResolveChapterDeps } from '../tts/clone-voice-resolver.js';
import { markLinkedCloneSlots } from '../tts/mark-linked-clone-slots.js';
import type { SynthesizeInput, SynthesizeOutput, TtsProvider } from '../tts/index.js';

const BOOK1 = 'book-1';
const BOOK2 = 'book-2';

const LIBRARY: LibraryCharacterRecord[] = [
  {
    bookId: BOOK1,
    bookTitle: 'Book One',
    character: { id: 'wren', name: 'Wren', gender: 'female', ageRange: 'teen', voiceId: 'wren' },
  },
];

const options = () => ({
  scanLibrary: async () => LIBRARY,
  resolveAuthorSeries: async () => ({ author: 'A', series: 'S' }),
  positions: async () =>
    new Map<string, number | null>([
      [BOOK1, 1],
      [BOOK2, 2],
    ]),
  /* deliberately NO castLoader: the default workspace loader is under test */
});

const entry = (provenance: 'cloned' | 'designed') => ({
  voiceUuid: 'lib-copy',
  name: 'copy',
  provenance,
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
  },
});

const book2Wren = (): LinkableCharacter[] => [
  { id: 'wren-new', name: 'Wren', gender: 'female', ageRange: 'teen' },
];

beforeEach(() => {
  rmSync(join(ptDir, 'qwen-lib-copy.pt'), { force: true });
  findBookByBookId.mockReset().mockResolvedValue({ bookDir: 'C:/books/book-1' });
  readJson.mockReset().mockResolvedValue({
    characters: [
      {
        id: 'wren',
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'qwen-lib-copy', libraryUuid: 'lib-copy', provenance: 'designed' },
        },
        voiceStyle: 'a poised teenage girl',
      },
    ],
  });
  readEntry.mockReset();
});

describe('series reuse link vs a linked copy of a cloned voice (#5811)', () => {
  it('(a) links the character but denormalises no voice from a linked clone copy', async () => {
    readEntry.mockResolvedValue(entry('cloned'));
    const chars = book2Wren();
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, chars, options());
    expect(linked).toBe(1);
    const wren = chars[0];
    expect(wren.matchedFrom?.bookId).toBe(BOOK1);
    expect(wren.matchedFrom?.characterId).toBe('wren');
    expect(wren.voiceId).toBe('wren');
    expect(wren.overrideTtsVoices).toBeUndefined();
    expect(wren.ttsEngine).toBeUndefined();
    expect(wren.voiceUuid).toBeUndefined();
  });

  it('(b) control: a designed entry still denormalises the qwen voice', async () => {
    readEntry.mockResolvedValue(entry('designed'));
    const chars = book2Wren();
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, chars, options());
    expect(linked).toBe(1);
    const wren = chars[0];
    expect(wren.matchedFrom?.characterId).toBe('wren');
    expect(wren.ttsEngine).toBe('qwen');
    expect(wren.overrideTtsVoices?.qwen?.name).toBe('qwen-lib-copy');
  });

  it('(c) this SAVE path fails closed: an unreadable manifest with the voice bytes on disk denormalises nothing', async () => {
    writeFileSync(join(ptDir, 'qwen-lib-copy.pt'), 'x');
    for (const unreadable of [() => readEntry.mockResolvedValue(null), () => readEntry.mockRejectedValue(new Error('boom'))]) {
      unreadable();
      const chars = book2Wren();
      expect(await linkSeriesReuseAtAnalysis(BOOK2, chars, options())).toBe(1);
      expect(chars[0].matchedFrom?.characterId).toBe('wren');
      expect(chars[0].overrideTtsVoices).toBeUndefined();
      expect(chars[0].ttsEngine).toBeUndefined();
    }
  });

  it('(d) control: no manifest AND no bytes still denormalises', async () => {
    readEntry.mockResolvedValue(null);
    const chars = book2Wren();
    expect(await linkSeriesReuseAtAnalysis(BOOK2, chars, options())).toBe(1);
    expect(chars[0].overrideTtsVoices?.qwen?.name).toBe('qwen-lib-copy');
  });
});

/* #5858 - the stale-link revert reads a linked copy of a cloned entry as cloned, so the row keeps
   its voice fields (owner decision 2026-12-13). The relabel runs on a copy: the row stays 'designed'. */
describe('stale-link revert vs a linked copy of a cloned voice (#5858)', () => {
  /* A link across two languages: the one removal that still takes a lent voice (plan 317). */
  const KEYS = new Map([['wren-new\u0000' + BOOK1, { otherLanguage: true as const }]]);
  const staleRow = (): LinkableCharacter => ({
    id: 'wren-new',
    name: 'Wren',
    voiceId: BOOK1,
    voiceState: 'reused',
    ttsEngine: 'qwen',
    voiceStyle: 'a poised teenage girl',
    voiceUuid: 'VOICE-UUID',
    overrideTtsVoices: {
      qwen: { name: 'qwen-lib-copy', libraryUuid: 'lib-copy', provenance: 'designed' },
    },
    matchedFrom: { bookId: BOOK1, characterId: 'wren', bookTitle: 'Book One', confidence: 0.9 },
    linkedVoice: {
      from: { bookId: BOOK1, characterId: 'wren' },
      voiceUuid: 'VOICE-UUID',
      ttsEngine: 'qwen',
      voiceStyle: 'a poised teenage girl',
      slots: { qwen: { name: 'qwen-lib-copy', libraryUuid: 'lib-copy' } },
    },
  });
  const expectWiped = (c: LinkableCharacter) => {
    expect(c.matchedFrom).toBeUndefined();
    expect(c.voiceState).toBe('generated');
    expect(c.overrideTtsVoices).toBeUndefined();
    expect(c.voiceStyle).toBeUndefined();
    expect(c.ttsEngine).toBeUndefined();
    expect(c.voiceUuid).toBeUndefined();
  };

  it('(a) keeps the voice fields of a linked copy of a cloned entry, slot NOT relabelled', async () => {
    readEntry.mockResolvedValue(entry('cloned'));
    const chars = [staleRow()];
    expect(await applyStaleLinkPrune(chars, KEYS)).toBe(1);
    const c = chars[0];
    expect(c.matchedFrom).toBeUndefined();
    expect(c.matchFactors).toBeUndefined();
    expect(c.voiceState).toBe('generated');
    expect(c.voiceId).toBe('wren-new');
    expect(c.ttsEngine).toBe('qwen');
    expect(c.voiceStyle).toBe('a poised teenage girl');
    expect(c.voiceUuid).toBe('VOICE-UUID');
    expect(c.overrideTtsVoices?.qwen?.name).toBe('qwen-lib-copy');
    expect(c.overrideTtsVoices?.qwen?.provenance).toBe('designed');
  });

  it('(b) control: a designed entry is wiped exactly as before', async () => {
    readEntry.mockResolvedValue(entry('designed'));
    const chars = [staleRow()];
    expect(await applyStaleLinkPrune(chars, KEYS)).toBe(1);
    expectWiped(chars[0]);
    expect(chars[0].voiceId).toBe('wren-new');
  });

  it('(c) fails closed: an unreadable manifest with the .pt on disk keeps the voice', async () => {
    writeFileSync(join(ptDir, 'qwen-lib-copy.pt'), 'x');
    for (const unreadable of [() => readEntry.mockResolvedValue(null), () => readEntry.mockRejectedValue(new Error('boom'))]) {
      unreadable();
      const chars = [staleRow()];
      expect(await applyStaleLinkPrune(chars, KEYS)).toBe(1);
      expect(chars[0].matchedFrom).toBeUndefined();
      expect(chars[0].ttsEngine).toBe('qwen');
      expect(chars[0].voiceUuid).toBe('VOICE-UUID');
      expect(chars[0].overrideTtsVoices?.qwen?.provenance).toBe('designed');
    }
  });

  it('(d) control: no manifest AND no .pt is wiped', async () => {
    readEntry.mockResolvedValue(null);
    const chars = [staleRow()];
    expect(await applyStaleLinkPrune(chars, KEYS)).toBe(1);
    expectWiped(chars[0]);
  });

  it('(e) a row already labelled cloned is still kept, with no manifest read', async () => {
    const chars = [staleRow()];
    chars[0].overrideTtsVoices = { qwen: { name: 'qwen-real', libraryUuid: 'lib-real', provenance: 'cloned' } };
    expect(await applyStaleLinkPrune(chars, KEYS)).toBe(1);
    expect(chars[0].ttsEngine).toBe('qwen');
    expect(chars[0].overrideTtsVoices?.qwen?.provenance).toBe('cloned');
    expect(readEntry).not.toHaveBeenCalled();
  });

  /* The chain composed: the prune KEEPS the linked copy, and the kept row still does not render once
     the source clone's consent is revoked (#5789). */
  it('(f) kept by the prune, then a revoked copy stops the chapter at render', async () => {
    const revoked = {
      ...entry('cloned'),
      consent: { ...entry('cloned').consent, revokedAt: '2026-02-01T00:00:00.000Z' },
    };
    readEntry.mockResolvedValue(revoked);
    const chars = [staleRow()];
    expect(await applyStaleLinkPrune(chars, KEYS)).toBe(1);
    expect(chars[0].matchedFrom).toBeUndefined();
    expect(chars[0].overrideTtsVoices?.qwen?.name).toBe('qwen-lib-copy');

    const cast = chars as unknown as CastCharacter[];
    await markLinkedCloneSlots(cast, async (u) => (u === 'lib-copy' ? (revoked as never) : null));
    const calls: SynthesizeInput[] = [];
    const provider: TtsProvider = {
      async synthesize(input: SynthesizeInput): Promise<SynthesizeOutput> {
        calls.push(input);
        return { pcm: Buffer.alloc(4800, 0), sampleRate: 24000, mimeType: 'audio/pcm' };
      },
    };
    await expect(
      synthesiseChapter({
        sentences: [{ id: 1, chapterId: 1, characterId: 'wren-new', text: 'Привет, это тестовое предложение.' }],
        cast,
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
        forbidKokoroFallback: true,
        coquiEligible: true,
        bookLanguage: 'ru',
        cloneResolverDepsOverride: {
          readEntry: async (u: string) => (u === 'lib-copy' ? (revoked as never) : null),
          writeEntry: (async () => {}) as unknown as ResolveChapterDeps['writeEntry'],
          ptExists: async () => true,
        },
      }),
    ).rejects.toBeInstanceOf(UnresolvableClonedVoiceError);
    expect(calls).toHaveLength(0);
  });
});

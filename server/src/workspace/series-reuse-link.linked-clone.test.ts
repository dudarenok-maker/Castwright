/* #5811 — series-reuse linking through its DEFAULT cast loader. A book-1
   character whose qwen slot links to a `cloned` voice-library entry (a linked
   copy, #5766) must not denormalise its voice onto the matching book-2
   character: the link is stamped, the voice fields are not ("have to be cast").
   No `castLoader` is injected, so the real `createWorkspaceCastLoader()` runs
   with its `markLinkedCloneSlots` relabel; only the three workspace edges are
   mocked. Lives in its own file because vi.mock applies to a whole file. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const findBookByBookId = vi.fn();
const readJson = vi.fn();
const readEntry = vi.fn();

vi.mock('./scan.js', () => ({
  findBookByBookId: (...a: unknown[]) => findBookByBookId(...a),
}));
vi.mock('./state-io.js', () => ({
  readJson: (...a: unknown[]) => readJson(...a),
}));
vi.mock('./voice-library.js', () => ({
  readEntry: (...a: unknown[]) => readEntry(...a),
}));

import { linkSeriesReuseAtAnalysis, type LinkableCharacter } from './series-reuse-link.js';
import type { LibraryCharacterRecord } from './library-cast-scan.js';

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
});

/* srv-13 / plan 126 Facet A — analysis-time cross-book reuse linking.

   Unit-level: drives linkSeriesReuseAtAnalysis with injected scanners so the
   matcher + guards are exercised without a real workspace. Asserts:
     - a later book whose new character recurs by name against a prior
       (earlier-position) confirmed character gets matchedFrom + a unified
       voiceId + voiceState:'reused' + the denormalised bespoke qwen voice;
     - a notLinkedTo pair is never auto-linked;
     - the earliest (origin) book gets no links;
     - unknown-male/female buckets and already-linked / tuned characters are
       left alone. */

import { describe, it, expect } from 'vitest';
import {
  applyStaleLinkPrune,
  linkSeriesReuseAtAnalysis,
  staleReuseLinkKeys,
  type LinkableCharacter,
  type LinkSeriesReuseOptions,
} from './series-reuse-link.js';

/* Plan 291 (#4031, Task 24): the one-call `pruneStaleReuseLinks` is gone (its last
   production caller was the subset job's lock-free prune). The prune is its two
   halves, as `materialisePriorAtRunStart` runs them; these tests drive exactly that. */
const pruneStaleReuseLinks = async (
  bookId: string,
  characters: LinkableCharacter[],
  options: LinkSeriesReuseOptions = {},
): Promise<number> => applyStaleLinkPrune(characters, await staleReuseLinkKeys(bookId, characters, options));
import { characterSchema } from '../handoff/schemas.js';
import type { LibraryCharacterRecord } from './library-cast-scan.js';

const AUTHOR = 'A';
const SERIES = 'S';
const BOOK1 = 'book-1';
const BOOK2 = 'book-2';

/* Prior confirmed cast living in book-1 (seriesPosition 1). Wren carries the
   designed qwen voice; Marlow is plain. */
const PRIOR_LIBRARY: LibraryCharacterRecord[] = [
  {
    bookId: BOOK1,
    bookTitle: 'Book One',
    character: {
      id: 'wren',
      name: 'Wren',
      gender: 'female',
      ageRange: 'teen',
      voiceId: 'wren',
    },
  },
  {
    bookId: BOOK1,
    bookTitle: 'Book One',
    character: { id: 'marlow', name: 'Marlow', gender: 'male', ageRange: 'teen' },
  },
];

function baseOptions(overrides: Partial<LinkSeriesReuseOptions> = {}): LinkSeriesReuseOptions {
  return {
    scanLibrary: async () => PRIOR_LIBRARY,
    resolveAuthorSeries: async () => ({ author: AUTHOR, series: SERIES }),
    positions: async () =>
      new Map<string, number | null>([
        [BOOK1, 1],
        [BOOK2, 2],
      ]),
    /* Source cast loader for the bespoke-voice denormalisation: book-1's Wren
       owns the qwen voice. */
    castLoader: async (bookId: string) =>
      bookId === BOOK1
        ? [
            {
              id: 'wren',
              ttsEngine: 'qwen',
              overrideTtsVoices: { qwen: { name: 'voice_wren' } },
              voiceStyle: 'a poised, confident teenage girl',
            },
          ]
        : null,
    ...overrides,
  };
}

describe('linkSeriesReuseAtAnalysis (plan 126 Facet A)', () => {
  it('links a recurring same-name character and unifies voiceId + denormalises voice', async () => {
    const characters: LinkableCharacter[] = [
      { id: 'wren-new', name: 'Wren', gender: 'female', ageRange: 'teen' },
      { id: 'newbie', name: 'Pell', gender: 'male' }, // no prior match
    ];
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, characters, baseOptions());
    expect(linked).toBe(1);

    const wren = characters[0];
    expect(wren.matchedFrom?.bookId).toBe(BOOK1);
    expect(wren.matchedFrom?.characterId).toBe('wren');
    expect(wren.voiceId).toBe('wren');
    expect(wren.voiceState).toBe('reused');
    /* Bespoke voice + persona denormalised from the source book (srv-18). */
    expect(wren.ttsEngine).toBe('qwen');
    expect(wren.overrideTtsVoices?.qwen?.name).toBe('voice_wren');
    expect(wren.voiceStyle).toBe('a poised, confident teenage girl');
    /* Prior name unioned into aliases (already same name → dropped as self). */
    expect(wren.aliases).toBeUndefined();

    /* Non-matching character untouched. */
    expect(characters[1].matchedFrom).toBeUndefined();
  });

  /* #6243 — Bob holds Wren's voice id from an old Assign. That id is a definitive match for Wren
     only; the order of the rows must not matter, because the pass links Wren as it goes. */
  it.each([[['wren', 'bob']], [['bob', 'wren']]])(
    'does not link a row to the owner of a voice id it only borrowed (%s)',
    async (order) => {
      const rows: Record<string, LinkableCharacter> = {
        wren: { id: 'wren', name: 'Wren', gender: 'female', ageRange: 'teen' },
        bob: { id: 'bob', name: 'Bob', gender: 'male', voiceId: 'wren' },
      };
      const linked = await linkSeriesReuseAtAnalysis(BOOK2, order.map((id) => rows[id]), baseOptions());
      expect(linked).toBe(1);
      expect(rows.wren.matchedFrom?.characterId).toBe('wren');
      expect(rows.bob.matchedFrom).toBeUndefined();
    },
  );

  /* The row Bob borrowed from takes a new voice id when the pass links it. */
  it('still knows a borrowed voice id after the row it came from was linked', async () => {
    const source: LinkableCharacter = {
      id: 'x',
      name: 'Wren',
      voiceId: 'marlow',
      /* Plan 317: with no uuid its file would go by `voiceId`, and the pass would not link it. */
      voiceUuid: 'x-uuid',
      overrideTtsVoices: { qwen: { name: 'qwen-x' } },
      notLinkedTo: [{ bookId: BOOK1, characterId: 'marlow' }],
    };
    const bob: LinkableCharacter = { id: 'bob', name: 'Bob', voiceId: 'marlow' };
    await linkSeriesReuseAtAnalysis(BOOK2, [source, bob], baseOptions());
    expect(source.voiceId).toBe('wren');
    expect(bob.matchedFrom).toBeUndefined();
  });

  it('never auto-links a notLinkedTo pair', async () => {
    const characters: LinkableCharacter[] = [
      {
        id: 'wren-adult',
        name: 'Wren',
        gender: 'female',
        ageRange: 'adult',
        notLinkedTo: [{ bookId: BOOK1, characterId: 'wren' }],
      },
    ];
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, characters, baseOptions());
    expect(linked).toBe(0);
    expect(characters[0].matchedFrom).toBeUndefined();
    expect(characters[0].voiceState).toBeUndefined();
  });

  it('produces no links for the earliest (origin) book', async () => {
    /* book-1 IS the earliest — there is no lower-positioned prior to match
       against, so the pass is a no-op even though the library is non-empty. */
    const characters: LinkableCharacter[] = [
      { id: 'wren', name: 'Wren', gender: 'female', ageRange: 'teen' },
    ];
    const linked = await linkSeriesReuseAtAnalysis(BOOK1, characters, baseOptions());
    expect(linked).toBe(0);
    expect(characters[0].matchedFrom).toBeUndefined();
  });

  it('skips unknown-male/female buckets and already-linked characters', async () => {
    const characters: LinkableCharacter[] = [
      { id: 'unknown-female', name: 'Wren' }, // bucket — never reused
      {
        id: 'wren-prelinked',
        name: 'Wren',
        matchedFrom: { bookId: 'other', characterId: 'x', confidence: 1 },
      },
    ];
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, characters, baseOptions());
    expect(linked).toBe(0);
    expect(characters[0].matchedFrom).toBeUndefined();
    /* Existing link preserved, not overwritten. */
    expect(characters[1].matchedFrom?.bookId).toBe('other');
  });

  it('does not demote a tuned voice to reused but still stamps the link', async () => {
    const characters: LinkableCharacter[] = [
      { id: 'wren-tuned', name: 'Wren', gender: 'female', ageRange: 'teen', voiceState: 'tuned' },
    ];
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, characters, baseOptions());
    expect(linked).toBe(1);
    expect(characters[0].matchedFrom?.bookId).toBe(BOOK1);
    expect(characters[0].voiceState).toBe('tuned');
  });

  it('returns 0 for a standalone / out-of-library book', async () => {
    const characters: LinkableCharacter[] = [{ id: 'x', name: 'Wren' }];
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, characters, {
      ...baseOptions(),
      resolveAuthorSeries: async () => null,
    });
    expect(linked).toBe(0);
  });

  /* Stable-key continuity — the narrator (and any character that keeps its
     deterministic voiceId/id across books) must link even when the analyzer
     renames it to something with ZERO name-token overlap with the prior. This
     is The Riptide narrator regression: prior books call it "Narrator", this
     book's analysis named it "Author" → the name scorer's 0.34 floor drops it,
     so the bespoke qwen voice silently fails to carry over. */
  it('links by stable voiceId even when the name has no token overlap (narrator rename)', async () => {
    const NARRATOR_LIBRARY: LibraryCharacterRecord[] = [
      {
        bookId: BOOK1,
        bookTitle: 'Book One',
        character: { id: 'narrator', name: 'Narrator', voiceId: 'narrator' },
      },
    ];
    const options: LinkSeriesReuseOptions = {
      scanLibrary: async () => NARRATOR_LIBRARY,
      resolveAuthorSeries: async () => ({ author: AUTHOR, series: SERIES }),
      positions: async () =>
        new Map<string, number | null>([
          [BOOK1, 1],
          [BOOK2, 2],
        ]),
      castLoader: async (bookId: string) =>
        bookId === BOOK1
          ? [
              {
                id: 'narrator',
                ttsEngine: 'qwen',
                overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
                voiceStyle: 'a warm, articulate British narrator',
              },
            ]
          : null,
    };

    /* Analyzer renamed the narrator to "Author" but kept the stable id/voiceId. */
    const characters: LinkableCharacter[] = [
      { id: 'narrator', name: 'Author', voiceId: 'narrator', voiceState: 'tuned' },
    ];
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, characters, options);

    expect(linked).toBe(1);
    const narrator = characters[0];
    expect(narrator.matchedFrom?.bookId).toBe(BOOK1);
    expect(narrator.matchedFrom?.characterId).toBe('narrator');
    expect(narrator.ttsEngine).toBe('qwen');
    expect(narrator.overrideTtsVoices?.qwen?.name).toBe('qwen-narrator');
    expect(narrator.voiceStyle).toBe('a warm, articulate British narrator');
    /* A user-tuned voiceState is not demoted, but the link still stamps. */
    expect(narrator.voiceState).toBe('tuned');
  });

  /* A stable-key match must still respect an explicit notLinkedTo decision —
     the user's "not the same person" marker overrides even an id match. */
  it('does not stable-key link a notLinkedTo pair', async () => {
    const NARRATOR_LIBRARY: LibraryCharacterRecord[] = [
      {
        bookId: BOOK1,
        bookTitle: 'Book One',
        character: { id: 'narrator', name: 'Narrator', voiceId: 'narrator' },
      },
    ];
    const options: LinkSeriesReuseOptions = {
      scanLibrary: async () => NARRATOR_LIBRARY,
      resolveAuthorSeries: async () => ({ author: AUTHOR, series: SERIES }),
      positions: async () =>
        new Map<string, number | null>([
          [BOOK1, 1],
          [BOOK2, 2],
        ]),
      castLoader: async () => null,
    };
    const characters: LinkableCharacter[] = [
      {
        id: 'narrator',
        name: 'Author',
        voiceId: 'narrator',
        notLinkedTo: [{ bookId: BOOK1, characterId: 'narrator' }],
      },
    ];
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, characters, options);
    expect(linked).toBe(0);
    expect(characters[0].matchedFrom).toBeUndefined();
  });

  /* fs-61 regression (2026-07-07): the per-language Coalfall demo books all
     share `author: "Castwright"` + the synthetic `series: "Standalones"`
     folder name, so an (author, series) match alone treated them as series-
     mates — auto-linking a Spanish/Russian character to the English book's
     Qwen voice. Qwen bakes its design language into the .pt, so the reused
     voice read the wrong language (garbled audio). isStandaloneBookId must
     veto the link even when author+series otherwise match. */
  it('never links between two standalones sharing the synthetic "Standalones" series', async () => {
    const characters: LinkableCharacter[] = [
      { id: 'wren-new', name: 'Wren', gender: 'female', ageRange: 'teen' },
    ];
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, characters, {
      ...baseOptions(),
      isStandaloneBookId: async () => true,
    });
    expect(linked).toBe(0);
    expect(characters[0].matchedFrom).toBeUndefined();
  });

  /* fs-61 defense-in-depth: a language mismatch vetoes a link even between
     two REAL (non-standalone) series-mates — Qwen bakes its design language
     into the .pt, so this must never depend solely on the standalone check. */
  it('never links across a language boundary, even within a real series', async () => {
    const characters: LinkableCharacter[] = [
      { id: 'wren-new', name: 'Wren', gender: 'female', ageRange: 'teen' },
    ];
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, characters, {
      ...baseOptions(),
      resolveBookLanguage: async (id) => (id === BOOK1 ? 'en' : 'es'),
    });
    expect(linked).toBe(0);
    expect(characters[0].matchedFrom).toBeUndefined();
  });
});

/* pruneStaleReuseLinks — a matchedFrom on a prior row whose target is no longer a
   same-author / same-series EARLIER book is stale. It happens when a book is
   re-homed to another series or made standalone after the link was stamped (the
   Coalfall / narrator regression, 2026-06-09): the narrator stayed linked to a
   Shannon-Messenger book after the book moved to Castwright/Standalones, and
   neither re-analysis (preserves links by design) nor the UI unmatch (rejects
   non-series-mates) could clear it. */
describe('pruneStaleReuseLinks', () => {
  const COALFALL = 'castwright__standalones__coalfall';
  const BONUS = 'shannon__keeper__bonus';
  const KEEPER1 = 'shannon__keeper__book1';
  const KEEPER2 = 'shannon__keeper__book2';
  const META: Record<string, { author: string; series: string } | null> = {
    [COALFALL]: { author: 'Castwright', series: 'Standalones' },
    [BONUS]: { author: 'Della Renwick', series: 'The Hollow Tide' },
    [KEEPER1]: { author: 'Della Renwick', series: 'The Hollow Tide' },
    [KEEPER2]: { author: 'Della Renwick', series: 'The Hollow Tide' },
  };
  const opts = (): LinkSeriesReuseOptions => ({
    resolveAuthorSeries: async (id) => META[id] ?? null,
    positions: async () =>
      new Map<string, number | null>([
        [BONUS, 1],
        [KEEPER1, 1],
        [KEEPER2, 2],
        [COALFALL, null],
      ]),
    /* The rows here have a designed voice with no uuid, which is copied before the link goes. */
    copyVoice: async () => ({
      voiceUuid: 'COPY',
      key: 'qwen-COPY',
      emotions: [],
      undo: async () => {},
    }),
  });

  it('drops a cross-series stale link and keeps the voice as her own', async () => {
    const chars: LinkableCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        voiceId: 'narrator',
        voiceState: 'reused',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
        voiceStyle: 'British female',
        matchedFrom: { bookId: BONUS, characterId: 'narrator', bookTitle: 'Bonus', confidence: 0.92 },
      },
    ];
    const dropped = await pruneStaleReuseLinks(COALFALL, chars, opts());
    expect(dropped).toBe(1);
    const n = chars[0];
    expect(n.matchedFrom).toBeFalsy();
    expect(n.voiceState).toBe('generated');
    expect(n.voiceId).toBe('narrator');
    expect(n.ownVoiceId).toBe('narrator');
    expect(n.overrideTtsVoices?.qwen?.name).toBe('qwen-COPY');
    expect(n.voiceUuid).toBe('COPY');
    expect(n.voiceStyle).toBe('British female');
  });
  it('keeps a valid same-series earlier-book link', async () => {
    const chars: LinkableCharacter[] = [
      {
        id: 'wren',
        name: 'Wren',
        voiceState: 'reused',
        matchedFrom: { bookId: KEEPER1, characterId: 'wren', bookTitle: 'Book One', confidence: 1 },
      },
    ];
    const dropped = await pruneStaleReuseLinks(KEEPER2, chars, opts());
    expect(dropped).toBe(0);
    expect(chars[0].matchedFrom?.bookId).toBe(KEEPER1);
    expect(chars[0].voiceState).toBe('reused');
  });

  it('drops a forward/sideways same-series link (target not strictly earlier)', async () => {
    /* book-1 wrongly linked to book-2 (later) — the linker only makes
       earlier-only links, so a preserved forward link is stale. */
    const chars: LinkableCharacter[] = [
      {
        id: 'wren',
        name: 'Wren',
        voiceState: 'reused',
        matchedFrom: { bookId: KEEPER2, characterId: 'wren', bookTitle: 'Book Two', confidence: 1 },
      },
    ];
    const dropped = await pruneStaleReuseLinks(KEEPER1, chars, opts());
    expect(dropped).toBe(1);
    expect(chars[0].matchedFrom).toBeFalsy();
  });

  it('drops the stale badge but preserves a user-tuned voice', async () => {
    const chars: LinkableCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        voiceState: 'tuned',
        overrideTtsVoices: { qwen: { name: 'my-custom-voice' } },
        matchedFrom: { bookId: BONUS, characterId: 'narrator', bookTitle: 'Bonus', confidence: 0.9 },
      },
    ];
    const dropped = await pruneStaleReuseLinks(COALFALL, chars, opts());
    expect(dropped).toBe(1);
    expect(chars[0].matchedFrom).toBeFalsy();
    /* User's own voice is untouched — only the stale link badge is removed. */
    expect(chars[0].voiceState).toBe('tuned');
    /* The same voice, on a key of its own: the old one went by the voice id. */
    expect(chars[0].overrideTtsVoices?.qwen?.name).toBe('qwen-COPY');
  });

  it('is a no-op when there are no links to check', async () => {
    const chars: LinkableCharacter[] = [{ id: 'oduvan', name: 'Oduvan', voiceState: 'generated' }];
    expect(await pruneStaleReuseLinks(COALFALL, chars, opts())).toBe(0);
  });

  /* fs-61 regression (2026-07-07): two DIFFERENT standalone books (e.g. the
     English and Spanish Coalfall demo books) both resolve to the same
     (author: "Castwright", series: "Standalones") pair — that placeholder
     match must never count as "same series" continuity. Without the
     isStandaloneBookId veto, this stale link would be KEPT (sameSeries
     would be true) instead of dropped. */
  it('drops a stale link between two standalones sharing the synthetic series', async () => {
    const SIBLING = 'castwright__standalones__el-encargo-de-coalfall';
    const chars: LinkableCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrador',
        voiceState: 'reused',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
        matchedFrom: {
          bookId: SIBLING,
          characterId: 'narrator',
          bookTitle: 'El Encargo de Coalfall',
          confidence: 1,
        },
      },
    ];
    const dropped = await pruneStaleReuseLinks(COALFALL, chars, {
      ...opts(),
      resolveAuthorSeries: async (id) =>
        id === SIBLING ? { author: 'Castwright', series: 'Standalones' } : (META[id] ?? null),
      isStandaloneBookId: async (id) => id === COALFALL || id === SIBLING,
    });
    expect(dropped).toBe(1);
    expect(chars[0].matchedFrom).toBeFalsy();
    expect(chars[0].voiceState).toBe('generated');
  });

  /* fs-61 defense-in-depth: a stale link across a language boundary must be
     dropped even between two real (non-standalone) same-series books — the
     language veto is independent of the standalone/author/series checks. */
  it('drops a stale link across a language boundary within a real series', async () => {
    const chars: LinkableCharacter[] = [
      {
        id: 'wren',
        name: 'Wren',
        voiceState: 'reused',
        matchedFrom: { bookId: KEEPER1, characterId: 'wren', bookTitle: 'Book One', confidence: 1 },
      },
    ];
    const dropped = await pruneStaleReuseLinks(KEEPER2, chars, {
      ...opts(),
      resolveBookLanguage: async (id) => (id === KEEPER1 ? 'fr' : 'en'),
    });
    expect(dropped).toBe(1);
    expect(chars[0].matchedFrom).toBeFalsy();
  });
});

/* srv-43 — voiceUuid propagation through series reuse and clearStaleLink. */
describe('srv-43: voiceUuid propagation', () => {
  /* A prior confirmed character in book-1 carries voiceUuid 'U1'. After
     linkSeriesReuseAtAnalysis runs on book-2, the matched character should
     inherit that same uuid so both books resolve to ONE .pt file. */
  it('reused character inherits the source voiceUuid via projectVoice', async () => {
    const PRIOR_WITH_UUID: LibraryCharacterRecord[] = [
      {
        bookId: BOOK1,
        bookTitle: 'Book One',
        character: {
          id: 'wren',
          name: 'Wren',
          gender: 'female',
          ageRange: 'teen',
          voiceId: 'wren',
          voiceUuid: 'U1',
        },
      },
    ];
    const options: LinkSeriesReuseOptions = {
      ...baseOptions(),
      scanLibrary: async () => PRIOR_WITH_UUID,
      castLoader: async (bookId: string) =>
        bookId === BOOK1
          ? [
              {
                id: 'wren',
                ttsEngine: 'qwen' as const,
                voiceUuid: 'U1',
                overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
                voiceStyle: 'a poised, confident teenage girl',
              },
            ]
          : null,
    };

    const characters: LinkableCharacter[] = [{ id: 'wren', name: 'Wren', gender: 'female', ageRange: 'teen' }];
    const linked = await linkSeriesReuseAtAnalysis(BOOK2, characters, options);
    expect(linked).toBe(1);
    expect(characters[0].voiceUuid).toBe('U1');
  });

  /* Plan 317: a removed link takes no voice, so the uuid her designed voice plays from stays. */
  it('clearStaleLink on a reused character keeps the voice she plays, with its voiceUuid', async () => {
    const chars: LinkableCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        voiceId: 'narrator',
        voiceUuid: 'OLD-UUID',
        voiceState: 'reused',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
        voiceStyle: 'British female',
        matchedFrom: { bookId: BOOK1, characterId: 'narrator', bookTitle: 'Book One', confidence: 0.9 },
      },
    ];

    /* pruneStaleReuseLinks calls clearStaleLink — drive it through the public API. */
    const droppedCount = await pruneStaleReuseLinks(BOOK2, chars, {
      resolveAuthorSeries: async (id) => (id === BOOK2 ? { author: AUTHOR, series: SERIES } : null),
      positions: async () =>
        new Map<string, number | null>([
          [BOOK1, 1],
          [BOOK2, 2],
        ]),
    });
    expect(droppedCount).toBe(1);
    expect(chars[0].voiceUuid).toBe('OLD-UUID');
    expect(chars[0].overrideTtsVoices?.qwen?.name).toBe('qwen-narrator');
    expect(chars[0].voiceState).toBe('generated');
    expect(chars[0].ownVoiceId).toBe('narrator');
  });

  /* A tuned/locked character keeps its voiceUuid when clearStaleLink is called —
     only the stale badge is stripped, not the user-owned voice identity. */
  it('clearStaleLink on a tuned character preserves voiceUuid', async () => {
    const chars: LinkableCharacter[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        voiceUuid: 'TUNED-UUID',
        voiceState: 'tuned',
        overrideTtsVoices: { qwen: { name: 'my-custom-voice' } },
        matchedFrom: { bookId: BOOK1, characterId: 'narrator', bookTitle: 'Book One', confidence: 0.9 },
      },
    ];

    const droppedCount = await pruneStaleReuseLinks(BOOK2, chars, {
      resolveAuthorSeries: async (id) => (id === BOOK2 ? { author: AUTHOR, series: SERIES } : null),
      positions: async () =>
        new Map<string, number | null>([
          [BOOK1, 1],
          [BOOK2, 2],
        ]),
    });
    expect(droppedCount).toBe(1);
    /* tuned voice keeps its uuid */
    expect(chars[0].voiceUuid).toBe('TUNED-UUID');
    expect(chars[0].voiceState).toBe('tuned');
  });
});

/* GATE 2 D-2 — clearStaleLink was the last unguarded destructive write on the
   consent surface. A `voiceState: 'reused'` character whose link went stale
   had its voice fields wiped unconditionally, cloned slot included, silently
   and at analysis time: a real person's consented voice simply gone from the
   book after a re-analysis, with the next render reading their lines in a
   catalogue voice.

   The sibling half of this same file's reuse machinery already refuses the
   symmetric operation — `resolveReusedVoiceFields` declines to hydrate a
   character carrying a cloned slot — so this closes the destructive half with
   the same FAIL-SAFE predicate. */
describe('GATE 2 D-2: clearStaleLink never erases a cloned voice', () => {
  const stalePrune = (chars: LinkableCharacter[]) =>
    pruneStaleReuseLinks(BOOK2, chars, {
      resolveAuthorSeries: async (id) => (id === BOOK2 ? { author: AUTHOR, series: SERIES } : null),
      positions: async () =>
        new Map<string, number | null>([
          [BOOK1, 1],
          [BOOK2, 2],
        ]),
    });

  it('[D-2] a reused character carrying a CLONED slot keeps its voice when the link goes stale', async () => {
    const chars: LinkableCharacter[] = [
      {
        id: 'gran',
        name: 'Gran',
        voiceId: 'gran',
        voiceUuid: 'CLONE-UUID',
        voiceState: 'reused',
        ttsEngine: 'coqui',
        overrideTtsVoices: {
          coqui: { name: 'xtts-lib-1', libraryUuid: 'lib-1', provenance: 'cloned' },
        },
        voiceStyle: 'a warm, unhurried woman',
        matchedFrom: { bookId: BOOK1, characterId: 'gran', bookTitle: 'Book One', confidence: 0.9 },
      },
    ];

    const droppedCount = await stalePrune(chars);
    expect(droppedCount).toBe(1);

    /* The dead link IS cleared — the row stops advertising a source that no
       longer qualifies. */
    expect(chars[0].matchedFrom).toBeFalsy();
    expect(chars[0].voiceState).toBe('generated');
    /* …but every field the clone needs to keep rendering survives. */
    expect(chars[0].overrideTtsVoices?.coqui?.provenance).toBe('cloned');
    expect(chars[0].overrideTtsVoices?.coqui?.libraryUuid).toBe('lib-1');
    expect(chars[0].ttsEngine).toBe('coqui');
    expect(chars[0].voiceUuid).toBe('CLONE-UUID');
    expect(chars[0].voiceStyle).toBe('a warm, unhurried woman');
  });

  it('[D-2] protects a MALFORMED cloned slot too (fail-safe: provenance only)', async () => {
    /* The discriminating case for the predicate choice: with a
       uuid-validating resolution test here, a cloned slot carrying no usable
       libraryUuid would read as "not cloned" and be erased — the exact
       silent-deletion shape the fail-safe pair exists to prevent. */
    const chars: LinkableCharacter[] = [
      {
        id: 'gran',
        name: 'Gran',
        voiceState: 'reused',
        overrideTtsVoices: { coqui: { name: 'xtts-lib-1', provenance: 'cloned' } },
        matchedFrom: { bookId: BOOK1, characterId: 'gran', bookTitle: 'Book One', confidence: 0.9 },
      },
    ];

    expect(await stalePrune(chars)).toBe(1);
    expect(chars[0].overrideTtsVoices?.coqui?.provenance).toBe('cloned');
  });

  it('[D-2] across two languages a reused character with a DESIGNED slot still reverts (the guard is cloned-only)', async () => {
    /* The control: without this, "the fields survived" could just mean the
       revert stopped working for everyone. */
    const chars: LinkableCharacter[] = [
      {
        id: 'wren',
        name: 'Wren',
        voiceUuid: 'DESIGNED-UUID',
        voiceState: 'reused',
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'qwen-wren', libraryUuid: 'lib-2', provenance: 'designed' },
        },
        matchedFrom: { bookId: BOOK1, characterId: 'wren', bookTitle: 'Book One', confidence: 0.9 },
        linkedVoice: {
          from: { bookId: BOOK1, characterId: 'wren' },
          voiceUuid: 'DESIGNED-UUID',
          ttsEngine: 'qwen',
          slots: { qwen: { name: 'qwen-wren', libraryUuid: 'lib-2' } },
        },
      },
    ];

    const acrossLanguages = await pruneStaleReuseLinks(BOOK2, chars, {
      resolveAuthorSeries: async (id) => (id === BOOK2 ? { author: AUTHOR, series: SERIES } : null),
      positions: async () => new Map<string, number | null>([[BOOK2, 2]]),
      resolveBookLanguage: async (id) => (id === BOOK2 ? 'en' : 'es'),
    });
    expect(acrossLanguages).toBe(1);
    expect(chars[0].overrideTtsVoices).toBeUndefined();
    expect(chars[0].voiceUuid).toBeUndefined();
    expect(chars[0].ttsEngine).toBeUndefined();
  });
});

/* #4031 Task 8 — the prune split in two so the slow half (library scans) runs
   OUTSIDE the cast lock and the cheap half is applied to the cast.json re-read
   UNDER it: `staleReuseLinkKeys` decides, `applyStaleLinkPrune` applies. */
describe('staleReuseLinkKeys / applyStaleLinkPrune', () => {
  const HOME = 'castwright__standalones__coalfall';
  const OTHER_SERIES = 'shannon__keeper__bonus';
  const META: Record<string, { author: string; series: string } | null> = {
    [HOME]: { author: 'Castwright', series: 'Standalones' },
    [OTHER_SERIES]: { author: 'Della Renwick', series: 'The Hollow Tide' },
  };
  const opts = (): LinkSeriesReuseOptions => ({
    resolveAuthorSeries: async (id) => META[id] ?? null,
    positions: async () => new Map<string, number | null>([[OTHER_SERIES, 1], [HOME, null]]),
  });
  const staleRow = (): LinkableCharacter => ({
    id: 'narrator',
    name: 'Narrator',
    voiceId: 'narrator',
    voiceState: 'reused',
    matchedFrom: { bookId: OTHER_SERIES, characterId: 'narrator', bookTitle: 'Bonus', confidence: 0.9 },
  });

  it('staleReuseLinkKeys does not mutate its input', async () => {
    const chars = [staleRow()];
    const before = JSON.parse(JSON.stringify(chars));
    const keys = await staleReuseLinkKeys(HOME, chars, opts());
    expect(keys.size).toBe(1);
    expect(chars).toEqual(before);
  });

  it('applyStaleLinkPrune clears only the links the keys name', async () => {
    const keys = await staleReuseLinkKeys(HOME, [staleRow()], opts());
    // The row as RE-READ under the lock: same stale link, plus one the user has
    // since re-pointed at a different book (its key is not in the set).
    const reread: LinkableCharacter[] = [
      staleRow(),
      { id: 'tom', name: 'Tom', matchedFrom: { bookId: 'some__other__book', characterId: 'tom' } },
    ];
    const pruned = await applyStaleLinkPrune(reread, keys);
    expect(pruned).toBe(1);
    expect(reread[0].matchedFrom).toBeFalsy();
    expect(reread[0].voiceState).toBe('generated');
    expect(reread[1].matchedFrom?.bookId).toBe('some__other__book');
  });
});

/* #6853 — the dedup merges rows with one link or none without asking. It may: an analyzer row
   carries no voice of its own, so only this pass can give it one, from the linked entry. */
describe('#6853: rows with the same or no link cannot hold different voices', () => {
  it.each([
    ['voiceId', 'v'],
    ['voiceUuid', 'u'],
    ['overrideTtsVoices', { qwen: { name: 'q' } }],
  ])('an analyzer row cannot carry %s', (key, value) => {
    const row = { id: 'wren', name: 'Wren', role: 'r', color: 'slate' };
    expect(characterSchema.safeParse(row).success).toBe(true);
    expect(characterSchema.safeParse({ ...row, [key]: value }).success).toBe(false);
  });

  it('two rows linked to one earlier entry get one voice, an unlinked row gets none', async () => {
    const characters: LinkableCharacter[] = [
      { id: 'w1', name: 'Wren', gender: 'neutral', voiceStyle: 'a persona' },
      { id: 'w2', name: 'Wren', gender: 'female', ageRange: 'adult' },
      { id: 'newbie', name: 'Pell', gender: 'male' },
    ];
    await linkSeriesReuseAtAnalysis(BOOK2, characters, baseOptions());
    const voices = characters.map((c) => [c.voiceId, c.voiceUuid, c.overrideTtsVoices]);
    expect(voices[0]).toEqual(['wren', undefined, { qwen: { name: 'voice_wren' } }]);
    expect(voices[1]).toEqual(voices[0]);
    expect(voices[2]).toEqual([undefined, undefined, undefined]);
  });
});

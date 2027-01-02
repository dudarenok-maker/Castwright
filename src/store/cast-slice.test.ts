// Pairs with docs/features/archive/09-voice-match-pipeline.md

import { describe, expect, it } from 'vitest';
import {
  castSlice,
  castActions,
  selectCastTierByCharacterId,
  selectCharacterNamesById,
} from './cast-slice';
import type { AnalyseResponse, CastVoice, Character, VoiceMatchResponse } from '../lib/types';
import { withSavedVoices } from '../lib/saved-voices';
import copiedSlots from '../../server/src/__fixtures__/manual-link-copied-slots.json';

const makeChar = (id: string, overrides: Partial<Character> = {}): Character => ({
  id,
  name: id,
  role: 'role',
  color: id,
  voiceState: 'generated',
  ...overrides,
});

const baseState = (characters: Character[]) => ({ characters });

const matchResponse = (matches: VoiceMatchResponse['matches']): VoiceMatchResponse => ({
  bookId: 'ns',
  matches,
});

describe('castSlice — applyVoiceMatches', () => {
  it('assigns the top candidate to the matching character and flips voiceState to reused', () => {
    const start = baseState([
      makeChar('halloran', { voiceState: 'generated' }),
      makeChar('eliza', { voiceState: 'generated' }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyVoiceMatches(
        matchResponse([
          {
            characterId: 'halloran',
            candidates: [
              {
                voiceId: 'v_authority',
                fromBookId: 'solway_bay_book',
                fromBookTitle: 'Solway Bay',
                fromCharacterId: 'halloran_lib',
                score: 0.91,
                factors: [{ id: 'register', label: 'Register', score: 0.9 }],
              },
              {
                voiceId: 'v_runner-up',
                fromBookId: 'other_book',
                fromBookTitle: 'Other',
                fromCharacterId: 'halloran_lib_alt',
                score: 0.6,
              },
            ],
          },
        ]),
      ),
    );
    const halloran = next.characters.find((c) => c.id === 'halloran')!;
    expect(halloran.voiceId).toBe('v_authority');
    expect(halloran.voiceState).toBe('reused');
    /* matchedFrom carries the cross-book identifiers needed by the
       library-cast override flow on the confirm page. */
    expect(halloran.matchedFrom).toEqual({
      bookId: 'solway_bay_book',
      characterId: 'halloran_lib',
      bookTitle: 'Solway Bay',
      confidence: 0.91,
    });
    expect(halloran.matchFactors).toEqual([{ id: 'register', label: 'Register', score: 0.9 }]);
  });

  it('leaves a locked or tuned character completely untouched (#3842)', () => {
    const candidate = (voiceId: string, fromCharacterId: string) => ({
      voiceId,
      fromBookId: 'solway_bay_book',
      fromBookTitle: 'Solway Bay',
      fromCharacterId,
      score: 0.88,
      factors: [{ id: 'register', label: 'Register', score: 0.8 }],
    });
    const start = baseState([
      makeChar('locked_char', { voiceState: 'locked', voiceId: 'v_locked' }),
      makeChar('tuned_char', { voiceState: 'tuned', voiceId: 'v_tuned' }),
      makeChar('gen_char', { voiceState: 'generated', voiceId: 'v_old' }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyVoiceMatches(
        matchResponse([
          { characterId: 'locked_char', candidates: [candidate('v_cand_a', 'lib_a')] },
          { characterId: 'tuned_char', candidates: [candidate('v_cand_b', 'lib_b')] },
          { characterId: 'gen_char', candidates: [candidate('v_cand_c', 'lib_c')] },
        ]),
      ),
    );
    const locked = next.characters.find((c) => c.id === 'locked_char')!;
    const tuned = next.characters.find((c) => c.id === 'tuned_char')!;
    const gen = next.characters.find((c) => c.id === 'gen_char')!;
    expect(locked.voiceId).toBe('v_locked');
    expect(locked.voiceState).toBe('locked');
    expect(tuned.voiceId).toBe('v_tuned');
    expect(tuned.voiceState).toBe('tuned');
    /* Untouched entirely: a link would make the server hydrate the other book's
       voice onto the row, so no matchedFrom / matchFactors either. */
    expect(locked.matchedFrom).toBeUndefined();
    expect(tuned.matchedFrom).toBeUndefined();
    expect(locked.matchFactors).toBeUndefined();
    expect(tuned.matchFactors).toBeUndefined();
    /* Control: an unlocked character in the same response still takes the match. */
    expect(gen.voiceId).toBe('v_cand_c');
    expect(gen.voiceState).toBe('reused');
  });

  it("never re-links a row to a book it declined (Don't reuse, #3992), and takes the next candidate", () => {
    const cand = (fromBookId: string, score: number) => ({
      voiceId: `v_${fromBookId}`,
      fromBookId,
      fromBookTitle: fromBookId,
      fromCharacterId: 'wren',
      score,
    });
    const declined = makeChar('wren', { voiceState: 'generated', declinedVoiceFrom: ['book-one'] });
    const only = castSlice.reducer(
      baseState([declined]),
      castActions.applyVoiceMatches(matchResponse([{ characterId: 'wren', candidates: [cand('book-one', 0.9)] }])),
    ).characters[0];
    expect(only.matchedFrom).toBeUndefined();
    expect(only.voiceState).toBe('generated');
    expect(only.voiceId).toBeUndefined();

    const next = castSlice.reducer(
      baseState([declined]),
      castActions.applyVoiceMatches(
        matchResponse([{ characterId: 'wren', candidates: [cand('book-one', 0.9), cand('book-two', 0.5)] }]),
      ),
    ).characters[0];
    expect(next.matchedFrom?.bookId).toBe('book-two');
  });

  it('leaves characters with no candidates untouched', () => {
    const start = baseState([
      makeChar('halloran', { voiceState: 'generated', voiceId: 'v_old' }),
      makeChar('eliza', { voiceState: 'tuned', voiceId: 'v_eliza' }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyVoiceMatches(matchResponse([{ characterId: 'halloran', candidates: [] }])),
    );
    const halloran = next.characters.find((c) => c.id === 'halloran')!;
    const eliza = next.characters.find((c) => c.id === 'eliza')!;
    expect(halloran.voiceId).toBe('v_old');
    expect(halloran.voiceState).toBe('generated');
    expect(eliza.voiceState).toBe('tuned');
  });

  it('leaves characters not present in the matches response untouched', () => {
    const start = baseState([makeChar('halloran', { voiceState: 'generated', voiceId: 'v_old' })]);
    const next = castSlice.reducer(start, castActions.applyVoiceMatches(matchResponse([])));
    expect(next.characters[0].voiceId).toBe('v_old');
    expect(next.characters[0].voiceState).toBe('generated');
  });
});

describe('castSlice — declineMatch', () => {
  it('clears matchedFrom and reverts voiceState to generated', () => {
    const start = baseState([
      makeChar('halloran', {
        voiceState: 'reused',
        matchedFrom: { bookTitle: 'Solway Bay', confidence: 0.91 },
      }),
    ]);
    const next = castSlice.reducer(start, castActions.declineMatch('halloran'));
    const halloran = next.characters[0];
    expect(halloran.matchedFrom).toBeUndefined();
    expect(halloran.voiceState).toBe('generated');
  });

  it.each(['locked', 'tuned'] as const)(
    'clears the link but keeps a %s voiceState (#3842)',
    (voiceState) => {
      const start = baseState([
        makeChar('halloran', {
          voiceState,
          matchedFrom: { bookTitle: 'Solway Bay', confidence: 0.91 },
        }),
      ]);
      const next = castSlice.reducer(start, castActions.declineMatch('halloran'));
      expect(next.characters[0].matchedFrom).toBeUndefined();
      expect(next.characters[0].voiceState).toBe(voiceState);
    },
  );

  it('is a no-op for an unknown characterId', () => {
    const start = baseState([makeChar('halloran')]);
    const next = castSlice.reducer(start, castActions.declineMatch('not-a-character'));
    expect(next.characters).toEqual(start.characters);
  });
});

describe('castSlice — lockVoice', () => {
  it('flips the targeted character voiceState to locked', () => {
    const start = baseState([
      makeChar('halloran', { voiceState: 'tuned' }),
      makeChar('eliza', { voiceState: 'generated' }),
    ]);
    const next = castSlice.reducer(start, castActions.lockVoice('halloran'));
    expect(next.characters.find((c) => c.id === 'halloran')!.voiceState).toBe('locked');
    expect(next.characters.find((c) => c.id === 'eliza')!.voiceState).toBe('generated');
  });

  it('is a no-op for an unknown characterId', () => {
    const start = baseState([makeChar('halloran', { voiceState: 'tuned' })]);
    const next = castSlice.reducer(start, castActions.lockVoice('not-a-character'));
    expect(next.characters[0].voiceState).toBe('tuned');
  });
});

describe('castSlice — hydrateFromAnalysis', () => {
  const baseAnalysis = (characters: Character[]): AnalyseResponse => ({
    bookId: 'ns',
    manuscriptId: 'ms',
    title: 'Test',
    phaseTimings: [],
    characters,
    chapters: [],
    sentences: [],
  });

  it('defaults missing voiceState to "generated" so the Cast Status column renders a pill', () => {
    /* Regression: AnalyseResponse leaves voiceState optional, and the
       analyzer doesn't always fill it in. Without this default,
       freshly-analysed characters land in the Cast view with the Status
       column empty even though their voices were just generated. */
    const { voiceState: _omit, ...narratorNoState } = makeChar('narrator');
    const next = castSlice.reducer(
      baseState([]),
      castActions.hydrateFromAnalysis(
        baseAnalysis([narratorNoState as Character, makeChar('marlow', { voiceState: 'locked' })]),
      ),
    );
    expect(next.characters.find((c) => c.id === 'narrator')!.voiceState).toBe('generated');
    expect(next.characters.find((c) => c.id === 'marlow')!.voiceState).toBe('locked');
  });

  it('is a no-op when the response has no characters', () => {
    const start = baseState([makeChar('halloran', { voiceState: 'tuned' })]);
    const next = castSlice.reducer(start, castActions.hydrateFromAnalysis(baseAnalysis([])));
    expect(next.characters).toEqual(start.characters);
  });

  it('preserves a designed-in-this-book Qwen voice when the analysis payload returns it voiceless (confirm-screen strip)', () => {
    /* The /confirm payload (AnalysingView onComplete → hydrateFromAnalysis) carries
       voice continuity only for characters matched against OTHER books in the series.
       A character DESIGNED IN THIS BOOK (overrideTtsVoices.qwen, no matchedFrom) finds
       no series match and arrives voiceless, so a flat replace stripped it on the
       confirm screen — rendering "No voice designed yet" for Berrin/Sela/Quill even
       though cast.json on disk still held the voice. Mirror the mergeCharacters #518
       overlay: preserve voice-design fields by id from the existing slice. */
    const start = baseState([
      makeChar('berrin', {
        voiceState: 'generated',
        overrideTtsVoices: { qwen: { name: 'qwen-berrin' } },
        ttsEngine: 'qwen',
        voiceStyle: 'a bright, eager teenage girl, quick and clear.',
      }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.hydrateFromAnalysis(
        baseAnalysis([
          {
            id: 'berrin',
            name: 'Berrin',
            role: 'Peer',
            color: 'slot-18',
            description: 'Re-attributed.',
          } as Character,
        ]),
      ),
    );
    const berrin = next.characters.find((c) => c.id === 'berrin')!;
    expect(berrin.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-berrin' } });
    expect(berrin.ttsEngine).toBe('qwen');
    expect(berrin.voiceStyle).toBe('a bright, eager teenage girl, quick and clear.');
    expect(berrin.voiceState).toBe('generated');
    /* Fresh analyzer-owned fields still flow through. */
    expect(berrin.description).toBe('Re-attributed.');
  });

  it('preserves a reused/linked voice but lets a fresh series-reuse link flow through', () => {
    /* Existing reused link must survive a voiceless re-analysis; a NEWLY stamped
       matchedFrom on a previously-voiceless character (the analyzer's series-reuse
       pass) must still flow through (existing-wins only when existing has it). */
    const start = baseState([
      makeChar('lord-vane', {
        voiceState: 'reused',
        voiceId: 'qwen-lord-vane',
        matchedFrom: { bookTitle: 'The Tidewatcher’s Oath', confidence: 0.9 },
      }),
      makeChar('newcomer', { voiceState: 'generated' }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.hydrateFromAnalysis(
        baseAnalysis([
          {
            id: 'lord-vane',
            name: 'Lord Vane',
            role: 'Antagonist',
            color: 'slot-2',
          } as Character,
          {
            id: 'newcomer',
            name: 'Newcomer',
            role: 'Peer',
            color: 'slot-9',
            matchedFrom: { bookTitle: 'The Ebb', confidence: 0.88 },
          } as Character,
        ]),
      ),
    );
    const vane = next.characters.find((c) => c.id === 'lord-vane')!;
    expect(vane.voiceId).toBe('qwen-lord-vane');
    expect(vane.voiceState).toBe('reused');
    expect(vane.matchedFrom).toEqual({ bookTitle: 'The Tidewatcher’s Oath', confidence: 0.9 });
    const newcomer = next.characters.find((c) => c.id === 'newcomer')!;
    expect(newcomer.matchedFrom).toEqual({ bookTitle: 'The Ebb', confidence: 0.88 });
  });
});

describe('castSlice — initial state (mock-leak regression)', () => {
  it('starts with an empty characters array so the design fixture never renders for a real book', () => {
    /* Same mock-leak bug as chaptersSlice — opening a real book briefly
       showed fixture characters on Cast before hydrateFromAnalysis landed.
       Keep this empty; hydration is the only legitimate source. */
    expect(castSlice.getInitialState().characters).toEqual([]);
  });
});

describe('castSlice — mergeCharacters (Phase 0a live cast snapshots)', () => {
  it('appends new characters in incoming order on an empty slice, defaulting voiceState', () => {
    const start = baseState([]);
    const next = castSlice.reducer(
      start,
      castActions.mergeCharacters([makeChar('narrator'), makeChar('wren')]),
    );
    expect(next.characters.map((c) => c.id)).toEqual(['narrator', 'wren']);
    expect(next.characters[0].voiceState).toBe('generated');
  });

  it('upserts by id and preserves locked voiceId / matchedFrom on the existing entry', () => {
    /* User had matched Wren to a previous-book voice + locked it; a
       later cast-update snapshot from the analyzer must NOT clobber
       voiceId / matchedFrom / voiceState='locked'. */
    const start = baseState([
      makeChar('wren', {
        voiceState: 'locked',
        voiceId: 'v_wren_from_book1',
        matchedFrom: { bookTitle: 'KOTC #1', confidence: 0.94 },
      }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.mergeCharacters([
        /* Snapshot from a later chapter — analyzer doesn't know about the lock. */
        {
          id: 'wren',
          name: 'Wren Sparrow',
          role: 'protagonist',
          color: 'orange',
          description: 'Updated richer description.',
        },
      ]),
    );
    const wren = next.characters.find((c) => c.id === 'wren')!;
    expect(wren.voiceId).toBe('v_wren_from_book1');
    expect(wren.voiceState).toBe('locked');
    expect(wren.matchedFrom).toEqual({ bookTitle: 'KOTC #1', confidence: 0.94 });
    /* New fields from the snapshot still flow through. */
    expect(wren.name).toBe('Wren Sparrow');
    expect(wren.description).toBe('Updated richer description.');
  });

  it('preserves a designed Qwen voice (overrideTtsVoices) through a voiceless cast-update (#518)', () => {
    /* Re-analysis streams a voiceless snapshot (analyzer doesn't produce voice
       design). mergeCharacters must NOT drop overrideTtsVoices — the designed
       Qwen voice lives there for generated characters with no voiceId. Dropping
       it then persisting cast.json is what stripped Berrin/Sela/Quill. */
    const start = baseState([
      makeChar('berrin', {
        voiceState: 'generated',
        overrideTtsVoices: { qwen: { name: 'qwen-berrin' } },
      }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.mergeCharacters([
        {
          id: 'berrin',
          name: 'Berrin',
          role: 'Peer',
          color: 'slot-18',
          description: 'Re-attributed.',
        },
      ]),
    );
    const berrin = next.characters.find((c) => c.id === 'berrin')!;
    expect(berrin.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-berrin' } });
    expect(berrin.voiceState).toBe('generated');
    expect(berrin.description).toBe('Re-attributed.'); // fresh fields still flow
  });

  it('appends new characters from a later snapshot at the end (preserves discovery order)', () => {
    const start = baseState([makeChar('wren'), makeChar('marlow')]);
    const next = castSlice.reducer(
      start,
      castActions.mergeCharacters([
        makeChar('wren'),
        makeChar('marlow'),
        makeChar('maerin') /* New in chapter 5 */,
      ]),
    );
    expect(next.characters.map((c) => c.id)).toEqual(['wren', 'marlow', 'maerin']);
  });

  it('preserves locally-known characters the snapshot omitted (defensive — full snapshots in practice)', () => {
    const start = baseState([makeChar('wren', { voiceState: 'locked' }), makeChar('marlow')]);
    /* Snapshot only has 'wren' — 'marlow' should still be present. */
    const next = castSlice.reducer(
      start,
      castActions.mergeCharacters([makeChar('wren', { description: 'updated' })]),
    );
    expect(next.characters.map((c) => c.id).sort()).toEqual(['marlow', 'wren']);
    expect(next.characters.find((c) => c.id === 'wren')!.voiceState).toBe('locked');
  });

  it('is a no-op for an empty incoming list', () => {
    const start = baseState([makeChar('wren')]);
    const next = castSlice.reducer(start, castActions.mergeCharacters([]));
    expect(next.characters).toEqual(start.characters);
  });
});

describe('castSlice — replaceLiveRoster (Phase 0a full-snapshot replace)', () => {
  it('drops locally-known characters the snapshot omits (verifier-dropped names do not resurrect)', () => {
    /* "Светлане" / "Как" were detected early then dropped by the verifier;
       a later full snapshot omits them and they must NOT linger in the pills. */
    const start = baseState([
      makeChar('svetlana', { name: 'Светлана' }),
      makeChar('svetlane', { name: 'Светлане' }),
      makeChar('kak', { name: 'Как' }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.replaceLiveRoster([makeChar('svetlana', { name: 'Светлана' })]),
    );
    expect(next.characters.map((c) => c.id)).toEqual(['svetlana']);
  });

  it('collapses a same-name id-flip to the single snapshot row', () => {
    /* The earlier singleton "Ольга" was emitted under a raw id; once a Tier-1
       group formed the server re-keyed the survivor to a canonical id. The
       stale singleton id must not survive as a duplicate pill. */
    const start = baseState([makeChar('ольга-2', { name: 'Ольга' })]);
    const next = castSlice.reducer(
      start,
      castActions.replaceLiveRoster([makeChar('ольга', { name: 'Ольга' })]),
    );
    expect(next.characters.map((c) => c.id)).toEqual(['ольга']);
    expect(next.characters.filter((c) => c.name === 'Ольга')).toHaveLength(1);
  });

  it('preserves locked voice / designed-Qwen fields by id-match on a surviving row (#518)', () => {
    const start = baseState([
      makeChar('wren', {
        voiceState: 'locked',
        voiceId: 'v_wren_from_book1',
        matchedFrom: { bookTitle: 'KOTC #1', confidence: 0.94 },
        overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
      }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.replaceLiveRoster([
        { id: 'wren', name: 'Wren Sparrow', role: 'protagonist', color: 'orange', description: 'richer' },
      ]),
    );
    const wren = next.characters.find((c) => c.id === 'wren')!;
    expect(wren.voiceId).toBe('v_wren_from_book1');
    expect(wren.voiceState).toBe('locked');
    expect(wren.matchedFrom).toEqual({ bookTitle: 'KOTC #1', confidence: 0.94 });
    expect(wren.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-wren' } });
    expect(wren.name).toBe('Wren Sparrow'); // fresh fields still flow through
  });

  it('mirrors the snapshot order and defaults voiceState for brand-new rows', () => {
    const start = baseState([makeChar('narrator')]);
    const next = castSlice.reducer(
      start,
      castActions.replaceLiveRoster([makeChar('narrator'), makeChar('wren'), makeChar('marlow')]),
    );
    expect(next.characters.map((c) => c.id)).toEqual(['narrator', 'wren', 'marlow']);
    expect(next.characters.find((c) => c.id === 'wren')!.voiceState).toBe('generated');
  });

  it('is a no-op for an empty snapshot (a stray empty event must not wipe the roster)', () => {
    const start = baseState([makeChar('wren')]);
    const next = castSlice.reducer(start, castActions.replaceLiveRoster([]));
    expect(next.characters).toEqual(start.characters);
  });
});

describe('castSlice — applyMerge (manual character merge response)', () => {
  it('replaces the local cast with the server payload while preserving local voice state on survivors', () => {
    /* User had locked the target's voice in a prior session. The server's
       merge response is the authoritative character list (with aliases set,
       lines/scenes recomputed), but it doesn't carry voiceId / voiceState
       — those are local / library-derived and the reducer must keep them. */
    const start = baseState([
      makeChar('wren', { voiceState: 'generated' }),
      makeChar('wren-sparrow', {
        voiceState: 'locked',
        voiceId: 'v_wren_from_book1',
        matchedFrom: { bookTitle: 'KOTC #1', confidence: 0.94 },
      }),
      makeChar('marlow', { voiceState: 'tuned', voiceId: 'v_marlow' }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyMerge({
        characters: [
          {
            id: 'wren-sparrow',
            name: 'Wren Sparrow',
            role: 'protagonist',
            color: 'orange',
            lines: 17,
            scenes: 6,
            aliases: ['Wren'],
            voiceState: undefined as unknown as Character['voiceState'],
          },
          {
            id: 'marlow',
            name: 'Marlow Halden',
            role: 'sidekick',
            color: 'halloran',
            lines: 7,
            scenes: 3,
          } as Character,
        ],
        sourceId: 'wren',
        targetId: 'wren-sparrow',
      }),
    );
    expect(next.characters.map((c) => c.id)).toEqual(['wren-sparrow', 'marlow']);
    const survivor = next.characters.find((c) => c.id === 'wren-sparrow')!;
    /* Server-authoritative fields flow through. */
    expect(survivor.aliases).toEqual(['Wren']);
    expect(survivor.lines).toBe(17);
    expect(survivor.scenes).toBe(6);
    /* Local-only fields preserved on the survivor. */
    expect(survivor.voiceState).toBe('locked');
    expect(survivor.voiceId).toBe('v_wren_from_book1');
    expect(survivor.matchedFrom).toEqual({ bookTitle: 'KOTC #1', confidence: 0.94 });
    /* Untouched characters keep their local voice state too. */
    expect(next.characters.find((c) => c.id === 'marlow')!.voiceId).toBe('v_marlow');
    expect(next.characters.find((c) => c.id === 'marlow')!.voiceState).toBe('tuned');
  });

  it('is a no-op when the payload is missing characters', () => {
    const start = baseState([makeChar('wren')]);
    const next = castSlice.reducer(
      start,
      castActions.applyMerge({
        characters: undefined as unknown as Character[],
        sourceId: 'x',
        targetId: 'wren',
      }),
    );
    expect(next.characters).toEqual(start.characters);
  });
});

describe('castSlice — addCharacter (POST /cast/add-from-roster response)', () => {
  it('appends a new character to the slice with matchedFrom + voiceId preserved', () => {
    const start = baseState([makeChar('narrator'), makeChar('wren')]);
    const incoming: Character = {
      id: 'councillor-linnet_from_the Hollow Tide',
      name: 'Councillor Linnet',
      role: 'character',
      color: 'unset',
      gender: 'female',
      ageRange: 'adult',
      voiceId: 'v_linnet',
      voiceState: 'reused',
      matchedFrom: {
        bookId: 'the Hollow Tide-1',
        characterId: 'councillor-linnet',
        bookTitle: 'The Hollow Tide',
        confidence: 1,
      },
    };
    const next = castSlice.reducer(start, castActions.addCharacter(incoming));
    expect(next.characters).toHaveLength(3);
    expect(next.characters[2]).toEqual(incoming);
  });

  it('is idempotent when an entry with the same id already exists', () => {
    const existing: Character = {
      id: 'linnet_local',
      name: 'Councillor Linnet',
      role: 'character',
      color: 'unset',
      voiceState: 'reused',
    };
    const start = baseState([makeChar('narrator'), existing]);
    const next = castSlice.reducer(start, castActions.addCharacter(existing));
    expect(next.characters).toHaveLength(2);
    expect(next.characters[1]).toEqual(existing);
  });
});

describe('castSlice — applyManualMatch (POST /cast/link-prior response)', () => {
  /* As the page takes a link's answer: the voices first (takeCastVoices), then the link. */
  const takeAnswer = (rows: Character[], castVoices: CastVoice[]) =>
    castSlice.reducer(
      baseState(withSavedVoices(rows, rows, castVoices)),
      castActions.applyManualMatch({
        characterId: 'wren',
        matchedFrom: { bookId: 'b1', characterId: 'hart', bookTitle: 'Book One', confidence: 1, byHand: true },
        voiceId: 'v_hart',
      }),
    ).characters;

  it.each(['generated', 'tuned'] as const)(
    'a %s row takes the link and the voices of the answer, and so does a row that moved with it',
    (voiceState) => {
      const own = { voiceUuid: 'u_own', overrideTtsVoices: { qwen: { name: 'qwen-u_own' } } };
      const shared = {
        voiceUuid: 'u_shared',
        ttsEngine: 'qwen' as const,
        overrideTtsVoices: { qwen: { name: 'qwen-u_shared' } },
      };
      const next = takeAnswer(
        [
          makeChar('wren', { ...own, voiceState, ttsEngine: null }),
          makeChar('wren_b', own),
          makeChar('other', own),
        ],
        [
          { id: 'wren', voiceId: 'v_hart', ...shared },
          { id: 'wren_b', ...shared },
          { id: 'other', ...own },
        ],
      );
      expect(next.map((c) => c.voiceUuid)).toEqual(['u_shared', 'u_shared', 'u_own']);
      expect(next[0]).toMatchObject({ ...shared, voiceId: 'v_hart', matchedFrom: { byHand: true } });
    },
  );

  it.each(copiedSlots.cases)(
    'takes the slots the answer has, on a row with $name (#6304)',
    ({ before, after }) => {
      const overrides = before ? { overrideTtsVoices: before as Character['overrideTtsVoices'] } : {};
      const [wren] = takeAnswer(
        [makeChar('wren', overrides)],
        [{ id: 'wren', overrideTtsVoices: after as Character['overrideTtsVoices'] }],
      );
      expect(wren.overrideTtsVoices).toEqual(after);
    },
  );
  it('writes matchedFrom + voiceId + reused state on the targeted character', () => {
    const start = baseState([
      makeChar('hartwell-brennan-vale', { voiceState: 'generated' }),
      makeChar('wren', { voiceState: 'generated' }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyManualMatch({
        characterId: 'hartwell-brennan-vale',
        matchedFrom: {
          bookId: 'the Hollow Tide_1',
          characterId: 'hart',
          bookTitle: 'The Hollow Tide #1',
          confidence: 1,
          byHand: true,
        },
        voiceId: 'v_hart',
      }),
    );
    const hart = next.characters.find((c) => c.id === 'hartwell-brennan-vale')!;
    expect(hart.voiceId).toBe('v_hart');
    expect(hart.voiceState).toBe('reused');
    expect(hart.matchedFrom).toEqual({
      bookId: 'the Hollow Tide_1',
      characterId: 'hart',
      bookTitle: 'The Hollow Tide #1',
      confidence: 1,
      byHand: true,
    });
    /* Untouched character is untouched. */
    expect(next.characters.find((c) => c.id === 'wren')!.voiceState).toBe('generated');
  });

  it.each(['locked'] as const)(
    'records NO link on a %s row — voice kept, profile merge still applied (#3842)',
    (voiceState) => {
      /* The server saves no link on a locked row and says so (no `byHand`), so the
         page records none. The profile merge still lands. */
      const start = baseState([
        makeChar('hartwell-brennan-vale', {
          voiceState,
          voiceId: 'v_hartwell_tuned',
        }),
      ]);
      const next = castSlice.reducer(
        start,
        castActions.applyManualMatch({
          characterId: 'hartwell-brennan-vale',
          matchedFrom: {
            bookId: 'the Hollow Tide_1',
            characterId: 'hart',
            bookTitle: 'The Hollow Tide #1',
            confidence: 1,
          },
          voiceId: 'v_hart_from_prior',
          profile: { description: 'A quirky, earnest boy genius.' },
        }),
      );
      const hart = next.characters[0];
      expect(hart.voiceId).toBe('v_hartwell_tuned');
      expect(hart.voiceState).toBe(voiceState);
      expect(hart.matchedFrom).toBeUndefined();
      expect(hart.matchFactors).toBeUndefined();
      expect(hart.description).toBe('A quirky, earnest boy genius.');
    },
  );

  it('is a no-op for an unknown characterId', () => {
    const start = baseState([makeChar('halloran')]);
    const next = castSlice.reducer(
      start,
      castActions.applyManualMatch({
        characterId: 'not-a-character',
        matchedFrom: { bookId: 'b', characterId: 'c', bookTitle: 't', confidence: 1 },
      }),
    );
    expect(next.characters).toEqual(start.characters);
  });

  it('applies the merged profile the server carried over (quotes/attributes/etc.)', () => {
    /* The carry-over fix: the link-prior response now echoes the prior
       character's representative quotes + descriptors so the open drawer
       reflects them without a reload. */
    const start = baseState([makeChar('dame-linnet_from', { voiceState: 'reused' })]);
    const next = castSlice.reducer(
      start,
      castActions.applyManualMatch({
        characterId: 'dame-linnet_from',
        matchedFrom: { bookId: 'the Hollow Tide_1', characterId: 'linnet', bookTitle: 'Saltgrave', confidence: 1 },
        voiceId: 'dame-linnet',
        profile: {
          evidence: [{ quote: 'The Council has spoken.', note: 'imperious' }],
          attributes: ['imperious', 'vain'],
          description: 'A vain Councillor.',
          gender: 'female',
          ageRange: 'adult',
        },
      }),
    );
    const linnet = next.characters.find((c) => c.id === 'dame-linnet_from')!;
    expect(linnet.evidence).toHaveLength(1);
    expect(linnet.attributes).toEqual(['imperious', 'vain']);
    expect(linnet.description).toBe('A vain Councillor.');
    expect(linnet.gender).toBe('female');
    expect(linnet.ageRange).toBe('adult');
  });

  it('leaves the profile untouched when the response carries none', () => {
    const start = baseState([
      makeChar('hartwell-brennan-vale', { voiceState: 'generated', attributes: ['original'] }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyManualMatch({
        characterId: 'hartwell-brennan-vale',
        matchedFrom: { bookId: 'the Hollow Tide_1', characterId: 'hart', bookTitle: 'The Hollow Tide #1', confidence: 1 },
        voiceId: 'v_hart',
      }),
    );
    expect(next.characters[0].attributes).toEqual(['original']);
  });
});

describe('castSlice — applyUnlinkAlias (POST /cast/unlink-alias response)', () => {
  it('strips the alias from the source and appends the new standalone character', () => {
    const start = baseState([
      makeChar('saltgrave-figure', {
        aliases: ['Sior', 'Jurek', 'Garrow', 'Shopkeeper'],
        gender: 'male',
        ageRange: 'adult',
      }),
      makeChar('wren'),
    ]);
    const newCharacter: Character = {
      id: 'garrow',
      name: 'Garrow',
      role: 'character',
      color: 'narrator',
      gender: 'male',
      ageRange: 'adult',
    } as Character;
    const next = castSlice.reducer(
      start,
      castActions.applyUnlinkAlias({
        sourceCharacterId: 'saltgrave-figure',
        aliasName: 'Garrow',
        newCharacter,
      }),
    );
    const source = next.characters.find((c) => c.id === 'saltgrave-figure')!;
    expect(source.aliases).toEqual(['Sior', 'Jurek', 'Shopkeeper']);
    /* New character lands at the end of the array, defaults to
       voiceState='generated' so the Cast view's Status column renders
       a pill rather than blank. */
    expect(next.characters[next.characters.length - 1]).toEqual({
      ...newCharacter,
      voiceState: 'generated',
    });
  });

  it('is case-insensitive and trim-tolerant when matching the alias to strip', () => {
    const start = baseState([makeChar('saltgrave-figure', { aliases: ['  Garrow  ', 'Jurek'] })]);
    const next = castSlice.reducer(
      start,
      castActions.applyUnlinkAlias({
        sourceCharacterId: 'saltgrave-figure',
        aliasName: 'garrow',
        newCharacter: {
          id: 'garrow',
          name: 'Garrow',
          role: 'character',
          color: 'narrator',
        } as Character,
      }),
    );
    expect(next.characters.find((c) => c.id === 'saltgrave-figure')!.aliases).toEqual(['Jurek']);
  });

  it('is idempotent when the new character already exists (network retry safety)', () => {
    const existing = makeChar('garrow', { voiceState: 'tuned', voiceId: 'v_garrow' });
    const start = baseState([makeChar('saltgrave-figure', { aliases: ['Garrow'] }), existing]);
    const next = castSlice.reducer(
      start,
      castActions.applyUnlinkAlias({
        sourceCharacterId: 'saltgrave-figure',
        aliasName: 'Garrow',
        newCharacter: {
          id: 'garrow',
          name: 'Garrow',
          role: 'character',
          color: 'narrator',
        } as Character,
      }),
    );
    /* Existing tuned voice is preserved. */
    expect(next.characters).toHaveLength(2);
    expect(next.characters.find((c) => c.id === 'garrow')).toEqual(existing);
    expect(next.characters.find((c) => c.id === 'saltgrave-figure')!.aliases).toEqual([]);
  });
});

describe('castSlice — applyAddAlias (POST /cast/add-alias response)', () => {
  it('appends a new alias to the target character', () => {
    const start = baseState([makeChar('wren', { aliases: ['Foster'], name: 'Wren Sparrow' })]);
    const next = castSlice.reducer(
      start,
      castActions.applyAddAlias({ characterId: 'wren', aliasName: 'Sofi' }),
    );
    expect(next.characters[0].aliases).toEqual(['Foster', 'Sofi']);
  });

  it('dedupes case-insensitively and trim-tolerantly', () => {
    const start = baseState([makeChar('wren', { aliases: ['Foster'], name: 'Wren Sparrow' })]);
    const next = castSlice.reducer(
      start,
      castActions.applyAddAlias({ characterId: 'wren', aliasName: '  foster  ' }),
    );
    /* Same alias just with different casing/whitespace → no change. */
    expect(next.characters[0].aliases).toEqual(['Foster']);
  });

  it("refuses to add the character's own name as an alias", () => {
    const start = baseState([makeChar('wren', { name: 'Wren Sparrow' })]);
    const next = castSlice.reducer(
      start,
      castActions.applyAddAlias({ characterId: 'wren', aliasName: 'Wren Sparrow' }),
    );
    expect(next.characters[0].aliases).toBeUndefined();
  });

  it('no-ops for an unknown characterId or empty alias', () => {
    const start = baseState([makeChar('wren', { aliases: ['Foster'], name: 'Wren Sparrow' })]);
    const r1 = castSlice.reducer(
      start,
      castActions.applyAddAlias({ characterId: 'ghost', aliasName: 'Foo' }),
    );
    expect(r1).toEqual(start);
    const r2 = castSlice.reducer(
      start,
      castActions.applyAddAlias({ characterId: 'wren', aliasName: '   ' }),
    );
    expect(r2.characters[0].aliases).toEqual(['Foster']);
  });
});

describe('castSlice — applyRepointAlias (POST /cast/repoint-alias response)', () => {
  it('strips the alias off the source and appends it to the target', () => {
    const start = baseState([
      makeChar('egor', { name: 'Егор', aliases: ['Я', 'Sior'] }),
      makeChar('anton', { name: 'Антон', aliases: [] }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyRepointAlias({ sourceCharacterId: 'egor', aliasName: 'Я', targetCharacterId: 'anton' }),
    );
    expect(next.characters.find((c) => c.id === 'egor')!.aliases).toEqual(['Sior']);
    expect(next.characters.find((c) => c.id === 'anton')!.aliases).toEqual(['Я']);
  });

  it('dedups case-insensitively on the target (no double add)', () => {
    const start = baseState([
      makeChar('egor', { name: 'Егор', aliases: ['Я', 'Sior'] }),
      makeChar('anton', { name: 'Антон', aliases: ['я'] }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyRepointAlias({ sourceCharacterId: 'egor', aliasName: 'Я', targetCharacterId: 'anton' }),
    );
    expect(next.characters.find((c) => c.id === 'anton')!.aliases).toEqual(['я']);
    expect(next.characters.find((c) => c.id === 'egor')!.aliases).toEqual(['Sior']);
  });

  it('does not append when the alias equals the target primary name (still strips source)', () => {
    const start = baseState([
      makeChar('egor', { name: 'Егор', aliases: ['Антон', 'Sior'] }),
      makeChar('anton', { name: 'Антон', aliases: [] }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyRepointAlias({ sourceCharacterId: 'egor', aliasName: 'Антон', targetCharacterId: 'anton' }),
    );
    expect(next.characters.find((c) => c.id === 'anton')!.aliases).toEqual([]);
    expect(next.characters.find((c) => c.id === 'egor')!.aliases).toEqual(['Sior']);
  });

  it('is a no-op when the source or target is missing', () => {
    const start = baseState([
      makeChar('egor', { name: 'Егор', aliases: ['Я', 'Sior'] }),
      makeChar('anton', { name: 'Антон', aliases: [] }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyRepointAlias({ sourceCharacterId: 'ghost', aliasName: 'Я', targetCharacterId: 'anton' }),
    );
    expect(next.characters.find((c) => c.id === 'anton')!.aliases).toEqual([]);
  });

  it('no-ops for an empty/whitespace alias key', () => {
    const start = baseState([
      makeChar('egor', { name: 'Егор', aliases: ['Я', 'Sior'] }),
      makeChar('anton', { name: 'Антон', aliases: [] }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyRepointAlias({ sourceCharacterId: 'egor', aliasName: '   ', targetCharacterId: 'anton' }),
    );
    expect(next.characters.find((c) => c.id === 'egor')!.aliases).toEqual(['Я', 'Sior']);
    expect(next.characters.find((c) => c.id === 'anton')!.aliases).toEqual([]);
  });

  it('is a no-op when the target is missing (source keeps its alias)', () => {
    const start = baseState([
      makeChar('egor', { name: 'Егор', aliases: ['Я', 'Sior'] }),
      makeChar('anton', { name: 'Антон', aliases: [] }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyRepointAlias({ sourceCharacterId: 'egor', aliasName: 'Я', targetCharacterId: 'ghost' }),
    );
    expect(next.characters.find((c) => c.id === 'egor')!.aliases).toEqual(['Я', 'Sior']);
    expect(next.characters.some((c) => (c.aliases ?? []).includes('Я') && c.id !== 'egor')).toBe(false);
  });

  it('is a full no-op when source and target are the same character', () => {
    const start = baseState([
      makeChar('egor', { name: 'Егор', aliases: ['Я', 'Sior'] }),
      makeChar('anton', { name: 'Антон', aliases: [] }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.applyRepointAlias({ sourceCharacterId: 'egor', aliasName: 'Я', targetCharacterId: 'egor' }),
    );
    expect(next.characters.find((c) => c.id === 'egor')!.aliases).toEqual(['Я', 'Sior']);
  });
});

describe('castSlice — setVoiceStyle (plan 108)', () => {
  it('sets the voice-design persona on the matching character', () => {
    const start = baseState([makeChar('wren'), makeChar('marlow')]);
    const next = castSlice.reducer(
      start,
      castActions.setVoiceStyle({
        characterId: 'wren',
        voiceStyle: 'a poised, confident teenage girl, warm and mid-paced',
      }),
    );
    expect(next.characters.find((c) => c.id === 'wren')!.voiceStyle).toBe(
      'a poised, confident teenage girl, warm and mid-paced',
    );
    /* Other characters untouched. */
    expect(next.characters.find((c) => c.id === 'marlow')!.voiceStyle).toBeUndefined();
  });

  it('overwrites an existing persona (re-generate)', () => {
    const start = baseState([makeChar('wren', { voiceStyle: 'old persona' })]);
    const next = castSlice.reducer(
      start,
      castActions.setVoiceStyle({ characterId: 'wren', voiceStyle: 'new persona' }),
    );
    expect(next.characters[0].voiceStyle).toBe('new persona');
  });

  it('no-ops when the character id is not in the slice', () => {
    const start = baseState([makeChar('wren')]);
    const next = castSlice.reducer(
      start,
      castActions.setVoiceStyle({ characterId: 'ghost', voiceStyle: 'whatever' }),
    );
    expect(next).toEqual(start);
  });
});

describe('castSlice — setOverrideVoiceName (fs-38 Wave 3c Task 26)', () => {
  /* The load-bearing case: a qwen-routed character can't distinguish "always
     writes qwen" from "writes the routed engine" — engine and the
     hardcoded destination are the same value either way. Only a
     COQUI-routed write proves the reducer targets the ENGINE ARGUMENT
     rather than a hardcoded qwen slot. */
  it('writes a coqui-routed assignment into overrideTtsVoices.coqui, not qwen', () => {
    const start = baseState([makeChar('brann')]);
    const next = castSlice.reducer(
      start,
      castActions.setOverrideVoiceName({
        characterId: 'brann',
        engine: 'coqui',
        name: 'xtts-lib-clone-1',
        libraryUuid: 'lib-clone-1',
        provenance: 'cloned',
      }),
    );
    const brann = next.characters.find((c) => c.id === 'brann')!;
    expect(brann.overrideTtsVoices?.coqui).toEqual({
      name: 'xtts-lib-clone-1',
      libraryUuid: 'lib-clone-1',
      provenance: 'cloned',
    });
    /* Proves the fix, not just a passing shape: the qwen slot must stay
       untouched — a reducer that (bug-for-bug) still hardwired qwen would
       leave THIS assertion failing even though the coqui assertion above
       could coincidentally look right if the test only checked "a slot
       exists somewhere". */
    expect(brann.overrideTtsVoices?.qwen).toBeUndefined();
  });

  it('still writes qwen when routed to qwen (reducer handles both engines)', () => {
    const start = baseState([makeChar('brann')]);
    const next = castSlice.reducer(
      start,
      castActions.setOverrideVoiceName({
        characterId: 'brann',
        engine: 'qwen',
        name: 'qwen-lib-1',
        libraryUuid: 'lib-1',
        provenance: 'designed',
      }),
    );
    const brann = next.characters.find((c) => c.id === 'brann')!;
    expect(brann.overrideTtsVoices?.qwen).toEqual({
      name: 'qwen-lib-1',
      libraryUuid: 'lib-1',
      provenance: 'designed',
    });
    expect(brann.overrideTtsVoices?.coqui).toBeUndefined();
  });

  it('preserves an existing different-engine slot (engines coexist)', () => {
    const start = baseState([
      makeChar('brann', { overrideTtsVoices: { kokoro: { name: 'am_onyx' } } }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.setOverrideVoiceName({
        characterId: 'brann',
        engine: 'coqui',
        name: 'xtts-lib-clone-1',
        libraryUuid: 'lib-clone-1',
        provenance: 'cloned',
      }),
    );
    const brann = next.characters.find((c) => c.id === 'brann')!;
    expect(brann.overrideTtsVoices?.kokoro).toEqual({ name: 'am_onyx' });
    expect(brann.overrideTtsVoices?.coqui?.name).toBe('xtts-lib-clone-1');
  });

  it('no-ops when the character id is not in the slice', () => {
    const start = baseState([makeChar('wren')]);
    const next = castSlice.reducer(
      start,
      castActions.setOverrideVoiceName({
        characterId: 'ghost',
        engine: 'coqui',
        name: 'xtts-x',
      }),
    );
    expect(next).toEqual(start);
  });
});

describe('castSlice — renameCharacter (rename + promote alias)', () => {
  it('renames to a brand-new name and demotes the old name into aliases', () => {
    const start = baseState([makeChar('linnet', { name: 'Dame Linnet' })]);
    const next = castSlice.reducer(
      start,
      castActions.renameCharacter({ characterId: 'linnet', name: 'Councilor Linnet' }),
    );
    const c = next.characters[0];
    expect(c.name).toBe('Councilor Linnet');
    expect(c.aliases).toEqual(['Dame Linnet']);
  });

  it('promotes an existing alias to the primary name and swaps the old name in', () => {
    const start = baseState([
      makeChar('hart', { name: 'Hart', aliases: ['Hartwell Brennan Vale', 'Hartie'] }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.renameCharacter({ characterId: 'hart', name: 'Hartwell Brennan Vale' }),
    );
    const c = next.characters[0];
    /* Promoted alias becomes the name and leaves the alias list; old primary
       takes its place — a lossless swap. */
    expect(c.name).toBe('Hartwell Brennan Vale');
    expect(c.aliases).toEqual(['Hartie', 'Hart']);
  });

  it('dedupes case-insensitively — no double-add of the demoted old name', () => {
    /* New name matches an existing alias only by casing; old name already
       present in aliases (different casing). Neither should duplicate. */
    const start = baseState([
      makeChar('linnet', { name: 'Dame Linnet', aliases: ['councilor linnet', 'dame linnet'] }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.renameCharacter({ characterId: 'linnet', name: 'Councilor Linnet' }),
    );
    const c = next.characters[0];
    expect(c.name).toBe('Councilor Linnet');
    /* 'councilor linnet' stripped (it's now the name); 'dame linnet' kept, and
       the demoted 'Dame Linnet' not re-added because it already matches. */
    expect(c.aliases).toEqual(['dame linnet']);
  });

  it('no-ops on an empty / whitespace-only name', () => {
    const start = baseState([makeChar('linnet', { name: 'Dame Linnet' })]);
    const next = castSlice.reducer(
      start,
      castActions.renameCharacter({ characterId: 'linnet', name: '   ' }),
    );
    expect(next).toEqual(start);
  });

  it('no-ops for an unknown characterId', () => {
    const start = baseState([makeChar('linnet', { name: 'Dame Linnet' })]);
    const next = castSlice.reducer(
      start,
      castActions.renameCharacter({ characterId: 'ghost', name: 'Whoever' }),
    );
    expect(next).toEqual(start);
  });

  it('no-ops when the name is unchanged apart from casing/whitespace', () => {
    const start = baseState([makeChar('linnet', { name: 'Dame Linnet', aliases: ['Linnet'] })]);
    const next = castSlice.reducer(
      start,
      castActions.renameCharacter({ characterId: 'linnet', name: '  dame linnet  ' }),
    );
    /* Same name → aliases untouched, no self-demotion. */
    expect(next).toEqual(start);
  });
});

describe('castSlice — hydrateCharacters (#3395 pass 4)', () => {
  it('replaces the roster wholesale, like setCharacters, under its own action type', () => {
    const start = castSlice.reducer(
      undefined,
      castActions.setCharacters([{ id: 'old', name: 'Old' } as Character]),
    );
    const next = castSlice.reducer(
      start,
      castActions.hydrateCharacters([{ id: 'nora', name: 'Nora' } as Character]),
    );
    expect(next.characters.map((c) => c.id)).toEqual(['nora']);
    /* Its type is not a PERSIST_RULES key — that is the whole point. */
    expect(castActions.hydrateCharacters([]).type).not.toBe(castActions.setCharacters([]).type);
  });
});

describe('castSlice — setRenderedFallback (fe-16)', () => {
  it('overwrites the fallback map from the book-state hydrate', () => {
    const start = { characters: [makeChar('marrow')], renderedFallbackByCharacter: {} };
    const next = castSlice.reducer(start, castActions.setRenderedFallback({ marrow: 'kokoro' }));
    expect(next.renderedFallbackByCharacter).toEqual({ marrow: 'kokoro' });
  });

  it('clears stale entries when the new map is empty (post-redesign render)', () => {
    const start = {
      characters: [makeChar('marrow')],
      renderedFallbackByCharacter: { marrow: 'kokoro' },
    };
    const next = castSlice.reducer(start, castActions.setRenderedFallback({}));
    expect(next.renderedFallbackByCharacter).toEqual({});
  });
});

describe('castSlice — setOrphanedCharacterFallbacks (#2023)', () => {
  it('overwrites the orphaned-fallback map from the book-state hydrate', () => {
    const start = { characters: [makeChar('narrator')], orphanedCharacterFallbacks: {} };
    const next = castSlice.reducer(
      start,
      castActions.setOrphanedCharacterFallbacks({
        mayrin: {
          characterId: 'narrator',
          voiceName: 'qwen-oduvan',
          resolution: 'unresolved',
          segments: 1,
          // #2129 — a plain pass-through field on this action; any valid
          // value round-trips unchanged, so the value itself carries no
          // meaning for this test.
          audioCurrent: 'true',
        },
      }),
    );
    expect(next.orphanedCharacterFallbacks).toEqual({
      mayrin: {
        characterId: 'narrator',
        voiceName: 'qwen-oduvan',
        resolution: 'unresolved',
        segments: 1,
        audioCurrent: 'true',
      },
    });
  });

  it('clears stale entries when the new map is empty (post-fix re-render)', () => {
    const start = {
      characters: [makeChar('narrator')],
      orphanedCharacterFallbacks: {
        mayrin: {
          characterId: 'narrator',
          resolution: 'unresolved' as const,
          segments: 1,
          audioCurrent: 'true' as const,
        },
      },
    };
    const next = castSlice.reducer(start, castActions.setOrphanedCharacterFallbacks({}));
    expect(next.orphanedCharacterFallbacks).toEqual({});
  });
});

describe('castSlice — applyOrphanRejection (#2040 Task 17, pair-scoped + response-driven by #2092/#2089)', () => {
  it('applies the server-returned resolution (null → unresolved) and pushes the target onto rejectedAgainst', () => {
    const start = {
      characters: [makeChar('mairin')],
      orphanedCharacterFallbacks: {
        mayrin: {
          resolution: 'alias' as const,
          resolvedCharacterId: 'mairin',
          segments: 6,
          audioCurrent: 'true' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.applyOrphanRejection({
        orphanedId: 'mayrin',
        characterId: 'mairin',
        resolution: null,
        resolvedCharacterId: undefined,
      }),
    );
    expect(next.orphanedCharacterFallbacks).toEqual({
      mayrin: {
        resolution: 'unresolved',
        resolvedCharacterId: undefined,
        segments: 6,
        // #2129 — the reducer cannot compute currency (no history/segments
        // here), so it always sets 'unknown' regardless of the prior value.
        audioCurrent: 'unknown',
        rejectedAgainst: ['mairin'],
      },
    });
  });

  it("doesn't guess unresolved — a non-null server resolution ('history' tier → 'alias') is applied as returned", () => {
    // Rejecting X against Y doesn't have to leave X unresolved: some OTHER,
    // unblocked tier can still resolve it onto a different live character —
    // this is what the response-driven design exists to reflect correctly.
    const start = {
      characters: [makeChar('mairin'), makeChar('other')],
      orphanedCharacterFallbacks: {
        mayrin: {
          resolution: 'alias' as const,
          resolvedCharacterId: 'mairin',
          segments: 6,
          audioCurrent: 'true' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.applyOrphanRejection({
        orphanedId: 'mayrin',
        characterId: 'mairin',
        resolution: 'history',
        resolvedCharacterId: 'other',
      }),
    );
    expect(next.orphanedCharacterFallbacks?.mayrin).toEqual({
      resolution: 'alias',
      resolvedCharacterId: 'other',
      segments: 6,
      audioCurrent: 'unknown',
      rejectedAgainst: ['mairin'],
    });
  });

  it("collapses the 'normalised-id' tier to 'normalised' (the same tier→taxonomy mapping the collector uses)", () => {
    const start = {
      characters: [makeChar('mairin')],
      orphanedCharacterFallbacks: {
        mayrin: { resolution: 'unresolved' as const, segments: 6, audioCurrent: 'true' as const },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.applyOrphanRejection({
        orphanedId: 'mayrin',
        characterId: 'wrong-target',
        resolution: 'normalised-id',
        resolvedCharacterId: 'mairin',
      }),
    );
    expect(next.orphanedCharacterFallbacks?.mayrin.resolution).toBe('normalised');
  });

  it('preserves the other fields on the entry (characterId, voiceName, segments)', () => {
    const start = {
      characters: [makeChar('mairin')],
      orphanedCharacterFallbacks: {
        mayrin: {
          characterId: 'narrator',
          voiceName: 'qwen-oduvan',
          resolution: 'normalised' as const,
          resolvedCharacterId: 'mairin',
          segments: 3,
          audioCurrent: 'true' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.applyOrphanRejection({
        orphanedId: 'mayrin',
        characterId: 'mairin',
        resolution: null,
        resolvedCharacterId: undefined,
      }),
    );
    expect(next.orphanedCharacterFallbacks?.mayrin).toEqual({
      characterId: 'narrator',
      voiceName: 'qwen-oduvan',
      resolution: 'unresolved',
      resolvedCharacterId: undefined,
      segments: 3,
      audioCurrent: 'unknown',
      rejectedAgainst: ['mairin'],
    });
  });

  it('dedupes — rejecting the same (orphanedId, characterId) pair twice does not duplicate the chip target', () => {
    const start = {
      characters: [makeChar('mairin')],
      orphanedCharacterFallbacks: {
        mayrin: {
          resolution: 'alias' as const,
          resolvedCharacterId: 'mairin',
          segments: 6,
          audioCurrent: 'true' as const,
        },
      },
    };
    const payload = {
      orphanedId: 'mayrin',
      characterId: 'mairin',
      resolution: null,
      resolvedCharacterId: undefined,
    };
    const once = castSlice.reducer(start, castActions.applyOrphanRejection(payload));
    const twice = castSlice.reducer(once, castActions.applyOrphanRejection(payload));
    expect(twice.orphanedCharacterFallbacks?.mayrin.rejectedAgainst).toEqual(['mairin']);
  });

  it('accumulates a second distinct rejected target alongside the first', () => {
    const start = {
      characters: [makeChar('mairin'), makeChar('other')],
      orphanedCharacterFallbacks: {
        mayrin: {
          resolution: 'unresolved' as const,
          segments: 6,
          rejectedAgainst: ['mairin'],
          audioCurrent: 'true' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.applyOrphanRejection({
        orphanedId: 'mayrin',
        characterId: 'other',
        resolution: null,
        resolvedCharacterId: undefined,
      }),
    );
    expect(next.orphanedCharacterFallbacks?.mayrin.rejectedAgainst).toEqual(['mairin', 'other']);
  });

  it('leaves an unrelated orphaned entry untouched', () => {
    const start = {
      characters: [],
      orphanedCharacterFallbacks: {
        mayrin: {
          resolution: 'alias' as const,
          resolvedCharacterId: 'mairin',
          segments: 1,
          audioCurrent: 'true' as const,
        },
        'the-torment': {
          resolution: 'unresolved' as const,
          segments: 67,
          audioCurrent: 'false' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.applyOrphanRejection({
        orphanedId: 'mayrin',
        characterId: 'mairin',
        resolution: null,
        resolvedCharacterId: undefined,
      }),
    );
    // 'the-torment' was never the target of this reject — every field,
    // including 'audioCurrent', is untouched.
    expect(next.orphanedCharacterFallbacks?.['the-torment']).toEqual({
      resolution: 'unresolved',
      segments: 67,
      audioCurrent: 'false',
    });
  });

  it("#2129 — always moves audioCurrent to 'unknown', even starting from 'true' (the reducer has no history/segments to compute a real verdict)", () => {
    const start = {
      characters: [makeChar('mairin')],
      orphanedCharacterFallbacks: {
        mayrin: {
          resolution: 'alias' as const,
          resolvedCharacterId: 'mairin',
          segments: 6,
          audioCurrent: 'true' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.applyOrphanRejection({
        orphanedId: 'mayrin',
        characterId: 'mairin',
        resolution: null,
        resolvedCharacterId: undefined,
      }),
    );
    expect(next.orphanedCharacterFallbacks?.mayrin.audioCurrent).toBe('unknown');
  });

  it('is a no-op for an orphaned id no longer in the map', () => {
    const start = { characters: [], orphanedCharacterFallbacks: {} };
    const next = castSlice.reducer(
      start,
      castActions.applyOrphanRejection({
        orphanedId: 'ghost',
        characterId: 'mairin',
        resolution: null,
        resolvedCharacterId: undefined,
      }),
    );
    expect(next).toEqual(start);
  });
});

describe('castSlice — undoOrphanRejection (#2092/#2089 D5)', () => {
  it('applies the server-returned resolution and drops the target out of rejectedAgainst, clearing the field when empty', () => {
    const start = {
      characters: [makeChar('mairin')],
      orphanedCharacterFallbacks: {
        mayrin: {
          resolution: 'unresolved' as const,
          segments: 6,
          rejectedAgainst: ['mairin'],
          audioCurrent: 'unknown' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.undoOrphanRejection({
        orphanedId: 'mayrin',
        characterId: 'mairin',
        resolution: 'history',
        resolvedCharacterId: 'mairin',
      }),
    );
    expect(next.orphanedCharacterFallbacks?.mayrin).toEqual({
      resolution: 'alias',
      resolvedCharacterId: 'mairin',
      segments: 6,
      // #2129 — the reducer cannot compute currency here either; per known
      // limit 2, `restoreSupersededId` stamps the CURRENT seq on an undo, so
      // the server's next real verdict is `false` — 'unknown' is the honest
      // fail-closed placeholder, never a stale 'true'.
      audioCurrent: 'unknown',
      rejectedAgainst: undefined,
    });
  });

  it('leaves other rejected targets in place when undoing only one', () => {
    const start = {
      characters: [makeChar('mairin'), makeChar('other')],
      orphanedCharacterFallbacks: {
        mayrin: {
          resolution: 'unresolved' as const,
          segments: 6,
          rejectedAgainst: ['mairin', 'other'],
          audioCurrent: 'unknown' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.undoOrphanRejection({
        orphanedId: 'mayrin',
        characterId: 'mairin',
        resolution: null,
        resolvedCharacterId: undefined,
      }),
    );
    expect(next.orphanedCharacterFallbacks?.mayrin.rejectedAgainst).toEqual(['other']);
  });

  it("resolution stays 'unresolved' when the undo's own resolution is null (nothing left to resolve onto)", () => {
    const start = {
      characters: [],
      orphanedCharacterFallbacks: {
        mayrin: {
          resolution: 'unresolved' as const,
          segments: 6,
          rejectedAgainst: ['mairin'],
          audioCurrent: 'unknown' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.undoOrphanRejection({
        orphanedId: 'mayrin',
        characterId: 'mairin',
        resolution: null,
        resolvedCharacterId: undefined,
      }),
    );
    expect(next.orphanedCharacterFallbacks?.mayrin).toEqual({
      resolution: 'unresolved',
      resolvedCharacterId: undefined,
      segments: 6,
      audioCurrent: 'unknown',
      rejectedAgainst: undefined,
    });
  });

  it("#2129 — always moves audioCurrent to 'unknown', even starting from 'true' (restoreSupersededId stamps the CURRENT seq, so the server's next verdict is 'false' — this reducer must not keep claiming 'true')", () => {
    const start = {
      characters: [makeChar('mairin')],
      orphanedCharacterFallbacks: {
        mayrin: {
          resolution: 'unresolved' as const,
          segments: 6,
          rejectedAgainst: ['mairin'],
          audioCurrent: 'true' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.undoOrphanRejection({
        orphanedId: 'mayrin',
        characterId: 'mairin',
        resolution: 'history',
        resolvedCharacterId: 'mairin',
      }),
    );
    expect(next.orphanedCharacterFallbacks?.mayrin.audioCurrent).toBe('unknown');
  });

  it('is a no-op for an orphaned id no longer in the map', () => {
    const start = { characters: [], orphanedCharacterFallbacks: {} };
    const next = castSlice.reducer(
      start,
      castActions.undoOrphanRejection({
        orphanedId: 'ghost',
        characterId: 'mairin',
        resolution: null,
        resolvedCharacterId: undefined,
      }),
    );
    expect(next).toEqual(start);
  });
});

describe('castSlice — applyOrphanLink (#2238, currency reset added at the #2128/#2129 merge)', () => {
  it('applies the server-returned resolution and resolvedCharacterId', () => {
    const start = {
      characters: [makeChar('mairin')],
      orphanedCharacterFallbacks: {
        coalfall: {
          resolution: 'unresolved' as const,
          segments: 13,
          audioCurrent: 'false' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.applyOrphanLink({
        orphanedId: 'coalfall',
        characterId: 'mairin',
        resolution: 'history',
        resolvedCharacterId: 'mairin',
      }),
    );
    expect(next.orphanedCharacterFallbacks?.coalfall).toEqual({
      resolution: 'alias',
      resolvedCharacterId: 'mairin',
      segments: 13,
      audioCurrent: 'unknown',
    });
  });

  it("moves audioCurrent to 'unknown', even starting from 'true' — a link changes what the id resolves onto, so a prior currency verdict is stale evidence, not current evidence (merge-reconciliation fix: this reducer used to leave audioCurrent untouched, unlike its applyOrphanRejection/undoOrphanRejection siblings)", () => {
    const start = {
      characters: [makeChar('mairin')],
      orphanedCharacterFallbacks: {
        coalfall: {
          resolution: 'unresolved' as const,
          segments: 13,
          audioCurrent: 'true' as const,
        },
      },
    };
    const next = castSlice.reducer(
      start,
      castActions.applyOrphanLink({
        orphanedId: 'coalfall',
        characterId: 'mairin',
        resolution: 'history',
        resolvedCharacterId: 'mairin',
      }),
    );
    expect(next.orphanedCharacterFallbacks?.coalfall.audioCurrent).toBe('unknown');
  });

  it('is a no-op for an orphaned id no longer in the map', () => {
    const start = { characters: [], orphanedCharacterFallbacks: {} };
    const next = castSlice.reducer(
      start,
      castActions.applyOrphanLink({
        orphanedId: 'ghost',
        characterId: 'mairin',
        resolution: null,
        resolvedCharacterId: undefined,
      }),
    );
    expect(next).toEqual(start);
  });
});

describe('castSlice — applyNotLinked / removeNotLinked (cross-book variant, plan 101 + fs-11)', () => {
  it('applyNotLinked appends the symmetric entry; dedups on repeat', () => {
    const start = baseState([makeChar('eliza')]);
    const once = castSlice.reducer(
      start,
      castActions.applyNotLinked({
        characterId: 'eliza',
        otherBookId: 'sb',
        otherCharacterId: 'eliza_sb',
      }),
    );
    expect(once.characters[0].notLinkedTo).toEqual([{ bookId: 'sb', characterId: 'eliza_sb' }]);
    const twice = castSlice.reducer(
      once,
      castActions.applyNotLinked({
        characterId: 'eliza',
        otherBookId: 'sb',
        otherCharacterId: 'eliza_sb',
      }),
    );
    expect(twice.characters[0].notLinkedTo).toEqual([{ bookId: 'sb', characterId: 'eliza_sb' }]);
  });

  it('removeNotLinked strips the matching pair, leaving any others intact', () => {
    const start = baseState([
      makeChar('eliza', {
        notLinkedTo: [
          { bookId: 'sb', characterId: 'eliza_sb' },
          { bookId: 'tb', characterId: 'eliza_tb' },
        ],
      }),
    ]);
    const next = castSlice.reducer(
      start,
      castActions.removeNotLinked({
        characterId: 'eliza',
        otherBookId: 'sb',
        otherCharacterId: 'eliza_sb',
      }),
    );
    expect(next.characters[0].notLinkedTo).toEqual([{ bookId: 'tb', characterId: 'eliza_tb' }]);
  });

  it('removeNotLinked is a no-op for an absent pair or missing character', () => {
    const start = baseState([makeChar('eliza', { notLinkedTo: [] })]);
    const sameAbsent = castSlice.reducer(
      start,
      castActions.removeNotLinked({
        characterId: 'eliza',
        otherBookId: 'sb',
        otherCharacterId: 'eliza_sb',
      }),
    );
    expect(sameAbsent.characters[0].notLinkedTo).toEqual([]);
    const ghost = castSlice.reducer(
      start,
      castActions.removeNotLinked({
        characterId: 'ghost',
        otherBookId: 'sb',
        otherCharacterId: 'eliza_sb',
      }),
    );
    expect(ghost).toEqual(start);
  });
});

describe('castSlice — mergeCharacters (srv-13 preservation)', () => {
  it('preserves voice fields, notLinkedTo and unions aliases on a surviving character', () => {
    const start = baseState([
      makeChar('marlow', {
        voiceState: 'reused',
        voiceId: 'marlow',
        matchedFrom: { bookId: 'b0', characterId: 'marlow', confidence: 0.9 },
        overrideTtsVoices: { qwen: { name: 'qwen-marlow' } },
        ttsEngine: 'qwen',
        voiceStyle: 'witty',
        notLinkedTo: [{ bookId: 'b1', characterId: 'marlow-young' }],
        aliases: ['Marlow', 'Sir Singe'],
      }),
    ]);
    // Analyzer snapshot: same id, fresh attribution, NO voice/link fields,
    // a sparser alias set.
    const next = castSlice.reducer(
      start,
      castActions.mergeCharacters([makeChar('marlow', { aliases: ['Marlow', 'Mr. Halden'] })]),
    );
    const marlow = next.characters[0];
    expect(marlow.voiceId).toBe('marlow');
    expect(marlow.voiceState).toBe('reused');
    expect(marlow.matchedFrom).toEqual({ bookId: 'b0', characterId: 'marlow', confidence: 0.9 });
    expect(marlow.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-marlow' } });
    expect(marlow.ttsEngine).toBe('qwen');
    expect(marlow.voiceStyle).toBe('witty');
    expect(marlow.notLinkedTo).toEqual([{ bookId: 'b1', characterId: 'marlow-young' }]);
    expect(marlow.aliases).toEqual(['Marlow', 'Sir Singe', 'Mr. Halden']);
  });
});

describe('castSlice — applyMerge (srv-13 preservation)', () => {
  it('preserves designed voice, persona, notLinkedTo and unions aliases (server omits them)', () => {
    const start = baseState([
      makeChar('wren', {
        voiceState: 'reused',
        voiceId: 'wren',
        matchedFrom: { bookId: 'b0', characterId: 'wren', confidence: 0.92 },
        overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
        ttsEngine: 'qwen',
        voiceStyle: 'earnest',
        notLinkedTo: [{ bookId: 'b1', characterId: 'wren-teen' }],
        aliases: ['Wren Sparrow'],
      }),
    ]);
    // Server merge response: authoritative roster but no voice fields, sparse aliases.
    const next = castSlice.reducer(
      start,
      castActions.applyMerge({
        characters: [makeChar('wren', { aliases: ['Soph'] })],
        sourceId: 'x',
        targetId: 'wren',
      }),
    );
    const wren = next.characters[0];
    expect(wren.voiceId).toBe('wren');
    expect(wren.voiceState).toBe('reused');
    expect(wren.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-wren' } });
    expect(wren.ttsEngine).toBe('qwen');
    expect(wren.voiceStyle).toBe('earnest');
    expect(wren.notLinkedTo).toEqual([{ bookId: 'b1', characterId: 'wren-teen' }]);
    expect(wren.aliases).toEqual(['Wren Sparrow', 'Soph']);
  });
});

describe('castSlice — removeCharacterEmotionVariant (fs-34)', () => {
  const withVariants = () =>
    baseState([
      makeChar('maerin', {
        overrideTtsVoices: {
          qwen: {
            name: 'qwen-v_maerin',
            variants: {
              angry: { name: 'qwen-v_maerin__angry' },
              sad: { name: 'qwen-v_maerin__sad' },
            },
          },
        },
      }),
    ]);

  it('drops one variant, leaving base + siblings intact', () => {
    const next = castSlice.reducer(
      withVariants(),
      castActions.removeCharacterEmotionVariant({ characterId: 'maerin', emotion: 'angry' }),
    );
    const qwen = next.characters[0].overrideTtsVoices!.qwen!;
    expect(qwen.variants).toEqual({ sad: { name: 'qwen-v_maerin__sad' } });
    expect(qwen.name).toBe('qwen-v_maerin');
  });

  it('clears the variants map when the last variant is removed', () => {
    const single = baseState([
      makeChar('maerin', {
        overrideTtsVoices: { qwen: { name: 'qwen-v_maerin', variants: { angry: { name: 'x' } } } },
      }),
    ]);
    const next = castSlice.reducer(
      single,
      castActions.removeCharacterEmotionVariant({ characterId: 'maerin', emotion: 'angry' }),
    );
    expect(next.characters[0].overrideTtsVoices!.qwen!.variants).toBeUndefined();
  });

  it('is a no-op for an unknown character or absent variant', () => {
    const start = withVariants();
    const unknown = castSlice.reducer(
      start,
      castActions.removeCharacterEmotionVariant({ characterId: 'ghost', emotion: 'angry' }),
    );
    expect(unknown.characters[0].overrideTtsVoices!.qwen!.variants).toEqual({
      angry: { name: 'qwen-v_maerin__angry' },
      sad: { name: 'qwen-v_maerin__sad' },
    });
    const absent = castSlice.reducer(
      start,
      castActions.removeCharacterEmotionVariant({ characterId: 'maerin', emotion: 'excited' }),
    );
    expect(Object.keys(absent.characters[0].overrideTtsVoices!.qwen!.variants!)).toHaveLength(2);
  });
});

describe('castSlice — clearCharacterEmotionVariants (redesign invalidation)', () => {
  const withVariants = () =>
    baseState([
      makeChar('maerin', {
        overrideTtsVoices: {
          qwen: {
            name: 'qwen-v_maerin',
            variants: {
              angry: { name: 'qwen-v_maerin__angry' },
              sad: { name: 'qwen-v_maerin__sad' },
            },
          },
        },
      }),
    ]);

  it('drops the whole variants map, leaving the base name intact', () => {
    const next = castSlice.reducer(
      withVariants(),
      castActions.clearCharacterEmotionVariants({ characterId: 'maerin' }),
    );
    const qwen = next.characters[0].overrideTtsVoices!.qwen!;
    expect(qwen.variants).toBeUndefined();
    expect(qwen.name).toBe('qwen-v_maerin');
  });

  it('is a no-op for an unknown character or a character with no variants', () => {
    const unknown = castSlice.reducer(
      withVariants(),
      castActions.clearCharacterEmotionVariants({ characterId: 'ghost' }),
    );
    expect(Object.keys(unknown.characters[0].overrideTtsVoices!.qwen!.variants!)).toHaveLength(2);

    const noVariants = baseState([
      makeChar('solo', { overrideTtsVoices: { qwen: { name: 'qwen-v_solo' } } }),
    ]);
    const after = castSlice.reducer(
      noVariants,
      castActions.clearCharacterEmotionVariants({ characterId: 'solo' }),
    );
    expect(after.characters[0].overrideTtsVoices!.qwen!.name).toBe('qwen-v_solo');
  });
});

describe('castSlice — setDeclinedVoice (#3992 pass 3)', () => {
  const payload = { characterId: 'wren', declinedVoiceFrom: ['book-one'], declinedVoiceUuids: ['u_shared'] };
  it('mirrors both marker lists onto the row', () => {
    const next = castSlice.reducer(baseState([makeChar('wren', {})]), castActions.setDeclinedVoice(payload));
    expect(next.characters[0].declinedVoiceFrom).toEqual(['book-one']);
    expect((next.characters[0] as { declinedVoiceUuids?: string[] }).declinedVoiceUuids).toEqual(['u_shared']);
  });
  it('is a no-op for an unknown character', () => {
    const next = castSlice.reducer(
      baseState([makeChar('other', {})]),
      castActions.setDeclinedVoice(payload),
    );
    expect(next.characters[0].declinedVoiceFrom).toBeUndefined();
  });
});

describe('castSlice — setCharacterVoiceUuid and a fork (#3992 pass 3)', () => {
  const forkedRow = () =>
    baseState([
      makeChar('wren', {
        voiceUuid: 'u_shared',
        overrideTtsVoices: {
          qwen: { name: 'qwen-u_shared', variants: { angry: { name: 'qwen-u_shared__angry' } } },
        },
      } as never),
    ]);

  it('a CHANGED uuid drops the qwen variants and renames the slot, as the server fork did (#4067)', () => {
    const next = castSlice.reducer(
      forkedRow(),
      castActions.setCharacterVoiceUuid({ characterId: 'wren', voiceUuid: 'u_forked' }),
    );
    expect(next.characters[0].voiceUuid).toBe('u_forked');
    expect(next.characters[0].overrideTtsVoices!.qwen!.variants).toBeUndefined();
    expect(next.characters[0].overrideTtsVoices!.qwen!.name).toBe('qwen-u_forked');
  });

  it('a CHANGED uuid leaves a libraryUuid slot’s name alone (#4067)', () => {
    const next = castSlice.reducer(
      baseState([
        makeChar('wren', {
          voiceUuid: 'u_shared',
          overrideTtsVoices: { qwen: { name: 'qwen-lib_1', libraryUuid: 'lib_1' } },
        } as never),
      ]),
      castActions.setCharacterVoiceUuid({ characterId: 'wren', voiceUuid: 'u_forked' }),
    );
    expect(next.characters[0].overrideTtsVoices!.qwen!.name).toBe('qwen-lib_1');
  });

  it('the same uuid, a first mint, or an unknown character leaves the variants alone', () => {
    const same = castSlice.reducer(
      forkedRow(),
      castActions.setCharacterVoiceUuid({ characterId: 'wren', voiceUuid: 'u_shared' }),
    );
    expect(Object.keys(same.characters[0].overrideTtsVoices!.qwen!.variants!)).toEqual(['angry']);

    const minted = castSlice.reducer(
      baseState([
        makeChar('wren', {
          overrideTtsVoices: { qwen: { name: 'qwen-v', variants: { sad: { name: 'qwen-v__sad' } } } },
        } as never),
      ]),
      castActions.setCharacterVoiceUuid({ characterId: 'wren', voiceUuid: 'u_new' }),
    );
    expect(Object.keys(minted.characters[0].overrideTtsVoices!.qwen!.variants!)).toEqual(['sad']);
    expect(minted.characters[0].overrideTtsVoices!.qwen!.name).toBe('qwen-v'); // a first mint keeps the legacy name

    const ghost = castSlice.reducer(
      forkedRow(),
      castActions.setCharacterVoiceUuid({ characterId: 'ghost', voiceUuid: 'x' }),
    );
    expect(ghost.characters[0].voiceUuid).toBe('u_shared');
  });
});

describe('castSlice — forkCharacterVoiceUuid mirrors withForkedUuid (#4067)', () => {
  const qwenRow = (qwen: Record<string, unknown>, voiceUuid?: string) =>
    baseState([makeChar('wren', { voiceUuid, overrideTtsVoices: { qwen } } as never)]);

  it('renames the slot, drops variants and takes the uuid', () => {
    const next = castSlice.reducer(
      qwenRow({ name: 'qwen-u_shared', variants: { angry: { name: 'qwen-u_shared__angry' } } }, 'u_shared'),
      castActions.forkCharacterVoiceUuid({ characterId: 'wren', voiceUuid: 'u_fresh' }),
    );
    const c = next.characters[0];
    expect(c.voiceUuid).toBe('u_fresh');
    expect(c.overrideTtsVoices!.qwen!.name).toBe('qwen-u_fresh');
    expect(c.overrideTtsVoices!.qwen!.variants).toBeUndefined();
  });

  it('a row that already has the uuid is as the server left it: it keeps its variants (#6867)', () => {
    const start = qwenRow({ name: 'qwen-u_fresh', variants: { angry: { name: 'qwen-u_fresh__angry' } } }, 'u_fresh');
    const next = castSlice.reducer(start, castActions.forkCharacterVoiceUuid({ characterId: 'wren', voiceUuid: 'u_fresh' }));
    expect(next).toEqual(start);
  });

  it('a libraryUuid slot keeps its name; a row with no qwen slot just takes the uuid', () => {
    const lib = castSlice.reducer(
      qwenRow({ name: 'qwen-lib_1', libraryUuid: 'lib_1' }, 'u_shared'),
      castActions.forkCharacterVoiceUuid({ characterId: 'wren', voiceUuid: 'u_fresh' }),
    );
    expect(lib.characters[0].overrideTtsVoices!.qwen!.name).toBe('qwen-lib_1');
    const bare = castSlice.reducer(
      baseState([makeChar('wren', {} as never)]),
      castActions.forkCharacterVoiceUuid({ characterId: 'wren', voiceUuid: 'u_fresh' }),
    );
    expect(bare.characters[0].voiceUuid).toBe('u_fresh');
    expect(bare.characters[0].overrideTtsVoices).toBeUndefined();
  });
});

describe('selectCastTierByCharacterId (#1308)', () => {
  it('maps characterId to its pinned ttsModelKey', () => {
    const s = {
      cast: baseState([
        makeChar('marlow', { ttsModelKey: 'qwen3-tts-0.6b' } as Partial<Character>),
        makeChar('oduvan', { ttsModelKey: 'kokoro-v1' } as Partial<Character>),
      ]),
    };
    const tiers = selectCastTierByCharacterId(s);
    expect(tiers.get('marlow')).toBe('qwen3-tts-0.6b');
    expect(tiers.get('oduvan')).toBe('kokoro-v1');
  });

  it('returns a stable reference across calls with an unchanged characters array', () => {
    const s = { cast: baseState([makeChar('marlow')]) };
    expect(selectCastTierByCharacterId(s)).toBe(selectCastTierByCharacterId(s));
  });
});

describe('selectCharacterNamesById (#3680)', () => {
  it('maps id to name and skips a character without a non-empty name', () => {
    const s = {
      cast: baseState([
        makeChar('marlow', { name: 'Marlow' }),
        makeChar('ghost', { name: '' }),
        makeChar('blank', { name: '   ' }),
      ]),
    };
    expect(selectCharacterNamesById(s)).toEqual({ marlow: 'Marlow' });
  });

  it('returns a stable reference across calls with an unchanged characters array', () => {
    const s = { cast: baseState([makeChar('marlow')]) };
    expect(selectCharacterNamesById(s)).toBe(selectCharacterNamesById(s));
  });
});

describe('castSlice — the per-book analysis era (plan 291, #4031)', () => {
  it('latchAnalysisEra is per book and moves the epoch; clearAnalysisEra is a no-op once the epoch moved', () => {
    let s = castSlice.reducer(baseState([]), castActions.latchAnalysisEra({ bookId: 'A' }));
    s = castSlice.reducer(s, castActions.latchAnalysisEra({ bookId: 'A' }));
    expect(s.analysisEra).toEqual({ A: { epoch: 2 } });
    expect(s.analysisEra?.B).toBeUndefined();
    s = castSlice.reducer(s, castActions.clearAnalysisEra({ bookId: 'A', epoch: 1 }));
    expect(s.analysisEra).toEqual({ A: { epoch: 2 } });
    s = castSlice.reducer(s, castActions.clearAnalysisEra({ bookId: 'A', epoch: 2 }));
    expect(s.analysisEra).toEqual({});
  });

  it('the epoch is monotonic per book: a clear never restarts it (round 1, Minor 7)', () => {
    let s = castSlice.reducer(baseState([]), castActions.latchAnalysisEra({ bookId: 'A' }));
    s = castSlice.reducer(s, castActions.clearAnalysisEra({ bookId: 'A', epoch: 1 }));
    expect(s.analysisEra).toEqual({});
    s = castSlice.reducer(s, castActions.latchAnalysisEra({ bookId: 'A' }));
    expect(s.analysisEra).toEqual({ A: { epoch: 2 } });
    /* A stale clear from the first era cannot clear the second. */
    s = castSlice.reducer(s, castActions.clearAnalysisEra({ bookId: 'A', epoch: 1 }));
    expect(s.analysisEra).toEqual({ A: { epoch: 2 } });
  });

  it('hydrateCharacters and the book-switch resets never clear or move an era', async () => {
    const { configureStore } = await import('@reduxjs/toolkit');
    const { manuscriptSlice } = await import('./manuscript-slice');
    const { chaptersSlice } = await import('./chapters-slice');
    const { changeLogSlice } = await import('./change-log-slice');
    const { resetBookSlices } = await import('./reset-book-slices');
    const store = configureStore({
      reducer: {
        cast: castSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        chapters: chaptersSlice.reducer,
        changeLog: changeLogSlice.reducer,
      },
    });
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    store.dispatch(castActions.hydrateCharacters([makeChar('wren')]));
    store.dispatch(castActions.hydrateCharacters([]));
    /* The book switch (routes/index.tsx's resets call the same action). */
    resetBookSlices(store.dispatch, 'B');
    expect(store.getState().cast.analysisEra).toEqual({ A: { epoch: 2 } });
  });
});

describe('castSlice — pruneStaleEmotionVariants (#4040)', () => {
  const row = (id: string) =>
    makeChar(id, {
      overrideTtsVoices: {
        qwen: {
          name: 'qwen-shared',
          variants: { angry: { name: 'a' }, sad: { name: 's' } },
        },
      },
    });

  it('keeps only the emotions the fresh read still names, per row, and never adds one', () => {
    const both = ['angry', 'sad'];
    const next = castSlice.reducer(
      baseState([row('a'), row('b'), row('c')]),
      castActions.pruneStaleEmotionVariants([
        { id: 'a', emotions: both, variants: { sad: { name: 's' }, happy: { name: 'h' } } },
        { id: 'b', emotions: both },
      ]),
    );
    expect(Object.keys(next.characters[0].overrideTtsVoices!.qwen!.variants!)).toEqual(['sad']);
    expect(next.characters[1].overrideTtsVoices!.qwen!.variants).toBeUndefined();
    expect(next.characters[1].overrideTtsVoices!.qwen!.name).toBe('qwen-shared');
    // a row the read does not name is untouched
    expect(Object.keys(next.characters[2].overrideTtsVoices!.qwen!.variants!)).toHaveLength(2);
  });

  it('never prunes an emotion outside the dispatch-time snapshot', () => {
    const next = castSlice.reducer(
      baseState([row('a')]),
      castActions.pruneStaleEmotionVariants([{ id: 'a', emotions: ['angry'] }]),
    );
    expect(Object.keys(next.characters[0].overrideTtsVoices!.qwen!.variants!)).toEqual(['sad']);
  });
});

describe('castSlice — matchFactors belong to the current link only (A120 F5 review)', () => {
  const factors = [{ id: 'name_exact', label: 'Name match', score: 1, detail: 'same' }];
  const linked = () =>
    baseState([
      makeChar('m', {
        voiceState: 'reused',
        matchedFrom: { bookId: 'b0', characterId: 'x', confidence: 0.9 },
        matchFactors: factors,
      }),
    ]);

  it('a manual link drops the previous candidate\'s factors', () => {
    const next = castSlice.reducer(
      linked(),
      castActions.applyManualMatch({
        characterId: 'm',
        matchedFrom: { bookId: 'b1', characterId: 'y', confidence: 1, byHand: true },
      }),
    );
    expect(next.characters[0].matchFactors).toBeUndefined();
  });

  it('declining a match drops its factors', () => {
    const next = castSlice.reducer(linked(), castActions.declineMatch('m'));
    expect(next.characters[0].matchFactors).toBeUndefined();
  });
});

describe('castSlice — mirrorCopiedVoice (#6243)', () => {
  const borrowed = makeChar('bob', {
    attributes: ['Male'],
    voiceUuid: 'old-uuid',
    voiceId: 'v_narrator',
    voiceStyle: 'old style',
    matchedFrom: { bookId: 'b0', characterId: 'n', bookTitle: 'Zero', confidence: 1 },
    matchFactors: [],
    declinedVoiceFrom: ['b9'],
    declinedVoiceUuids: ['u9'],
  });

  const run = (row: Character) =>
    castSlice.reducer(
      baseState([borrowed, makeChar('other')]) as never,
      castActions.mirrorCopiedVoice({ characterId: 'bob', row }),
    ).characters;

  it('copies the voice keys from the row and keeps everything else', () => {
    const row = makeChar('bob', {
      name: 'Server name',
      attributes: ['Female'],
      voiceUuid: 'new-uuid',
      voiceState: 'tuned',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-new-uuid' } },
      voiceStyle: 'new style',
      voiceId: 'v_new',
      matchedFrom: { bookId: 'b1', characterId: 'm', bookTitle: 'One', confidence: 1 },
      matchFactors: [],
      declinedVoiceFrom: ['b2'],
      declinedVoiceUuids: ['u2'],
    });
    const [bob, other] = run(row);
    expect(bob).toEqual({ ...row, name: 'bob', attributes: ['Male'] });
    expect(other).toEqual(makeChar('other'));
  });

  it('deletes a voice key the row lacks', () => {
    const [bob] = run(makeChar('bob', { voiceUuid: 'new-uuid' }));
    expect(Object.keys(bob).sort()).toEqual(
      ['attributes', 'color', 'id', 'name', 'role', 'voiceState', 'voiceUuid'].sort(),
    );
  });
});

describe('castSlice — a row that borrows a linked book\'s voice (#6259)', () => {
  const lent = {
    ttsEngine: 'qwen' as const,
    voiceUuid: 'u-src',
    voiceStyle: 'calm',
    overrideTtsVoices: {
      qwen: {
        name: 'qwen-u-src',
        libraryUuid: 'lib',
        provenance: 'designed' as const,
        variants: { angry: { name: 'qwen-u-src__angry' } },
      },
      coqui: { name: 'xtts-lib', libraryUuid: 'lib', provenance: 'designed' as const },
    },
  };
  const linked = makeChar('bob', { ...lent, borrowedVoice: lent });
  const after = (...actions: Parameters<typeof castSlice.reducer>[1][]) =>
    actions.reduce(
      (s, a) => castSlice.reducer(s, a),
      baseState([structuredClone(linked)]) as unknown as ReturnType<typeof castSlice.reducer>,
    ).characters[0];

  it('a designed voice is a new slot, with nothing of the borrowed one', () => {
    const bob = after(
      castActions.setQwenOverrideName({ characterId: 'bob', voiceId: 'qwen-bob' }),
      castActions.setCharacterVoiceUuid({ characterId: 'bob', voiceUuid: 'u-new' }),
    );
    expect(bob.overrideTtsVoices?.qwen).toEqual({ name: 'qwen-bob' });
    expect(bob.voiceUuid).toBe('u-new');
    /* The other engine is still the linked book's. */
    expect(bob.borrowedVoice).toEqual({
      ttsEngine: 'qwen',
      voiceStyle: 'calm',
      overrideTtsVoices: { coqui: lent.overrideTtsVoices.coqui },
    });
  });

  it.each([
    ['a My voice', 'designed' as const, 'qwen-new', { name: 'qwen-new' }],
    ['the same My voice', 'designed' as const, 'qwen-lib', { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' }],
    ['a clone', 'cloned' as const, 'qwen-new', { name: 'qwen-new', libraryUuid: 'lib', provenance: 'cloned' }],
  ])('a designed voice over %s, as the server writes it (#6886)', (_label, provenance, voiceId, qwen) => {
    const own = makeChar('bob', { overrideTtsVoices: { qwen: { name: 'qwen-lib', libraryUuid: 'lib', provenance } } });
    const state = baseState([own]) as unknown as ReturnType<typeof castSlice.reducer>;
    const next = castSlice.reducer(state, castActions.setQwenOverrideName({ characterId: 'bob', voiceId }));
    expect(next.characters[0].overrideTtsVoices).toEqual({ qwen });
  });

  it('a first uuid is no fork, whichever of the two arrives first', () => {
    const bob = after(
      castActions.setCharacterVoiceUuid({ characterId: 'bob', voiceUuid: 'u-new' }),
      castActions.setQwenOverrideName({ characterId: 'bob', voiceId: 'qwen-bob' }),
    );
    expect(bob).toMatchObject({ voiceUuid: 'u-new', overrideTtsVoices: { qwen: { name: 'qwen-bob' } } });
  });

  it('a My voices assign is a new slot, even of the same voice', () => {
    const bob = after(
      castActions.setOverrideVoiceName({
        characterId: 'bob',
        engine: 'coqui',
        name: 'xtts-lib',
        libraryUuid: 'lib',
        provenance: 'designed',
      }),
    );
    expect(bob.overrideTtsVoices?.coqui).toEqual(lent.overrideTtsVoices.coqui);
    expect(bob.borrowedVoice?.overrideTtsVoices).toEqual({ qwen: lent.overrideTtsVoices.qwen });
    expect(bob.voiceUuid).toBe('u-src');
  });

  it('a fork onto its own uuid leaves the borrowed slot behind', () => {
    const bob = after(castActions.forkCharacterVoiceUuid({ characterId: 'bob', voiceUuid: 'u-new' }));
    expect(bob.voiceUuid).toBe('u-new');
    expect(bob.overrideTtsVoices?.qwen).toBeUndefined();
  });

  it('a new manual link takes the voices of the answer, the mark on what is lent included (#6304)', () => {
    const own = { ...linked, overrideTtsVoices: { ...lent.overrideTtsVoices, gemini: { name: 'Puck' } } };
    const rows = [structuredClone(own)] as Character[];
    const bob = castSlice.reducer(
      baseState(
        withSavedVoices(rows, rows, [{ id: 'bob', overrideTtsVoices: { gemini: { name: 'Puck' } } }]),
      ) as unknown as ReturnType<typeof castSlice.reducer>,
      castActions.applyManualMatch({
        characterId: 'bob',
        matchedFrom: { bookId: 'other', characterId: 'bob', bookTitle: 'Other', byHand: true },
      }),
    ).characters[0];
    expect(bob.overrideTtsVoices).toEqual({ gemini: { name: 'Puck' } });
    expect(bob.voiceUuid).toBeUndefined();
    expect(bob.borrowedVoice).toBeUndefined();
  });
  it('a copied voice replaces the mark', () => {
    const row = makeChar('bob', { overrideTtsVoices: { qwen: { name: 'qwen-copy' } } });
    expect(after(castActions.mirrorCopiedVoice({ characterId: 'bob', row })).borrowedVoice).toBeUndefined();
  });

  it.each([
    ['a merge', castActions.applyMerge({ characters: [makeChar('bob')], sourceId: 'x', targetId: 'bob' })],
    ['an analysis', castActions.hydrateFromAnalysis({ characters: [makeChar('bob')] } as AnalyseResponse)],
    ['a live snapshot', castActions.replaceLiveRoster([makeChar('bob')])],
  ])('%s keeps the mark and the uuid with the voice', (_name, action) => {
    expect(after(action)).toMatchObject({ ...lent, borrowedVoice: lent });
  });
});

describe('castSlice — the shared-voice mark (#6283)', () => {
  const marked = makeChar('bob', { voiceId: 'v', sharedVoiceId: 'v' });
  const after = (action: Parameters<typeof castSlice.reducer>[1]) =>
    castSlice.reducer(
      baseState([structuredClone(marked)]) as unknown as ReturnType<typeof castSlice.reducer>,
      action,
    ).characters[0];

  it('a copied voice takes the mark from the answered row', () => {
    const row = makeChar('bob', { voiceUuid: 'u' });
    expect(
      after(castActions.mirrorCopiedVoice({ characterId: 'bob', row })).sharedVoiceId,
    ).toBeUndefined();
    expect(
      after(castActions.mirrorCopiedVoice({ characterId: 'bob', row: marked })).sharedVoiceId,
    ).toBe('v');
  });

  const run = (rows: Character[], action: Parameters<typeof castSlice.reducer>[1]) =>
    castSlice.reducer(
      baseState(structuredClone(rows)) as unknown as ReturnType<typeof castSlice.reducer>,
      action,
    ).characters;
  const left = { voiceId: 'v', ownVoiceId: 'v' };

  it('markOwnVoice takes that row only off the share', () => {
    const next = run(
      [marked, { ...marked, id: 'other' }],
      castActions.markOwnVoice({ characterId: 'bob' }),
    );
    expect(next[0]).toMatchObject(left);
    expect(next[0].sharedVoiceId).toBeUndefined();
    expect(next[1]).toEqual({ ...marked, id: 'other' });
  });

  it('markOwnVoice leaves a row with no counting mark as it is', () => {
    const stale = { ...marked, sharedVoiceId: 'w' };
    expect(run([stale], castActions.markOwnVoice({ characterId: 'bob' }))[0]).toEqual(stale);
  });

  it('a recorded "Don\'t reuse" ends the share', () => {
    const [bob] = run(
      [marked],
      castActions.setDeclinedVoice({
        characterId: 'bob',
        declinedVoiceFrom: ['b1'],
        declinedVoiceUuids: [],
      }),
    );
    expect(bob).toMatchObject(left);
    expect(bob.sharedVoiceId).toBeUndefined();
  });

  const source = makeChar('v', { name: 'Wren', aliases: ['Wren Sparrow'] });
  const named = makeChar('sparrow', { name: 'Wren Sparrow', voiceId: 'v', sharedVoiceId: 'v' });
  const unnamed = makeChar('ashby', { name: 'Ashby', voiceId: 'v', sharedVoiceId: 'v' });

  /* Which rows leave the share is the route's answer (cast-aliases.ts): it reads the whole
     series, the browser only one book. */
  it.each([
    [
      'unlinking',
      (leftShare?: string[]) =>
        castActions.applyUnlinkAlias({
          sourceCharacterId: 'v',
          aliasName: 'wren sparrow',
          newCharacter: makeChar('new', { name: 'Wren Sparrow' }),
          leftShare,
        }),
    ],
    [
      'repointing',
      (leftShare?: string[]) =>
        castActions.applyRepointAlias({
          sourceCharacterId: 'v',
          aliasName: 'wren sparrow',
          targetCharacterId: 'new',
          leftShare,
        }),
    ],
  ])('%s an alias ends the share of the rows the route names, and no other', (_what, action) => {
    const rows = [source, named, unnamed, makeChar('new')];
    const next = run(rows, action(['ashby']));
    expect(next[2]).toMatchObject(left);
    expect(next[2].sharedVoiceId).toBeUndefined();
    expect(next[1]).toEqual(named);
    expect(run(rows, action(undefined))[1]).toEqual(named);
  });

  it('a copied voice takes ownVoiceId from the answered row', () => {
    const row = makeChar('bob', { voiceId: 'v', ownVoiceId: 'v' });
    const [bob] = run([marked], castActions.mirrorCopiedVoice({ characterId: 'bob', row }));
    expect(bob).toMatchObject(left);
    const [back] = run(
      [row],
      castActions.mirrorCopiedVoice({ characterId: 'bob', row: makeChar('bob') }),
    );
    expect(back.ownVoiceId).toBeUndefined();
  });

  it.each([
    ['a merge', castActions.applyMerge({ characters: [makeChar('bob')], sourceId: 'x', targetId: 'bob' })],
    ['an analysis', castActions.hydrateFromAnalysis({ characters: [makeChar('bob')] } as AnalyseResponse)],
    ['a live snapshot', castActions.replaceLiveRoster([makeChar('bob')])],
  ])('%s keeps ownVoiceId with the voice id', (_name, action) => {
    expect(run([makeChar('bob', left)], action)[0]).toMatchObject(left);
  });

  const matchedFrom = { bookId: 'b0', characterId: 'x', bookTitle: 'One', confidence: 1 };

  it.each([
    ['a hand link puts the row back on the linked voice', 'generated', undefined],
    ['a hand link leaves a locked row on its own voice', 'locked', 'v'],
  ] as const)('%s', (_what, voiceState, ownVoiceId) => {
    const [bob] = run(
      [makeChar('bob', { ...left, voiceState })],
      castActions.applyManualMatch({
        characterId: 'bob',
        matchedFrom: { ...matchedFrom, ...(voiceState === 'locked' ? {} : { byHand: true }) },
        voiceId: 'v',
      }),
    );
    expect(bob.ownVoiceId).toBe(ownVoiceId);
  });

  it.each([
    ['a merge', castActions.applyMerge({ characters: [makeChar('bob')], sourceId: 'x', targetId: 'bob' })],
    ['an analysis', castActions.hydrateFromAnalysis({ characters: [makeChar('bob')] } as AnalyseResponse)],
    ['a live snapshot', castActions.replaceLiveRoster([makeChar('bob')])],
    ['a chapter snapshot', castActions.mergeCharacters([makeChar('bob')])],
  ])('%s keeps the mark with the voice id', (_name, action) => {
    expect(after(action)).toMatchObject({ voiceId: 'v', sharedVoiceId: 'v' });
  });
});

/* Plan 317 (#6608) — the server writes which voice values came through a row's link. */
describe('castSlice — the linked-voice record (#6608)', () => {
  const linkedVoice = {
    from: { bookId: 'b0', characterId: 'x' },
    voiceUuid: 'u',
    slots: { qwen: { name: 'qwen-u' } },
  };
  const marked = makeChar('bob', { voiceId: 'v', voiceUuid: 'u', linkedVoice });
  const after = (action: Parameters<typeof castSlice.reducer>[1]) =>
    castSlice.reducer(
      baseState([structuredClone(marked)]) as unknown as ReturnType<typeof castSlice.reducer>,
      action,
    ).characters[0];

  it.each([
    ['a merge', castActions.applyMerge({ characters: [makeChar('bob')], sourceId: 'x', targetId: 'bob' })],
    ['an analysis', castActions.hydrateFromAnalysis({ characters: [makeChar('bob')] } as AnalyseResponse)],
    ['a live snapshot', castActions.replaceLiveRoster([makeChar('bob')])],
    ['a chapter snapshot', castActions.mergeCharacters([makeChar('bob')])],
  ])('%s keeps the record on the row', (_name, action) => {
    expect(after(action).linkedVoice).toEqual(linkedVoice);
  });

  it('a copied voice takes the record from the answered row', () => {
    const row = makeChar('bob', { voiceUuid: 'u' });
    expect(
      after(castActions.mirrorCopiedVoice({ characterId: 'bob', row })).linkedVoice,
    ).toBeUndefined();
    const next = { ...linkedVoice, voiceUuid: 'w' };
    expect(
      after(
        castActions.mirrorCopiedVoice({
          characterId: 'bob',
          row: makeChar('bob', { linkedVoice: next }),
        }),
      ).linkedVoice,
    ).toEqual(next);
  });
});

/* Plan 317 — a link made by hand stays through the automatic match. */
describe('castSlice — applyVoiceMatches and a link made by hand', () => {
  const toBob = { bookId: 'book-two', characterId: 'bob', bookTitle: 'Two', confidence: 1 };
  const toWren = matchResponse([
    {
      characterId: 'wren',
      candidates: [
        {
          voiceId: 'v_wren',
          fromBookId: 'book-one',
          fromBookTitle: 'One',
          fromCharacterId: 'wren_old',
          score: 0.9,
        },
      ],
    },
  ]);
  const visit = (s: ReturnType<typeof baseState>) =>
    castSlice.reducer(s, castActions.applyVoiceMatches(toWren));
  const linkedWren = (extra: Partial<Character>) =>
    makeChar('wren', { voiceState: 'reused', voiceId: 'bob', matchedFrom: toBob, ...extra });
  const mark = { from: { bookId: 'book-two', characterId: 'bob' } };

  it.each<[string, Partial<Character>]>([
    ['row 14: linked by hand', { matchedFrom: { ...toBob, byHand: true }, linkedVoice: mark }],
    ['row 14: an old full link with no flag and no mark', {}],
  ])('%s: the row is unchanged over three visits', (_name, extra) => {
    const start = baseState([linkedWren(extra)]);

    expect(visit(visit(visit(start))).characters).toEqual(start.characters);
  });

  it('moves a link that has a mark and no flag, which an analysis made', () => {
    const next = visit(baseState([linkedWren({ linkedVoice: mark })]));

    expect(next.characters[0].matchedFrom?.characterId).toBe('wren_old');
  });

  it('a hand link made in this session over an analysis link stays', () => {
    const analysed = baseState([linkedWren({ linkedVoice: mark })]);
    const byHand = castSlice.reducer(
      analysed,
      castActions.applyManualMatch({
        characterId: 'wren',
        matchedFrom: { ...toBob, byHand: true },
        voiceId: 'bob',
      }),
    );

    expect(visit(byHand).characters).toEqual(byHand.characters);
  });

  it('a character added from the roster keeps the flag of the answer, and her link', () => {
    const added = castSlice.reducer(
      baseState([]),
      castActions.addCharacter(
        linkedWren({ matchedFrom: { ...toBob, byHand: true }, linkedVoice: mark }),
      ),
    );

    expect(added.characters[0].matchedFrom?.byHand).toBe(true);
    expect(visit(added).characters).toEqual(added.characters);
  });
});

/* Plan 317 (step 18b) — a match changes the link in the page and no voice: the server decides what
   the row plays, and the answer of the save brings it. */
describe('castSlice — applyVoiceMatches changes the link and no voice', () => {
  const held = {
    voiceUuid: 'a-uuid',
    ttsEngine: 'qwen' as const,
    voiceStyle: 'a bright voice',
    overrideTtsVoices: { qwen: { name: 'qwen-a-uuid' } },
  };
  const wren = makeChar('wren', { voiceState: 'generated', ...held });
  const matched = castSlice.reducer(
    baseState([wren]),
    castActions.applyVoiceMatches(
      matchResponse([
        {
          characterId: 'wren',
          candidates: [
            { voiceId: 'bob', fromBookId: 'two', fromBookTitle: 'Two', fromCharacterId: 'bob', score: 0.9 },
          ],
        },
      ]),
    ),
  ).characters;

  it('the row has the new link and the voice values it had', () => {
    expect(matched[0].matchedFrom).toMatchObject({ bookId: 'two', characterId: 'bob' });
    expect(matched[0].voiceId).toBe('bob');
    expect(matched[0]).toMatchObject(held);
    expect(matched[0].overrideTtsVoices).toEqual(held.overrideTtsVoices);
  });

  it('the answer of the save then brings what she plays', () => {
    const answer: CastVoice = {
      id: 'wren',
      voiceId: 'bob',
      voiceUuid: 'b-uuid',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-b-uuid' } },
    };

    const [row] = withSavedVoices(matched, matched, [answer]);

    expect(row.overrideTtsVoices).toEqual(answer.overrideTtsVoices);
    expect(row.voiceUuid).toBe('b-uuid');
  });
});

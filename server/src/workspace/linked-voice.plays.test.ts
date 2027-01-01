/* #6608, plan 317 "The engine after a link": which voice a render plays before and after
   `takeFromLink`. The table at the end checks the rule for every state. */
import { describe, expect, it } from 'vitest';
import {
  characterHasClonedSlot,
  CLONE_ENGINE_LIST,
  hasClonedProvenance,
  isCloneEngine,
  libraryVoiceForEngine,
  nonEnglishEngineFor,
} from '../tts/clone-engines.js';
import { hydrateCharacterVoice, type ReuseHydratable } from '../tts/hydrate-reused-voice.js';
import { isNonEnglish, resolveEligibleEngines } from '../tts/language.js';
import { ALL_TTS_ENGINES, type TtsEngine } from '../tts/model-keys.js';
import { qwenFallbackEngine, resolveCharacterEngine } from '../tts/per-character-engine.js';
import { buildHintFromCast, synthesiseChapter, toVoiceLike } from '../tts/synthesise-chapter.js';
import { pickVoiceForEngine } from '../tts/voice-mapping.js';
import { lentOf, oldLent, ownValue, takeFromLink } from './linked-voice.js';

type Row = Parameters<typeof lentOf>[0];
type Slots = NonNullable<Row['overrideTtsVoices']>;
/** The characters a link can lead to, by book id. */
type Library = Record<string, Row>;
type Run = { engine?: TtsEngine; language?: string };

const WREN = { bookId: 'one', characterId: 'wren' };
const BOB = { bookId: 'two', characterId: 'bob' };
const CARL = { bookId: 'three', characterId: 'carl' };

/** The row as a render sees it: an empty Qwen slot is filled through the link. A cast save stores
    this same row. */
const shownIn = (row: Row, library: Library): Promise<Row> =>
  hydrateCharacterVoice(row as Row & ReuseHydratable, async (bookId) =>
    library[bookId] ? [library[bookId] as Row & ReuseHydratable] : null,
  );

/** What a render plays: the steps of generation.ts and synthesise-chapter.ts, with their own
    functions. A clone that does not play on its own engine makes the render refuse the chapter. */
function rendered(shown: Row, { engine: project = 'qwen', language = 'en' }: Run): string {
  const eligible = resolveEligibleEngines(language, ALL_TTS_ENGINES);
  const engine = isNonEnglish(language)
    ? nonEnglishEngineFor(shown, eligible, project)
    : resolveCharacterEngine(shown, project);
  if (characterHasClonedSlot(shown)) {
    const owner =
      isCloneEngine(engine) && hasClonedProvenance(shown, engine)
        ? engine
        : CLONE_ENGINE_LIST.find((e) => hasClonedProvenance(shown, e))!;
    if (!libraryVoiceForEngine(shown, owner)) return 'refused:misconfigured';
    if (owner !== engine) return 'refused:wrong-engine';
  }
  const on = (e: TtsEngine) => pickVoiceForEngine(e, toVoiceLike(shown), buildHintFromCast(shown));
  if (on(engine)) return `${engine}:${on(engine)}`;
  const fallback = qwenFallbackEngine(isNonEnglish(language), eligible.includes('coqui'));
  return fallback ? `${fallback}:${on(fallback)}` : 'refused:no-voice';
}

const plays = async (row: Row, library: Library = {}, run: Run = {}): Promise<string> =>
  rendered(await shownIn(row, library), run);

/** What she plays before and after the link to Bob, and the stored row. */
async function linkToBob(row: Row, library: Library, run: Run = {}) {
  const shown = await shownIn(row, library);
  const next: Row = {
    ...takeFromLink(row, await shownIn(library.two, library), BOB, {
      engine: run.engine ?? 'qwen',
      language: run.language ?? 'en',
      shown,
    }),
    matchedFrom: BOB,
    voiceId: 'bob',
  };
  return { before: rendered(shown, run), after: await plays(next, library, run), next };
}

const A = { name: 'qwen-a' };
const mine = { kokoro: { name: 'af_mine' } };
const mineCoqui = { coqui: { name: 'xtts mine' } };
const clone = { name: 'x', libraryUuid: 'clone', provenance: 'cloned' as const };
const damaged = { provenance: 'cloned' } as unknown as typeof clone;

const BOB_VOICES = {
  qwen: { name: 'qwen-b' },
  kokoro: { name: 'am_bob' },
  coqui: { name: 'xtts bob' },
};
const bobOn = (ttsEngine: TtsEngine | undefined, ...engines: (keyof typeof BOB_VOICES)[]): Row => ({
  id: 'bob',
  ttsEngine,
  voiceUuid: engines.includes('qwen') ? 'b' : undefined,
  overrideTtsVoices: Object.fromEntries(engines.map((e) => [e, BOB_VOICES[e]])),
});

/** A row linked to Wren. `lent` came through that link, `own` is hers. */
function wrens(own: Slots, lent: Slots = {}, over: Partial<Row> = {}, lentEngine?: TtsEngine): Row {
  const voiceUuid = own.qwen ? 't' : lent.qwen ? 'a' : undefined;
  return {
    id: 'x',
    voiceId: 'wren',
    matchedFrom: WREN,
    voiceUuid,
    ttsEngine: lentEngine,
    overrideTtsVoices: { ...lent, ...own },
    linkedVoice: {
      from: WREN,
      voiceUuid: lent.qwen ? 'a' : undefined,
      ttsEngine: lentEngine,
      slots: lent,
    },
    ...over,
  };
}
const T = { qwen: { name: 'qwen-t' } };
const lentKokoro = { kokoro: { name: 'af_lent' } };
const lentCoqui = { coqui: { name: 'xtts lent' } };

describe('a voice of her own that plays keeps playing', () => {
  const bobKokoro = bobOn('kokoro', 'qwen', 'kokoro');
  const bobQwen = bobOn('qwen', 'qwen');
  const kokoroRow = wrens({}, { qwen: A, ...lentKokoro }, {}, 'kokoro');

  it.each<[string, Row, Row, Run, string]>([
    ['Qwen voice, no engine', wrens(T), bobKokoro, {}, 'qwen:qwen-t'],
    ['Qwen voice, lent engine', wrens(T, {}, {}, 'qwen'), bobKokoro, {}, 'qwen:qwen-t'],
    [
      'Qwen clone, lent engine',
      wrens({ qwen: clone }, {}, {}, 'qwen'),
      bobKokoro,
      {},
      'qwen:qwen-clone',
    ],
    [
      'Coqui clone, no engine',
      wrens({ coqui: clone }),
      bobQwen,
      { engine: 'coqui' },
      'coqui:xtts-clone',
    ],
    [
      'Kokoro pick on a lent Kokoro engine',
      ownValue({ ...kokoroRow, overrideTtsVoices: { qwen: A, ...mine } }, 'kokoro'),
      bobQwen,
      {},
      'kokoro:af_mine',
    ],
    ['Kokoro voice as the fallback, no engine', wrens(mine), bobQwen, {}, 'kokoro:af_mine'],
    [
      'Kokoro voice as the fallback, engine qwen',
      wrens(mine, {}, { ttsEngine: 'qwen' }),
      bobQwen,
      {},
      'kokoro:af_mine',
    ],
    [
      'Coqui voice as the fallback in a Russian book',
      wrens(mineCoqui),
      bobQwen,
      { language: 'ru' },
      'coqui:xtts mine',
    ],
    [
      'F: Coqui clone on engine kokoro in a Russian book',
      wrens({ coqui: clone }, {}, { ttsEngine: 'kokoro' }),
      bobQwen,
      { language: 'ru' },
      'coqui:xtts-clone',
    ],
  ])('%s', async (_name, row, two, run, voice) => {
    const { before, after, next } = await linkToBob(row, { two }, run);
    expect([before, after]).toEqual([voice, voice]);
    expect(lentOf(next).ttsEngine).toBe(false);
  });

  it('a row without a mark, both on Kokoro with different voices', async () => {
    const row = wrens(mine, { qwen: A }, { ttsEngine: 'kokoro', linkedVoice: undefined });
    const wren: Row = {
      id: 'wren',
      voiceUuid: 'a',
      ttsEngine: 'kokoro',
      overrideTtsVoices: { qwen: A, ...lentKokoro },
    };
    const linkedVoice = oldLent(row, wren);
    expect(linkedVoice?.ttsEngine).toBe('kokoro');
    const { after } = await linkToBob({ ...row, linkedVoice }, { two: bobQwen });
    expect(after).toBe('kokoro:af_mine');
  });

  it.each<[TtsEngine, string]>([
    ['qwen', 'kokoro:af_mine'],
    ['kokoro', 'kokoro:af_mine'],
    ['coqui', 'coqui:xtts mine'],
  ])('A: with two voices of her own, project on %s, also after a save', async (engine, voice) => {
    const library = { two: bobQwen };
    const { before, after, next } = await linkToBob(wrens({ ...mine, ...mineCoqui }), library, {
      engine,
    });
    expect([before, after]).toEqual([voice, voice]);
    expect(next.overrideTtsVoices?.qwen).toEqual(BOB_VOICES.qwen);
    expect(await plays(await shownIn(next, library), library, { engine })).toBe(voice);
  });

  it('A: Bob has his voice from Carl, or gets one later', async () => {
    const viaCarl = { two: { id: 'bob', matchedFrom: CARL }, three: { ...bobQwen, id: 'carl' } };
    const { after, next } = await linkToBob(wrens(mine), viaCarl);
    expect(after).toBe('kokoro:af_mine');
    expect(next.overrideTtsVoices?.qwen).toEqual(BOB_VOICES.qwen);

    const silent = await linkToBob(wrens(mine), { two: { id: 'bob' } });
    expect(await plays(silent.next, { two: bobQwen })).toBe('kokoro:af_mine');
  });

  it('Bob has a clone, and Carl behind him a Qwen voice: she keeps what she plays', async () => {
    const library = {
      two: { id: 'bob', matchedFrom: CARL, overrideTtsVoices: { coqui: clone } },
      three: { ...bobQwen, id: 'carl' },
    };
    expect((await linkToBob(wrens(mine), library)).after).toBe('kokoro:af_mine');
    const lent = await linkToBob(wrens({}, lentKokoro), library);
    expect(lent.after).toBe('kokoro:af_lent');
    expect(lentOf(lent.next).slots).toEqual([]);
  });

  describe('Bob has a clone, and her voice came only through the old link', () => {
    const variants = { angry: { name: 'qwen-a__angry' } };
    const wren: Row = {
      id: 'wren',
      voiceUuid: 'a',
      ttsEngine: 'qwen',
      voiceStyle: 'a sly voice',
      overrideTtsVoices: { qwen: { ...A, variants }, ...lentKokoro, coqui: { name: '' } },
    };
    const linkVia = (one: Row, row: Row = wrens({}), run: Run = {}) =>
      linkToBob(row, { one, two: { id: 'bob', overrideTtsVoices: { coqui: clone } } }, run);

    it('it is stored as her own, with its uuid, emotions, persona and engine', async () => {
      const { before, after, next } = await linkVia(wren, wrens({}, {}, { voiceUuid: 'old' }));
      expect([before, after]).toEqual(['qwen:qwen-a', 'qwen:qwen-a']);
      expect(next).toMatchObject({ voiceUuid: 'a', ttsEngine: 'qwen', voiceStyle: 'a sly voice' });
      expect(next.overrideTtsVoices).toEqual({ qwen: { ...A, variants }, ...lentKokoro });
      expect(next.linkedVoice).toEqual({ from: BOB });
    });

    it('a Kokoro voice that plays through the old link is kept too', async () => {
      const { before, after } = await linkVia({ ...wren, ttsEngine: 'kokoro' });
      expect([before, after]).toEqual(['kokoro:af_lent', 'kokoro:af_lent']);
    });

    it('her own voice and her own persona are not replaced', async () => {
      const row = wrens(mine, {}, { voiceStyle: 'her own' });
      const { next } = await linkVia(wren, row);
      expect(next.overrideTtsVoices?.kokoro).toEqual(mine.kokoro);
      expect(next.voiceStyle).toBe('her own');
    });

    it('a stored Qwen voice keeps its own uuid', async () => {
      const { after, next } = await linkVia(wren, wrens(T));
      expect(after).toBe('qwen:qwen-t');
      expect(next).toMatchObject({ voiceUuid: 't', overrideTtsVoices: T });
    });

    it.each(['a', undefined])('a My voice is kept and plays (voiceUuid %s)', async (voiceUuid) => {
      const m = { name: 'm', libraryUuid: 'm' };
      const one = { ...wren, overrideTtsVoices: { qwen: m, ...lentKokoro } };
      const { before, after, next } = await linkVia(one, wrens({}, {}, { voiceUuid }));
      expect([before, after]).toEqual(['qwen:qwen-m', 'qwen:qwen-m']);
      expect(next.overrideTtsVoices).toEqual({ qwen: m, ...lentKokoro });
      expect(next.voiceUuid).toBe(voiceUuid);
    });

    it('a voice with no uuid, whose file goes by the link id, is not copied', async () => {
      const one = { ...wren, voiceUuid: undefined };
      const { after, next } = await linkVia(one, wrens(mineCoqui, {}, { voiceUuid: 'old' }), {
        engine: 'coqui',
      });
      expect(next.overrideTtsVoices).toEqual({ ...mineCoqui, ...lentKokoro });
      expect(after).toBe('coqui:xtts mine');
    });

    it('a stored voice keeps an emotion that a render leaves out', () => {
      const stored = { qwen: { ...T.qwen, variants } };
      const shown = wrens(T);
      const two: Row = { id: 'bob', overrideTtsVoices: { coqui: clone } };
      const next = takeFromLink(wrens(stored), two, BOB, { engine: 'qwen', language: 'en', shown });
      expect(next.overrideTtsVoices).toEqual(stored);
    });

    it('a clone in the rendered row is not copied', () => {
      const row = wrens({});
      const shown = {
        ...row,
        voiceUuid: 'a',
        overrideTtsVoices: { qwen: { ...A, provenance: 'cloned' as const } },
      };
      const two: Row = { id: 'bob', overrideTtsVoices: { coqui: clone } };
      const next = takeFromLink(row, two, BOB, { engine: 'qwen', language: 'en', shown });
      expect(next.overrideTtsVoices?.qwen).toBeUndefined();
    });
  });
});

describe('otherwise she plays what Bob plays, or a voice the link gave her', () => {
  const qwenAndLent = { qwen: A, ...lentCoqui };

  it.each<[string, Row, Row, Run, string, string]>([
    [
      'B: own silent Qwen voice, project on Kokoro',
      wrens(T, lentKokoro),
      bobOn('coqui', 'coqui'),
      { engine: 'kokoro' },
      'kokoro:af_lent',
      'coqui:xtts bob',
    ],
    [
      'B: own silent Qwen voice, project on Coqui',
      wrens(T, lentCoqui),
      bobOn('kokoro', 'kokoro'),
      { engine: 'coqui' },
      'coqui:xtts lent',
      'kokoro:am_bob',
    ],
    [
      'B: own silent Kokoro voice, project on Coqui',
      wrens(mine, qwenAndLent),
      bobOn('qwen', 'qwen'),
      { engine: 'coqui' },
      'coqui:xtts lent',
      'qwen:qwen-b',
    ],
    [
      'C1: engine qwen, a lent Kokoro voice as the fallback, own silent Coqui voice',
      wrens(mineCoqui, lentKokoro, { ttsEngine: 'qwen' }),
      bobOn('qwen', 'qwen'),
      {},
      'kokoro:af_lent',
      'qwen:qwen-b',
    ],
    [
      'C2: Bob is on Kokoro, where she has a silent voice of her own',
      wrens(mine, { qwen: A }, {}, 'qwen'),
      bobOn('kokoro', 'qwen', 'kokoro'),
      {},
      'qwen:qwen-a',
      'qwen:qwen-b',
    ],
    [
      'C3: no engine, own silent Kokoro voice, Bob has only Coqui',
      wrens(mine, { qwen: A }),
      bobOn('coqui', 'coqui'),
      {},
      'qwen:qwen-a',
      'coqui:xtts bob',
    ],
    [
      'D: Bob has no engine, project on Kokoro',
      wrens({}, { qwen: A }, {}, 'qwen'),
      bobOn(undefined, 'qwen', 'kokoro'),
      { engine: 'kokoro' },
      'qwen:qwen-a',
      'kokoro:am_bob',
    ],
    [
      'D: Bob has no engine and no Qwen voice, project on Coqui',
      wrens({}, { qwen: A }, {}, 'qwen'),
      bobOn(undefined, 'kokoro', 'coqui'),
      { engine: 'coqui' },
      'qwen:qwen-a',
      'coqui:xtts bob',
    ],
    [
      'E: Bob plays an automatic voice, so she takes his Qwen voice first',
      wrens({}, lentKokoro, {}, 'kokoro'),
      bobOn('gemini', 'coqui', 'kokoro', 'qwen'),
      {},
      'kokoro:af_lent',
      'qwen:qwen-b',
    ],
    [
      'the engine she chose for a lent voice follows Bob',
      wrens({}, { qwen: A, ...lentKokoro }, { ttsEngine: 'kokoro' }),
      bobOn('qwen', 'qwen', 'kokoro'),
      {},
      'kokoro:af_lent',
      'qwen:qwen-b',
    ],
    [
      'a Russian book: Bob is on Kokoro, which cannot speak it',
      wrens({}, lentCoqui, {}, 'coqui'),
      bobOn('kokoro', 'kokoro', 'coqui'),
      { language: 'ru' },
      'coqui:xtts lent',
      'coqui:xtts bob',
    ],
  ])('%s', async (_name, row, two, run, was, is) => {
    const { before, after } = await linkToBob(row, { two }, run);
    expect([before, after]).toEqual([was, is]);
  });

  it('a voice she only plays through the old link is not her own', async () => {
    const wren: Row = {
      id: 'wren',
      voiceUuid: 'a',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: A },
    };
    const row: Row = { id: 'x', voiceId: 'wren', matchedFrom: WREN };
    const { before, after } = await linkToBob(row, { one: wren, two: bobOn('kokoro', 'kokoro') });
    expect([before, after]).toEqual(['qwen:qwen-a', 'kokoro:am_bob']);
  });

  it('Bob has only a voice where she has a silent one: she plays hers, not an automatic one', async () => {
    const row = wrens(mine, lentCoqui, { ttsEngine: 'coqui' });
    const { after } = await linkToBob(row, { two: bobOn('kokoro', 'kokoro') });
    expect(after).toBe('kokoro:af_mine');
  });

  it.each([undefined, 'qwen'] as const)(
    'Bob has no voice (his engine: %s): her own choice of an engine stays, a lent or missing one is his',
    async (ttsEngine) => {
      const two: Row = { id: 'bob', ttsEngine };
      const chosen = await linkToBob(wrens({}, lentKokoro, { ttsEngine: 'kokoro' }), { two });
      expect(chosen.next.ttsEngine).toBe('kokoro');
      const lent = await linkToBob(wrens({}, lentKokoro, {}, 'kokoro'), { two });
      expect(lent.next.ttsEngine).toBe(ttsEngine);
      const none = await linkToBob(wrens({}), { two });
      expect(none.next.ttsEngine).toBe(ttsEngine);
    },
  );
});

describe('a damaged clone (E): no name and no libraryUuid', () => {
  it.each(['qwen', 'coqui'] as const)(
    'on %s it stays on the row, and the render refuses the chapter before and after',
    async (engine) => {
      const row = wrens({ [engine]: damaged }, {}, {}, engine);
      const { before, after, next } = await linkToBob(row, { two: bobOn('kokoro', 'kokoro') });
      expect([before, after]).toEqual(['refused:misconfigured', 'refused:misconfigured']);
      expect(next.overrideTtsVoices?.[engine]).toEqual(damaged);
      expect(next.ttsEngine).toBe(engine);
    },
  );

  it('the real render refuses it too, although the link gave her a Qwen voice', async () => {
    const { next } = await linkToBob(wrens({ coqui: damaged }), { two: bobOn('qwen', 'qwen') });
    expect(next.overrideTtsVoices?.qwen).toEqual(BOB_VOICES.qwen);
    const provider = {
      synthesize: () => Promise.reject(new Error('the render must refuse before it speaks')),
    };
    await expect(
      synthesiseChapter({
        sentences: [{ id: 1, chapterId: 1, characterId: 'x', text: 'Hello.' }],
        cast: [{ ...next, name: 'Wren' }],
        provider,
        modelKey: 'qwen3-tts-0.6b',
        engine: 'qwen',
      } as unknown as Parameters<typeof synthesiseChapter>[0]),
    ).rejects.toMatchObject({ broken: [{ name: 'Wren', reason: 'misconfigured' }] });
  });
});

/* Every state: her slot per engine, her engine, Bob's voices and engine, the project's engine, the
   language. Left out, with a named test above: a damaged clone, a lent engine (it matters only when
   Bob has no voice), Bob on an engine where he has no voice, Gemini and Piper. */
describe('the rule holds in every state', () => {
  const QWEN = { none: {}, own: T, lent: { qwen: A }, clone: { qwen: clone }, unstored: {} };
  const KOKORO = { none: {}, own: mine, lent: lentKokoro };
  const COQUI = { none: {}, own: mineCoqui, lent: lentCoqui, clone: { coqui: clone } };
  const ENGINES = ['qwen', 'kokoro', 'coqui'] as const;
  const isLent = (kind: string) => kind === 'lent';
  const keys = <K extends string>(o: Record<K, unknown>) => Object.keys(o) as K[];

  const mixes = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => ENGINES.filter((_, i) => n & (1 << i)));
  const libraries = mixes.flatMap((voices) =>
    [undefined, ...voices].flatMap((engine): Library[] => {
      const bob = bobOn(engine, ...voices);
      if (!voices.includes('qwen')) return [{ two: bob }];
      const { qwen, ...rest } = bob.overrideTtsVoices!;
      const linked = { ...bob, voiceUuid: undefined, matchedFrom: CARL, overrideTtsVoices: rest };
      const carl: Row = { id: 'carl', voiceUuid: 'b', overrideTtsVoices: { qwen } };
      return [{ two: bob }, { two: linked, three: carl }];
    }),
  );

  it.each(['en', 'ru'])('in a book in %s', async (language) => {
    const allowed = resolveEligibleEngines(language, ALL_TTS_ENGINES);
    const wrong = new Set<string>();
    let states = 0;
    for (const engine of ENGINES) {
      const run = { engine, language };
      const bobs = await Promise.all(
        libraries.map(async (library) => {
          const bob = await shownIn(library.two, library);
          return { library, bob, plays: rendered(bob, run) };
        }),
      );
      for (const q of keys(QWEN)) {
        for (const k of keys(KOKORO)) {
          for (const c of keys(COQUI)) {
            for (const hers of [undefined, ...ENGINES]) {
              const own: Slots = {};
              const lent: Slots = {};
              Object.assign(isLent(q) ? lent : own, QWEN[q]);
              Object.assign(isLent(k) ? lent : own, KOKORO[k]);
              Object.assign(isLent(c) ? lent : own, COQUI[c]);
              const row = wrens(own, lent, { ttsEngine: hers });
              const one: Row = {
                id: 'wren',
                voiceUuid: 'a',
                overrideTtsVoices: q === 'unstored' ? { qwen: A } : {},
              };
              for (const { library, bob, plays: his } of bobs) {
                states++;
                const { before, after, next } = await linkToBob(row, { one, ...library }, run);
                const fail = (rule: string) =>
                  wrong.add(
                    `${rule} | ${q} ${k} ${c} on ${hers} | Bob ${Object.keys(bob.overrideTtsVoices ?? {})} on ${bob.ttsEngine}${library.three ? ' via Carl' : ''} | ${engine}: ${before} -> ${after}, he ${his}`,
                  );
                const slots = next.overrideTtsVoices ?? {};
                for (const [e, slot] of Object.entries(own)) {
                  if (
                    slots[e as TtsEngine] !== undefined &&
                    JSON.stringify(slots[e as TtsEngine]) === JSON.stringify(slot)
                  )
                    continue;
                  fail('an own voice left the row');
                }
                if (/lent|qwen-a"/.test(JSON.stringify(slots))) fail('an old lent voice stayed');
                if (after !== rendered(await shownIn(next, library), run))
                  fail('a save changes it');

                const given = Object.keys(bob.overrideTtsVoices ?? {}).filter(
                  (e) => !own[e as TtsEngine] && allowed.includes(e as TtsEngine),
                );
                if (/mine|qwen-t$|-clone$/.test(before)) {
                  if (after !== before) fail('her own voice stopped');
                } else if (before.startsWith('refused')) {
                  // A clone on another engine than the one she is on: not for a link to repair.
                } else if (given.includes(his.split(':')[0]) && /bob|qwen-b$/.test(his)) {
                  if (after !== his) fail('she does not play what Bob plays');
                } else if (given.length && !/bob|qwen-b$/.test(after)) {
                  fail('she plays no voice the link gave');
                }
                if (after.startsWith('refused') && !before.startsWith('refused'))
                  fail('refused now');
              }
            }
          }
        }
      }
    }
    expect([...wrong].slice(0, 20)).toEqual([]);
    expect(states).toBeGreaterThan(10_000);
  });
});

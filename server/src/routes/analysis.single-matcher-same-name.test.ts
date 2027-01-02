/* #6853 - two same-name entries through the real analysis jobs: a known gender over
   `neutral`, and series links and voices. New cases about that go here.
   Shared mocks and fixtures: __test-helpers__/analysis-single-matcher.ts. */
import {
  mkSibling,
  LOADED_BOX_TIMEOUT_MS,
  setupSingleMatcher,
} from './__test-helpers__/analysis-single-matcher.js';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import request from 'supertest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  NARR,
  WREN_FRESH,
  abortAtFirstPhase1,
  cleanupBook,
  mkApp,
  mkBook,
  phase0,
  phase1Script,
  putCast,
  readCache,
  readCast,
  readEdits,
  readSuggestions,
  resetHarness,
  run,
  runSubsetRetry,
  setPhase1Hook,
  type HarnessBook,
  type Row,
} from './__test-helpers__/analysis-job-harness.js';
import { castDeclineVoiceLinkRouter } from './cast-decline-voice-link.js';
import { castNotLinkedToRouter } from './cast-not-linked-to.js';

setupSingleMatcher();

/* #6889 - chapter one was rendered, spoken by `ids`. */
const render = (b: HarnessBook, ...ids: string[]): void => {
  const dir = join(b.bookDir, 'audio');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '01-chapter-one.mp3'), 'x');
  writeFileSync(
    join(dir, '01-chapter-one.segments.json'),
    JSON.stringify({ chapterId: 1, segments: ids.map((characterId, i) => ({ characterId, sentenceIds: [101 + i] })) }),
  );
};

describe('#6853: one name, one character', { timeout: LOADED_BOX_TIMEOUT_MS }, () => {
  const orig = process.env.STAGE2_COVERAGE_RETRIES;
  const books: HarnessBook[] = [];
  const seed = (...a: Parameters<typeof mkBook>): HarnessBook => {
    const b = mkBook(...a);
    books.push(b);
    return b;
  };
  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
  });
  afterEach(async () => {
    resetHarness();
    if (orig === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = orig;
    for (const b of books.splice(0)) await cleanupBook(b);
  });

  it.each(['main', 'subset'] as const)(
    '#6853 (%s): one name, neutral and male, becomes one male entry with every line',
    async (kind) => {
      const b = seed([]);
      const row = (id: string, gender: 'neutral' | 'male'): typeof WREN_FRESH => ({ ...WREN_FRESH, id, gender });
      await run(b.manuscriptId, b.bookDir, kind, {
        roster: [NARR, row('wren-a', 'neutral'), row('wren-b', 'male')],
        speakerId: ['wren-a', 'wren-b'],
      });
      const wrens = readCast(b.bookDir).filter((c) => c.name === WREN_FRESH.name);
      expect(wrens.map((c) => [c.id, c.gender])).toEqual([['wren-a', 'male']]);
      const speakers = readEdits(b.bookDir).map((s) => s.characterId);
      expect(speakers).toContain('wren-a');
      expect(speakers).not.toContain('wren-b');
    },
  );

  /* #6853 — a series book: the series linker links both rows to one earlier character, with
     a confidence that counts the gender. */
  describe.each(['main', 'subset'] as const)('#6853 (%s): one name in a series book', (kind) => {
    const BODY_PELL = 'The hall was quiet.\n\nNothing moved.';
    const found = (id: string, gender: string): typeof WREN_FRESH =>
      ({ ...WREN_FRESH, id, name: 'Pell Arden', gender, evidence: [{ quote: 'The hall was quiet' }] }) as typeof WREN_FRESH;
    const earlier = (id: string, gender: string) => ({ id, name: 'Pell Arden', gender });
    const siblings: string[] = [];
    afterEach(() => {
      for (const d of siblings.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const inSeries = (rows: Row[]) => {
      const b = seed([], undefined, BODY_PELL);
      mkSibling(b, rows, siblings);
      return b;
    };
    const castOf = (b: ReturnType<typeof seed>) =>
      readCast(b.bookDir)
        .filter((c) => c.id !== 'narrator')
        .map((c) => {
          const link = c.matchedFrom as { characterId: string; confidence: number } | undefined;
          return [c.id, c.gender, link?.characterId ?? null, Math.round((link?.confidence ?? 0) * 100)];
        });

    it.each([
      ['male', 'male', 'neutral', 'male'],
      ['male', 'male', 'male', 'neutral'],
      ['female', 'female', 'neutral', 'female'],
      ['female', 'female', 'female', 'neutral'],
      ['neutral', 'male', 'neutral', 'male'],
      ['neutral', 'male', 'male', 'neutral'],
    ])(
      'earlier character %s: one %s entry from %s then %s, on three analyses',
      async (earlierGender, merged, first, second) => {
        const b = inSeries([earlier('old-pell', earlierGender)]);
        const rows = [found('pell-a', first), found('pell-b', second)];
        for (let i = 0; i < 3; i++) {
          await run(b.manuscriptId, b.bookDir, kind, {
            roster: [NARR, ...rows],
            speakerId: ['pell-a', 'pell-b'],
          });
          expect(castOf(b).map((c) => c.slice(0, 3))).toEqual([['pell-a', merged, 'old-pell']]);
          expect(readSuggestions(b.bookDir)).toEqual([]);
        }
      },
    );

    it('rows linked to two different earlier characters stay apart, with one question', async () => {
      const b = inSeries([earlier('pell-a', 'neutral'), earlier('pell-b', 'male')]);
      await run(b.manuscriptId, b.bookDir, kind, {
        roster: [NARR, found('pell-a', 'neutral'), found('pell-b', 'male')],
        speakerId: ['pell-a', 'pell-b'],
      });
      expect(castOf(b).map((c) => [c[0], c[2]])).toEqual([
        ['pell-a', 'pell-a'],
        ['pell-b', 'pell-b'],
      ]);
      expect(readSuggestions(b.bookDir)).toHaveLength(1);
    });
  });

  /* #6853 — rows linked to different earlier entries stay apart; with at most one link, or one
     shared entry, they merge. The linker, unlike the merge, does not ignore accents. */
  describe.each(['main', 'subset'] as const)('#6853 (%s): series links and voices', (kind) => {
    const BODY_PELL = 'The hall was quiet.\n\nNothing moved.';
    const siblings: string[] = [];
    afterEach(() => {
      for (const d of siblings.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const found = (id: string, gender: string, name = 'Pell Arden'): typeof WREN_FRESH =>
      ({ ...WREN_FRESH, id, name, gender, evidence: [{ quote: 'The hall was quiet' }] }) as typeof WREN_FRESH;
    const voiced = (id: string, gender: string, voice: string, over: Row = {}): Row => ({
      id,
      name: 'Pell Arden',
      gender,
      voiceState: 'tuned',
      voiceId: id,
      overrideTtsVoices: { qwen: { name: voice } },
      ...over,
    });
    const link = (bookId: string, characterId: string) => ({ bookId, characterId, bookTitle: 'B', confidence: 1 });
    const BOOKS = [
      { title: 'Book A', position: 0.25 },
      { title: 'Book B', position: 0.5 },
      { title: 'Book C', position: 0.75 },
    ];
    /* Each book's rows are built from the ids of the books before it. */
    const library = (...books: Array<(earlier: string[]) => Row[]>) => {
      const b = seed([], undefined, BODY_PELL);
      const ids: string[] = [];
      books.forEach((rows, i) => ids.push(mkSibling(b, rows(ids), siblings, BOOKS[i])));
      return b;
    };
    const castOf = (b: ReturnType<typeof seed>) =>
      readCast(b.bookDir)
        .filter((c) => c.id !== 'narrator')
        .map((c) => {
          const voices = c.overrideTtsVoices as { qwen?: { name: string } } | undefined;
          const link = c.matchedFrom as { characterId: string } | undefined;
          return [c.id, c.gender, link?.characterId ?? null, voices?.qwen?.name ?? null, c.voiceUuid ?? null];
        });
    const analyse = (b: ReturnType<typeof seed>, rows: Array<typeof WREN_FRESH>) =>
      run(b.manuscriptId, b.bookDir, kind, { roster: [NARR, ...rows], speakerId: rows.map((r) => r.id) });
    const thrice = async (b: ReturnType<typeof seed>, rows: Array<typeof WREN_FRESH>, expected: unknown[], questions = 0) => {
      for (let i = 0; i < 3; i++) {
        await analyse(b, rows);
        expect(castOf(b)).toEqual(expected);
        expect(readSuggestions(b.bookDir)).toHaveLength(questions);
      }
    };

    it('rows linked to two different earlier entries stay apart, each with its voice, and one question', async () => {
      const b = library(
        () => [voiced('pell-a', 'neutral', 'v')],
        ([a]) => [voiced('pell-b', 'male', 'w', { matchedFrom: link(a, 'pell-a') })],
      );
      await thrice(
        b,
        [found('pell-a', 'neutral'), found('pell-b', 'male')],
        [
          ['pell-a', 'neutral', 'pell-a', 'v', null],
          ['pell-b', 'male', 'pell-b', 'w', null],
        ],
        1,
      );
    });

    /* Book A's voice has no uuid, Book B has its own design: nothing of one reaches the other. */
    it.each([['pell-a'], ['pell-b']])(
      'two designs of one person, %s found first: every entry keeps one complete voice',
      async (first) => {
        const b = library(
          () => [voiced('pell-a', 'neutral', 'v', { voiceId: 'shared' })],
          ([a]) => [voiced('pell-b', 'male', 'w', { voiceId: 'shared', voiceUuid: 'uuid-b', matchedFrom: link(a, 'pell-a') })],
        );
        const rows = [found('pell-a', 'neutral'), found('pell-b', 'male')];
        const expected = [
          ['pell-a', 'neutral', 'pell-a', 'v', null],
          ['pell-b', 'male', 'pell-b', 'w', 'uuid-b'],
        ];
        await thrice(b, first === 'pell-a' ? rows : [...rows].reverse(), first === 'pell-a' ? expected : [...expected].reverse(), 1);
      },
    );

    it.each([
      [['pell-a', 'pell-b', 'pell-c']],
      [['pell-c', 'pell-b', 'pell-a']],
      [['pell-b', 'pell-c', 'pell-a']],
    ])('three entries with a "not the same person" mark, found %j: all voices kept', async (order) => {
      const b = library(
        () => [voiced('pell-a', 'male', 'va')],
        ([a]) => [voiced('pell-b', 'male', 'vb', { matchedFrom: link(a, 'pell-a') })],
        ([a, mid]) => [
          voiced('pell-c', 'male', 'vc', {
            matchedFrom: link(a, 'pell-a'),
            notLinkedTo: [{ bookId: mid, characterId: 'pell-b' }],
          }),
        ],
      );
      for (let i = 0; i < 3; i++) {
        await analyse(b, order.map((id) => found(id, 'male')));
        expect(castOf(b).map((c) => [c[0], c[3]]).sort()).toEqual([
          ['pell-a', 'va'],
          ['pell-b', 'vb'],
          ['pell-c', 'vc'],
        ]);
      }
    });

    it.each([
      ['an accent', 'Renee Vall', 'Renée Vall'],
      ['joined words', 'Mac Pell', 'MacPell'],
    ])('only one row is linked (%s): the entry has its link and voice, in either order', async (_l, plain, linked) => {
      for (const names of [[plain, linked], [linked, plain]]) {
        const b = library(() => [voiced('old', 'male', 'v', { name: linked })]);
        const rows = [found('pell-a', 'neutral', names[0]), found('pell-b', 'male', names[1])];
        await thrice(b, rows, [['pell-a', 'male', 'old', 'v', null]]);
        for (const d of siblings.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });

    /* Owner decision: a neutral and a male entry linked to different earlier entries are not
       merged silently. Here Book B's entry links an id Book A has since merged away. */
    it.each([['pell-b'], ['pell-a']])(
      'a link to an id merged away (Book B entry %s): two entries and a question until accepted',
      async (entry) => {
        const b = library(
          () => [voiced('pell-a', 'male', 'va')],
          ([a]) => [voiced(entry, 'male', 'vb', { matchedFrom: link(a, 'pell-b') })],
        );
        const rows = [found('pell-a', 'neutral'), found('pell-b', 'male')];
        const entries = () =>
          readCast(b.bookDir)
            .filter((c) => c.id !== 'narrator')
            .map((c) => {
              const l = c.matchedFrom as { bookId: string; characterId: string };
              const voices = c.overrideTtsVoices as { qwen: { name: string } };
              return [c.id, l.bookId.endsWith('book-a') ? 'A' : 'B', l.characterId, c.voiceId, voices.qwen.name];
            });
        /* Each new row links to the earlier entry of its own id, else to the first of its name. */
        const expected =
          entry === 'pell-b'
            ? [['pell-a', 'A', 'pell-a', 'pell-a', 'va'], ['pell-b', 'B', 'pell-b', 'pell-b', 'vb']]
            : [['pell-a', 'B', 'pell-a', 'pell-a', 'vb'], ['pell-b', 'A', 'pell-a', 'pell-a', 'va']];
        for (let i = 0; i < 3; i++) {
          await analyse(b, rows);
          expect(entries()).toEqual(expected);
          expect(readSuggestions(b.bookDir)).toHaveLength(1);
        }
        const [{ sourceId, targetId }] = readSuggestions(b.bookDir) as Array<{ sourceId: string; targetId: string }>;
        const res = await request(mkApp())
          .post(`/api/books/${b.bookId}/cast/merge-suggestions/accept`)
          .send({ sourceId, targetId });
        expect(res.status).toBe(200);
        expect(entries().map((e) => e[0])).toEqual([targetId]);
        expect(readSuggestions(b.bookDir)).toEqual([]);
        await analyse(b, rows);
        expect(entries().map((e) => e[0])).toEqual([targetId]);
        expect(readSuggestions(b.bookDir)).toEqual([]);
      },
    );

    describe('only the second row is linked, and the user acts during the run', () => {
      const during = async (id: string, change: Row) => {
        const b = library(() => [voiced('old', 'male', 'v', { name: 'Renée Vall' })]);
        let done = false;
        setPhase1Hook(async () => {
          if (done) return;
          done = true;
          const rows = readCast(b.bookDir).map((c) => (c.id === id ? { ...c, ...change } : c));
          writeFileSync(join(b.bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: rows }));
        });
        await analyse(b, [found('pell-a', 'neutral', 'Renee Vall'), found('pell-b', 'male', 'Renée Vall')]);
        setPhase1Hook(undefined as never);
        return readCast(b.bookDir);
      };

      it('an edit on the first row that is not about the voice: it keeps the edit and takes both', async () => {
        const first = (await during('pell-a', { color: '#000000' })).find((c) => c.id === 'pell-a')!;
        expect([first.color, !!first.matchedFrom, !!first.overrideTtsVoices]).toEqual(['#000000', true, true]);
      });

      it('"Don\'t reuse" on the second row is respected', async () => {
        const cast = await during('pell-b', { matchedFrom: undefined, overrideTtsVoices: undefined, declinedVoiceFrom: ['x'] });
        const first = cast.find((c) => c.id === 'pell-a')!;
        expect([!!first.matchedFrom, !!first.overrideTtsVoices]).toEqual([false, false]);
      });
    });
  });

  /* #6853 — a run finished by another job: the merged entry still takes the known gender. */
  describe('#6853: one name, neutral and known, across two jobs', () => {
    const BODY_PELL = 'The hall was quiet.\n\nNothing moved.';
    const found = (id: string, gender: string): typeof WREN_FRESH =>
      ({ ...WREN_FRESH, id, name: 'Pell Arden', gender, evidence: [{ quote: 'The hall was quiet' }] }) as typeof WREN_FRESH;
    const fresh = (first: string, second: string) => ({
      roster: [NARR, found('pell-a', first), found('pell-b', second)],
      speakerId: ['pell-a', 'pell-b'],
    });
    const failChapter3 = () => {
      let failed = false;
      return async (chapterId: number): Promise<void> => {
        if (chapterId !== 3 || failed) return;
        failed = true;
        throw new Error('chapter three failed');
      };
    };
    const INTERRUPTIONS = [
      ['a failed chapter, then its retry', 'main', failChapter3],
      ['a stopped main run, then a subset run', 'main', abortAtFirstPhase1],
      ['a stopped subset run, then another', 'subset', abortAtFirstPhase1],
    ] as const;
    const pells = (b: ReturnType<typeof seed>) =>
      readCast(b.bookDir)
        .filter((c) => c.id !== 'narrator')
        .map((c) => [c.id, c.gender]);
    const gender = (b: ReturnType<typeof seed>, id: string) => pells(b).find((c) => c[0] === id)?.[1];

    const interrupted = async (
      startKind: 'main' | 'subset',
      hook: () => (chapterId: number) => Promise<void>,
      rows: ReturnType<typeof fresh>,
    ) => {
      const b = seed([], undefined, BODY_PELL);
      setPhase1Hook(hook());
      await run(b.manuscriptId, b.bookDir, startKind, rows);
      setPhase1Hook(undefined as never);
      return b;
    };

    describe.each(INTERRUPTIONS)('%s', (_label, startKind, hook) => {
      it.each(['male', 'female'])('the entry is %s', async (known) => {
        const rows = fresh('neutral', known);
        const b = await interrupted(startKind, hook, rows);
        await runSubsetRetry(b, rows);
        expect(gender(b, 'pell-a')).toBe(known);
      });

      it('a gender the user set between the runs stays', async () => {
        const rows = fresh('neutral', 'male');
        const b = await interrupted(startKind, hook, rows);
        await setGender(b, 'pell-a', 'female');
        await runSubsetRetry(b, rows);
        expect(gender(b, 'pell-a')).toBe('female');
      });

      it('a `neutral` the user set on a run-added row stays', async () => {
        const rows = fresh('male', 'neutral');
        const b = await interrupted(startKind, hook, rows);
        expect(gender(b, 'pell-a')).toBe('male');
        await setGender(b, 'pell-a', 'neutral');
        await runSubsetRetry(b, rows);
        expect(gender(b, 'pell-a')).toBe('neutral');
      });
    });

    const setGender = async (b: ReturnType<typeof seed>, id: string, value: string): Promise<void> => {
      const rows = readCast(b.bookDir).map((c) => (c.id === id ? { ...c, gender: value } : c));
      const res = await putCast(mkApp(), b.bookId, rows);
      expect(res.status).toBeLessThan(300);
      expect(gender(b, id)).toBe(value);
    };
  });

  /* #6853 — a run stopped or failed, the user edited an entry, then Retry: the merged entry still
     takes the link and voice, unless the edit or a refusal was about that voice. */
  describe('#6853: the user edits an entry between a stopped run and its retry', () => {
    const BODY_PELL = 'The hall was quiet.\n\nNothing moved.';
    const siblings: string[] = [];
    let bookA = '';
    afterEach(() => {
      for (const d of siblings.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const found = (id: string, gender: string, name: string): typeof WREN_FRESH =>
      ({ ...WREN_FRESH, id, name, gender, evidence: [{ quote: 'The hall was quiet' }] }) as typeof WREN_FRESH;
    const failChapter3 = () => {
      let failed = false;
      return async (chapterId: number): Promise<void> => {
        if (chapterId !== 3 || failed) return;
        failed = true;
        throw new Error('chapter three failed');
      };
    };
    const HOW = {
      'a failed chapter': ['main', failChapter3],
      'a stopped main run': ['main', abortAtFirstPhase1],
      'a stopped subset run': ['subset', abortAtFirstPhase1],
    } as const;
    type How = keyof typeof HOW;
    const app = () => {
      const a = mkApp();
      a.use('/api/books', castDeclineVoiceLinkRouter);
      a.use('/api/books', castNotLinkedToRouter);
      return a;
    };

    /* Only the accented spelling is linked. `pell-a` survives the merge. */
    const interrupted = async (how: How, first: string, survivorLinked = false, unlinked = 'Renee Vall') => {
      const [kind, hook] = HOW[how];
      const b = seed([], undefined, BODY_PELL);
      bookA = mkSibling(
        b,
        [{ id: 'old', name: 'Renée Vall', gender: 'male', voiceState: 'tuned', voiceId: 'old', overrideTtsVoices: { qwen: { name: 'v' } } }],
        siblings,
        { title: 'Book A', position: 0.25 },
      );
      const names = survivorLinked ? ['Renée Vall', unlinked] : [unlinked, 'Renée Vall'];
      const rows = {
        roster: [NARR, found('pell-a', first, names[0]), found('pell-b', 'male', names[1])],
        speakerId: ['pell-a', 'pell-b'],
      };
      setPhase1Hook(hook());
      await run(b.manuscriptId, b.bookDir, kind, rows);
      setPhase1Hook(undefined as never);
      return { b, rows };
    };
    type Book = Awaited<ReturnType<typeof interrupted>>['b'];
    const entries = (b: Book) =>
      readCast(b.bookDir)
        .filter((c) => c.id !== 'narrator')
        .map((c) => {
          const voices = c.overrideTtsVoices as { qwen?: { name: string } } | undefined;
          const link = c.matchedFrom as { characterId: string } | undefined;
          return [c.id, c.gender, link?.characterId ?? null, voices?.qwen?.name ?? null, c.lines];
        });
    /* What a profile save sends: the drawer writes `voiceState` and `ttsEngine` on every save. */
    const edit = async (b: Book, id: string, change: Row) => {
      const rows = readCast(b.bookDir).map((c) =>
        c.id === id ? { ...c, voiceState: 'tuned', ttsEngine: null, ...change } : c,
      );
      expect((await putCast(app(), b.bookId, rows)).status).toBe(200);
    };
    const retry = async ({ b, rows }: Awaited<ReturnType<typeof interrupted>>) => {
      await runSubsetRetry(b, rows);
      const afterRetry = entries(b);
      await run(b.manuscriptId, b.bookDir, 'main', rows);
      return [afterRetry, entries(b)];
    };

    /* After a stopped subset run the next full analysis can drop the untouched `pell-a` instead:
       the edited `pell-b` then holds the lines, and whatever voice it held. */
    const onlyB = (b: unknown[]) => [[...b.slice(0, 4), 9]];

    /* #6889 - an engine, a lock or a persona is not a voice: the entry keeps it beside the voice. */
    it.each([
      ['a failed chapter', { ttsEngine: 'kokoro' }],
      ['a stopped main run', { voiceState: 'locked' }],
      ['a stopped subset run', { voiceStyle: 'a warm low voice' }],
    ] as const)('#6889: %s, the unlinked entry gets %j: it keeps that and takes link and voice', async (how, change) => {
      const s = await interrupted(how, 'neutral');
      await edit(s.b, 'pell-a', change);
      for (const state of await retry(s)) expect(state[0]).toEqual(['pell-a', 'neutral', 'old', 'v', 9]);
      expect(readCast(s.b.bookDir).find((c) => c.id === 'pell-a')).toMatchObject(change);
    });

    /* "Renee" and "Renée Vall" can be two people, whom one analysis joins by mistake. */
    it.each([
      [{ ttsEngine: 'kokoro' }, null, null],
      [{ voiceState: 'locked' }, null, null],
      [{ voiceStyle: 'a warm low voice' }, null, null],
      [{ color: 'magenta' }, 'old', 'v'],
    ])('#6889: a short name with %j next to a linked full name: link %s, voice %s', async (change, link, voice) => {
      const s = await interrupted('a failed chapter', 'male', false, 'Renee');
      expect(entries(s.b).map((e) => e.slice(2, 4))).toEqual([[null, null], ['old', 'v']]);
      await edit(s.b, 'pell-a', change);
      for (const state of await retry(s)) expect(state[0]).toEqual(['pell-a', 'male', link, voice, 9]);
      expect(readCast(s.b.bookDir).find((c) => c.id === 'pell-a')).toMatchObject(change);
    });

    it.each(Object.keys(HOW) as How[])('#6889: %s: a gender corrected on the second entry gives one entry in the end', async (how) => {
      const s = await interrupted(how, 'neutral');
      await edit(s.b, 'pell-b', { gender: 'female' });
      expect((await retry(s))[0][0]).toEqual(['pell-a', 'female', 'old', 'v', 9]);
      for (let i = 0; i < 2; i++) await run(s.b.manuscriptId, s.b.bookDir, 'main', s.rows);
      expect(entries(s.b).filter((e) => e[4])).toEqual([[expect.any(String), 'female', 'old', 'v', 9]]);
    });

    /* The linked entry is corrected and the other holds a voice too: both stay, as the two are of
       opposite genders. */
    it.each((Object.keys(HOW) as How[]).flatMap((how) => [[how, 'old', 'v', {}], [how, 'old', 'vb', { overrideTtsVoices: { qwen: { name: 'vb' } } }]] as const))(
      '#6889: %s: a voice picked on one entry, the gender corrected on the other (link %s, voice %s): both stay',
      async (how, link, voice, change) => {
        const s = await interrupted(how, 'male');
        await edit(s.b, 'pell-a', { overrideTtsVoices: { qwen: { name: 'va' } } });
        await edit(s.b, 'pell-b', { gender: 'female', ...change });
        const both = [['pell-a', 'male', null, 'va'], ['pell-b', 'female', link, voice]];
        const states = [...(await retry(s))];
        await run(s.b.manuscriptId, s.b.bookDir, 'main', s.rows, { requestedFresh: true });
        for (const state of [...states, entries(s.b)]) expect(state.map((e) => e.slice(0, 4))).toEqual(both);
      },
    );

    it.each(Object.keys(HOW) as How[])('#6889: %s: with audio of the character the corrected gender stays on its entry', async (how) => {
      const s = await interrupted(how, 'neutral');
      render(s.b, 'pell-a');
      await edit(s.b, 'pell-b', { gender: 'female' });
      expect((await retry(s))[0].map((e) => e.slice(0, 2))).toEqual([['pell-a', 'neutral'], ['pell-b', 'female']]);
    });

    it('#6889: two different genders set on the two entries: they stay as they are', async () => {
      const s = await interrupted('a stopped main run', 'neutral');
      await edit(s.b, 'pell-a', { gender: 'male' });
      await edit(s.b, 'pell-b', { gender: 'female' });
      for (const state of await retry(s)) {
        expect(state.map((e) => e.slice(0, 2))).toEqual([['pell-a', 'male'], ['pell-b', 'female']]);
      }
    });

    const EDITS = { colour: { color: 'magenta' }, role: { role: 'major' }, gender: { gender: 'female' } };
    const CASES = [
      ['a failed chapter', 'neutral', 'colour'],
      ['a stopped main run', 'neutral', 'role'],
      ['a stopped subset run', 'neutral', 'gender'],
      ['a stopped main run', 'male', 'colour'],
      ['a stopped subset run', 'male', 'role'],
      ['a failed chapter', 'male', 'gender'],
    ] as const;

    it.each(CASES)('%s, %s + male, the unlinked entry gets a new %s: it takes link and voice', async (how, first, kind) => {
      const s = await interrupted(how, first);
      await edit(s.b, 'pell-a', EDITS[kind]);
      const gender = kind === 'gender' ? 'female' : first;
      const [afterRetry, after] = await retry(s);
      expect(afterRetry).toEqual([
        ['pell-a', gender, 'old', 'v', 9],
        ['pell-b', 'male', 'old', 'v', 0],
      ]);
      expect(after).toEqual([['pell-a', gender, 'old', 'v', 9]]);
    });

    it.each(CASES)('%s, %s + male, the linked entry gets a new %s: no voice is lost', async (how, first, kind) => {
      const s = await interrupted(how, first);
      await edit(s.b, 'pell-b', EDITS[kind]);
      /* #6889 - a corrected gender reaches the entry with the lines. */
      const gender = kind === 'gender' ? 'female' : 'male';
      const b = ['pell-b', gender, 'old', 'v', 0];
      const expected = [['pell-a', gender, 'old', 'v', 9], b];
      expect(await retry(s)).toEqual([expected, how === 'a stopped subset run' ? onlyB(b) : expected]);
    });

    it.each(CASES)('%s, %s + male, the linked entry found first and the other gets a new %s', async (how, first, kind) => {
      const s = await interrupted(how, first, true);
      await edit(s.b, 'pell-b', EDITS[kind]);
      const gender = kind === 'gender' ? 'female' : 'male';
      const expected = [['pell-a', gender, 'old', 'v', 9], ['pell-b', gender, null, null, 0]];
      /* #6889 - the entry that stays takes link and voice of the dropped one. */
      const only = onlyB(['pell-b', gender, 'old', 'v']);
      expect(await retry(s)).toEqual([expected, how === 'a stopped subset run' ? only : expected]);
    });

    const picked = { overrideTtsVoices: { qwen: { name: 'picked' } } };
    it.each(Object.keys(HOW) as How[])('%s: a voice picked on the unlinked entry is kept', async (how) => {
      const s = await interrupted(how, 'neutral');
      await edit(s.b, 'pell-a', picked);
      const [afterRetry, after] = await retry(s);
      expect(afterRetry[0]).toEqual(['pell-a', 'neutral', null, 'picked', 9]);
      expect(after[0]).toEqual(['pell-a', 'neutral', null, 'picked', 9]);
    });

    it.each(Object.keys(HOW) as How[])('%s: a voice changed on the linked entry stays there only', async (how) => {
      const s = await interrupted(how, 'neutral');
      await edit(s.b, 'pell-b', picked);
      const b = ['pell-b', 'male', 'old', 'picked', 0];
      const expected = [['pell-a', 'male', null, null, 9], b];
      expect(await retry(s)).toEqual([expected, how === 'a stopped subset run' ? onlyB(b) : expected]);
    });

    it.each(['pell-a', 'pell-b'])('"Don\'t reuse" on %s: the merged entry takes nothing', async (id) => {
      const s = await interrupted('a stopped main run', 'neutral');
      const res = await request(app())
        .post(`/api/books/${s.b.bookId}/cast/${id}/decline-voice-link`)
        .send({ fromBookId: bookA });
      expect(res.status).toBe(200);
      for (const state of await retry(s)) expect(state[0].slice(2, 4)).toEqual([null, null]);
    });

    it('a "not the same person" mark on the unlinked entry: it takes nothing', async () => {
      const s = await interrupted('a stopped main run', 'neutral');
      const res = await request(app())
        .post(`/api/books/${s.b.bookId}/cast/pell-a/not-linked-to`)
        .send({ otherBookId: bookA, otherCharacterId: 'old' });
      expect(res.status).toBe(200);
      for (const state of await retry(s)) expect(state[0].slice(2, 4)).toEqual([null, null]);
    });
  });

  /* #6889 - the analyzer may give another gender the next time. Only a gender the user set is a
     correction, never one the app wrote itself. */
  describe('#6889: the analyzer gives other genders than the first time', () => {
    const BODY_PELL = 'The hall was quiet.\n\nNothing moved.';
    const rows = (a: string, b: string, short = false) => ({
      roster: [
        NARR,
        ...[['pell-a', 'Pell Arden', a], ['pell-b', short ? 'Pell' : 'Pell Arden', b]].map(
          ([id, name, gender]) => ({ ...WREN_FRESH, id, name, gender, evidence: [{ quote: 'The hall was quiet' }] }) as typeof WREN_FRESH,
        ),
      ],
      speakerId: ['pell-a', 'pell-b'],
    });
    const entries = (b: HarnessBook) =>
      readCast(b.bookDir).filter((c) => c.id !== 'narrator').map((c) => [c.id, c.gender, c.lines]);
    const edit = async (b: HarnessBook, id: string, change: Row) => {
      const cast = readCast(b.bookDir).map((c) => (c.id === id ? { ...c, voiceState: 'tuned', ttsEngine: null, ...change } : c));
      expect((await putCast(mkApp(), b.bookId, cast)).status).toBe(200);
    };
    /* The first analysis is complete unless chapter 3 `fails`. */
    const analysed = async (first: ReturnType<typeof rows>, fails = false) => {
      const b = seed([], undefined, BODY_PELL);
      if (fails) {
        let failed = false;
        setPhase1Hook((chapterId) => {
          if (chapterId !== 3 || failed) return;
          failed = true;
          throw new Error('chapter three failed');
        });
      }
      await run(b.manuscriptId, b.bookDir, 'main', first);
      setPhase1Hook(undefined as never);
      return b;
    };

    it.each([
      ['neutral, and another spelling', 'neutral', true],
      ['female', 'female', false],
    ])('after a complete analysis with male and %s, both now male: nobody edited, so the man stays one', async (_label, second, short) => {
      const b = await analysed(rows('male', second, short));
      expect(entries(b)).toEqual([['pell-a', 'male', 5], ['pell-b', second, 4]]);
      await runSubsetRetry(b, rows('male', 'male', short));
      expect(entries(b)).toEqual([['pell-a', 'male', 9], ['pell-b', second, 0]]);
      await runSubsetRetry(b, rows('male', 'male', short));
      expect(entries(b).map((e) => e[1])).toEqual(['male', second]);
    });

    it.each(['pell-a', 'pell-b'])('after a complete analysis, one name: a `neutral` the user set on %s stays when the two are joined', async (id) => {
      const b = await analysed(rows('male', 'female'));
      await edit(b, id, { gender: 'neutral' });
      await runSubsetRetry(b, rows('male', 'male'));
      expect(entries(b)).toEqual([[id, 'neutral', 9]]);
    });

    /* "Pell" and "Pell Arden" can be two people, whom one analysis joins by mistake. */
    it.each([
      ['pell-b', 'female', 'male', 'neutral', ['male', 'female']],
      ['pell-a', 'male', 'neutral', 'female', ['male', 'female']],
      ['pell-b', 'male', 'neutral', 'female', ['neutral', 'male']],
    ])('a short and a full name: a gender the user set on %s (%s) stays on that entry', async (id, gender, first, second, expected) => {
      const b = await analysed(rows(first, second, true));
      await edit(b, id, { gender });
      await runSubsetRetry(b, rows('male', 'male', true));
      expect(entries(b)).toEqual([['pell-a', expected[0], 9], ['pell-b', expected[1], 0]]);
      for (let i = 0; i < 2; i++) {
        await runSubsetRetry(b, rows(first, second, true));
        expect(entries(b)).toEqual([['pell-a', expected[0], 5], ['pell-b', expected[1], 4]]);
      }
    });

    it.each([
      ['a new colour', { color: 'magenta' }, 'male'],
      ['another gender', { gender: 'female' }, 'female'],
    ])('a failed chapter, the second entry gets %s, and the Retry calls it male', async (_label, change, gender) => {
      const b = await analysed(rows('male', 'neutral'), true);
      await edit(b, 'pell-b', change);
      await runSubsetRetry(b, rows('male', 'male'));
      expect(entries(b)[0]).toEqual(['pell-a', gender, 9]);
    });

    const voice = (name: string) => ({ overrideTtsVoices: { qwen: { name } } });
    it.each([
      ['two voices', voice('va'), voice('vb'), [['pell-a', 'male', 'va'], ['pell-b', 'female', 'vb']]],
      ['the same voice', voice('va'), voice('va'), [[expect.any(String), 'female', 'va']]],
      ['a voice on the first only', voice('va'), {}, [[expect.any(String), 'female', 'va']]],
      ['a voice on the second only', null, voice('vb'), [[expect.any(String), 'female', 'vb']]],
      /* #7033 - the clean-up keeps that voice, though an edit made the first one `tuned`. */
      ['a new colour and a voice on the second only', { color: 'magenta' }, voice('vb'), [[expect.any(String), 'female', 'vb']]],
    ])('a failed chapter, then %s and a gender corrected on the second entry', async (_label, a, b2, expected) => {
      const b = await analysed(rows('male', 'male'), true);
      if (a) await edit(b, 'pell-a', a);
      await edit(b, 'pell-b', { gender: 'female', ...b2 });
      await runSubsetRetry(b, rows('male', 'male'));
      for (let i = 0; i < 2; i++) await run(b.manuscriptId, b.bookDir, 'main', rows('male', 'male'));
      const now = readCast(b.bookDir).filter((c) => c.id !== 'narrator' && (c.lines || expected.length > 1));
      expect(now.map((c) => [c.id, c.gender, (c.overrideTtsVoices as { qwen: { name: string } } | undefined)?.qwen.name])).toEqual(expected);
    });

    it('a gender corrected on a second entry with an empty voice map reaches the entry that has the lines', async () => {
      const b = await analysed(rows('male', 'male'), true);
      await edit(b, 'pell-a', { color: 'magenta' });
      await edit(b, 'pell-b', { gender: 'female', overrideTtsVoices: {} });
      await runSubsetRetry(b, rows('male', 'male'));
      expect(entries(b)[0]).toEqual(['pell-a', 'female', 9]);
    });

    it('a gender corrected to neutral on the second entry is not lost', async () => {
      const b = await analysed(rows('male', 'male'), true);
      await edit(b, 'pell-b', { gender: 'neutral' });
      await runSubsetRetry(b, rows('male', 'male'));
      expect(entries(b)).toEqual([['pell-a', 'neutral', 9], ['pell-b', 'neutral', 0]]);
      for (let i = 0; i < 2; i++) await run(b.manuscriptId, b.bookDir, 'main', rows('male', 'male'));
      expect(entries(b)).toEqual([['pell-b', 'neutral', 9]]);
      await run(b.manuscriptId, b.bookDir, 'main', rows('male', 'male'), { requestedFresh: true });
      expect(entries(b).map((e) => e.slice(0, 2))).toEqual([['pell-b', 'neutral']]);
    });

    it('a gender the app filled in itself, by a merge, is not a correction', async () => {
      const b = await analysed(rows('male', 'male'), true);
      await edit(b, 'pell-a', { gender: 'neutral' });
      await edit(b, 'pell-b', { color: 'magenta' });
      const cast = readCast(b.bookDir);
      expect((await putCast(mkApp(), b.bookId, [...cast, { ...cast[1], id: 'pell-c', name: 'Other', gender: 'female' }])).status).toBe(200);
      const res = await request(mkApp()).post(`/api/books/${b.bookId}/cast/merge`).send({ sourceId: 'pell-c', targetId: 'pell-a' });
      expect(res.status).toBe(200);
      expect(entries(b).map((e) => e.slice(0, 2))).toEqual([['pell-a', 'female'], ['pell-b', 'male']]);
      await runSubsetRetry(b, rows('male', 'male'));
      expect(entries(b).map((e) => e.slice(0, 2))).toEqual([['pell-a', 'female'], ['pell-b', 'male']]);
    });
  });

  /* #6889 - a man, a woman and a `neutral` entry under one name, each in a chapter of its own. The
     user corrects one, and the analyzer then once says something else about a chapter. */
  describe('#6889: three entries of one name', () => {
    type Found = Record<number, string | null>;
    const IDS: Record<number, string> = { 1: 'pell-a', 2: 'pell-b', 3: 'pell-c' };
    const FIRST: Found = { 1: 'male', 2: 'female', 3: 'neutral' };
    /* What the analyzer finds per chapter: the gender, or null for nobody. */
    const analyse = (b: HarnessBook, kind: 'main' | 'subset', found: Found, chapters?: number[], requestedFresh = false) =>
      run(b.manuscriptId, b.bookDir, kind, undefined, {
        seedCache: false,
        chapters,
        requestedFresh,
        phase0: {
          ...phase0([]),
          runStage1Chapter: async (_m: string, ch: number) => ({
            characters: [
              NARR,
              ...(found[ch] ? [{ ...WREN_FRESH, id: IDS[ch], name: 'Pell Arden', gender: found[ch], evidence: [{ quote: 'The hall was quiet' }] }] : []),
            ] as Array<typeof WREN_FRESH>,
          }),
        },
        phase1: phase1Script((ch) => Array.from({ length: 4 }, () => (found[ch] ? IDS[ch] : 'narrator'))),
      });
    const entries = (b: HarnessBook) =>
      readCast(b.bookDir)
        .filter((c) => c.id !== 'narrator')
        .map((c) => [c.id, c.gender, (c.overrideTtsVoices as { qwen?: { name: string } } | undefined)?.qwen?.name ?? null, c.lines]);
    const voice = (v: string) => ({ voiceState: 'tuned', overrideTtsVoices: { qwen: { name: v } } });
    const save = async (change: Record<string, Row>) => {
      const b = seed([], undefined, 'The hall was quiet.\n\nNothing moved.');
      await analyse(b, 'main', FIRST);
      const cast = readCast(b.bookDir).map((c) => ({ ...c, ...change[c.id as string] }));
      expect((await putCast(mkApp(), b.bookId, cast)).status).toBe(200);
      return b;
    };
    const edited = (corrected: string, voices: boolean) =>
      save({ ...(voices ? { 'pell-a': voice('va'), 'pell-b': voice('vb') } : {}), 'pell-c': { gender: corrected } });
    const all = (corrected: string, voices: boolean) => [
      ['pell-a', 'male', voices ? 'va' : null, 4],
      ['pell-b', 'female', voices ? 'vb' : null, 4],
      ['pell-c', corrected, null, 4],
    ];

    it.each([
      ['male', 2, true],
      ['male', 2, false],
      ['female', 1, true],
      ['female', 1, false],
    ])('the neutral one is set to %s and chapter %i once comes back neutral (voices: %s): all three stay', async (corrected, chapter, voices) => {
      const b = await edited(corrected, voices);
      await analyse(b, 'subset', { ...FIRST, [chapter]: 'neutral' }, [chapter]);
      expect(entries(b).map((e) => e.slice(0, 3))).toEqual(all(corrected, voices).map((e) => e.slice(0, 3)));
      /* The chapter's own lines are back; the others follow when their chapters are analysed again. */
      await analyse(b, 'subset', FIRST, [chapter]);
      expect(entries(b).map((e) => e.slice(0, 3))).toEqual(all(corrected, voices).map((e) => e.slice(0, 3)));
      expect(entries(b)[chapter - 1][3]).toBeGreaterThanOrEqual(4);
      await analyse(b, 'main', FIRST, undefined, true);
      expect(entries(b)).toEqual(all(corrected, voices));
    });

    /* The one who was not found is on disk, but not among the entries the analysis merged. */
    it.each([
      ['male', 1, 2, 'subset'],
      ['female', 2, 1, 'subset'],
      ['male', 1, 2, 'main'],
      ['female', 2, 1, 'main'],
    ] as const)('set to %s, chapter %i once finds nobody and chapter %i is neutral (%s): all three stay', async (corrected, missing, chapter, kind) => {
      const b = await edited(corrected, true);
      const once = { ...FIRST, [missing]: null, [chapter]: 'neutral' };
      if (kind === 'subset') for (const ch of [missing, chapter]) await analyse(b, kind, once, [ch]);
      else await analyse(b, kind, once, undefined, true);
      for (let i = 0; i < 2; i++) await analyse(b, 'main', FIRST, undefined, true);
      expect(entries(b)).toEqual(all(corrected, true));
    });

    /* Two of the three corrected, and once the analyzer does not find one of those. */
    it.each<[string, Record<string, Row>, string[], Found]>([
      ['the woman to neutral, the third to female', { 'pell-b': { gender: 'neutral' }, 'pell-c': { gender: 'female' } }, ['male', 'neutral', 'female'], { 2: null }],
      ['the man to neutral, the third to male', { 'pell-a': { gender: 'neutral' }, 'pell-c': { gender: 'male' } }, ['neutral', 'female', 'male'], { 1: null }],
      [
        'the woman to neutral, the third to female, and only the man has a voice',
        { 'pell-a': voice('va'), 'pell-b': { gender: 'neutral' }, 'pell-c': { gender: 'female' } },
        ['male', 'neutral', 'female'],
        { 2: 'neutral', 3: null },
      ],
      ['the woman to male, the third to female', { 'pell-b': { gender: 'male' }, 'pell-c': { gender: 'female' } }, ['male', 'male', 'female'], { 2: null }],
    ])('two corrections, %s: nobody else changes', async (_label, change, genders, once) => {
      const b = await save(change);
      const chapters = Object.keys(once).map(Number);
      const expected = genders.map((g, i) => [IDS[i + 1], g, i === 0 && change['pell-a']?.voiceState ? 'va' : null]);
      const now = () => entries(b).map((e) => e.slice(0, 3));
      await analyse(b, 'subset', { ...FIRST, ...once }, chapters);
      expect(now()).toEqual(expected);
      await analyse(b, 'subset', FIRST, chapters);
      expect(now()).toEqual(expected);
      await analyse(b, 'main', FIRST, undefined, true);
      expect(entries(b)).toEqual(expected.map((e) => [...e, 4]));
    });
  });

  /* #6889 — a book whose cast already holds both entries, from before the dedup merged them. */
  describe.each(['main', 'subset'] as const)('#6889 (%s): a book that already has both entries', (kind) => {
    const BODY_PELL = 'The hall was quiet.\n\nNothing moved.';
    const siblings: string[] = [];
    afterEach(() => {
      for (const d of siblings.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const found = (id: string, gender: string): typeof WREN_FRESH =>
      ({ ...WREN_FRESH, id, name: 'Pell Arden', gender, evidence: [{ quote: 'The hall was quiet' }] }) as typeof WREN_FRESH;
    const entry = (id: string, gender: string, over: Row = {}): Row => ({ id, name: 'Pell Arden', gender, lines: 4, ...over });
    const voice = (v: string): Row => ({ voiceState: 'tuned', voiceId: v, overrideTtsVoices: { qwen: { name: v } } });
    const analyse = (b: HarnessBook) =>
      run(b.manuscriptId, b.bookDir, kind, {
        roster: [NARR, found('pell-a', 'neutral'), found('pell-b', 'male')],
        speakerId: ['pell-a', 'pell-b'],
      });
    const entries = (b: HarnessBook) =>
      readCast(b.bookDir)
        .filter((c) => c.id !== 'narrator')
        .map((c) => [c.id, c.gender, (c.overrideTtsVoices as { qwen?: { name: string } } | undefined)?.qwen?.name ?? null]);

    it.each([
      ['no audio', 'male', []],
      ['audio of the entry that stays', 'neutral', ['pell-a']],
      ['audio of the other entry', 'neutral', ['pell-b']],
    ])('with %s the one entry left is %s', async (_label, gender, heard) => {
      const b = seed([{ ...NARR }, entry('pell-a', 'neutral', voice('v')), entry('pell-b', 'male')], undefined, BODY_PELL);
      if (heard.length) render(b, ...heard);
      for (let i = 0; i < 2; i++) {
        await analyse(b);
        expect(entries(b)).toEqual([['pell-a', gender, 'v']]);
      }
    });

    it.each([
      ['no audio', 'male', []],
      ['audio of one of them', 'neutral', ['pell-b']],
    ])('linked to two earlier entries, with %s: both voices stay, one question, and an accepted merge is %s', async (_label, gender, heard) => {
      const b = seed([], undefined, BODY_PELL);
      const rows = ['a', 'b'].map((x, i) => {
        const from = mkSibling(b, [entry(`pell-${x}`, i ? 'male' : 'neutral', voice(`v${x}`))], siblings, {
          title: `Book ${x.toUpperCase()}`,
          position: 0.25 * (i + 1),
        });
        return entry(`pell-${x}`, i ? 'male' : 'neutral', {
          ...voice(`v${x}`),
          matchedFrom: { bookId: from, characterId: `pell-${x}`, bookTitle: 'B', confidence: 1 },
        });
      });
      writeFileSync(join(b.bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [{ ...NARR }, ...rows] }));
      if (heard.length) render(b, ...heard);
      for (let i = 0; i < 3; i++) {
        await analyse(b);
        expect(entries(b)).toEqual([['pell-a', 'neutral', 'va'], ['pell-b', 'male', 'vb']]);
        expect(readSuggestions(b.bookDir)).toHaveLength(1);
      }
      const res = await request(mkApp())
        .post(`/api/books/${b.bookId}/cast/merge-suggestions/accept`)
        .send({ sourceId: 'pell-b', targetId: 'pell-a' });
      expect(res.status).toBe(200);
      expect(entries(b)).toEqual([['pell-a', gender, 'va']]);
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });
  });

  /* #6853 — a book that already holds a male and a female row under one name. */
  describe.each(['main', 'subset'] as const)('#6853 (%s): male and female under one name', (kind) => {
    const BODY_PELL = 'The hall was quiet.\n\nNothing moved.';
    const found = (id: string, gender: 'male' | 'female' | 'neutral'): typeof WREN_FRESH => ({
      ...WREN_FRESH,
      id,
      name: 'Pell Arden',
      gender,
      evidence: [{ quote: 'The hall was quiet' }],
    });
    const prior = (id: string, gender: string, voice: string) => ({
      id,
      name: 'Pell Arden',
      gender,
      voiceState: 'tuned',
      overrideTtsVoices: { qwen: { name: voice } },
    });
    const analyse = async (...rows: Array<typeof WREN_FRESH>) => {
      const b = seed(
        [{ ...NARR }, prior('pell-m', 'male', 'mv'), prior('pell-f', 'female', 'fv')],
        undefined,
        BODY_PELL,
      );
      await run(b.manuscriptId, b.bookDir, kind, {
        roster: [NARR, ...rows],
        speakerId: rows.map((r) => r.id),
      });
      const cast = readCast(b.bookDir)
        .filter((c) => c.id !== 'narrator')
        .map((c) => {
          const voices = c.overrideTtsVoices as { qwen?: { name: string } } | undefined;
          return [c.id, c.gender, voices?.qwen?.name ?? null, c.lines];
        });
      return { cast, speakers: [...new Set(readEdits(b.bookDir).map((s) => s.characterId))].sort(), b };
    };

    it('both found again: both rows keep their id, voice and lines', async () => {
      const r = await analyse(found('pell-m', 'male'), found('pell-f', 'female'));
      expect(r.cast).toEqual([
        ['pell-m', 'male', 'mv', 5],
        ['pell-f', 'female', 'fv', 4],
      ]);
      expect(r.speakers).toEqual(['pell-f', 'pell-m']);
    });

    it('only one found: the other row stays, and keeps her id and voice', async () => {
      const r = await analyse(found('pell-f', 'female'));
      expect(r.cast).toEqual([
        ['pell-m', 'male', 'mv', 0],
        ['pell-f', 'female', 'fv', 3],
      ]);
    });

    it('found and called neutral: the row keeps its gender and voice', async () => {
      const r = await analyse(found('pell-m', 'neutral'));
      expect(r.cast).toEqual([
        ['pell-m', 'male', 'mv', 3],
        ['pell-f', 'female', 'fv', 0],
      ]);
    });

    it('found under a new id: a new row, suggested against both, and neither is merged', async () => {
      const r = await analyse(found('pell-x', 'neutral'));
      expect(r.cast).toEqual([
        ['pell-m', 'male', 'mv', 0],
        ['pell-f', 'female', 'fv', 0],
        ['pell-x', 'neutral', null, 3],
      ]);
      expect(readSuggestions(r.b.bookDir).map((s) => [s.sourceId, s.targetId])).toEqual([
        ['pell-x', 'pell-f'],
        ['pell-x', 'pell-m'],
      ]);
    });
  });

  /* #7033 - entries of one name whose voices differ stay apart, and the user decides. */
  describe.each(['main', 'subset'] as const)('#7033 (%s): two entries with different voices', (kind) => {
    const found = (id: string, gender: string): typeof WREN_FRESH =>
      ({ ...WREN_FRESH, id, name: 'Pell Arden', gender, evidence: [{ quote: 'The hall was quiet' }] }) as typeof WREN_FRESH;
    const entry = (id: string, gender: string, v?: string): Row => ({
      id,
      name: 'Pell Arden',
      gender,
      lines: 4,
      voiceState: 'tuned',
      ...(v ? { overrideTtsVoices: { qwen: { name: v } } } : {}),
    });
    const book = (...rows: Row[]) => seed([NARR as unknown as Row, ...rows], undefined, 'The hall was quiet.\n\nNothing moved.');
    const analyse = (b: HarnessBook) =>
      run(b.manuscriptId, b.bookDir, kind, {
        roster: [NARR, found('pell-m', 'male'), found('pell-f', 'female')],
        speakerId: ['pell-m', 'pell-f'],
      });
    const entries = (b: HarnessBook) =>
      readCast(b.bookDir)
        .filter((c) => c.id !== 'narrator')
        .map((c) => [c.id, c.gender, (c.overrideTtsVoices as { qwen?: { name: string } } | undefined)?.qwen?.name ?? null]);
    const both = [['pell-m', 'male', 'mv'], ['pell-f', 'neutral', 'fv']];
    const answer = (b: HarnessBook, how: 'accept' | 'dismiss', sourceId: string, targetId: string) =>
      request(mkApp()).post(`/api/books/${b.bookId}/cast/merge-suggestions/${how}`).send({ sourceId, targetId });

    it('the user sets the woman to `neutral` between two analyses: both entries and voices stay, one question', async () => {
      const b = book(entry('pell-m', 'male', 'mv'), entry('pell-f', 'female', 'fv'));
      await analyse(b);
      expect(readSuggestions(b.bookDir)).toEqual([]);
      const cast = readCast(b.bookDir).map((c) => (c.id === 'pell-f' ? { ...c, gender: 'neutral' } : c));
      expect((await putCast(mkApp(), b.bookId, cast)).status).toBe(200);
      for (let i = 0; i < 3; i++) {
        await analyse(b);
        expect(entries(b)).toEqual(both);
        expect(readSuggestions(b.bookDir)).toHaveLength(1);
      }
    });

    it.each(['pell-m', 'pell-f'])('a merge accepted into %s keeps that entry with its voice', async (target) => {
      const b = book(entry('pell-m', 'male', 'mv'), entry('pell-f', 'neutral', 'fv'));
      await analyse(b);
      const source = target === 'pell-m' ? 'pell-f' : 'pell-m';
      expect((await answer(b, 'accept', source, target)).status).toBe(200);
      for (let i = 0; i < 2; i++) {
        expect(entries(b)).toEqual([[target, 'male', target === 'pell-m' ? 'mv' : 'fv']]);
        expect(readSuggestions(b.bookDir)).toEqual([]);
        await analyse(b);
      }
    });

    it('answered "not the same person": both stay and nobody is asked again', async () => {
      const b = book(entry('pell-m', 'male', 'mv'), entry('pell-f', 'neutral', 'fv'));
      await analyse(b);
      expect((await answer(b, 'dismiss', 'pell-f', 'pell-m')).status).toBe(200);
      for (let i = 0; i < 2; i++) {
        await analyse(b);
        expect(entries(b)).toEqual(both);
        expect(readSuggestions(b.bookDir)).toEqual([]);
      }
    });

    it('a voice on one entry only: one entry with that voice, though the other is `tuned` and has more lines', async () => {
      const b = book({ ...entry('pell-m', 'male'), lines: 9 }, { ...entry('pell-f', 'neutral', 'fv'), voiceState: 'generated' });
      await analyse(b);
      expect(entries(b).map((e) => e[2])).toEqual(['fv']);
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    /* #7117 - as the re-voice window leaves them: `pell-f` is on the voice of `pell-m`. */
    it('one entry on the voice of the other: joined, without a mark that it shares its own voice, and with the quality tier', async () => {
      const shared = { voiceId: 'pell-m', voiceUuid: 'u-mv' };
      const tier = { ttsModelKey: 'qwen3-tts-1.7b' };
      const b = book(
        { ...entry('pell-m', 'male', 'mv'), ...shared },
        { ...entry('pell-f', 'neutral', 'mv'), ...shared, ...tier, sharedVoiceId: 'pell-m', lines: 1 },
      );
      await analyse(b);
      const [pell, ...others] = readCast(b.bookDir).filter((c) => c.id !== 'narrator' && c.voiceUuid);
      expect(others).toEqual([]);
      expect(pell).toMatchObject({ id: 'pell-m', ...shared, ...tier });
      expect(pell).not.toHaveProperty('sharedVoiceId');
    });

    it('the same voice, on one entry with its series link: one entry with link and voice, and no question', async () => {
      const siblings: string[] = [];
      const b = book();
      try {
        const from = mkSibling(b, [entry('pell-x', 'female', 'sv')], siblings);
        const linked = { matchedFrom: { bookId: from, characterId: 'pell-x', bookTitle: 'Book One', confidence: 1 }, voiceId: 'pell-x' };
        const rows = [{ ...entry('pell-m', 'female', 'sv'), lines: 9 }, { ...entry('pell-f', 'neutral', 'sv'), ...linked, voiceState: 'reused' }];
        writeFileSync(join(b.bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [NARR, ...rows] }));
        await analyse(b);
        expect(entries(b).map((e) => e[2])).toEqual(['sv']);
        expect(readCast(b.bookDir).find((c) => c.id !== 'narrator')).toMatchObject({ id: 'pell-m', voiceState: 'tuned', matchedFrom: { bookId: from, characterId: 'pell-x' }, voiceId: 'pell-x' });
        expect(readSuggestions(b.bookDir)).toEqual([]);
      } finally {
        for (const d of siblings) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });

    /* #7117 - the usual ids of a recurring character: the earlier book's id, and `voiceId`, are its own. */
    describe('a recurring character and its duplicate, both linked to the earlier one', () => {
      const siblings: string[] = [];
      afterEach(() => {
        for (const d of siblings.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      });
      const voiced = { voiceUuid: 'u-sv', ttsEngine: 'qwen' };
      const series = () => {
        const b = book();
        return { b, from: mkSibling(b, [{ ...entry('pell-arden', 'male', 'sv'), ...voiced }], siblings) };
      };
      const mine = { role: 'the old miller', color: 'eliza', description: 'Mine.' };
      const real = (b: HarnessBook) => readCast(b.bookDir).filter((c) => c.id !== 'narrator');
      const finds = (b: HarnessBook) =>
        run(b.manuscriptId, b.bookDir, kind, {
          roster: [NARR, found('pell-arden', 'male'), found('pell', 'neutral')],
          speakerId: ['pell-arden', 'pell'],
        });

      it.each(['locked', 'tuned', 'reused'].flatMap((state) => [[state, false], [state, true]] as const))(
        'the %s one stays with its own fields (duplicate first: %s)',
        async (voiceState, reversed) => {
          const { b, from } = series();
          const linked = { ...voiced, matchedFrom: { bookId: from, characterId: 'pell-arden', bookTitle: 'Book One', confidence: 1 }, voiceId: 'pell-arden' };
          const rows: Row[] = [
            { ...entry('pell-arden', 'male', 'sv'), ...linked, ...mine, voiceState, lines: 40 },
            { ...entry('pell', 'male', 'sv'), ...linked, voiceState: 'reused', lines: 1 },
          ];
          if (reversed) rows.reverse();
          writeFileSync(join(b.bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [NARR, ...rows] }));
          await finds(b);
          expect(real(b)).toMatchObject([{ id: 'pell-arden', voiceState, ...mine, ...linked }]);
          expect(real(b)).toHaveLength(1);
          expect(readSuggestions(b.bookDir)).toEqual([]);
        },
      );

      it('locked and edited after a stopped analysis of a new book: it stays, over two more analyses', async () => {
        const { b } = series();
        setPhase1Hook(abortAtFirstPhase1());
        await finds(b).catch(() => undefined);
        setPhase1Hook(undefined);
        expect(real(b).map((c) => c.id)).toEqual(['pell-arden', 'pell']);
        const edited = readCast(b.bookDir).map((c) => (c.id === 'pell-arden' ? { ...c, ...mine, voiceState: 'locked' } : c));
        expect((await putCast(mkApp(), b.bookId, edited)).status).toBe(200);
        for (let i = 0; i < 2; i++) await finds(b);
        expect(real(b)).toMatchObject([{ id: 'pell-arden', voiceState: 'locked', ...mine, overrideTtsVoices: { qwen: { name: 'sv' } } }]);
        expect(real(b)).toHaveLength(1);
      });
    });

    it('found under new ids in every analysis: one more entry, and then no more', async () => {
      const b = book(entry('pell-m', 'male', 'mv'), entry('pell-f', 'neutral', 'fv'));
      for (let i = 0; i < 3; i++) {
        const given = (id: string): string => {
          const d = readCache(b.manuscriptId)?.matchPlan?.decisions[id];
          return d?.kind === 'join' ? d.priorId : (d?.id ?? id);
        };
        const rows = [found(`m-${i}`, 'male'), found(`n-${i}`, 'neutral')];
        await run(b.manuscriptId, b.bookDir, kind, { roster: [NARR, ...rows], speakerId: [] }, {
          requestedFresh: true,
          phase1: phase1Script((ch) => [0, 1, 2].map((k) => given(rows[(k + (ch - 1) * 3) % 2].id))),
        });
        expect(entries(b)).toEqual([...both, ['n-0', 'neutral', null]]);
        expect(readSuggestions(b.bookDir)).toHaveLength(3);
      }
    });
  });

  /* #6893 - new ids in every analysis: a known gender says which entry of the name is meant. */
  describe.each(['main', 'subset'] as const)('#6893 (%s): a known gender picks the entry', (kind) => {
    const siblings: string[] = [];
    afterEach(() => {
      for (const d of siblings.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const found = (id: string, gender: string): typeof WREN_FRESH =>
      ({ ...WREN_FRESH, id, name: 'Pell Arden', gender, evidence: [{ quote: 'The hall was quiet' }] }) as typeof WREN_FRESH;
    const entry = (id: string, gender: string, v: string): Row => ({
      id,
      name: 'Pell Arden',
      gender,
      voiceState: 'tuned',
      overrideTtsVoices: { qwen: { name: v } },
    });
    const both = () => seed([NARR as unknown as Row, entry('pell-m', 'male', 'mv'), entry('pell-f', 'female', 'fv')], undefined, 'The hall was quiet.\n\nNothing moved.');
    /* The id the run gave a found row: the speaker step is shown those, never the analyzer's own. */
    const given = (b: HarnessBook, id: string): string => {
      const d = readCache(b.manuscriptId)?.matchPlan?.decisions[id];
      return d?.kind === 'join' ? d.priorId : (d?.id ?? id);
    };
    /* Three lines per chapter, spoken in turn. */
    const inTurn = (b: HarnessBook, rows: Array<typeof WREN_FRESH>) => ({
      phase1: phase1Script((ch) => [0, 1, 2].map((k) => given(b, rows[(k + (ch - 1) * 3) % rows.length].id))),
    });
    const analyse = (b: HarnessBook, ...rows: Array<typeof WREN_FRESH>) =>
      run(b.manuscriptId, b.bookDir, kind, { roster: [NARR, ...rows], speakerId: [] }, { requestedFresh: true, ...inTurn(b, rows) });
    const entries = (b: HarnessBook) =>
      readCast(b.bookDir)
        .filter((c) => c.id !== 'narrator')
        .map((c) => [c.id, c.gender, (c.overrideTtsVoices as { qwen?: { name: string } } | undefined)?.qwen?.name ?? null, c.lines]);
    const speakers = (b: HarnessBook) => readEdits(b.bookDir).map((x) => x.characterId);

    it('a man and a woman, three analyses: two entries, each with their own voice and lines, no question', async () => {
      const b = both();
      for (let i = 0; i < 3; i++) {
        /* The man speaks first in one analysis and second in the next. */
        const rows = [found(`man-${i}`, 'male'), found(`woman-${i}`, 'female')];
        await analyse(b, ...(i % 2 ? rows.reverse() : rows));
        expect(entries(b)).toEqual([
          ['pell-m', 'male', 'mv', i % 2 ? 4 : 5],
          ['pell-f', 'female', 'fv', i % 2 ? 5 : 4],
        ]);
        const [one, two] = i % 2 ? ['pell-f', 'pell-m'] : ['pell-m', 'pell-f'];
        expect(speakers(b)).toEqual([one, two, one, two, one, two, one, two, one]);
        expect(readSuggestions(b.bookDir)).toEqual([]);
      }
    });

    it('two men and a woman found: the men stay apart from each other and from the old man', async () => {
      const b = both();
      await analyse(b, found('man-1', 'male'), found('man-2', 'male'), found('woman', 'female'));
      expect(entries(b)).toEqual([
        ['pell-m', 'male', 'mv', 0],
        ['pell-f', 'female', 'fv', 3],
        ['man-1', 'male', null, 3],
        ['man-2', 'male', null, 3],
      ]);
      expect(readSuggestions(b.bookDir).filter((x) => x.sourceId === 'pell-f' || x.targetId === 'pell-f').length).toBeGreaterThan(0);
    });

    it('a neutral and a male entry linked to different earlier entries: one more entry, and then no more', async () => {
      const b = seed([], undefined, 'The hall was quiet.\n\nNothing moved.');
      const rows = [entry('pell-1', 'neutral', 'v1'), entry('pell-2', 'male', 'v2')].map((row, i) => {
        const bookId = mkSibling(b, [row], siblings, { title: `Book ${i}`, position: 0.25 * (i + 1) });
        return { ...row, matchedFrom: { bookId, characterId: row.id, bookTitle: 'B', confidence: 1 } };
      });
      writeFileSync(join(b.bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [NARR, ...rows] }));
      for (let i = 0; i < 3; i++) {
        await analyse(b, found(`n-${i}`, 'neutral'), found(`m-${i}`, 'male'));
        expect(entries(b)).toEqual([
          ['pell-1', 'neutral', 'v1', 0],
          ['pell-2', 'male', 'v2', 4],
          ['n-0', 'neutral', 'v1', 5], // the voice of the earlier entry it was linked to
        ]);
        expect(readSuggestions(b.bookDir)).toHaveLength(3);
      }
    });

    it('a book that already has the extra entries grows no further once the user merged them', async () => {
      const b = both();
      const extra = [
        { id: 'man-old', name: 'Pell Arden', gender: 'male' },
        { id: 'woman-old', name: 'Pell Arden', gender: 'female' },
      ];
      expect((await putCast(mkApp(), b.bookId, [...readCast(b.bookDir), ...extra])).status).toBe(200);
      /* #6933: a confirmed cast with no sentences file is refused a merge. */
      writeFileSync(
        join(b.bookDir, '.audiobook', 'manuscript-edits.json'),
        JSON.stringify({ sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'The hall was quiet.' }] }),
      );
      for (const [sourceId, targetId] of [['man-old', 'pell-m'], ['woman-old', 'pell-f']]) {
        const res = await request(mkApp()).post(`/api/books/${b.bookId}/cast/merge`).send({ sourceId, targetId });
        expect(res.status).toBe(200);
      }
      for (let i = 0; i < 2; i++) {
        await analyse(b, found(`man-${i}`, 'male'), found(`woman-${i}`, 'female'));
        expect(entries(b)).toEqual([
          ['pell-m', 'male', 'mv', 5],
          ['pell-f', 'female', 'fv', 4],
        ]);
      }
    });

    it('a gender the user gave the old entry is the one that counts', async () => {
      const b = seed(
        [NARR as unknown as Row, entry('pell-1', 'neutral', 'v1'), entry('pell-2', 'male', 'v2')],
        undefined,
        'The hall was quiet.\n\nNothing moved.',
      );
      const cast = readCast(b.bookDir).map((c) => (c.id === 'pell-1' ? { ...c, gender: 'female' } : c));
      expect((await putCast(mkApp(), b.bookId, cast)).status).toBe(200);
      await analyse(b, found('x', 'female'));
      expect(entries(b)).toEqual([
        ['pell-1', 'female', 'v1', 9],
        ['pell-2', 'male', 'v2', 0],
      ]);
    });

    it('a chapter analysed again with new ids: the new row joins, unless the book still has the old one', async () => {
      const b = both();
      const cast = (ids: Record<number, string>) => ({
        phase0: {
          ...phase0([]),
          runStage1Chapter: async (_m: string, ch: number) => ({ characters: [NARR, found(ids[ch], ch === 3 ? 'female' : 'male')] }),
        },
        phase1: phase1Script((ch) => Array.from({ length: 4 }, () => given(b, ids[ch]))),
      });
      const again = (chapters: number[] | undefined, ids: Record<number, string>) =>
        run(b.manuscriptId, b.bookDir, chapters ? 'subset' : 'main', undefined, { seedCache: false, chapters, ...cast(ids) });
      await again(undefined, { 1: 'm1', 2: 'm1', 3: 'w1' });
      const own = [
        ['pell-m', 'male', 'mv', 8],
        ['pell-f', 'female', 'fv', 4],
      ];
      expect(entries(b)).toEqual(own);
      /* Every chapter of the woman is new: nothing else has her entry. */
      await again([3], { 3: 'w2' });
      expect(entries(b)).toEqual(own);
      /* The man is still in chapter one under his first id, so the second row may be another man. */
      await again([2], { 2: 'm2' });
      expect(entries(b)).toEqual([
        ['pell-m', 'male', 'mv', 4],
        ['pell-f', 'female', 'fv', 4],
        ['m2', 'male', null, 4],
      ]);
      expect(readSuggestions(b.bookDir).map((x) => [x.sourceId, x.targetId]).sort()).toEqual(
        expect.arrayContaining([['m2', 'pell-m']]),
      );
    });

    it.each([
      ['stopped', abortAtFirstPhase1],
      [
        'with a failed chapter',
        () => {
          let failed = false;
          return async (ch: number) => {
            if (ch !== 3 || failed) return;
            failed = true;
            throw new Error('chapter three failed');
          };
        },
      ],
    ])('a run %s, then its retry: two entries with their voices, no question', async (_label, hook) => {
      const b = both();
      const rows = [found('man', 'male'), found('woman', 'female')];
      setPhase1Hook(hook());
      await analyse(b, ...rows);
      setPhase1Hook(undefined as never);
      await runSubsetRetry(b, { roster: [NARR, ...rows], speakerId: [] }, inTurn(b, rows));
      expect(entries(b)).toEqual([
        ['pell-m', 'male', 'mv', 5],
        ['pell-f', 'female', 'fv', 4],
      ]);
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    /* #7110 - a man's open question entry is never a woman's, nor the other way round. */
    describe('#7110: the entry with the open question', () => {
      const QUIET = 'The hall was quiet.\n\nNothing moved.';
      const two = () => seed([NARR as unknown as Row, entry('pell-1', 'male', 'v1'), entry('pell-2', 'male', 'v2')], undefined, QUIET);
      /* Two men on disk; a man under a new id has the question (and the two have one about their voices, #7033). */
      const open = async (b = two()) => {
        await analyse(b, found('man-0', 'male'));
        expect(entries(b)).toEqual([['pell-1', 'male', 'v1', 0], ['pell-2', 'male', 'v2', 0], ['man-0', 'male', null, 9]]);
        expect(readSuggestions(b.bookDir)).toHaveLength(3);
        return b;
      };
      const lines = (b: HarnessBook) => entries(b).map((e) => [e[0], e[3]]);

      it('a woman found next to the man gets her own entry with questions, and four more analyses add nothing', async () => {
        const b = await open();
        for (let i = 1; i <= 5; i++) {
          const rows = [found(`man-${i}`, 'male'), found(`woman-${i}`, 'female')];
          await analyse(b, ...(i % 2 ? rows : rows.reverse()));
          expect(entries(b)).toEqual([
            ['pell-1', 'male', 'v1', 0],
            ['pell-2', 'male', 'v2', 0],
            ['man-0', 'male', null, i % 2 ? 5 : 4],
            ['woman-1', 'female', null, i % 2 ? 4 : 5],
          ]);
          expect(readSuggestions(b.bookDir)).toHaveLength(6);
        }
      });

      it('two women in every analysis: one entry for both, and then no more', async () => {
        const b = await open();
        for (let i = 1; i <= 4; i++) {
          await analyse(b, found(`w-${i}a`, 'female'), found(`m-${i}`, 'male'), found(`w-${i}b`, 'female'));
          expect(lines(b)).toEqual([['pell-1', 0], ['pell-2', 0], ['man-0', 3], ['w-1a', 6]]);
          expect(readSuggestions(b.bookDir)).toHaveLength(6);
        }
      });

      it('the gender the user gave the open entry counts', async () => {
        const b = await open();
        const cast = readCast(b.bookDir).map((c) => (c.id === 'man-0' ? { ...c, gender: 'female' } : c));
        expect((await putCast(mkApp(), b.bookId, cast)).status).toBe(200);
        for (let i = 1; i <= 2; i++) {
          await analyse(b, found(`man-${i}`, 'male'), found(`woman-${i}`, 'female'));
          expect(lines(b)).toEqual([['pell-1', 0], ['pell-2', 0], ['man-0', 4], ['man-1', 5]]);
        }
      });

      it('"not the same person" answers: the pairs are not asked again, and no entry is added', async () => {
        const b = await open();
        await analyse(b, found('man-1', 'male'), found('woman-1', 'female'));
        for (const targetId of ['pell-1', 'man-0']) {
          const res = await request(mkApp())
            .post(`/api/books/${b.bookId}/cast/merge-suggestions/dismiss`)
            .send({ sourceId: 'woman-1', targetId });
          expect(res.status).toBe(200);
        }
        for (let i = 2; i <= 3; i++) {
          await analyse(b, found(`man-${i}`, 'male'), found(`woman-${i}`, 'female'));
          expect(lines(b)).toEqual([['pell-1', 0], ['pell-2', 0], ['man-0', 5], ['woman-1', 4]]);
          expect(readSuggestions(b.bookDir).map((x) => [x.sourceId, x.targetId])).toEqual([
            ['pell-2', 'pell-1'],
            ['man-0', 'pell-1'],
            ['man-0', 'pell-2'],
            ['woman-1', 'pell-2'],
          ]);
        }
      });

      it('one chapter analysed again, in which the speaker is now a woman', async () => {
        const b = await open();
        for (const id of ['woman-1', 'woman-2']) {
          await run(b.manuscriptId, b.bookDir, 'subset', undefined, {
            seedCache: false,
            chapters: [2],
            phase0: { ...phase0([]), runStage1Chapter: async () => ({ characters: [NARR, found(id, 'female')] }) },
            phase1: phase1Script(() => [0, 1, 2].map(() => given(b, id))),
          });
          expect(lines(b)).toEqual([['pell-1', 0], ['pell-2', 0], ['man-0', 6], ['woman-1', 3]]);
        }
      });

      it('a man and a woman, one chapter analysed again and again with new ids: two more entries, and then no more', async () => {
        const b = both();
        for (let i = 0; i < 4; i++) {
          const ids = [`m${i}`, `w${i}`];
          await run(b.manuscriptId, b.bookDir, i ? 'subset' : 'main', undefined, {
            seedCache: false,
            ...(i ? { chapters: [2] } : {}),
            phase0: { ...phase0([]), runStage1Chapter: async () => ({ characters: [NARR, found(ids[0], 'male'), found(ids[1], 'female')] }) },
            phase1: phase1Script(() => Array.from({ length: 8 }, (_, k) => given(b, ids[k % 2]))),
          });
          expect(lines(b)).toEqual(i ? [['pell-m', 8], ['pell-f', 8], ['m1', 4], ['w1', 4]] : [['pell-m', 12], ['pell-f', 12]]);
          expect(readSuggestions(b.bookDir)).toHaveLength(i ? 4 : 0);
        }
      });

      describe('"Pell" found beside entries that are all called "Pell Arden"', () => {
        const pell = (id: string, gender: string) => ({ ...found(id, gender), name: 'Pell' });
        const counts = async (second: string[], later: string[]) => {
          const b = two();
          const out: number[] = [];
          for (let i = 0; i < 5; i++) {
            const rows = i < 2
              ? (i ? second : ['male', 'female']).map((gender, k) => found(`a${i}-${k}`, gender))
              : later.map((gender, k) => pell(`a${i}-${k}`, gender));
            await run(b.manuscriptId, b.bookDir, kind, { roster: [NARR, ...rows], speakerId: [] }, {
              requestedFresh: true,
              phase1: phase1Script(() => Array.from({ length: 9 }, (_, k) => given(b, rows[k % rows.length].id))),
            });
            out.push(entries(b).length);
          }
          return out;
        };

        it.each([
          ['two men and a woman', ['male'], ['male', 'male', 'female'], [4, 4, 4, 4, 4]],
          ['a man and a woman', ['male', 'female'], ['male', 'female'], [4, 4, 4, 4, 4]],
          ['a man, a woman and a `neutral`', ['male', 'female'], ['male', 'female', 'neutral'], [4, 4, 5, 5, 5]],
        ])('%s in every analysis: the cast does not grow with each one', async (_label, second, later, expected) => {
          expect(await counts(second, later)).toEqual(expected);
        });
      });

      const voices = (b: HarnessBook) => entries(b).map((e) => [e[0], e[2], e[3]]);

      it('a `neutral` open entry that does not ask about the woman found with it: a man of a later analysis is not read in its voice', async () => {
        const b = seed(
          [NARR as unknown as Row, entry('m1', 'male', 'mv'), entry('f1', 'female', 'v1'), entry('f2', 'female', 'v2')],
          undefined,
          QUIET,
        );
        const rows = [found('man-a', 'male'), found('woman-a', 'female'), found('kid-a', 'neutral')];
        await run(b.manuscriptId, b.bookDir, kind, { roster: [NARR, ...rows], speakerId: [] }, {
          requestedFresh: true,
          phase1: phase1Script(() => Array.from({ length: 9 }, (_, k) => given(b, rows[k % 3].id))),
        });
        const cast = readCast(b.bookDir).map((c) => (c.id === 'kid-a' ? { ...c, overrideTtsVoices: { qwen: { name: 'kv' } } } : c));
        expect((await putCast(mkApp(), b.bookId, cast)).status).toBe(200);
        await run(b.manuscriptId, b.bookDir, 'subset', undefined, {
          seedCache: false,
          chapters: [2],
          phase0: { ...phase0([]), runStage1Chapter: async () => ({ characters: [NARR, found('man-b', 'male')] }) },
          phase1: phase1Script(() => [0, 1, 2].map(() => given(b, 'man-b'))),
        });
        expect(voices(b)).toEqual([
          ['m1', 'mv', 6], ['f1', 'v1', 0], ['f2', 'v2', 0], ['woman-a', null, 6], ['kid-a', 'kv', 6], ['man-b', null, 3],
        ]);
        expect(readSuggestions(b.bookDir).filter((x) => x.sourceId === 'man-b')).toHaveLength(5);
      });

      it('a `neutral` open entry with one question answered: a man gets his own entry, and his lines stay his after the merge', async () => {
        const b = seed([NARR as unknown as Row, entry('f1', 'female', 'v1'), entry('f2', 'female', 'v2')], undefined, QUIET);
        await analyse(b, found('n0', 'neutral'));
        const answer = async (how: 'accept' | 'dismiss', targetId: string) => {
          const res = await request(mkApp()).post(`/api/books/${b.bookId}/cast/merge-suggestions/${how}`).send({ sourceId: 'n0', targetId });
          expect(res.status).toBe(200);
        };
        await answer('dismiss', 'f1');
        await analyse(b, found('man', 'male'));
        expect(lines(b)).toEqual([['f1', 0], ['f2', 0], ['n0', 0], ['man', 9]]);
        expect(readSuggestions(b.bookDir).filter((x) => x.sourceId === 'man')).toHaveLength(3);
        await answer('accept', 'f2');
        expect(speakers(b)).toEqual(Array(9).fill('man'));
      });

      it('a stopped run, then its retry', async () => {
        const b = await open();
        const rows = [found('man-1', 'male'), found('woman-1', 'female')];
        setPhase1Hook(abortAtFirstPhase1());
        await analyse(b, ...rows);
        setPhase1Hook(undefined as never);
        await runSubsetRetry(b, { roster: [NARR, ...rows], speakerId: [] }, inTurn(b, rows));
        expect(lines(b)).toEqual([['pell-1', 0], ['pell-2', 0], ['man-0', 5], ['woman-1', 4]]);
        expect(readSuggestions(b.bookDir)).toHaveLength(6);
      });
    });

    /* #7141 - nor is the only entry of that very name a woman's while it has an open question. */
    describe('#7141: the only entry called "Pell" has an open question', () => {
      const QUIET = 'The hall was quiet.\n\nNothing moved.';
      const pell = (id: string, gender: string) => ({ ...found(id, gender), name: 'Pell' });
      const lines = (b: HarnessBook) => entries(b).map((e) => [e[0], e[1], e[3]]);
      const questions = (b: HarnessBook) => readSuggestions(b.bookDir).map((x) => [x.sourceId, x.targetId]);
      const cast = (...rows: Row[]) => seed([NARR as unknown as Row, ...rows], undefined, QUIET);
      /* "Pell Arden" and "Pell Marsh" on disk; a man "Pell" under a new id may be either. */
      const open = async () => {
        const b = cast(entry('arden', 'male', 'v1'), { ...entry('marsh', 'female', 'v2'), name: 'Pell Marsh' });
        await analyse(b, pell('man-0', 'male'));
        expect(lines(b)).toEqual([['arden', 'male', 0], ['marsh', 'female', 0], ['man-0', 'male', 9]]);
        expect(questions(b)).toEqual([['man-0', 'arden'], ['man-0', 'marsh']]);
        return b;
      };

      it('a woman "Pell" gets her own entry with questions, and four more analyses add nothing', async () => {
        const b = await open();
        for (let i = 1; i <= 5; i++) {
          const rows = [pell(`man-${i}`, 'male'), pell(`woman-${i}`, 'female')];
          await analyse(b, ...(i % 2 ? rows : rows.reverse()));
          expect(lines(b)).toEqual([
            ['arden', 'male', 0], ['marsh', 'female', 0], ['man-0', 'male', i % 2 ? 5 : 4], ['woman-1', 'female', i % 2 ? 4 : 5],
          ]);
          expect(questions(b).slice(2)).toEqual([['woman-1', 'arden'], ['woman-1', 'man-0'], ['woman-1', 'marsh']]);
        }
      });

      it('two women "Pell" in every analysis: one entry for both, and then no more', async () => {
        const b = await open();
        for (let i = 1; i <= 5; i++) {
          await analyse(b, pell(`w-${i}a`, 'female'), pell(`m-${i}`, 'male'), pell(`w-${i}b`, 'female'));
          expect(lines(b).slice(2)).toEqual([['man-0', 'male', 3], ['w-1a', 'female', 6]]);
          expect(questions(b)).toHaveLength(5);
        }
      });

      it('a woman "Pell" who was turned away from a man "Pell Arden": a later man "Pell" does not get her entry', async () => {
        const b = cast(entry('pell-1', 'male', 'v1'), entry('pell-2', 'male', 'v2'));
        await analyse(b, found('man-0', 'male'));
        await analyse(b, pell('woman-1', 'female'));
        for (let i = 2; i <= 5; i++) {
          await analyse(b, pell(`man-${i}`, 'male'), pell(`woman-${i}`, 'female'));
          expect(lines(b)).toEqual([
            ['pell-1', 'male', 0], ['pell-2', 'male', 0], ['man-0', 'male', 0], ['woman-1', 'female', 4], ['man-2', 'male', 5],
          ]);
          expect(questions(b)).toHaveLength(3 + 3 + 4);
        }
      });

      it('"not the same person" to both questions: none is open, so the entry takes the woman too and nobody is asked again', async () => {
        const b = await open();
        for (const targetId of ['arden', 'marsh']) {
          const res = await request(mkApp()).post(`/api/books/${b.bookId}/cast/merge-suggestions/dismiss`).send({ sourceId: 'man-0', targetId });
          expect(res.status).toBe(200);
        }
        for (let i = 1; i <= 3; i++) {
          await analyse(b, pell(`woman-${i}`, 'female'));
          expect(lines(b).slice(2)).toEqual([['man-0', 'male', 9]]);
          expect(questions(b)).toEqual([]);
        }
      });

      /* Two women turned away by the same man, who share one new entry: each has questions of her own. */
      describe.each([['the full name first', 0], ['the short name first', 1]])('a woman "Pell Arden" and a woman "Pell", %s', (_label, second) => {
        const women = (i: number) => {
          const ids = [`w${i}-1`, `w${i}-2`];
          return [found(ids[second], 'female'), pell(ids[1 - second], 'female')];
        };
        const fourMore = async (b: HarnessBook, man: string) => {
          for (let i = 1; i <= 4; i++) {
            await analyse(b, ...women(i));
            expect(entries(b).map((e) => e[0])).toEqual(['king', 'moor', man, 'w1-1']);
            expect(entries(b)[3][3]).toBe(9);
            expect(questions(b).sort()).toEqual(
              [[man, 'king'], [man, 'moor'], ['w1-1', 'king'], ['w1-1', man], ['w1-1', 'moor']].sort(),
            );
          }
        };
        const disk = () => cast({ ...entry('king', 'female', 'v1'), name: 'Pell King' }, { ...entry('moor', 'male', 'v2'), name: 'Pell Moor' });

        it('a man was found under both names: one entry with every question, and then no more', async () => {
          const b = disk();
          await analyse(b, found('a1', 'male'), pell('a2', 'male'));
          expect(questions(b)).toHaveLength(2);
          await fourMore(b, 'a1');
        });

        it('the user renamed the man from "Pell" to "Pell Arden": the same', async () => {
          const b = disk();
          await analyse(b, pell('a1', 'male'));
          const renamed = readCast(b.bookDir).map((c) => (c.id === 'a1' ? { ...c, name: 'Pell Arden' } : c));
          expect((await putCast(mkApp(), b.bookId, renamed)).status).toBe(200);
          await fourMore(b, 'a1');
        });
      });

      it('without a question one entry stays one, whatever gender each analysis finds', async () => {
        const b = cast({ ...entry('pell', 'male', 'v1'), name: 'Pell' });
        for (const [i, gender] of ['female', 'male', 'neutral', 'female', 'female', 'male'].entries()) {
          await analyse(b, pell(`x-${i}`, gender));
          expect(entries(b)).toEqual([['pell', 'male', 'v1', 9]]);
          expect(questions(b)).toEqual([]);
        }
      });

      it('one chapter analysed again, in which "Pell" is now a woman', async () => {
        const b = await open();
        for (const id of ['woman-1', 'woman-2']) {
          await run(b.manuscriptId, b.bookDir, 'subset', undefined, {
            seedCache: false,
            chapters: [2],
            phase0: { ...phase0([]), runStage1Chapter: async () => ({ characters: [NARR, pell(id, 'female')] }) },
            phase1: phase1Script(() => [0, 1, 2].map(() => given(b, id))),
          });
          expect(lines(b).slice(2)).toEqual([['man-0', 'male', 6], ['woman-1', 'female', 3]]);
        }
      });

      it('a stopped run, then its retry', async () => {
        const b = await open();
        const rows = [pell('man-1', 'male'), pell('woman-1', 'female')];
        setPhase1Hook(abortAtFirstPhase1());
        await analyse(b, ...rows);
        setPhase1Hook(undefined as never);
        await runSubsetRetry(b, { roster: [NARR, ...rows], speakerId: [] }, inTurn(b, rows));
        expect(lines(b).slice(2)).toEqual([['man-0', 'male', 5], ['woman-1', 'female', 4]]);
        expect(questions(b)).toHaveLength(5);
      });
    });
  });
});

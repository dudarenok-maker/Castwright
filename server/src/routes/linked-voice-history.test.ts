/* Plan 317, "History": rows 1, 10, 23, 24 and 28 on books that were already re-voiced, unlinked
   or linked again, and the removed and the moved link, all through the real routes. "Plays" is the
   bytes of the file a render would read. The expected letters are written by hand from the plan. */
import {
  setupOwnVoiceApp,
  writeBook,
  writePt,
  row,
  designed,
  post,
  readRow,
  readRows,
  readPt,
  bookId,
  bookDir,
  stateOf,
  libraryEntry,
  libSlot,
  app,
  QWEN_KEY,
  fetchMock,
  okAudio,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

setupOwnVoiceApp();

const ZERO = 'Book Zero';
const ONE = 'Book One';
const TWO = 'Book Two';
const THREE = 'Book Three';
const FOUR = 'Book Four';
const FIVE = 'Book Five';
const SIX = 'Book Six';

const P = { engine: 'kokoro', name: 'bm_george' };

beforeEach(() => {
  writePt('qwen-a-uuid', 'A-VOICE');
  writePt('qwen-b-uuid', 'B-VOICE');
  writePt('qwen-e-uuid', 'E-VOICE');
});

const slot = (uuid: string) => ({ name: `qwen-${uuid}` });
const linkTo = (title: string, characterId = 'wren') => ({
  matchedFrom: { bookId: bookId(title), characterId, bookTitle: title, confidence: 1 },
});

/** A row linked to `title` whose stored values are all lent: a copy of `values`. */
const lentCopy = (title: string, values: Row, extra: Row = {}): Row =>
  row('wren', {
    name: 'Wren',
    ...structuredClone(values),
    ...linkTo(title),
    linkedVoice: {
      from: { bookId: bookId(title), characterId: 'wren' },
      ...(values.voiceUuid ? { voiceUuid: values.voiceUuid } : {}),
      ttsEngine: values.ttsEngine,
      voiceStyle: values.voiceStyle ?? 'a bright voice',
      slots: structuredClone(values.overrideTtsVoices),
    },
    ...extra,
  });

async function rendered(title: string, id: string): Promise<Row> {
  const { castAsRendered } = await import('../tts/cast-as-rendered.js');
  return (await castAsRendered(readRows(title) as never)).find((r) => r.id === id) as Row;
}

/** What a render of the row plays: the bytes of a Qwen file, or a ready-made voice's name. */
async function plays(title: string, id = 'wren'): Promise<string> {
  const { qwenStorageKey } = await import('../tts/voice-mapping.js');
  const r = await rendered(title, id);
  const engine = r.ttsEngine ?? 'qwen';
  const held = r.overrideTtsVoices?.[engine];
  if (!held?.name) return 'none';
  if (engine !== 'qwen') return held.name;
  return readPt(held.libraryUuid ? `qwen-${held.libraryUuid}` : qwenStorageKey(r as never, r.id));
}

/** The engines whose stored value on the row came through her link. */
async function lentSlots(title: string, id = 'wren'): Promise<string[]> {
  const { lentOf } = await import('../workspace/linked-voice.js');
  return [...lentOf(readRow(title, id) as never).slots].sort();
}

const saveCast = async (title: string, characters: Row[] = readRows(title)) => {
  const res = await request(app)
    .put(`/api/books/${bookId(title)}/state`)
    .send({ slice: 'cast', patch: { characters } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

const confirm = async (title: string) => {
  const res = await request(app)
    .put(`/api/books/${bookId(title)}/state`)
    .send({ slice: 'state', patch: { castConfirmed: true } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

const link = async (title: string, id: string, target: string, targetId: string) => {
  const res = await post(title, 'link-prior', {
    confirmLastVoice: true,
    sourceCharacterId: id,
    targetBookId: bookId(target),
    targetCharacterId: targetId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

const override = (id: string, body: Row) =>
  request(app)
    .put(`/api/voices/${id}/override`)
    .send({ confirmLastVoice: true, ...body });

const ok = async (res: request.Test) => {
  const answer = await res;
  expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
  return answer;
};

/** The fake engine writes `bytes` for every voice it is asked for from now on. */
const engineWrites = (bytes: string) =>
  fetchMock.mockImplementation(async (_url: unknown, init?: { body?: unknown }) => {
    const name = /"(?:voiceId|voice_id|name)":"(qwen-[^"]+)"/.exec(String(init?.body ?? ''))?.[1];
    if (name) writePt(name, bytes);
    return okAudio();
  });

const designInPlace = async (title: string, id: string, bytes: string) => {
  engineWrites(bytes);
  await ok(
    post(title, `${id}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      persona: readRow(title, id).voiceStyle ?? 'a bright voice',
    }),
  );
};

/* Design, Keep and the drawer's Save on one row. */
async function designAndSave(title: string, id: string, bytes: string) {
  engineWrites(bytes);
  const before = readRow(title, id);
  const preview = await ok(
    post(title, `${id}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      persona: 'a bright voice',
      preview: true,
    }),
  );
  const kept = await ok(
    post(title, `${id}/promote-voice`, {
      previewVoiceId: preview.body.voiceId,
      sampleVoiceId: id,
      modelKey: QWEN_KEY,
    }),
  );
  const was = before.overrideTtsVoices?.qwen;
  await ok(
    override(readRow(title, id).voiceId ?? id, {
      override: { engine: 'qwen', name: kept.body.voiceId },
      scope: 'series',
      bookId: bookId(title),
      characterId: id,
      voiceBefore: was ? { voiceUuid: before.voiceUuid, libraryUuid: was.libraryUuid } : null,
    }),
  );
}

/* ---- The 25 cases: rows 1, 10, 23, 24 and 28, each after each of five earlier actions. ----

   Book One holds the Wren she follows (on K = A), Two holds Bob (B), Three holds X, Four holds Y,
   who follows X, and Six holds Zed, on the same file as K with no link. */

const HIS = (extra: Row = {}): Row => ({
  voiceUuid: 'a-uuid',
  ttsEngine: 'qwen',
  voiceStyle: 'wren persona',
  overrideTtsVoices: { qwen: slot('a-uuid'), kokoro: { name: 'af_wren' } },
  ...extra,
});

interface RowSpec {
  x: () => Row;
  y: () => Row;
  bob: () => Row;
  yUnconfirmed?: true;
  /** What X is after the link to Bob. */
  after: { persona: string; kokoro?: string };
}

const lentX = () => lentCopy(ONE, HIS());
const lentY = () => lentCopy(THREE, HIS());
const plainBob = () => designed('bob', 'b-uuid', { name: 'Bob', voiceStyle: 'bob persona' });

const ROWS: Record<string, RowSpec> = {
  'row 1': {
    x: lentX,
    y: lentY,
    bob: () =>
      designed('bob', 'b-uuid', {
        name: 'Bob',
        voiceStyle: 'bob persona',
        overrideTtsVoices: { qwen: slot('b-uuid'), kokoro: { name: 'am_bob' } },
      }),
    after: { persona: 'bob persona', kokoro: 'am_bob' },
  },
  'row 10': {
    x: () => row('wren', { name: 'Wren', ...HIS(), ...linkTo(ONE) }),
    y: lentY,
    bob: plainBob,
    after: { persona: 'bob persona' },
  },
  'row 23': { x: lentX, y: lentY, bob: plainBob, after: { persona: 'bob persona' } },
  'row 24': {
    x: lentX,
    y: () => row('wren', { name: 'Wren', ...HIS(), ...linkTo(THREE) }),
    bob: plainBob,
    after: { persona: 'bob persona' },
  },
  'row 28': { x: lentX, y: lentY, bob: plainBob, yUnconfirmed: true, after: { persona: 'bob persona' } },
};

interface History {
  /** Done before the row's action. */
  before?: () => Promise<void>;
  /** Done after it. */
  after?: (pages: Record<string, Row[]>) => Promise<void>;
}

const HISTORIES: Record<string, History> = {
  '(a) a series rebaseline': {
    before: async () => {
      await ok(
        post(THREE, 'wren/voice-override-linked', {
          confirmLastVoice: true,
          override: { engine: 'qwen', name: 'qwen-a-uuid' },
        }),
      );
    },
  },
  '(b) "Don\'t reuse" and linking again': {
    before: async () => {
      await ok(post(THREE, 'wren/decline-voice-link', { fromBookId: bookId(ONE) }));
      await link(THREE, 'wren', ONE, 'wren');
    },
  },
  '(c) a cast save from a page loaded before the change': {
    /* The page's rows as they were: no `linkedVoice`, and the old values. */
    after: async (pages) => {
      for (const [title, rows] of Object.entries(pages)) await saveCast(title, rows);
    },
  },
  '(d) a design of X in place': {
    before: () => designInPlace(THREE, 'wren', 'D-VOICE'),
  },
  '(e) "Only this book" on X, then X back on K': {
    before: async () => {
      const body = { override: P, scope: 'book', bookId: bookId(THREE) };
      const asked = await override('wren', body);
      expect(asked.status, JSON.stringify(asked.body)).toBe(409);
      expect(asked.body.needs).toEqual(['series']);
      await ok(override('wren', { ...body, series: 'book' }));
      expect(await plays(THREE)).toBe(P.name);
      await ok(
        override('wren', {
          override: null,
          scope: 'book',
          bookId: bookId(THREE),
          characterId: 'wren',
        }),
      );
    },
  },
};

interface Expected {
  x: string;
  y: string;
  yLent: boolean;
  /** What Y plays once her cast is confirmed (row 28). */
  confirmed?: string;
  reason: string;
}

const follows = (reason: string): Expected => ({ x: 'B-VOICE', y: 'B-VOICE', yLent: true, reason });
const waits = (k: string, reason: string): Expected => ({
  x: 'B-VOICE',
  y: k,
  yLent: true,
  confirmed: 'B-VOICE',
  reason,
});
const kept: Expected = {
  x: 'B-VOICE',
  y: 'A-VOICE',
  yLent: false,
  reason: '"Only this book" made K her own (decision 2), so X’s link does not move her',
};
const keptUnconfirmed: Expected = { ...kept, confirmed: 'A-VOICE' };

/* X is lent B in every case: a hand link takes the new voice completely (decision 1). */
const CASES: [row: string, history: string, expected: Expected][] = [
  ['row 1', 'a', follows('the rebaseline leaves every value lent, so X and Y take Bob’s')],
  ['row 10', 'a', follows('the rebaseline writes X and Wren, so hers is lent')],
  ['row 23', 'a', follows('Y is lent after the rebaseline and follows')],
  ['row 24', 'a', follows('Y is written with her lender, so lent, and follows')],
  ['row 28', 'a', waits('A-VOICE', 'an unconfirmed book takes the voice only at the confirm')],
  ['row 1', 'b', follows('linked back she is lent again, K (18) and the recorded Kokoro (19)')],
  ['row 10', 'b', follows('the same: the copy counts as lent once she is linked back')],
  ['row 23', 'b', follows('Y went with X and comes back with her')],
  ['row 24', 'b', follows('Y on the identical file goes and comes back with X')],
  ['row 28', 'b', waits('A-VOICE', 'linked back she is on K; unconfirmed, she waits')],
  ['row 1', 'c', follows('a hand link is not undone by an old page (`byHand`)')],
  ['row 10', 'c', follows('the same; the mark comes from disk, not from the page')],
  ['row 23', 'c', follows('Y’s old page changes nothing')],
  ['row 24', 'c', follows('Y’s old page changes nothing')],
  ['row 28', 'c', waits('A-VOICE', 'Y’s old page changes nothing before the confirm')],
  ['row 1', 'd', follows('a design of a lent voice changes the shared file; all stay lent')],
  ['row 10', 'd', follows('the same on the identical file')],
  ['row 23', 'd', follows('Y follows the link after the design')],
  ['row 24', 'd', follows('Y on the identical file is still lent after the design')],
  ['row 28', 'd', waits('D-VOICE', 'one file: she hears the design at once (row 31), B at confirm')],
  ['row 1', 'e', kept],
  ['row 10', 'e', kept],
  ['row 23', 'e', kept],
  ['row 24', 'e', kept],
  ['row 28', 'e', keptUnconfirmed],
];

describe('rows 1, 10, 23, 24 and 28 in books with a history', () => {
  it.each(CASES)('%s after (%s)', async (name, letter, expected) => {
    const spec = ROWS[name];
    const history = Object.entries(HISTORIES).find(([h]) => h.startsWith(`(${letter})`))![1];
    writeBook(ONE, 1, [row('wren', { name: 'Wren', ...HIS() })]);
    writeBook(TWO, 2, [spec.bob()]);
    writeBook(THREE, 3, [spec.x()]);
    writeBook(FOUR, 4, [spec.y()]);
    writeBook(SIX, 6, [designed('zed', 'a-uuid', { name: 'Zed' })]);
    if (spec.yUnconfirmed) stateOf(FOUR, { castConfirmed: false });

    await history.before?.();
    const pages = Object.fromEntries(
      [THREE, FOUR].map((title) => [
        title,
        readRows(title).map((r) => {
          const next = { ...r };
          delete next.linkedVoice;
          return next;
        }),
      ]),
    );
    await link(THREE, 'wren', TWO, 'bob');
    await history.after?.(pages);

    const check = async (when: string, zed: string) => {
      expect(await plays(THREE), `X ${when}`).toBe(expected.x);
      expect(await plays(FOUR), `Y ${when}`).toBe(expected.y);
      expect(await plays(SIX, 'zed'), `Z ${when}`).toBe(zed);
      const x = readRow(THREE, 'wren');
      expect(await lentSlots(THREE), `X lent ${when}`).toContain('qwen');
      expect(x.overrideTtsVoices.kokoro?.name, `X Kokoro ${when}`).toBe(spec.after.kokoro);
      if (spec.after.kokoro) expect(await lentSlots(THREE)).toEqual(['kokoro', 'qwen']);
      /* (b): the link back marks no persona, and "Don't reuse" records none: it is hers. */
      expect(x.voiceStyle, `X persona ${when}`).toBe(
        letter === 'b' ? 'wren persona' : spec.after.persona,
      );
      if (expected.yLent) expect(await lentSlots(FOUR), `Y lent ${when}`).toContain('qwen');
      else {
        expect(await lentSlots(FOUR), `Y own ${when}`).toEqual([]);
        expect(readRow(FOUR, 'wren').ownVoiceId, `Y mark ${when}`).toBe('wren');
      }
    };

    /* Zed shares K with no link at all, so X's design of K in (d) reaches Zed too, as on main
       (#6585, out of the plan's scope). */
    await check('after the action', letter === 'd' ? 'D-VOICE' : 'A-VOICE');
    await designInPlace(SIX, 'zed', 'Z-NEW');
    await check('after a design of Z', 'Z-NEW');
    for (const title of [ONE, TWO, THREE, FOUR, SIX]) await saveCast(title);
    await check('after the saves', 'Z-NEW');
    if (expected.confirmed) {
      await confirm(FOUR);
      expect(await plays(FOUR), 'Y after the confirm').toBe(expected.confirmed);
    }
  });
});

/* ---- A removed link (decision 12) and a moved one (decision 15). ----

   "He" is the Wren in One, "she" the Wren in Three, with the same name and id. Y follows her and
   Y2 follows Y. K is a designed voice, a My voice, or a Kokoro voice whose link also filled her
   Qwen slot. */

interface Kind {
  his: () => Row;
  sound: string;
}
const KINDS: Record<string, Kind> = {
  'a designed voice': {
    his: () => ({ voiceUuid: 'a-uuid', ttsEngine: 'qwen', overrideTtsVoices: { qwen: slot('a-uuid') } }),
    sound: 'A-VOICE',
  },
  'a My voice': {
    his: () => structuredClone(libSlot),
    sound: 'LIB-VOICE',
  },
  'a Kokoro voice': {
    his: () => ({
      voiceUuid: 'a-uuid',
      ttsEngine: 'kokoro',
      overrideTtsVoices: { qwen: slot('a-uuid'), kokoro: { name: 'af_heart' } },
    }),
    sound: 'af_heart',
  },
};

const FOLLOWERS = [
  ['alone', false],
  ['with followers', true],
] as const;

async function family(kind: Kind, followers: boolean, bob: Row) {
  writePt('qwen-lib-1', 'LIB-VOICE');
  await libraryEntry();
  writeBook(ZERO, 0, [designed('elder', 'e-uuid', { name: 'Elder' })]);
  writeBook(ONE, 1, [row('wren', { name: 'Wren', voiceStyle: 'a bright voice', ...kind.his() })]);
  writeBook(TWO, 2, [bob]);
  writeBook(THREE, 3, [lentCopy(ONE, kind.his())]);
  if (followers) {
    writeBook(FOUR, 4, [lentCopy(THREE, kind.his())]);
    writeBook(FIVE, 5, [lentCopy(FOUR, kind.his())]);
  }
}

/** The analysis' own two steps: the run start, then the link pass. */
async function analyse(title: string) {
  const { judgeStaleLinks } = await import('./analysis.js');
  const { materialisePriorAtRunStart } = await import('../workspace/analysis-cast-io.js');
  const staleLinkKeys = await judgeStaleLinks(bookId(title), readRows(title) as never);
  await materialisePriorAtRunStart({
    bookDir: bookDir(title),
    bookId: bookId(title),
    staleLinkKeys,
    runOwnedIds: new Set(),
    ledger: {},
  });
  const { linkSeriesReuseAtAnalysis } = await import('../workspace/series-reuse-link.js');
  const rows = readRows(title);
  await linkSeriesReuseAtAnalysis(bookId(title), rows as never);
  writeFileSync(
    join(bookDir(title), '.audiobook', 'cast.json'),
    JSON.stringify({ characters: rows }),
  );
}

/** Her book is analysed while his is the later one, which takes the link away. */
async function removeLink() {
  stateOf(ONE, { seriesPosition: 9 });
  await analyse(THREE);
  stateOf(ONE, { seriesPosition: 1 });
  expect(readRow(THREE, 'wren').matchedFrom).toBeUndefined();
}

/** She plays `sound` as her own, and her row still carries what protects it. */
async function expectHers(
  when: string,
  sound: string,
  followers: boolean,
  linkedTo?: { title: string; id: string },
) {
  expect(await plays(THREE), `her bytes ${when}`).toBe(sound);
  const her = readRow(THREE, 'wren');
  if (linkedTo) {
    expect(her.matchedFrom?.bookId, `her link ${when}`).toBe(bookId(linkedTo.title));
    expect(her.matchedFrom?.characterId, `her link ${when}`).toBe(linkedTo.id);
    expect(her.linkedVoice?.from?.characterId, `her mark ${when}`).toBe(linkedTo.id);
    expect(await lentSlots(THREE), `nothing of hers is lent ${when}`).toEqual([]);
  } else {
    expect(her.matchedFrom, `no link ${when}`).toBeUndefined();
    expect(her.linkedVoice, `no mark of a link ${when}`).toBeUndefined();
    expect(her.ownVoiceId, `her own-voice mark ${when}`).toBe('wren');
    expect(her.voiceId, `her voice id ${when}`).toBe('wren');
  }
  const qwen = her.overrideTtsVoices?.qwen;
  if (sound === 'LIB-VOICE') {
    expect(qwen?.libraryUuid, `her slot ${when}`).toBe('lib-1');
    expect(her.voiceUuid, `no foreign uuid ${when}`).toBeUndefined();
  } else {
    expect(qwen?.name, `her slot ${when}`).toBe(`qwen-${her.voiceUuid}`);
    expect(readPt(qwen.name), `no foreign uuid ${when}`).toBe(
      sound === 'af_heart' ? 'A-VOICE' : sound,
    );
  }
  if (sound === 'af_heart') {
    expect(her.overrideTtsVoices.kokoro?.name, `her Kokoro slot ${when}`).toBe('af_heart');
  }
  if (followers) {
    expect(await plays(FOUR), `Y ${when}`).toBe(sound);
    expect(await plays(FIVE), `Y2 ${when}`).toBe(sound);
  }
}

const him = async () => ({ row: readRow(ONE, 'wren'), sound: await plays(ONE) });

/* As the page sends them: for one row when he is linked, by voice id when he is not. */
const onHim = (value: Row | null) =>
  ok(
    override('wren', {
      override: value,
      bookId: bookId(ONE),
      characterId: 'wren',
      ...(readRow(ONE, 'wren').matchedFrom ? { scope: 'book', series: 'book' } : {}),
    }),
  );
const pickOnHim = () => onHim(P);
const autoOnHim = () => onHim(null);
const autoOnHer = () =>
  ok(
    override('wren', {
      override: null,
      scope: 'book',
      bookId: bookId(THREE),
      characterId: 'wren',
    }),
  );

/** A design and its Save, a Kokoro pick and an Auto, all on him; `after` runs after each. */
async function actOnHim(bytes: string, after: (when: string) => Promise<void>) {
  await designAndSave(ONE, 'wren', bytes);
  expect(await plays(ONE)).toBe(bytes);
  await after('after his design');
  await pickOnHim();
  expect(await plays(ONE)).toBe(P.name);
  await after('after a pick on him');
  await autoOnHim();
  await after('after an Auto on him');
}

describe.each(Object.entries(KINDS))('K is %s', (_kind, kind) => {
  const voicedBob = () => designed('bob', 'b-uuid', { name: 'Bob' });

  describe.each(FOLLOWERS)('she is %s', (_f, followers) => {
    it('removed link: a hand link to Bob leaves K hers, then Auto takes Bob’s, lent', async () => {
      await family(kind, followers, voicedBob());
      await removeLink();
      await expectHers('after the analysis', kind.sound, followers);
      const before = await him();

      await link(THREE, 'wren', TWO, 'bob');
      await expectHers('after the hand link', kind.sound, followers, { title: TWO, id: 'bob' });

      await autoOnHer();
      expect(await plays(THREE)).toBe('B-VOICE');
      expect(await lentSlots(THREE)).toContain('qwen');
      expect(readRow(THREE, 'wren').linkedVoice.from.characterId).toBe('bob');
      expect(readRow(THREE, 'wren').voiceUuid).toBe('b-uuid');
      if (followers) {
        expect(await plays(FOUR)).toBe('B-VOICE');
        expect(await plays(FIVE)).toBe('B-VOICE');
      }
      expect(await him()).toEqual(before);
    });

    describe.each([
      ['without a new link', undefined],
      ['linked to a Bob without a voice', { title: TWO, id: 'bob' }],
    ])('removed link, %s', (_l, linkedTo) => {
      const start = async () => {
        await family(kind, followers, row('bob', { name: 'Bob' }));
        await removeLink();
        if (linkedTo) await link(THREE, 'wren', TWO, 'bob');
        await expectHers('at the start', kind.sound, followers, linkedTo);
      };
      const wholeAnalysis = async (sound: string) => {
        await analyse(THREE);
        await expectHers('after a whole analysis', sound, followers, linkedTo);
      };

      it('his design, pick and Auto leave her K', async () => {
        await start();
        await actOnHim('HIS-VOICE', (when) => expectHers(when, kind.sound, followers, linkedTo));
        await wholeAnalysis(kind.sound);
      });

      it('after a design of her, the same three leave her new voice, and hers leaves him', async () => {
        await start();
        const before = await him();

        await designAndSave(THREE, 'wren', 'HER-VOICE');

        await expectHers('after her design', 'HER-VOICE', followers, linkedTo);
        expect(await him(), 'he is unchanged by her design').toEqual(before);
        await actOnHim('HIS-VOICE', (when) => expectHers(when, 'HER-VOICE', followers, linkedTo));
        await designAndSave(ONE, 'wren', 'HIS-SECOND');
        await expectHers('after a second design of his', 'HER-VOICE', followers, linkedTo);
        await wholeAnalysis('HER-VOICE');
      });

      it.runIf(followers)('a design of Y changes the three of them and not him', async () => {
        await start();
        const before = await him();

        await designAndSave(FOUR, 'wren', 'Y-VOICE');

        expect([await plays(THREE), await plays(FOUR), await plays(FIVE)]).toEqual([
          'Y-VOICE',
          'Y-VOICE',
          'Y-VOICE',
        ]);
        expect(await him()).toEqual(before);
      });
    });

    it.runIf(followers)('moved link: a design of Y changes the three of them and not him', async () => {
      await family(kind, followers, voicedBob());
      await saveCast(
        THREE,
        readRows(THREE).map((r) => ({
          ...r,
          voiceId: 'bob',
          matchedFrom: { bookId: bookId(TWO), characterId: 'bob', bookTitle: TWO, confidence: 0.9 },
        })),
      );
      const before = await him();
      const bob = readRow(TWO, 'bob');

      await designAndSave(FOUR, 'wren', 'Y-VOICE');

      expect(await him()).toEqual(before);
      expect(readRow(TWO, 'bob')).toEqual(bob);
      expect([await plays(THREE), await plays(FOUR), await plays(FIVE)]).toEqual([
        'Y-VOICE',
        'Y-VOICE',
        'Y-VOICE',
      ]);
    });

    it('moved link: nothing done to him changes her; a hand link keeps K, Auto takes Zed’s', async () => {
      await family(kind, followers, voicedBob());
      writeBook(SIX, 6, [designed('zed', 'e-uuid', { name: 'Zed' })]);
      /* The page's save after an automatic match: only the link differs. */
      await saveCast(
        THREE,
        readRows(THREE).map((r) => ({
          ...r,
          voiceId: 'bob',
          matchedFrom: {
            bookId: bookId(TWO),
            characterId: 'bob',
            bookTitle: TWO,
            confidence: 0.9,
          },
        })),
      );
      const bob = { title: TWO, id: 'bob' };
      await expectHers('after the match', kind.sound, followers, bob);

      await link(ONE, 'wren', ZERO, 'elder');
      await expectHers('after his relink', kind.sound, followers, bob);
      await actOnHim('HIS-VOICE', (when) => expectHers(when, kind.sound, followers, bob));

      /* Zed stands in a later book; a hand link takes any book of the series. */
      const six = { title: SIX, id: 'zed' };
      await link(THREE, 'wren', SIX, 'zed');
      await expectHers('after the hand link to Zed', kind.sound, followers, six);
      await autoOnHer();
      expect(await plays(THREE)).toBe('E-VOICE');
      expect(await lentSlots(THREE)).toContain('qwen');
      if (followers) {
        expect(await plays(FOUR)).toBe('E-VOICE');
        expect(await plays(FIVE)).toBe('E-VOICE');
      }
    });
  });
});

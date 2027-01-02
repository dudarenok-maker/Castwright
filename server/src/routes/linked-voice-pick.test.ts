/* Plan 317, Auto on a linked character and on the character others follow, through the real
   routes. "Plays" is the bytes of the file a render would read (a ready-made voice by its name).
   The expected letters are written by hand from the plan. */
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
  stateOf,
  libraryEntry,
  libSlot,
  app,
  QWEN_KEY,
  bookDir,
  fetchMock,
  okAudio,
  lockFault,
  writeEntry,
  renameFault,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

setupOwnVoiceApp();

const ONE = 'Book One';
const TWO = 'Book Two';
const THREE = 'Book Three';
const FOUR = 'Book Four';

beforeEach(() => {
  writePt('qwen-a-uuid', 'A-VOICE');
  writePt('qwen-b-uuid', 'B-VOICE');
  writePt('qwen-t-uuid', 'T-VOICE');
  writePt('qwen-z-uuid', 'Z-VOICE');
});

const slot = (uuid: string) => ({ name: `qwen-${uuid}` });
const linkTo = (title: string, characterId = 'wren') => ({
  matchedFrom: { bookId: bookId(title), characterId, bookTitle: title, confidence: 1 },
});
const markOf = (title: string, characterId: string, uuid?: string, extra: Row = {}) => ({
  linkedVoice: {
    from: { bookId: bookId(title), characterId },
    ...(uuid ? { voiceUuid: uuid, ttsEngine: 'qwen', slots: { qwen: slot(uuid) } } : {}),
    ...extra,
  },
});
/** A row linked to `title`, every voice value of hers lent: the file `uuid`. */
const lent = (id: string, title: string, sourceId: string, uuid: string, extra: Row = {}) =>
  designed(id, uuid, {
    name: 'Wren',
    ...linkTo(title, sourceId),
    ...markOf(title, sourceId, uuid),
    ...extra,
  });

const auto = async (id: string, body: Row) => {
  const res = await request(app)
    .put(`/api/voices/${id}/override`)
    .send({ confirmLastVoice: true, override: null, ...body });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res;
};
const autoRow = (title: string, id = 'wren') =>
  auto(id, { scope: 'book', bookId: bookId(title), characterId: id });
/** By voice id over every confirmed book, started at the row `id` of `title`. */
const autoById = (voiceId: string, title: string, id = voiceId) =>
  auto(voiceId, { bookId: bookId(title), characterId: id });

/** What a render of the book plays for the row. */
async function plays(title: string, id = 'wren'): Promise<string> {
  const { castAsRendered } = await import('../tts/cast-as-rendered.js');
  const { createWorkspaceCastLoader } = await import('../tts/hydrate-reused-voice-workspace.js');
  const { qwenStorageKey } = await import('../tts/voice-mapping.js');
  const [shown] = await castAsRendered(
    [readRow(title, id) as never],
    createWorkspaceCastLoader(),
  );
  const s = shown as Row;
  const engine = s.ttsEngine ?? 'qwen';
  const held = s.overrideTtsVoices?.[engine];
  if (!held?.name) return 'none';
  if (engine !== 'qwen') return held.name;
  /* A My voice is read from its entry's own file. */
  return readPt(held.libraryUuid ? `qwen-${held.libraryUuid}` : qwenStorageKey(s as never, s.id));
}

const castBytes = (title: string) => JSON.stringify(readRows(title));

const confirm = async (title: string) => {
  const res = await request(app)
    .put(`/api/books/${bookId(title)}/state`)
    .send({ slice: 'state', patch: { castConfirmed: true } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

const design = async (title: string, id: string) => {
  const res = await post(title, `${id}/design-voice`, {
    modelKey: QWEN_KEY,
    sampleVoiceId: id,
    persona: 'a bright voice',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

/* ---- Row 20 (and the Auto part of row 22): Auto on a linked character. ---- */

describe.each([
  ['with Bob’s voice id (row 19)', 'bob', 'bob'],
  ['with the same id in every book (row 22)', 'wren', 'wren'],
])('Auto on a linked character with a voice of her own, %s', (_name, bobId, linkId) => {
  beforeEach(() => {
    writeBook(ONE, 1, [designed('zed', 'z-uuid', { name: 'Zed', voiceId: linkId })]);
    writeBook(TWO, 2, [designed(bobId, 'b-uuid', { name: 'Bob', voiceId: linkId })]);
    writeBook(THREE, 3, [
      designed('wren', 't-uuid', {
        name: 'Wren',
        voiceId: linkId,
        voiceStyle: 'her persona',
        ...linkTo(TWO, bobId),
        ...markOf(TWO, bobId),
      }),
    ]);
    writeBook(FOUR, 4, [lent('wren', THREE, 'wren', 't-uuid', { voiceId: linkId })]);
  });

  it('row 20: she takes B, lent, and her follower plays B', async () => {
    const bobBefore = castBytes(TWO);
    const zedBefore = castBytes(ONE);
    expect(await plays(THREE)).toBe('T-VOICE');

    const res = await autoRow(THREE);

    expect(await plays(THREE)).toBe('B-VOICE');
    expect(await plays(FOUR)).toBe('B-VOICE');
    const wren = readRow(THREE, 'wren');
    expect(wren.linkedVoice.slots.qwen).toEqual(slot('b-uuid'));
    expect(wren.voiceStyle).toBe('her persona');
    expect(castBytes(TWO)).toBe(bobBefore);
    expect(castBytes(ONE)).toBe(zedBefore);
    expect(res.body.followers.moved.map((f: Row) => f.bookId)).toEqual([bookId(FOUR)]);
  });

  it('with no voice on Bob she has none', async () => {
    writeBook(TWO, 2, [row(bobId, { name: 'Bob', voiceId: linkId })]);

    await autoRow(THREE);

    expect(await plays(THREE)).toBe('none');
    expect(await plays(FOUR)).toBe('none');
    expect(readRow(THREE, 'wren').overrideTtsVoices?.qwen).toBeUndefined();
    expect(readRow(THREE, 'wren').voiceUuid).toBeUndefined();
  });
});

/* ---- Rows 23 to 27: Auto on X by voice id, the same id in every book. ---- */

const KOKORO_Y = (marked: boolean): Row =>
  lent('wren', ONE, 'wren', 'a-uuid', {
    ttsEngine: 'kokoro',
    overrideTtsVoices: { qwen: slot('a-uuid'), kokoro: { name: 'af_mine' } },
    ...(marked ? {} : { linkedVoice: undefined }),
  });
const DESIGNED_Y = (marked: boolean): Row =>
  designed('wren', 't-uuid', {
    name: 'Wren',
    ...linkTo(ONE),
    ...(marked ? markOf(ONE, 'wren') : {}),
  });

describe.each([
  ['scope book', () => autoRow(ONE)],
  ['by voice id', () => autoById('wren', ONE)],
])('Auto on the character she follows (%s)', (_name, run) => {
  const xOnA = () => writeBook(ONE, 1, [designed('wren', 'a-uuid', { name: 'Wren' })]);

  it.each([
    ['row 23: lent', () => lent('wren', ONE, 'wren', 'a-uuid'), 'none'],
    ['row 24: no mark, on K', () => designed('wren', 'a-uuid', { name: 'Wren', ...linkTo(ONE) }), 'none'],
    ['row 25: nothing stored', () => row('wren', { name: 'Wren', ...linkTo(ONE) }), 'none'],
    ['row 27: locked', () => lent('wren', ONE, 'wren', 'a-uuid', { voiceState: 'locked' }), 'A-VOICE'],
    ['row 27: own T, marked', () => DESIGNED_Y(true), 'T-VOICE'],
    ['row 27: own T, no mark', () => DESIGNED_Y(false), 'T-VOICE'],
    ['row 26: own Kokoro, marked', () => KOKORO_Y(true), 'af_mine'],
    ['row 26: own Kokoro, no mark', () => KOKORO_Y(false), 'af_mine'],
  ])('%s', async (_row, y, expected) => {
    xOnA();
    writeBook(TWO, 2, [y()]);

    await run();

    expect(await plays(ONE)).toBe('none');
    expect(await plays(TWO)).toBe(expected);
    if (expected === 'T-VOICE') {
      expect(readRow(TWO, 'wren').overrideTtsVoices.qwen).toEqual(slot('t-uuid'));
    }
  });

  it('a row that follows Bob, with the same id and a lent voice, plays Bob’s before and after', async () => {
    xOnA();
    writeBook(TWO, 2, [designed('bob', 'b-uuid', { name: 'Bob' })]);
    writeBook(THREE, 3, [lent('wren', TWO, 'bob', 'b-uuid')]);
    expect(await plays(THREE)).toBe('B-VOICE');

    await run();

    expect(await plays(THREE)).toBe('B-VOICE');
    expect(await plays(TWO, 'bob')).toBe('B-VOICE');
  });
});

/* ---- Rows 23 to 30, "Auto on X", with X falling back to the one she follows (Bob, in One) and
   with X cleared to none. K is T. ---- */

const chain = (xLinked: boolean, y: Row, y2?: Row) => {
  writeBook(ONE, 1, [designed('bob', 'b-uuid', { name: 'Bob' })]);
  writeBook(TWO, 2, [
    designed('wren', 't-uuid', {
      name: 'Wren',
      ...(xLinked ? { ...linkTo(ONE, 'bob'), ...markOf(ONE, 'bob') } : {}),
    }),
  ]);
  writeBook(THREE, 3, [y]);
  if (y2) writeBook(FOUR, 4, [y2]);
};
const Y: Record<string, () => Row> = {
  lent: () => lent('wren', TWO, 'wren', 't-uuid'),
  unmarked: () => designed('wren', 't-uuid', { name: 'Wren', ...linkTo(TWO) }),
  'nothing stored': () => row('wren', { name: 'Wren', ...linkTo(TWO) }),
};
const unconfirmed = (title: string) => stateOf(title, { castConfirmed: false });

describe.each([
  ['X falls back to Bob', true, 'B-VOICE'],
  ['X is cleared to none', false, 'none'],
])('%s', (_name, xLinked, xAfter) => {
  it.each(Object.keys(Y))('rows 23 to 25 and 30: Y %s, and Y2 behind her', async (shape) => {
    chain(xLinked, Y[shape](), row('wren', { name: 'Wren', ...linkTo(THREE) }));

    await autoRow(TWO);

    expect(await plays(TWO)).toBe(xAfter);
    expect(await plays(THREE)).toBe(xAfter);
    expect(await plays(FOUR)).toBe(xAfter);
  });

  it('row 27: a locked Y is unchanged', async () => {
    chain(xLinked, lent('wren', TWO, 'wren', 't-uuid', { voiceState: 'locked' }));

    await autoRow(TWO);

    expect(await plays(THREE)).toBe('T-VOICE');
  });

  it.each(Object.keys(Y))(
    'row 28: Y %s, her book not confirmed, keeps K before and after the confirm',
    async (shape) => {
      chain(xLinked, Y[shape]());
      unconfirmed(THREE);

      await autoRow(TWO);
      expect(await plays(THREE)).toBe('T-VOICE');
      await confirm(THREE);

      expect(await plays(THREE)).toBe('T-VOICE');
    },
  );

  it.each(Object.keys(Y))(
    'row 29: Y %s, X’s book not confirmed, keeps K before and after the confirm',
    async (shape) => {
      chain(xLinked, Y[shape]());
      unconfirmed(TWO);

      await autoRow(TWO);
      expect(await plays(THREE)).toBe('T-VOICE');
      await confirm(TWO);

      expect(await plays(THREE)).toBe('T-VOICE');
    },
  );
});

/* ---- Row 58, the route's half for Auto: Wren has no link and carries Bob's voice id. ---- */

describe.each([
  ['another file', 't-uuid'],
  ['the identical file', 'b-uuid'],
])('row 58: Wren carries Bob’s voice id, Bob on %s', (_name, wrenUuid) => {
  it('Bob’s cast is byte for byte unchanged', async () => {
    writeBook(ONE, 1, [designed('bob', 'b-uuid', { name: 'Bob' })]);
    writeBook(TWO, 2, [designed('wren', wrenUuid, { name: 'Wren', voiceId: 'bob' })]);
    const before = castBytes(ONE);

    await autoRow(TWO);

    expect(castBytes(ONE)).toBe(before);
    expect(readPt('qwen-b-uuid')).toBe('B-VOICE');
  });
});

/* ---- Row 40: X links to Y, who follows X. ---- */

it('row 40: Y has a voice after a design of Z and after Auto on X', async () => {
  writeBook(ONE, 1, [
    designed('wren', 'a-uuid', { name: 'Wren', ...linkTo(TWO), ...markOf(TWO, 'wren') }),
  ]);
  writeBook(TWO, 2, [lent('wren', ONE, 'wren', 'a-uuid')]);
  writeBook(THREE, 3, [designed('zed', 'z-uuid', { name: 'Zed' })]);

  await design(THREE, 'zed');
  expect(await plays(TWO)).not.toBe('none');
  await autoRow(ONE);

  expect(await plays(TWO)).not.toBe('none');
  expect(await plays(ONE)).toBe(await plays(TWO));
});

/* ---- Back in the series after an Auto. ---- */

const OWN: Record<string, Row> = {
  'a designed voice': { voiceUuid: 't-uuid', ttsEngine: 'qwen', overrideTtsVoices: { qwen: slot('t-uuid') } },
  'a My voice': libSlot,
  'a Kokoro voice': { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_mine' } } },
};
const kokoroOnOther = async (name: string) => {
  const res = await request(app)
    .put('/api/voices/wren/override')
    .send({ confirmLastVoice: true, override: { engine: 'kokoro', name }, bookId: bookId(ONE), characterId: 'wren' });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
};

describe.each(Object.entries(OWN))('Auto on a character who kept %s', (_name, voice) => {
  const library = (ownId = 'wren', id = 'wren') => {
    writeBook(ONE, 1, [designed('wren', 'a-uuid', { name: 'Wren' })]);
    writeBook(TWO, 2, [
      row(id, { name: 'Wren', voiceId: 'wren', ownVoiceId: ownId, ...voice }),
    ]);
  };

  beforeEach(async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
  });

  it('takes the voice and the mark, and two picks in a row reach her', async () => {
    library();

    await autoRow(TWO);

    await kokoroOnOther('bm_george');
    expect(await plays(TWO)).toBe('bm_george');
    await kokoroOnOther('am_adam');
    expect(await plays(TWO)).toBe('am_adam');
    expect(readRow(TWO, 'wren').ownVoiceId).toBeUndefined();
  });

  it('by voice id too', async () => {
    library();

    await autoById('wren', TWO);

    expect(readRow(TWO, 'wren').ownVoiceId).toBeUndefined();
  });

  it('two designs in a row on the other, each with its Save, reach her', async () => {
    library();
    await autoRow(TWO);

    for (const round of [1, 2]) {
      await design(ONE, 'wren');
      const uuid = readRow(ONE, 'wren').voiceUuid;
      const res = await request(app)
        .put('/api/voices/wren/override')
        .send({
          override: { engine: 'qwen', name: `qwen-${uuid}` },
          scope: 'series',
          bookId: bookId(ONE),
          characterId: 'wren',
        });
      expect(res.status, `round ${round} ${JSON.stringify(res.body)}`).toBeLessThan(300);
      expect(readRow(TWO, 'wren').overrideTtsVoices.qwen.name).toBe(`qwen-${uuid}`);
      expect(await plays(TWO)).toBe(await plays(ONE));
    }
  });

  it('keeps a mark on another id', async () => {
    library('wren', 'sparrow');

    await autoRow(TWO, 'sparrow');

    expect(readRow(TWO, 'sparrow').ownVoiceId).toBe('wren');
  });
});

it('the app mounts the Auto router before the voices router', () => {
  const app = readFileSync(new URL('../app.ts', import.meta.url), 'utf8');
  expect(app).toContain("app.use('/api/voices', voicesAutoRouter, voicesRouter)");
});

it.each([
  ['scope book', () => autoRow(TWO)],
  ['by voice id', () => autoById('wren', TWO)],
])('a link to a character that is gone counts as no link (%s)', async (_name, run) => {
  writeBook(TWO, 2, [designed('wren', 't-uuid', { name: 'Wren', ...linkTo(ONE) })]);

  await run();

  expect(await plays(TWO)).toBe('none');
});

it('linked to a character with a clone, her own voice is given up and not stored back', async () => {
  writeBook(ONE, 1, [
    row('bob', {
      name: 'Bob',
      voiceUuid: 'b-uuid',
      ttsEngine: 'qwen',
      overrideTtsVoices: {
        qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'cloned' },
      },
    }),
  ]);
  writeBook(TWO, 2, [
    designed('wren', 't-uuid', { name: 'Wren', ...linkTo(ONE, 'bob'), ...markOf(ONE, 'bob') }),
  ]);

  await autoRow(TWO);

  expect(readRow(TWO, 'wren').overrideTtsVoices?.qwen?.name).not.toBe('qwen-t-uuid');
  expect(readRow(TWO, 'wren').voiceUuid).not.toBe('t-uuid');
});

/* ---- Rows 6, 19 and 22 to 30 for a ready-made voice picked for a character, and rule 2 of the
   series writes (plan 317 step 27). ---- */

describe('a ready-made voice picked', () => {
  const BOB = 'Bob Book';
  const WREN = 'Wren Book';
  const LATER = 'Third Book';

  const P = { engine: 'kokoro', name: 'bm_george' };
  const HERS = { engine: 'kokoro', name: 'af_heart' };

  const from = (book: string, characterId: string) => ({
    bookId: bookId(book),
    characterId,
    bookTitle: book,
    confidence: 1,
  });
  const qwen = (uuid: string): Row => ({
    voiceUuid: uuid,
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
  });
  const bobDesigned = (extra: Row = {}) => designed('bob', 'bob-uuid', { name: 'Bob', ...extra });

  /** Wren, linked to `id` in `book` and on the id `bob`. */
  const linked = (extra: Row = {}, book = BOB, id = 'bob', rowId = 'wren'): Row => ({
    ...row(rowId, { name: 'Wren' }),
    voiceId: 'bob',
    voiceState: 'reused',
    matchedFrom: from(book, id),
    ...extra,
  });
  /** The mark of a row that has all of Bob's designed voice `uuid` lent. */
  const lentMark = (uuid = 'bob-uuid', book = BOB, id = 'bob'): Row => ({
    linkedVoice: {
      from: { bookId: bookId(book), characterId: id },
      voiceUuid: uuid,
      ttsEngine: 'qwen',
      voiceStyle: 'a bright voice',
      slots: { qwen: { name: `qwen-${uuid}` } },
    },
  });
  const lentWren = (extra: Row = {}) => linked({ ...qwen('bob-uuid'), ...lentMark(), ...extra });
  /** A row that follows Wren, on her lent voice. */
  const laterWren = (uuid = 'bob-uuid', extra: Row = {}) =>
    linked({ ...qwen(uuid), ...lentMark(uuid, WREN, 'wren'), ...extra }, WREN, 'wren');

  function books(bob: Row, wren: Row, later?: Row, more: Row[] = []) {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writeBook(BOB, 1, [bob, ...more]);
    writeBook(WREN, 2, [wren]);
    if (later) writeBook(LATER, 3, [later]);
  }

  async function plays(title: string, id: string): Promise<string> {
    const { castAsRendered } = await import('../tts/cast-as-rendered.js');
    const { qwenStorageKey } = await import('../tts/voice-mapping.js');
    const r = (await castAsRendered(readRows(title) as never)).find((c) => c.id === id) as Row;
    const slot = r.overrideTtsVoices?.[r.ttsEngine];
    if (!slot) return 'automatic';
    if (r.ttsEngine !== 'qwen') return slot.name;
    return readPt(slot.libraryUuid ? `qwen-${slot.libraryUuid}` : qwenStorageKey(r as never, r.id));
  }

  const put = (id: string, body: Row) => request(app).put(`/api/voices/${id}/override`).send(body);

  /** The drawer's pick on an unlinked character: by voice id, for the series. */
  async function pickForSeries(book = BOB, id = 'bob', voiceId = 'bob', override: Row = P) {
    const res = await put(voiceId, {
      override,
      scope: 'series',
      bookId: bookId(book),
      characterId: id,
    });
    expect(res.status).toBeLessThan(300);
    return res;
  }

  /** The drawer's pick on a linked row: that row, by its own id. `series`: the answer to the
      question a confirmed character above her brings. */
  async function pickOnRow(book: string, id: string, override: Row, series?: 'book') {
    const res = await put(id, { override, scope: 'book', bookId: bookId(book), series, confirmLastVoice: true });
    expect(res.status).toBeLessThan(300);
    return res;
  }

  async function confirm(title: string) {
    const res = await request(app)
      .put(`/api/books/${bookId(title)}/state`)
      .send({ slice: 'state', patch: { castConfirmed: true } });
    expect(res.status).toBeLessThan(300);
  }

  describe('row 6: a pick on Bob leaves the voice she was given alone', () => {
    const VOICES: Record<string, { extra: () => Row; sound: string }> = {
      'a designed voice': { extra: () => qwen('wren-uuid'), sound: 'WREN-VOICE' },
      'a My voice': { extra: () => ({ ...libSlot }), sound: 'LIB-VOICE' },
      'a Kokoro voice': {
        extra: () => ({
          ttsEngine: 'kokoro',
          overrideTtsVoices: { kokoro: { name: 'af_heart' } },
        }),
        sound: 'af_heart',
      },
      'a Coqui voice': {
        extra: () => ({
          ttsEngine: 'coqui',
          overrideTtsVoices: { coqui: { name: 'Damien Black' } },
        }),
        sound: 'Damien Black',
      },
    };

    for (const [what, { extra, sound }] of Object.entries(VOICES)) {
      it.each([
        ['the same id as Bob', 'bob'],
        ['another id', 'wren'],
      ])(`${what}, ${'%s'}`, async (_label, id) => {
        writePt('qwen-lib-1', 'LIB-VOICE');
        await libraryEntry();
        books(bobDesigned(), {
          ...row(id, { name: 'Wren' }),
          voiceId: id,
          voiceState: 'tuned',
          ...extra(),
        });
        const link = await post(WREN, 'link-prior', {
          confirmLastVoice: true,
          sourceCharacterId: id,
          targetBookId: bookId(BOB),
          targetCharacterId: 'bob',
        });
        expect(link.status).toBe(200);
        expect(await plays(WREN, id)).toBe(sound);

        await pickForSeries();

        expect(await plays(BOB, 'bob')).toBe('bm_george');
        expect(await plays(WREN, id)).toBe(sound);
      });
    }

    it.each([
      ['the same id as Bob', 'bob'],
      ['another id', 'wren'],
    ])('a row with no mark, %s', async (_label, id) => {
      books(bobDesigned(), linked(qwen('wren-uuid'), BOB, 'bob', id));

      await pickForSeries();

      expect(await plays(BOB, 'bob')).toBe('bm_george');
      expect(await plays(WREN, id)).toBe('WREN-VOICE');
    });
  });

  describe('row 19: a pick on a linked row writes her and her followers', () => {
    const ownWren = (uuid: string, extra: Row = {}): Row =>
      linked({
        ...qwen(uuid),
        linkedVoice: { from: { bookId: bookId(BOB), characterId: 'bob' } },
        ...extra,
      });
    const unlinkedWren = (uuid: string): Row => ({
      ...row('wren', { name: 'Wren' }),
      voiceId: 'bob',
      voiceState: 'tuned',
      ...qwen(uuid),
    });
    const STATES: Record<string, { wren: () => Row; uuid: string; unconfirmed?: true }> = {
      'no link, Bob on another file': { wren: () => unlinkedWren('wren-uuid'), uuid: 'wren-uuid' },
      'no link, the identical file': { wren: () => unlinkedWren('bob-uuid'), uuid: 'bob-uuid' },
      'linked to Bob whose book is not confirmed': {
        wren: () => ownWren('wren-uuid'),
        uuid: 'wren-uuid',
        unconfirmed: true,
      },
    };

    it.each(Object.keys(STATES))('%s', async (state) => {
      const { wren, uuid, unconfirmed } = STATES[state];
      const fourth = { ...row('carol', { name: 'Carol' }), voiceId: 'bob' };
      books(bobDesigned(), wren(), laterWren(uuid), [fourth]);
      if (unconfirmed) stateOf(BOB, { castConfirmed: false });
      const bobBefore = JSON.stringify(readRows(BOB));

      await pickOnRow(WREN, 'wren', P);

      expect(await plays(WREN, 'wren')).toBe('bm_george');
      expect(await plays(LATER, 'wren')).toBe('bm_george');
      expect(JSON.stringify(readRows(BOB))).toBe(bobBefore);
      expect(readPt('qwen-bob-uuid')).toBe('BOB-VOICE');
      if (unconfirmed) {
        expect(readRow(WREN, 'wren').linkedVoice.slots?.kokoro).toBeUndefined();
      }
    });

    it('row 22: the same id in every book', async () => {
      books(bobDesigned(), lentWren({ id: 'bob' }), laterWren('bob-uuid', { id: 'bob' }));
      const later = readRow(LATER, 'bob');
      writeBook(LATER, 3, [{ ...later, matchedFrom: from(WREN, 'bob') }]);
      writeBook(LATER, 3, [
        { ...later, matchedFrom: from(WREN, 'bob'), ...lentMark('bob-uuid', WREN, 'bob') },
      ]);
      /* Row 19 holds where no question is asked: a confirmed Bob above her would bring one. */
      stateOf(BOB, { castConfirmed: false });
      const bobBefore = JSON.stringify(readRows(BOB));

      await pickOnRow(WREN, 'bob', P);

      expect(await plays(WREN, 'bob')).toBe('bm_george');
      expect(await plays(LATER, 'bob')).toBe('bm_george');
      expect(JSON.stringify(readRows(BOB))).toBe(bobBefore);
    });

    it('her other lent values stay lent, and only the picked engine and the choice are hers', async () => {
      books(bobDesigned(), lentWren());

      await pickOnRow(WREN, 'wren', HERS, 'book');

      const { linkedVoice } = readRow(WREN, 'wren');
      expect(linkedVoice.slots).toEqual({ qwen: { name: 'qwen-bob-uuid' } });
      expect(linkedVoice.voiceUuid).toBe('bob-uuid');
      expect(linkedVoice.voiceStyle).toBe('a bright voice');
      expect(linkedVoice.ttsEngine).toBeUndefined();
    });

    it('picking the voice she already has does not make it her own', async () => {
      const kokoro = { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: P.name } } };
      books(
        bobDesigned(kokoro),
        linked({
          ...kokoro,
          linkedVoice: {
            from: { bookId: bookId(BOB), characterId: 'bob' },
            ttsEngine: 'kokoro',
            slots: { kokoro: { name: P.name } },
          },
        }),
      );

      await pickOnRow(WREN, 'wren', P);

      const { linkedVoice } = readRow(WREN, 'wren');
      expect(linkedVoice.slots).toEqual({ kokoro: { name: P.name } });
      expect(linkedVoice.ttsEngine).toBe('kokoro');
    });

    it('a row with no mark gets one, as a link made by hand', async () => {
      books(bobDesigned(), linked(qwen('bob-uuid')));

      await pickOnRow(WREN, 'wren', HERS, 'book');

      const wren = readRow(WREN, 'wren');
      expect(wren.linkedVoice.slots).toEqual({ qwen: { name: 'qwen-bob-uuid' } });
      expect(wren.linkedVoice.ttsEngine).toBeUndefined();
      expect(wren.matchedFrom.byHand).toBe(true);
      expect(await plays(WREN, 'wren')).toBe('af_heart');
    });
  });

  describe('rows 23 to 30: a preset pick on Bob', () => {
    it.each([
      ['in the series', undefined],
      ['in another series', 'Elsewhere'],
    ])('row 23: a lent follower %s takes the preset', async (_label, series) => {
      books(bobDesigned(), lentWren(), laterWren());
      if (series) {
        stateOf(WREN, { series });
        stateOf(LATER, { series });
      }

      await pickForSeries();

      for (const title of [WREN, LATER]) {
        expect(await plays(title, 'wren')).toBe('bm_george');
        expect(readRow(title, 'wren').linkedVoice.slots.kokoro).toEqual({ name: P.name });
        expect(readRow(title, 'wren').linkedVoice.ttsEngine).toBe('kokoro');
      }
    });

    it.each([
      ['', {}],
      [', with an old sharedVoiceId', { sharedVoiceId: 'bob' }],
    ])('row 24: no mark, on the same file%s', async (_label, extra) => {
      books(bobDesigned(), linked({ ...qwen('bob-uuid'), ...extra }));

      await pickForSeries();

      expect(await plays(WREN, 'wren')).toBe('bm_george');
      expect(readRow(WREN, 'wren').linkedVoice.slots.kokoro).toEqual({ name: P.name });
      expect(readRow(WREN, 'wren').matchedFrom.byHand).toBe(true);
    });

    it('row 25: linked with nothing stored', async () => {
      books(bobDesigned(), linked());

      await pickForSeries();

      expect(await plays(WREN, 'wren')).toBe('bm_george');
    });

    it('row 26: a Kokoro pick of her own stays, and her Qwen voice stays lent', async () => {
      books(bobDesigned(), lentWren());
      await pickOnRow(WREN, 'wren', HERS, 'book');

      await pickForSeries();

      expect(await plays(WREN, 'wren')).toBe('af_heart');
      const { linkedVoice } = readRow(WREN, 'wren');
      expect(linkedVoice.slots.qwen).toEqual({ name: 'qwen-bob-uuid' });
      expect(linkedVoice.slots.kokoro).toBeUndefined();
    });

    const KEPT: Record<string, { wren: () => Row; sound: string }> = {
      'locked on the same file': {
        wren: () => lentWren({ voiceState: 'locked' }),
        sound: 'BOB-VOICE',
      },
      'locked with no mark': {
        wren: () => linked({ ...qwen('bob-uuid'), voiceState: 'locked' }),
        sound: 'BOB-VOICE',
      },
      'on a designed voice of her own': {
        wren: () => linked(qwen('wren-uuid')),
        sound: 'WREN-VOICE',
      },
      "declined Bob's book": {
        wren: () => ({
          ...row('wren', { name: 'Wren' }),
          voiceId: 'wren',
          declinedVoiceFrom: [bookId(BOB)],
          ...qwen('wren-uuid'),
        }),
        sound: 'WREN-VOICE',
      },
    };

    it.each(Object.keys(KEPT))('row 27: %s', async (state) => {
      const { wren, sound } = KEPT[state];
      books(bobDesigned(), wren());
      const before = readRow(WREN, 'wren').overrideTtsVoices;

      await pickForSeries();

      expect(await plays(WREN, 'wren')).toBe(sound);
      const after = readRow(WREN, 'wren').overrideTtsVoices;
      /* A gap on a row with a voice of her own is filled by the follow step, unheard. */
      if (state === 'on a designed voice of her own') expect(after.qwen).toEqual(before.qwen);
      else expect(after).toEqual(before);
    });

    it.each([
      ['stored', () => lentWren()],
      ['with nothing stored', () => linked()],
    ])('row 28: her book not confirmed, %s', async (_label, wren) => {
      books(bobDesigned(), wren());
      stateOf(WREN, { castConfirmed: false });

      await pickForSeries();
      expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');

      await confirm(WREN);
      expect(await plays(WREN, 'wren')).toBe('bm_george');
    });

    it.each([
      ['stored', () => lentWren()],
      ['with nothing stored', () => linked()],
    ])("row 29: Bob's book not confirmed, %s", async (_label, wren) => {
      books(bobDesigned(), wren());
      stateOf(BOB, { castConfirmed: false });

      await pickForSeries();
      expect(await plays(BOB, 'bob')).toBe('bm_george');
      expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');

      await confirm(BOB);
      expect(await plays(WREN, 'wren')).toBe('bm_george');
    });

    it('row 30: Y2 follows Y also when Y is not written by the walk', async () => {
      books(bobDesigned(), lentWren(), laterWren('bob-uuid', { voiceId: 'elder' }));
      stateOf(LATER, { series: 'Elsewhere' });

      const res = await pickForSeries();

      expect(await plays(LATER, 'wren')).toBe('bm_george');
      expect(res.body.followers.moved.map((f: Row) => f.bookId)).toEqual([bookId(LATER)]);
    });
  });

  describe('rule 2: what a pick writes on a linked row', () => {
    it('written together, the lower two are lent; the lowest written alone is on her own', async () => {
      books(bobDesigned(), linked(qwen('bob-uuid')), laterWren());

      await pickForSeries();

      for (const title of [WREN, LATER]) {
        expect(readRow(title, 'wren').linkedVoice.slots.kokoro).toEqual({ name: P.name });
        expect(readRow(title, 'wren').linkedVoice.ttsEngine).toBe('kokoro');
      }

      await pickOnRow(LATER, 'wren', HERS, 'book');

      const { linkedVoice } = readRow(LATER, 'wren');
      expect(linkedVoice.slots.kokoro).toBeUndefined();
      expect(linkedVoice.ttsEngine).toBeUndefined();
      expect(linkedVoice.slots.qwen).toEqual({ name: 'qwen-bob-uuid' });

      await pickForSeries(BOB, 'bob', 'bob', { engine: 'kokoro', name: 'bm_lewis' });

      expect(await plays(WREN, 'wren')).toBe('bm_lewis');
      expect(await plays(LATER, 'wren')).toBe('af_heart');
    });
  });

  describe('a save after a design', () => {
    it('a linked character with a voice of her own and the same id keeps hers (#6861 limit 3)', async () => {
      books(bobDesigned(), linked(qwen('wren-uuid'), BOB, 'bob', 'bob'));
      const before = readRow(WREN, 'bob');

      const res = await put('bob', {
        override: { engine: 'qwen', name: 'qwen-bob-uuid' },
        scope: 'series',
        bookId: bookId(BOB),
        characterId: 'bob',
      });

      expect(res.status).toBeLessThan(300);
      expect(readRow(WREN, 'bob')).toEqual(before);
      expect(await plays(WREN, 'bob')).toBe('WREN-VOICE');
    });
  });
});

/* ---- Step 28: the save after a design goes by the mark, and followers go along. ---- */

describe('a save after a design goes by the voice’s owner', () => {
  const NEW = 'NEW-VOICE';
  const P = { engine: 'kokoro', name: 'bm_george' };
  const Q = { engine: 'kokoro', name: 'af_heart' };
  const kokoro = (name: string): Row => ({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name } } });
  const held = (title: string, id: string) => ({ row: readRow(title, id) });

  /** What a render of the book plays for the row: the bytes of the Qwen file, or the voice's name. */
  async function sounds(title: string, id = 'wren'): Promise<string> {
    const { castAsRendered } = await import('../tts/cast-as-rendered.js');
    const { qwenStorageKey } = await import('../tts/voice-mapping.js');
    const r = (await castAsRendered(readRows(title) as never)).find((c) => c.id === id) as Row;
    const s = r.overrideTtsVoices?.[r.ttsEngine ?? 'qwen'];
    if (!s) return 'automatic';
    if ((r.ttsEngine ?? 'qwen') !== 'qwen') return s.name;
    return readPt(s.libraryUuid ? `qwen-${s.libraryUuid}` : qwenStorageKey(r as never, r.id));
  }

  /* Design, Keep and the drawer's Save on one row. */
  async function designKeepSave(title: string, id = 'wren') {
    fetchMock.mockImplementation(async (_url: unknown, init?: { body?: unknown }) => {
      const name = /"(?:voiceId|voice_id|name)":"(qwen-[^"]+)"/.exec(String(init?.body ?? ''))?.[1];
      if (name) writePt(name, NEW);
      return okAudio();
    });
    const before = readRow(title, id);
    const preview = await post(title, `${id}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      persona: 'a bright voice',
      preview: true,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const kept = await post(title, `${id}/promote-voice`, {
      previewVoiceId: preview.body.voiceId,
      sampleVoiceId: id,
      modelKey: QWEN_KEY,
    });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    const now = readRow(title, id);
    const was = before.overrideTtsVoices?.qwen;
    const res = await request(app)
      .put(`/api/voices/${now.voiceId ?? id}/override`)
      .send({
        override: { engine: 'qwen', name: kept.body.voiceId },
        scope: 'series',
        bookId: bookId(title),
        characterId: id,
        voiceBefore: was ? { voiceUuid: before.voiceUuid, libraryUuid: was.libraryUuid } : null,
      });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    return res;
  }

  /* Row 21. Bob is on B; Wren in Three has his voice id and a voice of her own. */
  function row21(wren: Row, follower: Row, bob: Row, followerVoiceId = 'bob') {
    writeBook(TWO, 2, [bob]);
    writeBook(THREE, 3, [
      row('wren', { name: 'Wren', voiceId: 'bob', ...linkTo(TWO, 'bob'), ...markOf(TWO, 'bob'), ...wren }),
    ]);
    writeBook(FOUR, 4, [
      row('wren', { name: 'Wren', voiceId: followerVoiceId, ...linkTo(THREE), ...follower }),
      designed('zed', 'z-uuid', { name: 'Zed', voiceId: 'bob' }),
    ]);
  }

  describe.each([
    ['a Bob with a voice', () => designed('bob', 'b-uuid', { name: 'Bob' }), true],
    ['a Bob with no voice', () => row('bob', { name: 'Bob' }), true],
    ['as her first design, on his voice id only, with no link', () => row('bob', { name: 'Bob' }), false],
  ])('row 21, %s', (_name, bob, voiced) => {
    beforeEach(() => {
      row21(
        voiced ? { voiceUuid: 't-uuid', ttsEngine: 'qwen', overrideTtsVoices: { qwen: slot('t-uuid') } } : {},
        voiced
          ? { voiceUuid: 't-uuid', ttsEngine: 'qwen', overrideTtsVoices: { qwen: slot('t-uuid') }, ...markOf(THREE, 'wren', 't-uuid') }
          : { ...markOf(THREE, 'wren') },
        bob(),
      );
      if (!voiced) writeBook(THREE, 3, [row('wren', { name: 'Wren', voiceId: 'bob' })]);
    });

    it('she and her follower play the new voice; Bob and the fourth row are as before', async () => {
      const bobBefore = held(TWO, 'bob');
      const zedBefore = held(FOUR, 'zed');
      const his = await sounds(TWO, 'bob');

      await designKeepSave(THREE);

      expect(await sounds(THREE)).toBe(NEW);
      expect(await sounds(FOUR)).toBe(NEW);
      expect(held(TWO, 'bob')).toEqual(bobBefore);
      expect(held(FOUR, 'zed')).toEqual(zedBefore);
      expect(readPt('qwen-b-uuid')).toBe('B-VOICE');
      expect(await sounds(TWO, 'bob')).toBe(his);
    });
  });

  it('row 21, with Bob on her former file: the design moves her on, and he stays', async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
    const mine = () => structuredClone(libSlot) as Row;
    row21(
      mine(),
      { ...mine(), ...markOf(THREE, 'wren', undefined, { ttsEngine: 'qwen', slots: { qwen: libSlot.overrideTtsVoices.qwen } }) },
      row('bob', { name: 'Bob', ...mine() }),
      /* A stale voice id: the Save does not write her, only the follow step reaches her. */
      'stale',
    );
    const bobBefore = held(TWO, 'bob');

    await designKeepSave(THREE);

    expect(await sounds(THREE)).toBe(NEW);
    expect(await sounds(FOUR)).toBe(NEW);
    expect(held(TWO, 'bob')).toEqual(bobBefore);
    expect(await sounds(TWO, 'bob')).toBe('LIB-VOICE');
  });

  it('row 22: a lent voice, the same id in every book: all rows on the file take it and keep their marks', async () => {
    writeBook(TWO, 2, [designed('wren', 'b-uuid', { name: 'Wren' })]);
    writeBook(THREE, 3, [lent('wren', TWO, 'wren', 'b-uuid')]);
    writeBook(FOUR, 4, [lent('wren', THREE, 'wren', 'b-uuid')]);
    const marks = [readRow(THREE, 'wren').linkedVoice, readRow(FOUR, 'wren').linkedVoice];

    await designKeepSave(THREE);

    for (const title of [TWO, THREE, FOUR]) expect(await sounds(title)).toBe(NEW);
    expect([readRow(THREE, 'wren').linkedVoice, readRow(FOUR, 'wren').linkedVoice]).toEqual(marks);
  });

  it('a follower on the file without a mark, with another voice id, plays the new voice', async () => {
    writeBook(TWO, 2, [designed('wren', 'b-uuid', { name: 'Wren' })]);
    writeBook(THREE, 3, [
      designed('wren', 'b-uuid', { name: 'Renamed', voiceId: 'other', ...linkTo(TWO) }),
    ]);

    await designKeepSave(TWO);

    expect(await sounds(THREE)).toBe(NEW);
  });

  it('Y2 -> Y (own) -> Bob: a design at Y2 reaches Y and not Bob', async () => {
    writeBook(TWO, 2, [designed('wren', 'b-uuid', { name: 'Wren' })]);
    writeBook(THREE, 3, [designed('wren', 't-uuid', { name: 'Wren', ...linkTo(TWO), ...markOf(TWO, 'wren') })]);
    writeBook(FOUR, 4, [lent('wren', THREE, 'wren', 't-uuid')]);
    const bobBefore = held(TWO, 'wren');

    await designKeepSave(FOUR);

    expect(await sounds(THREE)).toBe(NEW);
    expect(await sounds(FOUR)).toBe(NEW);
    expect(held(TWO, 'wren')).toEqual(bobBefore);
    expect(await sounds(TWO)).toBe('B-VOICE');
  });

  it.each([
    ['a different My voice', libSlot as Row, 'LIB-VOICE'],
    ['a different Kokoro voice', kokoro(Q.name), Q.name],
  ])('an old follower on %s keeps it after a design and Save', async (_name, voice, sound) => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
    writeBook(TWO, 2, [designed('wren', 'b-uuid', { name: 'Wren', ...kokoro(P.name), ttsEngine: 'qwen', overrideTtsVoices: { qwen: slot('b-uuid'), kokoro: { name: P.name } } })]);
    writeBook(THREE, 3, [row('wren', { name: 'Wren', ...linkTo(TWO), ...voice })]);

    await designKeepSave(TWO);

    expect(await sounds(THREE)).toBe(sound);
  });

  describe.each([
    ['a Kokoro voice', () => kokoro(P.name), () => kokoro(P.name)],
    ['a My voice', () => ({ ...libSlot }) as Row, () => ({ ...libSlot }) as Row],
  ])('an old series without marks, all on %s', (_name, source, follower) => {
    beforeEach(async () => {
      await libraryEntry();
      writePt('qwen-lib-1', 'LIB-VOICE');
      writeBook(TWO, 2, [row('wren', { name: 'Wren', ...source() })]);
      writeBook(THREE, 3, [row('wren', { name: 'Wren', ...linkTo(TWO), ...follower() })]);
      writeBook(FOUR, 4, [row('wren', { name: 'Wren', ...linkTo(THREE), ...follower() })]);
    });
    const allNew = async () => {
      for (const title of [TWO, THREE, FOUR]) expect(await sounds(title)).toBe(NEW);
      for (const title of [THREE, FOUR]) expect(readRow(title, 'wren').linkedVoice).toBeDefined();
    };

    it('through Keep and Save', async () => {
      await designKeepSave(TWO);
      await allNew();
    });

    it('through single-design.ts', async () => {
      fetchMock.mockImplementation(async (_url: unknown, init?: { body?: unknown }) => {
        const name = /"(?:voiceId|voice_id|name)":"(qwen-[^"]+)"/.exec(String(init?.body ?? ''))?.[1];
        if (name) writePt(name, NEW);
        return okAudio();
      });
      const res = await post(TWO, 'wren/design-voice/stream', {
        persona: 'a bright voice',
        sampleVoiceId: 'wren',
        modelKey: QWEN_KEY,
      });
      expect(res.text).toContain('"designed"');
      await allNew();
    });
  });

  it('through the full-cast job: a follower its series write cannot reach follows', async () => {
    fetchMock.mockImplementation(async (_url: unknown, init?: { body?: unknown }) => {
      const name = /"(?:voiceId|voice_id|name)":"(qwen-[^"]+)"/.exec(String(init?.body ?? ''))?.[1];
      if (name) writePt(name, NEW);
      return okAudio();
    });
    const mark = markOf(TWO, 'wren', undefined, { ttsEngine: 'kokoro', slots: { kokoro: { name: P.name } } });
    writeBook(TWO, 2, [row('wren', { name: 'Wren', ...kokoro(P.name) })]);
    writeBook(THREE, 3, [row('wren', { name: 'Wren', voiceId: 'stale', ...linkTo(TWO), ...kokoro(P.name), ...mark })]);

    const res = await post(TWO, 'design', { characterIds: ['wren'], modelKey: QWEN_KEY });

    expect(res.text).toContain('"character_designed"');
    expect(res.text).toContain('"followers"');
    expect(await sounds(THREE)).toBe(NEW);
  });

  it('an old follower on another Kokoro voice gets no voice id from his first design, and her own later one leaves him', async () => {
    writeBook(TWO, 2, [row('wren', { name: 'Wren', ...kokoro(P.name) })]);
    writeBook(THREE, 3, [row('wren', { name: 'Wren', ...linkTo(TWO), ...kokoro(Q.name) })]);

    await designKeepSave(TWO);
    expect(readRow(THREE, 'wren').voiceUuid).toBeUndefined();
    expect(await sounds(THREE)).toBe(Q.name);
    const before = held(TWO, 'wren');
    const his = readPt(`qwen-${before.row.voiceUuid}`);

    await designKeepSave(THREE);

    expect(held(TWO, 'wren')).toEqual(before);
    expect(readPt(`qwen-${before.row.voiceUuid}`)).toBe(his);
  });

  it('her Kokoro voice over his lent Qwen voice: a design leaves Bob, and her follower plays the new voice', async () => {
    const both = { qwen: slot('b-uuid'), kokoro: { name: P.name } };
    writeBook(TWO, 2, [designed('bob', 'b-uuid', { name: 'Bob' })]);
    writeBook(THREE, 3, [
      row('wren', { name: 'Wren', voiceId: 'bob', voiceUuid: 'b-uuid', ttsEngine: 'kokoro', overrideTtsVoices: both, ...linkTo(TWO, 'bob'), ...markOf(TWO, 'bob', undefined, { voiceUuid: 'b-uuid', slots: { qwen: slot('b-uuid') } }) }),
    ]);
    writeBook(FOUR, 4, [
      row('wren', { name: 'Wren', voiceId: 'bob', voiceUuid: 'b-uuid', ttsEngine: 'kokoro', overrideTtsVoices: both, ...linkTo(THREE), ...markOf(THREE, 'wren', undefined, { voiceUuid: 'b-uuid', ttsEngine: 'kokoro', slots: both }) }),
    ]);
    const bobBefore = held(TWO, 'bob');

    await designKeepSave(THREE);

    expect(held(TWO, 'bob')).toEqual(bobBefore);
    expect(readPt('qwen-b-uuid')).toBe('B-VOICE');
    expect(await sounds(THREE)).toBe(NEW);
    expect(await sounds(FOUR)).toBe(NEW);
  });

  it.each([
    ['a stored lent voice', () => ({ voiceUuid: 'b-uuid', ttsEngine: 'qwen', overrideTtsVoices: { qwen: slot('b-uuid') }, ...markOf(TWO, 'wren', 'b-uuid') }) as Row],
    ['nothing stored', () => ({}) as Row],
  ])('a follower in a book of another language with %s plays what she played', async (_name, voice) => {
    writeBook(TWO, 2, [designed('wren', 'b-uuid', { name: 'Wren' })]);
    writeBook(THREE, 3, [row('wren', { name: 'Wren', ...linkTo(TWO), ...voice() })]);
    const { readFileSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const file = join(bookDir(THREE), '.audiobook', 'state.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), language: 'de' }));

    await designKeepSave(TWO);

    expect(await sounds(THREE)).toBe('B-VOICE');
  });

  describe.each(['book', 'series'])('the way back from a ready-made voice, scope %s', (scope) => {
    it('her follower plays the Qwen voice again', async () => {
      writeBook(TWO, 2, [designed('wren', 'b-uuid', { name: 'Wren' })]);
      writeBook(THREE, 3, [lent('wren', TWO, 'wren', 'b-uuid')]);
      const put = (override: Row) =>
        request(app)
          .put('/api/voices/wren/override')
          .send({ confirmLastVoice: true, override, scope, bookId: bookId(TWO), characterId: 'wren' });
      expect((await put(P)).status).toBeLessThan(300);
      expect(await sounds(THREE)).toBe(P.name);

      expect((await put({ engine: 'qwen', name: 'qwen-b-uuid' })).status).toBeLessThan(300);

      expect(await sounds(TWO)).toBe('B-VOICE');
      expect(await sounds(THREE)).toBe('B-VOICE');
    });
  });

  /* ---- The cases of PR #6861 comment 8236802226, for rows with marks. ---- */

  const onLib = (extra: Row = {}): Row => ({ name: 'Wren', ...structuredClone(libSlot), ...extra });
  const lentLib = (title: string, characterId = 'wren') =>
    markOf(title, characterId, undefined, { ttsEngine: 'qwen', slots: { qwen: libSlot.overrideTtsVoices.qwen } });
  const withEntry = async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
  };

  it.each([
    ['keeps a My voice of her own', () => markOf(TWO, 'wren'), 'LIB-VOICE'],
    ['follows when it is lent from Two', () => lentLib(TWO), NEW],
  ])('comment 8236802226, case 1: Three %s', async (_name, mark, sound) => {
    await withEntry();
    writeBook(TWO, 2, [row('wren', onLib())]);
    writeBook(THREE, 3, [row('wren', onLib({ ...linkTo(TWO), ...mark() }))]);

    await designKeepSave(TWO);

    expect(await sounds(TWO)).toBe(NEW);
    expect(await sounds(THREE)).toBe(sound);
  });

  it('comment 8236802226, case 2: Three, who follows One, stays with One', async () => {
    await withEntry();
    writeBook(ONE, 1, [row('wren', onLib())]);
    writeBook(TWO, 2, [row('wren', onLib({ ...linkTo(ONE), ...markOf(ONE, 'wren') }))]);
    writeBook(THREE, 3, [row('wren', onLib({ ...linkTo(ONE), ...lentLib(ONE) }))]);

    await designKeepSave(TWO);

    expect(await sounds(TWO)).toBe(NEW);
    expect(await sounds(THREE)).toBe('LIB-VOICE');
    expect(await sounds(ONE)).toBe('LIB-VOICE');
  });

  it('comment 8236802226, case 3: Bob and Mara stay when Wren’s assigned voice is her own', async () => {
    await withEntry();
    writeBook(ONE, 1, [row('bob', onLib({ name: 'Bob' }))]);
    writeBook(TWO, 2, [row('wren', onLib({ voiceId: 'bob', ...linkTo(ONE, 'bob'), ...markOf(ONE, 'bob') }))]);
    writeBook(THREE, 3, [
      row('mara', onLib({ name: 'Mara', voiceId: 'bob', ...linkTo(ONE, 'bob'), ...lentLib(ONE, 'bob') })),
    ]);

    await designKeepSave(TWO);

    expect(await sounds(TWO)).toBe(NEW);
    expect(await sounds(ONE, 'bob')).toBe('LIB-VOICE');
    expect(await sounds(THREE, 'mara')).toBe('LIB-VOICE');
  });

  /* ---- The known limits 5, 6, 8 and 9 of PR #6861, for a linked row with a mark. ---- */

  /* Wren in Two is on N already. Her follower in Three, on another voice id, was lent an earlier
     voice: the Save cannot reach her by voice id or by what the page says. */
  async function saveAfterTheMove(earlier: string, before: string) {
    writePt('qwen-n-uuid', 'N-VOICE');
    writeBook(TWO, 2, [designed('wren', 'n-uuid', { name: 'Wren' })]);
    writeBook(THREE, 3, [lent('wren', TWO, 'wren', earlier, { voiceId: 'stale' })]);
    const res = await request(app)
      .put('/api/voices/wren/override')
      .send({
        override: { engine: 'qwen', name: 'qwen-n-uuid' },
        scope: 'series',
        bookId: bookId(TWO),
        characterId: 'wren',
        voiceBefore: { voiceUuid: before },
      });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.followers.moved.map((f: Row) => f.characterId)).toEqual(['wren']);
    expect(await sounds(THREE)).toBe('N-VOICE');
  }

  it('limit 5: a Save after a reload names the new voice, and a linked row still follows', async () => {
    await saveAfterTheMove('b-uuid', 'n-uuid');
  });

  it('limit 6: a series save stopped halfway, then a third voice: a linked row follows it', async () => {
    await saveAfterTheMove('a-uuid', 'b-uuid');
  });

  it('limit 8: a row on the voice in between is not passed over when she is linked', async () => {
    await saveAfterTheMove('t-uuid', 'a-uuid');
  });

  it('limit 9: a Save in a book whose cast is not confirmed: the linked row follows at Confirm', async () => {
    writeBook(TWO, 2, [designed('wren', 'b-uuid', { name: 'Wren' })]);
    writeBook(THREE, 3, [lent('wren', TWO, 'wren', 'b-uuid')]);
    const { readFileSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const file = join(bookDir(TWO), '.audiobook', 'state.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), castConfirmed: false }));

    await designKeepSave(TWO);
    await confirm(TWO);

    expect(await sounds(THREE)).toBe(await sounds(TWO));
  });
});

/* ---- Step 29: after a Keep every character plays the right voice, also without a Save. ---- */

describe('a Keep without a Save', () => {
  const NEW = 'NEW-VOICE';
  const kokoro = { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_heart' } } };

  /** What a render of the book plays for the row: the bytes of the Qwen file, or the voice's name. */
  async function sounds(title: string, id = 'wren'): Promise<string> {
    const { castAsRendered } = await import('../tts/cast-as-rendered.js');
    const { qwenStorageKey } = await import('../tts/voice-mapping.js');
    const r = (await castAsRendered(readRows(title) as never)).find((c) => c.id === id) as Row;
    const s = r.overrideTtsVoices?.[r.ttsEngine ?? 'qwen'];
    if (!s?.name) return 'automatic';
    if ((r.ttsEngine ?? 'qwen') !== 'qwen') return s.name;
    return readPt(s.libraryUuid ? `qwen-${s.libraryUuid}` : qwenStorageKey(r as never, r.id));
  }

  /* Design and compare, then Keep. No Save. */
  async function designKeep(title: string, extra: Row = {}, id = 'wren') {
    fetchMock.mockImplementation(async (_url: unknown, init?: { body?: unknown }) => {
      const name = /"(?:voiceId|voice_id|name)":"(qwen-[^"]+)"/.exec(String(init?.body ?? ''))?.[1];
      if (name) writePt(name, NEW);
      return okAudio();
    });
    const preview = await post(title, `${id}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      persona: 'a bright voice',
      preview: true,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const res = await post(title, `${id}/promote-voice`, {
      previewVoiceId: preview.body.voiceId,
      sampleVoiceId: id,
      modelKey: QWEN_KEY,
      ...extra,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res;
  }

  /* The engine a render of the book plays the row on, under the project's default engine. */
  async function engineOf(title: string, id = 'wren') {
    const { castAsRendered } = await import('../tts/cast-as-rendered.js');
    const { playingEngine } = await import('../workspace/linked-voice.js');
    const { engineForModelKey } = await import('../tts/model-keys.js');
    const { getResolvedTtsModelKey } = await import('../workspace/user-settings.js');
    const shown = (await castAsRendered(readRows(title) as never)).find((c) => c.id === id)!;
    return playingEngine(shown, { engine: engineForModelKey(getResolvedTtsModelKey()), language: 'en' });
  }

  const castSave = async (title: string) => {
    const res = await request(app)
      .put(`/api/books/${bookId(title)}/state`)
      .send({ slice: 'cast', patch: { characters: readRows(title) } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };

  /* Before and after a cast save of every book. */
  async function expectSounds(want: Record<string, string>) {
    for (const round of ['after the Keep', 'after a cast save of every book']) {
      for (const [title, sound] of Object.entries(want)) {
        expect(await sounds(title), `${title} ${round}`).toBe(sound);
      }
      for (const title of Object.keys(want)) await castSave(title);
    }
  }

  it('a lent voice: every row on it plays the new one', async () => {
    writeBook(TWO, 2, [designed('wren', 'b-uuid', { name: 'Wren' })]);
    writeBook(THREE, 3, [lent('wren', TWO, 'wren', 'b-uuid')]);
    writeBook(FOUR, 4, [lent('wren', THREE, 'wren', 'b-uuid')]);

    await designKeep(THREE);

    await expectSounds({ [TWO]: NEW, [THREE]: NEW, [FOUR]: NEW });
  });

  it('a voice of her own: she and her follower play the new one, the other keeps his', async () => {
    writeBook(TWO, 2, [designed('wren', 'b-uuid', { name: 'Wren' })]);
    writeBook(THREE, 3, [designed('wren', 't-uuid', { name: 'Wren', ...linkTo(TWO), ...markOf(TWO, 'wren') })]);
    writeBook(FOUR, 4, [lent('wren', THREE, 'wren', 't-uuid')]);

    await designKeep(THREE);

    await expectSounds({ [TWO]: 'B-VOICE', [THREE]: NEW, [FOUR]: NEW });
  });

  it.each([
    ['on the character the others follow', TWO],
    ['on a linked character whose linked one has no voice', THREE],
  ])('a first design %s: every row plays it', async (_name, on) => {
    writeBook(TWO, 2, [row('wren', { name: 'Wren' })]);
    writeBook(THREE, 3, [row('wren', { name: 'Wren', ...linkTo(TWO) })]);
    writeBook(FOUR, 4, [row('wren', { name: 'Wren', ...linkTo(THREE) })]);

    await designKeep(on);

    await expectSounds({ [TWO]: NEW, [THREE]: NEW, [FOUR]: NEW });
  });

  it('a first design reaches a follower with another voice id', async () => {
    writeBook(TWO, 2, [row('wren', { name: 'Wren' })]);
    writeBook(THREE, 3, [row('wren', { name: 'Wren', voiceId: 'other', ...linkTo(TWO) })]);

    await designKeep(TWO);

    await expectSounds({ [TWO]: NEW, [THREE]: NEW });
  });

  it('in an unconfirmed book: she plays the new voice, the linked one keeps his', async () => {
    writeBook(TWO, 2, [designed('wren', 'b-uuid', { name: 'Wren' })]);
    writeBook(THREE, 3, [lent('wren', TWO, 'wren', 'b-uuid')]);
    unconfirmed(THREE);

    await designKeep(THREE);

    await expectSounds({ [TWO]: 'B-VOICE', [THREE]: NEW });
  });

  it('a first design in an unconfirmed book: she plays it', async () => {
    writeBook(TWO, 2, [row('wren', { name: 'Wren' })]);
    writeBook(THREE, 3, [row('wren', { name: 'Wren', ...linkTo(TWO) })]);
    unconfirmed(THREE);

    await designKeep(THREE);

    await expectSounds({ [THREE]: NEW });
    expect(await sounds(TWO)).toBe('automatic');
  });

  it.each([
    ['with the engine stored', kokoro],
    ['with no engine stored', { overrideTtsVoices: kokoro.overrideTtsVoices }],
  ])('a row on a Kokoro voice %s goes on playing it until the Save', async (_name, voice) => {
    writeBook(TWO, 2, [row('wren', { name: 'Wren', ...structuredClone(voice) })]);
    writeBook(THREE, 3, [row('wren', { name: 'Wren', ...structuredClone(voice) })]);
    expect([await engineOf(TWO), await engineOf(THREE)]).toEqual(['kokoro', 'kokoro']);

    await designKeep(TWO);

    expect([await engineOf(TWO), await engineOf(THREE)]).toEqual(['kokoro', 'kokoro']);
  });

  describe('over a clone', () => {
    const clone = { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'cloned' };
    beforeEach(() => {
      writePt('qwen-lib-1', 'CLONE-VOICE');
      writeBook(TWO, 2, [row('wren', { name: 'Wren', ttsEngine: 'qwen', overrideTtsVoices: { qwen: clone } })]);
      writeBook(THREE, 3, [lent('wren', TWO, 'wren', 'a-uuid')]);
      writeBook(FOUR, 4, [designed('wren', 't-uuid', { name: 'Wren', ...linkTo(TWO), ...markOf(TWO, 'wren') })]);
    });

    it('a lent follower takes the design, one with her own keeps it, and the Save changes nothing', async () => {
      const res = await designKeep(TWO, { replacesClone: 'lib-1' });

      expect(await sounds(THREE)).toBe(NEW);
      expect(await sounds(TWO)).toBe(NEW);
      expect(res.body.followers.failed).toEqual([]);
      expect(res.body.followers.moved).toMatchObject([{ bookId: bookId(THREE) }]);
      expect(await sounds(FOUR)).toBe('T-VOICE');
      expect(readPt('qwen-lib-1')).toBe('CLONE-VOICE');

      const rows = [TWO, THREE, FOUR].map(castBytes);
      const save = await request(app)
        .put('/api/voices/wren/override')
        .send({
          override: { engine: 'qwen', name: res.body.voiceId },
          scope: 'series',
          bookId: bookId(TWO),
          characterId: 'wren',
          voiceBefore: { libraryUuid: 'lib-1' },
        });
      expect(save.status, JSON.stringify(save.body)).toBeLessThan(300);
      expect([TWO, THREE, FOUR].map((t) => readRows(t)[0].overrideTtsVoices)).toEqual(
        rows.map((r) => JSON.parse(r)[0].overrideTtsVoices),
      );
      expect(await sounds(TWO)).toBe(NEW);
      expect(await sounds(THREE)).toBe(NEW);
      expect(await sounds(FOUR)).toBe('T-VOICE');
    });

    it('a follower who cannot be written is named, and the Keep stands', async () => {
      writeBook(FOUR, 4, [row('zed', { name: 'Zed' })]);
      /* The first cast lock the follow step takes after the Keep. */
      lockFault.when = () => new Error().stack!.includes('moveOne');
      lockFault.armed = true;

      const res = await designKeep(TWO, { replacesClone: 'lib-1' });

      expect(res.body.followers.failed).toMatchObject([{ bookId: bookId(THREE), characterId: 'wren' }]);
      expect(await sounds(TWO)).toBe(NEW);
    });
  });
});

/* ---- Rows 65 to 68: the question for a pick, "whole series or only this book". ---- */

describe('the question for a pick', () => {
  const P = { engine: 'kokoro', name: 'bm_george' };
  const TITLES = [ONE, TWO, THREE, FOUR];

  const onP = (extra: Row = {}): Row => ({
    ttsEngine: 'kokoro',
    overrideTtsVoices: { qwen: slot('a-uuid'), kokoro: { name: P.name } },
    ...extra,
  });

  /* Three follows Two and One, Four follows Three. */
  function chainBooks() {
    writeBook(ONE, 1, [designed('wren', 'a-uuid', { name: 'Wren' })]);
    writeBook(TWO, 2, [lent('wren', ONE, 'wren', 'a-uuid')]);
    writeBook(THREE, 3, [lent('wren', TWO, 'wren', 'a-uuid')]);
    writeBook(FOUR, 4, [lent('wren', THREE, 'wren', 'a-uuid')]);
  }

  const pick = (extra: Row = {}, override: Row | null = P, title = THREE) =>
    request(app)
      .put('/api/voices/wren/override')
      .send({ confirmLastVoice: true, override, scope: 'book', bookId: bookId(title), ...extra });
  const casts = () => TITLES.map(castBytes);
  const playsAll = () => Promise.all(TITLES.map((title) => plays(title)));
  const ask = async () => {
    const res = await pick();
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    return res.body;
  };

  beforeEach(chainBooks);

  it('row 65: "whole series" writes the linked group, lent below the topmost', async () => {
    const { seriesDigest } = await ask();

    const res = await pick({ series: 'all', seriesDigest });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await playsAll()).toEqual([P.name, P.name, P.name, P.name]);
    for (const title of [TWO, THREE]) {
      expect(readRow(title, 'wren').linkedVoice.slots.kokoro).toEqual({ name: P.name });
      expect(readRow(title, 'wren').linkedVoice.ttsEngine).toBe('kokoro');
    }
    expect(readRow(ONE, 'wren').linkedVoice).toBeUndefined();
  });

  it('row 66: "only this book" is her own, and every other row keeps its voice', async () => {
    const above = [ONE, TWO].map(castBytes);

    const res = await pick({ series: 'book' });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await playsAll()).toEqual(['A-VOICE', 'A-VOICE', P.name, 'A-VOICE']);
    expect([ONE, TWO].map(castBytes)).toEqual(above);
    expect(readRow(THREE, 'wren').linkedVoice.slots.kokoro).toBeUndefined();
    const four = readRow(FOUR, 'wren');
    expect(four.linkedVoice.slots?.qwen).toBeUndefined();
    expect(four.ownVoiceId).toBe('wren');
    expect(res.body.followers.kept.map((f: Row) => f.bookId)).toEqual([bookId(FOUR)]);
  });

  it('row 67: the question writes nothing and lists the books', async () => {
    const before = casts();

    const body = await ask();

    expect(casts()).toEqual(before);
    expect(body).toMatchObject({ code: 'confirm_needed', needs: ['series'], engine: 'qwen' });
    expect(body.listChanged).toBeUndefined();
    expect(body.seriesBooks.map((b: Row) => [b.bookId, b.state])).toEqual(
      [ONE, TWO, FOUR].map((title) => [bookId(title), 'differs']),
    );
  });

  it.each([
    ['One and Two already play the pick', () => {
      writeBook(ONE, 1, [designed('wren', 'a-uuid', { name: 'Wren', ...onP() })]);
      writeBook(TWO, 2, [lent('wren', ONE, 'wren', 'a-uuid', onP())]);
    }],
    ['she follows nobody', () => {
      writeBook(THREE, 3, [designed('wren', 'a-uuid', { name: 'Wren' })]);
    }],
    ['the books above are not confirmed', () => {
      unconfirmed(ONE);
      unconfirmed(TWO);
    }],
  ])('row 68: no question when %s', async (_what, arrange) => {
    arrange();

    const res = await pick();

    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(await plays(THREE)).toBe(P.name);
  });

  it('no question when a book above cannot be read: the pick is her own', async () => {
    writeFileSync(join(bookDir(TWO), '.audiobook', 'cast.json'), '{ not json');

    const res = await pick();

    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(await plays(THREE)).toBe(P.name);
    expect(readRow(THREE, 'wren').linkedVoice.slots.kokoro).toBeUndefined();
  });

  it('Auto is not asked about', async () => {
    const res = await pick({}, null);

    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  });

  it('a pick without a scope is written to the series as before, unasked', async () => {
    const res = await pick({ scope: undefined, characterId: 'wren' });

    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(await plays(THREE)).toBe(P.name);
    expect(await plays(ONE)).toBe(P.name);
  });

  it('under a confirmed Bob, "only this book" leaves him, his id and her follower alone', async () => {
    writeBook(ONE, 1, [
      designed('bob', 'b-uuid', { name: 'Bob' }),
      { ...row('carol', { name: 'Carol' }), voiceId: 'bob' },
    ]);
    writeBook(TWO, 2, [lent('wren', ONE, 'bob', 'b-uuid', { voiceId: 'bob' })]);
    writeBook(THREE, 3, [lent('wren', TWO, 'wren', 'b-uuid', { voiceId: 'bob' })]);
    writeBook(FOUR, 4, []);
    const bob = castBytes(ONE);
    const asked = await pick({}, P, TWO);
    expect(asked.status, JSON.stringify(asked.body)).toBe(409);

    const res = await pick({ series: 'book' }, P, TWO);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await plays(TWO)).toBe(P.name);
    expect(await plays(THREE)).toBe('B-VOICE');
    expect(castBytes(ONE)).toBe(bob);
  });

  it('a changed list asks again, and Bob on the same link id is neither listed nor written', async () => {
    const FIVE = 'Book Five';
    writeBook(FIVE, 5, [designed('bob', 'b-uuid', { name: 'Bob', voiceId: 'wren' })]);
    const bob = castBytes(FIVE);
    const first = await ask();
    expect(first.seriesBooks.map((b: Row) => b.bookId)).not.toContain(bookId(FIVE));
    writeBook('Book Six', 6, [lent('wren', ONE, 'wren', 'a-uuid')]);
    const before = casts();

    const again = await pick({ series: 'all', seriesDigest: first.seriesDigest });

    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(again.body).toMatchObject({ code: 'confirm_needed', listChanged: true });
    expect(casts()).toEqual(before);

    const res = await pick({ series: 'all', seriesDigest: again.body.seriesDigest });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await plays('Book Six')).toBe(P.name);
    expect(castBytes(FIVE)).toBe(bob);
  });

  it('refuses an unknown answer', async () => {
    const before = casts();

    const res = await pick({ series: 'everything' });

    expect(res.status).toBe(400);
    expect(casts()).toEqual(before);
  });
});

/* ---- Step 32: giving a My voice, and removing it. Bob is in One, X (Wren) in Two, Y in Three and
   Y2 in Four. "LIB-VOICE" is the designed My voice, "CLONE-VOICE" the cloned one. ---- */

const myVoices = async () => {
  writePt('qwen-lib-1', 'LIB-VOICE');
  writePt('qwen-lib-2', 'CLONE-VOICE');
  await libraryEntry();
  await writeEntry({
    voiceUuid: 'lib-2',
    name: 'Gran',
    provenance: 'cloned',
    consent: {
      personName: 'Gran',
      relationship: 'family-with-permission',
      permittedUse: 'personal',
      attestedAt: '2026-01-01T00:00:00.000Z',
      attestedBy: 'me',
    },
    tags: [],
    pinned: false,
    engines: { qwen: { status: 'ready' }, coqui: { status: 'ready' } },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
};

const assign = async (title: string, voiceUuid: 'lib-1' | 'lib-2', id = 'wren') => {
  const res = await request(app)
    .post(`/api/voice-library/${voiceUuid}/assign`)
    .send({ confirmLastVoice: true, bookId: bookId(title), characterId: id });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
};

const remove = async (title: string, voiceUuid: 'lib-1' | 'lib-2' = 'lib-1', id = 'wren') => {
  const res = await request(app)
    .delete(`/api/voice-library/${voiceUuid}/assign`)
    .query({ bookId: bookId(title), characterId: id });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
};

const bookIds = (rows: Row[]) => rows.map((f) => f.bookId);

const KOKORO_AND_LENT = () =>
  lent('wren', TWO, 'wren', 't-uuid', {
    ttsEngine: 'kokoro',
    overrideTtsVoices: { qwen: slot('t-uuid'), kokoro: { name: 'af_mine' } },
  });

/* The rows of the state table that a change of X leaves alone, X being on the designed T. */
const LEFT_BE: Record<string, { y: () => Row; sound: string }> = {
  'locked on K': {
    y: () => lent('wren', TWO, 'wren', 't-uuid', { voiceState: 'locked' }),
    sound: 'T-VOICE',
  },
  'a designed voice of her own': {
    y: () => designed('wren', 'z-uuid', { name: 'Wren', ...linkTo(TWO), ...markOf(TWO, 'wren') }),
    sound: 'Z-VOICE',
  },
  "declined X's book": {
    y: () => designed('wren', 't-uuid', { name: 'Wren', declinedVoiceFrom: [bookId(TWO)] }),
    sound: 'T-VOICE',
  },
};

describe('assigning a My voice: the followers', () => {
  beforeEach(myVoices);

  it.each(Object.keys(Y))('rows 23 to 25 and 30: Y %s, and Y2, play it', async (shape) => {
    chain(false, Y[shape](), row('wren', { name: 'Wren', ...linkTo(THREE) }));

    const res = await assign(TWO, 'lib-1');

    for (const title of [TWO, THREE, FOUR]) expect(await plays(title)).toBe('LIB-VOICE');
    expect(bookIds(res.body.followers.moved)).toEqual([bookId(THREE), bookId(FOUR)]);
  });

  it('row 26: her own Kokoro voice stays, and her Qwen voice becomes the My voice', async () => {
    chain(false, KOKORO_AND_LENT());

    await assign(TWO, 'lib-1');

    expect(await plays(THREE)).toBe('af_mine');
    expect(readRow(THREE, 'wren').overrideTtsVoices.qwen.libraryUuid).toBe('lib-1');
  });

  it.each(Object.keys(LEFT_BE))('row 27: Y %s is unchanged', async (state) => {
    const { y, sound } = LEFT_BE[state];
    chain(false, y());

    await assign(TWO, 'lib-1');

    expect(await plays(THREE)).toBe(sound);
  });

  it.each(Object.keys(Y))(
    'row 28: Y %s, her book not confirmed, takes it at the confirm',
    async (shape) => {
      chain(false, Y[shape]());
      unconfirmed(THREE);

      await assign(TWO, 'lib-1');
      expect(await plays(THREE)).toBe('T-VOICE');
      await confirm(THREE);

      expect(await plays(THREE)).toBe('LIB-VOICE');
    },
  );

  it.each(Object.keys(Y))(
    "row 29: Y %s, X's book not confirmed, takes it when X's book is confirmed",
    async (shape) => {
      chain(false, Y[shape]());
      unconfirmed(TWO);

      await assign(TWO, 'lib-1');
      expect(await plays(THREE)).toBe('T-VOICE');
      await confirm(TWO);

      expect(await plays(THREE)).toBe('LIB-VOICE');
    },
  );

  it('the answer to a question that names no series moves them too', async () => {
    chain(false, Y.lent());
    stateOf(THREE, { series: 'Elsewhere' });

    const res = await request(app)
      .post('/api/voice-library/lib-1/assign')
      .send({ bookId: bookId(TWO), characterId: 'wren', confirm: { replace: true } });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await plays(THREE)).toBe('LIB-VOICE');
    expect(bookIds(res.body.followers.moved)).toEqual([bookId(THREE)]);
  });

  it('a question writes nothing on a follower', async () => {
    chain(false, Y.unmarked());
    const before = castBytes(THREE);

    const res = await request(app)
      .post('/api/voice-library/lib-1/assign')
      .send({ bookId: bookId(TWO), characterId: 'wren', confirm: {} });

    expect(res.status).toBe(409);
    expect(castBytes(THREE)).toBe(before);
  });
});

describe('X gets a clone: a clone is never passed on', () => {
  beforeEach(myVoices);

  it.each(Object.keys(Y))('rows 23 to 25 and 30: Y %s, and Y2, keep K', async (shape) => {
    chain(false, Y[shape](), row('wren', { name: 'Wren', ...linkTo(THREE) }));

    await assign(TWO, 'lib-2');

    expect(await plays(TWO)).toBe('CLONE-VOICE');
    expect(await plays(THREE)).toBe('T-VOICE');
    expect(await plays(FOUR)).toBe('T-VOICE');
    expect(readRow(THREE, 'wren').overrideTtsVoices.qwen.name).toBe('qwen-t-uuid');
  });

  it('row 26: her Kokoro voice stays, and K behind it', async () => {
    chain(false, KOKORO_AND_LENT());

    await assign(TWO, 'lib-2');

    expect(await plays(THREE)).toBe('af_mine');
    expect(readRow(THREE, 'wren').overrideTtsVoices.qwen).toEqual(slot('t-uuid'));
  });

  it.each([
    ['row 28: her book', THREE],
    ["row 29: X's book", TWO],
  ])('%s not confirmed: K before and after the confirm', async (_row, title) => {
    chain(false, Y['nothing stored']());
    unconfirmed(title);

    await assign(TWO, 'lib-2');
    expect(await plays(THREE)).toBe('T-VOICE');
    await confirm(title);

    expect(await plays(THREE)).toBe('T-VOICE');
  });

  it('a remove of the clone: followers have the voice they had', async () => {
    chain(true, Y.lent(), row('wren', { name: 'Wren', ...linkTo(THREE) }));
    await assign(TWO, 'lib-2');

    await remove(TWO, 'lib-2');

    expect(await plays(TWO)).toBe('B-VOICE');
    expect(await plays(THREE)).toBe('T-VOICE');
    expect(await plays(FOUR)).toBe('T-VOICE');
  });

  it('a follower who had nothing stored under the clone gets what X has now', async () => {
    chain(true, row('wren', { name: 'Wren', ...linkTo(TWO) }));
    writeBook(TWO, 2, [
      row('wren', {
        name: 'Wren',
        ...linkTo(ONE, 'bob'),
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'qwen-lib-2', libraryUuid: 'lib-2', provenance: 'cloned' },
        },
      }),
    ]);

    await remove(TWO, 'lib-2');

    expect(await plays(THREE)).toBe('B-VOICE');
  });
});

/* X on the designed My voice, so that K is the My voice. */
const onLib = (xLinked: boolean, y: Row, y2?: Row) => {
  chain(xLinked, y, y2);
  writeBook(TWO, 2, [
    row('wren', {
      name: 'Wren',
      ...libSlot,
      ...(xLinked ? { ...linkTo(ONE, 'bob'), ...markOf(ONE, 'bob') } : {}),
    }),
  ]);
};
const lentLib = (extra: Row = {}) =>
  row('wren', {
    name: 'Wren',
    ...libSlot,
    ...linkTo(TWO),
    linkedVoice: {
      from: { bookId: bookId(TWO), characterId: 'wren' },
      ttsEngine: 'qwen',
      slots: { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1' } },
    },
    ...extra,
  });
const Y_LIB: Record<string, () => Row> = {
  lent: () => lentLib(),
  unmarked: () => row('wren', { name: 'Wren', ...libSlot, ...linkTo(TWO) }),
  'nothing stored': () => row('wren', { name: 'Wren', ...linkTo(TWO) }),
};

describe.each([
  ['X falls back to Bob', true, 'B-VOICE'],
  ['X is left with none', false, 'none'],
])('removing a My voice: %s', (_name, xLinked, xAfter) => {
  beforeEach(myVoices);

  it.each(Object.keys(Y_LIB))('rows 23 to 25 and 30: Y %s, and Y2 behind her', async (shape) => {
    onLib(xLinked, Y_LIB[shape](), row('wren', { name: 'Wren', ...linkTo(THREE) }));

    const res = await remove(TWO);

    expect(await plays(TWO)).toBe(xAfter);
    expect(await plays(THREE)).toBe(xAfter);
    expect(await plays(FOUR)).toBe(xAfter);
    if (xLinked) {
      expect(readRow(TWO, 'wren').linkedVoice.slots.qwen).toEqual(slot('b-uuid'));
      expect(bookIds(res.body.followers.moved)).toEqual([bookId(THREE), bookId(FOUR)]);
    }
  });

  it.each([
    ['locked', () => lentLib({ voiceState: 'locked' }), 'LIB-VOICE'],
    ['on a designed voice of her own', LEFT_BE['a designed voice of her own'].y, 'Z-VOICE'],
    [
      'with her own Kokoro voice',
      () =>
        lentLib({
          ttsEngine: 'kokoro',
          overrideTtsVoices: {
            ...libSlot.overrideTtsVoices,
            kokoro: { name: 'af_mine' },
          },
        }),
      'af_mine',
    ],
  ])('rows 26 and 27: Y %s', async (_state, y, sound) => {
    onLib(xLinked, y());

    await remove(TWO);

    expect(await plays(THREE)).toBe(sound);
  });

  it.each([
    ['row 28: her book', THREE],
    ["row 29: X's book", TWO],
  ])('%s not confirmed: K before and after the confirm', async (_row, title) => {
    for (const shape of Object.keys(Y_LIB)) {
      onLib(xLinked, Y_LIB[shape]());
      unconfirmed(title);

      await remove(TWO);
      expect(await plays(THREE), shape).toBe('LIB-VOICE');
      await confirm(title);

      expect(await plays(THREE), shape).toBe('LIB-VOICE');
    }
  });
});

describe('a My voice taken off the last character who kept it: back in the series', () => {
  const library = (extra: Row = {}) => {
    writeBook(ONE, 1, [designed('wren', 'a-uuid', { name: 'Wren' })]);
    writeBook(TWO, 2, [
      row('wren', {
        name: 'Wren',
        voiceId: 'wren',
        ownVoiceId: 'wren',
        ...libSlot,
        ...extra,
      }),
    ]);
  };
  const deleteMyVoice = async () => {
    const asked = await request(app).delete('/api/voice-library/lib-1');
    expect(asked.status, JSON.stringify(asked.body)).toBe(409);
    const res = await request(app)
      .delete('/api/voice-library/lib-1')
      .query({ confirm: '1', usageDigest: asked.body.usageDigest });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  };

  beforeEach(myVoices);

  describe.each([
    ['removed from her', () => remove(TWO)],
    ['deleted', deleteMyVoice],
  ])('the My voice %s', (_how, take) => {
    it('the mark goes, and two picks in a row reach her', async () => {
      library();

      await take();

      await kokoroOnOther('bm_george');
      expect(await plays(TWO)).toBe('bm_george');
      await kokoroOnOther('am_adam');
      expect(await plays(TWO)).toBe('am_adam');
      expect(readRow(TWO, 'wren').ownVoiceId).toBeUndefined();
    });

    it('with a Kokoro voice left on the row the mark stays, and they do not', async () => {
      library({
        overrideTtsVoices: { ...libSlot.overrideTtsVoices, kokoro: { name: 'af_mine' } },
      });

      await take();

      expect(readRow(TWO, 'wren').ownVoiceId).toBe('wren');
      await kokoroOnOther('bm_george');
      expect(readRow(TWO, 'wren').overrideTtsVoices.kokoro.name).toBe('af_mine');
    });
  });
});

/* ---- Step 33: "All books" and the series rebaseline. Who is in the list is written, and a written
   linked row is lent when the character she is linked to was written too (plan 317, "Series
   writes"). Who is not in the list follows. A book in the series "Elsewhere" is not in a list. ---- */

const ZERO = 'Book Zero';

const elsewhere = (...titles: string[]) =>
  titles.forEach((title) => stateOf(title, { series: 'Elsewhere' }));

/** The question, then "All books". */
const assignAll = async (title: string, voiceUuid: 'lib-1' | 'lib-2' = 'lib-1', id = 'wren') => {
  const ask = (confirm: Row) =>
    request(app)
      .post(`/api/voice-library/${voiceUuid}/assign`)
      .send({ bookId: bookId(title), characterId: id, confirm });
  const asked = await ask({});
  expect(asked.status, JSON.stringify(asked.body)).toBe(409);
  return ask({
    series: 'all',
    replace: true,
    switchEngine: true,
    seriesDigest: asked.body.seriesDigest,
  });
};

const rebaseline = async (title: string, override: Row | null, id = 'wren') => {
  const res = await post(title, `${id}/voice-override-linked`, { confirmLastVoice: true, override });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
};

const LIB_MARK = { name: 'qwen-lib-1', libraryUuid: 'lib-1' };
const HEART = { engine: 'kokoro', name: 'af_heart' };

const SERIES_WRITES: [
  string,
  (title: string) => Promise<request.Response>,
  string,
  'qwen' | 'kokoro',
  Row,
][] = [
  ['"All books"', (title) => assignAll(title), 'LIB-VOICE', 'qwen', LIB_MARK],
  ['the rebaseline', (title) => rebaseline(title, HEART), HEART.name, 'kokoro', { name: HEART.name }],
];

describe.each(SERIES_WRITES)('%s: the list and the followers', (_name, write, sound, engine, mark) => {
  beforeEach(myVoices);

  it.each(Object.keys(Y))('rows 23 to 25 and 30: Y %s, and Y2, in the list: lent', async (shape) => {
    chain(false, Y[shape](), row('wren', { name: 'Wren', ...linkTo(THREE) }));

    const res = await write(TWO);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    for (const title of [TWO, THREE, FOUR]) expect(await plays(title)).toBe(sound);
    for (const title of [THREE, FOUR]) {
      expect(readRow(title, 'wren').linkedVoice.slots[engine]).toEqual(mark);
      /* A link that gets its first mark counts as made by hand. */
      if (shape !== 'lent') expect(readRow(title, 'wren').matchedFrom.byHand).toBe(true);
    }
    expect(readRow(TWO, 'wren').linkedVoice).toBeUndefined();
    expect(res.body.followers).toBeUndefined();
  });

  it.each(Object.keys(Y))('rows 23 to 25 and 30: Y %s, and Y2, not in it: follow', async (shape) => {
    chain(false, Y[shape](), row('wren', { name: 'Wren', ...linkTo(THREE) }));
    elsewhere(THREE, FOUR);

    const res = await write(TWO);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    for (const title of [TWO, THREE, FOUR]) expect(await plays(title)).toBe(sound);
    expect(bookIds(res.body.followers.moved)).toEqual([bookId(THREE), bookId(FOUR)]);
  });

  it('a row in the list with a voice of her own is written, and lent with her lender', async () => {
    chain(false, LEFT_BE['a designed voice of her own'].y());

    await write(TWO);

    expect(await plays(THREE)).toBe(sound);
    expect(readRow(THREE, 'wren').linkedVoice.slots[engine]).toEqual(mark);
  });

  it.each(Object.keys(LEFT_BE))('row 27: Y %s, not in the list, is unchanged', async (state) => {
    const { y, sound: kept } = LEFT_BE[state];
    chain(false, y());
    elsewhere(THREE);

    await write(TWO);

    expect(await plays(THREE)).toBe(kept);
  });

  it.each([
    ['row 28: her book', THREE],
    ["row 29: X's book", TWO],
  ])('%s not confirmed: K before the confirm, the new voice after', async (_row, title) => {
    chain(false, Y.lent());
    /* An unconfirmed book is in no list; in the other case Y is kept out of it by her series. */
    if (title !== THREE) elsewhere(THREE);
    unconfirmed(title);

    await write(TWO);
    expect(await plays(THREE)).toBe('T-VOICE');
    await confirm(title);

    expect(await plays(THREE)).toBe(sound);
  });

  const doraSound = engine === 'kokoro' ? 'am_adam' : 'Z-VOICE';

  /* Carl in Book Zero, Bob linked to him, Wren (X, picked) linked to Bob, every value lent. */
  const threeUp = () => {
    writeBook(ZERO, 0, [designed('carl', 'b-uuid', { name: 'Carl' })]);
    writeBook(ONE, 1, [lent('bob', ZERO, 'carl', 'b-uuid', { name: 'Bob' })]);
    writeBook(TWO, 2, [lent('wren', ONE, 'bob', 'b-uuid')]);
    /* Dora has a voice of her own on the engine the write used, so that taking it is heard. */
    const dora = engine === 'kokoro' ? { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'am_adam' } } } : {};
    writeBook(FOUR, 4, [designed('dora', 'z-uuid', { name: 'Dora', ...dora })]);
  };
  const relinkBob = async () => {
    const res = await post(ONE, 'link-prior', {
      confirmLastVoice: true,
      sourceCharacterId: 'bob',
      targetBookId: bookId(FOUR),
      targetCharacterId: 'dora',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };

  it('from a linked row, her lender in the list: she is lent and moves with his relink', async () => {
    threeUp();

    const res = await write(TWO);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readRow(TWO, 'wren').linkedVoice.slots[engine]).toEqual(mark);

    await relinkBob();

    expect(await plays(ONE, 'bob')).toBe(doraSound);
    expect(await plays(TWO)).toBe(doraSound);
  });

  it('from a linked row, her lender not in the list: it is her own, and she keeps it', async () => {
    threeUp();
    elsewhere(ZERO, ONE, FOUR); // a link stays inside one series

    const res = await write(TWO);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readRow(TWO, 'wren').linkedVoice.slots?.[engine]).toBeUndefined();

    await relinkBob();

    expect(await plays(ONE, 'bob')).toBe(doraSound);
    expect(await plays(TWO)).toBe(sound);
  });
});

describe('"All books": a clone, and a write that fails', () => {
  beforeEach(myVoices);

  it('with a clone nothing is lent: every written row has it as her own', async () => {
    chain(false, Y.lent(), row('wren', { name: 'Wren', ...linkTo(THREE) }));

    const res = await assignAll(TWO, 'lib-2');

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    for (const title of [THREE, FOUR]) {
      expect(await plays(title)).toBe('CLONE-VOICE');
      expect(readRow(title, 'wren').linkedVoice.slots?.qwen).toBeUndefined();
      expect(readRow(title, 'wren').linkedVoice.voiceUuid).toBeUndefined();
    }
  });

  it('one cast cannot be written: every cast is as before, and no follower moved', async () => {
    chain(false, Y.lent(), lent('wren', TWO, 'wren', 't-uuid'));
    elsewhere(FOUR);
    const before = [TWO, THREE, FOUR].map(castBytes);

    renameFault.dest = join(bookDir(THREE), '.audiobook', 'cast.json');
    let res: request.Response;
    try {
      res = await assignAll(TWO);
    } finally {
      renameFault.dest = '';
    }

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect([TWO, THREE, FOUR].map(castBytes)).toEqual(before);
    expect(await plays(FOUR)).toBe('T-VOICE');
  });
});

describe('the rebaseline: a clear, and a same-id row on a preset', () => {
  it.each(Object.keys(Y))('a clear reaches Y %s, who is not in the list', async (shape) => {
    chain(false, Y[shape]());
    elsewhere(THREE);

    const res = await rebaseline(TWO, null);

    expect(await plays(THREE)).toBe('none');
    expect(bookIds(res.body.followers.moved)).toEqual([bookId(THREE)]);
  });

  it('writes name and uuid on a row with no uuid, so she plays the series voice', async () => {
    chain(
      false,
      row('wren', {
        name: 'Wren',
        ttsEngine: 'kokoro',
        overrideTtsVoices: { kokoro: { name: 'af_mine' } },
      }),
    );

    await rebaseline(TWO, { engine: 'qwen', name: 'qwen-t-uuid' });

    expect(await plays(THREE)).toBe('T-VOICE');
    expect(readRow(THREE, 'wren').voiceUuid).toBe('t-uuid');
    expect(readRow(THREE, 'wren').overrideTtsVoices.qwen.name).toBe('qwen-t-uuid');
  });
});

describe.each([
  ['"All books"', async () => void (await assignAll(TWO))],
  ['the rebaseline', async () => void (await rebaseline(TWO, { engine: 'qwen', name: 'qwen-t-uuid' }))],
])('%s: staged previews', (_name, write) => {
  beforeEach(myVoices);

  it('drops the preview of a written row whose voice changed', async () => {
    const { previewVoiceIdFor } = await import('./qwen-voice.js');
    const preview = previewVoiceIdFor('qwen-z-uuid', bookId(THREE), 'wren');
    chain(false, LEFT_BE['a designed voice of her own'].y());
    writePt(preview, 'PREVIEW');

    await write();

    expect(() => readPt(preview)).toThrow('ENOENT');
  });
});

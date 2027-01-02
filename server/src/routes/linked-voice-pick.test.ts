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
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { readFileSync } from 'node:fs';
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
    .send({ override: null, ...body });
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
  return engine === 'qwen' ? readPt(qwenStorageKey(s as never, s.id)) : held.name;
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
    .send({ override: { engine: 'kokoro', name }, bookId: bookId(ONE), characterId: 'wren' });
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

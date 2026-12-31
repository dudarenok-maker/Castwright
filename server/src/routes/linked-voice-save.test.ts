/* Plan 317: what a cast row keeps of the voice it had through its link. "Plays" is checked by the
   bytes of the file a render would read. */
import {
  setupOwnVoiceApp,
  lockFault,
  writeBook,
  writePt,
  row,
  designed,
  libraryEntry,
  libSlot,
  post,
  readRow,
  readRows,
  readPt,
  bookDir,
  bookId,
  stateOf,
  app,
  QWEN_KEY,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

setupOwnVoiceApp();

const BOB = 'Bob Book';
const WREN = 'Wren Book';
const LATER = 'Third Book';

const from = (book: string, characterId: string, extra: Row = {}) => ({
  bookId: bookId(book),
  characterId,
  bookTitle: book,
  confidence: 1,
  ...extra,
});

/** Wren, linked to Bob and on his id, with `extra` of a voice. */
const linkedWren = (extra: Row = {}, link: Row = {}): Row => ({
  ...row('wren', { name: 'Wren', voiceStyle: undefined }),
  voiceId: 'bob',
  voiceState: 'reused',
  matchedFrom: from(BOB, 'bob', link),
  ...extra,
});
const qwen = (uuid: string): Row => ({
  voiceUuid: uuid,
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
});
const kokoro = (name: string): Row => ({
  ttsEngine: 'kokoro',
  overrideTtsVoices: { kokoro: { name } },
});
const markOfBob = (values: Row): Row => ({
  linkedVoice: { from: { bookId: bookId(BOB), characterId: 'bob' }, ...values },
});
const bobDesigned = (extra: Row = {}) => designed('bob', 'bob-uuid', { name: 'Bob', ...extra });

function books(bob: Row, wren: Row, more: Row[] = []) {
  writePt('qwen-bob-uuid', 'BOB-VOICE');
  writePt('qwen-wren-uuid', 'WREN-VOICE');
  writeBook(BOB, 1, [bob, ...more]);
  writeBook(WREN, 2, [wren]);
}

/** The reasons a link is out of date while both books are not known to differ in language. */
const REASONS: Record<string, () => void> = {
  'the other book moved to another series': () => stateOf(BOB, { series: 'Elsewhere' }),
  'the other book is now the later one': () => stateOf(BOB, { seriesPosition: 9 }),
  'a language is not known': () => stateOf(BOB, { language: undefined }),
};
const later = REASONS['the other book is now the later one'];

/** The run start of an analysis, as both jobs run it. */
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
}

async function rendered(title: string, id: string): Promise<Row> {
  const { castAsRendered } = await import('../tts/cast-as-rendered.js');
  return (await castAsRendered(readRows(title) as never)).find((r) => r.id === id) as Row;
}

/** What a render of the row plays: the bytes of a Qwen file, or a preset's name. */
async function plays(title: string, id: string): Promise<string> {
  const { qwenStorageKey } = await import('../tts/voice-mapping.js');
  const r = await rendered(title, id);
  const slot = r.overrideTtsVoices?.[r.ttsEngine];
  if (!slot) return 'automatic';
  if (r.ttsEngine !== 'qwen') return slot.name;
  return readPt(
    slot.libraryUuid ? `qwen-${slot.libraryUuid}` : qwenStorageKey(r as never, r.id),
  );
}

const voiceFiles = async () => {
  const { qwenVoicePtPath } = await import('../workspace/paths.js');
  return readdirSync(dirname(qwenVoicePtPath('any'))).sort();
};

const expectUnlinked = (r: Row) => {
  expect(r.matchedFrom).toBeUndefined();
  expect(r.linkedVoice).toBeUndefined();
  expect(r.voiceState).toBe('generated');
  expect(r.voiceId).toBe(r.id);
  expect(r.ownVoiceId).toBe(r.id);
};

interface Case {
  bob: () => Row;
  wren: () => Row;
  sound: string;
  /** Her `voiceUuid` afterwards; absent: none. */
  uuid?: string;
  library?: true;
}

const myVoiceBob = () => bobDesigned({ ...libSlot, voiceUuid: 'bob-uuid' });
const kokoroBob = () =>
  bobDesigned({
    ttsEngine: 'kokoro',
    overrideTtsVoices: {
      qwen: { name: 'qwen-bob-uuid' },
      kokoro: { name: 'af_heart' },
    },
  });

const CASES: Record<string, Case> = {
  'a lent designed voice, stored': {
    bob: bobDesigned,
    wren: () =>
      linkedWren({
        ...qwen('bob-uuid'),
        ...markOfBob({ voiceUuid: 'bob-uuid', slots: { qwen: { name: 'qwen-bob-uuid' } } }),
      }),
    sound: 'BOB-VOICE',
    uuid: 'bob-uuid',
  },
  'a lent designed voice, not stored': {
    bob: bobDesigned,
    wren: () => linkedWren(),
    sound: 'BOB-VOICE',
    uuid: 'bob-uuid',
  },
  'a lent My voice, stored beside the uuid of the other': {
    bob: myVoiceBob,
    wren: () => linkedWren({ ...libSlot, voiceUuid: 'bob-uuid' }),
    sound: 'LIB-VOICE',
    library: true,
  },
  'a lent My voice, not stored': {
    bob: myVoiceBob,
    wren: () => linkedWren({ voiceUuid: 'bob-uuid' }),
    sound: 'LIB-VOICE',
    library: true,
  },
  'a lent Kokoro voice, stored beside the uuid of the other': {
    bob: () => bobDesigned({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_heart' } } }),
    wren: () => linkedWren({ ...kokoro('af_heart'), voiceUuid: 'bob-uuid' }),
    sound: 'af_heart',
  },
  'a lent Kokoro voice, not stored': {
    bob: kokoroBob,
    wren: () => linkedWren(),
    sound: 'af_heart',
    uuid: 'bob-uuid',
  },
  'her own designed voice': {
    bob: bobDesigned,
    wren: () => linkedWren(qwen('wren-uuid')),
    sound: 'WREN-VOICE',
    uuid: 'wren-uuid',
  },
  'a voice designed for her and never saved': {
    bob: bobDesigned,
    wren: () => linkedWren({ voiceUuid: 'wren-uuid', ttsEngine: 'qwen' }),
    sound: 'WREN-VOICE',
    uuid: 'wren-uuid',
  },
  'her own Kokoro voice beside a lent designed one': {
    bob: bobDesigned,
    wren: () =>
      linkedWren({
        voiceUuid: 'bob-uuid',
        ttsEngine: 'kokoro',
        overrideTtsVoices: { qwen: { name: 'qwen-bob-uuid' }, kokoro: { name: 'bm_george' } },
      }),
    sound: 'bm_george',
    uuid: 'bob-uuid',
  },
  'an old row without a mark on the identical file': {
    bob: bobDesigned,
    wren: () => linkedWren(qwen('bob-uuid')),
    sound: 'BOB-VOICE',
    uuid: 'bob-uuid',
  },
  'a link made by hand': {
    bob: bobDesigned,
    wren: () => linkedWren({}, { byHand: true }),
    sound: 'BOB-VOICE',
    uuid: 'bob-uuid',
  },
};

async function world(c: Case) {
  books(c.bob(), c.wren());
  writePt('qwen-lib-1', 'LIB-VOICE');
  await libraryEntry();
}

describe('a link an analysis removes: she keeps the voice she plays, as her own', () => {
  describe.each(Object.entries(REASONS))('%s', (_reason, outdate) => {
    it.each(Object.entries(CASES))('%s', async (_name, c) => {
      await world(c);
      expect(await plays(WREN, 'wren')).toBe(c.sound);
      const files = await voiceFiles();
      outdate();

      await analyse(WREN);

      const after = readRow(WREN, 'wren');
      expectUnlinked(after);
      expect(await plays(WREN, 'wren')).toBe(c.sound);
      expect(after.voiceUuid).toBe(c.uuid);
      if (c.library) expect(after.overrideTtsVoices.qwen.libraryUuid).toBe('lib-1');
      expect(await voiceFiles()).toEqual(files);
    });
  });

  it.each(Object.entries(CASES))(
    'both languages known and different: the removal of today (%s)',
    async (_name, c) => {
      await world(c);
      stateOf(BOB, { language: 'es' });

      await analyse(WREN);

      const after = readRow(WREN, 'wren');
      expect(after.matchedFrom).toBeUndefined();
      expect(after.linkedVoice).toBeUndefined();
      expect(after.voiceState).toBe('generated');
      expect(after.voiceId).toBe('wren');
      expect(after.ownVoiceId).toBeUndefined();
      expect(after.overrideTtsVoices).toBeUndefined();
      expect(after.ttsEngine).toBeUndefined();
      expect(after.voiceUuid).toBeUndefined();
    },
  );

  it('a tuned row keeps its state, and takes the mark under her own id', async () => {
    books(bobDesigned(), linkedWren({ ...qwen('bob-uuid'), voiceState: 'tuned' }));
    later();

    await analyse(WREN);

    const after = readRow(WREN, 'wren');
    expect(after.voiceState).toBe('tuned');
    expect(after.ownVoiceId).toBe('wren');
    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
  });

  it('a row with no voice at all ends on its own id, with no mark', async () => {
    books(row('bob', { name: 'Bob' }), linkedWren());
    later();

    await analyse(WREN);

    const after = readRow(WREN, 'wren');
    expect(after.matchedFrom).toBeUndefined();
    expect(after.voiceId).toBe('wren');
    expect(after.ownVoiceId).toBeUndefined();
  });
});

/* Row 77: Bob still uses the designed voice she only had through the link. */
const ROW_77: Record<string, () => Row> = {
  'the slot stored': () => linkedWren(qwen('bob-uuid')),
  'nothing stored but the uuid of the link': () => linkedWren({ voiceUuid: 'bob-uuid' }),
  'nothing stored at all': () => linkedWren(),
};

const designInPlace = (title: string, id: string) =>
  post(title, `${id}/design-voice`, {
    modelKey: QWEN_KEY,
    sampleVoiceId: id,
    persona: 'a bright voice',
  });

const saveCast = async (title: string) => {
  const res = await request(app)
    .put(`/api/books/${bookId(title)}/state`)
    .send({ slice: 'cast', patch: { characters: readRows(title) } });
  expect(res.status).toBe(200);
};

describe('row 77: after the removal neither changes the other', () => {
  it.each(Object.entries(ROW_77))('%s: a design of the other leaves her', async (_name, wren) => {
    books(bobDesigned(), wren());
    later();
    await analyse(WREN);
    expectUnlinked(readRow(WREN, 'wren'));

    expect((await designInPlace(BOB, 'bob')).status).toBe(200);

    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
    expect(await plays(BOB, 'bob')).not.toBe('BOB-VOICE');
    await saveCast(BOB);
    await saveCast(WREN);
    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
  });

  describe.each(Object.entries(ROW_77))('%s: a design of her leaves the other', (_name, wren) => {
    it.each([
      ['confirmed', true],
      ['not confirmed', false],
    ])('her book %s', async (_state, castConfirmed) => {
      books(bobDesigned(), wren());
      later();
      await analyse(WREN);
      stateOf(WREN, { castConfirmed });
      const bob = readRow(BOB, 'bob');

      expect((await designInPlace(WREN, 'wren')).status).toBe(200);

      const hers = await plays(WREN, 'wren');
      expect(hers).not.toBe('BOB-VOICE');
      expect(await plays(BOB, 'bob')).toBe('BOB-VOICE');
      expect(readRow(BOB, 'bob')).toEqual(bob);
      await saveCast(BOB);
      await saveCast(WREN);
      expect(await plays(WREN, 'wren')).toBe(hers);
      expect(await plays(BOB, 'bob')).toBe('BOB-VOICE');
    });
  });
});

/* A designed voice with no uuid: its file goes by the voice id, which the removal changes. */
const bobWithoutUuid = () =>
  row('bob', {
    name: 'Bob',
    ttsEngine: 'qwen',
    overrideTtsVoices: {
      qwen: { name: 'qwen-bob', variants: { angry: { name: 'qwen-bob__angry' } } },
    },
  });
function booksWithoutUuid(wren: Row = linkedWren()) {
  books(bobWithoutUuid(), wren);
  writePt('qwen-bob', 'OLD-VOICE');
  writePt('qwen-bob__angry', 'OLD-ANGRY');
  later();
}

describe('a voice without a uuid gets one, with a copy of its file', () => {
  it.each([
    ['not stored', () => linkedWren()],
    [
      'stored',
      () =>
        linkedWren({
          ttsEngine: 'qwen',
          overrideTtsVoices: bobWithoutUuid().overrideTtsVoices,
        }),
    ],
  ])('%s: emotions included, and the slot name goes with it', async (_name, wren) => {
    booksWithoutUuid(wren());

    await analyse(WREN);

    const after = readRow(WREN, 'wren');
    expectUnlinked(after);
    const key = `qwen-${after.voiceUuid}`;
    expect(after.overrideTtsVoices.qwen.name).toBe(key);
    expect(after.overrideTtsVoices.qwen.variants).toEqual({ angry: { name: `${key}__angry` } });
    expect(await plays(WREN, 'wren')).toBe('OLD-VOICE');
    expect(readPt(`${key}__angry`)).toBe('OLD-ANGRY');

    expect((await designInPlace(BOB, 'bob')).status).toBe(200);
    expect(await plays(WREN, 'wren')).toBe('OLD-VOICE');
  });

  it('a write that fails leaves no new file, and the link stays', async () => {
    booksWithoutUuid();
    const files = await voiceFiles();
    const before = readRow(WREN, 'wren');
    const { judgeStaleLinks } = await import('./analysis.js');
    const { materialisePriorAtRunStart } = await import('../workspace/analysis-cast-io.js');
    const staleLinkKeys = await judgeStaleLinks(bookId(WREN), readRows(WREN) as never);
    expect((await voiceFiles()).length).toBeGreaterThan(files.length);
    lockFault.armed = true;

    await expect(
      materialisePriorAtRunStart({
        bookDir: bookDir(WREN),
        bookId: bookId(WREN),
        staleLinkKeys,
        runOwnedIds: new Set(),
        ledger: {},
      }),
    ).rejects.toThrow();

    expect(await voiceFiles()).toEqual(files);
    expect(readRow(WREN, 'wren')).toEqual(before);
  });

  it('a row changed since it was judged is left for the next run, with no new file', async () => {
    booksWithoutUuid();
    const files = await voiceFiles();
    const { judgeStaleLinks } = await import('./analysis.js');
    const { materialisePriorAtRunStart } = await import('../workspace/analysis-cast-io.js');
    const staleLinkKeys = await judgeStaleLinks(bookId(WREN), readRows(WREN) as never);
    writeBook(WREN, 2, [linkedWren(kokoro('bm_george'))]);

    await materialisePriorAtRunStart({
      bookDir: bookDir(WREN),
      bookId: bookId(WREN),
      staleLinkKeys,
      runOwnedIds: new Set(),
      ledger: {},
    });

    expect(await voiceFiles()).toEqual(files);
    expect(readRow(WREN, 'wren').matchedFrom.characterId).toBe('bob');
    expect(readRow(WREN, 'wren').overrideTtsVoices).toEqual({ kokoro: { name: 'bm_george' } });
  });
});

describe('her id after the removal', () => {
  async function removed(bob: Row = bobDesigned(), wren: Row = linkedWren()) {
    books(bob, wren);
    later();
    await analyse(WREN);
    return readRow(WREN, 'wren');
  }
  const rebaselineBob = () =>
    post(BOB, 'bob/voice-override-linked', {
      override: { engine: 'qwen', name: 'qwen-bob-uuid' },
    });
  const myVoiceForAllBooks = async () => {
    writePt('qwen-lib-1', 'LIB-VOICE');
    await libraryEntry();
    const send = (confirm: Row) =>
      request(app)
        .post('/api/voice-library/lib-1/assign')
        .send({ bookId: bookId(BOB), characterId: 'bob', modelKey: QWEN_KEY, confirm });
    const asked = await send({ series: 'all' });
    const res = await send({
      replace: true,
      switchEngine: true,
      series: 'all',
      seriesDigest: asked.body.seriesDigest,
    });
    expect(res.status).toBe(200);
    expect(readRow(BOB, 'bob').overrideTtsVoices.qwen.libraryUuid).toBe('lib-1');
  };

  it.each([
    ['the series rebaseline of Bob', async () => expect((await rebaselineBob()).status).toBe(200)],
    ['a My voice for Bob in all books', myVoiceForAllBooks],
  ])('%s leaves her row and her bytes', async (_name, act) => {
    const before = await removed();
    expect(before.voiceId).toBe('wren');
    expect(before.ownVoiceId).toBe('wren');

    await act();

    expect(readRow(WREN, 'wren')).toEqual(before);
    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
  });

  it('with the same name the two are one person, and she is written', async () => {
    await removed(bobDesigned({ name: 'Wren' }));

    await myVoiceForAllBooks();

    expect(readRow(WREN, 'wren').overrideTtsVoices.qwen.libraryUuid).toBe('lib-1');
  });
});

describe('a follower of hers with nothing stored', () => {
  it('plays what she played', async () => {
    books(bobDesigned(), linkedWren());
    writeBook(LATER, 3, [
      { ...row('wren', { name: 'Wren' }), voiceId: 'bob', matchedFrom: from(WREN, 'wren') },
    ]);
    expect(await plays(LATER, 'wren')).toBe('BOB-VOICE');
    later();

    await analyse(WREN);

    expect(await plays(LATER, 'wren')).toBe('BOB-VOICE');
  });
});

describe('the voice cannot be read now: the link stays for this run', () => {
  const unchanged = async () => {
    const before = readRow(WREN, 'wren');
    await analyse(WREN);
    expect(readRow(WREN, 'wren')).toEqual(before);
  };
  const castOf = (title: string) => join(bookDir(title), '.audiobook', 'cast.json');

  it('the linked book cannot be read, and the next analysis removes the link', async () => {
    books(bobDesigned(), linkedWren());
    later();
    const cast = readFileSync(castOf(BOB), 'utf8');
    writeFileSync(castOf(BOB), '{ torn');

    await unchanged();

    writeFileSync(castOf(BOB), cast);
    await analyse(WREN);
    expectUnlinked(readRow(WREN, 'wren'));
    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
  });

  it('a My voices entry cannot be read', async () => {
    /* No manifest for this entry, and its bytes are there. */
    books(
      bobDesigned({
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'qwen-lib-torn', libraryUuid: 'lib-torn', provenance: 'designed' },
        },
      }),
      linkedWren(),
    );
    writePt('qwen-lib-torn', 'LIB-VOICE');
    later();

    await unchanged();
  });

  it('the file of a voice designed for her and never saved is missing', async () => {
    books(bobDesigned(), linkedWren({ voiceUuid: 'unsaved-uuid', ttsEngine: 'qwen' }));
    later();

    await unchanged();
  });

  it('a voice without a uuid cannot be copied', async () => {
    books(bobWithoutUuid(), linkedWren());
    later();

    await unchanged();
  });

  it('a linked row that is gone for good has nothing to give: she keeps what is stored', async () => {
    books(row('someone-else'), linkedWren(qwen('wren-uuid')));
    expect(existsSync(castOf(BOB))).toBe(true);
    later();

    await analyse(WREN);

    expectUnlinked(readRow(WREN, 'wren'));
    expect(await plays(WREN, 'wren')).toBe('WREN-VOICE');
  });
});

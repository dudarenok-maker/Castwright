/* Plan 317: what a cast row keeps of the voice it had through its link. "Plays" is checked by the
   bytes of the file a render would read. */
import {
  setupOwnVoiceApp,
  lockFault,
  castFault,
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
  engineDown,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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

/* Decision 16: both languages are known and differ, so only what is lent goes. */
const otherLanguage = () => stateOf(BOB, { language: 'es' });

/** What the row keeps. `null`: no voice at all. */
interface Kept {
  sound: string;
  uuid?: string;
  slots?: string[];
}
const KEPT: Record<string, Kept | null> = {
  'a lent designed voice, stored': null,
  'a lent designed voice, not stored': null,
  /* A My voice with no mark is her own; the other's uuid beside it goes. */
  'a lent My voice, stored beside the uuid of the other': { sound: 'LIB-VOICE', slots: ['qwen'] },
  'a lent My voice, not stored': null,
  'a lent Kokoro voice, stored beside the uuid of the other': { sound: 'af_heart', slots: ['kokoro'] },
  'a lent Kokoro voice, not stored': null,
  'her own designed voice': { sound: 'WREN-VOICE', uuid: 'wren-uuid', slots: ['qwen'] },
  'a voice designed for her and never saved': { sound: 'automatic', uuid: 'wren-uuid' },
  'her own Kokoro voice beside a lent designed one': { sound: 'bm_george', slots: ['kokoro'] },
  'an old row without a mark on the identical file': null,
  'a link made by hand': null,
};

const expectRemoved = (r: Row) => {
  expect(r.matchedFrom).toBeUndefined();
  expect(r.linkedVoice).toBeUndefined();
  expect(r.voiceState).toBe('generated');
  expect(r.voiceId).toBe(r.id);
};

describe('a link across two languages: exactly the lent values go', () => {
  it.each(Object.entries(CASES))('%s', async (name, c) => {
    await world(c);
    const files = await voiceFiles();
    const bob = readRow(BOB, 'bob');
    otherLanguage();

    await analyse(WREN);

    const after = readRow(WREN, 'wren');
    const kept = KEPT[name];
    expectRemoved(after);
    expect(after.ownVoiceId).toBe(kept ? 'wren' : undefined);
    expect(after.voiceUuid).toBe(kept?.uuid);
    expect(Object.keys(after.overrideTtsVoices ?? {})).toEqual(kept?.slots ?? []);
    expect(await plays(WREN, 'wren')).toBe(kept?.sound ?? 'automatic');
    expect(readRow(BOB, 'bob')).toEqual(bob);
    expect(await voiceFiles()).toEqual(files);
  });

  it('a lent engine choice and persona go with the lent voice', async () => {
    const marked = {
      ...qwen('bob-uuid'),
      voiceStyle: 'a deep voice',
      ...markOfBob({
        voiceUuid: 'bob-uuid',
        ttsEngine: 'qwen',
        voiceStyle: 'a deep voice',
        slots: { qwen: { name: 'qwen-bob-uuid' } },
      }),
    };
    books(bobDesigned(), linkedWren(marked));
    otherLanguage();

    await analyse(WREN);

    const after = readRow(WREN, 'wren');
    expect(after.ttsEngine).toBeUndefined();
    expect(after.voiceStyle).toBeUndefined();
  });

  it.each(['tuned', 'locked'])('a %s row loses the lent voice and keeps its state', async (state) => {
    const marked = {
      ...qwen('bob-uuid'),
      voiceState: state,
      ...markOfBob({ voiceUuid: 'bob-uuid', slots: { qwen: { name: 'qwen-bob-uuid' } } }),
    };
    books(bobDesigned(), linkedWren(marked));
    otherLanguage();

    await analyse(WREN);

    const after = readRow(WREN, 'wren');
    expect(after.voiceState).toBe(state);
    expect(after.overrideTtsVoices).toBeUndefined();
    expect(after.voiceUuid).toBeUndefined();
  });

  it('a cloned slot stays, beside a lent Kokoro voice that goes', async () => {
    const cloned = { name: 'xtts-lib-9', provenance: 'cloned' };
    const wren = linkedWren({
      ttsEngine: 'coqui',
      overrideTtsVoices: { coqui: cloned, kokoro: { name: 'af_heart' } },
      ...markOfBob({ slots: { coqui: { name: 'xtts-lib-9' }, kokoro: { name: 'af_heart' } } }),
    });
    books(kokoroBob(), wren);
    otherLanguage();

    await analyse(WREN);

    const after = readRow(WREN, 'wren');
    expect(after.overrideTtsVoices).toEqual({ coqui: cloned });
    expect(after.ownVoiceId).toBe('wren');
  });

  it('her own designed voice with no uuid gets one, so that her own id still plays it', async () => {
    const wren = linkedWren({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-bob' } } });
    books(bobDesigned(), wren);
    writePt('qwen-bob', 'WREN-OLD-VOICE');
    otherLanguage();

    await analyse(WREN);

    const after = readRow(WREN, 'wren');
    expect(after.voiceId).toBe('wren');
    expect(after.voiceUuid).toBeTruthy();
    expect(await plays(WREN, 'wren')).toBe('WREN-OLD-VOICE');
    expect(readPt('qwen-bob')).toBe('WREN-OLD-VOICE');
  });

  it('the other book is gone for good but its language differs: a row with no mark keeps all', async () => {
    books(bobDesigned(), linkedWren(kokoro('af_heart')));
    const { rmSync } = await import('node:fs');
    const { judgeStaleLinks } = await import('./analysis.js');
    const { applyStaleLinkPrune } = await import('../workspace/series-reuse-link.js');
    otherLanguage();
    const rows = readRows(WREN);
    const links = await judgeStaleLinks(bookId(WREN), rows as never);
    rmSync(bookDir(BOB), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

    await applyStaleLinkPrune(rows as never, links);

    expect(rows[0].overrideTtsVoices).toEqual({ kokoro: { name: 'af_heart' } });
    expect(rows[0].ownVoiceId).toBe('wren');
  });
});

/* The run start, then the link pass over the cast, as far as the pass goes on its own. */
async function analyseAndLink(title: string) {
  await analyse(title);
  const { linkSeriesReuseAtAnalysis } = await import('../workspace/series-reuse-link.js');
  const rows = readRows(title);
  await linkSeriesReuseAtAnalysis(bookId(title), rows as never);
  writeFileSync(
    join(bookDir(title), '.audiobook', 'cast.json'),
    JSON.stringify({ characters: rows }),
  );
}

const EARLIER = 'Earlier Book';
const earlierWren = () => {
  writePt('qwen-early-uuid', 'EARLY-VOICE');
  writeBook(EARLIER, 0, [designed('wren', 'early-uuid', { name: 'Wren' })]);
};

describe('the link pass of the same analysis', () => {
  it('after a different language and nothing left, she takes an earlier voice in hers', async () => {
    await world(CASES['a lent designed voice, stored']);
    earlierWren();
    otherLanguage();

    await analyseAndLink(WREN);

    expect(readRow(WREN, 'wren').matchedFrom.bookId).toBe(bookId(EARLIER));
    expect(await plays(WREN, 'wren')).toBe('EARLY-VOICE');
  });

  it('after a different language with a voice of her own left, she is not linked', async () => {
    await world(CASES['her own designed voice']);
    earlierWren();
    otherLanguage();

    await analyseAndLink(WREN);

    expect(readRow(WREN, 'wren').matchedFrom).toBeUndefined();
    expect(await plays(WREN, 'wren')).toBe('WREN-VOICE');
  });

  it.each([
    'her own designed voice',
    'a lent My voice, not stored',
    'a lent Kokoro voice, stored beside the uuid of the other',
  ])('she keeps her voice and gets no link, also next time: %s', async (name) => {
    const c = CASES[name];
    await world(c);
    earlierWren();
    later();

    await analyseAndLink(WREN);

    const after = readRow(WREN, 'wren');
    expectUnlinked(after);
    expect(await plays(WREN, 'wren')).toBe(c.sound);

    await analyseAndLink(WREN);

    expect(readRow(WREN, 'wren')).toEqual(after);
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

/* Decision 17: a cast save that drops the link takes no voice. */
const putCast = (title: string, characters: Row[]) =>
  request(app)
    .put(`/api/books/${bookId(title)}/state`)
    .send({ slice: 'cast', patch: { characters } });

/** The drawer's Save for a gender that no longer fits: no `matchedFrom`, no `voiceId`. With
    `withQwen` it also pins the Qwen voice it shows, as the drawer does (`withoutBorrowedVoice`,
    then the slot's name and the row's uuid). */
async function drawerRow(extra: Row = {}, withQwen = false): Promise<Row> {
  const shown = await rendered(WREN, 'wren');
  const next: Row = { ...shown, gender: 'male', voiceState: 'tuned' };
  delete next.matchedFrom;
  delete next.voiceId;
  const name = shown.ttsEngine === 'qwen' ? shown.overrideTtsVoices?.qwen?.name : undefined;
  if (withQwen && name) {
    const lent = shown.borrowedVoice ?? {};
    delete next.borrowedVoice;
    const slots = { ...next.overrideTtsVoices };
    if (lent.overrideTtsVoices?.qwen) delete slots.qwen;
    next.overrideTtsVoices = { ...slots, qwen: { ...(slots.qwen ?? {}), name } };
    next.voiceUuid = shown.voiceUuid;
  }
  return { ...next, ...extra };
}

async function save(row: Row): Promise<Row> {
  const res = await putCast(WREN, [row]);
  expect(res.status).toBe(200);
  return res.body.castVoices.find((v: Row) => v.id === 'wren');
}

const expectKept = (r: Row) => {
  expect(r.matchedFrom).toBeUndefined();
  expect(r.linkedVoice).toBeUndefined();
  expect(r.voiceId).toBe('wren');
  expect(r.ownVoiceId).toBe('wren');
  expect(r.gender).toBe('male');
};

describe.each([
  ['the plain row', false],
  ['the row with its Qwen voice pinned', true],
])('a cast save that removes the link, %s: she keeps the voice', (_shape, withQwen) => {
  it.each(Object.entries(CASES))('%s', async (_name, c) => {
    await world(c);
    const files = await voiceFiles();
    const bob = readRow(BOB, 'bob');

    const answer = await save(await drawerRow({}, withQwen));

    const after = readRow(WREN, 'wren');
    expectKept(after);
    expect(await plays(WREN, 'wren')).toBe(c.sound);
    expect(after.voiceUuid).toBe(c.uuid);
    if (c.library) expect(after.overrideTtsVoices.qwen.libraryUuid).toBe('lib-1');
    expect(answer.voiceId).toBe('wren');
    expect(answer.linkKept).toBeUndefined();
    expect(readRow(BOB, 'bob')).toEqual(bob);
    expect(await voiceFiles()).toEqual(files);
  });
});

describe('a cast save that removes the link', () => {
  it.each([
    ['qwen', { name: 'qwen-lib-9', libraryUuid: 'lib-9', provenance: 'cloned' }],
    ['coqui', { name: 'xtts-lib-9', libraryUuid: 'lib-9', provenance: 'cloned' }],
  ])('passes on no %s clone she only had through the link', async (engine, slot) => {
    books(
      row('bob', { name: 'Bob', ttsEngine: engine, overrideTtsVoices: { [engine]: slot } }),
      linkedWren(),
    );
    writePt('qwen-lib-9', 'CLONE-VOICE');

    await save(await drawerRow());

    const after = readRow(WREN, 'wren');
    expect(after.matchedFrom).toBeUndefined();
    expect(after.overrideTtsVoices).toBeUndefined();
    expect(after.voiceUuid).toBeUndefined();
  });

  it.each([
    ['still has the old voiceId', { voiceId: 'bob' }],
    ['has no voiceId', {}],
  ])('then a save from a page that %s changes neither row nor bytes', async (_name, stale) => {
    await world(CASES['a lent designed voice, not stored']);
    const page = await drawerRow();
    await save(page);
    const after = readRow(WREN, 'wren');

    await save({ ...page, ...stale });
    await save({ ...page, ...stale });

    expect(readRow(WREN, 'wren')).toEqual(after);
    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
  });

  it('then a save from a page that took the answer changes neither row nor bytes', async () => {
    await world(CASES['her own Kokoro voice beside a lent designed one']);
    const page = await drawerRow();
    const answer = await save(page);
    const after = readRow(WREN, 'wren');

    await save({ ...page, ...answer });

    expect(readRow(WREN, 'wren')).toEqual(after);
    expect(await plays(WREN, 'wren')).toBe('bm_george');
  });

  it('with a Kokoro pick in the same save: she plays the pick', async () => {
    await world(CASES['a lent designed voice, not stored']);
    const page = await drawerRow();

    await save({
      ...page,
      ttsEngine: 'kokoro',
      overrideTtsVoices: { ...page.overrideTtsVoices, kokoro: { name: 'bm_george' } },
    });

    const after = readRow(WREN, 'wren');
    expectKept(after);
    expect(await plays(WREN, 'wren')).toBe('bm_george');
  });

  it('with a newly designed voice in the same save: she plays the new one', async () => {
    await world(CASES['a lent designed voice, not stored']);
    writePt('qwen-new-uuid', 'NEW-VOICE');
    const page = await drawerRow();

    await save({
      ...page,
      ttsEngine: 'qwen',
      voiceUuid: 'new-uuid',
      overrideTtsVoices: { qwen: { name: 'qwen-new-uuid' } },
    });

    expectKept(readRow(WREN, 'wren'));
    expect(readRow(WREN, 'wren').voiceUuid).toBe('new-uuid');
    expect(await plays(WREN, 'wren')).toBe('NEW-VOICE');
  });

  it('keeps the voice across two languages', async () => {
    await world(CASES['a lent designed voice, not stored']);
    otherLanguage();

    await save(await drawerRow());

    expectKept(readRow(WREN, 'wren'));
    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
  });

  it('then a design of the other leaves her', async () => {
    await world(CASES['a lent designed voice, not stored']);
    await save(await drawerRow());

    expect((await designInPlace(BOB, 'bob')).status).toBe(200);

    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
    expect(await plays(BOB, 'bob')).not.toBe('BOB-VOICE');
  });

  it('then a design of her leaves the other', async () => {
    await world(CASES['a lent designed voice, not stored']);
    await save(await drawerRow());
    const bob = readRow(BOB, 'bob');

    expect((await designInPlace(WREN, 'wren')).status).toBe(200);

    expect(await plays(WREN, 'wren')).not.toBe('BOB-VOICE');
    expect(await plays(BOB, 'bob')).toBe('BOB-VOICE');
    expect(readRow(BOB, 'bob')).toEqual(bob);
  });

  it('gives a voice without a uuid a copy of its file', async () => {
    booksWithoutUuid();

    await save(await drawerRow());

    const after = readRow(WREN, 'wren');
    expectKept(after);
    const key = `qwen-${after.voiceUuid}`;
    expect(after.overrideTtsVoices.qwen.variants).toEqual({ angry: { name: `${key}__angry` } });
    expect(await plays(WREN, 'wren')).toBe('OLD-VOICE');
    expect((await designInPlace(BOB, 'bob')).status).toBe(200);
    expect(await plays(WREN, 'wren')).toBe('OLD-VOICE');
  });

  it('with a write that fails leaves no new file, and the link stays', async () => {
    booksWithoutUuid();
    const files = await voiceFiles();
    const before = readRow(WREN, 'wren');
    const page = await drawerRow();
    const { qwenVoicePtPath } = await import('../workspace/paths.js');
    /* The lock that would write, taken after the copy was made. */
    lockFault.armed = true;
    lockFault.when = () => readdirSync(dirname(qwenVoicePtPath('any'))).length > files.length;

    const res = await putCast(WREN, [page]);
    lockFault.when = undefined;

    expect(lockFault.armed).toBe(false);

    expect(res.status).not.toBe(200);
    expect(await voiceFiles()).toEqual(files);
    expect(readRow(WREN, 'wren')).toEqual(before);
  });

  it.each([
    [
      'the linked book cannot be read',
      () => {
        books(bobDesigned(), linkedWren(kokoro('af_heart')));
        writeFileSync(join(bookDir(BOB), '.audiobook', 'cast.json'), '{ torn');
      },
      {},
    ],
    /* The kept link gets its first mark, so it is set as made by hand. */
    ['the voice cannot be copied', () => books(bobWithoutUuid(), linkedWren()), { byHand: true }],
  ])('keeps the link and saves the rest when %s', async (_name, arrange, set) => {
    arrange();
    const before = readRow(WREN, 'wren');
    const page = await drawerRow();

    const answer = await save(page);

    const after = readRow(WREN, 'wren');
    expect(after.matchedFrom).toEqual({ ...before.matchedFrom, ...set });
    expect(after.voiceId).toBe('bob');
    expect(after.gender).toBe('male');
    expect(answer.linkKept).toBe(true);
  });
});

describe('a cast save that removes only a borrowed voice id', () => {
  it('gives a voice without a uuid a copy of its file', async () => {
    const wren = {
      ...row('wren', { name: 'Wren' }),
      voiceId: 'bob',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-bob' } },
    };
    writeBook(WREN, 2, [wren, row('bob', { name: 'Bob' })]);
    writePt('qwen-bob', 'OLD-VOICE');
    const [, bob] = readRows(WREN);
    const page: Row = { ...wren };
    delete page.voiceId;

    const res = await putCast(WREN, [page, bob]);

    expect(res.status).toBe(200);
    expect(readRow(WREN, 'wren').voiceUuid).toBeTruthy();
    expect(await plays(WREN, 'wren')).toBe('OLD-VOICE');
    expect(readPt('qwen-bob')).toBe('OLD-VOICE');
  });
});

/* Step 5a: she kept K, and the other "wren" is still on K. A design of either moves her onto a copy,
   which must not take her own-voice mark away. On a kept My voice no row is moved, and a design
   only writes the file of the row's uuid until Approve: what each of them plays stays. */
const THIRD_KEY = 'qwen-k-uuid';

const angry = { angry: { name: `${THIRD_KEY}__angry` } };
const otherWren = (slot: Row = {}): Row => designed('wren', 'k-uuid', { name: 'Wren', ...slot });

interface KeptK {
  slot: () => Row;
  sound: string;
  emotion?: true;
  library?: true;
}
const KEPT_K: Record<string, KeptK> = {
  'a designed voice': { slot: () => ({}), sound: 'K-VOICE' },
  'a designed voice with an emotion version': {
    slot: () => ({ overrideTtsVoices: { qwen: { name: THIRD_KEY, variants: angry } } }),
    sound: 'K-VOICE',
    emotion: true,
  },
  'a My voice': { slot: () => libSlot, sound: 'LIB-VOICE', library: true },
};

/** Her and her follower's cast after an analysis removed her link to the other Wren. */
async function keptK(hers: Row, others: Row) {
  writePt(THIRD_KEY, 'K-VOICE');
  writePt(`${THIRD_KEY}__angry`, 'K-ANGRY');
  writePt('qwen-lib-1', 'LIB-VOICE');
  await libraryEntry();
  writeBook(BOB, 1, [others]);
  writeBook(WREN, 2, [
    {
      ...row('wren', { name: 'Wren', voiceStyle: undefined }),
      voiceId: 'wren',
      voiceState: 'reused',
      matchedFrom: from(BOB, 'wren'),
      ...hers,
    },
  ]);
  /* An earlier Wren: the link pass would link her to this one if she had no voice of her own. */
  earlierWren();
  later();
  await analyse(WREN);
  expectUnlinked(readRow(WREN, 'wren'));
}

/** A follower of hers in a third book, everything it has lent by her. */
function addFollower() {
  const her = readRow(WREN, 'wren');
  const slots = her.overrideTtsVoices;
  writeBook(LATER, 3, [
    {
      ...row('wren', { name: 'Wren', voiceStyle: her.voiceStyle }),
      voiceId: 'wren',
      voiceState: 'reused',
      matchedFrom: from(WREN, 'wren'),
      voiceUuid: her.voiceUuid,
      ttsEngine: her.ttsEngine,
      overrideTtsVoices: slots,
      linkedVoice: {
        from: { bookId: bookId(WREN), characterId: 'wren' },
        voiceUuid: her.voiceUuid,
        ttsEngine: her.ttsEngine,
        voiceStyle: her.voiceStyle,
        slots,
      },
    },
  ]);
}

const angryBytes = (title: string) => readPt(`qwen-${readRow(title, 'wren').voiceUuid}__angry`);

const expectHerMark = () => {
  expect(readRow(WREN, 'wren').voiceId).toBe('wren');
  expect(readRow(WREN, 'wren').ownVoiceId).toBe('wren');
};

/** A whole analysis: she gets no link and keeps what she plays. */
async function expectAnalysisLeavesHer(sound: string) {
  const before = readRow(WREN, 'wren');
  await analyseAndLink(WREN);
  expect(readRow(WREN, 'wren').matchedFrom).toBeUndefined();
  expect(readRow(WREN, 'wren')).toEqual(before);
  expect(await plays(WREN, 'wren')).toBe(sound);
}

async function designOk(title: string) {
  const res = await designInPlace(title, 'wren');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** The file of the row's own uuid: what a design of it wrote. */
const designedBytes = (title: string) => readPt(`qwen-${readRow(title, 'wren').voiceUuid}`);

/** The other was designed: he has a new voice, she and her follower the one she kept. */
async function expectOtherDesigned(kept: KeptK) {
  expect(designedBytes(BOB)).not.toBe('K-VOICE');
  if (!kept.library) expect(await plays(BOB, 'wren')).not.toBe(kept.sound);
  expect(await plays(WREN, 'wren')).toBe(kept.sound);
  expect(await plays(LATER, 'wren')).toBe(kept.sound);
  if (kept.emotion) {
    expect(angryBytes(WREN)).toBe('K-ANGRY');
    expect(angryBytes(LATER)).toBe('K-ANGRY');
  }
  expectHerMark();
}

describe('a design leaves the own-voice mark on a kept voice', () => {
  describe.each(Object.entries(KEPT_K))('%s', (_name, kept) => {
    const set = async () => {
      const lent = { ...qwen('k-uuid'), ...kept.slot() };
      await keptK(lent, otherWren(kept.slot()));
      addFollower();
      expect(await plays(WREN, 'wren')).toBe(kept.sound);
      expect(await plays(LATER, 'wren')).toBe(kept.sound);
    };

    it('a design of the other, twice', async () => {
      await set();
      await designOk(BOB);
      await expectOtherDesigned(kept);
      await expectAnalysisLeavesHer(kept.sound);

      const her = readRow(WREN, 'wren');
      const files = await voiceFiles();
      await designOk(BOB);
      expect(readRow(WREN, 'wren')).toEqual(her);
      expect(await voiceFiles()).toEqual(files);
      await expectOtherDesigned(kept);

      /* Then a design of her: her follower hears it too, the other does not. */
      const other = readRow(BOB, 'wren');
      const otherSound = await plays(BOB, 'wren');
      await designOk(WREN);
      expect(await plays(LATER, 'wren')).toBe(await plays(WREN, 'wren'));
      expect(await plays(BOB, 'wren')).toBe(otherSound);
      expect(readRow(BOB, 'wren')).toEqual(other);
      /* She was alone on her copy with her follower: written in place, not moved again. */
      if (!kept.library) expect(readRow(WREN, 'wren').voiceUuid).toBe(her.voiceUuid);
      expectHerMark();
    });

    it('the analysis after a design of the other gives her no link', async () => {
      await set();
      await designOk(BOB);
      await expectAnalysisLeavesHer(kept.sound);
    });

    it.each([
      ['confirmed', true],
      ['not confirmed', false],
    ])('a design of her, her book %s', async (_state, castConfirmed) => {
      await set();
      stateOf(WREN, { castConfirmed });
      const other = readRow(BOB, 'wren');

      await designOk(WREN);

      const hers = await plays(WREN, 'wren');
      expect(designedBytes(WREN)).not.toBe(kept.sound);
      if (kept.library) expect(hers).toBe(kept.sound);
      else expect(hers).not.toBe(kept.sound);
      expect(await plays(BOB, 'wren')).toBe(kept.sound);
      expect(readPt(THIRD_KEY)).toBe('K-VOICE');
      expect(readRow(BOB, 'wren')).toEqual(other);
      /* Nothing outside an unconfirmed book changes. */
      expect(await plays(LATER, 'wren')).toBe(castConfirmed ? hers : kept.sound);
      if (kept.emotion) expect(angryBytes(BOB)).toBe('K-ANGRY');
      expectHerMark();
      await expectAnalysisLeavesHer(hers);
    });

    it('a design of the other that stops half way and runs again', async () => {
      await set();
      const followerUuid = readRow(LATER, 'wren').voiceUuid;
      /* The move writes the follower first: the next lock, hers, times out. */
      lockFault.armed = true;
      lockFault.when = () => readRow(LATER, 'wren').voiceUuid !== followerUuid;
      const stopped = await designInPlace(BOB, 'wren');
      const fired = !lockFault.armed;
      lockFault.armed = false;
      lockFault.when = undefined;
      expect(fired).toBe(!kept.library);
      if (fired) {
        expect(stopped.status).not.toBe(200);
        expect(await plays(WREN, 'wren')).toBe(kept.sound);
        expectHerMark();
      }

      await designOk(BOB);

      await expectOtherDesigned(kept);
      await expectAnalysisLeavesHer(kept.sound);
    });

    it('a design of the other while her cast.json is missing at the move', async () => {
      await set();
      Object.assign(castFault, { from: 'writeMembers', book: WREN, skip: 0 });

      await designOk(BOB);

      expect(castFault.from === '').toBe(!kept.library); // the fault fired
      castFault.from = '';
      await expectOtherDesigned(kept);
      await expectAnalysisLeavesHer(kept.sound);
    });
  });

  it('a kept Kokoro voice: a design of the other leaves her row byte for byte', async () => {
    /* His designed voice is newer than the removal: she took no Qwen slot from him. */
    await keptK(kokoro('af_heart'), row('wren', { name: 'Wren', ...kokoro('af_heart') }));
    writeBook(BOB, 1, [otherWren()]);
    const her = readFileSync(join(bookDir(WREN), '.audiobook', 'cast.json'), 'utf8');

    await designOk(BOB);

    expect(readFileSync(join(bookDir(WREN), '.audiobook', 'cast.json'), 'utf8')).toBe(her);
    expect(await plays(WREN, 'wren')).toBe('af_heart');
    await expectAnalysisLeavesHer('af_heart');
  });
});

/* Step 5b: a pick or an Auto by voice id. Both books have a Wren with the id `wren`. */

/** As the drawer sends it: the series, and the row it was opened on. */
const byId = async (title: string, override: Row | null, extra: Row = {}) => {
  const res = await request(app)
    .put('/api/voices/wren/override')
    .send({ confirmLastVoice: true, override, scope: 'series', bookId: bookId(title), characterId: 'wren', ...extra });
  expect([200, 204], JSON.stringify(res.body)).toContain(res.status);
};

const PICKS: Record<string, Row | null> = {
  'a Kokoro pick': { engine: 'kokoro', name: 'am_adam' },
  'a Coqui pick': { engine: 'coqui', name: 'Ana Florence' },
  Auto: null,
};

const wrenRow = (extra: Row = {}): Row => row('wren', { name: 'Wren', voiceId: 'wren', ...extra });
const kept = (extra: Row): Row => wrenRow({ ownVoiceId: 'wren', ...extra });

const HERS: Record<string, { her: () => Row; sound: string }> = {
  'a designed voice': { her: () => kept(qwen('wren-uuid')), sound: 'WREN-VOICE' },
  'a My voice': { her: () => kept(libSlot), sound: 'LIB-VOICE' },
  'a Kokoro voice': { her: () => kept(kokoro('af_heart')), sound: 'af_heart' },
};

async function namesakes(her: Row, other: Row, later?: Row) {
  writePt('qwen-bob-uuid', 'BOB-VOICE');
  writePt('qwen-wren-uuid', 'WREN-VOICE');
  writePt('qwen-lib-1', 'LIB-VOICE');
  await libraryEntry();
  writeBook(BOB, 1, [other]);
  writeBook(WREN, 2, [her]);
  if (later) writeBook(LATER, 3, [later]);
}

/** A row linked to the Wren of `book`, with `values` of a voice, all of them lent. */
const lentBy = (book: string, values: Row, extra: Row = {}): Row =>
  wrenRow({
    voiceState: 'reused',
    matchedFrom: from(book, 'wren'),
    ...values,
    linkedVoice: {
      from: { bookId: bookId(book), characterId: 'wren' },
      voiceUuid: values.voiceUuid,
      ttsEngine: values.ttsEngine,
      slots: values.overrideTtsVoices,
    },
    ...extra,
  });

const otherRow = () => wrenRow(qwen('bob-uuid'));
const picked = (override: Row | null) => (override ? { [override.engine]: { name: override.name } } : undefined);

describe.each(Object.entries(PICKS))('%s by voice id', (_pick, override) => {
  it.each(Object.entries(HERS))('row 78: started at the other, she keeps %s', async (_name, hers) => {
    await namesakes(hers.her(), otherRow());
    const before = readRow(WREN, 'wren');

    await byId(BOB, override);

    expect(readRow(WREN, 'wren')).toEqual(before);
    expect(await plays(WREN, 'wren')).toBe(hers.sound);
    expect(readRow(BOB, 'wren').overrideTtsVoices?.[override?.engine ?? 'qwen']).toEqual(
      picked(override)?.[override!.engine],
    );
  });

  it('row 78: started at her, the other keeps his and her follower goes along', async () => {
    await namesakes(kept(qwen('wren-uuid')), otherRow(), lentBy(WREN, qwen('wren-uuid')));
    const other = readRow(BOB, 'wren');

    await byId(WREN, override);

    expect(readRow(BOB, 'wren')).toEqual(other);
    for (const title of [WREN, LATER]) {
      expect(readRow(title, 'wren').overrideTtsVoices?.[override?.engine ?? 'qwen']).toEqual(
        picked(override)?.[override!.engine],
      );
    }
  });

  it('leaves her follower byte for byte when it starts at the other', async () => {
    await namesakes(kept(qwen('wren-uuid')), otherRow(), lentBy(WREN, qwen('wren-uuid')));
    const follower = readFileSync(join(bookDir(LATER), '.audiobook', 'cast.json'), 'utf8');

    await byId(BOB, override);

    expect(readFileSync(join(bookDir(LATER), '.audiobook', 'cast.json'), 'utf8')).toBe(follower);
    expect(await plays(LATER, 'wren')).toBe('WREN-VOICE');
  });

  it('leaves the other as he is when it starts at her follower', async () => {
    await namesakes(kept(qwen('wren-uuid')), otherRow(), lentBy(WREN, qwen('wren-uuid')));
    const other = readRow(BOB, 'wren');

    await byId(LATER, override);

    expect(readRow(BOB, 'wren')).toEqual(other);
  });

  it('leaves a linked row with a Kokoro voice of her own, beside a lent Qwen voice', async () => {
    const hers = lentBy(BOB, qwen('bob-uuid'), {
      ttsEngine: 'kokoro',
      overrideTtsVoices: { kokoro: { name: 'af_heart' }, qwen: { name: 'qwen-bob-uuid' } },
    });
    hers.linkedVoice = {
      from: hers.linkedVoice.from,
      voiceUuid: 'bob-uuid',
      slots: { qwen: { name: 'qwen-bob-uuid' } },
    };
    await namesakes(hers, otherRow());
    const before = readRow(WREN, 'wren');

    await byId(BOB, override);

    /* Step 25: an Auto clears his voice, so what she was lent of it goes with it (row 26).
       Step 27: after a pick the follow step fills an engine she has nothing on, lent. */
    const expected = structuredClone(before);
    if (override?.engine === 'coqui') {
      expected.overrideTtsVoices.coqui = { name: override.name };
      expected.linkedVoice.slots.coqui = { name: override.name };
    }
    if (!override) {
      delete expected.voiceUuid;
      delete expected.overrideTtsVoices.qwen;
      expected.linkedVoice = { from: before.linkedVoice.from };
    }
    expect(readRow(WREN, 'wren')).toEqual(expected);
    expect(await plays(WREN, 'wren')).toBe('af_heart');
  });

  /* Step 24b: the character she is linked to has no Kokoro voice, so hers did not come from him. */
  it('leaves a linked row without a mark that plays a voice he has not', async () => {
    await namesakes(
      wrenRow({ matchedFrom: from(BOB, 'wren'), voiceState: 'reused', ...kokoro('af_heart') }),
      otherRow(),
    );
    const before = readRow(WREN, 'wren');

    await byId(BOB, override);

    /* Step 27: the walk passes her over, and the follow step of a pick fills what she had nothing
       on: his Qwen voice, and a Coqui pick, all lent. Her Kokoro voice stays hers. */
    const expected = structuredClone(before);
    if (override) {
      const coqui = override.engine === 'coqui' ? { coqui: { name: override.name } } : {};
      const gaps = { ...coqui, qwen: { name: 'qwen-bob-uuid' } };
      Object.assign(expected.overrideTtsVoices, gaps);
      expected.voiceUuid = 'bob-uuid';
      expected.matchedFrom.byHand = true;
      expected.linkedVoice = {
        from: { bookId: bookId(BOB), characterId: 'wren' },
        voiceUuid: 'bob-uuid',
        slots: gaps,
      };
    }
    expect(readRow(WREN, 'wren')).toEqual(expected);
    expect(await plays(WREN, 'wren')).toBe('af_heart');
  });

  it('writes a linked row without a mark that plays the voice he has', async () => {
    await namesakes(
      wrenRow({ matchedFrom: from(BOB, 'wren'), voiceState: 'reused', ...kokoro('af_heart') }),
      wrenRow(kokoro('af_heart')),
    );

    await byId(BOB, override);

    expect(readRow(WREN, 'wren').overrideTtsVoices?.[override?.engine ?? 'kokoro']).toEqual(
      picked(override)?.[override!.engine],
    );
  });

  it('still reaches all three rows of an old cast with no own-voice mark', async () => {
    const old = () => wrenRow({ voiceId: 'v_wren', ...kokoro('af_heart') });
    await namesakes(old(), old(), old());

    const res = await request(app)
      .put('/api/voices/v_wren/override')
      .send({ confirmLastVoice: true, override, scope: 'series', bookId: bookId(BOB), characterId: 'wren' });

    expect([200, 204]).toContain(res.status);
    for (const title of [BOB, WREN, LATER]) {
      expect(readRow(title, 'wren').overrideTtsVoices?.[override?.engine ?? 'kokoro']).toEqual(
        picked(override)?.[override!.engine],
      );
    }
  });

  it('from a tab that names no row, passes over every kept voice', async () => {
    await namesakes(
      kept(qwen('wren-uuid')),
      otherRow(),
      lentBy(WREN, qwen('wren-uuid')),
    );
    const before = [readRow(WREN, 'wren'), readRow(LATER, 'wren')];

    await byId(BOB, override, { characterId: undefined });

    expect([readRow(WREN, 'wren'), readRow(LATER, 'wren')]).toEqual(before);
    expect(readRow(BOB, 'wren').overrideTtsVoices?.[override?.engine ?? 'qwen']).toEqual(
      picked(override)?.[override!.engine],
    );
  });

  it('is not stopped by a clone on the other when it starts at the marked one', async () => {
    const cloned = wrenRow({
      ttsEngine: 'coqui',
      overrideTtsVoices: {
        coqui: { name: 'xtts-lib-9', libraryUuid: 'lib-9', provenance: 'cloned' },
      },
    });
    await namesakes(kept(qwen('wren-uuid')), cloned);
    const other = readRow(BOB, 'wren');

    await byId(WREN, override);

    expect(readRow(BOB, 'wren')).toEqual(other);
    expect(readRow(WREN, 'wren').overrideTtsVoices?.[override?.engine ?? 'qwen']).toEqual(
      picked(override)?.[override!.engine],
    );
  });
});

describe.each(['the other', 'her'])('row 78 after a design of %s', (designedOne) => {
  describe.each(['a designed voice', 'a My voice'])('she kept %s', (name) => {
    it.each(['a Kokoro pick', 'Auto'])('%s on the other leaves her', async (pick) => {
      await namesakes(HERS[name].her(), otherRow());
      await designOk(designedOne === 'her' ? WREN : BOB);
      const before = readRow(WREN, 'wren');
      const sound = await plays(WREN, 'wren');

      await byId(BOB, PICKS[pick]);

      expect(readRow(WREN, 'wren')).toEqual(before);
      expect(await plays(WREN, 'wren')).toBe(sound);
    });
  });
});

describe('the rule for strangers', () => {
  const X = WREN;
  const Y = LATER;
  type At = [string, string];

  const link = (book: string, id: string): Row => ({ matchedFrom: from(book, id) });
  /** A linked row whose `lent` values came from `book`'s row `id`. */
  const marked = (book: string, id: string, values: Row, lent: Row): Row => ({
    ...link(book, id),
    ...values,
    linkedVoice: { from: { bookId: bookId(book), characterId: id }, ...lent },
  });
  const allLent = (v: Row): Row => ({
    voiceUuid: v.voiceUuid,
    ttsEngine: v.ttsEngine,
    slots: v.overrideTtsVoices,
  });
  const follows = (book: string, id: string, values: Row) =>
    marked(book, id, values, allLent(values));

  const bob = () => row('bob', { ...qwen('bob-uuid') });
  const own = (id: string, values: Row) => row(id, { voiceId: id, ownVoiceId: id, ...values });

  async function is(
    at: At,
    other: At,
    design: boolean,
    stranger: boolean,
  ): Promise<void> {
    const { strangersTo } = await import('../workspace/series-voice-group.js');
    const test = await strangersTo({ bookDir: bookDir(at[0]), characterId: at[1] }, { design });
    expect(
      test(readRow(other[0], other[1]), bookDir(other[0])),
      `from ${at.join(' ')} to ${other.join(' ')}, ${design ? 'design' : 'pick'}`,
    ).toBe(stranger);
  }

  function write(...rowsByBook: [string, Row[]][]) {
    for (const uuid of ['bob-uuid', 'wren-uuid']) writePt(`qwen-${uuid}`, uuid);
    rowsByBook.forEach(([title, rows], i) => writeBook(title, i + 1, rows));
  }

  it.each([false, true])('a follower with a lent voice belongs to a kept one (design %s)', async (design) => {
    const hers = qwen('wren-uuid');
    write(
      [BOB, [row('o', { ...qwen('bob-uuid') })]],
      [X, [own('x', hers)]],
      [Y, [row('y', follows(X, 'x', hers))]],
    );
    await is([BOB, 'o'], [X, 'x'], design, true);
    await is([BOB, 'o'], [Y, 'y'], design, true);
    await is([X, 'x'], [BOB, 'o'], design, true);
    await is([Y, 'y'], [BOB, 'o'], design, true);
    await is([X, 'x'], [Y, 'y'], design, false);
    await is([Y, 'y'], [X, 'x'], design, false);
  });

  it.each([false, true])('Y2 and Y, with a voice of her own, belong together (design %s)', async (design) => {
    const hers = qwen('wren-uuid');
    write(
      [BOB, [bob()]],
      /* Y is linked to Bob and nothing of hers came from him. */
      [X, [row('y', marked(BOB, 'bob', hers, {}))]],
      [Y, [row('y2', follows(X, 'y', hers))]],
    );
    await is([X, 'y'], [Y, 'y2'], design, false);
    await is([Y, 'y2'], [X, 'y'], design, false);
    await is([X, 'y'], [BOB, 'bob'], design, true);
    await is([Y, 'y2'], [BOB, 'bob'], design, true);
    await is([BOB, 'bob'], [X, 'y'], design, true);
    await is([BOB, 'bob'], [Y, 'y2'], design, true);
  });

  /** X has a Kokoro voice of her own and a Qwen voice Bob lent her, and plays `engine`; Y follows
      her with what she plays. */
  function gap(engine: 'kokoro' | 'qwen') {
    const hers: Row = {
      voiceUuid: 'bob-uuid',
      ttsEngine: engine,
      overrideTtsVoices: { kokoro: { name: 'af_heart' }, qwen: { name: 'qwen-bob-uuid' } },
    };
    const lent = { voiceUuid: 'bob-uuid', slots: { qwen: { name: 'qwen-bob-uuid' } } };
    write(
      [BOB, [bob()]],
      [X, [row('x', marked(BOB, 'bob', hers, lent))]],
      [Y, [row('y', follows(X, 'x', hers))]],
    );
  }

  it('a filled gap, she playing her own voice', async () => {
    gap('kokoro');
    await is([BOB, 'bob'], [X, 'x'], false, true);
    await is([X, 'x'], [BOB, 'bob'], false, true);
    await is([BOB, 'bob'], [X, 'x'], true, false);
    await is([X, 'x'], [BOB, 'bob'], true, true);
    await is([Y, 'y'], [BOB, 'bob'], true, true);
    await is([Y, 'y'], [X, 'x'], true, false);
    await is([X, 'x'], [Y, 'y'], true, false);
  });

  it('a filled gap she plays: a design that starts at her reaches Bob', async () => {
    gap('qwen');
    await is([BOB, 'bob'], [X, 'x'], false, true);
    await is([X, 'x'], [BOB, 'bob'], false, true);
    await is([X, 'x'], [BOB, 'bob'], true, false);
    await is([BOB, 'bob'], [X, 'x'], true, false);
  });

  it('a designed voice not saved yet is her own, unless it is the uuid of the link', async () => {
    write(
      [BOB, [bob()]],
      [X, [row('x', marked(BOB, 'bob', { voiceUuid: 'wren-uuid' }, {}))]],
      [Y, [row('y', marked(BOB, 'bob', { voiceUuid: 'bob-uuid' }, {}))]],
    );
    await is([BOB, 'bob'], [X, 'x'], false, true);
    await is([BOB, 'bob'], [Y, 'y'], false, false);
  });

  /* Step 24b: a linked row without a mark goes by the voice she plays. */
  it.each([false, true])('a row with no mark is a stranger only by a voice he has not (design %s)', async (design) => {
    write(
      [BOB, [bob()]],
      [X, [row('x', { ...link(BOB, 'bob'), ...kokoro('af_heart') })]],
      [Y, [row('y', { ...kokoro('af_bella') })]],
    );
    await is([BOB, 'bob'], [X, 'x'], design, true);
    await is([X, 'x'], [BOB, 'bob'], design, true);
    await is([BOB, 'bob'], [Y, 'y'], design, false);
    await is([Y, 'y'], [BOB, 'bob'], design, false);
  });

  it('without a row to start at, every row under a kept voice is one', async () => {
    const hers = qwen('wren-uuid');
    write([BOB, [bob()]], [X, [own('x', hers)]], [Y, [row('y', follows(X, 'x', hers))]]);
    const { strangersTo } = await import('../workspace/series-voice-group.js');
    for (const origin of [undefined, { bookDir: bookDir(BOB), characterId: 'bob', guessed: true as const }]) {
      const test = await strangersTo(origin, { design: false });
      expect(test(readRow(X, 'x'), bookDir(X))).toBe(true);
      expect(test(readRow(Y, 'y'), bookDir(Y))).toBe(true);
      expect(test(readRow(BOB, 'bob'), bookDir(BOB))).toBe(false);
    }
  });
});

/* Step 6a: the save of a designed voice. Both books have a Wren with the id `wren`. */

/** The drawer's Save of the row's Qwen slot; `before`: the uuid the drawer opened her with. */
const drawerSave = async (title: string, before: string | null) => {
  const r = readRow(title, 'wren');
  const res = await request(app)
    .put(`/api/voices/${r.voiceId ?? 'wren'}/override`)
    .send({
      /* A first design can leave the slot to the Save: the drawer names it by the uuid. */
      override: { engine: 'qwen', name: r.overrideTtsVoices?.qwen?.name ?? `qwen-${r.voiceUuid}` },
      scope: 'series',
      bookId: bookId(title),
      characterId: 'wren',
      voiceBefore: before === null ? null : { voiceUuid: before },
    });
  expect([200, 204], JSON.stringify(res.body)).toContain(res.status);
};

const designAndSave = async (title: string) => {
  const before = readRow(title, 'wren').voiceUuid ?? null;
  await designOk(title);
  await drawerSave(title, before);
};

const WAYS: Record<string, (title: string) => Promise<void>> = {
  'a design and its Save': designAndSave,
  'a preview, Keep and Save': async (title) => {
    const before = readRow(title, 'wren').voiceUuid ?? null;
    const staged = await post(title, 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
      persona: 'a dark voice',
      preview: true,
    });
    expect(staged.status, JSON.stringify(staged.body)).toBe(200);
    const promoted = await post(title, 'wren/promote-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
      previewVoiceId: staged.body.voiceId,
    });
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
    await drawerSave(title, before);
  },
  'a design that saves by itself': async (title) => {
    const res = await post(title, 'wren/design-voice/stream', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
      persona: 'a bright voice',
    });
    expect(res.text).toMatch(/"designed"/);
  },
};

const castBytes = (title: string) => readFileSync(join(bookDir(title), '.audiobook', 'cast.json'), 'utf8');
const rowBytes = (title: string) => JSON.stringify(readRow(title, 'wren'));

describe.each(Object.entries(WAYS))('step 6a: %s', (_way, way) => {
  it('started at the other, she keeps a designed voice that was on his file', async () => {
    await namesakes(kept(qwen('bob-uuid')), otherRow());
    const before = readRow(WREN, 'wren');

    await way(BOB);

    const after = readRow(WREN, 'wren');
    expect(after.voiceUuid).not.toBe('bob-uuid');
    expect(after).toEqual({
      ...before,
      voiceUuid: after.voiceUuid,
      overrideTtsVoices: { qwen: { name: `qwen-${after.voiceUuid}` } },
    });
    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
    expect(await plays(BOB, 'wren')).not.toBe('BOB-VOICE');
  });

  it.each(['a My voice', 'a Kokoro voice'])('started at the other, she keeps %s', async (name) => {
    await namesakes(HERS[name].her(), otherRow());
    const before = rowBytes(WREN);

    await way(BOB);

    expect(rowBytes(WREN)).toBe(before);
    expect(await plays(WREN, 'wren')).toBe(HERS[name].sound);
    expect(await plays(BOB, 'wren')).not.toBe('BOB-VOICE');
  });
});

describe('step 6a: who a save of a designed voice reaches', () => {
  const FOURTH = 'Fourth Book';
  const her = () => kept(qwen('wren-uuid'));
  const fromBob = { from: { bookId: '', characterId: 'wren' } };
  const markFrom = (book: string, id = 'wren') => ({ ...fromBob.from, bookId: bookId(book), characterId: id });

  it('started at her: she and her follower change, the other stays', async () => {
    await namesakes(her(), otherRow(), lentBy(WREN, qwen('wren-uuid')));
    const other = rowBytes(BOB);

    await designAndSave(WREN);

    expect(rowBytes(BOB)).toBe(other);
    expect(readPt('qwen-bob-uuid')).toBe('BOB-VOICE');
    expect(await plays(WREN, 'wren')).not.toBe('WREN-VOICE');
    expect(await plays(LATER, 'wren')).toBe(await plays(WREN, 'wren'));
  });

  it('started at her: a Wren of the same name with no voice yet is not given hers', async () => {
    await namesakes(her(), wrenRow());
    const other = rowBytes(BOB);

    await designAndSave(WREN);

    expect(rowBytes(BOB)).toBe(other);
    expect(await plays(WREN, 'wren')).not.toBe('WREN-VOICE');
  });

  it('started at her follower with a lent voice: she changes too, the other stays', async () => {
    await namesakes(her(), otherRow(), lentBy(WREN, qwen('wren-uuid')));
    const other = rowBytes(BOB);

    await designAndSave(LATER);

    expect(rowBytes(BOB)).toBe(other);
    expect(readPt('qwen-bob-uuid')).toBe('BOB-VOICE');
    expect(await plays(LATER, 'wren')).not.toBe('WREN-VOICE');
    expect(await plays(WREN, 'wren')).toBe(await plays(LATER, 'wren'));
  });

  it('started at the other: her follower is byte for byte as she was', async () => {
    await namesakes(her(), otherRow(), lentBy(WREN, qwen('wren-uuid')));
    const follower = castBytes(LATER);

    await designAndSave(BOB);

    expect(castBytes(LATER)).toBe(follower);
    expect(await plays(LATER, 'wren')).toBe('WREN-VOICE');
  });

  /** Y2 -> Y, with a voice of her own -> Bob. */
  async function chain() {
    const y = lentBy(BOB, qwen('wren-uuid'));
    y.linkedVoice = { from: y.linkedVoice.from };
    await namesakes(y, otherRow(), lentBy(WREN, qwen('wren-uuid')));
  }

  it('Y2 -> Y (own) -> Bob: a save at Bob leaves both', async () => {
    await chain();
    const before = [castBytes(WREN), castBytes(LATER)];

    await designAndSave(BOB);

    expect([castBytes(WREN), castBytes(LATER)]).toEqual(before);
  });

  it.each([WREN, LATER])('Y2 -> Y (own) -> Bob: a save at %s changes both and leaves Bob', async (at) => {
    await chain();
    const other = rowBytes(BOB);

    await designAndSave(at);

    expect(rowBytes(BOB)).toBe(other);
    expect(readPt('qwen-bob-uuid')).toBe('BOB-VOICE');
    expect(await plays(WREN, 'wren')).not.toBe('WREN-VOICE');
    expect(await plays(LATER, 'wren')).toBe(await plays(WREN, 'wren'));
  });

  /* A Wren linked to Bob (another name) with a voice of her own, and O, a Wren in a third book. */
  async function linkedOwnAndO(o: Row) {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writePt('qwen-o-uuid', 'O-VOICE');
    writeBook(BOB, 1, [bobDesigned()]);
    writeBook(WREN, 2, [
      linkedWren({ ...qwen('wren-uuid'), ownVoiceId: 'bob', linkedVoice: { from: markFrom(BOB, 'bob') } }),
    ]);
    writeBook(LATER, 3, [o]);
  }
  const O: Record<string, () => Row> = {
    'a designed voice': () => wrenRow(qwen('o-uuid')),
    'only a Kokoro voice': () => wrenRow(kokoro('af_bella')),
  };

  describe.each(Object.entries(O))('she is linked with a voice of her own, O has %s', (_o, o) => {
    it('a save of her design does not reach O, and she keeps her mark', async () => {
      await linkedOwnAndO(o());
      const other = rowBytes(LATER);

      await designAndSave(WREN);

      expect(rowBytes(LATER)).toBe(other);
      expect(readRow(WREN, 'wren').linkedVoice).toEqual({ from: markFrom(BOB, 'bob') });
      expect(readRow(WREN, 'wren').matchedFrom?.bookId).toBe(bookId(BOB));
    });

    it('a save of O after her design does not reach her, nor a pick or an Auto', async () => {
      await linkedOwnAndO(o());
      await designAndSave(WREN);
      const hers = rowBytes(WREN);
      const sound = await plays(WREN, 'wren');

      await designAndSave(LATER);
      expect(rowBytes(WREN)).toBe(hers);
      expect(await plays(WREN, 'wren')).toBe(sound);

      await byId(LATER, { engine: 'kokoro', name: 'am_adam' });
      expect(rowBytes(WREN)).toBe(hers);
      await byId(LATER, null);
      expect(rowBytes(WREN)).toBe(hers);
      expect(await plays(WREN, 'wren')).toBe(sound);
    });
  });

  /* Bob is the Wren of the first book. She is linked to him and has both engines' voices: the
     Qwen one is his, the Kokoro one her own. `plays`: the engine she speaks with. */
  const both = (uuid: string, engine: 'kokoro' | 'qwen'): Row => ({
    voiceUuid: uuid,
    ttsEngine: engine,
    overrideTtsVoices: { kokoro: { name: 'af_heart' }, qwen: { name: `qwen-${uuid}` } },
  });
  async function gap(engine: 'kokoro' | 'qwen', uuid = 'bob-uuid', bob: Row = otherRow()) {
    const x = lentBy(BOB, both(uuid, engine));
    x.linkedVoice = {
      from: markFrom(BOB),
      voiceUuid: 'bob-uuid',
      ...(engine === 'qwen' ? { ttsEngine: 'qwen' } : {}),
      slots: { qwen: { name: 'qwen-bob-uuid' } },
    };
    await namesakes(x, bob, lentBy(WREN, both(uuid, engine)));
    writePt('qwen-o-uuid', 'O-VOICE');
    writeBook(FOURTH, 4, [wrenRow(qwen('o-uuid'))]);
  }
  /** Bob with a Kokoro voice he plays: a save that reaches him shows in his row. */
  const kokoroSpeaker = (): Row => wrenRow(both('bob-uuid', 'kokoro'));

  it('a filled gap: a save of O leaves her and her follower', async () => {
    await gap('kokoro');
    const before = [castBytes(WREN), castBytes(LATER)];

    await designAndSave(FOURTH);

    expect([castBytes(WREN), castBytes(LATER)]).toEqual(before);
  });

  it('a filled gap: a save of Bob fills it, and she and her follower stay on Kokoro', async () => {
    await gap('kokoro');

    await designAndSave(BOB);

    expect(await plays(BOB, 'wren')).not.toBe('BOB-VOICE');
    for (const title of [WREN, LATER]) {
      const r = readRow(title, 'wren');
      expect(r.ttsEngine, title).toBe('kokoro');
      expect(readPt(r.overrideTtsVoices.qwen.name), title).toBe(await plays(BOB, 'wren'));
      expect(await plays(title, 'wren'), title).toBe('af_heart');
    }
  });

  /* The follow step puts a follower's engine back after a save, so the rows above stay green when
     the save sets it on every row. It moves no locked row: only here is that seen. */
  it('a save at a lent follower of Bob leaves the engine of her locked sibling with a Kokoro voice', async () => {
    const sibling = lentBy(BOB, both('bob-uuid', 'kokoro'), { voiceState: 'locked' });
    sibling.linkedVoice = {
      from: markFrom(BOB),
      voiceUuid: 'bob-uuid',
      slots: { qwen: { name: 'qwen-bob-uuid' } },
    };
    await namesakes(lentBy(BOB, both('bob-uuid', 'qwen')), otherRow(), sibling);

    await designAndSave(WREN);

    expect(readRow(LATER, 'wren').ttsEngine).toBe('kokoro');
    expect(await plays(LATER, 'wren')).toBe('af_heart');
  });

  it.each([WREN, LATER])('a filled gap: a save of her design at %s leaves Bob', async (at) => {
    await gap('kokoro', 'bob-uuid', kokoroSpeaker());
    const bob = rowBytes(BOB);

    await drawerSave(at, 'bob-uuid');

    expect(rowBytes(BOB)).toBe(bob);
  });

  it.each([WREN, LATER])('with a file of her own, a save of her design at %s leaves Bob', async (at) => {
    await gap('kokoro', 'wren-uuid', kokoroSpeaker());
    const bob = rowBytes(BOB);

    await drawerSave(at, 'bob-uuid');

    expect(rowBytes(BOB)).toBe(bob);
    expect(readPt('qwen-bob-uuid')).toBe('BOB-VOICE');
  });

  it('she plays the voice Bob lent her: a save of her design changes Bob with her', async () => {
    await gap('qwen', 'bob-uuid', kokoroSpeaker());

    await designAndSave(WREN);

    expect(readRow(BOB, 'wren').ttsEngine).toBe('qwen');
    expect(await plays(BOB, 'wren')).not.toBe('BOB-VOICE');
    expect(await plays(BOB, 'wren')).toBe(await plays(WREN, 'wren'));
  });

  it('a mark that names another character on a row with no link is treated as before', async () => {
    await namesakes(wrenRow({ ownVoiceId: 'bob', ...qwen('bob-uuid') }), otherRow());

    await designAndSave(BOB);

    expect(await plays(WREN, 'wren')).not.toBe('BOB-VOICE');
    expect(await plays(WREN, 'wren')).toBe(await plays(BOB, 'wren'));
  });
});

/* Step 6b: the writes a design makes before and beside its Save (the mint of a first uuid, the
   sharing of a first design, the move off a file) ask the same rule. */

const followerOfHers = (her: Row): Row =>
  lentBy(WREN, {
    voiceUuid: her.voiceUuid,
    ttsEngine: her.ttsEngine,
    overrideTtsVoices: her.overrideTtsVoices,
  });

const DESIGN_ROUTES: Record<string, (title: string) => Promise<void>> = {
  'the drawer design': designOk,
  'Design full cast': async (title) => {
    const res = await post(title, 'design', { modelKey: QWEN_KEY, characterIds: ['wren'] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readRow(title, 'wren').voiceUuid).toBeDefined();
  },
};

describe('step 6b: a first design of the other gives a kept voice no id', () => {
  describe.each(['has a file', 'has none'])('the key of the link %s', (legacy) => {
    describe.each(Object.entries(DESIGN_ROUTES))('%s', (_route, design) => {
      it.each(['a Kokoro voice', 'a My voice'])('she and her follower keep %s', async (name) => {
        const her = HERS[name].her();
        await namesakes(her, wrenRow(), followerOfHers(her));
        if (legacy === 'has a file') writePt('qwen-wren', 'LEGACY-VOICE');
        const before = [castBytes(WREN), castBytes(LATER)];

        await design(BOB);

        expect(readRow(BOB, 'wren').voiceUuid).toBeDefined();
        expect([castBytes(WREN), castBytes(LATER)]).toEqual(before);
        expect(await plays(WREN, 'wren')).toBe(HERS[name].sound);
        expect(await plays(LATER, 'wren')).toBe(HERS[name].sound);
      });
    });
  });

  it.each(Object.keys(HERS))('Design full cast beside a designed voice leaves %s', async (name) => {
    await namesakes(HERS[name].her(), wrenRow());
    const before = castBytes(WREN);

    await DESIGN_ROUTES['Design full cast'](BOB);

    expect(castBytes(WREN)).toBe(before);
    expect(await plays(WREN, 'wren')).toBe(HERS[name].sound);
  });
});

describe('step 6b: a first design made on a follower', () => {
  async function follower(him: Row, her: Row) {
    writeBook(BOB, 1, [him]);
    writeBook(WREN, 2, [her]);
  }

  describe.each(Object.entries(DESIGN_ROUTES))('%s', (_route, design) => {
    it.each([
      ['he has no voice', {}],
      ['he has only a ready-made voice, which he lent her', kokoro('af_bella')],
    ])('is shared with him: %s', async (_when, his) => {
      await follower(wrenRow(his), lentBy(BOB, his));

      await design(WREN);

      const hers = readRow(WREN, 'wren').voiceUuid;
      expect(hers).toBeDefined();
      expect(readRow(BOB, 'wren').voiceUuid).toBe(hers);
    });

    it('is hers alone when she plays a Kokoro voice of her own', async () => {
      const her = wrenRow({
        voiceState: 'reused',
        matchedFrom: from(BOB, 'wren'),
        ...kokoro('af_heart'),
        linkedVoice: { from: { bookId: bookId(BOB), characterId: 'wren' } },
      });
      await follower(wrenRow(), her);
      const his = castBytes(BOB);

      await design(WREN);

      expect(readRow(WREN, 'wren').voiceUuid).toBeDefined();
      expect(castBytes(BOB)).toBe(his);
    });
  });
});

/* The whole matrix. The kept designed voice is on the other's file, so a design of either has to
   move her off it. */
describe('step 6b: the matrix', () => {
  const MATRIX: Record<string, { her: () => Row; sound: string; before: Row | null }> = {
    'a designed voice': {
      her: () => kept(qwen('bob-uuid')),
      sound: 'BOB-VOICE',
      before: { voiceUuid: 'bob-uuid' },
    },
    'a My voice': { her: () => kept(libSlot), sound: 'LIB-VOICE', before: { libraryUuid: 'lib-1' } },
    'a Kokoro voice': { her: () => kept(kokoro('af_heart')), sound: 'af_heart', before: null },
  };

  const save = async (title: string, name: string, voiceBefore: Row | null) => {
    const res = await request(app)
      .put('/api/voices/wren/override')
      .send({
        override: { engine: 'qwen', name },
        scope: 'series',
        bookId: bookId(title),
        characterId: 'wren',
        voiceBefore,
      });
    expect([200, 204], JSON.stringify(res.body)).toContain(res.status);
  };

  const expectMarked = () => {
    expect(readRow(WREN, 'wren').voiceId).toBe('wren');
    expect(readRow(WREN, 'wren').ownVoiceId).toBe('wren');
  };

  describe.each(Object.entries(MATRIX))('she kept %s', (_name, m) => {
    it.each(['the other', 'her'])('after a design of %s', async (designedOne) => {
      await namesakes(m.her(), otherRow());
      const atHer = designedOne === 'her';
      const at = atHer ? WREN : BOB;
      const other = readRow(BOB, 'wren');
      const start = readRow(WREN, 'wren');

      const res = await designInPlace(at, 'wren');
      expect(res.status, JSON.stringify(res.body)).toBe(200);

      expectMarked();
      if (atHer) {
        expect(readRow(BOB, 'wren')).toEqual(other);
        expect(await plays(BOB, 'wren')).toBe('BOB-VOICE');
      } else {
        expect(await plays(WREN, 'wren')).toBe(m.sound);
        if (m.sound !== 'BOB-VOICE') expect(readRow(WREN, 'wren')).toEqual(start);
      }

      let hers = readRow(WREN, 'wren');
      await save(at, res.body.voiceId, atHer ? m.before : { voiceUuid: 'bob-uuid' });
      let sound = m.sound;
      if (atHer) {
        /* Her own Save: she takes the voice she designed. */
        sound = await plays(WREN, 'wren');
        expect(sound).not.toBe('BOB-VOICE');
        expect(sound).not.toBe(m.sound);
        expect(readRow(BOB, 'wren')).toEqual(other);
        expect(await plays(BOB, 'wren')).toBe('BOB-VOICE');
        hers = readRow(WREN, 'wren');
      }

      const check = async (step: string) => {
        expectMarked();
        expect(readRow(WREN, 'wren'), step).toEqual(hers);
        expect(await plays(WREN, 'wren'), step).toBe(sound);
      };
      await check('its Save');
      await byId(BOB, PICKS['a Kokoro pick']);
      await check('a Kokoro pick on the other');
      await byId(BOB, PICKS.Auto);
      await check('an Auto on the other');
      await saveCast(BOB);
      await saveCast(WREN);
      await check('a cast save of every book');
      await analyseAndLink(BOB);
      await analyseAndLink(WREN);
      await check('a whole analysis');
    });
  });
});

/* A kept Kokoro voice beside a uuid that is also the designer's: no file of hers to move. */
describe('step 6b: the other writes on a shared key', () => {
  const her = () => kept({ voiceUuid: 'bob-uuid', ...kokoro('af_heart') });
  const bob = () => row('bob', { voiceId: 'bob', voiceUuid: 'bob-uuid' });

  async function shared() {
    writeBook(BOB, 1, [bob(), her()]);
  }
  const herRow = () => JSON.stringify(readRow(BOB, 'wren'));

  it('the slot a design stores does not go onto her', async () => {
    await shared();
    const before = herRow();

    const res = await post(BOB, 'design', { modelKey: QWEN_KEY, characterIds: ['bob'] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(readRow(BOB, 'bob').overrideTtsVoices?.qwen?.name).toBe('qwen-bob-uuid');
    expect(herRow()).toBe(before);
  });

  it('an emotion version of the other does not go onto her', async () => {
    await namesakes(her(), otherRow());
    const before = castBytes(WREN);

    const res = await post(BOB, 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
      emotion: 'angry',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(readRow(BOB, 'wren').overrideTtsVoices?.qwen?.variants?.angry).toBeDefined();
    expect(castBytes(WREN)).toBe(before);
  });
});

/* Step 7: a cast save with an unchanged link records what came through it. */
const lent = async (title: string, id = 'wren') => {
  const { lentOf } = await import('../workspace/linked-voice.js');
  return lentOf(readRow(title, id) as never);
};
const castText = (title: string) =>
  readFileSync(join(bookDir(title), '.audiobook', 'cast.json'), 'utf8');
/** A save from a page that holds what is on disk, with `extra` changed on Wren. */
async function saveWren(extra: Row = {}) {
  const res = await putCast(
    WREN,
    readRows(WREN).map((r) => (r.id === 'wren' ? { ...r, ...extra } : r)),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const herRow = () => readRow(WREN, 'wren');

/** Bob's qwen slot is the My voice, and he plays the Kokoro preset. */
const myVoiceKokoroBob = () =>
  row('bob', {
    name: 'Bob',
    ttsEngine: 'kokoro',
    overrideTtsVoices: { ...libSlot.overrideTtsVoices, kokoro: { name: 'af_heart' } },
  });
const presetWren = (extra: Row = {}) =>
  linkedWren({ overrideTtsVoices: { kokoro: { name: 'af_heart' } }, ...extra });

const LIB_MARK = { name: 'qwen-lib-1', libraryUuid: 'lib-1' };
const lentMyVoiceWren = (extra: Row = {}) =>
  linkedWren({
    ...libSlot,
    voiceUuid: 'bob-uuid',
    ...markOfBob({ voiceUuid: 'bob-uuid', slots: { qwen: LIB_MARK } }),
    ...extra,
  });

describe('#6591: the lent My voice sent back by its name alone', () => {
  const nameOnly = { qwen: { name: 'qwen-lib-1' }, kokoro: { name: 'bm_george' } };

  it('row 16: after a Kokoro pick she plays it again, whole and lent', async () => {
    await world({ bob: myVoiceBob, wren: lentMyVoiceWren, sound: 'LIB-VOICE' });
    await saveWren({
      ttsEngine: 'kokoro',
      overrideTtsVoices: { ...libSlot.overrideTtsVoices, kokoro: { name: 'bm_george' } },
    });
    expect(await plays(WREN, 'wren')).toBe('bm_george');

    await saveWren({ ttsEngine: 'qwen', overrideTtsVoices: nameOnly });

    expect(await plays(WREN, 'wren')).toBe('LIB-VOICE');
    expect(herRow().overrideTtsVoices.qwen).toEqual(libSlot.overrideTtsVoices.qwen);
    expect((await lent(WREN)).slots).toContain('qwen');
  });

  it('with no slot left on disk it comes back from the linked row', async () => {
    await world({
      bob: myVoiceBob,
      wren: () => lentMyVoiceWren({ overrideTtsVoices: undefined }),
      sound: 'LIB-VOICE',
    });

    await saveWren({ ttsEngine: 'qwen', overrideTtsVoices: nameOnly });

    expect(herRow().overrideTtsVoices.qwen).toEqual(libSlot.overrideTtsVoices.qwen);
    expect((await lent(WREN)).slots).toContain('qwen');
  });

  it('another name is taken as it comes', async () => {
    await world({ bob: myVoiceBob, wren: lentMyVoiceWren, sound: 'LIB-VOICE' });

    await saveWren({ overrideTtsVoices: { qwen: { name: 'qwen-other' } } });

    expect(herRow().overrideTtsVoices.qwen).toEqual({ name: 'qwen-other' });
  });
});

describe('a save marks what it fills', () => {
  const filledMark = () => ({
    from: { bookId: bookId(BOB), characterId: 'bob' },
    voiceUuid: 'bob-uuid',
    ttsEngine: 'qwen',
    voiceStyle: 'a bright voice',
    slots: { qwen: { name: 'qwen-bob-uuid' } },
  });

  it('the first mark of an old link: every filled value, and the link is by hand', async () => {
    books(bobDesigned(), linkedWren());

    await saveWren();

    expect(herRow().linkedVoice).toEqual(filledMark());
    expect(herRow().matchedFrom.byHand).toBe(true);
  });

  it('a row that has a mark already takes the fill, and its link is not set by hand', async () => {
    books(bobDesigned(), linkedWren(markOfBob({})));

    await saveWren();

    expect(herRow().linkedVoice).toEqual(filledMark());
    expect(herRow().matchedFrom.byHand).toBeUndefined();
  });

  it('a first link made by a save: every filled value is lent, and the link is not by hand', async () => {
    books(bobDesigned(), { ...row('wren', { name: 'Wren', voiceStyle: undefined }) });

    await saveWren({ voiceId: 'bob', voiceState: 'reused', matchedFrom: from(BOB, 'bob') });

    expect(herRow().overrideTtsVoices.qwen.name).toBe('qwen-bob-uuid');
    expect(herRow().linkedVoice).toEqual(filledMark());
    expect(herRow().matchedFrom.byHand).toBeUndefined();
  });

  it('an old row on the identical file gets its mark', async () => {
    books(bobDesigned(), linkedWren(qwen('bob-uuid')));

    await saveWren();

    expect(herRow().linkedVoice.voiceUuid).toBe('bob-uuid');
    expect((await lent(WREN)).slots).toEqual(['qwen']);
    expect(herRow().matchedFrom.byHand).toBe(true);
  });

  it.each([
    ['another designed file', bobDesigned, () => linkedWren(qwen('wren-uuid'))],
    ['only an equal preset', () => row('bob', { name: 'Bob', ...kokoro('af_heart') }), () => linkedWren(kokoro('af_heart'))],
    ['only an equal My voice', myVoiceBob, () => linkedWren(libSlot)],
  ])('an old row on %s gets none', async (_name, bob, wren) => {
    await world({ bob, wren, sound: '' });

    await saveWren();

    expect(herRow().linkedVoice).toBeUndefined();
    expect(herRow().matchedFrom.byHand).toBeUndefined();
  });

  it.each([
    ['the same ready-made voice, engine and persona filled', myVoiceKokoroBob, () => presetWren(), 'af_heart'],
    ['one My voice, nothing stored', myVoiceBob, () => linkedWren(), 'LIB-VOICE'],
  ])('%s: no mark, and a second save writes the same bytes', async (_name, bob, wren, sound) => {
    await world({ bob, wren, sound });

    await saveWren();

    expect(herRow().voiceStyle).toBe('a bright voice');
    expect(herRow().linkedVoice).toBeUndefined();
    expect(herRow().matchedFrom.byHand).toBeUndefined();
    expect(await plays(WREN, 'wren')).toBe(sound);
    const bytes = castText(WREN);
    await saveWren();
    expect(castText(WREN)).toBe(bytes);
  });

  it('his designed voice filled beside the same preset: everything equal is lent', async () => {
    books(kokoroBob(), presetWren({ ttsEngine: 'kokoro' }));

    await saveWren();

    expect(await lent(WREN)).toEqual({
      slots: expect.arrayContaining(['qwen', 'kokoro']),
      ttsEngine: true,
      voiceStyle: true,
    });
    expect(herRow().matchedFrom.byHand).toBe(true);
  });

  it('her own unsaved voice is not marked by the slot the fill gives her', async () => {
    books(bobDesigned(), linkedWren({ voiceUuid: 'wren-uuid', ttsEngine: 'qwen' }));

    await saveWren();

    expect((await lent(WREN)).slots).toEqual([]);
    expect(await plays(WREN, 'wren')).toBe('WREN-VOICE');
  });
});

describe('byHand is the server’s', () => {
  it('a page that does not know the field cannot remove it', async () => {
    books(bobDesigned(), linkedWren());
    await saveWren();

    await saveWren({ matchedFrom: from(BOB, 'bob') });

    expect(herRow().matchedFrom.byHand).toBe(true);
  });

  it('a save that changes the link does not carry it over', async () => {
    books(bobDesigned(), linkedWren(markOfBob({})), [designed('ann', 'bob-uuid')]);

    await saveWren({ matchedFrom: from(BOB, 'ann', { byHand: true }) });

    expect(herRow().matchedFrom.characterId).toBe('ann');
    expect(herRow().matchedFrom.byHand).toBeUndefined();
  });
});

describe('a locked row’s save makes what it changes her own', () => {
  const marked = (voiceState: string) =>
    linkedWren({
      ...kokoro('af_heart'),
      voiceStyle: 'a deep voice',
      voiceState,
      ...markOfBob({
        ttsEngine: 'kokoro',
        voiceStyle: 'a deep voice',
        slots: { kokoro: { name: 'af_heart' } },
      }),
    });
  const change = {
    voiceStyle: 'a high voice',
    overrideTtsVoices: { kokoro: { name: 'bm_george' } },
  };

  it('locked: the changed values leave the mark, also when changed back', async () => {
    books(row('bob', { name: 'Bob' }), marked('locked'));

    await saveWren(change);
    await saveWren({ voiceStyle: 'a deep voice', ...kokoro('af_heart') });

    expect(await lent(WREN)).toEqual({ slots: [], ttsEngine: true, voiceStyle: false });
  });

  it.each([
    ['locked, and the value she has written back', 'locked', {}],
    ['tuned, and changed and changed back', 'tuned', change],
  ])('%s: nothing changes in the mark', async (_name, state, first) => {
    books(row('bob', { name: 'Bob' }), marked(state));
    const mark = herRow().linkedVoice;

    await saveWren(first);
    await saveWren({ voiceStyle: 'a deep voice', ...kokoro('af_heart') });

    expect(herRow().linkedVoice).toEqual(mark);
  });
});

describe('a save and a voice that was never saved', () => {
  const unsaved = () => linkedWren({ voiceUuid: 'wren-uuid', ttsEngine: 'qwen' });
  const ptPath = async () => (await import('../workspace/paths.js')).qwenVoicePtPath('qwen-wren-uuid');

  it('point 6: her file is missing at the save and back afterwards: she plays her own', async () => {
    books(bobDesigned(), unsaved());
    const path = await ptPath();
    renameSync(path, `${path}.away`);

    await saveWren();

    renameSync(`${path}.away`, path);
    expect(herRow().voiceUuid).toBe('wren-uuid');
    expect(herRow().overrideTtsVoices).toBeUndefined();
    expect(herRow().linkedVoice).toBeUndefined();
    expect(await plays(WREN, 'wren')).toBe('WREN-VOICE');
  });

  it('a missing uuid that is the mark’s is lent, and takes the linked voice', async () => {
    books(bobDesigned(), linkedWren({ voiceUuid: 'gone-uuid', ...markOfBob({ voiceUuid: 'gone-uuid' }) }));

    await saveWren();

    expect(herRow().voiceUuid).toBe('bob-uuid');
    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
  });
});

describe('a second save with nothing changed writes the same bytes', () => {
  it.each([
    ['linked', () => linkedWren()],
    ['unlinked', () => row('wren', { name: 'Wren', ...qwen('wren-uuid') })],
    ['locked', () => linkedWren({ voiceState: 'locked' })],
    ['old and unmarked', () => linkedWren(qwen('wren-uuid'))],
  ])('%s', async (_name, wren) => {
    books(bobDesigned(), wren());
    await saveWren();
    const bytes = castText(WREN);

    await saveWren();

    expect(castText(WREN)).toBe(bytes);
  });
});

/* Step 8: an analysis and a generated persona record the mark, and the page is told from it. */
const takeBob = async (title: string, bob: Row): Promise<Row> => {
  const { takeFromLink } = await import('../workspace/linked-voice.js');
  const context = { engine: 'qwen' as const, language: 'en', shown: await rendered(title, 'wren') };
  const source = { bookId: bookId(BOB), characterId: 'bob' };
  return takeFromLink(readRow(title, 'wren') as never, bob as never, source, context as never) as Row;
};

describe('row 15: a persona the app generated on a linked row is lent', () => {
  const bob = () => bobDesigned({ voiceStyle: 'a deep voice' });
  const marked = (extra: Row = {}, mark: Row = {}) => linkedWren({ ...extra, ...markOfBob(mark) });

  const CALLERS: Record<string, () => Promise<unknown>> = {
    'Generate persona': async () => {
      const res = await post(WREN, 'wren/voice-style/generate', {});
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    },
    'Generate all personas': async () => {
      const res = await post(WREN, 'voice-style/generate-all', {});
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    },
    'Design full cast': async () => {
      const res = await post(WREN, 'design', { characterIds: ['wren'], modelKey: QWEN_KEY });
      expect(res.status).toBe(200);
      expect(res.text).not.toContain('character_failed');
    },
  };

  describe.each(Object.entries(CALLERS))('%s', (_caller, run) => {
    it('an empty persona: lent, and a link to Bob gives her his', async () => {
      books(bob(), marked());

      await run();

      expect(herRow().voiceStyle).toBe('a bright voice');
      expect((await lent(WREN)).voiceStyle).toBe(true);
      expect((await takeBob(WREN, bob())).voiceStyle).toBe('a deep voice');
    });

    it('a row without a mark gets none', async () => {
      books(bob(), linkedWren());

      await run();

      expect(herRow().voiceStyle).toBe('a bright voice');
      expect(herRow().linkedVoice).toBeUndefined();
    });
  });

  it('a lent persona generated again stays lent', async () => {
    books(bob(), marked({ voiceStyle: 'an old voice' }, { voiceStyle: 'an old voice' }));

    await CALLERS['Generate persona']();

    expect(herRow().voiceStyle).toBe('a bright voice');
    expect((await lent(WREN)).voiceStyle).toBe(true);
  });

  it('generated over a persona the user typed: not recorded as lent', async () => {
    books(bob(), marked({ voiceStyle: 'typed by hand' }));

    await CALLERS['Generate persona']();

    expect((await lent(WREN)).voiceStyle).toBe(false);
  });

  it('a persona the user typed stays hers', async () => {
    books(bob(), marked({ voiceStyle: 'typed by hand' }));

    await CALLERS['Design full cast']();

    expect(herRow().voiceStyle).toBe('typed by hand');
    expect((await takeBob(WREN, bob())).voiceStyle).toBe('typed by hand');
  });

  it('a mark for another link records nothing', async () => {
    const stale = { linkedVoice: { from: { bookId: bookId(BOB), characterId: 'ann' } } };
    books(bob(), linkedWren(stale));

    await CALLERS['Generate persona']();

    expect(herRow().linkedVoice).toEqual(stale.linkedVoice);
  });
});

/* The earlier book holds the Wren the analysis finds, and Bob, whom she is linked to later. */
const EARLIER_UUID = 'early-uuid';
const earlier = (extra: Row = {}): Row =>
  designed('wren', EARLIER_UUID, { name: 'Wren', voiceStyle: 'a calm alto', ...extra });
function analysisWorld(source: Row, hers: Row = {}) {
  writePt('qwen-early-uuid', 'EARLY-VOICE');
  writePt('qwen-bob-uuid', 'BOB-VOICE');
  writePt('qwen-lib-1', 'LIB-VOICE');
  writeBook(BOB, 1, [source, bobDesigned({ voiceStyle: 'a deep voice' })]);
  writeBook(WREN, 2, [row('wren', { name: 'Wren', voiceStyle: undefined, ...hers })]);
}
const theMark = () => herRow().linkedVoice;
const fromEarlier = () => ({ bookId: bookId(BOB), characterId: 'wren' });

describe('the link made by an analysis marks what it gives', () => {
  const SOURCES: Record<string, { source: () => Row; slots: string[]; sound: string }> = {
    'a designed voice': { source: () => earlier(), slots: ['qwen'], sound: 'EARLY-VOICE' },
    'a Kokoro voice': {
      source: () =>
        earlier({
          ttsEngine: 'kokoro',
          overrideTtsVoices: { qwen: { name: 'qwen-early-uuid' }, kokoro: { name: 'bf_emma' } },
        }),
      slots: ['kokoro', 'qwen'],
      sound: 'bf_emma',
    },
    'a My voice': { source: () => earlier(libSlot), slots: ['qwen'], sound: 'LIB-VOICE' },
  };

  it.each(Object.entries(SOURCES))('straight after it, %s is all lent', async (_name, c) => {
    analysisWorld(c.source());

    await analyseAndLink(WREN);

    const given = await lent(WREN);
    expect([...given.slots].sort()).toEqual(c.slots);
    expect(given.ttsEngine).toBe(true);
    expect(given.voiceStyle).toBe(true);
    expect(herRow().voiceUuid).toBe(EARLIER_UUID);
    expect(theMark().voiceUuid).toBe(EARLIER_UUID);
    expect(herRow().matchedFrom.byHand).toBeUndefined();
    expect(await plays(WREN, 'wren')).toBe(c.sound);

    const bobs = await takeBob(WREN, readRow(BOB, 'bob'));
    expect(bobs.overrideTtsVoices.qwen).toEqual({ name: 'qwen-bob-uuid' });
    expect(bobs.voiceUuid).toBe('bob-uuid');
    expect(bobs.voiceStyle).toBe('a deep voice');
    expect(bobs.ttsEngine).toBe('qwen');
  });

  it('a ready-made voice alone: nothing is copied, and a link to Bob fills her', async () => {
    analysisWorld(row('wren', { name: 'Wren', ...kokoro('bf_emma') }));

    await analyseAndLink(WREN);

    expect(theMark()).toEqual({ from: fromEarlier() });
    expect((await takeBob(WREN, readRow(BOB, 'bob'))).voiceUuid).toBe('bob-uuid');
  });

  it('a linked clone leaves nothing in the mark', async () => {
    const clone = { name: 'qwen-lib-9', libraryUuid: 'lib-9', provenance: 'cloned' };
    analysisWorld(earlier(), { ttsEngine: 'qwen', overrideTtsVoices: { qwen: clone } });

    await analyseAndLink(WREN);

    expect(herRow().matchedFrom.bookId).toBe(bookId(BOB));
    expect(theMark()).toEqual({ from: fromEarlier() });
  });

  it('a leftover uuid with no file that the pass replaces is lent', async () => {
    analysisWorld(earlier(), { voiceUuid: 'gone-uuid' });

    await analyseAndLink(WREN);

    expect(herRow().voiceUuid).toBe(EARLIER_UUID);
    expect((await lent(WREN)).slots).toEqual(['qwen']);
    expect(theMark().voiceUuid).toBe(EARLIER_UUID);
  });
});

describe('a character with a voice of her own keeps it through an analysis', () => {
  const HERS: Record<string, Row> = {
    saved: qwen('wren-uuid'),
    'never saved': { voiceUuid: 'wren-uuid', ttsEngine: 'qwen' },
  };

  it.each(Object.entries(HERS))('%s: the same bytes, also after a cast save', async (_name, hers) => {
    analysisWorld(earlier(), hers);
    writePt('qwen-wren-uuid', 'WREN-VOICE');

    await analyseAndLink(WREN);

    expect(herRow().matchedFrom.bookId).toBe(bookId(BOB));
    expect(herRow().voiceUuid).toBe('wren-uuid');
    expect(herRow().overrideTtsVoices.qwen).toEqual({ name: 'qwen-wren-uuid' });
    expect((await lent(WREN)).slots).toEqual([]);
    expect(theMark().voiceUuid).toBeUndefined();
    expect(await plays(WREN, 'wren')).toBe('WREN-VOICE');

    await saveWren();

    expect(await plays(WREN, 'wren')).toBe('WREN-VOICE');
  });

  it('without a uuid: she is not linked, also after a cast save', async () => {
    const hers = { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
    analysisWorld(earlier(), hers);
    writePt('qwen-wren', 'WREN-VOICE');

    await analyseAndLink(WREN);

    expect(herRow().matchedFrom).toBeUndefined();
    expect(herRow().voiceUuid).toBeUndefined();
    expect(herRow().linkedVoice).toBeUndefined();
    expect(await plays(WREN, 'wren')).toBe('WREN-VOICE');

    await saveWren();

    expect(await plays(WREN, 'wren')).toBe('WREN-VOICE');
  });

  it('a Kokoro voice and no engine: she still plays it', async () => {
    analysisWorld(earlier(), { overrideTtsVoices: { kokoro: { name: 'bm_george' } } });

    await analyseAndLink(WREN);

    expect(herRow().matchedFrom.bookId).toBe(bookId(BOB));
    expect(await plays(WREN, 'wren')).toBe('bm_george');
    expect((await lent(WREN)).slots).toEqual(['qwen']);
    expect((await lent(WREN)).ttsEngine).toBe(false);
  });
});

/* The page: what a row only borrows is told from the mark. */
const opened = async (): Promise<Row[]> => {
  const res = await request(app).get(`/api/books/${bookId(WREN)}/state`);
  expect(res.status).toBe(200);
  return res.body.cast.characters;
};
const herOpened = async () => (await opened()).find((r) => r.id === 'wren')!;
/** One save of the rows a tab holds; answers with what the save says about her. */
async function putRows(rows: Row[]): Promise<Row> {
  const res = await putCast(WREN, rows);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.castVoices.find((v: Row) => v.id === 'wren');
}

describe('borrowedVoice is the same after a save and after a reload', () => {
  const lentSlot = { name: 'qwen-bob-uuid' };
  const mark = { voiceUuid: 'bob-uuid', slots: { qwen: lentSlot } };
  const lentScalars = { voiceUuid: 'bob-uuid', ttsEngine: 'qwen', voiceStyle: 'a bright voice' };
  const all = { ...lentScalars, overrideTtsVoices: { qwen: lentSlot } };

  it.each([
    [
      'a lent stored slot',
      () =>
        linkedWren({
          ...qwen('bob-uuid'),
          voiceStyle: 'a bright voice',
          ...markOfBob({ ...mark, ttsEngine: 'qwen', voiceStyle: 'a bright voice' }),
        }),
      { ...all, ownMap: true },
    ],
    [
      'an own Kokoro voice beside a lent Qwen voice',
      () =>
        linkedWren({
          voiceUuid: 'bob-uuid',
          ttsEngine: 'kokoro',
          voiceStyle: 'typed by hand',
          overrideTtsVoices: { qwen: lentSlot, kokoro: { name: 'bm_george' } },
          ...markOfBob(mark),
        }),
      { voiceUuid: 'bob-uuid', overrideTtsVoices: { qwen: lentSlot }, ownMap: true },
    ],
    ['nothing stored', () => linkedWren(markOfBob({})), null],
  ])('%s', async (_name, wren, expected) => {
    books(bobDesigned(), wren());
    const rows = await opened();
    const before = rows.find((r) => r.id === 'wren')!.borrowedVoice;

    const answer = await putRows(rows);
    const reloaded = (await herOpened()).borrowedVoice;

    expect(before).toEqual(expected ?? all);
    expect(answer.borrowedVoice).toEqual(expected ?? all);
    /* With nothing stored the first save copies the linked voice onto the row and marks it. The
       values read the same; only a reload can see that the row now has a map. */
    expect(reloaded).toEqual(expected ?? { ...all, ownMap: true });
  });

  it('a row with no mark reads as before: what is stored is not borrowed', async () => {
    books(bobDesigned(), linkedWren({ ...qwen('wren-uuid'), voiceStyle: 'typed by hand' }));

    expect((await herOpened()).borrowedVoice).toBeUndefined();
  });

  it('a save that sends the row without its borrowed values keeps the lent slots stored', async () => {
    books(
      bobDesigned(),
      linkedWren({
        ...qwen('bob-uuid'),
        overrideTtsVoices: { qwen: lentSlot, kokoro: { name: 'af_heart' } },
        ...markOfBob({ ...mark, slots: { qwen: lentSlot, kokoro: { name: 'af_heart' } } }),
      }),
    );
    const rows = await opened();

    /* The drawer's Save with a Qwen voice of her own: `withoutBorrowedVoice`, then the pick. */
    await putRows(
      rows.map((r) => ({
        ...r,
        borrowedVoice: undefined,
        overrideTtsVoices: { qwen: { name: 'qwen-bob-uuid' } },
      })),
    );

    expect(herRow().overrideTtsVoices.kokoro).toEqual({ name: 'af_heart' });
  });
});

/* Step 9: a row moved to a copy of its voice keeps what was lent on it, lent. */
const lentSlot = (uuid: string): Row => ({ qwen: { name: `qwen-${uuid}` } });
const variantSlot = (uuid: string): Row => ({
  qwen: { name: `qwen-${uuid}`, variants: { sad: { name: `qwen-${uuid}__sad` } } },
});
/** A row on `uuid` with every value of it lent by `from`, and a Kokoro voice of her own. */
const lentOn = (uuid: string, source: { bookId: string; characterId: string }): Row => ({
  voiceUuid: uuid,
  ttsEngine: 'qwen',
  voiceStyle: 'a deep voice',
  overrideTtsVoices: { ...lentSlot(uuid), kokoro: { name: 'bm_george' } },
  linkedVoice: {
    from: source,
    voiceUuid: uuid,
    ttsEngine: 'qwen',
    voiceStyle: 'a deep voice',
    slots: lentSlot(uuid),
  },
});
const fromBob = () => ({ bookId: bookId(BOB), characterId: 'bob' });
const fromWren = () => ({ bookId: bookId(WREN), characterId: 'wren' });
/** Wren's follower in the third book: on her id, linked to her. */
const followerOfWren = (extra: Row): Row => ({
  ...row('wren', { name: 'Wren' }),
  voiceId: 'bob',
  voiceState: 'reused',
  matchedFrom: from(WREN, 'wren'),
  ...extra,
});
const ALL_LENT = { slots: ['qwen'], ttsEngine: true, voiceStyle: true };
const NOTHING_LENT = { slots: [], ttsEngine: false, voiceStyle: false };

/** What a move to a copy must leave: a new file, the old sound, the same values lent. */
async function expectMovedLent(title: string, sound: string, id = 'wren') {
  const r = readRow(title, id);
  expect(r.voiceUuid).not.toBe('k-uuid');
  expect(await lent(title, id)).toEqual(ALL_LENT);
  expect(r.linkedVoice.voiceUuid).toBe(r.voiceUuid);
  expect(r.overrideTtsVoices.kokoro).toEqual({ name: 'bm_george' });
  expect(await plays(title, id)).toBe(sound);
}

describe('step 9: a group move keeps lent values lent', () => {
  it('a left-behind follower and her follower, when another character on the file is designed', async () => {
    writePt('qwen-k-uuid', 'K-VOICE');
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writeBook(BOB, 1, [bobDesigned()]);
    writeBook(WREN, 2, [linkedWren(lentOn('k-uuid', fromBob()))]);
    writeBook(LATER, 3, [followerOfWren(lentOn('k-uuid', fromWren()))]);
    writeBook('Zed Book', 4, [designed('zed', 'k-uuid', { name: 'Zed' })]);

    const res = await designInPlace('Zed Book', 'zed');
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    await expectMovedLent(WREN, 'K-VOICE');
    await expectMovedLent(LATER, 'K-VOICE');
    expect(readRow(WREN, 'wren').voiceUuid).toBe(readRow(LATER, 'wren').voiceUuid);
  });
});

describe("step 9: Don't reuse", () => {
  /** Wren, Wren in the same book, and a follower of Wren, all on Bob's file. */
  async function declined() {
    writePt('qwen-k-uuid', 'K-VOICE');
    writeBook(BOB, 1, [designed('bob', 'k-uuid', { name: 'Bob' })]);
    writeBook(WREN, 2, [
      linkedWren(lentOn('k-uuid', fromBob())),
      linkedWren({ ...lentOn('k-uuid', fromBob()), id: 'wren-young', aliases: ['Wren'] }),
    ]);
    writeBook(LATER, 3, [
      followerOfWren(lentOn('k-uuid', fromWren())),
      /* The uuid came through the link with no slot beside it (step 8). */
      followerOfWren({
        id: 'wren-old',
        aliases: ['Wren'],
        voiceUuid: 'k-uuid',
        linkedVoice: { from: fromWren(), voiceUuid: 'k-uuid' },
      }),
    ]);

    const res = await post(WREN, 'wren/decline-voice-link', { fromBookId: bookId(BOB) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  it('her voice is her own, and her followers keep theirs as lent', async () => {
    await declined();

    const her = herRow();
    expect(her.voiceUuid).not.toBe('k-uuid');
    expect(her.matchedFrom).toBeUndefined();
    expect(her.linkedVoice).toBeUndefined();
    expect(await plays(WREN, 'wren')).toBe('K-VOICE');
    await expectMovedLent(LATER, 'K-VOICE');
    await expectMovedLent(WREN, 'K-VOICE', 'wren-young');
    const slotless = readRow(LATER, 'wren-old');
    expect(slotless.voiceUuid).toBe(her.voiceUuid);
    expect(slotless.linkedVoice.voiceUuid).toBe(her.voiceUuid);
  });

  it('a later hand-written link to the same character does not make her voice lent', async () => {
    await declined();

    writeBook(WREN, 2, [{ ...herRow(), matchedFrom: from(BOB, 'bob') }]);

    expect(await lent(WREN)).toEqual(NOTHING_LENT);
  });
});

describe('step 9: the rows an earlier "Don\'t reuse" left behind', () => {
  it('carried onto her voice: lent before, lent after, with the emotion versions', async () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writePt('qwen-k-uuid', 'K-VOICE');
    writePt('qwen-k-uuid__sad', 'K-SAD');
    writePt('qwen-own-uuid', 'OWN-VOICE');
    writePt('qwen-own-uuid__sad', 'OWN-SAD');
    writeBook(BOB, 1, [bobDesigned()]);
    writeBook(WREN, 2, [
      {
        ...designed('wren', 'own-uuid', { name: 'Wren', voiceId: 'bob' }),
        declinedVoiceFrom: [bookId(BOB)],
        declinedVoiceUuids: ['k-uuid'],
      },
    ]);
    writeBook(LATER, 3, [
      followerOfWren({ ...lentOn('k-uuid', fromWren()), overrideTtsVoices: variantSlot('k-uuid') }),
    ]);

    const res = await post(WREN, 'wren/decline-voice-link', { fromBookId: bookId(BOB) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const after = readRow(LATER, 'wren');
    expect(after.voiceUuid).toBe('own-uuid');
    expect(await lent(LATER)).toEqual(ALL_LENT);
    expect(after.overrideTtsVoices.qwen.variants.sad.name).toBe('qwen-own-uuid__sad');
    expect(readPt('qwen-own-uuid__sad')).toBe('OWN-SAD');
  });
});

describe('step 9: a design gives a row a copy of its own', () => {
  it('a mood for her alone: the voice is her own, with the emotion versions', async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
    writePt('qwen-lib-1__sad', 'LIB-SAD');
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writeBook(BOB, 1, [bobDesigned()]);
    writeBook(WREN, 2, [
      linkedWren({ ...lentOn('lib-1', fromBob()), overrideTtsVoices: variantSlot('lib-1') }),
    ]);

    const res = await post(WREN, 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
      emotion: 'angry',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const after = herRow();
    expect(after.voiceUuid).not.toBe('lib-1');
    /* Bob is on another file, so the mood is hers alone (step 27); the rest stays lent. */
    expect(await lent(WREN)).toEqual({ ...ALL_LENT, slots: [] });
    expect(after.linkedVoice.voiceUuid).toBeUndefined();
    expect(Object.keys(after.overrideTtsVoices.qwen.variants).sort()).toEqual(['angry', 'sad']);
    expect(readPt(`qwen-${after.voiceUuid}__sad`)).toBe('LIB-SAD');
    expect(await plays(WREN, 'wren')).toBe('LIB-VOICE');
  });
});

describe('step 9: a link that goes takes its mark with it', () => {
  /** Wren, all lent from Bob, with a Kokoro voice lent too. */
  const allLent = () => {
    const lentRow = lentOn('k-uuid', fromBob());
    lentRow.linkedVoice.slots = { ...lentSlot('k-uuid'), kokoro: { name: 'bm_george' } };
    return linkedWren(lentRow);
  };
  const ACTIONS: Record<string, () => Promise<request.Response>> = {
    'a copy of a voice onto her': () =>
      post(WREN, 'wren/copy-voice', {
        sourceBookId: bookId(WREN),
        sourceCharacterId: 'zed',
        replace: true,
      }),
    '"Only this book"': async () => {
      await libraryEntry();
      writePt('qwen-lib-1', 'LIB-VOICE');
      return request(app)
        .post('/api/voice-library/lib-1/assign')
        .send({
          bookId: bookId(WREN),
          characterId: 'wren',
          modelKey: QWEN_KEY,
          confirm: { replace: true, switchEngine: true, series: 'book' },
        });
    },
  };

  it.each(Object.entries(ACTIONS))('%s: no mark, and a later link lends nothing', async (_name, run) => {
    writePt('qwen-k-uuid', 'K-VOICE');
    writePt('qwen-zed-uuid', 'ZED-VOICE');
    writeBook(BOB, 1, [designed('bob', 'k-uuid', { name: 'Wren' })]);
    writeBook(WREN, 2, [allLent(), designed('zed', 'zed-uuid', { name: 'Zed' })]);
    expect((await lent(WREN)).slots.sort()).toEqual(['kokoro', 'qwen']);
    /* "Only this book" declines the earlier books whose Wren differs. */
    writeBook(BOB, 1, [designed('bob', 'bob-uuid', { name: 'Wren' })]);
    writePt('qwen-bob-uuid', 'BOB-VOICE');

    const res = await run();
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const her = herRow();
    expect(her.matchedFrom).toBeUndefined();
    expect(her.linkedVoice).toBeUndefined();
    writeBook(WREN, 2, [{ ...her, matchedFrom: from(BOB, 'bob') }]);
    expect(await lent(WREN)).toEqual(NOTHING_LENT);
  });
});

/* Step 11: a row that gets an id, or the first design of the character she follows, keeps a lent
   voice marked as lent. */

const lentSlots = async (title: string, id = 'wren'): Promise<string[]> => {
  const { lentOf } = await import('../workspace/linked-voice.js');
  return lentOf(readRow(title, id) as never).slots;
};

/** Mints the first uuid of the row's voice and writes no voice over it: a preview never Kept. */
async function mintOnly(title: string, id: string) {
  const res = await post(title, `${id}/design-voice`, {
    modelKey: QWEN_KEY,
    sampleVoiceId: id,
    persona: 'a dark voice',
    preview: true,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const legacyBob = (extra: Row = {}) => row('bob', { name: 'Bob', voiceId: 'bob', ...extra });
const legacySlot = (): Row => ({
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: 'qwen-bob' } },
});
const lentLegacy = (): Row => ({
  ...legacySlot(),
  ...markOfBob({ ttsEngine: 'qwen', slots: { qwen: { name: 'qwen-bob' } } }),
});

describe('step 11: a voice that gets an id stays lent', () => {
  it('through a series mint: the follower is lent before and after, on the same file', async () => {
    writePt('qwen-bob', 'BOB-VOICE');
    writeBook(BOB, 1, [legacyBob(legacySlot())]);
    writeBook(WREN, 2, [linkedWren(lentLegacy())]);
    expect(await lentSlots(WREN)).toEqual(['qwen']);

    await mintOnly(BOB, 'bob');

    const uuid = readRow(BOB, 'bob').voiceUuid;
    expect(uuid).toBeDefined();
    expect(readRow(WREN, 'wren').voiceUuid).toBe(uuid);
    expect(await lentSlots(WREN)).toEqual(['qwen']);
    expect(readRow(WREN, 'wren').linkedVoice).toMatchObject({
      voiceUuid: uuid,
      slots: { qwen: { name: `qwen-${uuid}` } },
    });
    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
    expect(await plays(BOB, 'bob')).toBe('BOB-VOICE');
  });

  it('through a mint in one book: both rows stay lent, on one file', async () => {
    writePt('qwen-bob', 'BOB-VOICE');
    writeBook(BOB, 1, [legacyBob(legacySlot())]);
    writeBook(WREN, 2, [
      linkedWren(lentLegacy()),
      linkedWren({ ...lentLegacy(), id: 'wrennie', name: 'Wrennie' }),
    ]);
    stateOf(WREN, { isStandalone: true });
    expect(await lentSlots(WREN)).toEqual(['qwen']);

    await mintOnly(WREN, 'wren');

    const uuid = readRow(WREN, 'wren').voiceUuid;
    expect(uuid).toBeDefined();
    expect(readRow(WREN, 'wrennie').voiceUuid).toBe(uuid);
    expect(await lentSlots(WREN)).toEqual(['qwen']);
    expect(await lentSlots(WREN, 'wrennie')).toEqual(['qwen']);
    expect(await plays(WREN, 'wren')).toBe('BOB-VOICE');
    expect(await plays(WREN, 'wrennie')).toBe('BOB-VOICE');
  });

  it.each([
    ['with a mark', () => markOfBob({})],
    ['on an old link with none', () => ({})],
  ])('a follower with no Qwen slot has the uuid in her mark, %s', async (_name, mark) => {
    writePt('qwen-bob', 'BOB-VOICE');
    writeBook(BOB, 1, [legacyBob(legacySlot())]);
    writeBook(WREN, 2, [linkedWren(mark())]);

    await mintOnly(BOB, 'bob');

    const uuid = readRow(BOB, 'bob').voiceUuid;
    expect(uuid).toBeDefined();
    expect(readRow(WREN, 'wren').voiceUuid).toBe(uuid);
    expect(readRow(WREN, 'wren').linkedVoice).toMatchObject({ voiceUuid: uuid });
  });

  it.each([
    ['a designed voice', () => ({ ...legacySlot(), ...markOfBob({}) })],
    [
      'a ready-made voice beside a lent one',
      () => ({
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-bob' }, kokoro: { name: 'af_heart' } },
        ...markOfBob({ slots: { qwen: { name: 'qwen-bob' } } }),
      }),
    ],
  ])('her own value stays own through a mint: %s', async (_name, hers) => {
    writePt('qwen-bob', 'BOB-VOICE');
    writeBook(BOB, 1, [legacyBob(legacySlot())]);
    writeBook(WREN, 2, [linkedWren(hers())]);
    const before = await lentSlots(WREN);

    await mintOnly(BOB, 'bob');

    expect(await lentSlots(WREN)).toEqual(before);
  });
});

/** The drawer's Save of the design just made on `id`. */
async function saveDesign(title: string, id: string) {
  const r = readRow(title, id);
  const res = await request(app)
    .put(`/api/voices/${r.voiceId ?? id}/override`)
    .send({
      override: { engine: 'qwen', name: `qwen-${r.voiceUuid}` },
      scope: 'series',
      bookId: bookId(title),
      characterId: id,
      voiceBefore: null,
    });
  expect([200, 204], JSON.stringify(res.body)).toContain(res.status);
}

const FIRST_DESIGNS: Record<string, (title: string, id: string) => Promise<void>> = {
  'the drawer design': async (title, id) => {
    const res = await designInPlace(title, id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  },
  'Design full cast': async (title, id) => {
    const res = await post(title, 'design', { modelKey: QWEN_KEY, characterIds: [id] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  },
  'a preview and Keep': async (title, id) => {
    const staged = await post(title, `${id}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      persona: 'a dark voice',
      preview: true,
    });
    expect(staged.status, JSON.stringify(staged.body)).toBe(200);
    const kept = await post(title, `${id}/promote-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      previewVoiceId: staged.body.voiceId,
    });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
  },
};

/** `firstMark`: her link had no mark before, so it is now set as made by hand. */
const expectLentDesign = async (title: string, firstMark = false) => {
  const her = readRow(title, 'wren');
  expect(her.voiceUuid).toBeDefined();
  expect(her.linkedVoice).toMatchObject({
    from: { bookId: bookId(BOB), characterId: 'bob' },
    voiceUuid: her.voiceUuid,
    slots: { qwen: { name: `qwen-${her.voiceUuid}` } },
  });
  expect(her.matchedFrom.byHand).toBe(firstMark ? true : undefined);
};

describe.each(Object.entries(FIRST_DESIGNS))('step 11: a first design, %s', (_way, design) => {
  it.each([
    ['with a mark', () => markOfBob({})],
    ['on an old link with none', () => ({})],
  ])('of the character she follows reaches her as lent, %s', async (_name, mark) => {
    writeBook(BOB, 1, [legacyBob()]);
    writeBook(WREN, 2, [linkedWren(mark())]);

    await design(BOB, 'bob');

    expect(readRow(WREN, 'wren').voiceUuid).toBe(readRow(BOB, 'bob').voiceUuid);
    await expectLentDesign(WREN, _name === 'on an old link with none');
    expect(readRow(BOB, 'bob').linkedVoice).toBeUndefined();

    await saveDesign(BOB, 'bob');

    expect(await lentSlots(WREN)).toContain('qwen');
    expect(await plays(WREN, 'wren')).toBe(await plays(BOB, 'bob'));
  });

  it.each([
    ['he has no voice', {}],
    ['he has only a ready-made voice, which he lent her', kokoro('af_bella')],
  ])('made on her is shared with him and lent on her: %s', async (_when, his) => {
    const lent = 'overrideTtsVoices' in his ? { slots: { kokoro: { name: 'af_bella' } } } : {};
    writeBook(BOB, 1, [legacyBob(his)]);
    writeBook(WREN, 2, [linkedWren({ ...his, ...markOfBob(lent) })]);

    await design(WREN, 'wren');
    await saveDesign(WREN, 'wren');

    expect(readRow(BOB, 'bob').voiceUuid).toBe(readRow(WREN, 'wren').voiceUuid);
    await expectLentDesign(WREN);
    expect(await lentSlots(WREN)).toContain('qwen');
    expect(readRow(BOB, 'bob').linkedVoice).toBeUndefined();
    expect(await plays(WREN, 'wren')).toBe(await plays(BOB, 'bob'));
  });
});

it('step 11: a same-id row with no link gets no mark from a first design', async () => {
  writeBook(BOB, 1, [legacyBob()]);
  writeBook(WREN, 2, [row('wren', { name: 'Bob', voiceId: 'bob' })]);

  await FIRST_DESIGNS['the drawer design'](BOB, 'bob');

  expect(readRow(WREN, 'wren').voiceUuid).toBe(readRow(BOB, 'bob').voiceUuid);
  expect(readRow(WREN, 'wren').linkedVoice).toBeUndefined();
});

describe('step 12: a stored design keeps the mark of the row it writes', () => {
  const WAYS_12 = {
    'a direct design': async (title: string) => {
      const res = await designInPlace(title, 'wren');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      await saveDesign(title, 'wren');
    },
    'preview and Keep': (title: string) => FIRST_DESIGNS['a preview and Keep'](title, 'wren'),
  };
  const ALL = { qwen: { name: 'qwen-bob-uuid' } };
  const lentWren = () =>
    linkedWren({
      ...qwen('bob-uuid'),
      ...markOfBob({ voiceUuid: 'bob-uuid', ttsEngine: 'qwen', slots: ALL }),
    });
  const lib = { ...libSlot, voiceUuid: 'lib-1' };
  const lentMine = () =>
    linkedWren({ ...lib, ...markOfBob({ voiceUuid: 'lib-1', ttsEngine: 'qwen', slots: { qwen: LIB_MARK } }) });

  /** What a render of the linked voice would play once the row is offered another one. */
  const taken = async (title: string) => {
    const { takeFromLink } = await import('../workspace/linked-voice.js');
    const her = readRow(title, 'wren');
    return takeFromLink(
      her as never,
      designed('bob', 'next-uuid') as never,
      { bookId: bookId(BOB), characterId: 'bob' },
      { engine: 'qwen', language: 'en', shown: her as never },
    ) as Row;
  };

  describe.each(Object.entries(WAYS_12))('%s', (_way, way) => {
    it('in a confirmed book changes both, and hers stays lent', async () => {
      books(bobDesigned(), lentWren());

      await way(WREN);

      const sound = await plays(WREN, 'wren');
      expect(sound).not.toBe('BOB-VOICE');
      expect(await plays(BOB, 'bob')).toBe(sound);
      expect(await lentSlots(WREN)).toEqual(['qwen']);
    });

    it('in an unconfirmed book changes only her, and is her own', async () => {
      books(bobDesigned(), lentWren());
      stateOf(WREN, { castConfirmed: false });

      await way(WREN);

      expect(await plays(WREN, 'wren')).not.toBe('BOB-VOICE');
      expect(await plays(BOB, 'bob')).toBe('BOB-VOICE');
      expect(await lentSlots(WREN)).toEqual([]);
    });

    it('in an unconfirmed book, alone on the file, is her own', async () => {
      writePt('qwen-other-uuid', 'OTHER-VOICE');
      books(designed('bob', 'other-uuid', { name: 'Bob' }), lentWren());
      stateOf(WREN, { castConfirmed: false });
      expect(await lentSlots(WREN)).toEqual(['qwen']);

      await way(WREN);

      expect(await plays(WREN, 'wren')).not.toBe('BOB-VOICE');
      expect(await plays(BOB, 'bob')).toBe('OTHER-VOICE');
      expect(await lentSlots(WREN)).toEqual([]);
    });

    it('over a lent My voice leaves its file alone, and the new voice is lent', async () => {
      writePt('qwen-lib-1', 'LIB-VOICE');
      await libraryEntry();
      books(bobDesigned(lib), lentMine());

      await way(WREN);

      const her = readRow(WREN, 'wren');
      expect(await plays(WREN, 'wren')).not.toBe('LIB-VOICE');
      expect(readPt('qwen-lib-1')).toBe('LIB-VOICE');
      expect(her.overrideTtsVoices.qwen).toEqual({ name: `qwen-${her.voiceUuid}` });
      expect(await lentSlots(WREN)).toEqual(['qwen']);

      await saveCast(WREN);

      expect(readRow(WREN, 'wren').overrideTtsVoices).toEqual(her.overrideTtsVoices);
      expect(readRow(WREN, 'wren').linkedVoice).toEqual(her.linkedVoice);
    });
  });

  const expectLentCopy = async () => {
    const her = readRow(WREN, 'wren');
    expect(her.ownVoiceId).toBeUndefined();
    expect(await lentSlots(WREN)).toEqual(['qwen']);
    expect((await taken(WREN)).overrideTtsVoices.qwen.name).toBe('qwen-next-uuid');
  };

  it('an emotion designed for a row with nothing stored: the copied voice is lent', async () => {
    books(bobDesigned(), linkedWren());

    const res = await post(WREN, 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
      persona: 'a bright voice',
      emotion: 'angry',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    await expectLentCopy();
  });

  it('an emotion removed from a row with nothing stored: the copied voice is lent', async () => {
    writePt('qwen-bob-uuid__angry', 'BOB-ANGRY');
    const angryBob = bobDesigned({
      overrideTtsVoices: {
        qwen: { name: 'qwen-bob-uuid', variants: { angry: { name: 'qwen-bob-uuid__angry' } } },
      },
    });
    books(angryBob, linkedWren());

    const res = await request(app).delete(
      `/api/books/${bookId(WREN)}/cast/wren/emotion-variant/angry`,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(readRow(WREN, 'wren').overrideTtsVoices.qwen.variants).toBeUndefined();
    await expectLentCopy();
  });

  it('a series write of the name a follower already has leaves her engine lent', async () => {
    const both: Row = {
      ttsEngine: 'kokoro',
      overrideTtsVoices: { ...ALL, kokoro: { name: 'af_bella' } },
    };
    books(
      bobDesigned(both),
      linkedWren({
        voiceUuid: 'bob-uuid',
        ...both,
        ...markOfBob({
          voiceUuid: 'bob-uuid',
          ttsEngine: 'kokoro',
          slots: { ...ALL, kokoro: { name: 'af_bella' } },
        }),
      }),
    );

    const res = await post(BOB, 'bob/design-voice/stream', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'bob',
      persona: 'a bright voice',
    });
    expect(res.status).toBe(200);

    expect(readRow(WREN, 'wren').ttsEngine).toBe('qwen');
    expect(readRow(WREN, 'wren').linkedVoice.ttsEngine).toBe('qwen');
  });

  /* Rows with the uuid of the link and no slot, and with a lent ready-made voice only. */
  const NOTHING_OWN: Record<string, () => Row> = {
    'only the uuid of the link': () =>
      linkedWren({ voiceUuid: 'bob-uuid', ...markOfBob({ voiceUuid: 'bob-uuid' }) }),
    'only a lent ready-made voice': () =>
      linkedWren({
        ...kokoro('af_bella'),
        ...markOfBob({ ttsEngine: 'kokoro', slots: { kokoro: { name: 'af_bella' } } }),
      }),
  };
  const marksAfter = async (wren: Row, run: (title: string, id: string) => Promise<void>) => {
    const his = wren.voiceUuid ? bobDesigned() : legacyBob(kokoro('af_bella'));
    /* A persona of her own, so that no way generates one. */
    books(his, { ...wren, voiceStyle: 'hers' });
    await run(WREN, 'wren');
    const her = readRow(WREN, 'wren');
    const text = JSON.stringify([her.linkedVoice, await lentSlots(WREN), her.ttsEngine]);
    return text.split(her.voiceUuid).join('UUID');
  };

  it.each(Object.entries(NOTHING_OWN))(
    'Design full cast marks %s as designing one by one does',
    async (_name, wren) => {
      const oneByOne = await marksAfter(wren(), async (title, id) => {
        await FIRST_DESIGNS['the drawer design'](title, id);
        await saveDesign(title, id);
      });
      const together = await marksAfter(wren(), FIRST_DESIGNS['Design full cast']);

      expect(together).toBe(oneByOne);
      expect(await lentSlots(WREN)).toContain('qwen');
      if (wren().ttsEngine) expect(readRow(WREN, 'wren').linkedVoice.ttsEngine).toBe('qwen');
    },
  );
});

describe('step 12b: a design of a character with her own voice leaves the linked one alone', () => {
  const GAP = { voiceUuid: 'bob-uuid', slots: { qwen: { name: 'qwen-bob-uuid' } } };
  const KOKORO = { name: 'af_heart' };
  const COQUI = { name: 'xtts-lib-9', libraryUuid: 'lib-9', provenance: 'cloned' };
  /** Wren plays a voice of her own on `engine`; her Qwen slot is Bob's voice, lent and unheard. */
  const gapWren = (id = 'bob', engine = 'kokoro', own: Row = KOKORO): Row =>
    linkedWren(
      {
        voiceId: id,
        voiceUuid: 'bob-uuid',
        ttsEngine: engine,
        overrideTtsVoices: { qwen: { name: 'qwen-bob-uuid' }, [engine]: own },
        linkedVoice: { from: { bookId: bookId(BOB), characterId: id }, ...GAP },
      },
      { characterId: id },
    );
  /** No Qwen slot and no uuid: a render fills the slot from Bob. */
  const emptyWren = (): Row =>
    linkedWren({ ...kokoro('af_heart'), ...markOfBob({}) });

  const bobFiles = async () => {
    const { qwenVoicePtPath } = await import('../workspace/paths.js');
    const dir = dirname(qwenVoicePtPath('any'));
    return (await voiceFiles())
      /* A waiting preview of hers is not a file of his. */
      .filter((f) => f.startsWith('qwen-bob-uuid') && !f.includes('-preview'))
      .map((f) => [f, readFileSync(join(dir, f), 'base64')]);
  };
  const bobNow = async (id = 'bob') => ({
    row: JSON.stringify(readRow(BOB, id)),
    files: await bobFiles(),
  });

  /** Her Qwen voice is a new one, her own, under its own name. */
  const expectOwnNew = async (title = WREN) => {
    const her = readRow(title, 'wren');
    expect(her.voiceUuid).toBeDefined();
    expect(her.voiceUuid).not.toBe('bob-uuid');
    expect(her.overrideTtsVoices.qwen).toEqual({ name: `qwen-${her.voiceUuid}` });
    expect(await lentSlots(title)).not.toContain('qwen');
  };
  const expectPlaysNew = async (title = WREN) => {
    const sound = await plays(title, 'wren');
    expect(sound).not.toBe('BOB-VOICE');
    expect(sound).not.toBe('af_heart');
    expect(sound).toBe(readPt(`qwen-${readRow(title, 'wren').voiceUuid}`));
  };

  const keepOnly = async (title: string) => {
    await FIRST_DESIGNS['a preview and Keep'](title, 'wren');
  };
  const DESIGNS: Record<string, (title: string) => Promise<void>> = {
    'the JSON design': designOk,
    'the stream design': WAYS['a design that saves by itself'],
    'a preview and Keep': keepOnly,
  };

  describe.each(Object.entries(DESIGNS))('%s', (_way, design) => {
    it.each(['bob', 'wren'])('over an unheard gap, his id %s: Bob keeps his voice', async (id) => {
      books(designed(id, 'bob-uuid', { name: id === 'wren' ? 'Wren' : 'Bob' }), gapWren(id));
      const before = await bobNow(id);

      await design(WREN);

      expect(await bobNow(id)).toEqual(before);
      await expectOwnNew();
      expect(readRow(WREN, 'wren').overrideTtsVoices.kokoro).toEqual(KOKORO);
      expect(await plays(BOB, id)).toBe('BOB-VOICE');

      await drawerSave(WREN, 'bob-uuid');

      expect(await bobNow(id)).toEqual(before);
      await expectPlaysNew();
      await expectOwnNew();
      expect(readRow(WREN, 'wren').overrideTtsVoices.kokoro).toEqual(KOKORO);
    });

    it.each([
      ['a designed voice', () => bobDesigned()],
      ['no voice', () => row('bob', { name: 'Bob' })],
    ])('with an empty Qwen slot and a Bob who has %s', async (_name, bob) => {
      books(bob(), emptyWren());
      const before = await bobNow();

      await design(WREN);
      await drawerSave(WREN, null);

      expect(await bobNow()).toEqual(before);
      await expectOwnNew();
      await expectPlaysNew();
    });

    /* The stream design refuses a row with a clone on any engine, as before this step. */
    it.skipIf(_way === 'the stream design')('over a cloned Coqui voice of her own', async () => {
      books(bobDesigned(), gapWren('bob', 'coqui', COQUI));
      const before = await bobNow();

      await design(WREN);

      expect(await bobNow()).toEqual(before);
      await expectOwnNew();
      expect(readRow(WREN, 'wren').overrideTtsVoices.coqui).toEqual(COQUI);
    });

    it('started at her follower, with both values lent: both take the new voice', async () => {
      books(bobDesigned(), gapWren());
      const values = {
        voiceUuid: 'bob-uuid',
        ttsEngine: 'kokoro',
        overrideTtsVoices: { qwen: { name: 'qwen-bob-uuid' }, kokoro: KOKORO },
      };
      writeBook(LATER, 3, [
        linkedWren({
          ...values,
          matchedFrom: from(WREN, 'wren'),
          linkedVoice: {
            from: { bookId: bookId(WREN), characterId: 'wren' },
            voiceUuid: 'bob-uuid',
            ttsEngine: 'kokoro',
            slots: values.overrideTtsVoices,
          },
        }),
      ]);
      const before = await bobNow();

      await design(LATER);
      await drawerSave(LATER, 'bob-uuid');

      expect(await bobNow()).toEqual(before);
      await expectOwnNew(WREN);
      expect(readRow(LATER, 'wren').voiceUuid).toBe(readRow(WREN, 'wren').voiceUuid);
      expect(await lentSlots(LATER)).toContain('qwen');
      await expectPlaysNew(WREN);
      await expectPlaysNew(LATER);
    });

    it.each([
      ['with nothing else', () => ({})],
      ['with a Kokoro voice she does not play', () => ({ kokoro: KOKORO })],
    ])('of the lent Qwen voice she plays, %s, changes Bob too', async (_name, extra) => {
      books(
        bobDesigned(),
        linkedWren({
          ...qwen('bob-uuid'),
          overrideTtsVoices: { qwen: { name: 'qwen-bob-uuid' }, ...extra() },
          ...markOfBob({ ...GAP, ttsEngine: 'qwen' }),
        }),
      );

      await design(WREN);

      expect(readRow(WREN, 'wren').voiceUuid).toBe('bob-uuid');
      expect(readPt('qwen-bob-uuid')).not.toBe('BOB-VOICE');
      expect(await lentSlots(WREN)).toContain('qwen');
    });

    it.each(['the voice engine', 'the cast lock'])('that fails in %s changes nothing', async (what) => {
      books(bobDesigned(), gapWren());
      const before = [await bobNow(), rowBytes(WREN)];
      if (what === 'the voice engine') engineDown();
      else {
        /* The first cast lock after she was moved to the new uuid: the landing, or the Keep. */
        lockFault.armed = true;
        lockFault.when = () => readRow(WREN, 'wren').voiceUuid !== 'bob-uuid';
      }

      await expect(design(WREN)).rejects.toThrow();
      lockFault.when = undefined;

      expect([await bobNow(), rowBytes(WREN)]).toEqual(before);
    });
  });

  it.each([
    ['a Kokoro gap', () => gapWren()],
    ['an empty slot', () => emptyWren()],
  ])('Design full cast leaves Bob alone over %s', async (_name, wren) => {
    books(bobDesigned(), wren());
    const before = await bobNow();

    await FIRST_DESIGNS['Design full cast'](WREN, 'wren');

    expect(await bobNow()).toEqual(before);
    if (_name === 'an empty slot') {
      await expectOwnNew();
      await expectPlaysNew();
    }
  });

  it('a design and its Save on Bob fill her gap before hers, and do not reach her after it', async () => {
    books(bobDesigned(), gapWren());
    await designAndSaveBob();
    expect(readPt(readRow(WREN, 'wren').overrideTtsVoices.qwen.name)).toBe(await plays(BOB, 'bob'));
    expect(await plays(WREN, 'wren')).toBe('af_heart');

    await designAndSave(WREN);
    const her = rowBytes(WREN);
    const sound = await plays(WREN, 'wren');
    await designAndSaveBob();

    expect(rowBytes(WREN)).toBe(her);
    expect(await plays(WREN, 'wren')).toBe(sound);
  });

  async function designAndSaveBob() {
    const before = readRow(BOB, 'bob').voiceUuid;
    const res = await designInPlace(BOB, 'bob');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await saveDesign(BOB, 'bob');
    expect(readRow(BOB, 'bob').voiceUuid).toBe(before);
  }

  it('an emotion designed for her leaves his emotion files alone', async () => {
    writePt('qwen-bob-uuid__angry', 'BOB-ANGRY');
    books(bobDesigned(), gapWren());
    const before = await bobNow();

    const res = await post(WREN, 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
      persona: 'a bright voice',
      emotion: 'angry',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(await bobNow()).toEqual(before);
    await expectOwnEmotion();
  });

  async function expectOwnEmotion() {
    const her = readRow(WREN, 'wren');
    expect(her.voiceUuid).not.toBe('bob-uuid');
    expect(her.overrideTtsVoices.qwen.name).toBe(`qwen-${her.voiceUuid}`);
    expect(her.overrideTtsVoices.qwen.variants.angry.name).toBe(`qwen-${her.voiceUuid}__angry`);
    expect(await lentSlots(WREN)).not.toContain('qwen');
  }
});

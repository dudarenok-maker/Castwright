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
    ],
    ['the voice cannot be copied', () => books(bobWithoutUuid(), linkedWren())],
  ])('keeps the link and saves the rest when %s', async (_name, arrange) => {
    arrange();
    const before = readRow(WREN, 'wren');
    const page = await drawerRow();

    const answer = await save(page);

    const after = readRow(WREN, 'wren');
    expect(after.matchedFrom).toEqual(before.matchedFrom);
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

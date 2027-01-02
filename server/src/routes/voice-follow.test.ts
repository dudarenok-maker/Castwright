/* Plan 317 part 3, the first half: who follows a character, and what is written to them before her
   voice changes, and what happens to them after. Most of it is run directly on casts on disk; the
   hand link and the analysis are run as the app runs them. */
import {
  setupOwnVoiceApp,
  row,
  designed,
  writeBook,
  writePt,
  readPt,
  readRow,
  bookId,
  design,
  stateOf,
  libraryEntry,
  libSlot,
  writeEntry,
  lockFault,
  renameFault,
  voiceFiles,
  followHook,
  forkHook,
  post,
  readRows,
  fetchMock,
  okAudio,
  app,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import supertest from 'supertest';
import { join } from 'node:path';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { describe, it, expect, beforeEach } from 'vitest';

setupOwnVoiceApp();

const X_BOOK = 'Book Two';
const Y_BOOK = 'Book Three';

const find = async (characterId = 'wren', title = X_BOOK) => {
  const { findFollowers } = await import('./voice-follow.js');
  return findFollowers({ bookId: bookId(title), characterId });
};
const ids = (list: { title: string; characterId: string }[]) =>
  list.map((f) => `${f.title}/${f.characterId}`);

const linkTo = (title = X_BOOK, characterId = 'wren'): Row => ({
  matchedFrom: { bookId: bookId(title), characterId, bookTitle: title },
});
/* A follower as a link leaves her: on the link id of the character she follows. */
const follower = (extra: Row = {}, id = 'wren'): Row =>
  row(id, { name: 'Wren', voiceId: 'wren', ...linkTo(), ...extra });
const xRow = (extra: Row = {}): Row => designed('wren', 'wren-uuid', { name: 'Wren', ...extra });

/* What a render of the book plays: the bytes of the Qwen file, or the name of a ready-made voice. */
async function plays(title: string, id: string): Promise<string> {
  const { castAsRendered } = await import('../tts/cast-as-rendered.js');
  const { qwenStorageKey } = await import('../tts/voice-mapping.js');
  const { playingEngine } = await import('../workspace/linked-voice.js');
  const { findBookByBookId, bookStateLanguage } = await import('../workspace/scan.js');
  const { state } = (await findBookByBookId(bookId(title)))!;
  const [shown] = await castAsRendered([readRow(title, id) as unknown as CastCharacter]);
  const s = shown as Row;
  const engine = playingEngine(shown, { engine: 'qwen', language: bookStateLanguage(state) });
  if (engine === 'kokoro') return `kokoro:${s.overrideTtsVoices?.kokoro?.name}`;
  const entry = s.overrideTtsVoices?.qwen?.libraryUuid;
  return readPt(entry ? `qwen-${entry}` : qwenStorageKey(shown, shown.id));
}

/* Z is on the character's file with no link to her. The design writes new bytes for Z. */
async function designZ() {
  const res = await design('zed/design-voice', { sampleVoiceId: 'zed' });
  expect(res.status).toBe(200);
  expect(await plays(X_BOOK, 'zed')).not.toMatch(/^(K|LEGACY|MINE)$/);
}

beforeEach(() => {
  writePt('qwen-wren-uuid', 'K');
});

describe('who follows', () => {
  it('finds a chain of three, nearest book first', async () => {
    writeBook(X_BOOK, 2, [xRow()]);
    writeBook('Book Four', 4, [follower(linkTo(Y_BOOK))]);
    writeBook(Y_BOOK, 3, [follower()]);

    const out = await find();

    expect(ids(out.followers)).toEqual(['Book Three/wren', 'Book Four/wren']);
    expect(out.followers[0]).toMatchObject({ bookId: bookId(Y_BOOK), name: 'Wren' });
    expect(out.failed).toEqual([]);
  });

  it('ends a loop of two rows that follow each other', async () => {
    writeBook(X_BOOK, 2, [xRow(linkTo(Y_BOOK))]);
    writeBook(Y_BOOK, 3, [follower()]);

    expect(ids((await find()).followers)).toEqual(['Book Three/wren']);
  });

  it('finds a follower in the same book', async () => {
    writeBook(X_BOOK, 2, [xRow(), follower({ name: 'Young Wren' }, 'wren-twin')]);

    expect(ids((await find()).followers)).toEqual(['Book Two/wren-twin']);
  });

  it('finds one whose link names an id that was renamed', async () => {
    writeBook(X_BOOK, 2, [xRow()]);
    writeBook(Y_BOOK, 3, [follower(linkTo(X_BOOK, 'wren-old'))]);
    const { writeFileSync } = await import('node:fs');
    const { castIdHistoryPath } = await import('../store/cast-id-history.js');
    const { findBookByBookId } = await import('../workspace/scan.js');
    const book = await findBookByBookId(bookId(X_BOOK));
    writeFileSync(
      castIdHistoryPath(book!.bookDir),
      JSON.stringify({ schema: 1, supersededBy: { 'wren-old': 'wren' } }),
    );

    expect(ids((await find()).followers)).toEqual(['Book Three/wren']);
  });

  it('leaves out one who declined the book of the character, and those behind her', async () => {
    writeBook(X_BOOK, 2, [xRow()]);
    writeBook(Y_BOOK, 3, [follower({ declinedVoiceFrom: [bookId(X_BOOK)] })]);
    writeBook('Book Four', 4, [follower(linkTo(Y_BOOK))]);

    expect((await find()).followers).toEqual([]);
  });
});

describe('a follower saved before the mark', () => {
  const old = (extra: Row = {}): Row =>
    follower({
      voiceUuid: 'wren-uuid',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-wren-uuid' } },
      ...extra,
    });

  it('gets her mark and the flag when she is on the identical file', async () => {
    writeBook(X_BOOK, 2, [xRow()]);
    writeBook(Y_BOOK, 3, [old()]);

    await find();

    const after = readRow(Y_BOOK, 'wren');
    expect(after.linkedVoice).toEqual({
      from: { bookId: bookId(X_BOOK), characterId: 'wren' },
      voiceUuid: 'wren-uuid',
      ttsEngine: 'qwen',
      voiceStyle: 'a bright voice',
      slots: { qwen: { name: 'qwen-wren-uuid' } },
    });
    expect(after.matchedFrom.byHand).toBe(true);
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
  });

  it.each([
    [
      'a designed voice on another file',
      (): Row =>
        old({ voiceUuid: 'own-uuid', overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } } }),
    ],
    [
      'another preset',
      (): Row =>
        follower({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'am_adam' } } }),
    ],
    [
      'a mark already',
      (): Row => old({ linkedVoice: { from: { bookId: bookId(X_BOOK), characterId: 'wren' } } }),
    ],
    ['a locked row', (): Row => old({ voiceState: 'locked' })],
  ])('is not changed with %s', async (_name, make) => {
    writePt('qwen-own-uuid', 'OWN');
    writeBook(X_BOOK, 2, [
      xRow({
        overrideTtsVoices: {
          qwen: { name: 'qwen-wren-uuid' },
          kokoro: { name: 'af_heart' },
        },
      }),
    ]);
    const before = make();
    writeBook(Y_BOOK, 3, [before]);

    await find();

    expect(readRow(Y_BOOK, 'wren')).toEqual(before);
  });
});

describe('a follower saved before the mark, on an equal ready-made voice', () => {
  /* Step 24b turns step 19a's expectation round: she goes along, so she gets the mark. */
  it('gets her mark and the flag', async () => {
    writeBook(X_BOOK, 2, [
      xRow({
        ttsEngine: 'kokoro',
        overrideTtsVoices: { qwen: { name: 'qwen-wren-uuid' }, kokoro: { name: 'af_heart' } },
      }),
    ]);
    writeBook(Y_BOOK, 3, [
      follower({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_heart' } } }),
    ]);

    await find();

    const after = readRow(Y_BOOK, 'wren');
    expect(after.linkedVoice).toEqual({
      from: { bookId: bookId(X_BOOK), characterId: 'wren' },
      ttsEngine: 'kokoro',
      voiceStyle: 'a bright voice',
      slots: { kokoro: { name: 'af_heart' } },
    });
    expect(after.matchedFrom.byHand).toBe(true);
  });
});

/* Each makes her one who must not change now. */
const HELD: [string, () => void][] = [
  ['her book is not confirmed', () => stateOf(Y_BOOK, { castConfirmed: false })],
  ['the book of the character is not confirmed', () => stateOf(X_BOOK, { castConfirmed: false })],
  ['her book is in another language', () => stateOf(Y_BOOK, { language: 'de' })],
];

const VOICES_KOKORO = 'kokoro';
const clonedEntry = () =>
  writeEntry({
    voiceUuid: 'lib-c',
    name: 'A Real Person',
    consent: {
      personName: 'A Person',
      relationship: 'self',
      permittedUse: 'test',
      attestedAt: '2026-01-01T00:00:00.000Z',
      attestedBy: 'test',
    },
    provenance: 'cloned',
    tags: [],
    pinned: false,
    engines: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

/* The character's row for each kind of voice, Z on the same file, and what the follower plays. */
const VOICES = {
  'a designed voice': {
    x: () => xRow(),
    z: () => designed('zed', 'wren-uuid'),
    setup: async () => {},
    heard: 'K',
  },
  'a designed voice without a uuid': {
    x: () =>
      row('wren', {
        name: 'Wren',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
      }),
    z: () =>
      row('zed', {
        voiceId: 'wren',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
      }),
    setup: async () => writePt('qwen-wren', 'LEGACY'),
    heard: 'LEGACY',
  },
  'a My voice': {
    x: () => row('wren', { name: 'Wren', ...libSlot }),
    z: () => designed('zed', 'lib-1'),
    setup: async () => {
      await libraryEntry();
      writePt('qwen-lib-1', 'MINE');
    },
    heard: 'MINE',
  },
  'a Kokoro voice': {
    x: () =>
      xRow({
        ttsEngine: 'kokoro',
        overrideTtsVoices: {
          qwen: { name: 'qwen-wren-uuid' },
          kokoro: { name: 'af_heart' },
        },
      }),
    z: () => designed('zed', 'wren-uuid'),
    setup: async () => {},
    heard: 'kokoro:af_heart',
  },
};

/* What X's write does next: another designed voice on her row, by hand. Z stays on the old file. */
async function moveX() {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { findBookByBookId } = await import('../workspace/scan.js');
  const { castJsonPath } = await import('../workspace/paths.js');
  const path = castJsonPath((await findBookByBookId(bookId(X_BOOK)))!.bookDir);
  const cast = JSON.parse(readFileSync(path, 'utf8'));
  cast.characters[0] = designed('wren', 't-uuid', { name: 'Wren' });
  writePt('qwen-t-uuid', 'T');
  writeFileSync(path, JSON.stringify(cast));
}

describe('a follower with nothing stored', () => {
  for (const [voice, { x, z, setup, heard }] of Object.entries(VOICES)) {
    it.each(HELD)(`stores ${voice} as lent when %s`, async (why, hold) => {
      /* A German book cannot play a Kokoro voice: she plays the designed one. */
      const expected =
        why === 'her book is in another language' && voice === 'a Kokoro voice' ? 'K' : heard;
      await setup();
      writeBook(X_BOOK, 2, [x(), z()]);
      writeBook(Y_BOOK, 3, [follower()]);
      hold();
      expect(await plays(Y_BOOK, 'wren')).toBe(expected);

      const out = await find();

      expect(out.failed).toEqual([]);
      const after = readRow(Y_BOOK, 'wren');
      const engine = expected.startsWith('kokoro:') ? 'kokoro' : 'qwen';
      expect(after.ttsEngine).toBe(engine);
      expect(after.linkedVoice.slots[engine]).toBeDefined();
      expect(after.linkedVoice.ttsEngine).toBe(engine);
      expect(after.matchedFrom.byHand).toBe(true);
      expect(await plays(Y_BOOK, 'wren')).toBe(expected);
      await moveX();
      await designZ();
      expect(await plays(Y_BOOK, 'wren')).toBe(expected);
    });

    it(`stores ${voice} as her own when she is locked`, async () => {
      await setup();
      writeBook(X_BOOK, 2, [x(), z()]);
      writeBook(Y_BOOK, 3, [follower({ voiceState: 'locked' })]);

      await find();

      const after = readRow(Y_BOOK, 'wren');
      expect(after.overrideTtsVoices).toBeDefined();
      expect(after.linkedVoice).toEqual({
        from: { bookId: bookId(X_BOOK), characterId: 'wren' },
      });
      expect(await plays(Y_BOOK, 'wren')).toBe(heard);
      await moveX();
      await designZ();
      expect(await plays(Y_BOOK, 'wren')).toBe(heard);
    });
  }

  it('gets a copy with a uuid, not a second row on the file name', async () => {
    writePt('qwen-wren', 'LEGACY');
    writeBook(X_BOOK, 2, [VOICES['a designed voice without a uuid'].x()]);
    writeBook(Y_BOOK, 3, [follower()]);
    stateOf(Y_BOOK, { castConfirmed: false });

    await find();

    const after = readRow(Y_BOOK, 'wren');
    expect(after.voiceUuid).toBeTruthy();
    expect(after.overrideTtsVoices.qwen.name).toBe(`qwen-${after.voiceUuid}`);
    expect(after.linkedVoice.voiceUuid).toBe(after.voiceUuid);
  });

  it('stores a My voice as the whole slot', async () => {
    await VOICES['a My voice'].setup();
    writeBook(X_BOOK, 2, [VOICES['a My voice'].x()]);
    writeBook(Y_BOOK, 3, [follower()]);
    stateOf(Y_BOOK, { castConfirmed: false });

    await find();

    expect(readRow(Y_BOOK, 'wren').overrideTtsVoices.qwen).toEqual(libSlot.overrideTtsVoices.qwen);
  });

  it('does not store a clone', async () => {
    await clonedEntry();
    writePt('qwen-lib-c', 'CLONE');
    writeBook(X_BOOK, 2, [
      row('wren', {
        name: 'Wren',
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'qwen-lib-c', libraryUuid: 'lib-c', provenance: 'cloned' },
        },
      }),
    ]);
    const before = follower();
    writeBook(Y_BOOK, 3, [before]);
    stateOf(Y_BOOK, { castConfirmed: false });
    const files = voiceFiles();

    await find();

    expect(readRow(Y_BOOK, 'wren')).toEqual(before);
    expect(voiceFiles()).toEqual(files);
  });

  it.each([
    ['both books are confirmed and "en"', () => {}],
    ['her book is "en-US"', () => stateOf(Y_BOOK, { language: 'en-US' })],
    ['her book names no language', () => stateOf(Y_BOOK, { language: undefined })],
  ])('stores nothing when %s', async (_why, arrange) => {
    writeBook(X_BOOK, 2, [xRow()]);
    const before = follower();
    writeBook(Y_BOOK, 3, [before]);
    arrange();

    const out = await find();

    expect(readRow(Y_BOOK, 'wren')).toEqual(before);
    expect(out.followers[0].shown?.voiceUuid).toBe('wren-uuid');
  });
});

describe('a follower who cannot be written', () => {
  const two = () => {
    writeBook(X_BOOK, 2, [xRow()]);
    writeBook(Y_BOOK, 3, [follower()]);
    writeBook('Book Four', 4, [follower()]);
    stateOf(X_BOOK, { castConfirmed: false });
  };
  const stored = (title: string) => !!readRow(title, 'wren').linkedVoice;

  it('does not stop the others when her lock times out', async () => {
    two();
    lockFault.armed = true;

    const out = await find();

    expect(out.failed).toHaveLength(1);
    const [lost] = out.failed;
    const other = lost.title === Y_BOOK ? 'Book Four' : Y_BOOK;
    expect(lost).toMatchObject({ characterId: 'wren', name: 'Wren' });
    expect(stored(lost.title)).toBe(false);
    expect(stored(other)).toBe(true);
  });

  it('does not stop the others when her cast cannot be written', async () => {
    two();
    renameFault.dest = Y_BOOK;

    const out = await find().finally(() => (renameFault.dest = ''));

    expect(ids(out.failed)).toEqual(['Book Three/wren']);
    expect(ids(out.followers).sort()).toEqual(['Book Four/wren', 'Book Three/wren']);
    expect(stored(Y_BOOK)).toBe(false);
    expect(stored('Book Four')).toBe(true);
  });
});

/* ---- The second half: `followChange`, run after X's row was changed by hand. ---- */

/* X's row as her own write would leave it; the other rows of her book stay. */
async function setX(next: Row) {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { findBookByBookId } = await import('../workspace/scan.js');
  const { castJsonPath } = await import('../workspace/paths.js');
  const path = castJsonPath((await findBookByBookId(bookId(X_BOOK)))!.bookDir);
  const cast = JSON.parse(readFileSync(path, 'utf8'));
  cast.characters[0] = next;
  writeFileSync(path, JSON.stringify(cast));
}

/* Look, change X, follow. */
async function follow(next: Row, opts: { cleared?: true; between?: () => unknown } = {}) {
  const followers = await find();
  await setX(next);
  await opts.between?.();
  const { followChange } = await import('./voice-follow.js');
  return followChange({
    bookId: bookId(X_BOOK),
    characterId: 'wren',
    followers,
    ...(opts.cleared ? { cleared: true as const } : {}),
  });
}

/* A follower as a link under this plan leaves her: on K, everything lent. */
const lent = (extra: Row = {}, from = X_BOOK): Row =>
  follower({
    ...linkTo(from),
    voiceUuid: 'wren-uuid',
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-wren-uuid' } },
    linkedVoice: {
      from: { bookId: bookId(from), characterId: 'wren' },
      voiceUuid: 'wren-uuid',
      ttsEngine: 'qwen',
      voiceStyle: 'a bright voice',
      slots: { qwen: { name: 'qwen-wren-uuid' } },
    },
    ...extra,
  });

const redesigned = (): Row => {
  writePt('qwen-t-uuid', 'T');
  return designed('wren', 't-uuid', { name: 'Wren' });
};
const cloned = async (): Promise<Row> => {
  await clonedEntry();
  writePt('qwen-lib-c', 'CLONE');
  return row('wren', {
    name: 'Wren',
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-lib-c', libraryUuid: 'lib-c', provenance: 'cloned' } },
  });
};
const zed = () => designed('zed', 'wren-uuid');

/* X, Y and Z by the bytes, and again after a design of Z. */
async function hear(y: string, x = 'T') {
  expect(await plays(X_BOOK, 'wren')).toBe(x);
  expect(await plays(Y_BOOK, 'wren')).toBe(y);
  expect(await plays(X_BOOK, 'zed')).toBe('K');
  await designZ();
  expect(await plays(X_BOOK, 'wren')).toBe(x);
  expect(await plays(Y_BOOK, 'wren')).toBe(y);
}

describe('after the change: the follower rows of the state table', () => {
  const ownKokoro = (): Row =>
    lent({
      ttsEngine: 'kokoro',
      overrideTtsVoices: { qwen: { name: 'qwen-wren-uuid' }, kokoro: { name: 'af_heart' } },
    });
  const onK = (extra: Row = {}): Row =>
    follower({
      voiceUuid: 'wren-uuid',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-wren-uuid' } },
      ...extra,
    });
  /* Each follower, and what she plays after another designed voice and after a clone on X. */
  const ROWS: [string, () => Row, 'moved' | 'kept', string, string][] = [
    ['23 lent', () => lent(), 'moved', 'T', 'K'],
    ['24 no mark, on K', () => onK(), 'moved', 'T', 'K'],
    ['24 no mark, with an old sharedVoiceId', () => onK({ sharedVoiceId: 'wren' }), 'moved', 'T', 'K'],
    ['25 nothing stored', () => follower(), 'moved', 'T', 'K'],
    ['26 own Kokoro, lent Qwen', () => ownKokoro(), 'kept', 'kokoro:af_heart', 'kokoro:af_heart'],
    ['27 locked on K', () => lent({ voiceState: 'locked' }), 'kept', 'K', 'K'],
    [
      '27 own designed voice',
      () => onK({ voiceUuid: 'own-uuid', overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } } }),
      'kept',
      'OWN',
      'OWN',
    ],
    [
      '27 own voice, with a mark that names K',
      () =>
        lent({ voiceUuid: 'own-uuid', overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } } }),
      'kept',
      'OWN',
      'OWN',
    ],
  ];
  const book = (y: Row) => {
    writePt('qwen-own-uuid', 'OWN');
    writeBook(X_BOOK, 2, [xRow(), zed()]);
    writeBook(Y_BOOK, 3, [y]);
  };

  it.each(ROWS)('row %s: another designed voice', async (_n, make, list, heard) => {
    book(make());

    const out = await follow(redesigned());

    expect(ids(out[list])).toEqual(['Book Three/wren']);
    expect(out.failed).toEqual([]);
    await hear(heard);
  });

  it.each(ROWS)('row %s: X gets a clone', async (_n, make, _list, _moved, heard) => {
    book(make());

    const out = await follow(await cloned());

    expect(out.moved).toEqual([]);
    expect(out.failed).toEqual([]);
    await hear(heard, 'CLONE');
  });

  it('row 25: stores what she plays when X gets a clone', async () => {
    book(follower());

    await follow(await cloned());

    expect(readRow(Y_BOOK, 'wren').overrideTtsVoices.qwen.name).toBe('qwen-wren-uuid');
  });

  it('row 26: her Qwen slot moves behind her own Kokoro voice', async () => {
    book(ownKokoro());

    await follow(redesigned());

    const after = readRow(Y_BOOK, 'wren');
    expect(after.overrideTtsVoices.qwen.name).toBe('qwen-t-uuid');
    expect(after.overrideTtsVoices.kokoro.name).toBe('af_heart');
    expect(after.ttsEngine).toBe('kokoro');
  });

  it('row 27: a follower who declined the book is not touched', async () => {
    const declined = lent({ declinedVoiceFrom: [bookId(X_BOOK)] });
    book(declined);

    const out = await follow(redesigned());

    expect(out).toEqual({ moved: [], kept: [], failed: [] });
    expect(readRow(Y_BOOK, 'wren')).toEqual(declined);
  });

  it('row 30: the follower of the follower moves as she does', async () => {
    writeBook(X_BOOK, 2, [xRow(), zed()]);
    writeBook(Y_BOOK, 3, [lent()]);
    writeBook('Book Four', 4, [lent({}, Y_BOOK)]);

    const out = await follow(redesigned());

    expect(ids(out.moved)).toEqual(['Book Three/wren', 'Book Four/wren']);
    expect(await plays('Book Four', 'wren')).toBe('T');
    await hear('T');
    expect(await plays('Book Four', 'wren')).toBe('T');
  });

  it.each([
    ['row 28: her book', Y_BOOK],
    ['row 29: the book of X', X_BOOK],
  ])('%s is not confirmed: no voice changes, and she has her mark', async (_n, title) => {
    for (const y of [lent(), follower()]) {
      writePt('qwen-wren-uuid', 'K');
      writeBook(X_BOOK, 2, [xRow(), zed()]);
      writeBook(Y_BOOK, 3, [y]);
      stateOf(Y_BOOK, { castConfirmed: true });
      stateOf(title, { castConfirmed: false });

      const out = await follow(redesigned());

      expect(out).toEqual({ moved: [], kept: [], failed: [] });
      expect(readRow(Y_BOOK, 'wren').linkedVoice.slots.qwen).toEqual({ name: 'qwen-wren-uuid' });
      await hear('K');
    }
  });

  it('drops the preview that a follower who moves had staged', async () => {
    const { previewVoiceIdFor } = await import('./qwen-voice.js');
    const preview = previewVoiceIdFor('qwen-wren-uuid', bookId(Y_BOOK), 'wren');
    writePt(preview, 'PREVIEW');
    writeBook(X_BOOK, 2, [xRow()]);
    writeBook(Y_BOOK, 3, [lent()]);

    await follow(redesigned());

    expect(voiceFiles()).not.toContain(`${preview}.pt`);
  });
});

describe('after the change: chains', () => {
  it('moves a chain of three', async () => {
    writeBook(X_BOOK, 2, [xRow()]);
    writeBook(Y_BOOK, 3, [lent()]);
    writeBook('Book Four', 4, [follower(linkTo(Y_BOOK))]);

    const out = await follow(redesigned());

    expect(ids(out.moved)).toEqual(['Book Three/wren', 'Book Four/wren']);
    expect(await plays('Book Four', 'wren')).toBe('T');
  });

  it('visits each row of a loop once', async () => {
    writeBook(X_BOOK, 2, [xRow(linkTo(Y_BOOK))]);
    writeBook(Y_BOOK, 3, [lent()]);

    const out = await follow(redesigned());

    expect(ids(out.moved)).toEqual(['Book Three/wren']);
  });

  it('keeps the engine a follower chose for her own book', async () => {
    writeBook(X_BOOK, 2, [xRow()]);
    writeBook(Y_BOOK, 3, [
      lent({
        ttsEngine: 'kokoro',
        overrideTtsVoices: { qwen: { name: 'qwen-wren-uuid' }, kokoro: { name: 'af_sky' } },
      }),
    ]);

    await follow(redesigned());

    expect(await plays(Y_BOOK, 'wren')).toBe('kokoro:af_sky');
    expect(readRow(Y_BOOK, 'wren').voiceUuid).toBe('t-uuid');
  });

  it.each([
    ['with her voice stored', () => lent()],
    ['with nothing stored', () => follower()],
  ])('keeps a follower in another language, and the row below her, %s', async (_n, make) => {
    writeBook(X_BOOK, 2, [xRow(), zed()]);
    writeBook(Y_BOOK, 3, [make()]);
    writeBook('Book Four', 4, [follower(linkTo(Y_BOOK))]);
    stateOf(Y_BOOK, { language: 'de' });
    stateOf('Book Four', { language: 'de' });

    const out = await follow(redesigned());

    expect(ids(out.kept)).toEqual(['Book Three/wren']);
    expect(out.moved).toEqual([]);
    expect(await plays('Book Four', 'wren')).toBe('K');
    await hear('K');
    expect(await plays('Book Four', 'wren')).toBe('K');
  });

  it.each([
    ['a Kokoro voice, in an English book', 'en', VOICES_KOKORO, 'kokoro:af_heart'],
    ['a Kokoro voice, in a German book', 'de', VOICES_KOKORO, 'K'],
    ['a My voice, in a German book', 'de', 'mine', 'MINE'],
  ])('gives a follower %s', async (_n, language, voice, heard) => {
    await libraryEntry();
    writePt('qwen-lib-1', 'MINE');
    writeBook(X_BOOK, 2, [xRow()]);
    writeBook(Y_BOOK, 3, [lent()]);
    stateOf(Y_BOOK, { language });

    await follow(
      voice === 'mine'
        ? row('wren', { name: 'Wren', ...libSlot })
        : xRow({
            ttsEngine: 'kokoro',
            overrideTtsVoices: {
              qwen: { name: 'qwen-wren-uuid' },
              kokoro: { name: 'af_heart' },
            },
          }),
    );

    expect(await plays(Y_BOOK, 'wren')).toBe(heard);
  });

  it('plays a voice without a uuid from the file under the link id', async () => {
    writePt('qwen-zed', 'ZBYTES');
    const onZed = {
      voiceId: 'zed',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-zed' } },
    };
    writeBook(X_BOOK, 2, [xRow(), row('zed', onZed)]);
    writeBook(Y_BOOK, 3, [lent()]);
    writeBook('Book Four', 4, [lent({}, Y_BOOK)]);

    await follow(row('wren', { name: 'Wren', ...onZed }));

    for (const title of [Y_BOOK, 'Book Four']) {
      expect(await plays(title, 'wren')).toBe('ZBYTES');
      expect(readRow(title, 'wren').voiceId).toBe('zed');
    }
  });
});

describe('after the change: X has no voice', () => {
  const none = () => row('wren', { name: 'Wren' });
  const books = () => {
    writeBook(X_BOOK, 2, [xRow()]);
    writeBook(Y_BOOK, 3, [lent()]);
    writeBook('Book Four', 4, [lent({}, Y_BOOK)]);
  };

  it('changes nobody unless the user cleared it', async () => {
    books();

    const out = await follow(none());

    expect(out).toEqual({ moved: [], kept: [], failed: [] });
    expect(readRow(Y_BOOK, 'wren')).toEqual(lent());
    expect(readRow('Book Four', 'wren')).toEqual(lent({}, Y_BOOK));
  });

  it('removes the lent values when the user cleared it', async () => {
    books();

    const out = await follow(none(), { cleared: true });

    expect(ids(out.moved)).toEqual(['Book Three/wren', 'Book Four/wren']);
    for (const title of [Y_BOOK, 'Book Four']) {
      expect(readRow(title, 'wren').overrideTtsVoices?.qwen).toBeUndefined();
      expect(readRow(title, 'wren').voiceUuid).toBeUndefined();
    }
  });

  it('removes them also in another language', async () => {
    books();
    stateOf(Y_BOOK, { language: 'de' });

    await follow(none(), { cleared: true });

    expect(readRow(Y_BOOK, 'wren').voiceUuid).toBeUndefined();
  });
});

describe('after the change: a follower who cannot be written', () => {
  const chain = (y: Row = lent()) => {
    writeBook(X_BOOK, 2, [xRow()]);
    writeBook(Y_BOOK, 3, [y]);
    writeBook('Book Four', 4, [lent({}, Y_BOOK)]);
  };
  const noPath = (out: unknown) =>
    expect(JSON.stringify(out)).not.toMatch(/cast\.json|audiobook-own-voice|[\\/]books/);
  const failedY = (canRetry: boolean) => ({
    moved: [],
    kept: [],
    failed: [
      {
        bookId: bookId(Y_BOOK),
        title: Y_BOOK,
        characterId: 'wren',
        name: 'Wren',
        canRetry,
      },
    ],
  });

  it('names her when her cast cannot be written, and stops her branch', async () => {
    chain();

    const out = await follow(redesigned(), {
      between: () => (renameFault.dest = Y_BOOK),
    }).finally(() => (renameFault.dest = ''));

    expect(out).toEqual(failedY(true));
    noPath(out);
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
    expect(await plays('Book Four', 'wren')).toBe('K');
  });

  it('names her when her lock times out', async () => {
    chain();

    const out = await follow(redesigned(), { between: () => (lockFault.armed = true) });

    expect(out).toEqual(failedY(true));
    noPath(out);
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
  });

  it('offers no second try for a follower with no mark', async () => {
    writePt('qwen-own-uuid', 'OWN');
    chain(
      follower({
        voiceUuid: 'own-uuid',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } },
      }),
    );

    const out = await follow(redesigned(), { between: () => (lockFault.armed = true) });

    expect(out).toEqual(failedY(false));
  });

  it('does not write a follower who could not be read before the change', async () => {
    chain(follower());
    lockFault.armed = true;

    const out = await follow(redesigned());

    expect(out.failed).toMatchObject([{ canRetry: false }]);
    expect(readRow(out.failed[0].title, 'wren').linkedVoice ?? null).toBeNull();
  });
});

const SOURCE = 'Book One';

/* Book One has Wren on K, Bob on B, Ann on A and a Carl with no voice. Wren in Book Two follows
   Wren in Book One with everything lent; Wren in Book Three follows her. */
function linkWorld(y: Row = lent(), x: Row = lent({}, SOURCE), more: Row[] = [zed()]) {
  writePt('qwen-bob-uuid', 'B');
  writePt('qwen-ann-uuid', 'A');
  writePt('qwen-own-uuid', 'OWN');
  writeBook(SOURCE, 1, [
    xRow(),
    designed('bob', 'bob-uuid', { name: 'Bob' }),
    designed('ann', 'ann-uuid', { name: 'Ann' }),
    row('carl', { name: 'Carl' }),
  ]);
  writeBook(X_BOOK, 2, [x, ...more]);
  writeBook(Y_BOOK, 3, [y]);
}

const link = async (to = 'bob') => {
  const res = await post(X_BOOK, 'link-prior', {
    confirmLastVoice: true,
    sourceCharacterId: 'wren',
    targetBookId: bookId(SOURCE),
    targetCharacterId: to,
  });
  expect(res.status).toBe(200);
  return res.body;
};

const onOldFile = (extra: Row = {}): Row =>
  follower({
    voiceUuid: 'wren-uuid',
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-wren-uuid' } },
    ...extra,
  });

const named = (title: string) => ({
  bookId: bookId(title),
  title,
  characterId: 'wren',
  name: 'Wren',
});

describe('a hand link: the followers of the linked character', () => {
  it('moves a follower who holds only the uuid of the character, with no slot', async () => {
    linkWorld(follower({ voiceUuid: 'wren-uuid' }));

    await link();

    expect(await plays(Y_BOOK, 'wren')).toBe('B');
  });

  it('leaves a follower whose own never saved voice has no file: she plays through the link', async () => {
    linkWorld(follower({ voiceUuid: 'gone-uuid' }));

    await link();

    expect(readRow(Y_BOOK, 'wren').overrideTtsVoices).toBeUndefined();
    expect(readRow(Y_BOOK, 'wren').voiceUuid).toBe('gone-uuid');
    expect(await plays(Y_BOOK, 'wren')).toBe('B');
  });

  it('row 26: her Qwen slot takes the new voice behind her own', async () => {
    linkWorld(
      lent({
        ttsEngine: 'kokoro',
        overrideTtsVoices: { qwen: { name: 'qwen-wren-uuid' }, kokoro: { name: 'af_heart' } },
      }),
    );

    await link();

    expect(readRow(Y_BOOK, 'wren').overrideTtsVoices.qwen.name).toBe('qwen-bob-uuid');
  });

  it('row 23 with a voice that has no uuid: the follower moves and Z stays', async () => {
    const legacy = {
      voiceId: 'wren',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
    };
    writePt('qwen-wren', 'LEGACY');
    const mark = (from: string): Row => ({
      from: { bookId: bookId(from), characterId: 'wren' },
      ttsEngine: 'qwen',
      voiceStyle: 'a bright voice',
      slots: { qwen: { name: 'qwen-wren' } },
    });
    linkWorld(
      follower({ ...legacy, linkedVoice: mark(X_BOOK) }),
      follower({ ...legacy, ...linkTo(SOURCE), linkedVoice: mark(SOURCE) }),
      [row('zed', legacy)],
    );

    await link();

    expect(await plays(Y_BOOK, 'wren')).toBe('B');
    expect(await plays(X_BOOK, 'zed')).toBe('LEGACY');
  });

  it('a link to a character with no voice takes the lent voices of the followers', async () => {
    linkWorld();
    writeBook('Book Four', 4, [lent({}, Y_BOOK)]);

    await link('carl');

    for (const title of [X_BOOK, Y_BOOK, 'Book Four']) {
      expect(readRow(title, 'wren').overrideTtsVoices?.qwen).toBeUndefined();
      expect(readRow(title, 'wren').voiceUuid).toBeUndefined();
    }
  });

  it('does not move anybody when the character is locked', async () => {
    linkWorld(lent(), lent({ voiceState: 'locked' }, SOURCE));
    const before = readRows(Y_BOOK);

    const body = await link();

    expect(body.followers).toEqual({ moved: [], kept: [], failed: [] });
    expect(readRows(Y_BOOK)).toEqual(before);
  });

  const linkedToBob = () => readRow(X_BOOK, 'wren').matchedFrom?.characterId === 'bob';

  /* Runs `fault` at the first cast lock taken once X has been written: the follow step. */
  async function linkWithFault(fault: () => boolean) {
    lockFault.when = () => linkedToBob() && fault();
    lockFault.armed = true;
    try {
      return await link();
    } finally {
      Object.assign(lockFault, { armed: false, when: undefined });
      renameFault.dest = '';
    }
  }

  it('row 41: a stop after the write of X leaves them on K, and the same link moves them', async () => {
    linkWorld();
    writeBook('Book Four', 4, [lent({}, Y_BOOK)]);

    await linkWithFault(() => true);

    for (const title of [Y_BOOK, 'Book Four']) expect(await plays(title, 'wren')).toBe('K');
    await designZ();
    for (const title of [Y_BOOK, 'Book Four']) expect(await plays(title, 'wren')).toBe('K');

    await link();

    for (const title of [Y_BOOK, 'Book Four']) expect(await plays(title, 'wren')).toBe('B');
  });

  describe.each([
    ['marked', () => lent()],
    ['unmarked', () => onOldFile()],
  ])('row 45, a %s follower', (_n, make) => {
    it.each([
      [
        'whose cast cannot be written',
        () => {
          renameFault.dest = Y_BOOK;
          return false;
        },
      ],
      ['whose lock times out', () => true],
    ])('%s: named without a path, and the same link moves her', async (_w, fault) => {
      linkWorld(make());

      const body = await linkWithFault(fault);

      expect(body.followers).toEqual({
        moved: [],
        kept: [],
        failed: [{ ...named(Y_BOOK), canRetry: true }],
      });
      expect(JSON.stringify(body)).not.toMatch(/cast\.json|audiobook-own-voice|[\\/]books/);
      expect(await plays(X_BOOK, 'wren')).toBe('B');
      expect(await plays(Y_BOOK, 'wren')).toBe('K');

      await link();

      expect(await plays(Y_BOOK, 'wren')).toBe('B');
    });
  });

  it('row 48: of two links at once, the follower ends on what the character plays', async () => {
    linkWorld();
    followHook.run = async () => {
      await link('ann');
    };

    await link();

    expect(await plays(X_BOOK, 'wren')).toBe('A');
    expect(await plays(Y_BOOK, 'wren')).toBe('A');
  });
});

/* The character copies Bob's designed voice, over her own. */
const copy = async (from = 'bob') => {
  const res = await post(X_BOOK, 'wren/copy-voice', {
    sourceBookId: bookId(SOURCE),
    sourceCharacterId: from,
    replace: true,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};

const request = (method: 'put', title: string, body: Row) =>
  supertest(app)[method](`/api/books/${bookId(title)}/state`).send(body);

const ACTIONS = [
  ['a hand link', () => link()],
  ['a copy', () => copy()],
] as const;

describe.each(ACTIONS)('%s: the followers move along', (_action, act) => {
  it.each([
    ['23 lent', () => lent(), 'B'],
    ['24 no mark, on K', () => onOldFile(), 'B'],
    ['24 no mark, with an old sharedVoiceId', () => onOldFile({ sharedVoiceId: 'wren' }), 'B'],
    ['25 nothing stored', () => follower(), 'B'],
    [
      '26 own Kokoro, lent Qwen',
      () =>
        lent({
          ttsEngine: 'kokoro',
          overrideTtsVoices: { qwen: { name: 'qwen-wren-uuid' }, kokoro: { name: 'af_heart' } },
        }),
      'kokoro:af_heart',
    ],
    ['27 locked on K', () => lent({ voiceState: 'locked' }), 'K'],
    [
      '27 own designed voice',
      () =>
        onOldFile({
          voiceUuid: 'own-uuid',
          overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } },
        }),
      'OWN',
    ],
    ['27 declined the book of X', () => lent({ declinedVoiceFrom: [bookId(X_BOOK)] }), 'K'],
  ])('row %s', async (_n, make, heard) => {
    linkWorld(make());

    await act();

    expect(await plays(X_BOOK, 'wren')).toBe('B');
    expect(await plays(Y_BOOK, 'wren')).toBe(heard);
    await designZ();
    expect(await plays(X_BOOK, 'wren')).toBe('B');
    expect(await plays(Y_BOOK, 'wren')).toBe(heard);
  });

  it('row 30: the follower of the follower moves too, and the answer names both', async () => {
    linkWorld();
    writeBook('Book Four', 4, [lent({}, Y_BOOK)]);

    const body = await act();

    expect(body.followers).toEqual({
      moved: [named(Y_BOOK), named('Book Four')],
      kept: [],
      failed: [],
    });
    expect(await plays('Book Four', 'wren')).toBe('B');
    expect(readRow('Book Four', 'wren').voiceId).toBe(readRow(X_BOOK, 'wren').voiceId);
  });

  it.each([
    ['row 28: her book', Y_BOOK],
    ['row 29: the book of X', X_BOOK],
  ])('%s is not confirmed: she plays K and has her mark', async (_n, title) => {
    for (const make of [() => onOldFile(), () => follower()]) {
      writePt('qwen-wren-uuid', 'K');
      linkWorld(make());
      stateOf(title, { castConfirmed: false });

      await act();

      expect(await plays(Y_BOOK, 'wren')).toBe('K');
      expect(readRow(Y_BOOK, 'wren').linkedVoice.slots.qwen).toEqual({ name: 'qwen-wren-uuid' });
    }
  });
});

describe('a copy: her own values, and a refused copy', () => {
  it('drops the link and the mark, and a cast save does not bring them back', async () => {
    linkWorld();

    await copy();
    const saved = await request('put', X_BOOK, { slice: 'cast', patch: { characters: readRows(X_BOOK) } });

    expect(saved.status).toBe(200);
    const after = readRow(X_BOOK, 'wren');
    expect(after.matchedFrom).toBeUndefined();
    expect(after.linkedVoice).toBeUndefined();
    expect(await plays(X_BOOK, 'wren')).toBe('B');
    expect(await plays(Y_BOOK, 'wren')).toBe('B');
  });

  it.each([
    ['a question first', { sourceCharacterId: 'bob' }],
    ['no voice to copy', { sourceCharacterId: 'carl', replace: true }],
  ])('writes nothing to a follower when the answer is %s', async (_n, body) => {
    linkWorld(onOldFile());
    const before = readRows(Y_BOOK);

    const res = await post(X_BOOK, 'wren/copy-voice', { sourceBookId: bookId(SOURCE), ...body });

    expect(res.status).toBe(409);
    expect(readRows(Y_BOOK)).toEqual(before);
  });
});

const MODEL = 'qwen3-tts-0.6b';
const designOn = (title: string, extra: Row = {}) =>
  post(title, 'wren/design-voice', { modelKey: MODEL, sampleVoiceId: 'wren', ...extra });
const keep = (title: string, previewVoiceId: string) =>
  post(title, 'wren/promote-voice', { previewVoiceId, modelKey: MODEL, sampleVoiceId: 'wren' });

/* Bob is on B, or on a copy of K made as the app makes one, so that its record is there. */
async function bobWorld(copyOfK: boolean, y: Row): Promise<{ key: string; bytes: string }> {
  linkWorld(y);
  if (!copyOfK) return { key: 'qwen-bob-uuid', bytes: 'B' };
  const { mintVoiceCopy } = await import('./qwen-voice.js');
  const made = await mintVoiceCopy('qwen-wren-uuid', false);
  writeBook(SOURCE, 1, [xRow(), designed('bob', made.voiceUuid, { name: 'Bob' })]);
  return { key: made.key, bytes: 'K' };
}

describe.each(ACTIONS)('%s: previews and running designs (row 49)', (_action, act) => {
  describe.each([
    ['his own file', false],
    ['a copy of K', true],
  ])('to a target on %s', (_t, copyOfK) => {
    it.each([
      ['the character', X_BOOK, () => lent()],
      ['a follower', Y_BOOK, () => lent()],
      ['a follower with nothing stored', Y_BOOK, () => follower()],
    ])('drops the preview of %s, and its Keep is refused', async (_w, title, y) => {
      const bob = await bobWorld(copyOfK, y());
      const preview = await designOn(title, { preview: true });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      const id = preview.body.voiceId as string;
      expect(voiceFiles()).toContain(`${id}.pt`);

      await act();

      expect(voiceFiles()).not.toContain(`${id}.pt`);
      expect((await keep(title, id)).status).not.toBe(200);
      expect(readPt(bob.key)).toBe(bob.bytes);
      expect(await plays(X_BOOK, 'wren')).toBe(bob.bytes);
      expect(await plays(Y_BOOK, 'wren')).toBe(bob.bytes);
    });

    it.each([
      ['the character', X_BOOK],
      ['a follower', Y_BOOK],
    ])('discards the running design of %s', async (_w, title) => {
      const bob = await bobWorld(copyOfK, lent());
      let during: undefined | (() => Promise<unknown>) = act;
      fetchMock.mockImplementation(async (url: unknown) => {
        const run = /design-voice/.test(String(url)) ? during : undefined;
        if (run) {
          during = undefined;
          await run();
        }
        return okAudio();
      });

      const res = await designOn(title);

      expect(during).toBeUndefined();
      expect(res.body.error).toMatch(/voice changed while it was being designed/);
      expect(readPt(bob.key)).toBe(bob.bytes);
      expect(await plays(X_BOOK, 'wren')).toBe(bob.bytes);
      expect(await plays(Y_BOOK, 'wren')).toBe(bob.bytes);
    });
  });

  it('leaves the preview of a follower with a voice of her own, and its Keep works', async () => {
    linkWorld(
      onOldFile({ voiceUuid: 'own-uuid', overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } } }),
    );
    const preview = await designOn(Y_BOOK, { preview: true });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const id = preview.body.voiceId as string;

    await act();

    expect(voiceFiles()).toContain(`${id}.pt`);
    const kept = await keep(Y_BOOK, id);
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(await plays(X_BOOK, 'wren')).toBe('B');
  });
});

/* Her own designed voice is B, the file Bob is on: the link moves the character onto it. */
describe('a follower with a voice of her own on the file the character moves to', () => {
  const ownB = { voiceUuid: 'bob-uuid', overrideTtsVoices: { qwen: { name: 'qwen-bob-uuid' } } };
  const OWN_ON_B = [
    ['marked', () => lent(ownB)],
    ['unmarked', () => onOldFile(ownB)],
  ] as const;

  /* Bob is designed again and saved, as the drawer does it. */
  async function redesignBob() {
    const res = await post(SOURCE, 'bob/design-voice', { modelKey: MODEL, sampleVoiceId: 'bob' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const saved = await supertest(app)
      .put('/api/voices/bob/override')
      .send({
        override: { engine: 'qwen', name: res.body.voiceId },
        scope: 'series',
        bookId: bookId(SOURCE),
        characterId: 'bob',
        voiceBefore: { engine: 'qwen', name: 'qwen-bob-uuid' },
      });
    expect(saved.ok, JSON.stringify(saved.body)).toBe(true);
    expect(await plays(SOURCE, 'bob')).not.toBe('B');
  }

  it.each(OWN_ON_B)('%s: she gets a copy, and a design of Bob does not change her', async (_n, make) => {
    linkWorld(make());

    const body = await link();

    expect(body.followers).toEqual({ moved: [], kept: [named(Y_BOOK)], failed: [] });
    const after = readRow(Y_BOOK, 'wren');
    expect(after.voiceUuid).not.toBe('bob-uuid');
    expect(after.matchedFrom.bookId).toBe(bookId(X_BOOK));
    expect(after.linkedVoice.from.bookId).toBe(bookId(X_BOOK));
    await redesignBob();
    expect(await plays(Y_BOOK, 'wren')).toBe('B');
  });

  it('she gets one in a book of another language too', async () => {
    linkWorld(lent(ownB));
    stateOf(Y_BOOK, { language: 'de' });

    const body = await link();

    expect(body.followers.kept).toEqual([named(Y_BOOK)]);
    expect(readRow(Y_BOOK, 'wren').voiceUuid).not.toBe('bob-uuid');
  });

  it('the follower who follows her takes her copy, and neither is named as moved', async () => {
    linkWorld(lent(ownB));
    writeBook('Book Four', 4, [
      lent(
        {
          ...ownB,
          linkedVoice: {
            from: { bookId: bookId(Y_BOOK), characterId: 'wren' },
            voiceUuid: 'bob-uuid',
            ttsEngine: 'qwen',
            voiceStyle: 'a bright voice',
            slots: { qwen: { name: 'qwen-bob-uuid' } },
          },
        },
        Y_BOOK,
      ),
    ]);

    const body = await link();

    expect(body.followers).toEqual({ moved: [], kept: [named(Y_BOOK)], failed: [] });
    expect(readRow('Book Four', 'wren').voiceUuid).toBe(readRow(Y_BOOK, 'wren').voiceUuid);
    await redesignBob();
    expect(await plays('Book Four', 'wren')).toBe('B');
  });

  it('keeps her preview, and its Keep works', async () => {
    linkWorld(lent(ownB));
    const preview = await designOn(Y_BOOK, { preview: true });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const id = preview.body.voiceId as string;

    await link();

    expect(voiceFiles()).toContain(`${id}.pt`);
    const kept = await keep(Y_BOOK, id);
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(await plays(X_BOOK, 'wren')).toBe('B');
  });

  it('makes no copy when nothing of hers would be shared', async () => {
    linkWorld(
      lent({ voiceUuid: 'own-uuid', overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } } }),
    );
    const files = voiceFiles();

    await link();

    expect(readRow(Y_BOOK, 'wren').voiceUuid).toBe('own-uuid');
    expect(voiceFiles()).toEqual(files);
  });
});

describe('an analysis that takes a voice because the languages differ', () => {
  async function analyse() {
    const { judgeStaleLinks } = await import('./analysis.js');
    const { materialisePriorAtRunStart } = await import('../workspace/analysis-cast-io.js');
    const { findBookByBookId } = await import('../workspace/scan.js');
    const { bookDir } = (await findBookByBookId(bookId(X_BOOK)))!;
    const staleLinkKeys = await judgeStaleLinks(bookId(X_BOOK), readRows(X_BOOK) as never);
    await materialisePriorAtRunStart({
      bookDir,
      bookId: bookId(X_BOOK),
      staleLinkKeys,
      runOwnedIds: new Set(),
      ledger: {},
    });
  }
  const germanWorld = () => {
    linkWorld(follower());
    writeBook('Book Four', 4, [follower(linkTo(Y_BOOK))]);
    for (const title of [X_BOOK, Y_BOOK, 'Book Four']) stateOf(title, { language: 'de' });
  };

  it('stores what the followers play before it takes the voice', async () => {
    germanWorld();
    for (const title of [Y_BOOK, 'Book Four']) expect(await plays(title, 'wren')).toBe('K');

    await analyse();

    expect(readRow(X_BOOK, 'wren').matchedFrom).toBeUndefined();
    expect(readRow(X_BOOK, 'wren').overrideTtsVoices?.qwen).toBeUndefined();
    for (const title of [Y_BOOK, 'Book Four']) expect(await plays(title, 'wren')).toBe('K');
  });

  it('keeps the link for this run when a follower cannot be written', async () => {
    germanWorld();
    renameFault.dest = Y_BOOK;

    await analyse().finally(() => (renameFault.dest = ''));

    expect(readRow(X_BOOK, 'wren').matchedFrom.bookId).toBe(bookId(SOURCE));
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
  });

  it('does not scan the library when no row loses a voice', async () => {
    linkWorld(follower());
    const scans = forkHook.scans;

    await analyse();

    expect(forkHook.scans).toBe(scans);
  });
});

/* A merge folds X into M, another character of her book: X's followers follow M. */
const ROUTES = [
  ['a merge', 'merge'],
  ['an accepted suggestion', 'merge-suggestions/accept'],
] as const;
const M_VOICED = (id = 'mm', uuid = 'mm-uuid', bytes = 'M'): Row => {
  writePt(`qwen-${uuid}`, bytes);
  return designed(id, uuid, { name: id });
};
const M_SILENT = (id = 'mm'): Row => row(id, { name: id });

describe.each(ROUTES)('%s: the followers of the merged character (row 38)', (_name, path) => {
  const merge = (sourceId = 'wren', targetId = 'mm') => post(X_BOOK, path, { sourceId, targetId, confirmLastVoice: true });
  const KINDS = [
    ['a lent follower', () => lent()],
    ['a follower with nothing stored', () => follower()],
  ] as const;

  it.each(KINDS)('%s takes the voice of M, also after a design of Z', async (_kind, y) => {
    writeBook(X_BOOK, 2, [xRow(), zed(), M_VOICED()]);
    writeBook(Y_BOOK, 3, [y()]);

    const res = await merge();

    expect(res.status).toBe(200);
    expect(ids(res.body.followers.moved)).toEqual(['Book Three/wren']);
    expect(res.body.followers.failed).toEqual([]);
    expect(await plays(Y_BOOK, 'wren')).toBe('M');
    /* The link and the mark keep the old id together. */
    const after = readRow(Y_BOOK, 'wren');
    expect(after.matchedFrom.characterId).toBe('wren');
    expect(after.linkedVoice.from.characterId).toBe('wren');
    await designZ();
    expect(await plays(Y_BOOK, 'wren')).toBe('M');
  });

  it.each(KINDS)('%s keeps her voice when M has none, also after a design of Z', async (_kind, y) => {
    writeBook(X_BOOK, 2, [xRow(), zed(), M_SILENT()]);
    writeBook(Y_BOOK, 3, [y()]);

    const res = await merge();

    expect(res.status).toBe(200);
    expect(res.body.followers.moved).toEqual([]);
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
    await designZ();
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
    expect(readRow(Y_BOOK, 'wren').linkedVoice.slots.qwen).toBeDefined();
  });

  it.each(KINDS)('%s plays the voice of N after two merges', async (_kind, y) => {
    writeBook(X_BOOK, 2, [xRow(), zed(), M_SILENT(), M_VOICED('nn', 'nn-uuid', 'N')]);
    writeBook(Y_BOOK, 3, [y()]);

    expect((await merge('wren', 'mm')).status).toBe(200);
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
    expect((await merge('mm', 'nn')).status).toBe(200);

    expect(await plays(Y_BOOK, 'wren')).toBe('N');
    await designZ();
    expect(await plays(Y_BOOK, 'wren')).toBe('N');
  });

  it.each([
    ['lent', () => lent({ matchedFrom: linkTo(X_BOOK, 'unknown-male').matchedFrom, linkedVoice: undefined })],
    ['nothing stored', () => follower(linkTo(X_BOOK, 'unknown-male'))],
  ])('a follower of a catch-all row keeps her voice (%s)', async (_kind, y) => {
    writeBook(X_BOOK, 2, [
      xRow({ id: 'unknown-male' }),
      zed(),
      M_VOICED(),
      M_VOICED('nn', 'nn-uuid', 'N'),
    ]);
    writeBook(Y_BOOK, 3, [y()]);

    const res = await merge('unknown-male', 'mm');

    expect(res.status).toBe(200);
    expect(res.body.followers.moved).toEqual([]);
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
    /* Nor does a later merge of the character that took the id over reach her. */
    expect((await merge('mm', 'nn')).status).toBe(200);
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
    await designZ();
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
  });

  it.each([
    ['the suggestion removal', 'cast-merge-suggestions.json'],
    ['the id history', 'cast-id-history.json'],
  ])('moves the followers when %s fails, and the request still fails', async (_what, file) => {
    writeBook(X_BOOK, 2, [xRow(), zed(), M_VOICED()]);
    writeBook(Y_BOOK, 3, [follower()]);
    const { writeFileSync } = await import('node:fs');
    const { findBookByBookId } = await import('../workspace/scan.js');
    const { castMergeSuggestionsJsonPath } = await import('../workspace/paths.js');
    const { bookDir } = (await findBookByBookId(bookId(X_BOOK)))!;
    writeFileSync(
      castMergeSuggestionsJsonPath(bookDir),
      JSON.stringify({ suggestions: [{ sourceId: 'wren', targetId: 'mm', reason: 'r' }] }),
    );
    renameFault.dest = file;

    const res = await merge().then((r) => r);
    renameFault.dest = '';

    expect(res.status).toBe(500);
    expect(readRows(X_BOOK).map((c) => c.id)).not.toContain('wren');
    expect(await plays(Y_BOOK, 'wren')).toBe('M');
  });

  it('writes nothing to a follower when the merge is refused', async () => {
    writeBook(X_BOOK, 2, [xRow(), zed()]);
    const before = follower();
    writeBook(Y_BOOK, 3, [before]);
    stateOf(Y_BOOK, { castConfirmed: false });

    const res = await merge('wren', 'nobody');

    expect(res.status).toBe(404);
    expect(readRow(Y_BOOK, 'wren')).toEqual(before);
  });
});

/* ---- The confirm of a cast: `PUT /state` as the app sends it. ---- */

const confirm = async (title: string) => {
  const res = await request('put', title, { slice: 'state', patch: { castConfirmed: true } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const moveLink = async (title: string, to: string) => {
  const rows = readRows(title).map((r) =>
    r.id === 'wren' ? { ...r, ...linkTo(SOURCE, to) } : r,
  );
  const res = await request('put', title, { slice: 'cast', patch: { characters: rows } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

describe('a confirmed cast: the linked characters take their voice', () => {
  describe.each(ACTIONS)('%s', (_action, act) => {
    it.each([
      ['row 28', Y_BOOK, 'on K', () => onOldFile()],
      ['row 28', Y_BOOK, 'nothing stored', () => follower()],
      ['row 29', X_BOOK, 'on K', () => onOldFile()],
      ['row 29', X_BOOK, 'nothing stored', () => follower()],
    ])('%s, %s confirmed later, %s: the new voice', async (_row, title, _stored, make) => {
      linkWorld(make());
      stateOf(title, { castConfirmed: false });
      await act();
      expect(await plays(Y_BOOK, 'wren')).toBe('K');

      const body = await confirm(title);

      expect(await plays(Y_BOOK, 'wren')).toBe('B');
      expect(body.followers).toEqual({ moved: [named(Y_BOOK)], kept: [], failed: [] });
      await designZ();
      expect(await plays(Y_BOOK, 'wren')).toBe('B');
    });
  });

  it('row 28, a design of Z, then the confirm: the new voice', async () => {
    linkWorld();
    stateOf(Y_BOOK, { castConfirmed: false });
    await link();
    await designZ();
    expect(await plays(Y_BOOK, 'wren')).toBe('K');

    await confirm(Y_BOOK);

    expect(await plays(Y_BOOK, 'wren')).toBe('B');
  });

  it('a new voice with no uuid: Y and her follower play its bytes', async () => {
    linkWorld();
    writePt('qwen-bob', 'LEGACY');
    const source = readRows(SOURCE).map((r) =>
      r.id === 'bob'
        ? row('bob', {
            name: 'Bob',
            ttsEngine: 'qwen',
            overrideTtsVoices: { qwen: { name: 'qwen-bob' } },
          })
        : r,
    );
    writeBook(SOURCE, 1, source);
    writeBook('Book Four', 4, [lent({}, Y_BOOK)]);
    stateOf(Y_BOOK, { castConfirmed: false });
    await link();

    const body = await confirm(Y_BOOK);

    expect(await plays(Y_BOOK, 'wren')).toBe('LEGACY');
    expect(await plays('Book Four', 'wren')).toBe('LEGACY');
    expect(body.followers.moved).toEqual([named(Y_BOOK), named('Book Four')]);
  });

  it.each([
    ['Y first', [Y_BOOK, X_BOOK]],
    ['X first', [X_BOOK, Y_BOOK]],
  ])('two linked books, %s: both end on the same voice', async (_n, order) => {
    linkWorld();
    stateOf(X_BOOK, { castConfirmed: false });
    stateOf(Y_BOOK, { castConfirmed: false });
    await link();

    for (const title of order) await confirm(title);

    expect(await plays(X_BOOK, 'wren')).toBe('B');
    expect(await plays(Y_BOOK, 'wren')).toBe('B');
  });

  it('answers the voices of the book as they are after the follow step', async () => {
    linkWorld();
    stateOf(Y_BOOK, { castConfirmed: false });
    await link();

    const body = await confirm(Y_BOOK);

    expect(body.castVoices[0].overrideTtsVoices.qwen.name).toBe('qwen-bob-uuid');
  });

  it('removes nothing after the character she follows lost her voice', async () => {
    linkWorld();
    stateOf(Y_BOOK, { castConfirmed: false });
    await link('carl');
    const before = readRows(Y_BOOK);

    const body = await confirm(Y_BOOK);

    expect(readRows(Y_BOOK)).toEqual(before);
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
    expect(body.followers.failed).toEqual([]);
  });

  it('keeps what she plays when her link moved before the confirm', async () => {
    linkWorld();
    stateOf(Y_BOOK, { castConfirmed: false });
    await moveLink(Y_BOOK, 'bob');

    await confirm(Y_BOOK);

    expect(readRow(Y_BOOK, 'wren').matchedFrom.characterId).toBe('bob');
    expect(await plays(Y_BOOK, 'wren')).toBe('K');
  });

  it('keeps what she plays when her link moves after the confirm', async () => {
    linkWorld();
    stateOf(Y_BOOK, { castConfirmed: false });
    await confirm(Y_BOOK);
    const heard = await plays(Y_BOOK, 'wren');

    await moveLink(Y_BOOK, 'bob');

    expect(await plays(Y_BOOK, 'wren')).toBe(heard);
  });

  it('leaves a row with no mark that is not on the same file', async () => {
    linkWorld(
      follower({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_heart' } } }),
    );
    stateOf(Y_BOOK, { castConfirmed: false });
    const before = readRows(Y_BOOK);

    await confirm(Y_BOOK);

    expect(readRows(Y_BOOK)).toEqual(before);
  });

  it('does nothing in a book that was confirmed before', async () => {
    linkWorld();
    const before = readRows(Y_BOOK);

    const body = await confirm(Y_BOOK);

    expect(body.followers).toBeUndefined();
    expect(readRows(Y_BOOK)).toEqual(before);
  });

  it('names a follower who cannot be written, without a path, and still confirms', async () => {
    linkWorld();
    stateOf(Y_BOOK, { castConfirmed: false });
    await link();
    renameFault.dest = join(Y_BOOK, '.audiobook', 'cast.json');

    let body;
    try {
      body = await confirm(Y_BOOK);
    } finally {
      renameFault.dest = '';
    }

    expect(body.followers).toEqual({
      moved: [],
      kept: [],
      failed: [{ ...named(Y_BOOK), canRetry: false }],
    });
    expect(JSON.stringify(body)).not.toMatch(/cast\.json|audiobook-own-voice|[\\/]books/);
  });

  it('scans the library for nothing when nobody is linked', async () => {
    writeBook(X_BOOK, 2, [xRow()]);
    stateOf(X_BOOK, { castConfirmed: false });
    forkHook.scans = 0;

    await confirm(X_BOOK);

    expect(forkHook.scans).toBe(0);
  });
});

/* "Only this book" on the assign route (plan 317, `keepFollowers`). The character is given the My
   voice `lib-2` (bytes NEW); her followers keep what they play, as their own. */
const newEntry = async () => {
  await writeEntry({
    voiceUuid: 'lib-2',
    name: 'Other Voice',
    provenance: 'designed',
    tags: [],
    pinned: false,
    engines: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  writePt('qwen-lib-2', 'NEW');
};
const sendAssign = (uuid: string, title: string, confirm?: Row) =>
  supertest(app)
    .post(`/api/voice-library/${uuid}/assign`)
    .send({
      bookId: bookId(title),
      characterId: 'wren',
      modelKey: 'qwen3-tts-0.6b',
      ...(confirm ? { confirm } : {}),
    });
const onlyThisBook = async (uuid = 'lib-2') => {
  const res = await sendAssign(uuid, X_BOOK, { replace: true, switchEngine: true, series: 'book' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const castBytes = async (title: string) => {
  const { readFileSync } = await import('node:fs');
  const { findBookByBookId } = await import('../workspace/scan.js');
  const { castJsonPath } = await import('../workspace/paths.js');
  return readFileSync(castJsonPath((await findBookByBookId(bookId(title)))!.bookDir), 'utf8');
};
const ownNow = async (title: string) => {
  const { lentOf } = await import('../workspace/linked-voice.js');
  const r = readRow(title, 'wren') as unknown as Parameters<typeof lentOf>[0];
  expect(lentOf(r)).toEqual({ slots: [], ttsEngine: false, voiceStyle: false });
  expect(readRow(title, 'wren').linkedVoice).toEqual({ from: expect.any(Object) });
};

describe('"Only this book": the linked characters keep their voice', () => {
  beforeEach(newEntry);

  it.each<[string, () => Row, string]>([
    ['23 lent', () => lent(), 'K'],
    ['24 no mark, on K', () => onOldFile(), 'K'],
    ['24 no mark, with an old sharedVoiceId', () => onOldFile({ sharedVoiceId: 'wren' }), 'K'],
    ['25 nothing stored', () => follower(), 'K'],
    [
      '26 own Kokoro, lent Qwen',
      () =>
        lent({
          ttsEngine: 'kokoro',
          overrideTtsVoices: { qwen: { name: 'qwen-wren-uuid' }, kokoro: { name: 'af_heart' } },
        }),
      'kokoro:af_heart',
    ],
    ['27 locked on K', () => lent({ voiceState: 'locked' }), 'K'],
    ['27 locked, nothing stored', () => follower({ voiceState: 'locked' }), 'K'],
    [
      '27 own designed voice',
      () =>
        onOldFile({
          voiceUuid: 'own-uuid',
          overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } },
        }),
      'OWN',
    ],
    ['27 declined the book of X', () => lent({ declinedVoiceFrom: [bookId(X_BOOK)] }), 'K'],
  ])('row %s', async (_n, make, heard) => {
    linkWorld(make());

    await onlyThisBook();

    await hear(heard, 'NEW');
  });

  it('row 23: her values are her own now, and the answer lists her as kept', async () => {
    linkWorld();

    const body = await onlyThisBook();

    await ownNow(Y_BOOK);
    expect(readRow(Y_BOOK, 'wren').ownVoiceId).toBe(readRow(Y_BOOK, 'wren').voiceId);
    expect(body.followers).toEqual({ moved: [], kept: [named(Y_BOOK)], failed: [] });
    expect(body.books).toBeUndefined();
  });

  it('row 25: a clone for X: a follower with nothing stored keeps K', async () => {
    await clonedEntry();
    writePt('qwen-lib-c', 'CLONE');
    linkWorld(follower());
    const { keepFollowers } = await import('./voice-follow.js');

    await keepFollowers({
      bookId: bookId(X_BOOK),
      characterId: 'wren',
      row: readRow(X_BOOK, 'wren') as unknown as CastCharacter,
    });

    expect(readRow(Y_BOOK, 'wren').overrideTtsVoices.qwen.name).toBe('qwen-wren-uuid');
    await ownNow(Y_BOOK);
  });

  it('a clone is never lent: nothing is stored while X has one', async () => {
    await clonedEntry();
    writePt('qwen-lib-c', 'CLONE');
    linkWorld(
      follower(),
      row('wren', {
        name: 'Wren',
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'qwen-lib-c', libraryUuid: 'lib-c', provenance: 'cloned' },
        },
      }),
    );

    await onlyThisBook();

    expect(readRow(Y_BOOK, 'wren').overrideTtsVoices?.qwen).toBeUndefined();
    await ownNow(Y_BOOK);
  });

  it.each([
    ['28 her book', Y_BOOK],
    ['29 the book of X', X_BOOK],
  ])('row %s is not confirmed: she keeps K', async (_n, title) => {
    for (const make of [() => onOldFile(), () => follower()]) {
      writePt('qwen-wren-uuid', 'K');
      linkWorld(make());
      stateOf(title, { castConfirmed: false });

      await onlyThisBook();

      expect(await plays(Y_BOOK, 'wren')).toBe('K');
      await ownNow(Y_BOOK);
    }
  });

  it('row 30: the follower of the follower is not touched and still follows her', async () => {
    linkWorld();
    writeBook('Book Four', 4, [lent({}, Y_BOOK)]);
    const before = await castBytes('Book Four');

    const body = await onlyThisBook();

    expect(await castBytes('Book Four')).toBe(before);
    expect(await plays('Book Four', 'wren')).toBe('K');
    expect(body.followers.kept).toEqual([named(Y_BOOK)]);
  });

  it.each([
    ['lent', () => lent()],
    ['no mark', () => onOldFile()],
    ['nothing stored', () => follower()],
  ])('row 43: stopped after keepFollowers, every row plays what it played: %s', async (_n, make) => {
    linkWorld(make());
    const { keepFollowers } = await import('./voice-follow.js');

    await keepFollowers({
      bookId: bookId(X_BOOK),
      characterId: 'wren',
      row: readRow(X_BOOK, 'wren') as unknown as CastCharacter,
    });

    for (const [title, id] of [
      [SOURCE, 'wren'],
      [X_BOOK, 'wren'],
      [X_BOOK, 'zed'],
      [Y_BOOK, 'wren'],
    ]) {
      expect(await plays(title, id)).toBe('K');
    }
  });

  it('row 46: a follower cannot be written: X is unchanged and the sentence names the book', async () => {
    linkWorld();
    const before = await castBytes(X_BOOK);
    renameFault.dest = Y_BOOK;

    const res = await sendAssign('lib-2', X_BOOK, { replace: true, series: 'book' });
    renameFault.dest = '';

    expect(res.status).toBe(409);
    expect(res.body.error).toContain(`"${Y_BOOK}"`);
    expect(res.body.error).not.toMatch(/cast\.json|audiobook-own-voice|[\\/]books|EACCES/);
    expect(await castBytes(X_BOOK)).toBe(before);
  });

  it('asks before it writes anything, the followers included', async () => {
    linkWorld();
    const before = [await castBytes(X_BOOK), await castBytes(Y_BOOK)];

    const res = await sendAssign('lib-2', X_BOOK, { replace: true });

    expect(res.status).toBe(409);
    expect(res.body.needs).toEqual(['series']);
    expect([await castBytes(X_BOOK), await castBytes(Y_BOOK)]).toEqual(before);
  });

  it('row 69: Three kept on My voice L hears its redesign, and her row does not change', async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'MINE');
    writeBook(X_BOOK, 2, [row('wren', { name: 'Wren', ...libSlot })]);
    writeBook(Y_BOOK, 3, [follower()]);
    await onlyThisBook();
    expect(await plays(Y_BOOK, 'wren')).toBe('MINE');
    const before = await castBytes(Y_BOOK);

    const body = { persona: 'a dark voice', modelKey: 'qwen3-tts-0.6b' };
    const staged = await supertest(app).post('/api/voice-library/lib-1/redesign').send(body);
    expect(staged.status, JSON.stringify(staged.body)).toBe(200);
    writePt('qwen-lib-1-preview', 'REDESIGNED'); // what the sidecar writes
    const done = await supertest(app).post('/api/voice-library/lib-1/redesign/promote').send(body);
    expect(done.status, JSON.stringify(done.body)).toBe(200);

    expect(await plays(Y_BOOK, 'wren')).toBe('REDESIGNED');
    expect(await castBytes(Y_BOOK)).toBe(before);
    expect(await plays(X_BOOK, 'wren')).toBe('NEW');
  });

  it('row 17: lent L assigned to her is her own, and takes no emotion', async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'MINE');
    linkWorld(
      lent(),
      follower({
        ...linkTo(SOURCE),
        ...libSlot,
        linkedVoice: {
          from: { bookId: bookId(SOURCE), characterId: 'wren' },
          slots: { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1' } },
        },
      }),
    );

    const res = await sendAssign('lib-1', X_BOOK);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await plays(X_BOOK, 'wren')).toBe('MINE');
    expect(readRow(X_BOOK, 'wren').linkedVoice.slots?.qwen).toBeUndefined();
    const emotion = await design('wren/design-voice', {
      sampleVoiceId: 'wren',
      emotion: 'angry',
    });
    expect(emotion.status).toBe(409);
    expect(emotion.body.error).toContain('from My voices');
  });

  describe.each([
    ['a designed voice', 'a designed voice'],
    ['a My voice', 'a My voice'],
    ['a Kokoro voice', 'a Kokoro voice'],
  ] as const)('Y on %s, all named wren', (_n, voice) => {
    const put = (override: Row | null) =>
      supertest(app)
        .put('/api/voices/wren/override')
        .send({ confirmLastVoice: true, override, bookId: bookId(X_BOOK), characterId: 'wren' });
    const designAndSave = async (title: string) => {
      const res = await post(title, 'wren/design-voice/stream', {
        persona: 'a dark voice',
        sampleVoiceId: 'wren',
        modelKey: 'qwen3-tts-0.6b',
      });
      expect(res.text).toMatch(/"designed"/);
      const r = readRow(title, 'wren');
      const saved = await supertest(app)
        .put(`/api/voices/${r.voiceId ?? 'wren'}/override`)
        .send({
          override: { engine: 'qwen', name: r.overrideTtsVoices.qwen.name },
          scope: 'series',
          bookId: bookId(title),
          characterId: 'wren',
          voiceBefore: null,
        });
      expect(saved.ok, JSON.stringify(saved.body)).toBe(true);
    };

    it.each([
      ['as she was kept', async () => {}],
      ['after she was designed and saved', () => designAndSave(Y_BOOK)],
    ])('a design, a pick and Auto on X leave her bytes, %s', async (_when, first) => {
      const { x, setup } = VOICES[voice];
      await setup();
      writeBook(X_BOOK, 2, [x()]);
      writeBook(Y_BOOK, 3, [follower()]);
      await onlyThisBook();
      await first();
      const hers = await plays(Y_BOOK, 'wren');

      await designAndSave(X_BOOK);
      expect(await plays(Y_BOOK, 'wren')).toBe(hers);
      expect((await put({ engine: 'kokoro', name: 'bm_george' })).status).toBe(200);
      expect(await plays(Y_BOOK, 'wren')).toBe(hers);
      expect((await put(null)).status).toBe(200);
      expect(await plays(Y_BOOK, 'wren')).toBe(hers);
    });
  });
});

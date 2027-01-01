/* Plan 317 part 3, the first half: who follows a character, and what is written to them before her
   voice changes. No route calls it yet, so it is run directly on casts on disk. */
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
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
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
      'only an equal preset',
      (): Row =>
        follower({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_heart' } } }),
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

/* Each makes her one who must not change now. */
const HELD: [string, () => void][] = [
  ['her book is not confirmed', () => stateOf(Y_BOOK, { castConfirmed: false })],
  ['the book of the character is not confirmed', () => stateOf(X_BOOK, { castConfirmed: false })],
  ['her book is in another language', () => stateOf(Y_BOOK, { language: 'de' })],
];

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

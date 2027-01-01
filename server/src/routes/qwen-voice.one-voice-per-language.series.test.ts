/* #7060 -- a row with no voice id plays `qwen-<character id>`, and two series can each have a
   `narrator` on that name who are not the same person. So the rows of another language are parted by
   series, each on a copy of its own. */
import {
  broken,
  ONE,
  TWO,
  THREE,
  FOUR,
  FIVE,
  SIX,
  RU,
  bookId,
  castPath,
  readRow,
  readPt,
  voiceFiles,
  writeBook,
  writePt,
  row,
  slot,
  heard,
  design,
  designed,
  setupOneVoicePerLanguageApp,
  type Row,
} from './__test-helpers__/one-voice-per-language.js';
import { describe, it, expect } from 'vitest';

setupOneVoicePerLanguageApp();

const ID = 'narrator';
const A = { series: 'Salt Roads' };
const B = { series: 'Iron Orchard' };
const ALONE = { isStandalone: true };

/* A row from before voice ids, on `qwen-narrator`. */
function old(title: string, position: number, state: Row = {}, extra: Row = {}) {
  writeBook(title, position, [row(ID, { ...slot(ID), ...extra })], state);
}
const library = () => writePt(`qwen-${ID}`, 'OLD-VOICE');
const uuidOf = (t: string): string => readRow(t, ID).voiceUuid;
const ownCopies = (...titles: string[]) => {
  for (const t of titles) expect(uuidOf(t), t).toBeTruthy();
  expect(new Set(titles.map(uuidOf)).size).toBe(titles.length);
};
const expectShared = (a: string, b: string) => {
  expect(uuidOf(a), a).toBeTruthy();
  expect(uuidOf(b), b).toBe(uuidOf(a));
};
const emotion = async (t: string) => {
  const res = await design(t, { emotion: 'angry' }, ID);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const baseFiles = () => voiceFiles().filter((f) => !f.includes('__'));

describe('old voices of two series stay apart (#7060)', () => {
  it.each([
    ['an English writer and two Russian series', {}, { ...RU, ...A }, { ...RU, ...B }],
    ['a Russian writer and two English series', RU, A, B],
    [
      'two series of one name by two authors',
      {},
      { ...RU, ...A, author: 'Ada Vale' },
      { ...RU, ...A, author: 'Bo Reed' },
    ],
  ])('gives each series a copy of its own: %s', async (_w, mine, second, third) => {
    library();
    old(ONE, 1, mine);
    old(TWO, 2, second);
    old(THREE, 3, third);

    await emotion(ONE);
    ownCopies(TWO, THREE);
    expect(await heard(TWO, undefined, ID)).toBe('OLD-VOICE');
    expect(await heard(THREE, undefined, ID)).toBe('OLD-VOICE');

    const file = `qwen-${uuidOf(THREE)}`;
    const before = readPt(file);
    await designed(TWO, ID);
    expect(await heard(TWO, undefined, ID)).toBe('DESIGN-2');
    expect(readPt(file)).toBe(before);
    expect(await heard(THREE, undefined, ID)).toBe('OLD-VOICE');
  });

  it('keeps two books of one series on one id', async () => {
    library();
    old(ONE, 1);
    old(TWO, 2, { ...RU, ...A });
    old(THREE, 3, { ...RU, ...B });
    old(FOUR, 4, { ...RU, ...A });

    await emotion(ONE);
    expectShared(TWO, FOUR);
    ownCopies(TWO, THREE);
  });

  it('gives each standalone book a copy of its own', async () => {
    library();
    old(ONE, 1);
    old(TWO, 2, { ...RU, ...ALONE });
    old(THREE, 3, { ...RU, ...ALONE });

    await emotion(ONE);
    ownCopies(TWO, THREE);
  });

  it('parts three languages by series', async () => {
    library();
    const de = { language: 'de' };
    old(ONE, 1);
    old(TWO, 2, { ...RU, ...A });
    old(THREE, 3, { ...RU, ...B });
    old(FOUR, 4, { ...de, ...A });
    old(FIVE, 5, { ...de, ...B });

    await emotion(ONE);
    ownCopies(TWO, THREE, FOUR, FIVE);
    expect(uuidOf(ONE)).toBeUndefined();
  });

  it('records neither copy as kept apart, so a book added later gets its series\' new design', async () => {
    const { isSeparatedVoice } = await import('../workspace/separated-voices.js');
    library();
    old(ONE, 1);
    old(TWO, 2, { ...RU, ...A });
    old(THREE, 3, { ...RU, ...B });

    await emotion(ONE);
    expect(await isSeparatedVoice(uuidOf(TWO))).toBe(false);
    expect(await isSeparatedVoice(uuidOf(THREE))).toBe(false);

    writeBook(FIVE, 5, [row(ID)], { ...RU, ...A });
    await designed(TWO, ID);
    expect(await heard(FIVE, undefined, ID)).toBe('DESIGN-2');
    expect(await heard(THREE, undefined, ID)).toBe('OLD-VOICE');
  });

  it('finishes a move that stopped after the first book, on the same ids', async () => {
    library();
    old(ONE, 1);
    old(TWO, 2, { ...RU, ...A });
    old(THREE, 3, { ...RU, ...B });
    old(FOUR, 4, { ...RU, ...A });

    broken.file = castPath(FOUR);
    expect((await design(ONE, { emotion: 'angry' }, ID)).status).not.toBe(200);
    const first = uuidOf(TWO);
    expect(first).toBeTruthy();
    expect(uuidOf(FOUR)).toBeUndefined();

    broken.file = '';
    await emotion(ONE);
    expect(uuidOf(TWO)).toBe(first);
    expectShared(TWO, FOUR);
    ownCopies(TWO, THREE);
    /* The old file and one copy for each series. */
    expect(baseFiles()).toHaveLength(3);
  });

  it('keeps one id for a voice id that two series share', async () => {
    writePt('qwen-shared', 'OLD-VOICE');
    const shared = { voiceUuid: 'shared', ...slot('shared') };
    old(ONE, 1, {}, shared);
    old(TWO, 2, { ...RU, ...A }, shared);
    old(THREE, 3, { ...RU, ...B }, shared);

    await emotion(ONE);
    expectShared(TWO, THREE);
    expect(uuidOf(TWO)).not.toBe('shared');
  });

  it('names the series on the copy of the followers that leave a voice of another language', async () => {
    const { readCopyRecord } = await import('../workspace/variant-base-rev.js');
    library();
    const mark = { voiceId: ID, ownVoiceId: ID };
    const link = { matchedFrom: { bookId: bookId(SIX), characterId: ID } };
    old(SIX, 6, { ...RU, ...A }, mark);
    old(ONE, 1, A, link);
    old(TWO, 2, A, link);

    broken.file = castPath(ONE);
    expect((await design(ONE, { emotion: 'angry' }, ID)).status).not.toBe(200);
    expect(uuidOf(TWO)).toBeTruthy();
    const { groupRoot } = await readCopyRecord(`qwen-${uuidOf(TWO)}`);
    expect(groupRoot).toMatch(/^language en .*Salt Roads/);
  });
});

/* #6243 -- which rows only borrowed their voice link. src/lib/voice-status.test.ts holds the same
   table for the browser's copy of the rule: change both. */
import { describe, expect, it, vi } from 'vitest';
import {
  borrowsVoiceLink,
  withoutDeadSlots,
  withOwnVoice,
  withoutVoiceLink,
  voiceFileGone,
  type BorrowableRow,
} from './borrowed-voice-link.js';

/* The voices folder opens; `statCode` is what a look at the voice file fails with. */
const fsFault = vi.hoisted(() => ({ statCode: 'ENOENT', once: false }));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  stat: async () => {
    if (fsFault.once && fsFault.statCode === 'ok') return {};
    if (fsFault.once) {
      const code = fsFault.statCode;
      fsFault.statCode = 'ok';
      throw Object.assign(new Error('stat'), { code });
    }
    throw Object.assign(new Error('stat'), { code: fsFault.statCode });
  },
  opendir: async () => ({ close: async () => undefined }),
}));

type Row = BorrowableRow;
const slot = { overrideTtsVoices: { qwen: { name: 'qwen-u' } } };
const full = { matchedFrom: { bookId: 'b0', characterId: 'x', confidence: 1 } };
const old = { overrideTtsVoice: { engine: 'qwen', name: 'qwen-u' } };
/** [what, the row, another row of the same book, does the row only borrow its link] */
const CASES: [string, Row, Row, boolean][] = [
  ['a full link', { id: 'bob', voiceId: 'v', ...full }, { id: 'v' }, false],
  ['a title-only matchedFrom', { id: 'bob', voiceId: 'v', matchedFrom: {} }, { id: 'x' }, true],
  ['a title-only matchedFrom and no voiceId', { id: 'bob', matchedFrom: {} }, { id: 'x' }, false],
  [
    'a title-only matchedFrom and its own id as voiceId',
    { id: 'bob', voiceId: 'bob', matchedFrom: {} },
    { id: 'x', voiceId: 'bob', ...slot },
    false,
  ],
  ['no voiceId', { id: 'bob' }, { id: 'x' }, false],
  ['its own id as voiceId', { id: 'bob', voiceId: 'bob' }, { id: 'x', voiceId: 'bob', ...slot }, false],
  ['a voiceId no other row has', { id: 'bob', voiceId: 'v' }, { id: 'x', voiceId: 'w', ...slot }, false],
  ["another row's id", { id: 'bob', voiceId: 'v', ...slot }, { id: 'v' }, true],
  ['the voiceId of a fully linked row', { id: 'bob', voiceId: 'v', ...slot }, { id: 'x', voiceId: 'v', ...full }, true],
  ['no slot, and the voiceId of a row with one', { id: 'bob', voiceId: 'v' }, { id: 'x', voiceId: 'v', ...slot }, true],
  ['a slot, and the voiceId of a row with none', { id: 'bob', voiceId: 'v', ...slot }, { id: 'x', voiceId: 'v' }, false],
  [
    'a slot with no uuid, and the voiceId of a row with a slot and a uuid',
    { id: 'bob', voiceId: 'v', ...slot },
    { id: 'x', voiceId: 'v', voiceUuid: 'u', ...slot },
    true,
  ],
  [
    'a slot and a uuid, and the voiceId of a row with both',
    { id: 'bob', voiceId: 'v', voiceUuid: 'w', ...slot },
    { id: 'x', voiceId: 'v', voiceUuid: 'u', ...slot },
    false,
  ],
  [
    'no slot, and the voiceId of a row with an old-format one',
    { id: 'bob', voiceId: 'v' },
    { id: 'x', voiceId: 'v', ...old },
    true,
  ],
  ['an old-format slot, and the voiceId of a row with a slot', { id: 'bob', voiceId: 'v', ...old }, { id: 'x', voiceId: 'v', ...slot }, false],
  [
    'an old-format slot with no uuid, and the voiceId of a row with a slot and a uuid',
    { id: 'bob', voiceId: 'v', ...old },
    { id: 'x', voiceId: 'v', voiceUuid: 'u', ...slot },
    true,
  ],
  [
    'no slot, and the voiceId of a row with an old-format one for another engine',
    { id: 'bob', voiceId: 'v' },
    { id: 'x', voiceId: 'v', overrideTtsVoice: { engine: 'coqui', name: 'n' } },
    false,
  ],
];

describe('borrowsVoiceLink (#6243)', () => {
  it.each(CASES)('%s', (_what, row, other, borrows) => {
    expect(borrowsVoiceLink(row, [other, row])).toBe(borrows);
  });
});

describe('withoutDeadSlots (#6243)', () => {
  it.each([
    ['ENOENT', false],
    ['EBUSY', true],
    ['EACCES', true],
  ])('a voice file that fails with %s: the slot is served %s', async (code, served) => {
    fsFault.statCode = code;
    const rows: Row[] = [{ id: 'v' }, { id: 'bob', voiceId: 'v', ...slot }];
    expect(!!(await withoutDeadSlots(rows))[1].overrideTtsVoices?.qwen).toBe(served);
  });
});

/* #6283 -- the saved shared-voice mark. It counts only while it equals `voiceId`. */
describe('borrowsVoiceLink with a shared-voice mark (#6283)', () => {
  const other: Row = { id: 'v', voiceId: 'v', ...slot };

  it.each<[string, Row]>([
    ["another row's id as voiceId", { id: 'bob', voiceId: 'v' }],
    ['a title-only matchedFrom', { id: 'bob', voiceId: 'v', matchedFrom: {} }],
  ])('%s: a mark equal to voiceId means not borrowed', (_what, row) => {
    expect(borrowsVoiceLink(row, [other, row])).toBe(true);
    const marked: Row = { ...row, sharedVoiceId: 'v' };
    expect(borrowsVoiceLink(marked, [other, marked])).toBe(false);
  });

  it('a mark that differs from voiceId changes nothing', () => {
    const row: Row = { id: 'bob', voiceId: 'v', sharedVoiceId: 'w' };
    expect(borrowsVoiceLink(row, [other, row])).toBe(true);
    const own: Row = { id: 'bob', voiceId: 'bob', sharedVoiceId: 'w' };
    expect(borrowsVoiceLink(own, [other, own])).toBe(false);
  });

  it('withoutVoiceLink drops both marks', () => {
    expect(withoutVoiceLink<Row>({ id: 'bob', voiceId: 'v', sharedVoiceId: 'w', ownVoiceId: 'w' })).toEqual({
      id: 'bob',
    });
  });

  /* A row given a voice of its own while it shared one: borrowed whatever else the book holds. */
  it.each<[string, Row]>([
    ['alone in its book', { id: 'bob', voiceId: 'v' }],
    ['with a link that names a book', { id: 'bob', voiceId: 'v', matchedFrom: { bookId: 'b1' } }],
  ])('an own-voice mark equal to voiceId means borrowed, %s', (_what, row) => {
    expect(borrowsVoiceLink(row, [row])).toBe(false);
    const own: Row = { ...row, ownVoiceId: 'v' };
    expect(borrowsVoiceLink(own, [own])).toBe(true);
  });

  it('an own-voice mark that differs from voiceId changes nothing', () => {
    const row: Row = { id: 'bob', voiceId: 'v', ownVoiceId: 'w' };
    expect(borrowsVoiceLink(row, [row])).toBe(false);
    const own: Row = { id: 'bob', voiceId: 'bob', ownVoiceId: 'bob' };
    expect(borrowsVoiceLink(own, [own])).toBe(false);
  });

  it('withOwnVoice turns a counting shared mark into an own-voice mark, and nothing else', () => {
    expect(withOwnVoice<Row>({ id: 'bob', voiceId: 'v', sharedVoiceId: 'v' })).toEqual({
      id: 'bob',
      voiceId: 'v',
      ownVoiceId: 'v',
    });
    const stale: Row = { id: 'bob', voiceId: 'v', sharedVoiceId: 'w' };
    expect(withOwnVoice(stale)).toBe(stale);
    const linked: Row = { id: 'bob', voiceId: 'v' };
    expect(withOwnVoice(linked)).toBe(linked);
  });
});

describe('#6665 -- a voice file hidden for one look', () => {
  it('is not gone', async () => {
    Object.assign(fsFault, { statCode: 'ENOENT', once: true });
    try {
      expect(await voiceFileGone('qwen-u')).toBe(false);
    } finally {
      Object.assign(fsFault, { statCode: 'ENOENT', once: false });
    }
  });
});

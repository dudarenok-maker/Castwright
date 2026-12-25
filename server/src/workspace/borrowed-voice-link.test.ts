/* #6243 -- which rows only borrowed their voice link. src/lib/voice-status.test.ts holds the same
   table for the browser's copy of the rule: change both. */
import { describe, expect, it, vi } from 'vitest';
import { borrowsVoiceLink, withoutDeadSlots, type BorrowableRow } from './borrowed-voice-link.js';

/* The voices folder opens; `statCode` is what a look at the voice file fails with. */
const fsFault = vi.hoisted(() => ({ statCode: 'ENOENT' }));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  stat: async () => {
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

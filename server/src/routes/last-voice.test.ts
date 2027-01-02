/* Plan 317 part 5: Auto, a hand link, a merge and an accepted merge suggestion ask before a
   designed voice loses its last character. */
import {
  app,
  bookDir,
  bookId,
  designed,
  forkHook,
  libraryEntry,
  libSlot,
  noCast,
  post,
  readRow,
  row,
  setupOwnVoiceApp,
  stateOf,
  workspaceRoot,
  writeBook,
  writePt,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import supertest from 'supertest';

setupOwnVoiceApp();

const K = 'wren-uuid';
const linkTo = (title: string, id = 'wren') => ({
  voiceId: 'wren',
  matchedFrom: { bookId: bookId(title), characterId: id, bookTitle: title },
});
/* A follower saved before the mark existed: anything written for her shows in the bytes. */
const unmarked = (lender: string, extra: Row = {}): Row =>
  designed('wren', K, { ...linkTo(lender), ...extra });
const follower = (lender: string, extra: Row = {}): Row =>
  unmarked(lender, {
    linkedVoice: {
      from: { bookId: bookId(lender), characterId: 'wren' },
      voiceUuid: K,
      ttsEngine: 'qwen',
      slots: { qwen: { name: `qwen-${K}` } },
    },
    ...extra,
  });
/* The voice on her row is not in her mark, so it is her own. */
const ownVoice = (lender: string): Row =>
  unmarked(lender, { linkedVoice: { from: { bookId: bookId(lender), characterId: 'wren' } } });
const twin = () => designed('twin', K, { name: 'Somebody' });
const unconfirmed = (title: string) => stateOf(title, { castConfirmed: false });

beforeEach(() => {
  forkHook.at = '';
  writePt(`qwen-${K}`, 'K');
  writePt('qwen-bob-uuid', 'BOB');
  writePt('qwen-new-uuid', 'NEW');
});

/* Every file of the workspace with its bytes. */
const snapshot = (dir: string = workspaceRoot): Record<string, string> =>
  Object.assign(
    {},
    ...readdirSync(dir, { withFileTypes: true }).map((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory()
        ? snapshot(path)
        : { [path]: readFileSync(path).toString('base64') };
    }),
  );

const auto = (yes?: true) =>
  supertest(app)
    .put('/api/voices/wren/override')
    .send({ override: null, scope: 'book', bookId: bookId('Book One'), confirmLastVoice: yes });
const link = (yes?: true) =>
  post('Book Two', 'link-prior', {
    sourceCharacterId: 'wren',
    targetBookId: bookId('Book One'),
    targetCharacterId: 'bob',
    confirmLastVoice: yes,
  });
const merge = (yes?: true) =>
  post('Book One', 'merge', { sourceId: 'wren', targetId: 'bob', confirmLastVoice: yes });
const accept = (yes?: true) =>
  post('Book One', 'merge-suggestions/accept', {
    sourceId: 'wren',
    targetId: 'bob',
    confirmLastVoice: yes,
  });

const bob = () => designed('bob', 'bob-uuid');
/* Only Wren uses K, in Books One to Three. */
function autoWorld(two: Row[] = [follower('Book One')], three: Row[] = [unmarked('Book One')]) {
  writeBook('Book One', 1, [designed('wren', K)]);
  writeBook('Book Two', 2, two);
  writeBook('Book Three', 3, three);
}
/* The character in Book One has moved on; only the Wren of Book Two and her followers are on K. */
function linkWorld(three: Row[] = [unmarked('Book Two')], four: Row[] = [follower('Book Two')]) {
  writeBook('Book One', 1, [designed('wren', 'new-uuid'), bob()]);
  writeBook('Book Two', 2, [follower('Book One')]);
  writeBook('Book Three', 3, three);
  writeBook('Book Four', 4, four);
}
function mergeWorld(two: Row[] = [unmarked('Book One')]) {
  writeBook('Book One', 1, [designed('wren', K), bob()]);
  writeBook('Book Two', 2, two);
}

const asked = (res: { status: number; body: Row }, books: number) => {
  expect(res.status, JSON.stringify(res.body)).toBe(409);
  expect(res.body).toMatchObject({ code: 'last_voice', books });
};
const done = (res: { status: number; body: Row }) =>
  expect([200, 204], JSON.stringify(res.body)).toContain(res.status);
const uses = (title: string, id = 'wren') =>
  readRow(title, id).overrideTtsVoices?.qwen?.name as string | undefined;

const ACTIONS = [
  ['Auto', () => autoWorld(), auto, 3, () => expect(uses('Book One')).toBeUndefined()],
  ['a hand link', () => linkWorld(), link, 3, () => expect(uses('Book Two')).toBe('qwen-bob-uuid')],
  ['a merge', () => mergeWorld(), merge, 2, () => expect(uses('Book Two')).toBe('qwen-bob-uuid')],
  [
    'an accepted merge suggestion',
    () => mergeWorld(),
    accept,
    2,
    () => expect(uses('Book Two')).toBe('qwen-bob-uuid'),
  ],
] as const;

describe('row 50: the question, and nothing changed until it is answered with yes', () => {
  it.each(ACTIONS)('%s', async (_n, world, act, books, changed) => {
    world();
    const before = snapshot();

    const res = await act();

    asked(res, books);
    expect(res.body.unreadable).toBeUndefined();
    expect(snapshot()).toEqual(before);
    done(await act(true));
    changed();
  });

  /* Another character is on K when the question is decided first, and gone under the locks. */
  it.each(ACTIONS)('%s asks when the voice became a last one since', async (_n, world, act) => {
    world();
    writeBook('Book Nine', 9, [twin()]);
    forkHook.at = 'scanVoiceHolders';
    forkHook.run = async () => writeBook('Book Nine', 9, []);

    const res = await act();

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('last_voice');
  });
});

describe('a follower who waits for the confirm', () => {
  it('is no user after a relink: asked, and her book counts', async () => {
    linkWorld([follower('Book Two')], [follower('Book Two')]);
    unconfirmed('Book Four');

    asked(await link(), 3);
  });

  it('keeps her voice after an Auto, so nothing is asked', async () => {
    autoWorld([follower('Book One')], []);
    unconfirmed('Book Two');

    done(await auto());
  });
});

describe('a follower who stays is a user', () => {
  const STAYS = [
    ['locked', (lender: string) => follower(lender, { voiceState: 'locked' })],
    [
      'locked with nothing stored',
      (lender: string) => row('wren', { ...linkTo(lender), voiceState: 'locked' }),
    ],
    ['on the file as her own', (lender: string) => ownVoice(lender)],
  ] as const;

  it.each(STAYS)('Auto, follower %s: no question', async (_n, stays) => {
    autoWorld([stays('Book One')], []);

    done(await auto());
  });

  it.each(STAYS)('a hand link, follower %s: no question', async (_n, stays) => {
    linkWorld([stays('Book Two')], []);

    done(await link());
  });
});

describe('another user of the voice', () => {
  it('in an unconfirmed book: no question', async () => {
    autoWorld([twin()], []);
    unconfirmed('Book Two');

    done(await auto());
  });

  it('in the reuse carryover: no question', async () => {
    autoWorld([], []);
    noCast('Book Two');
    unconfirmed('Book Two');
    writeFileSync(
      join(bookDir('Book Two'), '.audiobook', 'cast-reuse-carryover.json'),
      JSON.stringify({ characters: [twin()] }),
    );

    done(await auto());
  });

  it('in a book that cannot be read: asked, with the flag', async () => {
    autoWorld([twin()], []);
    writeFileSync(join(bookDir('Book Two'), '.audiobook', 'cast.json'), '{broken');

    const res = await auto();

    asked(res, 1);
    expect(res.body.unreadable).toBe(true);
    expect(res.body.error).toMatch(/could not read every book/);
  });
});

describe('books', () => {
  it('says 1 for a character alone', async () => {
    autoWorld([], []);

    asked(await auto(), 1);
  });

  it('counts X and both followers, one of them unconfirmed', async () => {
    linkWorld();
    unconfirmed('Book Four');

    asked(await link(), 3);
  });
});

describe('the actions with no question of their own', () => {
  const pick = (override: Row) =>
    supertest(app)
      .put('/api/voices/wren/override')
      .send({ override, scope: 'book', bookId: bookId('Book One') });
  const state = (body: Row) =>
    supertest(app)
      .put(`/api/books/${bookId('Book Two')}/state`)
      .send(body);
  const NONE = [
    ['a pick', () => pick({ engine: 'kokoro', name: 'af_heart' })],
    ['the save after a design', () => pick({ engine: 'qwen', name: `qwen-${K}` })],
    [
      'removing a My voice',
      async () => {
        await libraryEntry();
        writeBook('Book One', 1, [row('wren', libSlot)]);
        return supertest(app)
          .delete('/api/voice-library/lib-1/assign')
          .query({ bookId: bookId('Book One'), characterId: 'wren' });
      },
    ],
    [
      'a confirm',
      () => {
        unconfirmed('Book Two');
        return state({ slice: 'state', patch: { castConfirmed: true } });
      },
    ],
    [
      'the automatic match',
      () =>
        state({
          slice: 'cast',
          patch: {
            characters: [{ ...follower('Book One'), ...linkTo('Book One', 'bob') }],
          },
        }),
    ],
  ] as const;

  it.each(NONE)('%s never answers last_voice', async (_n, act) => {
    writeBook('Book One', 1, [designed('wren', K), bob()]);
    writeBook('Book Two', 2, [follower('Book One')]);

    const res = await act();

    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  });
});

/* Copy, assign and the rebaseline put the sentence into the question they ask (#6987). */
const copy = (replace?: boolean) =>
  post('Book One', 'wren/copy-voice', {
    sourceBookId: bookId('Book One'),
    sourceCharacterId: 'bob',
    replace,
  });
const assign = (body: Row = {}) =>
  supertest(app)
    .post('/api/voice-library/lib-1/assign')
    .send({ bookId: bookId('Book One'), characterId: 'wren', ...body });
const rebaseline = (confirmLastVoice?: true) =>
  post('Book One', 'wren/voice-override-linked', {
    override: { engine: 'qwen', name: 'qwen-new-uuid' },
    confirmLastVoice,
  });

const myVoice = async () => {
  await libraryEntry();
  writePt('qwen-lib-1', 'LIB');
};
/* Wren in Book Two is the same person on another voice: assign asks "this book or all". */
async function seriesWorld() {
  await myVoice();
  writeBook('Book One', 1, [designed('wren', K)]);
  writeBook('Book Two', 2, [designed('wren', 'new-uuid')]);
}

/* Sends `first`, then `yes` with what the question named, and counts the 409 answers. */
async function untilDone(
  first: () => PromiseLike<{ status: number; body: Row }>,
  yes: (asked: Row) => PromiseLike<{ status: number; body: Row }>,
) {
  let res = await first();
  let questions = 0;
  while (res.status === 409 && questions < 3) {
    questions += 1;
    res = await yes(res.body);
  }
  done(res);
  return questions;
}

describe('copy a voice: the sentence is in the voice_exists question', () => {
  function copyWorld() {
    writeBook('Book One', 1, [designed('wren', K), bob()]);
    writeBook('Book Two', 2, [follower('Book One')]);
  }

  it('row 50: nothing changed until the yes', async () => {
    copyWorld();
    const before = snapshot();

    const res = await copy();

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ code: 'voice_exists', lastVoice: { books: 2 } });
    expect(snapshot()).toEqual(before);
    done(await copy(true));
    expect(uses('Book One')).not.toBe(`qwen-${K}`);
  });

  it('asks one question', async () => {
    copyWorld();

    expect(await untilDone(() => copy(), () => copy(true))).toBe(1);
  });

  it('says nothing about a last voice when somebody else is on the file', async () => {
    copyWorld();
    writeBook('Book Nine', 9, [twin()]);

    const res = await copy();

    expect(res.body.code).toBe('voice_exists');
    expect(res.body.lastVoice).toBeUndefined();
  });
});

describe('assign a My voice: the sentence is in the question of the assign', () => {
  const yes = (series?: 'book' | 'all') => (asked: Row) =>
    assign({ confirm: { replace: true, series, seriesDigest: asked.seriesDigest } });

  it.each([
    ['book', 1],
    ['all', 2],
  ] as const)('row 50, "%s": nothing changed until the yes', async (series, books) => {
    await seriesWorld();
    const before = snapshot();

    const res = await assign({ confirm: {} });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('confirm_needed');
    expect(res.body.needs).toEqual(['replace', 'series']);
    expect(res.body.lastVoiceBySeries[series]).toEqual({ books });
    expect(snapshot()).toEqual(before);
    done(await yes(series)(res.body));
    expect(uses('Book One')).toBe('qwen-lib-1');
  });

  it.each(['book', 'all'] as const)('asks one question, "%s"', async (series) => {
    await seriesWorld();

    expect(await untilDone(() => assign({ confirm: {} }), yes(series))).toBe(1);
  });

  it('with no other book: one count', async () => {
    await myVoice();
    writeBook('Book One', 1, [designed('wren', K)]);

    const res = await assign({ confirm: {} });

    expect(res.body).toMatchObject({ needs: ['replace'], lastVoice: { books: 1 } });
    expect(res.body.lastVoiceBySeries).toBeUndefined();
  });

  it('"Only this book" keeps the followers on the file, so only "all" drops it', async () => {
    await myVoice();
    writeBook('Book One', 1, [designed('wren', K)]);
    writeBook('Book Two', 2, [follower('Book One')]);

    const res = await assign({ confirm: {} });

    expect(res.body.lastVoiceBySeries).toEqual({ all: { books: 2 } });
  });

  it('asks again when the voice became a last one since the question', async () => {
    await myVoice();
    writeBook('Book One', 1, [designed('wren', K)]);
    writeBook('Book Nine', 9, [twin()]);
    const first = await assign({ confirm: {} });
    expect(first.body.lastVoice).toBeUndefined();
    writeBook('Book Nine', 9, []);

    const res = await yes()(first.body);

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ listChanged: true, lastVoice: { books: 1 } });
    expect(uses('Book One')).toBe(`qwen-${K}`);
    done(await yes()(res.body));
  });

  it('without `confirm` it asks alone, and `confirmLastVoice` is the yes', async () => {
    await myVoice();
    writeBook('Book One', 1, [designed('wren', K)]);
    const before = snapshot();

    asked(await assign(), 1);

    expect(snapshot()).toEqual(before);
    done(await assign({ confirmLastVoice: true }));
    expect(uses('Book One')).toBe('qwen-lib-1');
  });
});

describe('the series rebaseline', () => {
  function rebaselineWorld(extra: Row[] = []) {
    writeBook('Book One', 1, [designed('wren', 'new-uuid')]);
    writeBook('Book Two', 2, [designed('wren', K)]);
    writeBook('Book Nine', 9, extra);
  }

  it('row 50: nothing changed until the yes', async () => {
    rebaselineWorld();
    const before = snapshot();

    asked(await rebaseline(), 2);

    expect(snapshot()).toEqual(before);
    done(await rebaseline(true));
    expect(uses('Book Two')).toBe('qwen-new-uuid');
  });

  it('asks one question', async () => {
    rebaselineWorld();

    expect(await untilDone(() => rebaseline(), () => rebaseline(true))).toBe(1);
  });

  it('a user outside the write: no question', async () => {
    rebaselineWorld([twin()]);

    done(await rebaseline());
  });
});

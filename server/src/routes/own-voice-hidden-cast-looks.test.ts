/* #6665 -- the writer's own cast.json missing for one look or two, from each look in turn.
   New cases about a hidden look at the writer's own cast.json go here. Split from
   own-voice-write-paths.test.ts. Shared mocks and fixtures:
   __test-helpers__/own-voice-write-paths.ts. */
import {
  QWEN_KEY,
  KEY,
  workspaceRoot,
  setupOwnVoiceApp,
  bookDir,
  bookId,
  readRow,
  readPt,
  writeBook,
  writePt,
  row,
  post,
  libraryEntry,
  libSlot,
  hide,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { describe, it, expect, vi } from 'vitest';
import { rmSync, writeFileSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

/* Many rounds of real work in one test: a stalled CI machine outlasts the 15 s default (#7101). */
vi.setConfig({ testTimeout: 60_000 });

setupOwnVoiceApp();

/* #6665 -- the writer's own cast.json missing for two looks, from each look in turn: a row that
   was not there is not "nothing to move", whatever shape the writer has. */
describe('the writer\'s own cast.json hidden from each look in turn (#6665)', () => {
  const SPARROW = 'wren-sparrow';
  type At = [book: string, id: string];
  interface Shape {
    writer: At;
    /** Rows of other characters on the voice: none may sound different after. */
    others: At[];
    make: () => void | Promise<unknown>;
  }
  const onWren = { voiceUuid: 'wren-uuid', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: KEY } } };
  const wren = (extra: Row = {}) => row('wren', { name: 'Wren', ...onWren, ...extra });
  const sparrow = (extra: Row = {}) => row(SPARROW, { name: 'Wren Sparrow', voiceId: 'wren', ...onWren, ...extra });
  const marked = () => sparrow({ ownVoiceId: 'wren', voiceState: 'tuned' });
  const linksTo = (book: string, id: string) => ({
    voiceState: 'reused',
    matchedFrom: { bookId: bookId(book), characterId: id, bookTitle: book },
  });
  function books(one: Row[], two: Row[], three: Row[] = []) {
    writePt(KEY, 'WREN-VOICE');
    writeBook('Book One', 1, one);
    writeBook('Book Two', 2, two);
    writeBook('Book Three', 3, three);
  }
  const follower = () => row(SPARROW, { name: 'Wren Sparrow', voiceId: 'wren', ...onWren, ...linksTo('Book Two', SPARROW) });
  function unconfirmed(t: string) {
    const state = join(bookDir(t), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
  }
  const SHAPES: Record<string, Shape> = {
    'the owner': {
      writer: ['Book One', 'wren'],
      others: [['Book Two', SPARROW]],
      make: () => books([wren()], [marked()]),
    },
    'a marked character with followers': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren']],
      make: () => books([wren()], [marked()], [follower()]),
    },
    'a marked character with no followers': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren']],
      make: () => books([wren()], [marked()]),
    },
    'a linked character': {
      writer: ['Book Three', SPARROW],
      others: [['Book One', 'wren']],
      make: () => books([wren()], [marked()], [follower()]),
    },
    'a borrowed voice': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren'], ['Book Two', 'wren']],
      make: () => books([wren()], [wren(linksTo('Book One', 'wren')), sparrow()]),
    },
    'a My voices voice': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren']],
      make: async () => {
        const lib = { voiceUuid: 'lib-1', ...libSlot };
        books([wren(lib)], [sparrow({ voiceId: undefined, ...lib })]);
        writePt('qwen-lib-1', 'WREN-VOICE');
        await libraryEntry();
      },
    },
    'a row in an unconfirmed book': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren']],
      make: () => {
        books([wren()], [sparrow(linksTo('Book One', 'wren'))]);
        unconfirmed('Book Two');
      },
    },
    'a first design with no uuid': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren']],
      make: () => {
        const bare = { voiceUuid: undefined, overrideTtsVoices: undefined };
        books([wren(bare)], [sparrow({ ...bare, ...linksTo('Book One', 'wren') })]);
        writePt('qwen-wren', 'WREN-VOICE');
        unconfirmed('Book Two');
      },
    },
    'an old voice with no uuid, borrowed in an unconfirmed book': {
      writer: ['Book Two', 'wren'],
      others: [['Book Two', SPARROW]],
      make: () => {
        const old = { voiceUuid: undefined, overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
        books([], [wren(old), sparrow(old)]);
        writePt('qwen-wren', 'WREN-VOICE');
        unconfirmed('Book Two');
      },
    },
  };
  const speaks = ([book, id]: At): string => {
    const r = readRow(book, id);
    return readPt(r.overrideTtsVoices?.qwen?.name ?? `qwen-${r.voiceUuid ?? r.voiceId ?? r.id}`);
  };

  /* Every start look, in four parts so that each case stays short on a busy box. */
  const SWEEPS = Object.keys(SHAPES).flatMap((shape) =>
    (['design', 'Keep'] as const).flatMap((route) => [0, 1, 2, 3].map((part) => [route, shape, part] as const)),
  );
  it.each(SWEEPS)(
    '%s by %s changes no other voice (start looks from %i)',
    async (route, shape, part) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { writer, others, make } = SHAPES[shape];
      const [t, id] = writer;
      const own = (path: string, body: Row) => post(t, `${id}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: id, ...body });
      const lost: string[] = [];
      try {
        for (let skip = part; ; skip += 4) {
          expect(skip).toBeLessThan(80);
          for (const d of ['books', 'voices', 'voice-library']) {
            rmSync(join(workspaceRoot, d), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          }
          await make();
          const preview = route === 'Keep' ? await own('design-voice', { preview: true }) : undefined;
          if (preview) expect(preview.status, JSON.stringify(preview.body)).toBe(200);
          Object.assign(hide, { file: join(t, '.audiobook', 'cast.json'), skip, looks: 2 });
          const res = preview ? await own('promote-voice', { previewVoiceId: preview.body.voiceId }) : await own('design-voice', {});
          const reached = hide.looks < 2;
          Object.assign(hide, { file: '', skip: 0 });
          for (const other of others) {
            if (speaks(other) !== 'WREN-VOICE') lost.push(`look ${skip}: ${other.join(' ')} (${res.status})`);
          }
          if (!reached) {
            /* Nothing was hidden, so a refusal here would pass every check above by writing nothing. */
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            break;
          }
        }
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
      expect(lost).toEqual([]);
    },
  );

  /* Review pass 9. Alone on her voice, so nothing isolates her before the mint: a Keep that answers
     200 must have given her an id first, whichever look at her row found nothing. */
  it.each([1, 2])('Keep never writes a voice from before ids in place (%i looks hidden)', async (looks) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const old = { voiceUuid: undefined, overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
    const own = (path: string, body: Row) => post('Book Two', `wren/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...body });
    const inPlace: string[] = [];
    try {
      for (let skip = 0; ; skip++) {
        expect(skip).toBeLessThan(80);
        for (const d of ['books', 'voices', 'voice-library']) {
          rmSync(join(workspaceRoot, d), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
        books([], [wren(old)]);
        writePt('qwen-wren', 'WREN-VOICE');
        unconfirmed('Book Two');
        const preview = await own('design-voice', { preview: true });
        expect(preview.status, JSON.stringify(preview.body)).toBe(200);
        Object.assign(hide, { file: join('Book Two', '.audiobook', 'cast.json'), skip, looks });
        const res = await own('promote-voice', { previewVoiceId: preview.body.voiceId });
        const reached = hide.looks < looks;
        Object.assign(hide, { file: '', skip: 0 });
        if (res.status === 200 && (!readRow('Book Two', 'wren').voiceUuid || readPt('qwen-wren') !== 'WREN-VOICE'))
          inPlace.push(`look ${skip}`);
        if (!reached) {
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          break;
        }
      }
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
    expect(inPlace).toEqual([]);
  });

  /* Reads of the writer's row that the shapes above do not put between a hide and a lost voice. */
  const ownHidden = async (path: string, body: Row, from: string, looks = 2) => {
    Object.assign(hide, { file: join('Book Two', '.audiobook', 'cast.json'), from, looks });
    const res = await post('Book Two', `${SPARROW}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: SPARROW, ...body });
    expect(hide.looks).toBe(0);
    hide.file = '';
    return res;
  };

  it('Keep beside a book broken since the preview: its own row missing writes nothing', async () => {
    books([wren({ ...linksTo('Book Two', SPARROW) })], [sparrow({ voiceId: undefined })]);
    const preview = await post('Book Two', `${SPARROW}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: SPARROW,
      preview: true,
    });
    expect(preview.status).toBe(200);
    writeFileSync(join(bookDir('Book Three'), '.audiobook', 'cast.json'), '{ not json');
    const res = await ownHidden('promote-voice', { previewVoiceId: preview.body.voiceId }, 'unreadableBookOn');
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('Keep of a row moved alone: its own row missing after the move is not "nothing to carry"', async () => {
    books([wren()], [marked()]);
    const preview = await post('Book Two', `${SPARROW}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: SPARROW,
      preview: true,
    });
    expect(preview.status).toBe(200);
    const res = await ownHidden('promote-voice', { previewVoiceId: preview.body.voiceId }, 'readRow (');
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(speaks(['Book One', 'wren'])).toBe('WREN-VOICE');
  });

  const previewThenKeep = async (break_: () => void) => {
    books([wren({ ...linksTo('Book Two', SPARROW) })], [sparrow({ voiceId: undefined })]);
    const own = (path: string, body: Row) =>
      post('Book Two', `${SPARROW}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: SPARROW, ...body });
    const preview = await own('design-voice', { preview: true });
    expect(preview.status).toBe(200);
    break_();
    return own('promote-voice', { previewVoiceId: preview.body.voiceId });
  };

  it('Keep of a book renamed under it answers that the book moved', async () => {
    const res = await previewThenKeep(() => {
      let renamed = false;
      const run = () => {
        if (!renamed) renameSync(bookDir('Book Two'), bookDir('Book Two moved'));
        renamed = true;
      };
      Object.assign(hide, { file: join('Book Two', '.audiobook', 'cast.json'), from: 'keptKey', looks: 1, run });
    });
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toBe('This book moved while the voice was being promoted; try again.');
  });

  it('Keep beside a confirmed book with no cast names it by title', async () => {
    const res = await previewThenKeep(() => {
      const state = join(bookDir('Book Three'), '.audiobook', 'state.json');
      writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), title: 'The Third Tide' }));
      rmSync(join(bookDir('Book Three'), '.audiobook', 'cast.json'));
    });
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toContain('"The Third Tide"');
  });

  it('a variant of a declined row with no uuid: its own row missing at the uuid step writes nothing', async () => {
    const bare = { voiceUuid: undefined, overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
    books(
      [wren(bare)],
      [sparrow({ ...bare, ...linksTo('Book One', 'wren'), declinedVoiceFrom: [bookId('Book One')] })],
    );
    writePt('qwen-wren', 'WREN-VOICE');
    writePt('qwen-wren__angry', 'WREN-ANGRY');
    const res = await ownHidden(
      'design-voice',
      { emotion: 'angry', persona: 'an angry voice' },
      'forkDeclinedVoiceUuidIfShared',
    );
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(readPt('qwen-wren__angry')).toBe('WREN-ANGRY');
  });
});

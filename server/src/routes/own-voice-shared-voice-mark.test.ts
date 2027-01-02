/* #6283 -- every write path over a row carrying a shared-voice mark, with and without a link to
   an earlier book. The expected outcomes are those of main, except where noted.
   New cases about a shared-voice mark (the write-path table, alias edits, a linked row with no
   slot) go here. Split from own-voice-write-paths.test.ts, whose header lists the other files.
   Shared mocks and fixtures: __test-helpers__/own-voice-write-paths.ts. */
import {
  KEY,
  PATHS,
  app,
  setupOwnVoiceApp,
  setHolderBookNow,
  bookDir,
  bookId,
  readRow,
  readRows,
  readPt,
  writeBook,
  writePt,
  row,
  post,
  designed,
  world,
  snap,
  design,
  libraryEntry,
  variant,
  variantNames,
} from './__test-helpers__/own-voice-write-paths.js';
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXPECTED } from './own-voice-write-paths.expected.js';
import request from 'supertest';

setupOwnVoiceApp();

const HOLDER = 'id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-';
const results: Record<string, string> = {};
const CASES = Object.keys(PATHS).flatMap((path) =>
  [true, false].flatMap((linked) =>
    (['ownVoiceId', 'sharedVoiceId'] as const).flatMap((mark) =>
      [true, false].flatMap((slot) =>
        [false, true].map((here) => ({
          path,
          linked,
          mark,
          slot,
          here,
          key: `${path} | ${linked ? 'linked' : 'unlinked'} ${mark === 'ownVoiceId' ? 'own' : 'shared'}${slot ? '' : ' no-slot'}${here ? ' holder-here' : ''}`,
        })),
      ),
    ),
  ),
);

/* With SNAPSHOT_OUT set, writes the table's actual outcomes to that file. */
afterAll(() => {
  if (process.env.SNAPSHOT_OUT) writeFileSync(process.env.SNAPSHOT_OUT, JSON.stringify(results, null, 1));
});

describe('write paths over a row with a shared-voice mark (#6283)', () => {
  it.each(CASES)('$key', async ({ path, key, ...shape }) => {
    world(shape, PATHS[path].extra);
    const holder = shape.here ? 'Book Two' : 'Book One';
    setHolderBookNow(holder);
    const res = await PATHS[path].run(holder);
    const watch = PATHS[path].watch ?? ['Book Two', 'wren-sparrow'];
    const holderLine = snap(readRow(holder, 'wren'));
    results[key] = [
      res.status,
      snap(readRow(...watch)),
      ...(holderLine === HOLDER ? [] : [`holder: ${holderLine}`]),
      ...(readPt(KEY) === 'WREN-VOICE' ? [] : ['shared file rewritten']),
    ].join(' | ');
    expect(results[key]).toBe(EXPECTED[key]);
  });
});

describe('an alias edit and the share the rows are on (#6283)', () => {
  interface Spec {
    holder?: string[];
    sparrow?: string[];
    /** The sharing row is in Book Two, not beside the holder. */
    apart?: boolean;
  }
  /* Wren holds the id; Wren Sparrow is on it; Vale is on no share. */
  function share({ holder = [], sparrow = [], apart }: Spec) {
    const wren = designed('wren', 'wren-uuid', { name: 'Wren', aliases: holder });
    const second = row('wren-sparrow', {
      name: 'Wren Sparrow',
      aliases: sparrow,
      voiceId: 'wren',
      sharedVoiceId: 'wren',
    });
    writeBook('Book One', 1, [wren, row('vale', { name: 'Vale' }), ...(apart ? [] : [second])]);
    if (apart) writeBook('Book Two', 2, [second, row('tern', { name: 'Tern' })]);
  }

  const cases: [string, Spec & { from: 'wren' | 'wren-sparrow'; alias: string; leaves: boolean }][] = [
    ['the sharing row loses the name that ties it', { sparrow: ['Wren'], from: 'wren-sparrow', alias: 'Wren', leaves: true }],
    ['the same, the rows in two books', { sparrow: ['Wren'], apart: true, from: 'wren-sparrow', alias: 'Wren', leaves: true }],
    ['both carry a third name, taken off the sharing row', { holder: ['Birdie'], sparrow: ['Birdie'], from: 'wren-sparrow', alias: 'Birdie', leaves: true }],
    ['the holder loses the name, the sharing row in another book', { holder: ['Wren Sparrow'], apart: true, from: 'wren', alias: 'Wren Sparrow', leaves: true }],
    ['another name still ties it: off the holder', { holder: ['Wren Sparrow'], sparrow: ['Wren'], from: 'wren', alias: 'Wren Sparrow', leaves: false }],
    ['another name still ties it: off the sharing row', { holder: ['Wren Sparrow'], sparrow: ['Wren'], from: 'wren-sparrow', alias: 'Wren', leaves: false }],
    ['another name still ties it, in another book', { holder: ['Wren Sparrow'], sparrow: ['Wren'], apart: true, from: 'wren', alias: 'Wren Sparrow', leaves: false }],
    ['the name never tied it', { sparrow: ['Birdie'], from: 'wren-sparrow', alias: 'Birdie', leaves: false }],
  ];

  const moves = [
    ['removed', undefined],
    ['moved to a third row', 'third'],
    ['moved to the other row', 'other'],
  ] as const;

  it.each(cases.flatMap((c) => moves.map((m) => [c[0], m[0], c[1], m[1]] as const)))(
    '%s, %s',
    async (_what, _how, spec, move) => {
      share(spec);
      const sourceBook = spec.from === 'wren' || !spec.apart ? 'Book One' : 'Book Two';
      const sparrowBook = spec.apart ? 'Book Two' : 'Book One';
      /* The other row of the pair is out of the source's book when the rows are apart. */
      if (move === 'other' && spec.apart) return;
      const third = sourceBook === 'Book One' ? 'vale' : 'tern';
      const target =
        move === 'third' ? third : spec.from === 'wren' ? 'wren-sparrow' : 'wren';
      const res = await post(sourceBook, move ? 'repoint-alias' : 'unlink-alias', {
        sourceCharacterId: spec.from,
        aliasName: spec.alias,
        ...(move ? { targetCharacterId: target } : {}),
      });
      expect(res.status).toBe(200);

      /* A move onto the other row leaves that row holding the name. */
      const after = readRow(sparrowBook, 'wren-sparrow');
      expect(after.voiceId).toBe('wren');
      expect([after.sharedVoiceId, after.ownVoiceId]).toEqual(
        spec.leaves ? [undefined, 'wren'] : ['wren', undefined],
      );
      expect(res.body.leftShare).toEqual(
        spec.leaves && sourceBook === sparrowBook ? ['wren-sparrow'] : [],
      );
      expect(readRow('Book One', 'wren')).not.toHaveProperty('ownVoiceId');
    },
  );
});

it('two rows tied to each other do not stay on a voice whose holder gave up their name (#6283)', async () => {
  const on = { voiceId: 'wren', sharedVoiceId: 'wren' };
  writeBook('Book One', 1, [
    designed('wren', 'wren-uuid', { name: 'Wren', aliases: ['Wren Sparrow'] }),
    row('wren-sparrow', { name: 'Wren Sparrow', aliases: ['Wren Ashby'], ...on }),
    row('wren-ashby', { name: 'Wren Ashby', aliases: ['Wren Sparrow'], ...on }),
    /* On the voice by its id alone: no name ever tied it, so none is taken from it. */
    row('tern', { name: 'Tern', ...on }),
  ]);
  const res = await post('Book One', 'unlink-alias', {
    sourceCharacterId: 'wren',
    aliasName: 'Wren Sparrow',
  });
  expect(res.body.leftShare).toEqual(['wren-sparrow', 'wren-ashby']);
});

/* A row after an Auto pick: its own-voice mark, the uuid it had on the share and no Qwen slot. */
it('a rebaseline from a row with a voice of its own spreads its uuid, as main does (#6283)', async () => {
  writePt(KEY, 'WREN-VOICE');
  writeBook('Book One', 1, [row('wren', { name: 'Wren', aliases: ['Wren Sparrow'] })]);
  /* No row of the shared id in its book: there main reads the link as her own. */
  writeBook('Book Two', 2, [
    row('wren-sparrow', {
      name: 'Wren Sparrow',
      voiceId: 'wren',
      ownVoiceId: 'wren',
      voiceUuid: 'wren-uuid',
    }),
  ]);
  await post('Book Two', 'wren-sparrow/voice-override-linked', {
    override: { engine: 'qwen', name: KEY },
  });
  expect(readRow('Book One', 'wren')).toMatchObject({ voiceId: 'wren', voiceUuid: 'wren-uuid' });
});

it('a rebaseline reaches a row with a voice of its own by the shared id alone, as main does (#6283)', async () => {
  writePt(KEY, 'WREN-VOICE');
  writeBook('Book One', 1, [designed('wren', 'wren-uuid', { name: 'Wren' })]);
  writeBook('Book Two', 2, [row('ashby', { name: 'Ashby', voiceId: 'wren', ownVoiceId: 'wren' })]);
  await post('Book One', 'wren/voice-override-linked', { override: { engine: 'qwen', name: KEY } });
  expect(readRow('Book Two', 'ashby')).toMatchObject({ voiceId: 'wren', sharedVoiceId: 'wren' });
  expect(readRow('Book Two', 'ashby')).not.toHaveProperty('ownVoiceId');
});

it('a name the row with the id still carries holds a row when another row gives it up (#6283)', async () => {
  const on = { voiceId: 'wren', sharedVoiceId: 'wren' };
  writeBook('Book One', 1, [
    designed('wren', 'wren-uuid', { name: 'Wren', aliases: ['Birdie'] }),
    row('wren-sparrow', { name: 'Birdie', ...on }),
    row('wren-ashby', { name: 'Ashby', aliases: ['Birdie'], ...on }),
  ]);
  const res = await post('Book One', 'unlink-alias', {
    sourceCharacterId: 'wren-ashby',
    aliasName: 'Birdie',
  });
  expect(res.body.leftShare).toEqual(['wren-ashby']);
});

/* A link to an earlier book, a voice of her own by the mark and no Qwen slot: the row renders the
   linked voice, so a variant is made from it (#6821), on a copy of her own as with a slot, and only
   a full design gives her another. */
const toOwnWithoutSlot: Record<string, () => Promise<unknown>> = {
  'My voices assigned then removed': async () => {
    await post('Book One', 'wren/voice-override-linked', { override: { engine: 'qwen', name: KEY } });
    await libraryEntry();
    await request(app)
      .post('/api/voice-library/lib-1/assign')
      .send({ bookId: bookId('Book Two'), characterId: 'wren-sparrow' });
    /* A remove now takes a linked row back to the linked voice (plan 317). A library from before
       holds what it wrote then, the row without the slot, so that is written by hand. */
    const file = join(bookDir('Book Two'), '.audiobook', 'cast.json');
    const characters = readRows('Book Two');
    delete characters.find((c) => c.id === 'wren-sparrow')!.overrideTtsVoices.qwen;
    writeFileSync(file, JSON.stringify({ characters }));
  },
  'rebaseline onto a preset then the alias removed': async () => {
    await post('Book One', 'wren/voice-override-linked', {
      override: { engine: 'kokoro', name: 'bm_george' },
    });
    await post('Book One', 'unlink-alias', { sourceCharacterId: 'wren', aliasName: 'Wren Sparrow' });
  },
};

describe('a design over a linked row with her own voice and no slot (#6283)', () => {
  async function reach(way: string) {
    world({ linked: true, mark: 'sharedVoiceId', slot: false, here: false });
    await toOwnWithoutSlot[way]();
    const before = readRow('Book Two', 'wren-sparrow');
    expect(before).toMatchObject({ voiceId: 'wren', ownVoiceId: 'wren' });
    expect(before.overrideTtsVoices?.qwen).toBeUndefined();
    return { before, holder: readRow('Book One', 'wren') };
  }
  const ways = Object.keys(toOwnWithoutSlot);

  it.each(ways)('%s: a variant is made from the voice she speaks with', async (way) => {
    const { before, holder } = await reach(way);
    expect((await variant('angry')).status).toBe(200);

    const after = readRow('Book Two', 'wren-sparrow');
    expect(after).toMatchObject({ matchedFrom: before.matchedFrom, voiceState: before.voiceState });
    expect(after).not.toHaveProperty('voiceId');
    /* My voices leaves her on the shared uuid, which names a file, so the render plays that one. A
       preset leaves her ids alone (#6798): with no uuid she speaks with the linked voice. */
    const [uuid, voice] =
      way === 'My voices assigned then removed' ? ['wren-uuid', 'WREN-VOICE'] : [undefined, 'ZERO-VOICE'];
    expect(before.voiceUuid).toBe(uuid);
    expect(readPt(`qwen-${after.voiceUuid}`)).toBe(voice);
    expect(variantNames(after)).toEqual(['angry']);
    expect(readRow('Book One', 'wren')).toEqual(holder);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  /* The job makes no variant for a row with no base slot, so it has nothing to change. */
  it.each(ways)('%s: the full-cast job leaves the row for a variant', async (way) => {
    const { before, holder } = await reach(way);
    const res = await design('design', {
      scope: 'variants',
      variantTasks: [{ characterId: 'wren-sparrow', emotions: ['angry'] }],
    });
    expect(res.status).toBe(200);
    expect(readRow('Book Two', 'wren-sparrow')).toEqual(before);
    expect(readRow('Book One', 'wren')).toEqual(holder);
  });

  it.each(ways)('%s: a full design gives her a voice of her own', async (way) => {
    const { holder } = await reach(way);
    const res = await design('wren-sparrow/design-voice', { sampleVoiceId: 'wren-sparrow' });
    expect(res.status).toBe(200);

    const after = readRow('Book Two', 'wren-sparrow');
    expect(after).not.toHaveProperty('voiceId');
    expect(after).not.toHaveProperty('ownVoiceId');
    expect(after.voiceUuid).not.toBe('wren-uuid');
    expect(after.matchedFrom?.bookId).toBe(bookId('Book Zero'));
    expect(readRow('Book One', 'wren')).toEqual(holder);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('a second variant on a row with no uuid stays on the linked voice too', async () => {
    world({ linked: true, mark: 'ownVoiceId', slot: false, here: false });
    await variant('angry');
    expect((await variant('sad')).status).toBe(200);

    const after = readRow('Book Two', 'wren-sparrow');
    expect(readPt(`qwen-${after.voiceUuid}`)).toBe('ZERO-VOICE');
    expect(variantNames(after)).toEqual(['angry', 'sad']);
  });
});

describe('an alias edit and the other books of the series (#6283)', () => {
  const on = { voiceId: 'wren', sharedVoiceId: 'wren' };
  let gate: typeof import('../workspace/repaired-book-gate.js');
  beforeAll(async () => {
    gate = await import('../workspace/repaired-book-gate.js');
  });
  beforeEach(() => gate.__resetRepairedBookGateForTest());
  afterAll(() => gate.__resetRepairedBookGateForTest());

  function books() {
    writeBook('Book One', 1, [
      designed('wren', 'wren-uuid', { name: 'Wren', aliases: ['Wren Sparrow'] }),
      row('vale', { name: 'Vale' }),
    ]);
    writeBook('Book Two', 2, [row('wren-sparrow', { name: 'Wren Sparrow', ...on })]);
    writeBook('Book Three', 3, [row('tern', { name: 'Tern' })]);
  }
  const edits = {
    'unlink-alias': {},
    'repoint-alias': { targetCharacterId: 'vale' },
  };
  const edit = (path: keyof typeof edits, epoch?: string) =>
    post('Book One', path, {
      sourceCharacterId: 'wren',
      aliasName: 'Wren Sparrow',
      ...edits[path],
    }).set(epoch ? { [gate.REPAIR_EPOCH_HEADER]: epoch } : {});
  const paths = Object.keys(edits) as (keyof typeof edits)[];

  it.each(
    paths.flatMap((path) => ['cast.json', 'state.json'].map((file) => [path, file] as const)),
  )('%s passes over a book whose %s cannot be read', async (path, file) => {
    books();
    writeFileSync(join(bookDir('Book Three'), '.audiobook', file), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await edit(path);
    expect(res.status).toBe(200);
    expect(readRow('Book One', 'wren').aliases).toEqual([]);
    expect(readRow('Book Two', 'wren-sparrow')).toMatchObject({ ownVoiceId: 'wren' });
    expect(warn.mock.calls.join('\n')).toContain('Book Three');
    warn.mockRestore();
  });

  it.each(paths)('%s is refused whole when it would write a repaired book', async (path) => {
    books();
    await gate.registerRepairedBook(bookId('Book Two'), null);
    const res = await edit(path);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(gate.BOOK_REPAIRED_RELOAD);
    expect(readRow('Book One', 'wren').aliases).toEqual(['Wren Sparrow']);
    expect(readRow('Book Two', 'wren-sparrow')).toMatchObject(on);

    expect((await edit(path, gate.currentRepairEpoch()!)).status).toBe(200);
    expect(readRow('Book Two', 'wren-sparrow')).toMatchObject({ ownVoiceId: 'wren' });
  });

  it.each(paths)('%s goes ahead when it writes no repaired book', async (path) => {
    books();
    await gate.registerRepairedBook(bookId('Book Three'), null);
    expect((await edit(path)).status).toBe(200);
  });

  it.each(paths)('%s goes ahead when a repaired book on the voice is not written', async (path) => {
    books();
    /* Her own "Wren" alias still ties her to the holder, so her row stays as it is. */
    writeBook('Book Two', 2, [row('wren-sparrow', { name: 'Wren Sparrow', aliases: ['Wren'], ...on })]);
    await gate.registerRepairedBook(bookId('Book Two'), null);
    expect((await edit(path)).status).toBe(200);
  });
});

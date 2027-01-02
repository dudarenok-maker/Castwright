/* #6392, #6409, #6413, #6429 -- a design of a row with a voice of its own, and of the character it
   left: which row moves to its own copy, and what overlapping requests and cast saves do to it.
   New cases about a design moving a voice go here. Split from own-voice-write-paths.test.ts.
   Shared mocks and fixtures: __test-helpers__/own-voice-write-paths.ts. */
import {
  lockFault,
  forkHook,
  QWEN_KEY,
  KEY,
  PATHS,
  app,
  workspaceRoot,
  fetchMock,
  qwenVoicePtPath,
  setupOwnVoiceApp,
  bookDir,
  bookId,
  readRows,
  readRow,
  readPt,
  writeBook,
  writePt,
  row,
  post,
  okAudio,
  designed,
  world,
  pick,
  design,
  libSlot,
  variant,
  variantNames,
  ptOf,
  ownRows,
  jsonDesign,
  sparrowRow,
  voiceFiles,
  engineDown,
  engineUp,
  slotShapes,
  books,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { describe, it, expect, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import request from 'supertest';

setupOwnVoiceApp();

describe('a design of a row with a voice of its own (#6392)', () => {
  function own(shape: { linked: boolean; here: boolean }, extra: Row = {}) {
    world({ ...shape, mark: 'ownVoiceId', slot: true }, extra);
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    const holder = shape.here ? 'Book Two' : 'Book One';
    return { holder, holderBefore: readRow(holder, 'wren') };
  }
  function expectWrenUntouched({ holder, holderBefore }: ReturnType<typeof own>) {
    expect(readRow(holder, 'wren')).toEqual(holderBefore);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readPt(`${KEY}__angry`)).toBe('WREN-ANGRY');
  }

  it.each(ownRows.flatMap((s) => ['single design', 'JSON design'].map((path) => ({ ...s, path }))))(
    '$path (linked $linked, holder here $here) gets its own uuid and file',
    async ({ path, ...shape }) => {
      const before = own(shape);
      expect((await PATHS[path].run(before.holder)).status).toBe(200);
      expectWrenUntouched(before);
      expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
      expect(ptOf(sparrowRow())).not.toBe('WREN-VOICE');
    },
  );

  it.each(ownRows)('%o: a full-cast job that skips her leaves her as she was', async (shape) => {
    const before = own(shape);
    const row = sparrowRow();
    const files = voiceFiles();
    await PATHS['full-cast job'].run(before.holder);
    expectWrenUntouched(before);
    expect(sparrowRow()).toEqual(row);
    expect(voiceFiles()).toEqual(files);
  });

  it.each(ownRows)('%o: variant after variant stays on her own base', async (shape) => {
    const before = own(shape, {
      overrideTtsVoices: { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } },
    });
    expect((await variant('sad')).status).toBe(200);
    const uuid = sparrowRow().voiceUuid;
    expect(uuid).not.toBe('wren-uuid');
    expect(ptOf(sparrowRow())).toBe('WREN-VOICE');
    expect(readPt(`qwen-${uuid}__angry`)).toBe('WREN-ANGRY');

    expect((await variant('angry')).status).toBe(200);
    expect(sparrowRow().voiceUuid).toBe(uuid);
    expect(ptOf(sparrowRow())).toBe('WREN-VOICE');
    expect(variantNames(sparrowRow()).sort()).toEqual(['angry', 'sad']);
    expectWrenUntouched(before);
  });

  it.each(ownRows)('%o: a variant and then a full design leave Wren alone', async (shape) => {
    const before = own(shape);
    expect((await variant('angry')).status).toBe(200);
    expect((await jsonDesign()).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expectWrenUntouched(before);
  });

  it('a row from before the marks, its slot on the holder uuid, is moved off it', async () => {
    const before = own({ linked: false, here: true }, { ownVoiceId: undefined });
    expect((await jsonDesign()).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expectWrenUntouched(before);
  });

  it('a library voice slot over the shared uuid does not write the shared file', async () => {
    const before = own({ linked: false, here: false }, libSlot);
    expect((await PATHS['single design'].run(before.holder)).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expectWrenUntouched(before);
  });

  it('a design keeps her library voice and takes only the shared uuid off it', async () => {
    own({ linked: false, here: false }, libSlot);
    expect((await jsonDesign()).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(sparrowRow().overrideTtsVoices.qwen.libraryUuid).toBe('lib-1');
  });

  it('a shared uuid with no file to copy is still given up', async () => {
    own({ linked: false, here: false });
    rmSync(qwenVoicePtPath(KEY));
    expect((await jsonDesign()).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(existsSync(qwenVoicePtPath(KEY))).toBe(false);
  });

  it('a uuid that a book with an unreadable cast may hold is not written', async () => {
    writePt('qwen-own-uuid', 'OWN-VOICE');
    own({ linked: false, here: false }, {
      voiceUuid: 'own-uuid',
      overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } },
    });
    writeBook('Book Three', 3, []);
    for (const file of ['cast.json', 'state.json'])
      writeFileSync(join(bookDir('Book Three'), '.audiobook', file), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await jsonDesign()).status).toBe(200);
    warn.mockRestore();
    expect(sparrowRow().voiceUuid).not.toBe('own-uuid');
    expect(readPt('qwen-own-uuid')).toBe('OWN-VOICE');
  });

  it('a row whose uuid is its own keeps it', async () => {
    writePt('qwen-own-uuid', 'OWN-VOICE');
    own({ linked: false, here: false }, {
      voiceUuid: 'own-uuid',
      overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } },
    });
    expect((await jsonDesign()).status).toBe(200);
    expect(sparrowRow().voiceUuid).toBe('own-uuid');
  });
});

/* #6419 review pass 1. */
describe('a series rebaseline after a design moved her onto a copy (#6392)', () => {
  const rebaseline = (t: string) =>
    post(t, 'wren/voice-override-linked', { confirmLastVoice: true, override: { engine: 'qwen', name: KEY } });
  const start = (here: boolean) => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here });
    return here ? 'Book Two' : 'Book One';
  };

  it.each(books.flatMap((here) => ['JSON design', 'single design', 'emotion variant', 'copy'].map((path) => [here, path] as const)))(
    'holder here %s, after %s, puts both on one voice again',
    async (here, path) => {
      const holder = start(here);
      expect((await PATHS[path].run(holder)).status).toBe(200);
      expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
      const res = await rebaseline(holder);
      expect(res.status).toBe(200);
      expect(sparrowRow().voiceUuid).toBe('wren-uuid');
    },
  );

  it("still leaves her out after Don't reuse", async () => {
    const holder = start(false);
    expect((await jsonDesign()).status).toBe(200);
    expect(
      (await post('Book Two', 'wren-sparrow/decline-voice-link', { fromBookId: bookId('Book One') })).status,
    ).toBe(200);
    const declined = sparrowRow();
    expect((await rebaseline(holder)).status).toBe(200);
    expect(sparrowRow()).toEqual(declined);
  });
});

describe('a cast save after a design that wrote nothing (#6392)', () => {
  const save = (characters: Row[]) =>
    request(app)
      .put(`/api/books/${bookId('Book Two')}/state`)
      .send({ slice: 'cast', patch: { characters } });
  const shapes = books.flatMap((here) => slotShapes.map((s) => ({ ...s, here })));
  const ways: Record<string, () => Promise<unknown>> = {
    'a failed design': async () => {
      engineDown();
      await jsonDesign();
      engineUp();
    },
    'a variant first': async () => {
      await variant('angry');
    },
  };

  it.each(shapes.flatMap((s) => Object.keys(ways).map((way) => ({ ...s, way }))))(
    '$name, holder here $here, $way: the next design leaves Wren alone',
    async ({ slot, here, extra, way }) => {
      world({ linked: false, mark: 'ownVoiceId', slot, here }, { voiceUuid: 'wren-uuid', ...extra });
      const page = sparrowRow();
      await ways[way]();
      const rows = here ? [readRow('Book Two', 'wren')] : [];
      expect((await save([...rows, page, readRow('Book Two', 'bob')])).status).toBe(200);
      expect((await jsonDesign()).status).toBe(200);
      expect(readPt(KEY)).toBe('WREN-VOICE');
    },
  );
});

describe('a design of her that lands nothing does not move her (#6392)', () => {
  const start = (extra: Row = {}) => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false }, extra);
    return { row: sparrowRow(), files: voiceFiles() };
  };
  const failures: Record<string, () => PromiseLike<unknown>> = {
    'JSON design': () => jsonDesign(),
    'single design': () => PATHS['single design'].run('Book One'),
    'emotion variant': () => variant('angry'),
  };

  it.each(Object.keys(failures))('%s with the engine down', async (way) => {
    const before = start();
    engineDown();
    await failures[way]();
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
  });

  it('a full-cast emotion variant with the engine down', async () => {
    const before = start();
    engineDown();
    await design('design', {
      scope: 'variants',
      variantTasks: [{ characterId: 'wren-sparrow', emotions: ['angry'] }],
    });
    expect(fetchMock).toHaveBeenCalled();
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
  });

  it('the drawer save after a skipping full-cast job is stored', async () => {
    start();
    await PATHS['full-cast job'].run('Book One');
    expect((await pick({ engine: 'qwen', name: KEY })).status).toBe(200);
  });

  it.each(['preview', 'library preview'])('a %s, then cancel, changes nothing', async (kind) => {
    const before = start(kind === 'preview' ? {} : libSlot);
    const res = await jsonDesign({ preview: true });
    expect(res.status).toBe(200);
    expect(sparrowRow()).toEqual(before.row);
    await post('Book Two', 'wren-sparrow/discard-voice', {
      previewVoiceId: res.body.voiceId,
      sampleVoiceId: 'wren-sparrow',
      modelKey: QWEN_KEY,
    });
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
  });

  it.each(['preview', 'library preview'])('a %s, then keep, gives her a file of her own', async (kind) => {
    start(kind === 'preview' ? {} : libSlot);
    const res = await jsonDesign({ preview: true });
    const kept = await post('Book Two', 'wren-sparrow/promote-voice', {
      previewVoiceId: res.body.voiceId,
      sampleVoiceId: 'wren-sparrow',
      modelKey: QWEN_KEY,
    });
    expect(kept.status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(kept.body.voiceUuid).toBe(sparrowRow().voiceUuid);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });
});

/* The open page keeps `voiceId` and `ownVoiceId` through a design, and a cast save sends them. */
describe('a cast save from a page open through a design (#6413)', () => {
  const save = (characters: Row[]) =>
    request(app)
      .put(`/api/books/${bookId('Book Two')}/state`)
      .send({ slice: 'cast', patch: { characters } });
  /* A shared id with no uuid to copy: the design has nothing to move but the link. */
  const own = () =>
    world({ linked: false, mark: 'ownVoiceId', slot: false, here: false }, { voiceState: 'generated' });

  it('does not put her back within reach of the shared id', async () => {
    own();
    const page = sparrowRow();
    expect((await jsonDesign()).status).toBe(200);
    const designed = sparrowRow();
    expect((await save([{ ...page, voiceUuid: designed.voiceUuid }, readRow('Book Two', 'bob')])).status).toBe(200);
    expect(sparrowRow()).not.toHaveProperty('voiceId');

    await PATHS['a preset for the series on the shared id'].run('Book One');
    expect(sparrowRow().overrideTtsVoices?.kokoro).toBeUndefined();
  });

  it('keeps a hand link made after the design', async () => {
    own();
    await jsonDesign();
    expect((await PATHS['hand link'].run('Book One')).status).toBe(200);
    const linked = sparrowRow();
    expect(linked.voiceId).toBeDefined();
    expect((await save([linked, readRow('Book Two', 'bob')])).status).toBe(200);
    expect(sparrowRow().voiceId).toBe(linked.voiceId);
  });

  it('keeps the variants copied to her when the page dropped them with the old uuid', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false }, {
      overrideTtsVoices: { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } },
    });
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    const page = sparrowRow();
    expect((await variant('sad')).status).toBe(200);
    const uuid = sparrowRow().voiceUuid;
    /* What the page holds after a changed uuid (cast-slice forkRow). */
    const stale = { ...page, voiceUuid: uuid, overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } } };
    expect((await save([stale, readRow('Book Two', 'bob')])).status).toBe(200);
    expect(variantNames(sparrowRow()).sort()).toEqual(['angry', 'sad']);
  });
});

/* Two books whose "wren" rows share an id; only the first has a uuid. */
describe('a redesign and a same-id row in another book (#6409)', () => {
  const kokoro = { overrideTtsVoices: { kokoro: { name: 'af_heart' } }, ttsEngine: 'kokoro' };
  function twoBooks(other: Row = {}) {
    writePt(KEY, 'WREN-VOICE');
    writeBook('Book One', 1, [designed('wren', 'wren-uuid', { name: 'Wren' })]);
    writeBook('Book Two', 2, [row('wren', { name: 'Wren', ...other })]);
    return readRow('Book Two', 'wren');
  }
  const seriesPick = (name: string) =>
    request(app)
      .put('/api/voices/wren/override')
      .send({ confirmLastVoice: true, override: { engine: 'qwen', name }, scope: 'series', bookId: bookId('Book One') });
  const redesigns: Record<string, () => PromiseLike<unknown>> = {
    'single design': () =>
      post('Book One', 'wren/design-voice/stream', {
        persona: 'a bright voice',
        sampleVoiceId: 'wren',
        modelKey: QWEN_KEY,
      }),
    'the drawer save after a redesign': () => seriesPick(KEY),
  };
  const ways = Object.keys(redesigns);

  it.each(ways)('%s: a voiceless row gets name and uuid together', async (way) => {
    twoBooks();
    await redesigns[way]();
    const other = readRow('Book Two', 'wren');
    expect(other.voiceUuid).toBe('wren-uuid');
    expect(other.overrideTtsVoices.qwen.name).toBe(KEY);
  });

  it.each(ways)('%s: a row with a preset of its own is left alone', async (way) => {
    const before = twoBooks(kokoro);
    await redesigns[way]();
    expect(readRow('Book Two', 'wren')).toEqual(before);
  });

  it.each(ways)('%s: a row with its own designed voice is left alone', async (way) => {
    writePt('qwen-wren', 'LEGACY-VOICE');
    const before = twoBooks({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } });
    await redesigns[way]();
    expect(readRow('Book Two', 'wren')).toEqual(before);
  });

  it('a pick for that one row replaces the voice it had', async () => {
    twoBooks(kokoro);
    const res = await request(app)
      .put('/api/voices/wren/override')
      .send({ confirmLastVoice: true, override: { engine: 'qwen', name: KEY }, scope: 'book', bookId: bookId('Book Two') });
    expect(res.status).toBe(200);
    expect(readRow('Book Two', 'wren')).toMatchObject({
      voiceUuid: 'wren-uuid',
      overrideTtsVoices: { qwen: { name: KEY } },
    });
  });

  it('a name with no voice file behind it writes no uuid', async () => {
    writeBook('Book One', 1, [row('wren', { name: 'Wren' })]);
    writeBook('Book Two', 2, [row('wren', { name: 'Wren' })]);
    await seriesPick('qwen-nobody');
    expect(readRow('Book Two', 'wren')).not.toHaveProperty('voiceUuid');
  });

  it('a voice under the row id alone is written without a uuid', async () => {
    writePt('qwen-wren', 'LEGACY-VOICE');
    writeBook('Book One', 1, [row('wren', { name: 'Wren' })]);
    writeBook('Book Two', 2, [row('wren', { name: 'Wren' })]);
    await seriesPick('qwen-wren');
    const other = readRow('Book Two', 'wren');
    expect(other.overrideTtsVoices.qwen.name).toBe('qwen-wren');
    expect(other).not.toHaveProperty('voiceUuid');
  });
});

/* #6419 review pass 2: the row moves when a design lands, so requests may overlap one. */
describe('a design that overlaps other work (#6392)', () => {
  const run = <T>(p: PromiseLike<T>) => Promise.resolve(p.then((x) => x));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const isDesignCall = (url: unknown) => /\/qwen\/(design-voice|mint-variant)/.test(String(url));
  const down = () => ({ ...okAudio(), ok: false, status: 500, text: async () => 'engine down' });

  /** Holds the first design call until `release`; `first` then answers it, `later` the others. */
  function holdFirst(first: () => unknown, later: () => unknown = okAudio) {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    fetchMock.mockImplementation(async (url: unknown) => {
      if (!isDesignCall(url)) return okAudio();
      if (++calls > 1) return later();
      await gate;
      return first();
    });
    return { release, started: () => vi.waitFor(() => expect(calls).toBeGreaterThan(0)) };
  }
  const start = (extra: Row = {}) => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false }, extra);
    writePt(`${KEY}__sad`, 'WREN-SAD');
    return { row: sparrowRow(), files: voiceFiles(), wren: readRow('Book One', 'wren') };
  };
  const expectWrenUntouched = (before: ReturnType<typeof start>) => {
    expect(readRow('Book One', 'wren')).toEqual(before.wren);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readPt(`${KEY}__sad`)).toBe('WREN-SAD');
  };
  const save = (characters: Row[]) =>
    request(app)
      .put(`/api/books/${bookId('Book Two')}/state`)
      .send({ slice: 'cast', patch: { characters } });
  const keep = (previewVoiceId: string) =>
    post('Book Two', 'wren-sparrow/promote-voice', {
      previewVoiceId,
      sampleVoiceId: 'wren-sparrow',
      modelKey: QWEN_KEY,
    });
  /* The mock writes no manifest; the engine writes one beside every preview. */
  const preview = async () => {
    const res = await jsonDesign({ preview: true });
    expect(res.status).toBe(200);
    writeFileSync(qwenVoicePtPath(res.body.voiceId).replace(/\.pt$/, '.json'), '{}');
    return res.body.voiceId as string;
  };

  it.each([
    ['a second emotion', () => variant('sad')],
    ['a full design', () => jsonDesign()],
  ])('a failing design, then %s queued behind it, leaves Wren alone', async (_what, second) => {
    const before = start();
    const held = holdFirst(down);
    const first = run(variant('angry'));
    await held.started();
    const next = run(second());
    await sleep(250);
    held.release();
    expect((await first).status).toBe(502);
    expect((await next).status).toBe(200);
    expectWrenUntouched(before);
    const uuid = sparrowRow().voiceUuid;
    expect(uuid).not.toBe('wren-uuid');
    expect(sparrowRow().overrideTtsVoices.qwen.name).toBe(`qwen-${uuid}`);
    expect(existsSync(qwenVoicePtPath(`qwen-${uuid}`))).toBe(true);
    if (_what === 'a second emotion') expect(variantNames(sparrowRow())).toEqual(['sad']);
  });

  it('a book linked to her while her failing design runs keeps its voice file', async () => {
    start();
    const held = holdFirst(down);
    const failing = run(variant('angry'));
    await held.started();
    expect((await PATHS['a later book links to it'].run('Book One')).status).toBe(200);
    held.release();
    await failing;
    const later = readRow('Book Three', 'wren-later');
    expect(existsSync(qwenVoicePtPath(`qwen-${later.voiceUuid}`))).toBe(true);
  });

  it('a page loaded during a failing design and saved after it keeps her off Wren', async () => {
    const before = start();
    const held = holdFirst(down);
    const failing = run(variant('angry'));
    await held.started();
    const page = await request(app).get(`/api/books/${bookId('Book Two')}/state`);
    held.release();
    await failing;
    engineUp();
    expect((await save(page.body.cast.characters)).status).toBe(200);
    expect((await jsonDesign()).status).toBe(200);
    expectWrenUntouched(before);
  });

  it('a cast save during a failing design leaves her as she was', async () => {
    const before = start();
    const held = holdFirst(down);
    const page = readRows('Book Two');
    const failing = run(variant('angry'));
    await held.started();
    expect((await save(page)).status).toBe(200);
    held.release();
    await failing;
    expect(sparrowRow()).toEqual(before.row);
    engineUp();
    expect((await jsonDesign()).status).toBe(200);
    expectWrenUntouched(before);
  });

  it('a Keep queued ahead of a failing emotion design is not lost', async () => {
    const before = start();
    const previewId = await preview();
    const held = holdFirst(okAudio, down);
    const other = run(design('bob/design-voice', { sampleVoiceId: 'bob' }));
    await held.started();
    const kept = run(keep(previewId));
    await sleep(250);
    const failing = run(variant('angry'));
    await sleep(250);
    held.release();
    await other;
    const res = await kept;
    expect(res.status).toBe(200);
    expect((await failing).status).toBe(502);
    expect(sparrowRow().voiceUuid).toBe(res.body.voiceUuid);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expectWrenUntouched(before);
  });

  it.each([
    ['stream', () => design('wren-sparrow/design-voice/stream', { persona: 'a bright voice', sampleVoiceId: 'wren-sparrow', preview: true })],
    ['JSON', () => jsonDesign({ preview: true })],
  ])('an emotion design asked for while her %s preview renders does not fail it', async (kind, redesign) => {
    const before = start();
    const held = holdFirst(okAudio);
    const previewing = run(redesign());
    await held.started();
    const emotion = run(variant('angry'));
    await sleep(1000);
    held.release();
    const res = await previewing;
    expect(res.status).toBe(200);
    if (kind === 'stream') expect(res.text).toContain('preview_ready');
    expect((await emotion).status).toBe(200);
    expectWrenUntouched(before);
  });

  it('a series book that cannot be read after the row is read does not move her', async () => {
    const before = start();
    writeFileSync(join(bookDir('Book Three'), '.audiobook', 'cast.json'), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await variant('angry')).status).toBe(500);
    warn.mockRestore();
    error.mockRestore();
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
  });

  it('a design that fails after the move leaves her whole on a copy of the same voice', async () => {
    const before = start({
      overrideTtsVoices: { qwen: { name: KEY, variants: { sad: { name: `${KEY}__sad` } } } },
    });
    lockFault.when = () => !sparrowRow().voiceId;
    lockFault.armed = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await variant('angry')).status).toBe(500);
    error.mockRestore();
    expect(lockFault.armed).toBe(false);
    lockFault.when = undefined;
    const uuid = sparrowRow().voiceUuid;
    expect(uuid).not.toBe('wren-uuid');
    expect(sparrowRow().overrideTtsVoices.qwen).toEqual({
      name: `qwen-${uuid}`,
      variants: { sad: { name: `qwen-${uuid}__sad` } },
    });
    expect(ptOf(sparrowRow())).toBe('WREN-VOICE');
    expect(readPt(`qwen-${uuid}__sad`)).toBe('WREN-SAD');
    expectWrenUntouched(before);
  });

  it('a link id changed under the render is not dropped by the move', async () => {
    start();
    const held = holdFirst(okAudio);
    const rendering = run(jsonDesign());
    await held.started();
    const rows = readRows('Book Two').map((r) => (r.id === 'wren-sparrow' ? { ...r, voiceId: 'bob' } : r));
    writeFileSync(join(bookDir('Book Two'), '.audiobook', 'cast.json'), JSON.stringify({ characters: rows }));
    held.release();
    expect((await rendering).status).toBe(500);
    expect(sparrowRow().voiceId).toBe('bob');
  });

  /* #4948 (plan 312) -- a variant on a row's own My voice is refused, so nothing is written. */
  it('an emotion design over her library voice is refused and writes nothing', async () => {
    const before = start(libSlot);
    const row = sparrowRow();
    const files = () =>
      Object.fromEntries(
        readdirSync(dirname(qwenVoicePtPath(KEY))).map((f) => [
          f,
          readFileSync(join(dirname(qwenVoicePtPath(KEY)), f), 'utf8'),
        ]),
      );
    const voices = files();
    expect((await variant('angry')).status).toBe(409);
    expect(sparrowRow()).toEqual(row);
    expect(files()).toEqual(voices);
    expectWrenUntouched(before);
  });

  it.each([
    ['a full design', () => jsonDesign()],
    ['an emotion design and then a full design', async () => (await variant('angry'), jsonDesign())],
  ])('Keep works on a preview made before %s', async (_what, then) => {
    const before = start();
    const previewId = await preview();
    expect((await then()).status).toBe(200);
    writeFileSync(qwenVoicePtPath(sparrowRow().overrideTtsVoices.qwen.name), 'LATER-DESIGN');
    const res = await keep(previewId);
    expect(res.status).toBe(200);
    expect(res.body.voiceUuid).toBe(sparrowRow().voiceUuid);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expect(existsSync(qwenVoicePtPath(previewId))).toBe(false);
    expectWrenUntouched(before);
  });

  /* The isolation moves rows by link id, so it would take the holder along. */
  it('a design in an unconfirmed book leaves the holder in that book alone', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: true });
    writeBook('Book Three', 3, [designed('wren-later', 'wren-uuid', { name: 'Wren Sparrow' })]);
    const state = join(bookDir('Book Two'), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
    const wren = readRow('Book Two', 'wren');
    expect((await jsonDesign()).status).toBe(200);
    expect(readRow('Book Two', 'wren')).toEqual(wren);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  /* No file to copy: she gets a fresh uuid, and the persist is keyed by the id left on her. */
  it('her first design does not reach a same-id row by the link it drops', async () => {
    start();
    rmSync(qwenVoicePtPath(KEY));
    writeBook('Book Three', 3, [row('wren', { name: 'Wren' })]);
    const other = readRow('Book Three', 'wren');
    expect((await PATHS['single design'].run('Book One')).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(readRow('Book Three', 'wren')).toEqual(other);
  });

  it('a full-cast emotion variant lands on a copy of her own', async () => {
    const before = start();
    await design('design', {
      scope: 'variants',
      variantTasks: [{ characterId: 'wren-sparrow', emotions: ['angry'] }],
    });
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(variantNames(sparrowRow())).toEqual(['angry']);
    expect(ptOf(sparrowRow())).toBe('WREN-VOICE');
    expect(existsSync(qwenVoicePtPath(`${KEY}__angry`))).toBe(false);
    expectWrenUntouched(before);
  });

  it('Keep refuses that preview once she is on yet another voice', async () => {
    start();
    const previewId = await preview();
    expect((await jsonDesign()).status).toBe(200);
    expect((await PATHS.copy.run('Book One')).status).toBe(200);
    expect((await keep(previewId)).status).toBe(400);
  });

  /* The move drops her uuid and the uuid step mints another: the preview records that one. */
  it('Keep works on a preview of a My voices row made before a full design', async () => {
    const before = start(libSlot);
    const previewId = await preview();
    expect((await jsonDesign()).status).toBe(200);
    const res = await keep(previewId);
    expect(res.status).toBe(200);
    expect(res.body.voiceUuid).toBe(sparrowRow().voiceUuid);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expectWrenUntouched(before);
  });

  it.each([
    ['a My voices row', libSlot, async () => {}],
    [
      'a full design in between',
      {},
      async () => {
        await jsonDesign();
        writeFileSync(qwenVoicePtPath(sparrowRow().overrideTtsVoices.qwen.name), 'LATER-DESIGN');
      },
    ],
  ])('a Keep that fails after carrying the preview can be tried again: %s', async (_what, extra, between) => {
    const before = start(extra);
    const previewId = await preview();
    await between();
    lockFault.when = () => !existsSync(qwenVoicePtPath(previewId));
    lockFault.armed = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await keep(previewId)).status).toBe(500);
    error.mockRestore();
    expect(lockFault.armed).toBe(false);
    lockFault.when = undefined;
    /* Another id is not the one that was carried. */
    expect((await keep('qwen-nobody-preview-0000')).status).toBe(400);
    expect((await keep(previewId)).status).toBe(200);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expectWrenUntouched(before);
  });

  it('a preview of a row whose link is borrowed writes no other row, marked Don\'t reuse or not', async () => {
    world({ linked: true, mark: 'ownVoiceId', slot: true, here: true });
    writeBook('Book Zero', 0, [designed('old', 'wren-uuid', { name: 'Elder Wren' })]);
    writeBook('Book One', 1, [designed('wren', 'wren-uuid', { name: 'Wren' })]);
    expect((await PATHS["Don't reuse"].run('Book One')).status).toBe(200);
    const linked = await post('Book Two', 'link-prior', {
      targetBookId: bookId('Book One'),
      targetCharacterId: 'wren',
      sourceCharacterId: 'wren-sparrow',
    });
    expect(linked.status).toBe(200);
    expect((await PATHS['second rebaseline'].run('Book One')).status).toBe(200);
    expect((await pick({ engine: 'kokoro', name: 'af_heart' }, 'book')).status).toBe(200);
    const others = () => readRows('Book Two').filter((r) => r.id !== 'wren-sparrow');
    const before = { others: others(), row: sparrowRow() };
    await preview();
    expect(others()).toEqual(before.others);
    expect(sparrowRow()).toEqual(before.row);
  });

  /* Each of Keep's two writes before the promote, with a rename asked for just ahead of it. */
  it.each([
    ['moving the row', 'scanVoiceHolders', {}],
    ['minting her uuid', 'readBookOwnStamp', libSlot],
  ])('a rename while Keep is %s does not bring the old folder back', async (_what, at, extra) => {
    start(extra);
    const previewId = await preview();
    let renamed: Promise<{ status: number }> | undefined;
    forkHook.at = at;
    forkHook.run = async () => {
      renamed = run(
        request(app)
          .put(`/api/books/${bookId('Book Two')}/state`)
          .send({ slice: 'state', patch: { title: 'Book Two Renamed' } }),
      );
      await sleep(500);
    };
    await keep(previewId);
    expect((await renamed!).status).toBe(200);
    expect(existsSync(bookDir('Book Two'))).toBe(false);
    expect(readRows('Book Two Renamed').map((r) => r.id)).toContain('wren-sparrow');
  });
});

/* #6429 -- the other direction: a design of Wren writes the file a row that left her voice still
   renders, so that row moves to a copy of its own just before the file changes. */
describe('a design of the other character and a row that left her voice (#6429)', () => {
  const angry = { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } };
  const run = <T>(p: PromiseLike<T>) => Promise.resolve(p.then((x) => x));
  const isDesignCall = (url: unknown) => /\/qwen\/(design-voice|mint-variant)/.test(String(url));
  const start = (here = false, extra: Row = {}) => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here }, { overrideTtsVoices: angry, ...extra });
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    const holder = here ? 'Book Two' : 'Book One';
    return { holder, row: sparrowRow(), files: voiceFiles(), wren: readRow(holder, 'wren') };
  };
  const wrenDesign = (holder: string, extra: Row = {}) =>
    post(holder, 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...extra });
  const wrenKeep = (holder: string, previewVoiceId: string, extra: Row = {}) =>
    post(holder, 'wren/promote-voice', {
      previewVoiceId,
      sampleVoiceId: 'wren',
      modelKey: QWEN_KEY,
      ...extra,
    });
  const wrenPreview = async (holder: string) => {
    const res = await wrenDesign(holder, { preview: true });
    expect(res.status).toBe(200);
    return res.body.voiceId as string;
  };
  const rowFile = (r: Row) => `qwen-${r.voiceUuid}`;
  function expectOwnCopy(r: Row = sparrowRow()) {
    expect(r.voiceUuid).toBeTruthy();
    expect(r.voiceUuid).not.toBe('wren-uuid');
    expect(r).not.toHaveProperty('voiceId');
    expect(r).not.toHaveProperty('ownVoiceId');
    expect(r.overrideTtsVoices.qwen).toEqual({
      name: rowFile(r),
      variants: { angry: { name: `${rowFile(r)}__angry` } },
    });
    expect(readPt(rowFile(r))).toBe('WREN-VOICE');
    expect(readPt(`${rowFile(r)}__angry`)).toBe('WREN-ANGRY');
  }

  const writes: Record<string, { key: string; run: (holder: string) => Promise<unknown> }> = {
    'the JSON design': {
      key: KEY,
      run: async (h) => expect((await wrenDesign(h)).status).toBe(200),
    },
    'the single-design stream': {
      key: KEY,
      run: async (h) =>
        expect(
          (
            await post(h, 'wren/design-voice/stream', {
              persona: 'a bright voice',
              sampleVoiceId: 'wren',
              modelKey: QWEN_KEY,
            })
          ).text,
        ).toContain('"designed"'),
    },
    'an emotion variant': {
      key: `${KEY}__angry`,
      run: async (h) => expect((await wrenDesign(h, { emotion: 'angry' })).status).toBe(200),
    },
    'the full-cast job': {
      key: `${KEY}__angry`,
      run: async (h) =>
        expect(
          (
            await post(h, 'design', {
              modelKey: QWEN_KEY,
              scope: 'variants',
              variantTasks: [{ characterId: 'wren', emotions: ['angry'] }],
            })
          ).status,
        ).toBe(200),
    },
    'Keep of a preview': {
      key: KEY,
      run: async (h) => expect((await wrenKeep(h, await wrenPreview(h))).status).toBe(200),
    },
  };

  it.each(books.flatMap((here) => Object.keys(writes).map((way) => [here, way] as const)))(
    'holder here %s, %s: she keeps the voice she had',
    async (here, way) => {
      const before = start(here);
      /* The variant paths read the holder's own angry take. */
      await writes[way].run(before.holder);
      expectOwnCopy();
      expect(readRow(before.holder, 'wren').voiceUuid).toBe('wren-uuid');
      expect(readPt(writes[way].key)).toBe('STAGED-BY-SIDECAR');
    },
  );

  it('holders in two other books each get a copy, from two scans and one under the lock', async () => {
    const before = start();
    writeBook('Book Three', 3, [
      row('wren-sparrow', {
        voiceId: 'wren',
        ownVoiceId: 'wren',
        voiceUuid: 'wren-uuid',
        ttsEngine: 'qwen',
        overrideTtsVoices: angry,
      }),
    ]);
    forkHook.scans = 0;
    expect((await wrenDesign(before.holder)).status).toBe(200);
    /* Is she one of a group, who else is, and both again under the lock. */
    expect(forkHook.scans).toBe(3);
    expectOwnCopy();
    expectOwnCopy(readRow('Book Three', 'wren-sparrow'));
  });

  it('an ordinary series on one uuid does not split', async () => {
    writePt(KEY, 'WREN-VOICE');
    const wren = () => designed('wren', 'wren-uuid', { name: 'Wren' });
    writeBook('Book One', 1, [wren()]);
    writeBook('Book Two', 2, [wren()]);
    writeBook('Book Three', 3, [
      designed('wren-later', 'wren-uuid', { voiceId: 'wren', sharedVoiceId: 'wren' }),
    ]);
    const others = () => [readRows('Book Two'), readRows('Book Three')];
    const before = { others: others(), files: voiceFiles() };
    expect((await wrenDesign('Book One')).status).toBe(200);
    expect(others()).toEqual(before.others);
    expect(voiceFiles()).toEqual(before.files);
    expect(readPt(KEY)).toBe('STAGED-BY-SIDECAR');
  });

  const nothing: Record<string, (holder: string) => Promise<unknown>> = {
    'a preview and its cancel': async (h) => {
      const previewVoiceId = await wrenPreview(h);
      await post(h, 'wren/discard-voice', { previewVoiceId, sampleVoiceId: 'wren', modelKey: QWEN_KEY });
    },
    'a design with the engine down': async (h) => {
      engineDown();
      expect((await wrenDesign(h)).status).toBe(502);
    },
    'a variant with the engine down': async (h) => {
      engineDown();
      expect((await wrenDesign(h, { emotion: 'angry' })).status).toBe(502);
    },
    'a Keep with no sample id': async (h) => {
      const previewVoiceId = await wrenPreview(h);
      expect((await wrenKeep(h, previewVoiceId, { sampleVoiceId: '' })).status).toBe(400);
      rmSync(qwenVoicePtPath(previewVoiceId));
    },
    'a Keep with no preview waiting': async (h) => {
      const previewVoiceId = await wrenPreview(h);
      rmSync(qwenVoicePtPath(previewVoiceId));
      expect((await wrenKeep(h, previewVoiceId)).status).toBe(409);
    },
    'a render the engine did not save': async (h) => {
      fetchMock.mockImplementation(async (url: unknown) => {
        if (isDesignCall(url)) {
          const dir = dirname(qwenVoicePtPath(KEY));
          setImmediate(() => {
            for (const f of readdirSync(dir))
              if (f.startsWith('qwen-staging-')) rmSync(join(dir, f), { force: true });
          });
        }
        return okAudio();
      });
      expect((await wrenDesign(h)).status).not.toBe(200);
    },
  };
  it.each(Object.keys(nothing))('%s moves nothing', async (way) => {
    const before = start();
    await nothing[way](before.holder);
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('a full-cast job that skips a row given a voice during its render moves nothing', async () => {
    const before = start();
    const unslotted = () =>
      readRows('Book One').map(({ overrideTtsVoices: _drop, ...r }) => r);
    const cast = join(bookDir('Book One'), '.audiobook', 'cast.json');
    writeFileSync(cast, JSON.stringify({ characters: unslotted() }));
    fetchMock.mockImplementation(async (url: unknown) => {
      if (isDesignCall(url))
        writeFileSync(cast, JSON.stringify({ characters: [before.wren] }));
      return okAudio();
    });
    await post('Book One', 'design', { modelKey: QWEN_KEY, characterIds: ['wren'] });
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
  });

  it('a holder whose voice cannot be copied refuses the design', async () => {
    const before = start();
    mkdirSync(qwenVoicePtPath(KEY).replace(/\.pt$/, '.json'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await wrenDesign(before.holder);
    error.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('could not be kept apart');
    expect(res.body.error).not.toContain(workspaceRoot);
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('a series book that cannot be read refuses a redesign', async () => {
    const before = start();
    writeFileSync(join(bookDir('Book Three'), '.audiobook', 'cast.json'), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await wrenDesign(before.holder);
    warn.mockRestore();
    error.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('could not be read');
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('a series book that cannot be read does not refuse a first design', async () => {
    const before = start();
    rmSync(qwenVoicePtPath(KEY));
    writeBook('Book Two', 2, [row('bob')]);
    writeFileSync(join(bookDir('Book Three'), '.audiobook', 'cast.json'), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await wrenDesign(before.holder)).status).toBe(200);
    warn.mockRestore();
  });

  it('a holder given another voice after the scan is left alone', async () => {
    const before = start();
    writePt('qwen-own-uuid', 'OWN-VOICE');
    const changed = {
      ...before.row,
      voiceUuid: 'own-uuid',
      overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } },
    };
    forkHook.at = 'scanVoiceHolders';
    forkHook.run = async () => {
      writeFileSync(
        join(bookDir('Book Two'), '.audiobook', 'cast.json'),
        JSON.stringify({ characters: [changed] }),
      );
    };
    expect((await wrenDesign(before.holder)).status).toBe(200);
    expect(sparrowRow()).toEqual(changed);
  });

  it('a My voices row with no uuid is not a holder of the name-based voice', async () => {
    writePt('qwen-wren', 'WREN-VOICE');
    writePt('qwen-lib-1', 'LIB-VOICE');
    writeBook('Book One', 1, [
      row('wren', { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } }),
    ]);
    writeBook('Book Two', 2, [
      row('wren-sparrow', { voiceId: 'wren', ownVoiceId: 'wren', ...libSlot }),
    ]);
    const before = sparrowRow();
    expect((await wrenDesign('Book One', { emotion: 'angry' })).status).toBe(200);
    expect(sparrowRow()).toEqual(before);
  });

  it('a Keep of another preview id that has a file moves nothing', async () => {
    const before = start();
    const { previewVoiceIdFor } = await import('./qwen-voice.js');
    const other = previewVoiceIdFor('qwen-other', bookId(before.holder), 'wren');
    writePt(other, 'OTHER');
    expect((await wrenKeep(before.holder, other)).status).toBe(400);
    expect(sparrowRow()).toEqual(before.row);
  });

  it('a borrowing row with no own mark keeps following Wren', async () => {
    const before = start(true, { ownVoiceId: undefined });
    expect((await wrenDesign(before.holder)).status).toBe(200);
    expect(sparrowRow()).toEqual(before.row);
  });

  it('a holder on a My voices slot keeps it and loses only the shared uuid', async () => {
    const before = start(false, libSlot);
    expect((await wrenDesign(before.holder)).status).toBe(200);
    expect(sparrowRow()).not.toHaveProperty('voiceUuid');
    expect(sparrowRow()).not.toHaveProperty('voiceId');
    expect(sparrowRow().overrideTtsVoices).toEqual(libSlot.overrideTtsVoices);
  });

  it.each(['emotion variant', 'Keep'])(
    'a voice with no uuid, %s of Wren leaves the holder on a copy',
    async (way) => {
      const legacy = { qwen: { name: 'qwen-wren' } };
      writePt('qwen-wren', 'WREN-VOICE');
      writeBook('Book One', 1, [row('wren', { ttsEngine: 'qwen', overrideTtsVoices: legacy })]);
      writeBook('Book Two', 2, [
        row('wren-sparrow', {
          voiceId: 'wren',
          ownVoiceId: 'wren',
          ttsEngine: 'qwen',
          overrideTtsVoices: legacy,
        }),
      ]);
      if (way === 'Keep') {
        /* A preview now gives Wren a uuid; one staged before that sits on the name-based key. */
        const { previewVoiceIdFor } = await import('./qwen-voice.js');
        const id = previewVoiceIdFor('qwen-wren', bookId('Book One'), 'wren');
        writePt(id, 'KEPT');
        expect((await wrenKeep('Book One', id)).status).toBe(200);
        expect(readPt('qwen-wren')).toBe('KEPT');
      } else {
        expect((await wrenDesign('Book One', { emotion: 'angry' })).status).toBe(200);
      }
      expect(sparrowRow()).not.toHaveProperty('voiceId');
      expect(readPt(rowFile(sparrowRow()))).toBe('WREN-VOICE');
    },
  );

  it.each(['design', 'Keep'])(
    'an unconfirmed book: a holder in it keeps her variants through a %s of Wren',
    async (way) => {
      const before = start(true);
      writeBook('Book Three', 3, [designed('wren-later', 'wren-uuid')]);
      const state = join(bookDir('Book Two'), '.audiobook', 'state.json');
      writeFileSync(
        state,
        JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }),
      );
      if (way === 'Keep') {
        const id = await wrenPreview(before.holder);
        expect((await wrenKeep(before.holder, id)).status).toBe(200);
      } else {
        expect((await wrenDesign(before.holder)).status).toBe(200);
      }
      /* Wren leaves the file, so the holder needs no copy. */
      expect(sparrowRow()).toEqual(before.row);
      expect(readPt(`${KEY}__angry`)).toBe('WREN-ANGRY');
      expect(readRow('Book Two', 'wren').voiceUuid).not.toBe(sparrowRow().voiceUuid);
      expect(readRow('Book Three', 'wren-later').voiceUuid).toBe('wren-uuid');
      expect(readPt(KEY)).toBe('WREN-VOICE');
    },
  );

  it('a series rebaseline puts the two on one voice again', async () => {
    const before = start();
    expect((await wrenDesign(before.holder)).status).toBe(200);
    const res = await post(before.holder, 'wren/voice-override-linked', {
      confirmLastVoice: true, override: { engine: 'qwen', name: KEY },
    });
    expect(res.status).toBe(200);
    expect(sparrowRow().voiceUuid).toBe('wren-uuid');
  });

  it("a row marked Don't reuse stays apart", async () => {
    const before = start();
    expect((await PATHS["Don't reuse"].run('Book One')).status).toBe(200);
    const declined = sparrowRow();
    expect((await wrenDesign(before.holder)).status).toBe(200);
    expect(sparrowRow()).toEqual(declined);
  });

  it('a preview the holder has waiting can still be kept', async () => {
    const before = start();
    const res = await jsonDesign({ preview: true });
    const previewVoiceId = res.body.voiceId as string;
    writeFileSync(qwenVoicePtPath(previewVoiceId).replace(/\.pt$/, '.json'), '{}');
    expect((await wrenDesign(before.holder)).status).toBe(200);
    const kept = await post('Book Two', 'wren-sparrow/promote-voice', {
      previewVoiceId,
      sampleVoiceId: 'wren-sparrow',
      modelKey: QWEN_KEY,
    });
    expect(kept.status).toBe(200);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
  });

  /** Holds the first design call until `release`. */
  function holdFirst() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    fetchMock.mockImplementation(async (url: unknown) => {
      if (isDesignCall(url) && ++calls === 1) await gate;
      return okAudio();
    });
    return { release, started: () => vi.waitFor(() => expect(calls).toBeGreaterThan(0)) };
  }

  it('her full design running while Wren is designed still lands on her own voice', async () => {
    const before = start();
    const held = holdFirst();
    const hers = run(jsonDesign());
    await held.started();
    expect((await wrenDesign(before.holder)).status).toBe(200);
    held.release();
    expect((await hers).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expect(readRow(before.holder, 'wren').voiceUuid).toBe('wren-uuid');
  });

  it('her variant rendering while Wren is designed is discarded, not built on the new voice', async () => {
    const before = start();
    const held = holdFirst();
    const hers = run(variant('angry'));
    await held.started();
    expect((await wrenDesign(before.holder)).status).toBe(200);
    held.release();
    expect((await hers).status).toBe(500);
    expectOwnCopy();
  });

  it('a Keep that would write a repaired book moves nothing until the page reloads', async () => {
    const gate = await import('../workspace/repaired-book-gate.js');
    gate.__resetRepairedBookGateForTest();
    const before = start();
    const previewVoiceId = await wrenPreview(before.holder);
    await gate.registerRepairedBook(bookId('Book Two'), null);
    const res = await wrenKeep(before.holder, previewVoiceId);
    gate.__resetRepairedBookGateForTest();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(gate.BOOK_REPAIRED_RELOAD);
    expect(sparrowRow()).toEqual(before.row);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  /* The page takes the voices of the rows a write moved from its answer. */
  const answers: Record<string, () => Promise<Row[]>> = {
    'the JSON design': async () => (await wrenDesign('Book Two')).body.castVoices,
    Keep: async () =>
      (await wrenKeep('Book Two', await wrenPreview('Book Two'))).body.castVoices,
    'the single-design stream': async () =>
      sse(
        (
          await post('Book Two', 'wren/design-voice/stream', {
            persona: 'a bright voice',
            sampleVoiceId: 'wren',
            modelKey: QWEN_KEY,
          })
        ).text,
        'designed',
      ).castVoices,
    'the full-cast job': async () => {
      const { overrideTtsVoices: _none, ...bare } = readRow('Book Two', 'wren');
      writeBook(
        'Book Two',
        2,
        readRows('Book Two').map((r) => (r.id === 'wren' ? bare : r)),
      );
      const res = await post('Book Two', 'design', {
        modelKey: QWEN_KEY,
        characterIds: ['wren'],
        scope: 'bases',
      });
      return sse(res.text, 'character_designed').castVoices;
    },
  };
  const sse = (text: string, type: string): Row =>
    text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)) as Row)
      .find((e) => e.type === type)!;

  it.each(Object.keys(answers))('%s answers with the voices of the rows it moved', async (way) => {
    start(true);
    const castVoices = await answers[way]();
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(castVoices?.find((v) => v.id === 'wren-sparrow')?.voiceUuid).toBe(
      sparrowRow().voiceUuid,
    );
  });
});

/* #6429 -- Keep carries a preview staged under a key the row has left, but only one that exists. */
describe('Keep and another preview id on a row with no base file (#6429)', () => {
  async function start() {
    const { recordSeparatedVoice } = await import('../workspace/separated-voices.js');
    const { previewVoiceIdFor } = await import('./qwen-voice.js');
    writeBook('Book Two', 2, [row('wren-sparrow', { voiceUuid: 'own-uuid', ttsEngine: 'qwen' })]);
    await recordSeparatedVoice('own-uuid', { bookId: bookId('Book Two'), editEpoch: '' });
    const id = (key: string) => previewVoiceIdFor(key, bookId('Book Two'), 'wren-sparrow');
    const keep = (previewVoiceId: string) =>
      post('Book Two', 'wren-sparrow/promote-voice', {
        previewVoiceId,
        sampleVoiceId: 'wren-sparrow',
        modelKey: QWEN_KEY,
      });
    return { id, keep };
  }

  it('an id with no file behind it answers 400 and leaves the waiting preview', async () => {
    const { id, keep } = await start();
    writePt(id('qwen-own-uuid'), 'WAITING');
    expect((await keep(id('qwen-other'))).status).toBe(400);
    expect(readPt(id('qwen-own-uuid'))).toBe('WAITING');
    expect(existsSync(qwenVoicePtPath('qwen-own-uuid'))).toBe(false);
  });

  it('a preview still waiting under the key the row left is carried', async () => {
    const { id, keep } = await start();
    writePt(id('qwen-wren-sparrow'), 'EARLIER');
    expect((await keep(id('qwen-wren-sparrow'))).status).toBe(200);
    expect(readPt('qwen-own-uuid')).toBe('EARLIER');
  });
});

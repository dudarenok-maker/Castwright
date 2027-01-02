/* #6429, #6456, #6601, #6665 -- designs and saves over a series: books that are hidden or cannot
   be read, My voices names, the rows that move as one group, and drift after a move.
   New cases about those go here. Split from own-voice-write-paths.test.ts.
   Shared mocks and fixtures: __test-helpers__/own-voice-write-paths.ts. */
import {
  lockFault,
  statBarrier,
  statFault,
  castFault,
  entryFault,
  stateHook,
  renameFault,
  forkHook,
  AUTHOR,
  SERIES,
  QWEN_KEY,
  KEY,
  LEGITIMATE,
  app,
  workspaceRoot,
  fetchMock,
  writeEntry,
  qwenVoicePtPath,
  setupOwnVoiceApp,
  bookDir,
  bookId,
  readRows,
  readRow,
  readPt,
  writeBook,
  writePt,
  unanalysed,
  row,
  post,
  okAudio,
  designed,
  world,
  libraryEntry,
  ptOf,
  sparrowRow,
  voiceFiles,
  hide,
  stateOf,
  noCast,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import request from 'supertest';

setupOwnVoiceApp();

/* #6665 -- a holder's cast.json hidden for one look must not read as "it holds nothing". */
describe('a design while a holder’s cast.json is hidden for one look (#6665)', () => {
  it('moveVoiceGroup: the other character keeps her voice', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    Object.assign(castFault, { from: 'moveVoiceGroup', book: 'Book Two', skip: 0 });
    const res = await post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(castFault.from).toBe(''); // the fault fired
    const sparrow = readRow('Book Two', 'wren-sparrow');
    expect(readPt(`qwen-${sparrow.voiceUuid}`)).toBe('WREN-VOICE');
  });
});

/* #6665 -- the row's cast.json hidden for one look must not skip the move off a My voices file. */
describe('a design in an unconfirmed book while its cast.json is hidden for one look (#6665)', () => {
  afterEach(() => {
    rmSync(join(workspaceRoot, 'voice-library'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("the My voices entry whose uuid the row holds keeps its voice", async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
    writeBook('Book Two', 2, [designed('wren', 'lib-1', { name: 'Wren' })]);
    const state = join(bookDir('Book Two'), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
    Object.assign(castFault, { from: 'readRowForDesign', book: 'Book Two', skip: 1 });
    const res = await post('Book Two', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(castFault.from).toBe(''); // the fault fired
    expect(readPt('qwen-lib-1')).toBe('LIB-VOICE');
  });
});

/* #6665 -- a scan reads each book's cast.json and state.json: neither a folder renamed between
   the two nor a state.json hidden for one look may drop a holder of the voice. */
describe('a design while a holder’s state.json or folder goes missing mid-scan (#6665)', () => {
  const MOVED = 'Book Two moved';
  async function run(route: 'design' | 'Keep', skip: number, how: 'hidden' | 'renamed', mustFire = true) {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    unanalysed();
    const wrenPost = (path: string, body: Row) =>
      post('Book One', `wren/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...body });
    const previewVoiceId =
      route === 'Keep' ? (await wrenPost('design-voice', { preview: true })).body.voiceId : undefined;
    const rename = () => renameSync(bookDir('Book Two'), bookDir(MOVED));
    Object.assign(stateHook, { book: 'Book Two', skip, run: how === 'renamed' ? rename : undefined });
    const res =
      route === 'Keep'
        ? await wrenPost('promote-voice', { previewVoiceId })
        : await wrenPost('design-voice', {});
    if (mustFire) expect(stateHook.book).toBe(''); // the hook fired
    else if (stateHook.book) return res;
    const sparrow = readRow(how === 'renamed' ? MOVED : 'Book Two', 'wren-sparrow');
    expect(readPt(sparrow.overrideTtsVoices.qwen.name)).toBe('WREN-VOICE');
    return res;
  }

  /* #7011 -- one read more than before comes first: what language the book is in. */
  it.each([
    ['design', 3],
    ['Keep', 1],
  ] as const)('%s: renamed after its cast is read, the request is refused', async (route, skip) => {
    const res = await run(route, skip, 'renamed');
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('scan_blind');
  });

  /* Every point the folder can go at, the unnamed-holder check's among them. */
  it.each(['design', 'Keep'] as const)(
    '%s: renamed at any read of its state.json, nobody loses a voice or is told to move the book',
    async (route) => {
      for (let skip = 0; ; skip++) {
        for (const d of ['books', 'voices'])
          rmSync(join(workspaceRoot, d), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        const res = await run(route, skip, 'renamed', false);
        if (stateHook.book) break;
        expect([200, 409], `${skip}: ${JSON.stringify(res.body)}`).toContain(res.status);
        expect(res.body.error ?? '', `${skip}`).not.toContain('move that book');
        expect(res.body.error ?? '', `${skip}`).not.toContain("Move that book");
      }
    },
  );

  it.each(
    (['design', 'Keep'] as const).flatMap((route) => Object.keys(LEGITIMATE).map((what) => [route, what] as const)),
  )('%s still succeeds beside %s', async (route, what) => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    LEGITIMATE[what]();
    const wrenPost = (path: string, body: Row) =>
      post('Book One', `wren/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...body });
    const previewVoiceId =
      route === 'Keep' ? (await wrenPost('design-voice', { preview: true })).body.voiceId : undefined;
    const res =
      route === 'Keep'
        ? await wrenPost('promote-voice', { previewVoiceId })
        : await wrenPost('design-voice', {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readPt(readRow('Book Two', 'wren-sparrow').overrideTtsVoices.qwen.name)).toBe('WREN-VOICE');
  });

  /* The check before the render reads the library itself: a book renamed under it looks unnamed. */
  it('design: renamed as the check before the render reads it, the request is refused', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    Object.assign(stateHook, {
      book: 'Book Two',
      from: 'unmovableHolderBook',
      skip: 0,
      run: () => renameSync(bookDir('Book Two'), bookDir(MOVED)),
    });
    const res = await post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
    expect(stateHook.book).toBe('');
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('scan_blind');
  });

  it.each([
    ['design', 2],
    ['Keep', 0],
  ] as const)('%s: state.json hidden for one look costs nobody a voice', async (route, skip) => {
    await run(route, skip, 'hidden');
  });
});

/* #6665 -- GET /api/voices reads the books' casts together, so their rechecks share one wait. */
describe('the voice list over several books with a linked row with no file of its own (#6665)', () => {
  it('looks in all the books at once, and lists them in order', async () => {
    const linked = (i: number) =>
      row(`who-${i}`, { voiceUuid: `gone-${i}`, matchedFrom: { bookId: 'none', characterId: 'x' } });
    const names = ['Book One', 'Book Two', 'Book Three'];
    /* The shared card takes its name from the first book in directory order. */
    const shared = (i: number) => row('shared', { voiceId: 'shared', name: `Shared ${i}` });
    names.forEach((t, i) => writeBook(t, i + 1, [linked(i), shared(i)]));
    writePt('qwen-other', 'X'); // the voices folder is there
    Object.assign(statBarrier, { match: /qwen-gone-\d\.pt$/, need: 3, alone: false });
    const res = await request(app).get('/api/voices?engine=qwen');
    statBarrier.match = undefined;
    expect(res.status).toBe(200);
    expect(statBarrier.seen.size).toBe(3); // every book looked
    expect(statBarrier.alone).toBe(false); // none waited for the one before it
    const card = (res.body.voices as { id: string; character: string }[]).find((v) => v.id === 'shared');
    expect(card?.character).toBe('Shared 0'); // Book One sorts first
  });
});

describe('a Save of a My voices name and the entry it names (#6456)', () => {
  const LIB = 'qwen-lib-1';
  const libSlotOf = (provenance: string) => ({ name: LIB, libraryUuid: 'lib-1', provenance });
  const consent = {
    personName: 'Della',
    relationship: 'self',
    permittedUse: 'personal',
    attestedAt: new Date().toISOString(),
    attestedBy: 'Della',
  };
  const badRow = () => designed('wren', 'lib-1');
  /* "All books" picking `row` of Book One, with no other book in the series. */
  const pickOf = (picked: Row) => ({
    bookDir: bookDir('Book One'),
    bookId: bookId('Book One'),
    rows: [picked as never],
    characterId: 'wren',
    series: { seriesBooks: [], declineBooks: [], books: [] },
  });

  async function entry(extra: Row = {}) {
    await writeEntry({
      voiceUuid: 'lib-1',
      name: 'Library Wren',
      provenance: 'designed',
      tags: [],
      pinned: false,
      engines: { qwen: { status: 'ready' } },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...extra,
    });
    writePt(LIB, 'LIB-VOICE');
  }
  afterEach(() => {
    rmSync(join(workspaceRoot, 'voice-library'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const save = (t: string, name = LIB, scope = 'series') =>
    request(app)
      .put('/api/voices/wren/override')
      .send({ confirmLastVoice: true, override: { engine: 'qwen', name }, scope, bookId: bookId(t) });
  const design = (t: string, body: Row = {}) =>
    post(t, 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...body });
  const wrenIn = (t: string) => readRow(t, 'wren');

  async function assignedAndSaved(other: Row = row('wren')) {
    await entry();
    writeBook('Book One', 1, [row('wren')]);
    writeBook('Book Two', 2, [other]);
    const assigned = await request(app)
      .post('/api/voice-library/lib-1/assign')
      .send({ bookId: bookId('Book One'), characterId: 'wren' });
    expect(assigned.status).toBe(200);
    expect((await save('Book One')).status).toBe(204);
  }

  it('leaves a row holding another cloned voice as it is', async () => {
    const theirs = designed('wren', 'their-uuid', {
      overrideTtsVoices: {
        qwen: { name: 'qwen-c-1', libraryUuid: 'c-1', provenance: 'cloned' },
      },
    });
    await assignedAndSaved(theirs);
    expect(wrenIn('Book Two')).toEqual(theirs);
  });

  it('gives a row with no voice the whole My voice slot and no uuid', async () => {
    await assignedAndSaved();
    for (const t of ['Book One', 'Book Two']) {
      expect(wrenIn(t).overrideTtsVoices.qwen).toEqual(libSlotOf('designed'));
      expect(wrenIn(t)).not.toHaveProperty('voiceUuid');
    }
  });

  it.each(['base', 'angry'])(
    'a %s design in the other book leaves the library file as it was',
    async (kind) => {
      await assignedAndSaved();
      const before = wrenIn('Book Two');
      const res = await design('Book Two', kind === 'base' ? {} : { emotion: kind });
      /* #4948 -- a row's own My voice takes no emotion variant (plan 312). */
      expect(res.status).toBe(kind === 'base' ? 200 : 409);
      if (kind !== 'base') {
        expect(res.body.error).toContain('uses a voice from My voices');
        expect(wrenIn('Book Two')).toEqual(before);
      }
      expect(readPt(LIB)).toBe('LIB-VOICE');
      expect(existsSync(qwenVoicePtPath(`${LIB}__angry`))).toBe(false);
    },
  );

  it.each(['JSON design', 'Keep'].flatMap((way) => [0, 1, 2, 3].map((n) => [way, n] as const)))(
    'a %s of a row on the entry’s uuid leaves the library file, its folder hidden at look %i (#6665)',
    async (way, n) => {
      await entry();
      writeBook('Book One', 1, [badRow()]);
      let preview: Row = {};
      if (way === 'Keep') preview = (await design('Book One', { preview: true })).body;
      Object.assign(entryFault, { uuid: 'lib-1', skip: n });
      const res =
        way === 'Keep'
          ? await post('Book One', 'wren/promote-voice', {
              previewVoiceId: preview.voiceId,
              sampleVoiceId: 'wren',
              modelKey: QWEN_KEY,
            })
          : await design('Book One');
      entryFault.uuid = '';
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(readPt(LIB)).toBe('LIB-VOICE');
    },
  );

  it('a Save of the name gives no row the entry’s uuid, its folder hidden once (#6665)', async () => {
    await entry();
    writeBook('Book One', 1, [row('wren')]);
    Object.assign(entryFault, { uuid: 'lib-1', skip: 0 });
    expect((await save('Book One')).status).toBe(204);
    expect(entryFault.uuid).toBe(''); // the fault fired
    expect(wrenIn('Book One').overrideTtsVoices.qwen).toEqual(libSlotOf('designed'));
    expect(wrenIn('Book One')).not.toHaveProperty('voiceUuid');
  });

  it('the series’ shared uuid is never a separated one, its record hidden once (#6665)', async () => {
    const { sharedIdentity } = await import('./assign-series-all.js');
    const { recordSeparatedVoice, UNNAMED_OWN_STAMP } = await import('../workspace/separated-voices.js');
    await recordSeparatedVoice('sep-1', UNNAMED_OWN_STAMP);
    const picked = designed('wren', 'sep-1');
    writeBook('Book One', 1, [picked]);
    statFault.match = /separated[\\/]sep-1$/;
    statFault.skip = 0;
    const identity = await sharedIdentity(pickOf(picked));
    expect(statFault.match).toBeUndefined();
    expect(identity.voiceUuid).not.toBe('sep-1');
  });

  it('the series’ shared uuid is never the entry’s, its folder hidden once (#6665)', async () => {
    await entry();
    const { sharedIdentity } = await import('./assign-series-all.js');
    writeBook('Book One', 1, [badRow()]);
    entryFault.uuid = 'lib-1';
    const identity = await sharedIdentity(pickOf(badRow()));
    expect(entryFault.uuid).toBe('');
    expect(identity.voiceUuid).not.toBe('lib-1');
  });

  it.each(['JSON design', 'Keep'])(
    'a rebaseline Re-design (%s) leaves every book off the My voices slot',
    async (way) => {
      await assignedAndSaved();
      writeBook('Book Three', 3, [row('wren')]);
      expect((await save('Book One')).status).toBe(204);
      let name: string;
      if (way === 'Keep') {
        const preview = await design('Book One', { preview: true });
        const kept = await post('Book One', 'wren/promote-voice', {
          previewVoiceId: preview.body.voiceId,
          sampleVoiceId: 'wren',
          modelKey: QWEN_KEY,
        });
        expect(kept.status).toBe(200);
        name = kept.body.voiceId;
      } else {
        const made = await design('Book One');
        expect(made.status).toBe(200);
        name = made.body.voiceId;
      }
      const res = await post('Book One', 'wren/voice-override-linked', {
        confirmLastVoice: true, override: { engine: 'qwen', name },
      });
      expect(res.status).toBe(200);
      for (const t of ['Book One', 'Book Two', 'Book Three'])
        expect(wrenIn(t).overrideTtsVoices.qwen).toEqual({ name });
      expect(readPt(LIB)).toBe('LIB-VOICE');
    },
  );

  it('a book-scoped pick on a row with a preset writes the whole slot and no uuid', async () => {
    await entry();
    writeBook('Book Two', 2, [
      row('wren', { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_heart' } } }),
    ]);
    expect((await save('Book Two', LIB, 'book')).status).toBeLessThan(300);
    expect(wrenIn('Book Two').overrideTtsVoices.qwen).toEqual(libSlotOf('designed'));
    expect(wrenIn('Book Two')).not.toHaveProperty('voiceUuid');
  });

  it('leaves a row with a voice of its own alone when met by voice id', async () => {
    const own = row('wren', {
      ttsEngine: 'kokoro',
      overrideTtsVoices: { kokoro: { name: 'af_heart' } },
    });
    await assignedAndSaved(own);
    expect(wrenIn('Book Two')).toEqual(own);
  });

  it.each(['design', 'angry', 'Keep'])(
    'a row already holding the entry uuid: its next %s writes a copy of its own',
    async (way) => {
      await entry();
      writeBook('Book Two', 2, [badRow()]);
      if (way === 'Keep') {
        const preview = await design('Book Two', { preview: true });
        expect(preview.status).toBe(200);
        const kept = await post('Book Two', 'wren/promote-voice', {
          previewVoiceId: preview.body.voiceId,
          sampleVoiceId: 'wren',
          modelKey: QWEN_KEY,
        });
        expect(kept.status).toBe(200);
      } else {
        expect((await design('Book Two', way === 'design' ? {} : { emotion: way })).status).toBe(200);
      }
      expect(readPt(LIB)).toBe('LIB-VOICE');
      expect(existsSync(qwenVoicePtPath(`${LIB}__angry`))).toBe(false);
      const after = wrenIn('Book Two');
      expect(after.voiceUuid).toBeTruthy();
      expect(after.voiceUuid).not.toBe('lib-1');
      if (way === 'angry') expect(readPt(`qwen-${after.voiceUuid}`)).toBe('LIB-VOICE');
    },
  );

  it('a series row holding the entry uuid keeps its link through the move', async () => {
    await entry();
    const link = { voiceId: 'series-wren', sharedVoiceId: 'series-wren' };
    writeBook('Book Two', 2, [{ ...badRow(), ...link }]);
    expect((await design('Book Two')).status).toBe(200);
    expect(readPt(LIB)).toBe('LIB-VOICE');
    expect(wrenIn('Book Two')).toMatchObject(link);
    expect(wrenIn('Book Two').voiceUuid).not.toBe('lib-1');
  });

  it('does not hand a cloned voice to another row', async () => {
    await entry({ provenance: 'cloned', consent });
    writeBook('Book Two', 2, [row('wren')]);
    expect((await save('Book Two')).status).toBe(404); // nothing to write
    expect(wrenIn('Book Two')).toEqual(row('wren'));
  });

  it('leaves a row alone when the entry cannot be read', async () => {
    await entry();
    writeFileSync(join(workspaceRoot, 'voice-library', 'lib-1', 'voice.json'), '{');
    writeBook('Book Two', 2, [row('wren')]);
    expect((await save('Book Two')).status).toBe(404); // nothing to write
    expect(wrenIn('Book Two')).toEqual(row('wren'));
  });

  it.each(['cloned', 'unreadable'])(
    'a row already holding the uuid of a %s entry copies nothing and is refused',
    async (kind) => {
      await entry(kind === 'cloned' ? { provenance: 'cloned', consent } : {});
      if (kind === 'unreadable')
        writeFileSync(join(workspaceRoot, 'voice-library', 'lib-1', 'voice.json'), '{');
      writeBook('Book Two', 2, [badRow()]);
      const before = voiceFiles();
      expect((await design('Book Two')).status).toBe(500);
      expect(voiceFiles()).toEqual(before);
      expect(wrenIn('Book Two')).toEqual(badRow());
    },
  );
});

/* #6429 -- a row with a voice of its own and the rows that follow her by link are one group. */
describe('a moved row and the rows that follow her by link (#6429)', () => {
  const angry = { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } };
  const SPARROW = 'wren-sparrow';
  const two = () => readRow('Book Two', SPARROW);
  const three = () => readRow('Book Three', SPARROW);
  const link = (from: string, to: string) =>
    post(from, 'link-prior', {
      sourceCharacterId: SPARROW,
      targetBookId: bookId(to),
      targetCharacterId: SPARROW,
    });
  /** Wren in Book One, Sparrow (her own mark) in Book Two, a follower of hers in Book Three. */
  async function start() {
    world(
      { linked: false, mark: 'ownVoiceId', slot: true, here: false },
      { overrideTtsVoices: angry },
    );
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    writeBook('Book Three', 3, [row(SPARROW, { name: 'Wren Sparrow' })]);
    const linked = await link('Book Three', 'Book Two');
    expect(linked.status).toBe(200);
    /* The page stores the link with its next cast save. */
    writeBook('Book Three', 3, [{ ...three(), matchedFrom: linked.body.matchedFrom }]);
    expect(three().voiceUuid).toBe('wren-uuid');
    expect(three()).not.toHaveProperty('ownVoiceId');
    return { wren: readRow('Book One', 'wren'), bob: readRow('Book Two', 'bob') };
  }
  const wrenPost = (path: string, body: Row) => post('Book One', path, body);
  const wrenDesign = (extra: Row = {}) =>
    wrenPost('wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...extra });
  async function keep(t: string, id: string) {
    const preview = await post(t, `${id}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      preview: true,
    });
    expect(preview.status).toBe(200);
    return post(t, `${id}/promote-voice`, {
      previewVoiceId: preview.body.voiceId,
      sampleVoiceId: id,
      modelKey: QWEN_KEY,
    });
  }
  const stream = async (t: string, id: string) =>
    expect(
      (
        await post(t, `${id}/design-voice/stream`, {
          persona: 'a bright voice',
          sampleVoiceId: id,
          modelKey: QWEN_KEY,
        })
      ).text,
    ).toContain('"designed"');
  function expectOneCopy() {
    const uuid = two().voiceUuid;
    expect(uuid).not.toBe('wren-uuid');
    expect(three().voiceUuid).toBe(uuid);
    for (const r of [two(), three()]) {
      expect(r).not.toHaveProperty('ownVoiceId');
      expect(r).not.toHaveProperty('sharedVoiceId');
      expect(r.voiceId ?? r.id).toBe(r.id);
      expect(r.overrideTtsVoices.qwen.name).toBe(`qwen-${uuid}`);
      expect(r.overrideTtsVoices.qwen.variants).toEqual({ angry: { name: `qwen-${uuid}__angry` } });
    }
    expect(three().matchedFrom.bookId).toBe(bookId('Book Two'));
    expect(readPt(`qwen-${uuid}__angry`)).toBe('WREN-ANGRY');
  }

  const writes: Record<string, { key: string; run: () => Promise<unknown> }> = {
    'the JSON design': { key: KEY, run: async () => expect((await wrenDesign()).status).toBe(200) },
    'the single-design stream': { key: KEY, run: () => stream('Book One', 'wren') },
    'an emotion variant': {
      key: `${KEY}__angry`,
      run: async () => expect((await wrenDesign({ emotion: 'angry' })).status).toBe(200),
    },
    'the full-cast job': {
      key: `${KEY}__angry`,
      run: async () =>
        expect(
          (
            await wrenPost('design', {
              modelKey: QWEN_KEY,
              scope: 'variants',
              variantTasks: [{ characterId: 'wren', emotions: ['angry'] }],
            })
          ).status,
        ).toBe(200),
    },
    'Keep of a preview': {
      key: KEY,
      run: async () => expect((await keep('Book One', 'wren')).status).toBe(200),
    },
  };

  it.each(Object.keys(writes))('%s of Wren moves her whole group to one copy', async (way) => {
    const before = await start();
    await writes[way].run();
    expectOneCopy();
    expect(ptOf(two())).toBe('WREN-VOICE');
    expect(readPt(writes[way].key)).toBe('STAGED-BY-SIDECAR');
    expect(readRow('Book One', 'wren').voiceUuid).toBe('wren-uuid');
    expect(readRow('Book Two', 'bob')).toEqual(before.bob);
  });

  const hers: Record<string, (t: string) => Promise<unknown>> = {
    'the JSON design': async (t) =>
      expect(
        (await post(t, `${SPARROW}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: SPARROW }))
          .status,
      ).toBe(200),
    'the single-design stream': (t) => stream(t, SPARROW),
    'Keep of a preview': async (t) => expect((await keep(t, SPARROW)).status).toBe(200),
  };

  it.each(['Book Two', 'Book Three'].flatMap((t) => Object.keys(hers).map((w) => [t, w] as const)))(
    'from %s, %s gives the new voice to her whole group and nobody else',
    async (t, way) => {
      const before = await start();
      await hers[way](t);
      const uuid = two().voiceUuid;
      expect(uuid).not.toBe('wren-uuid');
      expect(three().voiceUuid).toBe(uuid);
      expect(ptOf(two())).toBe('STAGED-BY-SIDECAR');
      expect(three().matchedFrom.bookId).toBe(bookId('Book Two'));
      expect(readRow('Book One', 'wren')).toEqual(before.wren);
      expect(readPt(KEY)).toBe('WREN-VOICE');
      expect(readPt(`${KEY}__angry`)).toBe('WREN-ANGRY');
    },
  );

  it('an emotion variant from the follower leaves the shared variant file alone', async () => {
    const before = await start();
    const res = await post('Book Three', `${SPARROW}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: SPARROW,
      emotion: 'angry',
    });
    expect(res.status).toBe(200);
    expect(readPt(`${KEY}__angry`)).toBe('WREN-ANGRY');
    expect(three().voiceUuid).not.toBe('wren-uuid');
    expect(two().voiceUuid).toBe(three().voiceUuid);
    expect(ptOf(two())).toBe('WREN-VOICE');
    expect(readRow('Book One', 'wren')).toEqual(before.wren);
  });

  it('the answer to a design says a borrowed link id is gone', async () => {
    await start();
    writeBook('Book Three', 3, [{ ...three(), voiceId: 'wren' }, row('kept', { voiceId: 'own-id' })]);
    const res = await post('Book Three', `${SPARROW}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: SPARROW,
    });
    expect(res.status).toBe(200);
    expect(three()).not.toHaveProperty('voiceId');
    const sent = (id: string) => res.body.castVoices.find((v: Row) => v.id === id);
    expect(sent(SPARROW).voiceId).toBeNull();
    expect(sent('kept').voiceId).toBe('own-id');
  });

  it('a holder on a My voices file leaves no unused copy behind', async () => {
    await start();
    writeBook('Book Three', 3, []);
    writeBook('Book Two', 2, [
      { ...two(), overrideTtsVoices: { qwen: { name: KEY, libraryUuid: 'lib-1' } } },
    ]);
    const files = voiceFiles();
    expect((await wrenDesign()).status).toBe(200);
    expect(two()).not.toHaveProperty('voiceUuid');
    expect(voiceFiles()).toEqual(files);
  });

  it('a holder given another voice after the copy is made leaves no unused copy behind', async () => {
    await start();
    writeBook('Book Three', 3, []);
    const changed = { ...two(), voiceUuid: 'own-uuid', overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } } };
    const files = voiceFiles();
    forkHook.at = 'recordSeparatedVoice';
    forkHook.run = async () => writeBook('Book Two', 2, [changed]);
    expect((await wrenDesign()).status).toBe(200);
    expect(two()).toEqual(changed);
    expect(voiceFiles()).toEqual(files);
  });

  it('a follower still carrying the borrowed link id loses it with the move', async () => {
    await start();
    writeBook('Book Three', 3, [{ ...three(), voiceId: 'wren' }]);
    expect((await wrenDesign()).status).toBe(200);
    expectOneCopy();
  });

  it('a row whose mark names another voice moves with nobody and follows the series', async () => {
    await start();
    writeBook('Book Three', 3, []);
    const stale = { ...two(), voiceId: 'wren', ownVoiceId: 'long-gone' };
    writeBook('Book Two', 2, [stale]);
    expect((await wrenDesign()).status).toBe(200);
    expect(two()).toEqual(stale);
    expect(readPt(KEY)).toBe('STAGED-BY-SIDECAR');
  });

  it('a declined row leaves a marked holder of her own book behind on a copy', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: true });
    /* Both still on the voice Wren declined, so her design first separates her, which takes the
       rows on her link id along. */
    const onZero = { voiceUuid: 'zero-uuid', overrideTtsVoices: { qwen: { name: 'qwen-zero-uuid' } } };
    writeBook(
      'Book Two',
      2,
      readRows('Book Two').map((r) =>
        r.id === 'wren'
          ? { ...r, ...onZero, declinedVoiceFrom: [bookId('Book Zero')] }
          : r.id === 'wren-sparrow'
            ? { ...r, ...onZero }
            : r,
      ),
    );
    const res = await post('Book Two', 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
    });
    expect(res.status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe(readRow('Book Two', 'wren').voiceUuid);
    expect(ptOf(sparrowRow())).toBe('ZERO-VOICE');
  });

  it('a declined row leaves a marked holder in another book on its file', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: true });
    const onZero = { voiceUuid: 'zero-uuid', overrideTtsVoices: { qwen: { name: 'qwen-zero-uuid' } } };
    writeBook(
      'Book Two',
      2,
      readRows('Book Two').map((r) =>
        r.id === 'wren' ? { ...r, ...onZero, declinedVoiceFrom: [bookId('Book Zero')] } : r,
      ),
    );
    writeBook('Book Three', 3, [designed('holder', 'zero-uuid', { ownVoiceId: 'holder', voiceId: 'holder' })]);
    const res = await post('Book Two', 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
    });
    expect(res.status).toBe(200);
    expect(readRow('Book Three', 'holder').voiceUuid).toBe('zero-uuid');
    expect(readPt('qwen-zero-uuid')).toBe('ZERO-VOICE');
  });

  it('a declined row with a follower of her own still leaves a marked holder of her book behind', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: true });
    const onZero = { voiceUuid: 'zero-uuid', overrideTtsVoices: { qwen: { name: 'qwen-zero-uuid' } } };
    writeBook(
      'Book Two',
      2,
      readRows('Book Two').map((r) =>
        r.id === 'wren'
          ? { ...r, ...onZero, voiceId: 'wren', ownVoiceId: 'wren', declinedVoiceFrom: [bookId('Book Zero')] }
          : r.id === 'wren-sparrow'
            ? { ...r, ...onZero }
            : r,
      ),
    );
    writeBook('Book Three', 3, [
      row('wren', {
        name: 'Wren',
        voiceId: 'wren',
        ttsEngine: 'qwen',
        ...onZero,
        matchedFrom: { bookId: bookId('Book Two'), characterId: 'wren', bookTitle: 'Book Two' },
      }),
    ]);
    const res = await post('Book Two', 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
    });
    expect(res.status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe(readRow('Book Two', 'wren').voiceUuid);
    expect(ptOf(sparrowRow())).toBe('ZERO-VOICE');
  });

  it('a follower design with nobody else on the voice is written in place', async () => {
    await start();
    writeBook('Book One', 1, []);
    const before = two();
    await hers['the JSON design']('Book Three');
    expect(two()).toEqual(before);
    expect(three().voiceUuid).toBe('wren-uuid');
    expect(readPt(KEY)).toBe('STAGED-BY-SIDECAR');
  });

  it.each(['Wren', 'the follower'])(
    'a book of the group that cannot be written: nobody loses a voice, a retry by %s finishes',
    async (who) => {
      await start();
      const files = voiceFiles().length;
      lockFault.armed = true;
      lockFault.when = () => three().voiceUuid !== 'wren-uuid';
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const failed = await wrenDesign();
      error.mockRestore();
      lockFault.armed = false;
      lockFault.when = undefined;
      expect(failed.status).toBe(500);
      expect(failed.body.error).not.toContain(workspaceRoot);
      const copy = three().voiceUuid;
      expect(two().voiceUuid).toBe('wren-uuid');
      expect(ptOf(two())).toBe('WREN-VOICE');
      expect(ptOf(three())).toBe('WREN-VOICE');
      expect(readPt(KEY)).toBe('WREN-VOICE');

      if (who === 'Wren') {
        expect((await wrenDesign()).status).toBe(200);
        expect(ptOf(two())).toBe('WREN-VOICE');
      } else {
        await hers['the JSON design']('Book Three');
        expect(ptOf(two())).toBe('STAGED-BY-SIDECAR');
        expect(readPt(KEY)).toBe('WREN-VOICE');
      }
      expectOneCopy();
      expect(two().voiceUuid).toBe(copy);
      /* One copy of the base and its variant, never a second one. */
      expect(voiceFiles().length).toBe(files + 2);
    },
  );

  it('a follower given another voice after the scan is left alone', async () => {
    await start();
    writePt('qwen-own-uuid', 'OWN-VOICE');
    const changed = {
      ...three(),
      voiceUuid: 'own-uuid',
      overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } },
    };
    forkHook.at = 'scanVoiceHolders';
    forkHook.run = async () => writeBook('Book Three', 3, [changed]);
    expect((await wrenDesign()).status).toBe(200);
    expect(three()).toEqual(changed);
    expect(ptOf(two())).toBe('WREN-VOICE');
    expect(two().voiceUuid).not.toBe('wren-uuid');
  });

  const state = (t: string) => join(bookDir(t), '.audiobook', 'state.json');
  const readState = (t: string) => JSON.parse(readFileSync(state(t), 'utf8'));

  it('a holder whose book is renamed between the scan and the move is moved at its new place', async () => {
    await start();
    forkHook.at = 'scanVoiceHolders';
    forkHook.run = async () => {
      renameSync(bookDir('Book Two'), bookDir('Book Two Again'));
      writeFileSync(
        state('Book Two Again'),
        JSON.stringify({
          ...readState('Book Two Again'),
          title: 'Book Two Again',
          bookId: bookId('Book Two Again'),
        }),
      );
    };
    expect((await wrenDesign()).status).toBe(200);
    const moved = readRow('Book Two Again', SPARROW);
    expect(moved.voiceUuid).not.toBe('wren-uuid');
    expect(ptOf(moved)).toBe('WREN-VOICE');
  });

  it('a follower whose book gets another id between the scan and the move still moves', async () => {
    await start();
    forkHook.at = 'scanVoiceHolders';
    forkHook.run = async () =>
      writeFileSync(
        state('Book Three'),
        JSON.stringify({ ...readState('Book Three'), bookId: bookId('Book Three Again') }),
      );
    expect((await wrenDesign()).status).toBe(200);
    expectOneCopy();
    expect(ptOf(three())).toBe('WREN-VOICE');
  });

  it('a holder in a book with no id refuses the write before the render and names it', async () => {
    await start();
    fetchMock.mockClear();
    const { bookId: _gone, ...rest } = readState('Book Two');
    writeFileSync(state('Book Two'), JSON.stringify(rest));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await wrenDesign();
    error.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('"Book Two" has no book id');
    expect(res.body.error).toContain('Move that book\'s folder out of the library');
    expect(res.body.error).not.toContain(workspaceRoot);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(fetchMock.mock.calls.filter(([url]) => /design-voice/.test(String(url)))).toEqual([]);
    /* The way out it names works. */
    renameSync(bookDir('Book Two'), join(workspaceRoot, 'out-of-the-library'));
    expect((await wrenDesign()).status).toBe(200);
    rmSync(join(workspaceRoot, 'out-of-the-library'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it.each([
    ['Wren', 'Book One', 'wren'],
    ['the follower', 'Book Three', SPARROW],
  ])('a Keep by %s is refused when a holder is in a book with no id', async (_who, t, id) => {
    await start();
    /* A second row with a voice of its own on the same file, for the follower's own group. */
    writeBook('Book Four', 4, [{ ...two(), matchedFrom: undefined, voiceId: 'x', ownVoiceId: 'x' }]);
    const holder = t === 'Book One' ? 'Book Two' : 'Book Four';
    const preview = await post(t, `${id}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      preview: true,
    });
    expect(preview.status).toBe(200);
    const { bookId: _gone, ...rest } = readState(holder);
    writeFileSync(state(holder), JSON.stringify(rest));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await post(t, `${id}/promote-voice`, {
      previewVoiceId: preview.body.voiceId,
      sampleVoiceId: id,
      modelKey: QWEN_KEY,
    });
    error.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toContain(`"${holder}" has no book id`);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('a Keep whose holder is locked answers with the curated sentence', async () => {
    await start();
    const preview = await wrenDesign({ preview: true });
    lockFault.armed = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await wrenPost('wren/promote-voice', {
      previewVoiceId: preview.body.voiceId,
      sampleVoiceId: 'wren',
      modelKey: QWEN_KEY,
    });
    error.mockRestore();
    lockFault.armed = false;
    expect(res.status).toBe(500);
    expect(typeof res.body.error).toBe('string');
    expect(res.body.error).not.toContain(workspaceRoot);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });
});

describe('a book that cannot be read and a design (#6429)', () => {
  function start() {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
  }
  const wrenDesign = (extra: Row = {}) =>
    post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...extra });
  const breakBook = (dir: string, files = ['cast.json', 'state.json']) => {
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    for (const file of files) writeFileSync(join(dir, '.audiobook', file), '{ not json');
  };
  const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      return await run();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  };
  const elsewhere = () => join(workspaceRoot, 'books', 'Other Author', 'Other Series', 'Broken');

  it.each([
    ['a design', {}],
    ['a variant', { emotion: 'angry' }],
    ['a preview', { preview: true }],
  ] as const)('%s is refused before the render and names the book', async (_name, extra) => {
    start();
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    breakBook(bookDir('Book Three'), ['cast.json']);
    const res = await quietly(() => wrenDesign(extra));
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('"Book Three"');
    expect(res.body.error).toContain('move its folder out of the library');
    expect(res.body.error).not.toContain(workspaceRoot);
    expect(fetchMock.mock.calls.filter(([url]) => /design-voice|mint-variant/.test(String(url)))).toEqual([]);
  });

  it.each(['the single-design stream', 'the full-cast job'])('%s names the book too', async (way) => {
    start();
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    breakBook(bookDir('Book Three'), ['cast.json']);
    const res = await quietly(() =>
      way === 'the single-design stream'
        ? post('Book One', 'wren/design-voice/stream', {
            persona: 'a bright voice',
            sampleVoiceId: 'wren',
            modelKey: QWEN_KEY,
          })
        : post('Book One', 'design', {
            modelKey: QWEN_KEY,
            scope: 'variants',
            variantTasks: [{ characterId: 'wren', emotions: ['angry'] }],
          }),
    );
    expect(res.text).toContain('Book Three');
    expect(res.text).not.toContain(workspaceRoot);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('names a book with no readable title by its folder in the library', async () => {
    start();
    breakBook(bookDir('Book Three'));
    const res = await quietly(() => wrenDesign());
    expect(res.body.error).toContain(`"${AUTHOR}/${SERIES}/Book Three"`);
  });

  it('a broken book of another series blocks nothing', async () => {
    start();
    breakBook(elsewhere());
    expect((await quietly(() => wrenDesign())).status).toBe(200);
  });

  it('a standalone book is not blocked by another book', async () => {
    start();
    const state = join(bookDir('Book One'), '.audiobook', 'state.json');
    writeFileSync(
      state,
      JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), isStandalone: true }),
    );
    breakBook(bookDir('Book Three'));
    expect((await quietly(() => wrenDesign())).status).toBe(200);
  });

  it('a first variant in a standalone book is not refused for another book', async () => {
    start();
    const state = join(bookDir('Book One'), '.audiobook', 'state.json');
    writeFileSync(
      state,
      JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), isStandalone: true }),
    );
    breakBook(elsewhere());
    expect((await quietly(() => wrenDesign({ emotion: 'angry' }))).status).toBe(200);
  });

  /* #6665, plan 310 -- standalones share one folder: another one that reads with rows but no
     bookId is not a book of this book's series, so it refuses nothing. */
  describe('another book in the folder with rows and no id (#6665)', () => {
    /* Answers the damage to Book Two, for the caller to do when it wants it. */
    function linkedPair(isStandalone: boolean, damage: 'no state.json' | 'no bookId') {
      writePt(KEY, 'WREN-VOICE');
      const voice = { ttsEngine: 'qwen', voiceUuid: 'wren-uuid', overrideTtsVoices: { qwen: { name: KEY } } };
      writeBook('Book One', 1, [row('wren', { name: 'Wren', ...voice })]);
      writeBook('Book Two', 2, [
        row('wren-sparrow', {
          name: 'Wren Sparrow',
          ...voice,
          voiceState: 'reused',
          matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', bookTitle: 'Book One' },
        }),
      ]);
      const two = join(bookDir('Book Two'), '.audiobook', 'state.json');
      for (const file of [join(bookDir('Book One'), '.audiobook', 'state.json'), two]) {
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), isStandalone }));
      }
      const { bookId: _id, ...rest } = JSON.parse(readFileSync(two, 'utf8'));
      return () => (damage === 'no state.json' ? rmSync(two) : writeFileSync(two, JSON.stringify(rest)));
    }
    const write = async (way: 'a design' | 'a re-voice' | 'Keep', breakTwo: () => void) => {
      if (way !== 'Keep') {
        breakTwo();
        return wrenDesign(way === 'a re-voice' ? { moveOffUnreadable: true } : {});
      }
      const preview = await wrenDesign({ preview: true });
      expect(preview.status).toBe(200);
      breakTwo();
      return post('Book One', 'wren/promote-voice', {
        modelKey: QWEN_KEY,
        sampleVoiceId: 'wren',
        previewVoiceId: preview.body.voiceId,
      });
    };
    const cases = (['a design', 'a re-voice', 'Keep'] as const).flatMap((way) =>
      (['no state.json', 'no bookId'] as const).map((damage) => [way, damage] as const),
    );

    it.each(cases)('%s in a standalone is not refused for one with %s', async (way, damage) => {
      const breakTwo = linkedPair(true, damage);
      const res = await quietly(() => write(way, breakTwo));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    });

    it.each(cases.filter(([way]) => way !== 'a re-voice'))(
      '%s in a series book is refused beside one with %s',
      async (way, damage) => {
        const breakTwo = linkedPair(false, damage);
        const res = await quietly(() => write(way, breakTwo));
        expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
        expect(readPt(KEY)).toBe('WREN-VOICE');
      },
    );
  });

  /* A book that breaks during the render, past the clone gate (which reads the whole series and
     refuses on any broken book, as before #6429). What fails after the landing is not this rule. */
  it.each([
    ['a first variant overwrites nothing and is saved', false, 'STAGED-BY-SIDECAR'],
    ['a variant redesign overwrites a file and is refused', true, 'WREN-ANGRY'],
  ] as const)('%s', async (_name, had, bytes) => {
    start();
    if (had) writePt(`${KEY}__angry`, 'WREN-ANGRY');
    /* Its rows read and are on the voice; its series cannot be told. */
    writeBook('Book Three', 3, [designed('cousin', 'wren-uuid')]);
    fetchMock.mockImplementation(async () => {
      breakBook(bookDir('Book Three'), ['state.json']);
      return okAudio();
    });
    const res = await quietly(() => wrenDesign({ emotion: 'angry' }));
    if (!had) {
      expect(res.status).toBe(500);
      expect(res.body.error).toContain('Book Three" in this series could not be read');
      expect(res.body.error).not.toMatch(/Unexpected|JSON|not json/);
      expect(res.body.error).not.toContain(workspaceRoot);
    }
    expect(String(res.body.error).includes('could not be read, and it may use this voice')).toBe(had);
    expect(readPt(`${KEY}__angry`)).toBe(bytes);
  });

  /* #6702 -- the books that follow her are on the voice too, whoever it was recorded for. */
  const recorded: Record<string, () => Promise<unknown>> = {
    'an ordinary shared voice': async () => {},
    "a voice recorded as the row's own": async () => {
      const { recordSeparatedVoice } = await import('../workspace/separated-voices.js');
      await recordSeparatedVoice('wren-uuid', { bookId: bookId('Book One'), editEpoch: '' });
    },
    'a "Don\'t reuse" voice': async () => {
      const { recordSeparatedVoice } = await import('../workspace/separated-voices.js');
      await recordSeparatedVoice('wren-uuid');
    },
  };
  const panelWays: Record<string, () => Promise<{ text: string }>> = {
    'a design': () => wrenDesign(),
    'a redesigned mood': () => wrenDesign({ emotion: 'angry' }),
    'Design & compare': () => wrenDesign({ preview: true }),
    'the single-design stream': () =>
      post('Book One', 'wren/design-voice/stream', {
        persona: 'a bright voice',
        sampleVoiceId: 'wren',
        modelKey: QWEN_KEY,
      }),
    'the full-cast job': () =>
      post('Book One', 'design', { modelKey: QWEN_KEY, scope: 'bases', characterIds: ['wren'] }),
    Keep: async () => {
      const preview = await wrenDesign({ preview: true });
      expect(preview.status).toBe(200);
      breakBook(bookDir('Book Three'), ['cast.json']);
      return post('Book One', 'wren/promote-voice', {
        previewVoiceId: preview.body.voiceId,
        sampleVoiceId: 'wren',
        modelKey: QWEN_KEY,
      });
    },
  };
  it.each(Object.keys(recorded).flatMap((voice) => Object.keys(panelWays).map((way) => [voice, way] as const)))(
    '%s is refused in %s, and its file kept (#6702)',
    async (voice, way) => {
      start();
      writePt(`${KEY}__angry`, 'WREN-ANGRY');
      const linked = { matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', confidence: 1 } };
      writeBook('Book Three', 3, [designed('wren', 'wren-uuid', linked)]);
      await recorded[voice]();
      if (way !== 'Keep') breakBook(bookDir('Book Three'), ['cast.json']);
      const res = await quietly(panelWays[way]);
      expect(res.text).toContain('Book Three');
      expect(res.text).toContain('could not be read, and it may use this voice');
      expect(readPt(KEY)).toBe('WREN-VOICE');
      expect(readPt(`${KEY}__angry`)).toBe('WREN-ANGRY');
    },
  );

  it('the book she was separated from may be on her voice too, by a hand link: refused (#6702)', async () => {
    start();
    writePt('qwen-two-uuid', 'TWO-VOICE');
    writeBook('Book One', 1, [row('wren', { name: 'Wren' })]);
    writeBook('Book Two', 2, [
      designed('wren', 'two-uuid', { name: 'Wren', declinedVoiceFrom: [bookId('Book One')], declinedVoiceUuids: ['wren-uuid'] }),
    ]);
    const { recordSeparatedVoice } = await import('../workspace/separated-voices.js');
    await recordSeparatedVoice('two-uuid');
    const link = await post('Book One', 'link-prior', {
      sourceCharacterId: 'wren',
      targetBookId: bookId('Book Two'),
      targetCharacterId: 'wren',
    });
    expect([link.status, readRow('Book One', 'wren').voiceUuid]).toEqual([200, 'two-uuid']);
    breakBook(bookDir('Book One'), ['cast.json']);
    const res = await quietly(() =>
      post('Book Two', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' }),
    );
    expect(res.text).toContain('could not be read, and it may use this voice');
    expect(readPt('qwen-two-uuid')).toBe('TWO-VOICE');
  });

  it('a voice first designed in a book not confirmed yet can be designed again: nobody else was given it', async () => {
    start();
    writeBook('Book One', 1, [designed('wren', 'wren-uuid')]);
    writeBook('Book Two', 2, []);
    const state = join(bookDir('Book One'), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
    await recorded["a voice recorded as the row's own"]();
    breakBook(bookDir('Book Three'), ['cast.json']);
    const res = await quietly(() => wrenDesign());
    expect([res.status, res.body.voiceId]).toEqual([200, KEY]);
  });
});

/* #6601 -- the re-voice window asks a design to move off the key a broken book may be on, not to
   refuse. The broken book's voice file is never written. */
describe('a design from the re-voice window beside a broken book (#6601)', () => {
  const OLD = 'qwen-wren-uuid';
  let renders = 0;
  /* Each render writes its own bytes, so a file says which design it holds. */
  const numberedRenders = () => {
    renders = 0;
    fetchMock.mockImplementation(async (url: unknown, init?: { body?: string }) => {
      const staged = /design-voice/.test(String(url)) ? JSON.parse(init?.body ?? '{}').voiceId : undefined;
      if (staged) writePt(staged, `DESIGN-${++renders}`);
      return okAudio();
    });
  };
  const design = (extra: Row = {}) =>
    post('Book One', 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
      moveOffUnreadable: true,
      ...extra,
    });
  const approve = (name: string) =>
    post('Book One', 'wren/voice-override-linked', { confirmLastVoice: true, override: { engine: 'qwen', name } });
  const breakThree = (file: string) =>
    writeFileSync(join(bookDir('Book Three'), '.audiobook', file), '{ not json');
  const wrenIn = (t: string) => readRow(t, 'wren');
  const speaks = (t: string) => readPt(wrenIn(t).overrideTtsVoices.qwen.name);

  const wren = (extra: Row = {}) => row('wren', { name: 'Wren', ttsEngine: 'qwen', ...extra });
  const follows = () => ({ matchedFrom: { bookId: bookId('Book One'), characterId: 'wren' } });

  function series(one: Row, rest: Row = one) {
    writePt(OLD, 'WREN-VOICE');
    writeBook('Book One', 1, [one]);
    writeBook('Book Two', 2, [{ ...rest, ...follows() }]);
    writeBook('Book Three', 3, [{ ...rest, ...follows() }]);
  }
  const slotted = () => wren({ voiceUuid: 'wren-uuid', overrideTtsVoices: { qwen: { name: OLD } } });

  beforeEach(() => {
    numberedRenders();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const rowsOfOne: Array<[string, () => void]> = [
    ['a Re-design of a series voice', () => series(slotted())],
    ['a Propose after an earlier one left a file and no slot', () => series(wren({ voiceUuid: 'wren-uuid' }), slotted())],
    [
      'a Re-design of a row with a voice of its own and its followers',
      () => series({ ...slotted(), voiceId: 'wren', ownVoiceId: 'wren' }, { ...slotted(), voiceId: 'wren' }),
    ],
  ];

  describe.each(['cast.json', 'state.json'])('with a broken %s', (file) => {
    it.each(rowsOfOne)('%s is saved to another key, and Approve follows', async (_name, make) => {
      make();
      breakThree(file);
      const first = await design();
      expect(first.body.error).toBeUndefined();
      expect(first.status).toBe(200);
      expect(first.body.voiceId).not.toBe(OLD);
      expect(readPt(OLD)).toBe('WREN-VOICE');

      /* Regenerate. */
      const second = await design();
      expect(second.body.error).toBeUndefined();
      expect(readPt(second.body.voiceId)).toBe('DESIGN-2');
      expect(readPt(OLD)).toBe('WREN-VOICE');

      const res = await approve(second.body.voiceId);
      expect(res.body.failed).toEqual([]);
      expect(res.body.unreadableBooks).toEqual(['Book Three']);
      expect(speaks('Book One')).toBe('DESIGN-2');
      expect(speaks('Book Two')).toBe('DESIGN-2');
      expect(readPt(OLD)).toBe('WREN-VOICE');
    });

    it('a new character can be proposed, regenerated and approved', async () => {
      series(wren());
      rmSync(qwenVoicePtPath(OLD));
      breakThree(file);
      const first = await design();
      expect(first.body.error).toBeUndefined();
      const second = await design();
      expect(second.body.error).toBeUndefined();
      /* A book whose cast is broken may be on any key of the series, the first proposal's too. */
      if (file === 'cast.json') expect(readPt(first.body.voiceId)).toBe('DESIGN-1');

      const res = await approve(second.body.voiceId);
      expect(res.body.failed).toEqual([]);
      expect(speaks('Book One')).toBe('DESIGN-2');
      expect(speaks('Book Two')).toBe('DESIGN-2');
    });

    it('a row still on the never-designed key leaves its file alone', async () => {
      writePt('qwen-wren', 'LEGACY-VOICE');
      writeBook('Book One', 1, [wren()]);
      writeBook('Book Three', 3, [wren()]);
      breakThree(file);
      const res = await design();
      expect(res.body.error).toBeUndefined();
      expect(res.body.voiceId).not.toBe('qwen-wren');
      expect(readPt('qwen-wren')).toBe('LEGACY-VOICE');
      expect(readPt(res.body.voiceId)).toBe('DESIGN-1');
    });
  });

  it('a follower in this series moves with the row', async () => {
    series(slotted());
    breakThree('cast.json');
    const res = await design();
    expect(res.body.error).toBeUndefined();
    expect(wrenIn('Book Two').voiceUuid).toBe(wrenIn('Book One').voiceUuid);
    expect(wrenIn('Book Two').voiceUuid).not.toBe('wren-uuid');
  });

  it('never copies a cloned My voices entry to move off its key', async () => {
    await writeEntry({
      voiceUuid: 'lib-clone',
      name: 'Aunt Wren',
      provenance: 'cloned',
      tags: [],
      pinned: false,
      engines: { qwen: { status: 'ready' } },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      consent: {
        personName: 'Della',
        relationship: 'self',
        permittedUse: 'personal',
        attestedAt: new Date().toISOString(),
        attestedBy: 'Della',
      },
    });
    writePt('qwen-lib-clone', 'CLONE-VOICE');
    writeBook('Book One', 1, [designed('wren', 'lib-clone', { name: 'Wren' })]);
    writeBook('Book Three', 3, [wren()]);
    breakThree('cast.json');
    const res = await design();
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('cannot be copied');
    expect(wrenIn('Book One').voiceUuid).toBe('lib-clone');
    const voices = readdirSync(dirname(qwenVoicePtPath('qwen-lib-clone'))).filter((f) => f.endsWith('.pt'));
    expect(voices).toEqual(['qwen-lib-clone.pt']);
  });

  it('writes in place when every book reads', async () => {
    series(slotted());
    const res = await design();
    expect(res.body.voiceId).toBe(OLD);
    expect(readPt(OLD)).toBe('DESIGN-1');
  });

  it.each([
    ['a design from anywhere else', { moveOffUnreadable: undefined }],
    ['a variant', { emotion: 'angry' }],
    ['a preview', { preview: true }],
  ] as const)('%s is still refused', async (_name, extra) => {
    series(slotted());
    writePt(`${OLD}__angry`, 'WREN-ANGRY');
    breakThree('cast.json');
    const res = await design(extra);
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('"Book Three"');
    expect(renders).toBe(0);
  });

  it('a render that fails moves nothing', async () => {
    series(slotted());
    breakThree('cast.json');
    fetchMock.mockResolvedValue({ ok: false, status: 500, statusText: 'no', text: async () => 'no' });
    const res = await design();
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(wrenIn('Book One').voiceUuid).toBe('wren-uuid');
    expect(wrenIn('Book Two').voiceUuid).toBe('wren-uuid');
  });
});

describe('drift after a row is moved onto a copy (#6429)', () => {
  const chapters = [1, 2, 3].map((id) => ({ id, slug: `0${id}-ch`, title: `Chapter ${id}` }));
  const SPARROW = 'wren-sparrow';
  function renderedIn(voice: string, synthesizedAt = new Date().toISOString(), renderedAt?: string) {
    const state = join(bookDir('Book Two'), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), chapters }));
    const audio = join(bookDir('Book Two'), 'audio');
    mkdirSync(audio, { recursive: true });
    for (const c of chapters) {
      writeFileSync(join(audio, `${c.slug}.mp3`), 'MP3');
      writeFileSync(
        join(audio, `${c.slug}.segments.json`),
        JSON.stringify({
          chapterId: c.id,
          chapterTitle: c.title,
          durationSec: 1,
          synthesizedAt,
          segments: [{ characterId: SPARROW, baseVoiceName: voice, voiceName: voice }],
          characterSnapshots: {
            [SPARROW]: { voiceEngine: 'qwen', resolvedVoiceName: voice, renderedAt },
          },
        }),
      );
    }
  }
  const voiceEvents = async () => {
    const res = await request(app).get(`/api/books/${bookId('Book Two')}/revisions`);
    expect(res.status).toBe(200);
    return res.body.drift.filter((d: Row) => d.factor === 'voice' && d.characterId === SPARROW);
  };
  function start() {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    renderedIn(KEY);
  }
  const wrenDesign = (extra: Row = {}) =>
    post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...extra });
  const hers = (extra: Row = {}) =>
    post('Book Two', `${SPARROW}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: SPARROW,
      ...extra,
    });

  it('a design of Wren raises no event for her', async () => {
    start();
    expect((await wrenDesign()).status).toBe(200);
    expect(await voiceEvents()).toEqual([]);
  });

  it('a variant of her own raises no event for her base', async () => {
    start();
    expect((await hers({ emotion: 'angry' })).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(await voiceEvents()).toEqual([]);
  });

  it('a second move still raises none', async () => {
    start();
    const before = new Date().toISOString();
    expect((await wrenDesign()).status).toBe(200);
    const first = sparrowRow().voiceUuid;
    /* Given a borrowed link again, on a uuid another character now holds: she moves once more. */
    const again = { ...sparrowRow(), voiceId: 'wren', ownVoiceId: 'wren' };
    writeBook('Book Two', 2, [again]);
    writeBook('Book Three', 3, [designed('owl', first)]);
    renderedIn(KEY, before);
    expect((await hers({ emotion: 'angry' })).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe(first);
    expect(await voiceEvents()).toEqual([]);
  });

  it.each(['design', 'Keep'])('a later real %s of her is reported', async (way) => {
    start();
    expect((await wrenDesign()).status).toBe(200);
    if (way === 'Keep') {
      const preview = await hers({ preview: true });
      /* A manifest that cannot be moved leaves the committed one, with its copy record. */
      writeFileSync(qwenVoicePtPath(preview.body.voiceId).replace(/\.pt$/, '.json'), '{}');
      renameFault.suffix = `${preview.body.voiceId}.json`;
      const kept = await post('Book Two', `${SPARROW}/promote-voice`, {
        previewVoiceId: preview.body.voiceId,
        sampleVoiceId: SPARROW,
        modelKey: QWEN_KEY,
      });
      renameFault.suffix = '';
      expect(kept.status).toBe(200);
    } else {
      expect((await hers()).status).toBe(200);
    }
    expect(await voiceEvents()).toHaveLength(3);
  });

  /* A render job reads the cast once, so a chapter still rendering while Wren was redesigned
     carries the old key for audio made with the new voice. */
  it('a chapter finished after the copy, under the old key, is reported', async () => {
    start();
    expect((await wrenDesign()).status).toBe(200);
    /* A full render records its time as `renderedAt` (since v1.15.0), and that is what the
       check reads: `synthesizedAt` alone also moves on a partial write. */
    const later = new Date(Date.now() + 60_000).toISOString();
    renderedIn(KEY, later, later);
    expect(await voiceEvents()).toHaveLength(3);
  });

  it('a copy recorded with no time hides the old key as before', async () => {
    start();
    expect((await wrenDesign()).status).toBe(200);
    const path = qwenVoicePtPath(`qwen-${sparrowRow().voiceUuid}`).replace(/\.pt$/, '.json');
    const { copiedAt: _gone, ...record } = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify(record));
    renderedIn(KEY, new Date(Date.now() + 60_000).toISOString());
    expect(await voiceEvents()).toEqual([]);
  });

  it('a voice the user chose instead is reported', async () => {
    start();
    expect((await wrenDesign()).status).toBe(200);
    const chosen = await post('Book Two', `${SPARROW}/copy-voice`, {
      sourceBookId: bookId('Book Two'),
      sourceCharacterId: 'bob',
      replace: true,
    });
    expect(chosen.status).toBe(200);
    expect(await voiceEvents()).toHaveLength(3);
  });
});

/* A "Don't reuse" mark on a match that has nothing to do with the voice in question. */

/* #6795, #6836 -- a holder the scan knows about but cannot read as a live row still counts: a book
   of the series with no cast.json, and a book that waits to be analysed again. */
describe('a voice held in a book with a lost or waiting cast (#6795, #6836)', () => {
  const SPARROW = 'wren-sparrow';
  type Route = 'design' | 'Keep';
  const ROUTES: Route[] = ['design', 'Keep'];
  const patchSparrow = (extra: Row) =>
    writeFileSync(
      join(bookDir('Book Two'), '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: readRows('Book Two').map((r) => (r.id === SPARROW ? { ...r, ...extra } : r)),
      }),
    );
  /* As a re-parse leaves a book: no cast.json, its rows in the reuse carryover. */
  async function reparse(t: string) {
    const { castReuseCarryoverJsonPath } = await import('../workspace/paths.js');
    renameSync(join(bookDir(t), '.audiobook', 'cast.json'), castReuseCarryoverJsonPath(bookDir(t)));
    stateOf(t, { castConfirmed: false });
  }
  async function analyseAgain(t: string) {
    const { castReuseCarryoverJsonPath } = await import('../workspace/paths.js');
    renameSync(castReuseCarryoverJsonPath(bookDir(t)), join(bookDir(t), '.audiobook', 'cast.json'));
  }
  /** Design the row in Book Two, or Keep a preview of it; `damage` happens before that request. */
  async function write(route: Route, damage: () => unknown = () => {}) {
    const own = (path: string, body: Row) =>
      post('Book Two', `${SPARROW}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: SPARROW, ...body });
    if (route === 'design') {
      await damage();
      return own('design-voice', {});
    }
    const preview = await own('design-voice', { preview: true });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    await damage();
    return own('promote-voice', { previewVoiceId: preview.body.voiceId });
  }
  const marked = () => world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
  const shared = () => world({ linked: false, mark: 'sharedVoiceId', slot: true, here: false });

  /* #6735 -- the old carryover of a book re-parsed once holds her row as it was before her voice. */
  const oldCarryover = () =>
    writeFileSync(
      join(bookDir('Book One'), '.audiobook', 'cast-reuse-carryover.json'),
      JSON.stringify({ characters: [{ id: 'wren', name: 'Wren' }] }),
    );

  it.each(
    ROUTES.flatMap((route) => [[route, 'no carryover'] as const, [route, 'an old carryover'] as const]),
  )('%s of a marked row while the owner cast.json, beside %s, is hidden until after the scan', async (route, beside) => {
    marked();
    if (beside === 'an old carryover') oldCarryover();
    await write(route, () => {
      Object.assign(hide, { file: join('Book One', '.audiobook', 'cast.json'), looks: 1e9 });
      /* Keep's move off her own group reads the library once before the scan in question. */
      let scans = route === 'Keep' ? 2 : 1;
      const lift = async () => {
        if (--scans) forkHook.at = 'scanVoiceHolders';
        else hide.file = '';
      };
      Object.assign(forkHook, { at: 'scanVoiceHolders', run: lift });
    });
    expect(forkHook.at).toBe(''); // every scan under the hide ran
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  /* #6735 -- the plan saw the other book; its file is hidden when it is her turn to move. */
  const wrenWrites = async (route: Route, arm: () => void) => {
    const own = (path: string, body: Row) =>
      post('Book One', `wren/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...body });
    const preview = route === 'Keep' ? await own('design-voice', { preview: true }) : undefined;
    arm();
    return preview ? own('promote-voice', { previewVoiceId: preview.body.voiceId }) : own('design-voice', {});
  };
  const refusedForBookTwo = (res: { status: number; body: Row }) => {
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toMatch(/"Book Two" could not be read/);
  };

  it.each(ROUTES.flatMap((route) => ['groupRootRow', 'writeMembers'].map((from) => [route, from] as const)))(
    '%s is refused when the cast.json beside an old carryover is hidden while another character moves (%s)',
    async (route, from) => {
      marked();
      const carryover = join(bookDir('Book Two'), '.audiobook', 'cast-reuse-carryover.json');
      const old = JSON.stringify({ characters: [{ id: SPARROW, name: 'Wren Sparrow' }] });
      writeFileSync(carryover, old);
      const before = readRows('Book Two');
      const res = await wrenWrites(route, () =>
        Object.assign(hide, { file: join('Book Two', '.audiobook', 'cast.json'), from, looks: 1e9 }),
      );
      refusedForBookTwo(res);
      expect(readRows('Book Two')).toEqual(before);
      expect(readFileSync(carryover, 'utf8')).toBe(old);
    },
  );

  it.each(
    ROUTES.flatMap((route) =>
      ['groupRootRow', 'writeMembers'].flatMap((from) => ['cast.json', 'state.json and cast.json', 'both, of a Kindle book with an old carryover'].map((files) => [route, from, files] as const)),
    ),
  )('%s is refused when a book of another series is hidden while its character moves (%s, %s)', async (route, from, files) => {
    marked();
    stateOf('Book Two', { series: 'Another Series' });
    if (files.startsWith('both')) {
      renameSync(join(bookDir('Book Two'), 'manuscript.txt'), join(bookDir('Book Two'), 'manuscript.mobi'));
      writeFileSync(
        join(bookDir('Book Two'), '.audiobook', 'cast-reuse-carryover.json'),
        JSON.stringify({ characters: [{ id: SPARROW, name: 'Wren Sparrow' }] }),
      );
    }
    const res = await wrenWrites(route, () => {
      const cast = join(bookDir('Book Two'), '.audiobook', 'cast.json');
      const state = join(bookDir('Book Two'), '.audiobook', 'state.json');
      const gone = files === 'cast.json' ? [cast] : [cast, state];
      const run = () => gone.filter((f) => existsSync(f)).forEach((f) => renameSync(f, `${f}.away`));
      Object.assign(hide, { file: join('Book Two', '.audiobook', 'cast.json'), from, looks: 1, run });
    });
    hide.run = undefined;
    for (const f of ['cast.json', 'state.json'].map((n) => join(bookDir('Book Two'), '.audiobook', n)))
      if (existsSync(`${f}.away`)) renameSync(`${f}.away`, f);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toMatch(/Book Two" could not be read/);
  });

  it.each(ROUTES)('%s is refused when the waiting file of a book is hidden before its character moves', async (route) => {
    marked();
    await reparse('Book Two');
    const path = join(bookDir('Book Two'), '.audiobook', 'cast-reuse-carryover.json');
    /* The scan her move is planned from: Keep looks at the library once more before it. */
    let scans = route === 'Keep' ? 3 : 2;
    const run = async () => {
      if (--scans) forkHook.at = 'scanVoiceHolders';
      else renameSync(path, `${path}.hidden`);
    };
    const res = await wrenWrites(route, () => Object.assign(forkHook, { at: 'scanVoiceHolders', run }));
    renameSync(`${path}.hidden`, path);
    refusedForBookTwo(res);
  });

  it.each(ROUTES)('%s of a marked row while the owner cast.json is hidden beside an old carryover', async (route) => {
    marked();
    const res = await write(route, () => {
      oldCarryover();
      noCast('Book One');
    });
    /* A design first gives her a voice of her own; a Keep has nowhere else to go. */
    if (route === 'Keep') expect(res.body.error).toMatch(/"Book One" could not be read/);
    else expect(readRow('Book Two', SPARROW).voiceUuid).not.toBe('wren-uuid');
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it.each(ROUTES)('%s of a linked row in an unconfirmed book while Book One has no cast', async (route) => {
    shared();
    patchSparrow({
      matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', bookTitle: 'Book One' },
    });
    stateOf('Book Two', { castConfirmed: false });
    const before = readRows('Book Two');
    const res = await write(route, () => noCast('Book One'));
    expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readRows('Book Two')).toEqual(before);
  });

  it.each(ROUTES)('%s of a marked row leaves a waiting book its voice', async (route) => {
    marked();
    const res = await write(route, () => reparse('Book One'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readRow('Book Two', SPARROW).voiceUuid).not.toBe('wren-uuid');
    await analyseAgain('Book One');
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it.each(ROUTES)('%s in an unconfirmed book leaves a waiting book its voice', async (route) => {
    shared();
    stateOf('Book Two', { castConfirmed: false });
    const res = await write(route, () => reparse('Book One'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readRow('Book Two', SPARROW).voiceUuid).not.toBe('wren-uuid');
    await analyseAgain('Book One');
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it.each(ROUTES)('%s in an unconfirmed book leaves a waiting follower of hers its voice', async (route) => {
    shared();
    rmSync(bookDir('Book One'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    writeBook('Book Three', 3, [
      designed(SPARROW, 'wren-uuid', {
        matchedFrom: { bookId: bookId('Book Two'), characterId: SPARROW, bookTitle: 'Book Two' },
      }),
    ]);
    stateOf('Book Two', { castConfirmed: false });
    const res = await write(route, () => reparse('Book Three'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it("Don't reuse separates her from a voice only a waiting book holds", async () => {
    world({ linked: true, mark: 'sharedVoiceId', slot: true, here: false });
    await reparse('Book One');
    const res = await post('Book Two', `${SPARROW}/decline-voice-link`, {
      fromBookId: bookId('Book Zero'),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readRow('Book Two', SPARROW).voiceUuid).not.toBe('wren-uuid');
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it.each([
    ['a waiting book she declined', 'Book One', []],
    ['the voice she declined, which a waiting book holds', 'Book Zero', ['wren-uuid']],
  ])('a design of a row declined against %s separates her first', async (_what, from, uuids) => {
    shared();
    patchSparrow({ declinedVoiceFrom: [bookId(from)], declinedVoiceUuids: uuids });
    const res = await write('design', () => reparse('Book One'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readRow('Book Two', SPARROW).voiceUuid).not.toBe('wren-uuid');
  });

  /* A row on a voice of her own is neither refused nor moved by books that are none of her concern. */
  const HARMLESS: Record<string, () => unknown> = {
    'a waiting book on other voices': () => reparse('Book One'),
    'an unconfirmed book with no cast.json': () => {
      noCast('Book One');
      stateOf('Book One', { castConfirmed: false });
    },
    'a lost cast in another series': unanalysed,
  };
  it.each(
    ROUTES.flatMap((route) =>
      Object.keys(HARMLESS).flatMap((what) =>
        [true, false].map((confirmed) => [route, what, confirmed] as const),
      ),
    ),
  )('%s still writes in place beside %s (confirmed: %s)', async (route, what, confirmed) => {
    if (confirmed) marked();
    else shared();
    writePt('qwen-solo-uuid', 'SOLO-VOICE');
    patchSparrow({ voiceUuid: 'solo-uuid', overrideTtsVoices: { qwen: { name: 'qwen-solo-uuid' } } });
    if (!confirmed) stateOf('Book Two', { castConfirmed: false });
    const res = await write(route, HARMLESS[what]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readRow('Book Two', SPARROW).voiceUuid).toBe('solo-uuid');
    expect(readPt('qwen-solo-uuid')).toBe('STAGED-BY-SIDECAR');
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });
});

/* #6795 -- a book's state.json and cast.json hidden together, and a follower in a standalone
   whose state.json is hidden. */
describe('a book whose files are hidden together (#6795)', () => {
  const SPARROW = 'wren-sparrow';
  const ROUTES = ['design', 'Keep'] as const;
  const edit = (t: string, extra: Row) => {
    const file = join(bookDir(t), '.audiobook', 'state.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...extra }));
  };
  /* Wren in Book One; Book Two has a row with a voice of its own on the same file. */
  function shared() {
    writePt(KEY, 'WREN-VOICE');
    writeBook('Book One', 1, [designed('wren', 'wren-uuid', { name: 'Wren', aliases: ['Wren Sparrow'] })]);
    writeBook('Book Two', 2, [
      designed(SPARROW, 'wren-uuid', { name: 'Wren Sparrow', voiceId: 'wren', ownVoiceId: 'wren' }),
    ]);
  }
  /* Design Wren, or Keep a preview of her, with `files` missing from the scan to after the write. */
  async function write(route: (typeof ROUTES)[number], files?: RegExp) {
    const own = (path: string, body: Row) =>
      post('Book One', `wren/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...body });
    const preview = route === 'Keep' ? await own('design-voice', { preview: true }) : undefined;
    if (preview) expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const now = hide.now;
    if (files) hide.now = (path: string) => files.test(path);
    try {
      return preview
        ? await own('promote-voice', { previewVoiceId: preview.body.voiceId })
        : await own('design-voice', {});
    } finally {
      hide.now = now;
    }
  }

  const PROOFS: Record<string, [string, string]> = {
    'its edited manuscript': ['.audiobook', 'manuscript-edits.json'],
    'its retired ids': ['.audiobook', 'cast-id-history.json'],
    "a chapter's segments": ['audio', '01-one.segments.json'],
    'an old carryover': ['.audiobook', 'cast-reuse-carryover.json'],
  };
  it.each(ROUTES.flatMap((route) => Object.keys(PROOFS).map((proof) => [route, proof] as const)))(
    '%s is refused while state.json and cast.json are both hidden in a book with %s',
    async (route, proof) => {
      shared();
      rmSync(join(bookDir('Book Two'), '.audiobook', 'manuscript-edits.json'));
      const [folder, file] = PROOFS[proof];
      mkdirSync(join(bookDir('Book Two'), folder), { recursive: true });
      writeFileSync(join(bookDir('Book Two'), folder, file), '{"characters":[]}');
      const before = readRows('Book Two');
      const res = await write(route, /Book Two[\\/]\.audiobook[\\/](state|cast)\.json$/);
      expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
      expect(res.body.error).toMatch(/Book Two" could not be read/);
      expect(readPt(KEY)).toBe('WREN-VOICE');
      expect(readRows('Book Two')).toEqual(before);
    },
  );

  /* In the order import.ts writes a new book, up to its state.json. */
  const NEVER_WRITTEN: Record<string, (dir: string) => void> = {
    'an empty folder': (dir) => mkdirSync(dir, { recursive: true }),
    'a book an import has just begun to write': (dir) => {
      mkdirSync(join(dir, '.audiobook'), { recursive: true });
      mkdirSync(join(dir, 'audio'), { recursive: true });
      writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
      writeFileSync(join(dir, '.audiobook', 'cover.jpg'), 'jpeg');
    },
    'a book imported and never analysed': () => {
      writeBook('Book Five', 5, []);
      rmSync(join(bookDir('Book Five'), '.audiobook', 'cast.json'));
      edit('Book Five', { castConfirmed: false });
    },
    'the folders a delete could not remove': (dir) => {
      mkdirSync(join(dir, '.audiobook'), { recursive: true });
      mkdirSync(join(dir, 'audio'), { recursive: true });
    },
    ...Object.fromEntries(
      Object.entries(PROOFS).map(([what, [folder, file]]) => [
        `a deleted book of which only ${what} is left`,
        (dir: string) => {
          mkdirSync(join(dir, folder), { recursive: true });
          writeFileSync(join(dir, folder, file), '{"characters":[]}');
        },
      ]),
    ),
    /* #6735 -- confirmed, yet with no cast: a backup made before 1.19.0 left it out. */
    ...Object.fromEntries(
      ['this series', 'another series'].map((where) => [
        `a book of ${where} from an old backup`,
        (dir: string) => {
          writeBook('Book Five', 5, []);
          rmSync(join(dir, '.audiobook', 'cast.json'));
          rmSync(join(dir, '.audiobook', 'manuscript-edits.json'));
          mkdirSync(join(dir, 'audio'), { recursive: true });
          writeFileSync(join(dir, 'audio', '01-one.segments.json'), '{}');
          if (where !== 'this series') edit('Book Five', { series: 'Another Series' });
        },
      ]),
    ),
  };
  it.each(ROUTES.flatMap((route) => Object.keys(NEVER_WRITTEN).map((what) => [route, what] as const)))(
    '%s is not refused beside %s',
    async (route, what) => {
      writePt(KEY, 'WREN-VOICE');
      writeBook('Book One', 1, [designed('wren', 'wren-uuid', { name: 'Wren' })]);
      NEVER_WRITTEN[what](bookDir('Book Five'));
      const res = await write(route);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(readRow('Book One', 'wren').voiceUuid).toBe('wren-uuid');
      expect(readPt(KEY)).toBe('STAGED-BY-SIDECAR');
    },
  );

  it.each(Object.keys(NEVER_WRITTEN))('"Don\'t reuse" is not refused beside %s', async (what) => {
    shared();
    NEVER_WRITTEN[what](bookDir('Book Five'));
    const res = await post('Book Two', `${SPARROW}/decline-voice-link`, { fromBookId: bookId('Book One') });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readRow('Book Two', SPARROW).voiceUuid).not.toBe('wren-uuid');
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  /* A folder with no state.json and no cast.json, of which `file` shows it was analysed. */
  const FOLDERS = {
    'the same series': [AUTHOR, SERIES],
    'another series': [AUTHOR, 'Another Series'],
    'another author': ['Oren Vale', 'Standalones'],
  } as const;
  function strip(where: keyof typeof FOLDERS, file = 'manuscript.txt') {
    const dir = join(workspaceRoot, 'books', ...FOLDERS[where], 'Far Book');
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(join(dir, file), 'placeholder');
    writeFileSync(join(dir, '.audiobook', 'manuscript-edits.json'), '{}');
    return `${FOLDERS[where].join('/')}/Far Book`;
  }
  const WAYS = [...ROUTES, "Don't reuse"] as const;
  const act = (way: (typeof WAYS)[number]) =>
    way === "Don't reuse"
      ? post('Book Two', `${SPARROW}/decline-voice-link`, { fromBookId: bookId('Book One') })
      : write(way);

  it.each(WAYS)('%s names the book of the same series whose files are hidden', async (way) => {
    shared();
    const book = strip('the same series');
    const res = await act(way);
    expect(res.status).toBe(500);
    expect(res.body.error).toContain(`: the book "${book}" could not be read`);
    expect(readRow('Book Two', SPARROW).voiceUuid).toBe('wren-uuid');
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  /* #7030 -- the library lists a Kindle book, so it counts as an EPUB does. */
  it.each(WAYS)('%s names such a Kindle book of the same series', async (way) => {
    shared();
    const book = strip('the same series', 'manuscript.mobi');
    const res = await act(way);
    expect(res.status).toBe(500);
    expect(res.body.error).toContain(`: the book "${book}" could not be read`);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  /* Nobody can tell it from a book lost for good, which would stop voice work in every series. */
  it.each(WAYS.flatMap((way) => (['another series', 'another author'] as const).map((where) => [way, where] as const)))(
    '%s is not stopped by such a book of %s',
    async (way, where) => {
      shared();
      strip(where);
      const res = await act(way);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(ptOf(readRow('Book Two', SPARROW))).toBe('WREN-VOICE');
    },
  );

  it.each(WAYS)('%s in a standalone is not stopped by such a book in the folder of the standalones', async (way) => {
    shared();
    for (const t of ['Book One', 'Book Two']) edit(t, { isStandalone: true });
    strip('the same series');
    const res = await act(way);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(ptOf(readRow('Book Two', SPARROW))).toBe('WREN-VOICE');
  });

  /* The voices such a book still shows, in its carryover, count wherever it is. */
  const elsewhere = () => {
    edit('Book Two', { series: 'Another Series' });
    const dir = join(workspaceRoot, 'books', AUTHOR, 'Another Series', 'Book Two');
    mkdirSync(dirname(dir), { recursive: true });
    renameSync(bookDir('Book Two'), dir);
    return dir;
  };
  const besideStandalone = () => {
    for (const t of ['Book One', 'Book Two']) edit(t, { isStandalone: true });
    return bookDir('Book Two');
  };
  it.each([
    ['a waiting book of another series', elsewhere, true, /Book Two[\\/]\.audiobook[\\/]state\.json$/],
    ['a waiting standalone beside a standalone', besideStandalone, true, /Book Two[\\/]\.audiobook[\\/]state\.json$/],
    ['a confirmed book of another series with a current carryover', elsewhere, false, /Book Two[\\/]\.audiobook[\\/](state|cast)\.json$/],
  ] as const)('Keep is refused while the files of %s are hidden', async (_what, place, waiting, files) => {
    shared();
    if (waiting) edit('Book Two', { castConfirmed: false });
    const dir = place();
    const cast = join(dir, '.audiobook', 'cast.json');
    const carryover = join(dir, '.audiobook', 'cast-reuse-carryover.json');
    const rows = readFileSync(cast, 'utf8');
    writeFileSync(carryover, rows);
    if (waiting) rmSync(cast);
    const res = await write('Keep', files);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toMatch(/Book Two" has no book id, so the character in it that uses this voice cannot be kept apart/);
    expect(readFileSync(carryover, 'utf8')).toBe(rows);
  });

  /* The library lists no folder by these alone, so nobody could delete it there. */
  it.each(WAYS)('%s is not stopped by such a folder with only a manuscript.txt.bak', async (way) => {
    shared();
    strip('the same series', 'manuscript.txt.bak');
    const res = await act(way);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  /* The refusal says: re-parse; if that is not possible, delete in the library, or move the folder. */
  const DAMAGE: Record<string, [number, (audiobook: string) => void]> = {
    'a damaged cast.json': [200, (a) => writeFileSync(join(a, 'cast.json'), '{ no')],
    'a cast.json that is gone': [200, (a) => rmSync(join(a, 'cast.json'))],
    'a damaged state.json': [404, (a) => writeFileSync(join(a, 'state.json'), '{ no')],
    'neither state.json nor cast.json': [404, (a) => ['state.json', 'cast.json'].forEach((f) => rmSync(join(a, f)))],
  };
  it.each(
    Object.keys(DAMAGE).flatMap((what) => (['re-parse', 'delete', 'move'] as const).map((way) => [what, way] as const)),
  )('a design refused over a book with %s: what the refusal says to do works (%s)', async (what, way) => {
    shared();
    const dir = bookDir('Book Two');
    const [reparsed, damage] = DAMAGE[what];
    damage(join(dir, '.audiobook'));
    const refused = await write('design');
    expect(refused.status, JSON.stringify(refused.body)).toBe(500);
    expect(refused.body.error).toMatch(
      /If you see this again, re-parse that book\. If it cannot be re-parsed, delete it in the library, or move its folder out of the library\.$/,
    );
    if (way === 're-parse') {
      const res = await request(app).post(`/api/books/${bookId('Book Two')}/reparse`);
      expect(res.status, JSON.stringify(res.body)).toBe(reparsed);
      if (reparsed !== 200) return;
    } else if (way === 'delete') {
      const { scanLibrary } = await import('../workspace/scan.js');
      const listed = (await scanLibrary()).authors.flatMap((a) => a.series.flatMap((s) => s.books));
      const found = listed.find((b) => b.bookId === bookId('Book Two'));
      expect(found).toBeDefined();
      const folder = `${AUTHOR}/${SERIES}/Book Two`;
      const query = reparsed === 200 ? {} : { idFromFolder: '1', folder };
      const res = await request(app).delete(`/api/books/${found!.bookId}`).query(query);
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      expect(existsSync(dir)).toBe(false);
    } else renameSync(dir, join(workspaceRoot, 'moved-out'));
    try {
      const res = await write('design');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    } finally {
      rmSync(join(workspaceRoot, 'moved-out'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  /* #6735 -- state.json reads and says confirmed; cast.json is not found, the lines are gone. Each
     of these alone tells the book from one of an old backup. */
  const LEFT: Record<string, () => void> = {
    'its retired ids': () => audiobookFile('cast-id-history.json', '{"schema":1,"supersededBy":{}}'),
    'the carryover of a re-parse': () => audiobookFile('cast-reuse-carryover.json', '{"characters":[]}'),
    'damaged lines': () => audiobookFile('manuscript-edits.json', '{ no'),
  };
  const audiobookFile = (name: string, text: string) =>
    writeFileSync(join(bookDir('Book Two'), '.audiobook', name), text);
  it.each(ROUTES.flatMap((route) => Object.keys(LEFT).map((left) => [route, left] as const)))(
    '%s is refused while the cast.json of a confirmed book with only %s is hidden (#6735)',
    async (route, left) => {
      shared();
      rmSync(join(bookDir('Book Two'), '.audiobook', 'manuscript-edits.json'));
      LEFT[left]();
      const res = await write(route, /Book Two[\\/]\.audiobook[\\/]cast\.json$/);
      expect(res.body.error).toMatch(/"Book Two" could not be read/);
      expect(readPt(KEY)).toBe('WREN-VOICE');
    },
  );

  it.each(ROUTES)('%s is refused when the cast.json with nothing beside it is back after the scan missed it (#6735)', async (route) => {
    shared();
    rmSync(join(bookDir('Book Two'), '.audiobook', 'manuscript-edits.json'));
    Object.assign(hide, { file: join('Book Two', '.audiobook', 'cast.json'), from: 'readOtherBookRows', looks: 1e9 });
    const res = await write(route);
    expect(res.body.error).toMatch(/"Book Two" could not be read/);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  /* #6735 -- a voice picked from the page of a book with no cast.json. */
  it.each([
    ['is saved from a book of an old backup', 204, ''],
    ['is refused from a book whose cast.json is hidden', 500, 'cast.json'],
    ['is refused from one whose lines are missing for one look too', 500, 'manuscript-edits.json'],
  ] as const)('a new voice for the series %s', async (_what, status, hidden) => {
    shared();
    writeBook('Book Three', 3, [row('wren', { name: 'Wren' })]);
    const audiobook = join(bookDir('Book One'), '.audiobook');
    if (hidden !== 'cast.json') rmSync(join(audiobook, 'cast.json'));
    if (!hidden) rmSync(join(audiobook, 'manuscript-edits.json'));
    else if (hidden === 'cast.json') Object.assign(hide, { file: join('Book One', '.audiobook', hidden), looks: 1e9 });
    else Object.assign(hide, { file: join('Book One', '.audiobook', hidden), from: 'castLeftProof', looks: 1 });
    const res = await request(app)
      .put('/api/voices/wren/override')
      .send({ confirmLastVoice: true, override: { engine: 'kokoro', name: 'af_heart' }, scope: 'series', bookId: bookId('Book One') });
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    if (status === 500) expect(res.body.error).toBe('This book could not be read right now; try again.');
    expect(readRow('Book Three', 'wren').overrideTtsVoices?.kokoro?.name).toBe(status === 204 ? 'af_heart' : undefined);
  });

  /* Standalones: Book Three follows the row in Book Two, which leaves Wren's file before she is
     written. Without its id that follower cannot go along. */
  function standalones() {
    shared();
    writeBook('Book Three', 3, [
      designed(SPARROW, 'wren-uuid', {
        name: 'Wren Sparrow',
        voiceId: 'wren',
        matchedFrom: { bookId: bookId('Book Two'), characterId: SPARROW, bookTitle: 'Book Two' },
      }),
    ]);
    for (const t of ['Book One', 'Book Two', 'Book Three']) edit(t, { isStandalone: true });
  }
  const voiceOf = (t: string) => ptOf(readRow(t, SPARROW));

  it.each(ROUTES)('%s in a standalone is refused while a follower’s state.json is hidden', async (route) => {
    standalones();
    const before = readRows('Book Three');
    const res = await write(route, /Book Three[\\/]\.audiobook[\\/]state\.json$/);
    expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
    expect(voiceOf('Book Three')).toBe('WREN-VOICE');
    expect(readRows('Book Three')).toEqual(before);
  });

  it.each(ROUTES)('%s in a standalone moves that follower with nothing hidden', async (route) => {
    standalones();
    const res = await write(route);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(voiceOf('Book Two')).toBe('WREN-VOICE');
    expect(voiceOf('Book Three')).toBe('WREN-VOICE');
  });
});

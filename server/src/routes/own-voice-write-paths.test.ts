/* #6429, #6665 -- own-voice write paths: groups with "Don't reuse" marks and unconfirmed books,
   series writes from a borrowing row, and the writer's own cast.json hidden from each look.
   New cases for these three subjects go here. This file is already the slowest of the set, so a
   new subject goes to one of the others:
     own-voice-shared-voice-mark.test.ts  write paths over a shared-voice mark, alias edits
     own-voice-design-moves.test.ts       which row a design moves, overlapping requests
     own-voice-groups-and-books.test.ts   hidden or unreadable books, My voices, groups, drift
   Shared mocks and fixtures: __test-helpers__/own-voice-write-paths.ts. */
import {
  lockFault,
  statFault,
  castFault,
  entryFault,
  AUTHOR,
  QWEN_KEY,
  KEY,
  LEGITIMATE,
  app,
  workspaceRoot,
  writeEntry,
  qwenVoicePtPath,
  mintVoiceCopy,
  readCopyRecord,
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
  designed,
  world,
  libraryEntry,
  libSlot,
  ptOf,
  hide,
  clearFault,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import request from 'supertest';

setupOwnVoiceApp();

describe('a group, unrelated "Don\'t reuse" marks and an unconfirmed book (#6429)', () => {
  const angry = { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } };
  const SPARROW = 'wren-sparrow';
  const group = () => ['Book Two', 'Book Three', 'Book Four'].map((t) => readRow(t, SPARROW));
  type Who = 'Wren' | 'Two' | 'Three' | 'Four';
  interface Case {
    here: boolean;
    confirmed: boolean;
    marks: Who[];
    by: Who;
  }
  const at = (who: Who, here: boolean): [string, string] =>
    who === 'Wren' ? [here ? 'Book Two' : 'Book One', 'wren'] : [`Book ${who}`, SPARROW];

  function patch(t: string, id: string, extra: Row) {
    writeFileSync(
      join(bookDir(t), '.audiobook', 'cast.json'),
      JSON.stringify({ characters: readRows(t).map((r) => (r.id === id ? { ...r, ...extra } : r)) }),
    );
  }
  async function follow(from: string, to: string) {
    const res = await post(from, 'link-prior', {
      sourceCharacterId: SPARROW,
      targetBookId: bookId(to),
      targetCharacterId: SPARROW,
    });
    expect(res.status).toBe(200);
    patch(from, SPARROW, { matchedFrom: res.body.matchedFrom });
  }
  /** Wren, Sparrow (her own mark) in Book Two, and a chain of two followers. */
  async function start({ here, confirmed, marks, by }: Case) {
    world(
      { linked: false, mark: 'ownVoiceId', slot: true, here },
      { overrideTtsVoices: angry },
    );
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    writeBook('Book Three', 3, [row(SPARROW, { name: 'Wren Sparrow' })]);
    writeBook('Book Four', 4, [row(SPARROW, { name: 'Wren Sparrow' })]);
    await follow('Book Three', 'Book Two');
    await follow('Book Four', 'Book Three');
    for (const who of marks) {
      const [t, id] = at(who, here);
      patch(t, id, { declinedVoiceFrom: [bookId('Book Zero')] });
    }
    if (!confirmed) {
      const state = join(bookDir(at(by, here)[0]), '.audiobook', 'state.json');
      writeFileSync(
        state,
        JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }),
      );
    }
    for (const r of group()) expect(r.voiceUuid).toBe('wren-uuid');
  }

  const routes: Record<string, (t: string, id: string) => Promise<unknown>> = {
    'the JSON design': async (t, id) =>
      expect(
        (await post(t, `${id}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: id })).status,
      ).toBe(200),
    'the stream': async (t, id) =>
      expect(
        (
          await post(t, `${id}/design-voice/stream`, {
            persona: 'a bright voice',
            sampleVoiceId: id,
            modelKey: QWEN_KEY,
          })
        ).text,
      ).toContain('"designed"'),
    Keep: async (t, id) => {
      const preview = await post(t, `${id}/design-voice`, {
        modelKey: QWEN_KEY,
        sampleVoiceId: id,
        preview: true,
      });
      expect(preview.status).toBe(200);
      const kept = await post(t, `${id}/promote-voice`, {
        previewVoiceId: preview.body.voiceId,
        sampleVoiceId: id,
        modelKey: QWEN_KEY,
      });
      expect(kept.status).toBe(200);
    },
    'a variant': async (t, id) =>
      expect(
        (
          await post(t, `${id}/design-voice`, {
            modelKey: QWEN_KEY,
            sampleVoiceId: id,
            emotion: 'angry',
          })
        ).status,
      ).toBe(200),
    'the full-cast job': async (t, id) => {
      const res = await post(t, 'design', {
        modelKey: QWEN_KEY,
        scope: 'variants',
        /* Not 'angry': the job skips a mood the row already has. */
        variantTasks: [{ characterId: id, emotions: ['sad'] }],
      });
      expect(res.text).not.toContain('"character_failed"');
    },
  };
  const marks: Who[][] = [[], ['Wren'], ['Two'], ['Three'], ['Wren', 'Two', 'Three', 'Four']];
  const cases: Array<Case & { route: string; label: string }> = [];
  for (const route of Object.keys(routes))
    for (const by of ['Wren', 'Two', 'Three'] as Who[])
      for (const here of [true, false])
        for (const confirmed of [true, false])
          for (const m of marks)
            cases.push({
              route,
              by,
              here,
              confirmed,
              marks: m,
              label: `${route} by ${by}, same book ${here}, confirmed ${confirmed}, marks [${m.join(',')}]`,
            });

  it.each(cases)('$label', async (c) => {
    await start(c);
    await routes[c.route](...at(c.by, c.here));
    const wren = readRow(c.here ? 'Book Two' : 'Book One', 'wren');
    const uuids = new Set(group().map((r) => r.voiceUuid));
    if (c.by === 'Wren') {
      expect(uuids.size).toBe(1);
      expect(uuids.has(wren.voiceUuid)).toBe(false);
      for (const r of group()) {
        expect(ptOf(r)).toBe('WREN-VOICE');
        expect(readPt(`qwen-${r.voiceUuid}__angry`)).toBe('WREN-ANGRY');
      }
      return;
    }
    expect(readPt(`qwen-${wren.voiceUuid}`)).toBe('WREN-VOICE');
    expect(readPt(`qwen-${wren.voiceUuid}__angry`)).toBe('WREN-ANGRY');
    /* A book that is not confirmed writes only its own rows: her followers there are the
       open owner decision ("not until confirmed"). */
    if (!c.confirmed) {
      /* A follower that leaves does not move the row it follows. */
      if (c.by === 'Three') expect(readRow('Book Two', SPARROW).voiceUuid).toBe('wren-uuid');
      return;
    }
    expect(uuids.size).toBe(1);
    const file = c.route === 'a variant' ? '__angry' : c.route === 'the full-cast job' ? '__sad' : '';
    for (const r of group()) expect(readPt(`qwen-${r.voiceUuid}${file}`)).toBe('STAGED-BY-SIDECAR');
  });

  /* The bytes of every file a row renders: its base and its angry mood. */
  const bytesOf = (t: string, id: string) => {
    const r = readRow(t, id);
    const angryFile = r.overrideTtsVoices?.qwen?.variants?.angry?.name;
    return [ptOf(r), angryFile ? readPt(`qwen-${r.voiceUuid}__angry`) : null];
  };

  /* History: a follower moved onto a file of her own, and the key it was copied from was designed
     again since. Her file says where it was copied from, but it is hers. */
  const historyCases = Object.keys(routes).flatMap((route) =>
    (['Wren', 'Two', 'Three'] as Who[]).flatMap((by) =>
      [true, false].map((here) => ({ route, by, here, label: `${route} by ${by}, same book ${here}` })),
    ),
  );
  it.each(historyCases)('after a move of her own: $label', async (c) => {
    await start({ here: c.here, confirmed: true, marks: [], by: c.by });
    rmSync(bookDir('Book Four'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const own = await mintVoiceCopy(KEY, true, true);
    patch('Book Three', SPARROW, {
      voiceUuid: own.voiceUuid,
      ownVoiceId: 'wren',
      voiceId: 'wren',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: own.key, variants: { angry: { name: `${own.key}__angry` } } } },
    });
    writePt(KEY, 'WREN-V1');
    writePt(`${KEY}__angry`, 'WREN-ANGRY-V1');
    const rows: Array<[Who, string, string]> = (['Wren', 'Two', 'Three'] as Who[]).map((who) => [
      who,
      ...at(who, c.here),
    ]);
    const before = rows.map(([, t, id]) => bytesOf(t, id));
    await routes[c.route](...at(c.by, c.here));
    rows.forEach(([who, t, id], i) => {
      if (who !== c.by) expect([who, bytesOf(t, id)]).toEqual([who, before[i]]);
    });
  });

  /* The same history made by the routes alone, then one more step. */
  const override = (t: string, value: Row) =>
    request(app)
      .put(`/api/voices/${SPARROW}/override`)
      .send({ override: value, scope: 'book', bookId: bookId(t) })
      .then((res) => expect(res.status).toBe(200));
  async function presetThenBack(t: string) {
    const name = readRow(t, SPARROW).overrideTtsVoices.qwen.name;
    await override(t, { engine: 'kokoro', name: 'bm_george' });
    await override(t, { engine: 'qwen', name });
  }
  /** Put `tag` on the files of a row, so a later overwrite shows. */
  const tag = (t: string, id: string, label: string) => {
    const r = readRow(t, id);
    writePt(`qwen-${r.voiceUuid}`, label);
    if (r.overrideTtsVoices?.qwen?.variants?.angry) writePt(`qwen-${r.voiceUuid}__angry`, `${label}-ANGRY`);
  };
  it.each([
    ['a design in Book Two', 'Two', 'the JSON design'],
    ['Keep in Book Two', 'Two', 'Keep'],
    ['an angry mood in Book Two', 'Two', 'a variant'],
    ['a design in Book Three', 'Three', 'the JSON design'],
    ['a second design of Wren', 'Wren', 'the JSON design'],
  ] as const)('a follower with a voice of her own keeps it through %s', async (_name, by, route) => {
    await start({ here: false, confirmed: true, marks: [], by });
    rmSync(bookDir('Book Four'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    /* As a series rebaseline of Wren leaves them: all on her file, by her id. */
    for (const t of ['Book Two', 'Book Three'])
      patch(t, SPARROW, { voiceId: 'wren', ownVoiceId: undefined, sharedVoiceId: 'wren' });
    await presetThenBack('Book Three');
    await routes['a variant']('Book Three', SPARROW);
    tag('Book Three', SPARROW, 'THREE');
    await routes['the JSON design']('Book One', 'wren');
    tag('Book One', 'wren', 'WREN-V1');
    await presetThenBack('Book Two');
    tag('Book Two', SPARROW, 'TWO-V1');
    const rows: Array<[Who, string, string]> = (['Wren', 'Two', 'Three'] as Who[]).map((who) => [
      who,
      ...at(who, false),
    ]);
    const before = rows.map(([, t, id]) => bytesOf(t, id));
    await routes[route](...at(by, false));
    rows.forEach(([who, t, id], i) => {
      if (who !== by) expect([who, bytesOf(t, id)]).toEqual([who, before[i]]);
    });
  });

  it('two linked rows each given a voice of their own on one file both change with either', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Wren' });
    patch('Book Three', SPARROW, { ownVoiceId: 'wren', voiceId: 'wren' });
    for (const by of ['Book Two', 'Book Three']) {
      writePt(KEY, 'WREN-VOICE');
      await routes['the JSON design'](by, SPARROW);
      const [two, three] = ['Book Two', 'Book Three'].map((t) => readRow(t, SPARROW));
      expect(three.voiceUuid).toBe(two.voiceUuid);
      expect(ptOf(two)).toBe('STAGED-BY-SIDECAR');
      writePt(`qwen-${two.voiceUuid}`, 'WREN-VOICE');
    }
  });

  it('a follower that declined the book of the row she links to keeps Wren safe from a design of hers', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Three' });
    patch('Book Three', SPARROW, { declinedVoiceFrom: [bookId('Book Two')] });
    await routes['the JSON design']('Book Four', SPARROW);
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it.each(Object.keys(routes))(
    '%s of a row marked against a book that still holds her voice keeps her followers with her',
    async (route) => {
      await start({ here: false, confirmed: true, marks: [], by: 'Two' });
      patch('Book Two', SPARROW, { declinedVoiceFrom: [bookId('Book One')] });
      await routes[route]('Book Two', SPARROW);
      expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
      expect(new Set(group().map((r) => r.voiceUuid)).size).toBe(1);
    },
  );

  const rowsNow = (who: Who[]) => who.map((w) => bytesOf(...at(w, false)));
  const rootId = (t: string) => `${bookId(t)}|${SPARROW}`;
  const onCopy = (key: string, uuid: string) => ({
    voiceUuid: uuid,
    voiceId: 'wren',
    ownVoiceId: 'wren',
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: key, variants: { angry: { name: `${key}__angry` } } } },
  });
  const noFour = () =>
    rmSync(bookDir('Book Four'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  it.each(
    (['the JSON design', 'Keep'] as const).flatMap((route) => [0, 1, 2, 3].map((n) => [route, n] as const)),
  )('%s of a follower leaves Wren alone though the new file is hidden at look %i', async (route, n) => {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    statFault.match = route === 'Keep' ? /-preview-[^\\/]*\.pt$/ : /qwen-staging-[^\\/]*\.pt$/;
    statFault.skip = n;
    try {
      await routes[route]('Book Two', SPARROW);
    } finally {
      statFault.match = undefined;
    }
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it('a design of a group whose own cast.json is hidden for one look still leaves Wren her voice (#6665)', async () => {
    /* A design from a follower: only moveOwnGroup takes the group off Wren's file, and the
       root row it reads is in another book. */
    await start({ here: false, confirmed: true, marks: [], by: 'Three' });
    Object.assign(castFault, { from: 'moveOwnGroup', book: 'Book Two', skip: 0 });
    await routes['the JSON design']('Book Three', SPARROW);
    expect(castFault.from).toBe(''); // the fault fired
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it('a design from a follower whose own cast.json is hidden for one look keeps Wren her voice (#6665)', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Three' });
    Object.assign(castFault, { from: 'planVoiceGroups', book: 'Book Three', skip: 0, inScans: true });
    await routes['the JSON design']('Book Three', SPARROW);
    expect(castFault.from).toBe(''); // the fault fired
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it.each([
    ['writeMembers', 1, 'the JSON design', true, 'Three'],
    ['isolateUnconfirmedRow', 0, 'the JSON design', false, 'Three'],
    ['isolateForKeep', 0, 'Keep', false, 'Two'],
  ] as const)(
    "%s: a cast.json hidden for one look keeps Wren her voice (#6665)",
    async (from, skip, route, confirmed, by) => {
      await start({ here: false, confirmed, marks: [], by });
      Object.assign(castFault, { from, book: '', skip });
      await routes[route](`Book ${by}`, SPARROW);
      expect(castFault.from).toBe(''); // the fault fired
      expect(readPt(KEY)).toBe('WREN-VOICE');
      expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
    },
  );

  /* Each look, undone, loses a voice: the recheck there is what keeps it. */
  it.each([
    ['readOtherBookRows', 1, 'the JSON design', 'Two'],
    ['landStagedDesign', 0, 'the JSON design', 'Wren'],
    ['keptKey', 2, 'Keep', 'Wren'],
  ] as const)(
    '%s (look %i), %s by %s: a cast.json hidden for one look costs nobody a voice (#6665)',
    async (from, skip, route, by) => {
      await start({ here: false, confirmed: true, marks: [], by: 'Two' });
      const followers = () => ['Book Two', 'Book Three', 'Book Four'].map((t) => ptOf(readRow(t, SPARROW)));
      const before = followers();
      Object.assign(castFault, { from, book: '', skip, inScans: true });
      await routes[route](...at(by, false));
      expect(castFault.from).toBe(''); // the fault fired
      if (by === 'Wren') expect(followers()).toEqual(before);
      else {
        expect(readPt(KEY)).toBe('WREN-VOICE');
        expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
      }
    },
  );

  /* chainFollowers reads the followed book's rows for a link to a retired id. Asked of the scan:
     through the routes the left-behind groups (#6597) find her too. */
  it('selfRows: a cast.json hidden for one look still finds the follower of a retired id (#6665)', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    patch('Book Three', SPARROW, {
      matchedFrom: { ...readRow('Book Three', SPARROW).matchedFrom, characterId: 'old-sparrow' },
    });
    writeFileSync(
      join(bookDir('Book Two'), '.audiobook', 'cast-id-history.json'),
      JSON.stringify({ schema: 1, supersededBy: { 'old-sparrow': SPARROW } }),
    );
    const { scanVoiceHolders } = await import('../workspace/voice-uuid-fork.js');
    const sparrow = readRow('Book Two', SPARROW) as { id: string };
    Object.assign(castFault, { from: 'selfRows', book: 'Book Two', skip: 0, inScans: true });
    const scan = await scanVoiceHolders(bookDir('Book Two'), sparrow, () => true);
    expect(castFault.from).toBe(''); // the fault fired
    expect(scan.followers.map((f) => f.bookId)).toContain(bookId('Book Three'));
  });

  /* Missing at both looks of the scan and back afterwards: what the scan read decides, so the
     write is refused rather than a later read finding nothing wrong. */
  async function besideHidden(
    route: 'the JSON design' | 'Keep',
    file: string,
    from: string,
    writer: Who = 'Wren',
    other = 'Book Two',
  ) {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    const [t, id] = at(writer, false);
    const own = (path: string, body: Row) =>
      post(t, `${id}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: id, ...body });
    const previewVoiceId =
      route === 'Keep' ? (await own('design-voice', { preview: true })).body.voiceId : undefined;
    /* A follower's Keep reads the library more than once before it writes: hide it through the
       looks of the later scans too, or the second one would refuse on its own. */
    const looks = route === 'Keep' && writer === 'Three' ? 5 : 2;
    Object.assign(hide, { file: join(other, '.audiobook', file), from, looks });
    const res =
      route === 'Keep'
        ? await own('promote-voice', { previewVoiceId })
        : await own('design-voice', {});
    expect(hide.looks).toBeLessThanOrEqual(looks - 2); // hidden at both looks of the first scan
    hide.file = '';
    /* The writer's own row aside, nobody's voice changed. */
    for (const who of ['Wren', 'Two', 'Three', 'Four'] as const) {
      if (who === writer && res.status === 200) continue;
      const [book, rowId] = at(who, false);
      expect(ptOf(readRow(book, rowId)), who).toBe('WREN-VOICE');
    }
    return res;
  }

  /* The writer, the book the first scan misses and the file it misses there: a follower beside a
     holder outside her group, a follower beside her group's marked row, and the voice's owner
     beside a follower of another group on it. */
  const MISSED: ReadonlyArray<readonly [Who, string, string]> = [
    ['Wren', 'Book Two', 'state.json'],
    ['Wren', 'Book Two', 'cast.json'],
    ['Three', 'Book One', 'state.json'],
    ['Three', 'Book One', 'cast.json'],
    ['Three', 'Book Two', 'state.json'],
    ['Three', 'Book Two', 'cast.json'],
    ['Wren', 'Book Three', 'state.json'],
  ];
  it.each(
    (['the JSON design', 'Keep'] as const).flatMap((route) =>
      MISSED.map(([writer, other, file]) => [route, writer, other, file] as const),
    ),
  )('%s by %s: %s %s hidden through both looks of the scan is refused (#6665)', async (route, writer, other, file) => {
    const res = await besideHidden(route, file, 'planGroups', writer, other);
    expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
    /* The book was only hidden: the user is not told to move it. */
    expect(res.body.error).not.toContain('Move that book');
  });

  it.each(
    (['the JSON design', 'Keep'] as const).flatMap((route) =>
      (['Wren', 'Three'] as const).flatMap((writer) =>
        Object.keys(LEGITIMATE).map((what) => [route, writer, what] as const),
      ),
    ),
  )('%s by %s still succeeds beside %s (#6665)', async (route, writer, what) => {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    LEGITIMATE[what]();
    await routes[route](...at(writer, false));
  });

  /* A "Don't reuse" row with nobody following her writes a copy of her own, never the key a book
     that cannot be read may use. */
  it('a row that leaves its voice still designs beside a confirmed book with no cast (#6665)', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    patch('Book Two', SPARROW, { declinedVoiceFrom: [bookId('Book Zero')] });
    writeBook('Book Nine', 9, []);
    rmSync(join(bookDir('Book Nine'), '.audiobook', 'cast.json'));
    await routes['the JSON design']('Book Two', SPARROW);
  });

  it('writeMembers: a cast.json missing at both looks is not passed over (#6665)', async () => {
    const res = await besideHidden('the JSON design', 'cast.json', 'writeMembers');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it('a follower on the group copy of another marked row is not taken for a half-finished move', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    noFour();
    patch('Book Two', SPARROW, { voiceId: 'wren', ownVoiceId: 'wren' });
    /* A move of Three's group that stopped before its copy was closed. */
    const copy = await mintVoiceCopy(KEY, true, true, rootId('Book Three'));
    patch('Book Three', SPARROW, onCopy(copy.key, copy.voiceUuid));
    expect((await readCopyRecord(copy.key)).groupRoot).toBe(rootId('Book Three'));
    const before = rowsNow(['Wren', 'Three']);
    await routes['the JSON design']('Book Two', SPARROW);
    expect(rowsNow(['Wren', 'Three'])).toEqual(before);
  });

  it('a half-finished move of a follower that had moved on her own is finished for her group', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Three' });
    const own = await mintVoiceCopy(KEY, true, true);
    patch('Book Three', SPARROW, onCopy(own.key, own.voiceUuid));
    writePt(KEY, 'WREN-V1');
    writePt(`${KEY}__angry`, 'WREN-ANGRY-V1');
    /* The character outside the group whose file the move was taking the group off. */
    writeBook('Book Five', 5, [row('other', { ...onCopy(own.key, own.voiceUuid), voiceId: 'other', ownVoiceId: undefined })]);
    tag('Book Five', 'other', 'OTHER');
    const half = await mintVoiceCopy(own.key, true, true, rootId('Book Three'));
    patch('Book Four', SPARROW, { ...onCopy(half.key, half.voiceUuid), ownVoiceId: undefined });
    const before = [...rowsNow(['Wren', 'Two']), bytesOf('Book Five', 'other')];
    await routes['the JSON design']('Book Three', SPARROW);
    expect([...rowsNow(['Wren', 'Two']), bytesOf('Book Five', 'other')]).toEqual(before);
    const [three, four] = ['Book Three', 'Book Four'].map((t) => readRow(t, SPARROW));
    expect(four.voiceUuid).toBe(three.voiceUuid);
    expect(ptOf(four)).toBe('STAGED-BY-SIDECAR');
  });

  it.each([
    ['a move of her own', true],
    ['a voice chosen for her', false],
  ])(
    'a copy of a group copy for %s is not the group\'s when its record could not be cleared',
    async (_why, moved) => {
      await start({ here: false, confirmed: true, marks: [], by: 'Two' });
      noFour();
      /* A move of the group that stopped before any row was written. */
      const group = await mintVoiceCopy(KEY, true, true, rootId('Book Two'));
      clearFault.armed = true;
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const hers = await mintVoiceCopy(group.key, true, moved);
      error.mockRestore();
      expect(clearFault.armed).toBe(false);
      patch('Book Three', SPARROW, onCopy(hers.key, hers.voiceUuid));
      writePt(`${hers.key}__angry`, 'THREE-ANGRY');
      const before = rowsNow(['Wren', 'Three']);
      await routes['the JSON design']('Book Two', SPARROW);
      expect(rowsNow(['Wren', 'Three'])).toEqual(before);
    },
  );

  it('a group copy that is copied again, or designed on, no longer counts for the group', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Wren' });
    const group1 = await mintVoiceCopy(KEY, true, true, 'some-row');
    expect((await readCopyRecord(group1.key)).groupRoot).toBe('some-row');
    for (const moved of [true, false]) {
      const again = await mintVoiceCopy(group1.key, true, moved);
      expect((await readCopyRecord(again.key)).groupRoot).toBeUndefined();
    }
    await routes['the JSON design']('Book One', 'wren');
    const two = readRow('Book Two', SPARROW);
    const key = two.overrideTtsVoices.qwen.name;
    /* The move finished, so only where the file came from is left. */
    expect(await readCopyRecord(key)).toEqual({ from: [KEY] });
    await routes['the JSON design']('Book Two', SPARROW);
    expect(await readCopyRecord(key)).toEqual({ from: [] });
  });

  /* #6665 -- the writer's OWN cast.json is missing for the early looks and back for the later
     ones: a row that was not there is not "nothing to move", and nothing is written. */
  it.each([
    ['Keep', 'Two', 'keptKey', 4, {}],
    ['Keep', 'Three', 'keptKey', 4, {}],
    ['Keep', 'Two', 'isolateForKeep', 2, {}],
    ['the JSON design', 'Wren', 'moveOwnGroup', 2, {}],
    ['the JSON design', 'Wren', 'planVoiceGroups', 2, {}],
    ['the JSON design', 'Two', 'moveOwnGroup', 2, {}],
    ['the JSON design', 'Wren', 'landStagedDesign', 2, {}],
    ['the JSON design', 'Wren', 'planGroups', 2, {}],
    ['Keep', 'Two', 'moveOwnVoiceHolders', 2, {}],
    ['the JSON design', 'Wren', 'leaveUnreadableKey', 2, { body: { moveOffUnreadable: true } }],
    ['Keep', 'Two', 'readRow (', 2, { confirmed: false }],
    ['Keep', 'Two', 'isolateUnconfirmedRow', 2, { confirmed: false }],
    ['the JSON design', 'Two', 'isolateUnconfirmedRow', 2, { confirmed: false }],
  ] as const)('%s by %s: its own row missing under %s writes nothing (#6665)', async (route, writer, from, looks, more) => {
    const { confirmed = true, body = {} } = more as { confirmed?: boolean; body?: Row };
    await start({ here: false, confirmed, marks: [], by: writer });
    const [t, id] = at(writer, false);
    const own = (path: string, body: Row) => post(t, `${id}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: id, ...body });
    const previewVoiceId = route === 'Keep' ? (await own('design-voice', { preview: true })).body.voiceId : undefined;
    Object.assign(hide, { file: join(t, '.audiobook', 'cast.json'), from, looks });
    const res = route === 'Keep' ? await own('promote-voice', { previewVoiceId }) : await own('design-voice', body);
    expect(hide.looks).toBeLessThanOrEqual(looks - 2); // missing at both looks of one read
    hide.file = '';
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    for (const who of ['Wren', 'Two', 'Three', 'Four'] as const) {
      const [book, rowId] = at(who, false);
      expect(ptOf(readRow(book, rowId)), who).toBe('WREN-VOICE');
    }
  });

  describe('after a finished move, the copy is each row\'s own (#6429)', () => {
    const CAPTAIN = 'captain';
    type Step = [string, (three: string) => [string, string], string];
    const lastSteps: Step[] = [
      ['a design in Book Two', () => ['Book Two', SPARROW], 'the JSON design'],
      ['Keep in Book Two', () => ['Book Two', SPARROW], 'Keep'],
      ['an angry mood in Book Two', () => ['Book Two', SPARROW], 'a variant'],
      ['a design in Book Three', (three) => ['Book Three', three], 'the JSON design'],
      ['a second design of Wren', () => ['Book One', 'wren'], 'the JSON design'],
    ];

    const setConfirmed = (t: string, castConfirmed: boolean) => {
      const state = join(bookDir(t), '.audiobook', 'state.json');
      writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed }));
    };
    const rebaseline = async () => {
      const name = `qwen-${readRow('Book One', 'wren').voiceUuid}`;
      const res = await post('Book One', 'wren/voice-override-linked', {
        override: { engine: 'qwen', name },
      });
      expect(res.status).toBe(200);
    };
    async function designWren(label: string) {
      await routes['the JSON design']('Book One', 'wren');
      tag('Book One', 'wren', label);
    }
    /* A series rebaseline has put Book Two's Sparrow on Wren's file, and Book Three's character
       is linked to her. `together`: Book Three was there for the rebaseline. */
    async function begin(three: string, name: string, together = false) {
      writePt(KEY, 'V0');
      writeFileSync(qwenVoicePtPath(KEY).replace(/\.pt$/, '.json'), '{}');
      writeBook('Book One', 1, [
        designed('wren', 'wren-uuid', { name: 'Wren', aliases: ['Wren Sparrow'] }),
      ]);
      writeBook('Book Two', 2, [row(SPARROW, { name: 'Wren Sparrow' })]);
      if (!together) await rebaseline();
      writeBook('Book Three', 3, [row(three, { name })]);
      const res = await post('Book Three', 'link-prior', {
        sourceCharacterId: three,
        targetBookId: bookId('Book Two'),
        targetCharacterId: SPARROW,
      });
      expect(res.status).toBe(200);
      patch('Book Three', three, { matchedFrom: res.body.matchedFrom });
      if (together) await rebaseline();
    }
    /* Stop the next move of the group after the follower landed. */
    async function stoppedWrenDesign(three: string) {
      const was = readRow('Book Three', three).voiceUuid;
      lockFault.armed = true;
      lockFault.when = () => readRow('Book Three', three).voiceUuid !== was;
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      await post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
      error.mockRestore();
      expect(lockFault.armed).toBe(false);
      lockFault.when = undefined;
      expect(readRow('Book Three', three).voiceUuid).not.toBe(was);
    }

    const histories: Array<[string, string, (three: string) => Promise<void>]> = [
      [
        'a new Wren voice between',
        CAPTAIN,
        async (three) => {
          await begin(three, 'Captain Sparrow');
          await presetThenBack('Book Two');
          await designWren('WREN-V1');
          await rebaseline();
          await presetThenBack('Book Two');
        },
      ],
      [
        'the same name, Book Three under review for the second rebaseline',
        SPARROW,
        async (three) => {
          await begin(three, 'Wren Sparrow', true);
          await presetThenBack('Book Two');
          await designWren('WREN-V1');
          setConfirmed('Book Three', false);
          await rebaseline();
          setConfirmed('Book Three', true);
          await presetThenBack('Book Two');
        },
      ],
      [
        'a group moved for a mood, with no new Wren voice',
        CAPTAIN,
        async (three) => {
          await begin(three, 'Captain Sparrow');
          await presetThenBack('Book Two');
          await routes['a variant']('Book Two', SPARROW);
          tag('Book Two', SPARROW, 'V0');
          await rebaseline();
          await presetThenBack('Book Two');
        },
      ],
      [
        'a stopped move, then a rebaseline, then a new Wren voice',
        CAPTAIN,
        async (three) => {
          await begin(three, 'Captain Sparrow');
          await presetThenBack('Book Two');
          await stoppedWrenDesign(three);
          await rebaseline();
          await designWren('WREN-V2');
          await presetThenBack('Book Two');
        },
      ],
    ];

    it.each(
      histories.flatMap(([history, three, run]) =>
        lastSteps.map(([step, who, route]) => ({ history, step, three, run, who, route })),
      ),
    )('$history: $step changes nobody else', async ({ three, run, who, route }) => {
      await run(three);
      /* The follower has a mood of her own, so a lost one shows. */
      const hers = readRow('Book Three', three);
      writePt(`qwen-${hers.voiceUuid}__angry`, 'HERS-ANGRY');
      patch('Book Three', three, {
        overrideTtsVoices: {
          qwen: {
            ...hers.overrideTtsVoices.qwen,
            variants: { angry: { name: `qwen-${hers.voiceUuid}__angry` } },
          },
        },
      });
      const [by, byId] = who(three);
      const rows: Array<[string, string]> = [
        ['Book One', 'wren'],
        ['Book Two', SPARROW],
        ['Book Three', three],
      ];
      const others = rows.filter(([t]) => t !== by);
      /* The render reads a mood beside the row's own key; a slot with no file there is none. */
      const sounds = ([t, id]: [string, string]) => {
        const r = readRow(t, id);
        const mood = `qwen-${r.voiceUuid}__angry`;
        const slot = r.overrideTtsVoices?.qwen?.variants?.angry;
        return [t, ptOf(r), slot && existsSync(qwenVoicePtPath(mood)) ? readPt(mood) : null];
      };
      const before = others.map(sounds);
      await routes[route](by, byId);
      expect(others.map(sounds)).toEqual(before);
    });

    it.each([
      ['the same mood on both', 'A', 'A', true],
      ['a mood only the copy has', null, 'A', false],
      ['a mood only the source has', 'A', null, false],
      ['a mood that differs', 'A', 'B', false],
      ['a mood that cannot be read', 'unreadable', null, false],
    ] as const)('an open record over %s', async (_why, source, copy, counts) => {
      writePt(KEY, 'V0');
      const made = await mintVoiceCopy(KEY, false, true, 'some-row');
      if (source === 'unreadable') mkdirSync(qwenVoicePtPath(`${KEY}__angry`));
      else if (source) writePt(`${KEY}__angry`, source);
      if (copy) writePt(`${made.key}__angry`, copy);
      expect((await readCopyRecord(made.key)).groupRoot).toBe(counts ? 'some-row' : undefined);
    });

    it('a move stopped part way keeps its record, the next write finishes it and closes it', async () => {
      await begin(CAPTAIN, 'Captain Sparrow');
      await presetThenBack('Book Two');
      await stoppedWrenDesign(CAPTAIN);
      const key = readRow('Book Three', CAPTAIN).overrideTtsVoices.qwen.name;
      expect((await readCopyRecord(key)).groupRoot).toBe(rootId('Book Two'));
      await routes['the JSON design']('Book Two', SPARROW);
      const [two, captain] = [readRow('Book Two', SPARROW), readRow('Book Three', CAPTAIN)];
      expect(two.voiceUuid).toBe(captain.voiceUuid);
      expect(ptOf(two)).toBe('STAGED-BY-SIDECAR');
      expect((await readCopyRecord(key)).groupRoot).toBeUndefined();
    });

    /* The bytes of a row's base and of its angry mood, both read beside its own key. */
    const soundsOf = ([t, id]: [string, string]) => {
      const r = readRow(t, id);
      const mood = `qwen-${r.voiceUuid}__angry`;
      return [t, ptOf(r), existsSync(qwenVoicePtPath(mood)) ? readPt(mood) : null];
    };
    const everyRow: Array<[string, string]> = [
      ['Book One', 'wren'],
      ['Book Two', SPARROW],
      ['Book Three', CAPTAIN],
    ];
    const design = (t: string, id: string, extra: Row = {}) =>
      post(t, `${id}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: id, ...extra });
    /* A move of the group that leaves its record on the copy: it stops after the follower
       landed, or it finishes and the record cannot be removed. */
    async function leftOpen(how: 'stopped' | 'not closed', run: () => Promise<unknown>) {
      const was = readRow('Book Three', CAPTAIN).voiceUuid;
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      if (how === 'stopped') {
        lockFault.armed = true;
        lockFault.when = () => readRow('Book Three', CAPTAIN).voiceUuid !== was;
      } else clearFault.close = true;
      await run();
      error.mockRestore();
      expect(lockFault.armed).toBe(false);
      lockFault.when = undefined;
      clearFault.close = false;
      const copy = readRow('Book Three', CAPTAIN).voiceUuid;
      expect(copy).not.toBe(was);
      const json = qwenVoicePtPath(`qwen-${copy}`).replace(/\.pt$/, '.json');
      expect(JSON.parse(readFileSync(json, 'utf8')).copiedFor).toBeDefined();
    }
    async function nobodyElseChanges(by: [string, string], run: () => Promise<unknown>) {
      const others = everyRow.filter(([t]) => t !== by[0]);
      const before = others.map(soundsOf);
      await run();
      expect(others.map(soundsOf)).toEqual(before);
    }

    it.each(['a design in Book Two', 'Keep in Book Two', 'an angry mood in Book Two', 'a design in Book Three'])(
      'a move stopped by a mood, then a mood of the follower\'s own: %s changes nobody else',
      async (step) => {
        await begin(CAPTAIN, 'Captain Sparrow');
        await presetThenBack('Book Two');
        await leftOpen('stopped', () => design('Book One', 'wren', { emotion: 'angry' }));
        await rebaseline();
        await routes['a variant']('Book Three', CAPTAIN);
        writePt(`qwen-${readRow('Book Three', CAPTAIN).voiceUuid}__angry`, 'HERS-ANGRY');
        await presetThenBack('Book Two');
        const [t, id, route] =
          step === 'a design in Book Three'
            ? ['Book Three', CAPTAIN, 'the JSON design']
            : [
                'Book Two',
                SPARROW,
                step === 'Keep in Book Two' ? 'Keep' : step.includes('mood') ? 'a variant' : 'the JSON design',
              ];
        await nobodyElseChanges([t, id], () => routes[route](t, id));
      },
    );

    it('a record that could not be removed: the next mood keeps the follower\'s last copy', async () => {
      await begin(CAPTAIN, 'Captain Sparrow');
      await presetThenBack('Book Two');
      await leftOpen('not closed', () => design('Book Two', SPARROW, { emotion: 'angry' }));
      writePt(`qwen-${readRow('Book Three', CAPTAIN).voiceUuid}__angry`, 'MOOD-1');
      await rebaseline();
      await presetThenBack('Book Two');
      await nobodyElseChanges(['Book Two', SPARROW], () => routes['a variant']('Book Two', SPARROW));
    });

    it('a mood only the source has: a stopped move does not take the marked row off it', async () => {
      await begin(CAPTAIN, 'Captain Sparrow');
      await presetThenBack('Book Two');
      await leftOpen('stopped', () => design('Book One', 'wren', { emotion: 'angry' }));
      await rebaseline();
      await routes['a variant']('Book One', 'wren');
      writePt(`${KEY}__angry`, 'WREN-ANGRY');
      patch('Book Two', SPARROW, {
        overrideTtsVoices: {
          qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } },
        },
      });
      await presetThenBack('Book Two');
      await nobodyElseChanges(['Book One', 'wren'], () => routes['a variant']('Book One', 'wren'));
    });

    it.each([
      ['not closed', 'the JSON design'],
      ['stopped', 'Keep'],
    ] as const)(
      'an open record (%s) over a base that landed without its json: %s keeps the follower\'s voice',
      async (how, route) => {
        await begin(CAPTAIN, 'Captain Sparrow');
        await designWren('WREN-V1');
        await presetThenBack('Book Two');
        await leftOpen(how, () => design('Book One', 'wren', { emotion: 'angry' }));
        await rebaseline();
        /* What a new design of Wren leaves when its `.pt` lands and its json does not: new
           bytes under the old `rev`. */
        writePt(KEY, 'WREN-V2');
        await presetThenBack('Book Two');
        await nobodyElseChanges(['Book Two', SPARROW], () => routes[route]('Book Two', SPARROW));
      },
    );

    it.each([
      ['with a slot for it', true],
      ['with no slot for it', false],
    ])('a move stopped over a voice with a mood, the rows %s, still finishes', async (_how, slots) => {
      await begin(CAPTAIN, 'Captain Sparrow');
      await presetThenBack('Book Two');
      writePt(`${KEY}__angry`, 'V0-ANGRY');
      if (slots)
        for (const [t, id] of everyRow.slice(1))
          patch(t, id, {
            overrideTtsVoices: {
              qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } },
            },
          });
      await leftOpen('stopped', () => design('Book One', 'wren'));
      await routes['the JSON design']('Book Two', SPARROW);
      const [two, captain] = [readRow('Book Two', SPARROW), readRow('Book Three', CAPTAIN)];
      expect(two.voiceUuid).toBe(captain.voiceUuid);
      expect(ptOf(captain)).toBe('STAGED-BY-SIDECAR');
      expect(readPt(`qwen-${captain.voiceUuid}__angry`)).toBe('V0-ANGRY');
    });

    it.each([0, 1, 2, 3, 4, 5])(
      'a move finished while a mood file is hidden at look %i keeps the mood',
      async (n) => {
        await begin(CAPTAIN, 'Captain Sparrow');
        await presetThenBack('Book Two');
        writePt(`${KEY}__angry`, 'V0-ANGRY');
        for (const [t, id] of everyRow.slice(1))
          patch(t, id, {
            overrideTtsVoices: { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } },
          });
        await leftOpen('stopped', () => design('Book One', 'wren'));
        Object.assign(statFault, { match: /__angry\.pt$/, skip: n });
        try {
          await routes['the JSON design']('Book Two', SPARROW);
        } finally {
          statFault.match = undefined;
        }
        expect(readRow('Book Two', SPARROW).overrideTtsVoices.qwen.variants?.angry).toBeDefined();
      },
    );

    /* A copy record left open (its closing failed): a `rev` tells whether the source is still
       the voice that was copied, and a voice designed once has none, so then its bytes do. */
    it.each([
      ['the same voice', {}, {}, 'V0', true],
      ['the same voice with a rev', { rev: 'a' }, { rev: 'a' }, 'V0', true],
      ['a voice designed again', { rev: 'b' }, { rev: 'a' }, 'V0', false],
      ['a first rev on the source', { rev: 'b' }, {}, 'V0', false],
      ['different bytes and no rev', {}, {}, 'V1', false],
      ['a source json that cannot be read', '{ not json', {}, 'V0', false],
      ['no source json', null, {}, 'V0', true],
      ['no source json for a copy with a rev', null, { rev: 'a' }, 'V0', false],
      ['no source base file', {}, {}, null, false],
      ['the same rev over different bytes', { rev: 'a' }, { rev: 'a' }, 'V1', false],
    ] as const)('an open record over %s', async (_why, source, copy, bytes, counts) => {
      const json = (key: string) => qwenVoicePtPath(key).replace(/\.pt$/, '.json');
      writePt(KEY, 'V0');
      writeFileSync(json(KEY), JSON.stringify(copy));
      const made = await mintVoiceCopy(KEY, false, true, 'some-row');
      if (bytes === null) rmSync(qwenVoicePtPath(KEY));
      else writePt(KEY, bytes);
      if (source === null) rmSync(json(KEY));
      else writeFileSync(json(KEY), typeof source === 'string' ? source : JSON.stringify(source));
      expect((await readCopyRecord(made.key)).groupRoot).toBe(counts ? 'some-row' : undefined);
    });
  });

  it('a follower of a row that once declined that very book still moves with her', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Wren' });
    patch('Book Two', SPARROW, { declinedVoiceFrom: [bookId('Book Three')] });
    await routes['the JSON design']('Book One', 'wren');
    for (const r of group()) expect(ptOf(r)).toBe('WREN-VOICE');
  });
});

/* #6431 review pass 3 -- a row from before the marks: Wren borrows Bob's link and holds a slot on
   his uuid (the old Assign, then a design of Bob). A series write must not take that uuid for hers. */
describe('a series write from a row that borrows its link and holds a slot on the lender uuid', () => {
  const world = () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    const bob = designed('bob', 'bob-uuid');
    const wren = designed('wren', 'bob-uuid', { voiceId: 'bob' });
    writeBook('Book One', 1, [bob, wren]);
    writeBook('Book Two', 2, [row('wren')]);
  };
  const designWren = () =>
    post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
  afterEach(() => {
    rmSync(join(workspaceRoot, 'voice-library'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('"All books" from My voices, then a design of her, leaves his voice file', async () => {
    world();
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
    const send = (confirm: Row) =>
      request(app)
        .post('/api/voice-library/lib-1/assign')
        .send({ bookId: bookId('Book One'), characterId: 'wren', modelKey: QWEN_KEY, confirm });
    const asked = await send({});
    expect(asked.status).toBe(409);
    const res = await send({ replace: true, series: 'all', seriesDigest: asked.body.seriesDigest });
    expect(res.status).toBe(200);
    expect(readRow('Book Two', 'wren').voiceUuid).toBe(readRow('Book One', 'wren').voiceUuid);

    expect((await designWren()).status).toBe(200);
    expect(readPt('qwen-bob-uuid')).toBe('BOB-VOICE');
  });

  /* #6585 — the series rebaseline drops the link too. The request is the app's own: the
     row's slot name, and every book must be written. */
  const slotName = (t: string, id: string): string => readRow(t, id).overrideTtsVoices.qwen.name;
  const rebaseline = async (from = 'wren', name: string | null = slotName('Book One', from)) => {
    const res = await post('Book One', `${from}/voice-override-linked`, {
      override: name === null ? null : { engine: 'qwen', name },
    });
    expect([res.status, res.body.failed ?? res.text]).toEqual([200, []]);
    expect(res.status).toBe(200);
    return res;
  };
  /* The file a row renders, and what is in it. */
  const keyOf = (t: string, id: string): string => {
    const c = readRow(t, id);
    return `qwen-${c.voiceUuid ?? c.voiceId ?? c.id}`;
  };
  const heard = (t: string, id: string): string => readPt(keyOf(t, id));
  const oldAssign = { matchedFrom: { confidence: 1 } };
  /* A borrower whose uuid is really her own. */
  const herOwn = (extra: Row = {}) => designed('wren', 'wren-uuid', { voiceId: 'bob', ...oldAssign, ...extra });
  it('a series rebaseline copies the voice she borrows, so a design of her leaves his', async () => {
    world();
    const res = await rebaseline();
    expect(keyOf('Book One', 'wren')).not.toBe('qwen-bob-uuid');
    expect(heard('Book One', 'wren')).toBe('BOB-VOICE');
    expect(keyOf('Book Two', 'wren')).toBe(keyOf('Book One', 'wren'));
    expect(slotName('Book One', 'wren')).toBe(keyOf('Book One', 'wren'));
    /* The answer says what was saved, for the page that mirrors it. */
    for (const u of res.body.updated) {
      const t = u.bookId === bookId('Book One') ? 'Book One' : 'Book Two';
      expect(u.saved.voiceUuid).toBe(readRow(t, 'wren').voiceUuid);
      expect(u.saved.qwen.name).toBe(slotName(t, 'wren'));
    }
    expect(keyOf('Book One', 'bob')).toBe('qwen-bob-uuid');

    expect((await designWren()).status).toBe(200);
    expect(heard('Book One', 'bob')).toBe('BOB-VOICE');
  });

  it('a series rebaseline sees him in another book, and copies her variants', async () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writePt('qwen-bob-uuid__angry', 'BOB-ANGRY');
    const slot = { qwen: { name: 'qwen-bob-uuid', variants: { angry: { name: 'qwen-bob-uuid__angry' } } } };
    const extra = { overrideTtsVoices: slot };
    writeBook('Book One', 1, [designed('wren', 'bob-uuid', { voiceId: 'bob', ...oldAssign, ...extra })]);
    writeBook('Book Two', 2, [designed('bob', 'bob-uuid', extra)]);
    await rebaseline();
    const hers = readRow('Book One', 'wren').overrideTtsVoices.qwen.variants.angry.name;
    expect(hers).toBe(`${keyOf('Book One', 'wren')}__angry`);
    expect(readPt(hers)).toBe('BOB-ANGRY');

    expect((await designWren()).status).toBe(200);
    expect(heard('Book Two', 'bob')).toBe('BOB-VOICE');
    expect(readPt('qwen-bob-uuid__angry')).toBe('BOB-ANGRY');
  });

  it('a series rebaseline leaves a borrower the uuid that is her own', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), herOwn()]);
    writeBook('Book Two', 2, [designed('wren', 'wren-uuid')]);
    await rebaseline();
    expect(keyOf('Book One', 'wren')).toBe('qwen-wren-uuid');
    expect(keyOf('Book Two', 'wren')).toBe('qwen-wren-uuid');
  });

  it('rows that share her voice on purpose stay together', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    const sparrow = designed('sparrow', 'wren-uuid', { voiceId: 'wren', sharedVoiceId: 'wren' });
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), herOwn(), sparrow]);
    await rebaseline();
    expect(keyOf('Book One', 'wren')).toBe('qwen-wren-uuid');
    expect(keyOf('Book One', 'sparrow')).toBe('qwen-wren-uuid');
  });

  it('a series rebaseline from the sharer puts them back, an alias in one book only', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    const sparrow = designed('sparrow', 'wren-uuid', { voiceId: 'wren', sharedVoiceId: 'wren' });
    writeBook('Book One', 1, [sparrow, designed('wren', 'wren-uuid', { aliases: ['sparrow'] })]);
    writeBook('Book Two', 2, [designed('wren', 'wren-uuid')]);
    await rebaseline('sparrow');
    for (const [t, id] of [['Book One', 'sparrow'], ['Book One', 'wren'], ['Book Two', 'wren']]) {
      expect(heard(t, id)).toBe('WREN-VOICE');
    }
  });

  it('an unreadable book of another series does not move her own voice', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), herOwn()]);
    const broken = join(workspaceRoot, 'books', AUTHOR, 'Another Series', 'Broken');
    mkdirSync(join(broken, '.audiobook'), { recursive: true });
    writeFileSync(
      join(broken, '.audiobook', 'state.json'),
      JSON.stringify({ bookId: 'broken', title: 'Broken', author: AUTHOR, series: 'Another Series' }),
    );
    writeFileSync(join(broken, '.audiobook', 'cast.json'), '{ not json');
    try {
      await rebaseline();
      expect(keyOf('Book One', 'wren')).toBe('qwen-wren-uuid');
    } finally {
      rmSync(broken, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('a book that cannot be read and may hold her voice leads to a copy', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), herOwn()]);
    /* Her series, not confirmed: the rebaseline's own series scan does not read its cast. */
    writeBook('Broken', 3, []);
    const state = join(bookDir('Broken'), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
    writeFileSync(join(bookDir('Broken'), '.audiobook', 'cast.json'), '{ not json');
    try {
      await rebaseline();
      expect(keyOf('Book One', 'wren')).not.toBe('qwen-wren-uuid');
      expect(heard('Book One', 'wren')).toBe('WREN-VOICE');
    } finally {
      rmSync(bookDir('Broken'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('a borrower with no uuid and nobody else on the file keeps her voice as a copy', async () => {
    writePt('qwen-bob', 'BOB-VOICE');
    const slot = { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-bob' } } };
    writeBook('Book One', 1, [row('wren', { voiceId: 'bob', ...oldAssign, ...slot })]);
    await rebaseline();
    expect(keyOf('Book One', 'wren')).not.toBe('qwen-wren');
    expect(heard('Book One', 'wren')).toBe('BOB-VOICE');
  });

  it('a voice that cannot be copied is refused, and nothing is written', async () => {
    world();
    /* A folder where a file of the voice should be: the copy fails. */
    const blocked = qwenVoicePtPath('qwen-bob-uuid').replace(/\.pt$/, '.json');
    rmSync(blocked, { force: true });
    mkdirSync(blocked, { recursive: true });
    const before = readRows('Book One');
    const res = await post('Book One', 'wren/voice-override-linked', {
      override: { engine: 'qwen', name: 'qwen-bob-uuid' },
    });
    expect(res.status).toBe(207);
    expect(res.body.updated).toEqual([]);
    expect(res.body.failed.map((f: Row) => f.bookId)).toEqual([bookId('Book One'), bookId('Book Two')]);
    expect(res.body.failed[0].error).toContain('could not be copied');
    expect(readRows('Book One')).toEqual(before);
  });

  it('a clear leaves his file alone at a later design of her', async () => {
    world();
    await rebaseline('wren', null);
    expect(readRow('Book One', 'wren').voiceUuid).toBeUndefined();
    expect((await designWren()).status).toBe(200);
    expect(heard('Book One', 'bob')).toBe('BOB-VOICE');
  });

  it('a row that renders the file under its link id keeps that voice, as a copy', async () => {
    writePt('qwen-bob', 'BOB-VOICE');
    const slot = { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-bob' } } };
    writeBook('Book One', 1, [row('bob', slot), row('wren', { voiceId: 'bob', ...oldAssign, ...slot })]);
    await rebaseline();
    expect(keyOf('Book One', 'wren')).not.toBe('qwen-bob');
    expect(heard('Book One', 'wren')).toBe('BOB-VOICE');
    expect((await designWren()).status).toBe(200);
    expect(heard('Book One', 'bob')).toBe('BOB-VOICE');
  });

  /* Design both, his first: her design must leave what he got. */
  const designBothLeavesHis = async (hisBook = 'Book One') => {
    const his = await post(hisBook, 'bob/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'bob' });
    expect(his.status).toBe(200);
    writePt(keyOf(hisBook, 'bob'), 'BOB-NEW');
    expect((await designWren()).status).toBe(200);
    expect(keyOf('Book One', 'wren')).not.toBe(keyOf(hisBook, 'bob'));
    expect(heard(hisBook, 'bob')).toBe('BOB-NEW');
  };

  it('a source on a My voice gets a uuid of her own and keeps the voice', async () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
    const slot = { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'designed' } };
    const hers = designed('wren', 'bob-uuid', { voiceId: 'bob', ...oldAssign, ttsEngine: 'kokoro', overrideTtsVoices: slot });
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), hers]);
    await rebaseline();
    expect(readRow('Book One', 'wren').voiceUuid).not.toBe('bob-uuid');
    expect(readRow('Book One', 'wren').overrideTtsVoices.qwen).toEqual(slot.qwen);
    // She plays the library's file, so no copy of his is left behind for her new uuid.
    expect(existsSync(qwenVoicePtPath(`qwen-${readRow('Book One', 'wren').voiceUuid}`))).toBe(false);
    await designBothLeavesHis();
  });

  it('a borrowed voice whose file is gone leaves her a new uuid with no file', async () => {
    world();
    rmSync(qwenVoicePtPath('qwen-bob-uuid'));
    await rebaseline();
    expect(keyOf('Book One', 'wren')).not.toBe('qwen-bob-uuid');
    expect(keyOf('Book Two', 'wren')).toBe(keyOf('Book One', 'wren'));
    await designBothLeavesHis();
    expect(keyOf('Book One', 'bob')).toBe('qwen-bob-uuid');
  });

  it('a source with no Qwen slot is moved off a uuid he holds', async () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), designed('wren', 'bob-uuid', { voiceId: 'bob', ...oldAssign })]);
    const linked = { matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', confidence: 1 } };
    writeBook('Book Two', 2, [row('wren', { voiceUuid: 'bob-uuid', ttsEngine: 'kokoro', ...linked })]);
    const res = await post('Book Two', 'wren/voice-override-linked', {
      override: { engine: 'qwen', name: 'qwen-bob-uuid' },
    });
    expect([res.status, res.body.failed]).toEqual([200, []]);
    for (const t of ['Book One', 'Book Two']) {
      expect(keyOf(t, 'wren')).not.toBe('qwen-bob-uuid');
      expect(heard(t, 'wren')).toBe('BOB-VOICE');
    }
    await designBothLeavesHis();
  });

  it('his row with no Qwen slot still holds his uuid', async () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    const bob = row('bob', { voiceUuid: 'bob-uuid', ttsEngine: 'kokoro' });
    writeBook('Book One', 1, [bob, designed('wren', 'bob-uuid', { voiceId: 'bob', ...oldAssign })]);
    await rebaseline();
    const hers = keyOf('Book One', 'wren');
    expect(hers).not.toBe('qwen-bob-uuid');
    await designBothLeavesHis();
    expect(keyOf('Book One', 'bob')).toBe('qwen-bob-uuid');
  });

  const refused = async (words: string) => {
    const before = readRows('Book One');
    const res = await post('Book One', 'wren/voice-override-linked', {
      override: { engine: 'qwen', name: slotName('Book One', 'wren') },
    });
    expect(res.status).toBe(207);
    expect(res.body.updated).toEqual([]);
    expect(res.body.failed[0].error).toContain(words);
    expect(readRows('Book One')).toEqual(before);
  };

  it('a voices folder that is away is refused, and nothing is written', async () => {
    world();
    const folder = dirname(qwenVoicePtPath('qwen-bob-uuid'));
    renameSync(folder, `${folder}-away`);
    try {
      await refused('voices folder');
    } finally {
      renameSync(`${folder}-away`, folder);
    }
    expect(heard('Book One', 'bob')).toBe('BOB-VOICE');
  });

  it('an emotion file left without its base is kept, and the write refused', async () => {
    world();
    writePt('qwen-bob-uuid__angry', 'BOB-ANGRY');
    rmSync(qwenVoicePtPath('qwen-bob-uuid'));
    await refused('could not be read');
    expect(readPt('qwen-bob-uuid__angry')).toBe('BOB-ANGRY');
  });

  it.each([undefined, 0, 1])('a cloned My voice is never copied to an ordinary uuid (folder hidden at look %s)', async (n) => {
    await writeEntry({
      voiceUuid: 'clone-1',
      name: 'A Clone',
      provenance: 'designed',
      clonedFrom: 'someone',
      tags: [],
      pinned: false,
      engines: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    writePt('qwen-clone-1', 'CLONE-VOICE');
    writeBook('Book One', 1, [designed('bob', 'clone-1'), designed('wren', 'clone-1')]);
    const folder = dirname(qwenVoicePtPath('qwen-clone-1'));
    const files = readdirSync(folder).sort();
    if (n !== undefined) Object.assign(entryFault, { uuid: 'clone-1', skip: n }); // #6665
    await refused('cannot be copied');
    entryFault.uuid = '';
    expect(readdirSync(folder).sort()).toEqual(files);
  });

  it('a preview waiting on the old key learns where the row went', async () => {
    world();
    const { previewVoiceIdFor } = await import('../tts/preview-voice-id.js');
    /* The manifest sits beside the preview's `.pt`. */
    const manifest = qwenVoicePtPath(previewVoiceIdFor('qwen-bob-uuid', bookId('Book One'), 'wren')).replace(/\.pt$/, '.json');
    writeFileSync(manifest, '{}');
    await rebaseline();
    expect(JSON.parse(readFileSync(manifest, 'utf8')).rowMovedTo).toBe(keyOf('Book One', 'wren'));
  });

  it('"All books" gives a borrower a fresh uuid, so a book left alone keeps its voice', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), herOwn()]);
    const other = designed('wren', 'wren-uuid', { notLinkedTo: [{ bookId: bookId('Book One'), characterId: 'wren' }] });
    writeBook('Book Two', 2, [other]);
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
    const send = (confirm: Row) =>
      request(app)
        .post('/api/voice-library/lib-1/assign')
        .send({ bookId: bookId('Book One'), characterId: 'wren', modelKey: QWEN_KEY, confirm });
    const asked = await send({});
    const res = await send({ replace: true, series: 'all', seriesDigest: asked.body.seriesDigest });
    expect(res.status).toBe(200);

    expect((await designWren()).status).toBe(200);
    expect(heard('Book Two', 'wren')).toBe('WREN-VOICE');
  });

  it('a rebaseline of an own-mark row leaves another character his voice and mood', async () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writePt('qwen-bob-uuid__angry', 'BOB-ANGRY');
    const slot = { qwen: { name: 'qwen-bob-uuid', variants: { angry: { name: 'qwen-bob-uuid__angry' } } } };
    const bob = designed('bob', 'bob-uuid', { overrideTtsVoices: slot });
    const wren = designed('wren', 'bob-uuid', { voiceId: 'bob', ownVoiceId: 'bob', overrideTtsVoices: slot });
    writeBook('Book One', 1, [bob, wren]);
    writeBook('Book Two', 2, [row('ann')]);

    await rebaseline();
    expect((await designWren()).status).toBe(200);

    expect(heard('Book One', 'bob')).toBe('BOB-VOICE');
    expect(readPt(readRow('Book One', 'bob').overrideTtsVoices.qwen.variants.angry.name)).toBe('BOB-ANGRY');
  });

  /* A row the rebaseline writes counts as the same character; any other keeps its file. */
  it.each([
    ['the other row lists her name', { name: 'Wren', aliases: ['Wren Sparrow'] }, { name: 'Wren Sparrow' }, true],
    ['her row lists the other name', { name: 'Wren' }, { name: 'Sparrow', aliases: ['Wren'] }, true],
    ['the two share a first name only', { name: 'Wren Hale' }, { name: 'Wren Sparrow' }, false],
    ['the same name, no own-voice mark', { name: 'Wren' }, { name: 'Wren', ownVoiceId: undefined, ...oldAssign }, true],
  ])('an own-mark row and the holder of its file: %s', async (_label, holder, hers, together) => {
    writePt('qwen-hale-uuid', 'HALE-VOICE');
    writeBook('Book One', 1, [
      designed('hale', 'hale-uuid', holder),
      designed('wren', 'hale-uuid', { voiceId: 'hale', ownVoiceId: 'hale', ...hers }),
    ]);
    writeBook('Book Two', 2, [row('ann')]);
    await rebaseline();
    expect(keyOf('Book One', 'wren') === 'qwen-hale-uuid').toBe(together);
    expect(heard('Book One', 'wren')).toBe('HALE-VOICE');
    expect(keyOf('Book One', 'hale')).toBe('qwen-hale-uuid');
    if (!together) {
      expect((await designWren()).status).toBe(200);
      expect(heard('Book One', 'hale')).toBe('HALE-VOICE');
    }
  });

  /* A "Don't reuse" voice stays one when a rebaseline moves it: Three follows Two, who declined One. */
  const separatedChain = async () => {
    writePt('qwen-one-uuid', 'ONE-VOICE');
    const follows = (t: string) => ({ matchedFrom: { bookId: bookId(t), characterId: 'wren', confidence: 1 } });
    writeBook('Book One', 1, [designed('wren', 'one-uuid')]);
    writeBook('Book Two', 2, [designed('wren', 'one-uuid', follows('Book One'))]);
    writeBook('Book Three', 3, [designed('wren', 'one-uuid', follows('Book Two'))]);
    const no = await post('Book Two', 'wren/decline-voice-link', { fromBookId: bookId('Book One') });
    expect(no.status).toBe(200);
    const res = await post('Book Two', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
    expect(res.status).toBe(200);
    writePt(keyOf('Book Two', 'wren'), 'SEPARATE-VOICE');
    expect(keyOf('Book Three', 'wren')).toBe(keyOf('Book Two', 'wren'));
  };
  const rebaselineFrom = async (t: string) => {
    const res = await post(t, 'wren/voice-override-linked', {
      override: { engine: 'qwen', name: slotName(t, 'wren') },
    });
    expect([res.status, res.body.failed ?? res.text]).toEqual([200, []]);
  };
  const setUnconfirmed = (t: string) => {
    const state = join(bookDir(t), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
  };

  it.each(['copied', 'gone'])('a "Don\'t reuse" voice stays apart once %s by a rebaseline', async (file) => {
    await separatedChain();
    const before = keyOf('Book Three', 'wren');
    setUnconfirmed('Book Two');
    if (file === 'gone') rmSync(qwenVoicePtPath(before));
    await rebaselineFrom('Book Three');
    const moved = keyOf('Book Three', 'wren');
    expect(moved).not.toBe(before);
    await rebaselineFrom('Book One');
    expect(keyOf('Book Three', 'wren')).toBe(moved);
    if (file === 'copied') expect(heard('Book Three', 'wren')).toBe('SEPARATE-VOICE');
  });

  it('a "Don\'t reuse" voice copied past an unreadable book stays apart once Two is deleted', async () => {
    await separatedChain();
    const before = keyOf('Book Three', 'wren');
    writeBook('Broken', 4, []);
    setUnconfirmed('Broken');
    writeFileSync(join(bookDir('Broken'), '.audiobook', 'cast.json'), '{ not json');
    try {
      await rebaselineFrom('Book Two');
      expect(keyOf('Book Three', 'wren')).not.toBe(before);
      rmSync(bookDir('Book Two'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await rebaselineFrom('Book One');
      expect(heard('Book Three', 'wren')).toBe('SEPARATE-VOICE');
    } finally {
      rmSync(bookDir('Broken'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('a request naming the voice of a row with no slot is refused while the voices folder is away', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writeBook('Book One', 1, [designed('wren', 'wren-uuid')]);
    setUnconfirmed('Book One');
    const linked = { matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', confidence: 1 } };
    writeBook('Book Two', 2, [row('wren', { voiceUuid: 'wren-uuid', ...linked })]);
    const before = readRows('Book Two');
    const folder = dirname(qwenVoicePtPath('qwen-wren-uuid'));
    renameSync(folder, `${folder}-away`);
    try {
      const res = await post('Book Two', 'wren/voice-override-linked', {
        override: { engine: 'qwen', name: 'qwen-wren-uuid' },
      });
      expect(res.status).toBe(207);
      expect(res.body.failed[0].error).toContain('voices folder');
      expect(readRows('Book Two')).toEqual(before);
    } finally {
      renameSync(`${folder}-away`, folder);
    }
  });
});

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

  /* Every start look, in four parts so that each case fits the default timeout on a busy box. */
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

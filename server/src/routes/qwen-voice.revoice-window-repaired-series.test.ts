/* #6712 -- a repaired book and the next re-voice from the window. New cases about a book that was
   repaired after a design passed it go here; see the header of qwen-voice.revoice-window.test.ts
   for the rest.
   Shared mocks and fixtures: __test-helpers__/qwen-voice-revoice-window.ts. */
import {
  lockFault,
  unlistable,
  QWEN_KEY,
  ZERO,
  ONE,
  TWO,
  THREE,
  type Row,
  workspaceRoot,
  app,
  separated,
  renders,
  bookDir,
  file,
  bookId,
  readRow,
  writeBook,
  writeVoice,
  wren,
  bob,
  on,
  follows,
  heard,
  post,
  design,
  approve,
  updatedBooks,
  voiceFiles,
  expectKept,
  entry,
  setupRevoiceApp,
  reset,
  BOB,
  withBob,
  type Kind,
  kinds,
  ways,
  repairable,
  revoice,
  reuse,
  sounds,
} from './__test-helpers__/qwen-voice-revoice-window.js';
import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

/* Many rounds of real work in one test: a stalled CI machine outlasts the 15 s default (#7101). */
vi.setConfig({ testTimeout: 60_000 });

setupRevoiceApp();

describe('a repaired book and the next re-voice (#6712)', () => {
  it.each(Object.keys(kinds).flatMap((kind) => [TWO, THREE].map((t) => [kind, t] as const)))(
    '%s, re-voiced again from %s',
    async (kind, from) => {
      const { make, clone, apartFromThree, apart = [] } = kinds[kind];
      await make();
      const repair = repairable(THREE);
      const first = await design();
      await approve(first.body.voiceId);
      repair();

      if (from === THREE && apartFromThree) {
        const { words } = await revoice(THREE);
        expect(sounds()).toEqual(['DESIGN-1', 'DESIGN-1', words]);
        return;
      }
      const made = await design({}, from);
      expect([made.status, made.body.error]).toEqual([200, undefined]);
      const res = await approve(made.body.voiceId, from);
      expect(updatedBooks(res)).toEqual(expect.arrayContaining(clone ? [TWO, THREE] : [ONE, TWO, THREE]));
      expect(sounds()).toEqual([clone ? 'CLONED-ENTRY' : 'DESIGN-2', 'DESIGN-2', 'DESIGN-2']);
      for (const [t, id, words] of apart) expect([t, id, heard(t, id)]).toEqual([t, id, words]);
    },
  );

  /* #6597 -- Wren plays Bob's file and is marked "Not the same character" as him. The re-voice that
     passed the broken book moved her off; once repaired, it is still on his file. */
  const onBobs: Record<string, { wren: () => Row; rest: () => Row; bobIn: string }> = {
    'with followers, a voice of her own': {
      wren: () => on('u-bob', { voiceId: 'wren', ownVoiceId: 'wren' }),
      rest: () => on('u-bob', { voiceId: 'wren' }),
      bobIn: ZERO,
    },
    'with followers, a voice of her own beside her link to an earlier book': {
      wren: () => on('u-bob', { voiceId: 'wren', ownVoiceId: 'wren', ...follows(ZERO) }),
      rest: () => on('u-bob', { voiceId: 'wren' }),
      bobIn: ZERO,
    },
    "with followers, a voice of her own under Bob's link id": {
      wren: () => on('u-bob', { voiceId: 'bob', ownVoiceId: 'bob' }),
      rest: () => on('u-bob', { voiceId: 'bob' }),
      bobIn: ONE,
    },
    'with a borrowed link': {
      wren: () => on('u-bob', { voiceId: 'bob' }),
      rest: () => on('u-bob', { voiceId: 'bob' }),
      bobIn: ONE,
    },
    'with followers, no mark of her own': {
      wren: () => on('u-bob'),
      rest: () => on('u-bob'),
      bobIn: ZERO,
    },
  };
  /* The books on disk, Book Three broken; answers its repair. */
  const onBobsFile = (kind: string): (() => void) => {
    const { wren: hers, rest, bobIn } = onBobs[kind];
    const marked = { notLinkedTo: [{ bookId: bookId(bobIn), characterId: 'bob' }] };
    withBob();
    writeVoice('qwen-u-zero', 'ZERO-VOICE');
    writeBook(ONE, [wren({ ...hers(), ...marked }), ...(bobIn === ONE ? [bob(BOB)] : [])]);
    for (const t of [TWO, THREE]) writeBook(t, [wren({ ...rest(), ...follows(ONE), ...marked })]);
    writeBook(ZERO, [wren(on('u-zero')), ...(bobIn === ZERO ? [bob(BOB)] : [])]);
    return repairable(THREE);
  };
  const uses: Record<string, () => Promise<unknown>> = {
    'the window': async () => {
      const { words } = await revoice(THREE);
      expect(sounds()).toEqual([words, words, words]);
    },
    'the drawer': async () => {
      expect((await design({ moveOffUnreadable: false }, THREE)).status).toBe(200);
      expect(heard(THREE)).toBe(`DESIGN-${renders}`);
    },
  };
  it.each(Object.keys(onBobs).flatMap((kind) => Object.keys(uses).map((way) => [kind, way] as const)))("marked different from Bob, on his file, %s: a design from %s in the repaired book leaves his voice alone", async (kind, way) => {
    const { bobIn } = onBobs[kind];
    const repair = onBobsFile(kind);
    await revoice(ONE);
    expect(heard(bobIn, 'bob')).toBe('BOB-VOICE');
    repair();
    expect(heard(THREE)).toBe('BOB-VOICE');

    await uses[way]();

    expect(heard(bobIn, 'bob')).toBe('BOB-VOICE');
  });

  it.each(Object.keys(onBobs))('marked different from Bob, on his file, %s: a design of Bob leaves her as she sounds', async (kind) => {
    const { bobIn } = onBobs[kind];
    const repair = onBobsFile(kind);
    const { words } = await revoice(ONE);
    repair();

    const made = await post(bobIn, 'bob/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'bob' });
    expect([made.status, made.body.error]).toEqual([200, undefined]);

    expect(heard(bobIn, 'bob')).toBe(`DESIGN-${renders}`);
    expect(sounds()).toEqual([words, words, 'BOB-VOICE']);
  });

  const dontReuse = Object.keys(kinds).filter((kind) => kinds[kind].declined);
  it.each(dontReuse.flatMap((kind) => ['still broken', 'repaired first'].map((when) => [kind, when] as const)))(
    '%s: a move that stops after Book Two, tried again with Book Three %s, leaves nobody behind',
    async (kind, when) => {
      const { make, apart = [] } = kinds[kind];
      await make();
      const was = readRow(TWO).voiceUuid;
      const repair = repairable(THREE);
      lockFault.when = (dir) => dir === bookDir(ONE) && readRow(TWO).voiceUuid !== was;
      expect((await design()).status).toBe(500);
      expect(lockFault.when).toBeUndefined();
      expect(readRow(TWO).voiceUuid).not.toBe(readRow(ONE).voiceUuid);

      if (when === 'repaired first') repair();
      const { res, words } = await revoice(ONE);
      const all = when === 'repaired first' ? [ONE, TWO, THREE] : [ONE, TWO];
      expect(updatedBooks(res)).toEqual(expect.arrayContaining(all));
      for (const t of all) expect([t, heard(t)]).toEqual([t, words]);
      for (const [t, id, sound] of apart) expect([t, id, heard(t, id)]).toEqual([t, id, sound]);
    },
  );

  it.each([
    ['the book between two others', TWO, ONE, () => writeBook(THREE, [wren({ ...readRow(THREE), ...follows(TWO) })])],
    ['the book the others follow', ONE, TWO, () => {}],
  ] as const)('%s is the broken one: the other two get the voice, and it joins once repaired', async (_label, broken, from, relink) => {
    await reuse();
    relink();
    const before = voiceFiles();
    const repair = repairable(broken);
    const first = await revoice(from);
    expectKept(before);
    expect(first.res.body.unreadableBooks).toEqual([broken]);
    for (const t of [ONE, TWO, THREE].filter((b) => b !== broken)) expect([t, heard(t)]).toEqual([t, first.words]);
    repair();
    expect(heard(broken)).toBe('SEPARATE-VOICE');
    const { words } = await revoice(from);
    expect(sounds()).toEqual([words, words, words]);
    expect(heard(ZERO)).toBe('WREN-VOICE');
  });

  it('she now follows a book that follows the one she was separated from: her own followers still join', async () => {
    const half = 'Book Half';
    await reuse();
    writeBook(half, [wren(on('u1', follows(ZERO)))]);
    writeBook(ONE, [wren({ ...readRow(ONE), ...follows(half) })]);
    const repair = repairable(THREE);
    await revoice(ONE);
    repair();
    const { words } = await revoice(ONE);
    expect(sounds()).toEqual([words, words, words]);
    expect([heard(ZERO), heard(half)]).toEqual(['WREN-VOICE', 'WREN-VOICE']);
  });

  it('an Approve with no new design leaves the old voice to the broken book, which joins once repaired', async () => {
    await reuse();
    const own = `qwen-${readRow(ONE).voiceUuid}`;
    const repair = repairable(THREE);
    expect((await approve(own)).body.unreadableBooks).toEqual([THREE]);
    for (const t of [ONE, TWO]) expect(`qwen-${readRow(t).voiceUuid}`).not.toBe(own);
    repair();
    const { words } = await revoice(ONE);
    expect(sounds()).toEqual([words, words, words]);
  });

  /* The user separates people after the app split the voice: that always wins. */
  const separations: Array<[string, () => Promise<unknown> | void]> = [
    ['Book Three declined Book One', () => post(THREE, 'wren/decline-voice-link', { fromBookId: bookId(ONE) })],
    ['Book One declined Book Three', () => post(ONE, 'wren/decline-voice-link', { fromBookId: bookId(THREE) })],
    [
      'Book Three was linked by hand to another person',
      () => {
        const link = { bookId: bookId(ONE), characterId: 'bob', confidence: 1 };
        writeBook(THREE, [wren({ ...readRow(THREE), matchedFrom: link })]);
      },
    ],
    [
      'the two were marked as different people',
      () => {
        writeBook(THREE, [wren({ ...readRow(THREE), notLinkedTo: [{ bookId: bookId(ONE), characterId: 'wren' }] })]);
      },
    ],
    [
      'Book Three declined the voice Book One is on, from another book',
      () => {
        const mark = { declinedVoiceFrom: [bookId(ZERO)], declinedVoiceUuids: [readRow(ONE).voiceUuid] };
        writeBook(THREE, [wren({ ...readRow(THREE), ...mark })]);
      },
    ],
    [
      'Book Three was given another voice',
      () => {
        withBob();
        writeBook(THREE, [wren({ ...readRow(THREE), ...BOB })]);
      },
    ],
  ];
  it.each(separations.flatMap(([label, act]) => [ONE, TWO].map((from) => [label, from, act] as const)))(
    '%s after the repair: a re-voice from %s leaves her apart',
    async (_label, from, act) => {
      await reuse();
      const repair = repairable(THREE);
      await revoice(ONE);
      repair();
      await act();
      const words = heard(THREE);
      const { res } = await revoice(from);
      expect(updatedBooks(res)).not.toContain(THREE);
      expect(heard(THREE)).toBe(words);
      expect(heard(ONE)).toBe(heard(TWO));
    },
  );

  /* A voice the user gives a row is hers alone, whenever it was given. `control`: the same steps
     with every book readable; a book it does not reach, a broken book must not make it reach. */
  const gives: Record<string, (t: string) => Promise<{ status: number }>> = {
    'a My voices entry for "Only this book"': async (t) => {
      await entry('lib-9', 'designed');
      const confirm = { replace: true, switchEngine: true, series: 'book' };
      const body = { bookId: bookId(t), characterId: 'wren', modelKey: QWEN_KEY, confirm };
      return request(app).post('/api/voice-library/lib-9/assign').send({ ...body, confirmLastVoice: true });
    },
    'a copy of another voice': async (t) => {
      writeVoice('qwen-u-cara', 'CARA-VOICE');
      writeBook('Book Cara', [wren(on('u-cara', { id: 'cara', name: 'Cara' }))], { series: 'The Salt Road' });
      return post(t, 'wren/copy-voice', { sourceBookId: bookId('Book Cara'), sourceCharacterId: 'cara', replace: true });
    },
    'a "Don\'t reuse"': async (t) => {
      const fromBookId = readRow(t).matchedFrom?.bookId ?? bookId(t === ONE ? TWO : ONE);
      return post(t, 'wren/decline-voice-link', { fromBookId });
    },
  };
  type When = 'before' | 'while' | 'after';
  const voiceOf = (t: string) => {
    const { voiceUuid, overrideTtsVoices } = readRow(t);
    return { voiceUuid, overrideTtsVoices, words: heard(t) };
  };
  async function played(make: Kind['make'], chain: boolean, way: string, row: string, from: string, when: When, broken?: string) {
    vi.restoreAllMocks();
    reset();
    await make();
    if (chain) writeBook(THREE, [wren({ ...readRow(THREE), ...follows(TWO) })]);
    const give = async () => (await gives[way](row)).status;
    let given = when === 'before' ? await give() : 0;
    const repair = broken ? repairable(broken) : () => {};
    const first = await design({}, from);
    await approve(first.body.voiceId, from);
    if (when === 'while') given = await give();
    repair();
    if (when === 'after') given = await give();
    const before = voiceOf(row);
    const made = await design({}, from);
    const res = await approve(made.body.voiceId, from);
    return { given, updated: updatedBooks(res), before, after: voiceOf(row) };
  }
  /* Each step costs two designs, so the broken book is the one with the given voice, or while it is
     given the third one, and only one kind is listed. */
  const ALL = [ONE, TWO, THREE];
  const kind = 'a "Don\'t reuse" voice';
  const givenTo = [[false, Object.keys(gives)[0]], ...Object.keys(gives).map((way) => [true, way])] as Array<[boolean, string]>;
  /* One test per row and moment: all of them in one went over the time limit on Windows CI. */
  const moments = ALL.flatMap((row) => (['before', 'while', 'after'] as const).map((when) => [row, when] as const));
  it.each(givenTo.flatMap(([chain, way]) => moments.map(([row, when]) => [chain, way, row, when] as const)))(
    'a "Don\'t reuse" voice (a chain: %s): %s given to %s (%s the break) is never taken away by a re-voice of another',
    async (chain, way, row, when) => {
      const taken: string[] = [];
      for (const from of ALL.filter((t) => t !== row)) {
        const broken = when === 'while' ? ALL.find((t) => t !== row && t !== from) : row;
        const got = await played(kinds[kind].make, chain, way, row, from, when, broken);
        const label = `${row} ${when} from ${from}`;
        /* Beside a broken book of hers some of these answer an error and write nothing. */
        if (when === 'while' && got.given !== 200) continue;
        expect([label, got.given]).toEqual([label, 200]);
        if (!got.updated.includes(row)) {
          if (JSON.stringify(got.before) !== JSON.stringify(got.after)) taken.push(`${label}: changed`);
          continue;
        }
        const control = await played(kinds[kind].make, chain, way, row, from, when);
        if (!control.updated.includes(row)) taken.push(`${label}: joined`);
      }
      expect(taken).toEqual([]);
    },
  );

  it('a design from the drawer separates her beside a book that lost its file, which joins once restored', async () => {
    await kinds['a "Don\'t reuse" mark from before the records, on the voice it declined'].make();
    const bytes = readFileSync(file(THREE, 'cast.json'));
    ways['a missing cast.json'](THREE);
    expect((await design({ moveOffUnreadable: false })).status).toBe(200);
    expect(readRow(ONE).voiceUuid).not.toBe('u1');
    writeFileSync(file(THREE, 'cast.json'), bytes);
    const { words } = await revoice(ONE);
    expect(sounds()).toEqual([words, words, words]);
    expect(heard(ZERO)).toBe('WREN-VOICE');
  });

  it('a separation that leaves nobody behind records no split', async () => {
    await kinds['a "Don\'t reuse" mark from before the records, on the voice it declined'].make();
    expect((await design({ moveOffUnreadable: false })).status).toBe(200);
    expect(readRow(ONE).voiceUuid).not.toBe('u1');
    expect(separated.readSplitFromSync(readRow(ONE).voiceUuid)).toEqual([]);
  });

  it('a "Don\'t reuse" pressed while a book had lost its file stays: that book does not take her back', async () => {
    await reuse();
    writeBook(THREE, [wren({ ...readRow(THREE), ...follows(TWO) })]);
    const bytes = readFileSync(file(THREE, 'cast.json'));
    ways['a missing cast.json'](THREE);
    expect((await post(TWO, 'wren/decline-voice-link', { fromBookId: bookId(ONE) })).status).toBe(200);
    writeFileSync(file(THREE, 'cast.json'), bytes);
    const { res } = await revoice(THREE);
    expect(updatedBooks(res)).not.toContain(TWO);
    expect(heard(TWO)).toBe('SEPARATE-VOICE');
  });

  it('a voice designed for a book before its cast was confirmed is hers alone, also once confirmed', async () => {
    await reuse();
    writeBook(THREE, [readRow(THREE)], { castConfirmed: false });
    const repair = repairable(TWO);
    expect((await design({}, THREE)).status).toBe(200);
    repair();
    writeBook(THREE, [readRow(THREE)]);
    const words = heard(THREE);
    const { res } = await revoice(ONE);
    expect(updatedBooks(res)).not.toContain(THREE);
    expect(heard(THREE)).toBe(words);
  });

  it('a "Don\'t reuse" pressed in the repaired book leaves her on the voice only she is on now', async () => {
    await reuse();
    const repair = repairable(THREE);
    await revoice(ONE);
    repair();
    const { voiceUuid } = readRow(THREE);
    expect((await post(THREE, 'wren/decline-voice-link', { fromBookId: bookId(ONE) })).status).toBe(200);
    expect(readRow(THREE).voiceUuid).toBe(voiceUuid);
  });

  it.each([
    ['the voice Book One is on now', (): string => readRow(ONE).voiceUuid],
    ['a voice only Book One was on before', (): string => separated.readSplitFromSync(readRow(ONE).voiceUuid)[0].replace('qwen-', '')],
  ] as const)('Book Three declined %s: a re-voice of either leaves the other', async (_label, uuid) => {
    for (const from of [ONE, THREE]) {
      await reuse();
      const repair = repairable(THREE);
      await revoice(ONE);
      repair();
      const mark = { declinedVoiceFrom: [bookId(ZERO)], declinedVoiceUuids: [uuid()] };
      writeBook(THREE, [wren({ ...readRow(THREE), ...mark })]);
      const other = from === ONE ? THREE : ONE;
      const { res } = await revoice(from);
      expect([from, updatedBooks(res).includes(other)]).toEqual([from, false]);
    }
  });

  it('a My voices entry assigned to the repaired row without the question stays', async () => {
    await reuse();
    const repair = repairable(THREE);
    await revoice(ONE);
    repair();
    await entry('lib-9', 'designed');
    const body = { bookId: bookId(THREE), characterId: 'wren', modelKey: QWEN_KEY };
    expect((await request(app).post('/api/voice-library/lib-9/assign').send({ ...body, confirmLastVoice: true })).status).toBe(200);
    const { res } = await revoice(ONE);
    expect(updatedBooks(res)).not.toContain(THREE);
    expect(heard(THREE)).toBe('DESIGNED-ENTRY');
  });

  it.each([
    ['a readable book was on the first copy, so the second one names it', [ONE], [ONE, TWO, THREE]],
    ['nobody readable was on the first copy: neither record leads to the other voice', [ONE, THREE], [ONE, THREE]],
  ] as const)('two halves split one after the other: %s', async (_label, broken, reached) => {
    await reuse();
    const repairs = broken.map((t) => repairable(t));
    await revoice(TWO);
    for (const repair of repairs) repair();
    const again = repairable(TWO);
    await revoice(ONE);
    again();
    const { res } = await revoice(ONE);
    expect(updatedBooks(res).sort()).toEqual([...reached].sort());
  });

  it('a folder of another author that cannot be listed: Approve saves, and joins nobody more', async () => {
    await reuse();
    const repair = repairable(THREE);
    await revoice(ONE);
    repair();
    unlistable.dir = join(workspaceRoot, 'books', 'Somebody Else');
    mkdirSync(unlistable.dir, { recursive: true });
    const res = await approve(`qwen-${readRow(ONE).voiceUuid}`);
    expect([res.status, res.body.failed]).toEqual([200, []]);
    expect(updatedBooks(res)).toEqual([ONE, TWO]);
    expect(heard(THREE)).toBe('SEPARATE-VOICE');
  });

  it.each([
    ['Book Three is marked as somebody else than Book One', THREE, () => ({ notLinkedTo: [{ bookId: bookId(ONE), characterId: 'wren' }] })],
    ['Book One is marked as somebody else than Book Three', ONE, () => ({ notLinkedTo: [{ bookId: bookId(THREE), characterId: 'wren' }] })],
    ['Book Three declined Book One', THREE, () => ({ declinedVoiceFrom: [bookId(ONE)] })],
    ['Book One declined Book Three', ONE, () => ({ declinedVoiceFrom: [bookId(THREE)] })],
  ] as const)('%s, and follows the broken book between them: a design from Book One leaves her voice', async (_label, t, mark) => {
    await reuse();
    writeBook(THREE, [wren({ ...readRow(THREE), ...follows(TWO) })]);
    writeBook(t, [wren({ ...readRow(t), ...mark() })]);
    repairable(TWO);
    expect((await design()).status).toBe(200);
    expect([heard(ONE), heard(THREE)]).toEqual(['DESIGN-1', 'SEPARATE-VOICE']);
  });

  /* No book was ever unreadable: a "Don't reuse" voice is shared with nobody new. */
  it('with every book readable, a "Don\'t reuse" character stays apart from both sides', async () => {
    await reuse();
    /* A later book that follows her, with a voice of its own. */
    withBob();
    writeBook(THREE, [wren({ ...BOB, ...follows(ONE) })]);
    const { res, words } = await revoice(ONE);
    expect(updatedBooks(res)).toEqual([ONE, TWO]);
    expect([ZERO, ONE, TWO, THREE].map((t) => heard(t))).toEqual(['WREN-VOICE', words, words, 'BOB-VOICE']);
    const other = await revoice(ZERO);
    expect(updatedBooks(other.res)).not.toContain(ONE);
    expect(updatedBooks(other.res)).not.toContain(TWO);
    expect([heard(ONE), heard(TWO)]).toEqual([words, words]);
  });
});

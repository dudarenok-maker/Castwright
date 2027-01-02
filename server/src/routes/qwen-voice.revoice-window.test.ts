/* #6601 -- a design from the re-voice window beside a book of the series that cannot be read:
   it changes no byte of a voice file that book may use, whatever kind of voice the row has and
   whatever is wrong with the book. Approve then puts the readable books on the new voice, and
   nobody else loses a voice. Driven through the real design and approve routes.
   This file holds the first ten kinds of voice, the other ways a design can go (a refused design,
   a respelled series, a follower on a My voice, the design's mint); new cases about those go here.
   The other kinds and a book whose cast is not confirmed are in
   qwen-voice.revoice-window-unconfirmed.test.ts, a repaired book and the next re-voice in
   qwen-voice.revoice-window-repaired-series.test.ts.
   Shared mocks and fixtures: __test-helpers__/qwen-voice-revoice-window.ts. */
import {
  renameFault,
  hook,
  hidden,
  scanHook,
  QWEN_KEY,
  ZERO,
  ONE,
  TWO,
  THREE,
  type Row,
  app,
  separated,
  renders,
  folders,
  bookDir,
  file,
  bookId,
  readRow,
  readPt,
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
  voiceFiles,
  expectKept,
  entry,
  setupRevoiceApp,
  series,
  assignToOneAlone,
  BOB,
  withBob,
  kinds,
  ways,
  unreadableBookCases,
} from './__test-helpers__/qwen-voice-revoice-window.js';
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import request from 'supertest';

setupRevoiceApp();

unreadableBookCases(Object.keys(kinds).slice(0, 10));

it('a "Don\'t reuse" pressed as a design lands does not discard the design (#6712)', async () => {
  series(on('u1', follows(ZERO)), on('u1'));
  writeBook(ZERO, [wren(on('u1'))]);
  /* The library is being read, after the render. */
  let declined: Promise<{ status: number }> | undefined;
  scanHook.run = async () => {
    if (!renders) return;
    scanHook.run = undefined;
    declined = post(ONE, 'wren/decline-voice-link', { fromBookId: bookId(ZERO) }).then((r) => r);
    await declined;
  };
  const res = await design({ moveOffUnreadable: false });
  expect((await declined)?.status).toBe(200);
  expect([res.status, res.body.error]).toEqual([200, undefined]);
  expect([ZERO, ONE, TWO, THREE].map((t) => heard(t))).toEqual(['WREN-VOICE', 'DESIGN-1', 'DESIGN-1', 'DESIGN-1']);
});

/* The window and the refusal of any other design (#6429) go by the same list of books. */
it.each(Object.keys(ways))('a design from the drawer is refused beside %s', async (way) => {
  series(on('u1'));
  ways[way](THREE);
  const before = voiceFiles();
  const res = await design({ moveOffUnreadable: false });
  expect(res.status).toBe(500);
  expect(res.body.error).toMatch(/Book Three" could not be read/);
  expectKept(before);
});

describe('a broken book whose series name is spelled differently (#6712)', () => {
  const respell = (name: string) => {
    const state = JSON.parse(readFileSync(file(THREE, 'state.json'), 'utf8'));
    writeFileSync(file(THREE, 'state.json'), JSON.stringify({ ...state, series: name }));
    ways['a broken cast.json'](THREE);
  };
  const spellings = ['The hollow tide', ' The Hollow Tide ', 'The Hollow Tide.'];

  /* A rebaseline does not reach it when it can be read, so the window must not promise it will. */
  it.each(spellings)('"%s": its voice is kept, and the window does not say it joins', async (name) => {
    series(on('u1'));
    respell(name);
    const before = voiceFiles();
    const panel = await design({ moveOffUnreadable: false });
    expect(panel.status).toBe(500);
    expect(panel.body.error).toMatch(/Book Three" could not be read/);
    const res = await design();
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect((await approve(res.body.voiceId)).body.unreadableBooks).toEqual([]);
    expectKept(before);
  });

  it('it lies in another folder: nobody of this series was given its voices', async () => {
    series(on('u1'));
    rmSync(bookDir(THREE), { recursive: true, maxRetries: 5, retryDelay: 100 });
    folders.set(THREE, 'Elsewhere');
    writeBook(THREE, [wren(on('u1'))]);
    respell('The hollow tide');
    const panel = await design({ moveOffUnreadable: false });
    expect([panel.status, panel.body.voiceId]).toEqual([200, 'qwen-u1']);
  });

  it.each([{ series: 1984 }, { author: 7 }, { series: { a: 1 } }, { author: null }])(
    'a book whose state.json has %o stops nobody',
    async (odd) => {
      series(on('u1'));
      const state = JSON.parse(readFileSync(file(THREE, 'state.json'), 'utf8'));
      writeFileSync(file(THREE, 'state.json'), JSON.stringify({ ...state, ...odd }));
      const panel = await design({ moveOffUnreadable: false });
      expect([panel.status, panel.body.error]).toEqual([200, undefined]);
      const res = await design();
      expect([res.status, res.body.error]).toEqual([200, undefined]);
      expect((await approve(res.body.voiceId)).status).toBe(200);
    },
  );

  it('a different series in the same folder is neither', async () => {
    series(on('u1'));
    respell('The Salt Road');
    const panel = await design({ moveOffUnreadable: false });
    expect([panel.status, panel.body.voiceId]).toEqual([200, 'qwen-u1']);
    expect((await approve('qwen-u1')).body.unreadableBooks).toEqual([]);
  });
});

describe('the ways such a design can go wrong (#6601)', () => {
  /* What the page's "Assign" of Bob's voice writes, made while the voice is being copied. */
  const linkToBob = () => {
    const cast = JSON.parse(readFileSync(file(ONE, 'cast.json'), 'utf8'));
    cast.characters = cast.characters.map((c: Row) =>
      c.id === 'wren' ? wren(on('u-bob', { voiceId: 'bob', matchedFrom: { confidence: 1 } })) : c,
    );
    writeFileSync(file(ONE, 'cast.json'), JSON.stringify(cast));
  };

  it('a link made while the row leaves its voice: the design is not saved over the linked one', async () => {
    series(on('u1'), on('u1'), [bob(BOB)]);
    withBob();
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    Object.assign(hook, { at: 'copied', run: linkToBob });
    const res = await design();
    expect(hook.at).toBe('');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/voice changed while it was being designed/);
    expectKept(before);
    expect(heard(ONE, 'bob')).toBe('BOB-VOICE');
  });

  it('a copy that no row takes is removed (#6712)', async () => {
    writeVoice('qwen-u1', 'WREN-VOICE');
    writeBook(ONE, [wren(on('u1')), bob(BOB)]);
    writeBook(THREE, [wren(on('u1'))]);
    withBob();
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    Object.assign(hook, { at: 'copied', run: linkToBob });
    expect((await design()).status).toBe(500);
    expect(hook.at).toBe('');
    expect(voiceFiles()).toEqual(before);
  });

  it('the same link while a marked group moves, in a design from the drawer', async () => {
    writeVoice('qwen-u1', 'WREN-VOICE');
    withBob();
    const rows = [wren(on('u1', { voiceId: 'cara', ownVoiceId: 'cara' })), bob(BOB), wren(on('u1', { id: 'cara', name: 'Cara' }))];
    writeBook(ONE, rows);
    writeBook(TWO, [wren(on('u1', { voiceId: 'cara', ...follows(ONE) }))]);
    const before = voiceFiles();
    Object.assign(hook, { at: 'copied', run: linkToBob });
    const res = await design({ moveOffUnreadable: false });
    expect(hook.at).toBe('');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/voice changed while it was being designed/);
    expectKept(before);
  });

  it('the same link just before a row leaves a My voices entry', async () => {
    await entry('lib-1', 'designed');
    withBob();
    writeBook(ONE, [wren(on('lib-1')), bob(BOB)]);
    const before = voiceFiles();
    Object.assign(hook, { at: 'rendering', run: linkToBob });
    const res = await design();
    expect(hook.at).toBe('');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/voice changed while it was being designed/);
    expectKept(before);
  });

  it('a book renamed while the rows move is found again, and nobody is left behind', async () => {
    series(on('u1'));
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    Object.assign(hook, {
      at: 'copied',
      run: () => {
        const state = JSON.parse(readFileSync(file(TWO, 'state.json'), 'utf8'));
        writeFileSync(file(TWO, 'state.json'), JSON.stringify({ ...state, bookId: `${state.bookId}-renamed` }));
      },
    });
    const res = await design();
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expectKept(before);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGN-1', 'DESIGN-1']);
  });

  const markedGroup = () =>
    series(on('u1', { voiceId: 'bob', ownVoiceId: 'bob' }), on('u1', { voiceId: 'bob' }), [bob(on('u1'))]);
  /* Look 0 is leaveUnreadableKey's own read of the row, look 1 the one that asks whether a broken
     book is on the voice. */
  it.each(
    [0, 1].flatMap((skip) => [
      ['an ordinary shared voice', () => series(on('u1')), skip] as const,
      ['a marked group with followers', markedGroup, skip] as const,
    ]),
  )('%s, her own cast.json hidden once (case %#): the design is saved (#6665)', async (_kind, make, skip) => {
    make();
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    Object.assign(hidden, { from: 'leaveUnreadableKey', end: `${ONE}/.audiobook/cast.json`, skip });
    const res = await design();
    expect(hidden.from).toBe(''); // the fault fired
    expectKept(before);
    expect([res.status, res.body.error]).toEqual([200, undefined]);
  });

  it('a clone’s entry, hidden for one look while the row leaves its voice, is not copied (#6665)', async () => {
    await entry('lib-c', 'cloned');
    series(on('lib-c'));
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    Object.assign(hidden, { from: 'leaveUnreadableKey', end: 'voice-library/lib-c', skip: 0 });
    const res = await design();
    expect(hidden.from).toBe('');
    expect(voiceFiles()).toEqual(before);
    expect(res.body.error).toMatch(/My voices file that cannot be copied/);
  });

  /* A clone whose slot lost its library id: only its mark still says what it is. */
  const damagedClone = {
    voiceUuid: 'u1',
    overrideTtsVoices: { qwen: { name: 'qwen-u1', provenance: 'cloned' } },
  };

  it('a clone that lost its library id is refused before anything is rendered, and keeps its mark', async () => {
    series(damagedClone, on('u1'));
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    const row = readRow(ONE);
    const res = await design();
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/My voices file that cannot be copied/);
    expect(renders).toBe(0);
    expectKept(before);
    expect(readRow(ONE)).toEqual(row);
  });

  it('a follower that is such a clone is left as it is', async () => {
    series(on('u1'));
    writeBook(TWO, [wren({ ...damagedClone, ...follows(ONE) })]);
    ways['a broken cast.json'](THREE);
    const row = readRow(TWO);
    expect((await design()).status).toBe(200);
    expect(readRow(TWO)).toEqual(row);
  });

  it('a Regenerate that moved the row and then failed: Approve takes the design before it', async () => {
    series(on('u1'));
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    const first = await design();
    renameFault.staged = true;
    expect((await design()).status).not.toBe(200);
    renameFault.staged = false;
    expect(`qwen-${readRow(ONE).voiceUuid}`).not.toBe(first.body.voiceId);
    const res = await approve(first.body.voiceId);
    expect([res.status, res.body.failed]).toEqual([207, []]);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGN-1', 'DESIGN-1']);
    expectKept(before);
  });

  it('a book whose own cast is not confirmed leaves the voice too, alone', async () => {
    series(on('u1'));
    writeBook(ONE, [wren(on('u1'))], { castConfirmed: false });
    await separated.recordSeparatedVoice('u1', { bookId: bookId(ONE), editEpoch: '' });
    ways['a missing cast.json'](THREE);
    const before = voiceFiles();
    expect((await design()).status).toBe(200);
    expectKept(before);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGN-1', 'WREN-VOICE']);
  });

  it.each([
    ['a folder with none of its files', () => ['state.json', 'manuscript-edits.json'].forEach((f) => rmSync(file(THREE, f)))],
    ['a book whose cast is not confirmed yet', () => writeBook(THREE, [], { castConfirmed: false })],
  ])('%s is not a book that cannot be read', async (_label, make) => {
    series(on('u1'));
    make();
    rmSync(file(THREE, 'cast.json'));
    const res = await design();
    expect(res.body.voiceId).toBe('qwen-u1');
    const saved = await approve('qwen-u1');
    expect([saved.status, saved.body.unreadableBooks]).toEqual([200, []]);
  });

  /* Approve never reaches it, so it is not named; its rows may be on the voice all the same. */
  it('an unconfirmed book with a broken cast.json keeps its voice and is not named', async () => {
    series(on('u1'));
    writeBook(THREE, [], { castConfirmed: false });
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    const res = await design();
    expect(res.status).toBe(200);
    expectKept(before);
    expect((await approve(res.body.voiceId)).body.unreadableBooks).toEqual([]);
  });
});

/* #6597 against #6601 -- Book Two was moved along by the window, so she is not "left behind"
   while Book One's slot still names the My voice. An assignment with no window design after it
   is the user's choice, and protects her. */
describe('a follower the window moved along with a character on a My voice (#6597, #6776)', () => {
  const assign = async (voiceUuid: string) => {
    const res = await request(app)
      .post(`/api/voice-library/${voiceUuid}/assign`)
      .send({ bookId: bookId(ONE), characterId: 'wren', modelKey: QWEN_KEY, confirmLastVoice: true });
    expect(res.status).toBe(200);
  };
  const drawer = () => design({ moveOffUnreadable: false });
  const stateJson = () => readFileSync(file(THREE, 'state.json'));
  async function onMyVoice() {
    await kinds['a My voices entry, assigned over a "Don\'t reuse" voice'].make();
    const good = stateJson();
    ways['a broken state.json'](THREE);
    return () => writeFileSync(file(THREE, 'state.json'), good);
  }

  it('Regenerate twice, then Approve: both play the last design', async () => {
    await onMyVoice();
    const before = voiceFiles();
    let name = '';
    for (let i = 0; i < 3; i++) name = (await design()).body.voiceId;
    expectKept(before);
    const res = await approve(name);
    expect([res.status, res.body.failed]).toEqual([207, []]);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGN-3', 'DESIGN-3']);
  });

  it('the window closed without Approve: a later design of the character still takes her along', async () => {
    const repair = await onMyVoice();
    await design();
    await design();
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGNED-ENTRY', 'DESIGN-2']);
    repair();
    expect((await drawer()).status).toBe(200);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGNED-ENTRY', 'DESIGN-3']);
  });

  it('a My voice assigned after the window: her next design leaves the follower as she was', async () => {
    const repair = await onMyVoice();
    const name = (await design()).body.voiceId;
    await approve(name);
    repair();
    await entry('lib-2', 'designed');
    await assign('lib-1');
    const two = heard(TWO);
    expect((await drawer()).status).toBe(200);
    expect(heard(TWO)).toBe(two);
    expect(heard(ONE)).toBe('DESIGNED-ENTRY');
  });

  it('a My voice assigned with no window design, beside a broken book: her file is not written', async () => {
    series(on('u1'));
    await entry('lib-1', 'designed');
    await assignToOneAlone('lib-1');
    ways['a broken state.json'](THREE);
    const before = voiceFiles();
    await drawer();
    expectKept(before);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGNED-ENTRY', 'WREN-VOICE']);
  });

  it('a row that was itself left behind leaves a broken book with her follower, links kept', async () => {
    writeVoice('qwen-u1', 'WREN-VOICE');
    writeVoice('qwen-u0', 'ZERO-VOICE');
    writeBook(ZERO, [wren(on('u0'))]);
    writeBook(ONE, [wren(on('u1', follows(ZERO)))]);
    writeBook(TWO, [wren(on('u1', follows(ONE)))]);
    writeBook(THREE, [wren()]);
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    const res = await design();
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expectKept(before);
    expect([heard(ZERO), heard(TWO)]).toEqual(['ZERO-VOICE', 'DESIGN-1']);
    expect(readRow(ONE).matchedFrom).toEqual(follows(ZERO).matchedFrom);
    expect(readRow(TWO).matchedFrom).toEqual(follows(ONE).matchedFrom);
  });

  it('a left-behind row whose design failed after the move is designed once the broken book is repaired', async () => {
    writeVoice('qwen-u1', 'WREN-VOICE');
    writeVoice('qwen-u0', 'ZERO-VOICE');
    writeBook(ZERO, [wren(on('u0'))]);
    writeBook(ONE, [wren(on('u1', follows(ZERO)))]);
    writeBook(TWO, [bob(on('u1'))]);
    writeBook(THREE, [wren()]);
    const whole = readFileSync(file(THREE, 'cast.json'));
    ways['a broken cast.json'](THREE);
    renameFault.staged = true;
    expect((await design()).status).not.toBe(200);
    renameFault.staged = false;
    expect(readRow(ONE).voiceUuid).not.toBe('u1');
    writeFileSync(file(THREE, 'cast.json'), whole);

    const res = await drawer();

    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect([heard(ONE), heard(TWO, 'bob')]).toEqual([`DESIGN-${renders}`, 'WREN-VOICE']);
  });

  it('a follower waiting to be analysed again is moved in the carryover with her group', async () => {
    series(on('u1', { voiceId: 'wren', ownVoiceId: 'wren' }), on('u1', { voiceId: 'wren' }));
    renameSync(file(TWO, 'cast.json'), file(TWO, 'cast-reuse-carryover.json'));
    const state = JSON.parse(readFileSync(file(TWO, 'state.json'), 'utf8'));
    writeFileSync(file(TWO, 'state.json'), JSON.stringify({ ...state, castConfirmed: false })); // as a re-parse does
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    const res = await design();
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expectKept(before);
    const waiting = JSON.parse(readFileSync(file(TWO, 'cast-reuse-carryover.json'), 'utf8'))
      .characters[0];
    expect(waiting.voiceUuid).toBe(readRow(ONE).voiceUuid);
    expect(waiting.voiceUuid).not.toBe('u1');
    expect(existsSync(file(TWO, 'cast.json'))).toBe(false);
  });
});

/* Plan 317 rows 51 to 57, at the design route's own mint: an equal link id ties nobody. */
describe("a design's mint and a row tied only by the link id (#6776)", () => {
  const shared = { voiceId: 'choir', overrideTtsVoices: { qwen: { name: 'qwen-choir' } } };

  it.each([
    ['another book', TWO],
    ['her own book', ONE],
  ])('leaves Bob in %s on his voice', async (_where, book) => {
    writeVoice('qwen-choir', 'CHOIR-VOICE');
    writeBook(ONE, [wren(shared), ...(book === ONE ? [bob(shared)] : [])]);
    if (book === TWO) writeBook(TWO, [bob(shared)]);
    const res = await design({ moveOffUnreadable: false });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(readRow(book, 'bob')).toEqual(bob(shared));
    expect(heard(book, 'bob')).toBe('CHOIR-VOICE');
    expect(heard(ONE)).toBe('DESIGN-1');
  });

  /* #6609 -- the drawer's job also saves the design; that save writes her row only. The
     full-cast job skips a row that has a voice, so only a first design goes through it. */
  it.each([
    ['another book', TWO],
    ['her own book', ONE],
  ])('leaves Bob in %s untouched through the single design job', async (_where, book) => {
    writeVoice('qwen-choir', 'CHOIR-VOICE');
    writeBook(ONE, [wren(shared), ...(book === ONE ? [bob(shared)] : [])]);
    if (book === TWO) writeBook(TWO, [bob(shared)]);
    const res = await post(ONE, 'wren/design-voice/stream', {
      modelKey: QWEN_KEY,
      persona: 'a bright voice',
      sampleVoiceId: 'wren',
    });
    expect(res.text).toMatch(/"designed"/);
    expect(readRow(book, 'bob')).toEqual(bob(shared));
    expect(heard(book, 'bob')).toBe('CHOIR-VOICE');
  });

  it('leaves Bob on his voice in a book whose cast is not confirmed', async () => {
    writeVoice('qwen-choir', 'CHOIR-VOICE');
    writeBook(ONE, [wren(shared), bob(shared), wren({ ...shared, id: 'wren-2' })], { castConfirmed: false });
    const res = await design({ moveOffUnreadable: false });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect([heard(ONE), heard(ONE, 'bob')]).toEqual(['DESIGN-1', 'CHOIR-VOICE']);
    /* The same person's other row in the book goes along. */
    expect(readRow(ONE, 'wren-2').voiceUuid).toBe(readRow(ONE).voiceUuid);
  });

  it('still takes the same character of another book along', async () => {
    writeVoice('qwen-choir', 'CHOIR-VOICE');
    writeBook(ONE, [wren(shared)]);
    writeBook(TWO, [wren(shared)]);
    expect((await design({ moveOffUnreadable: false })).status).toBe(200);
    expect(heard(TWO)).toBe('DESIGN-1');
  });

  it('still takes a character of another name along whose link leads to her', async () => {
    writeVoice('qwen-choir', 'CHOIR-VOICE');
    writeBook(ONE, [wren(shared)]);
    writeBook(TWO, [bob({ ...shared, ...follows(ONE) })]);
    expect((await design({ moveOffUnreadable: false })).status).toBe(200);
    expect(heard(TWO, 'bob')).toBe('DESIGN-1');
  });

  /* Nobody has a voice yet: the landing of the first design shares it, not the mint. */
  describe('the first design of a voice', () => {
    const designOf = async (t: string, id: string) => {
      const res = await post(t, `${id}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: id });
      expect([res.status, res.body.error]).toEqual([200, undefined]);
      return res.body.voiceId as string;
    };

    it.each([
      ['Wren first, Bob in another book', TWO, 'wren'],
      ['Wren first, Bob in her book', ONE, 'wren'],
      ['Bob first, in another book', TWO, 'bob'],
      ['Bob first, in her book', ONE, 'bob'],
    ])('leaves the other one without a voice, whose own design then keeps it: %s', async (_what, bobIn, first) => {
      writeBook(ONE, [wren({ voiceId: 'bob' }), ...(bobIn === ONE ? [bob()] : [])]);
      if (bobIn === TWO) writeBook(TWO, [bob()]);
      const at = { wren: ONE, bob: bobIn };
      const [mine, theirs] = first === 'wren' ? (['wren', 'bob'] as const) : (['bob', 'wren'] as const);

      const key = await designOf(at[mine], mine);
      expect(readPt(key)).toBe('DESIGN-1');
      const other = await designOf(at[theirs], theirs);
      expect([other === key, readPt(key), readPt(other)]).toEqual([false, 'DESIGN-1', 'DESIGN-2']);
    });

    /* #6609 -- the two jobs that save by voice id afterwards. */
    it.each(
      [
        ['single design', 'wren/design-voice/stream', /"designed"/],
        ['full-cast', 'design', /"character_designed"/],
      ].flatMap(([job, path, done]) => [TWO, ONE].map((bobIn) => ({ job, path, done, bobIn }))),
    )('$job leaves Bob in $bobIn as he was', async ({ path, done, bobIn }) => {
      writeBook(ONE, [wren({ voiceId: 'bob' }), ...(bobIn === ONE ? [bob()] : [])]);
      if (bobIn === TWO) writeBook(TWO, [bob()]);
      const res = await post(ONE, path as string, {
        modelKey: QWEN_KEY,
        persona: 'a bright voice',
        sampleVoiceId: 'wren',
        characterIds: ['wren'],
      });
      expect(res.text).toMatch(done as RegExp);
      expect(readRow(bobIn, 'bob')).toEqual(bob());
      expect(heard(ONE)).toBe('DESIGN-1');
    });

    it.each([
      ['the same character', () => wren({ voiceId: 'bob' }), 'wren'],
      ['one with her name as an alias', () => bob({ aliases: ['Wren'] }), 'bob'],
      ['one whose link leads to her', () => bob(follows(ONE)), 'bob'],
    ])('is still shared with %s in another book', async (_who, row, id) => {
      writeBook(ONE, [wren({ voiceId: 'bob' })]);
      writeBook(TWO, [row()]);
      const key = await designOf(ONE, 'wren');
      expect(`qwen-${readRow(TWO, id).voiceUuid}`).toBe(key);
    });
  });
});

/* #6621 -- an unconfirmed book, a character with her own voice mark on a file that an unlinked
   character of the same book also uses. */
it('an unconfirmed book: a character with her own mark is designed, the other keeps her voice', async () => {
  writeVoice('qwen-u1', 'WREN-VOICE');
  writeBook(ONE, [wren(on('u1', { voiceId: 'wren', ownVoiceId: 'wren' })), bob(on('u1'))], {
    castConfirmed: false,
  });
  const res = await design({ moveOffUnreadable: false });
  expect([res.status, res.body.error]).toEqual([200, undefined]);
  expect([heard(ONE), heard(ONE, 'bob')]).toEqual(['DESIGN-1', 'WREN-VOICE']);
});

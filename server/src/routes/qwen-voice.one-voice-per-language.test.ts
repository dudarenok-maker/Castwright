/* #7011 (owner decision) -- one voice per language: a designed voice has one language in its file, so
   a design is shared only with the books of the series in the same language. Rows of two languages
   that are on one file from before are parted when one of them is designed again, and nobody loses
   the voice she has. Moods and linked characters are in
   qwen-voice.one-voice-per-language.links.test.ts. */
import {
  save,
  lookup,
  hidden,
  ONE,
  TWO,
  THREE,
  FOUR,
  FIVE,
  SIX,
  RU,
  OLD,
  bookDir,
  bookId,
  castPath,
  readRows,
  readRow,
  readPt,
  voiceFiles,
  writeBook,
  writePt,
  row,
  slot,
  sharedFile,
  heard,
  design,
  keep,
  drawerSave,
  linkedSave,
  designed,
  routes,
  setupOneVoicePerLanguageApp,
  expectShared,
  type Row,
} from './__test-helpers__/one-voice-per-language.js';
import { describe, it, expect, vi } from 'vitest';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type request from 'supertest';

setupOneVoicePerLanguageApp();

describe('a voice is shared only within its language (#7011)', () => {
  describe.each(routes)('through %s', (_name, run) => {
    it('gives a first design to the books of its language alone', async () => {
      writeBook(ONE, 1, [row('wren')]);
      writeBook(TWO, 2, [row('wren')], RU);
      writeBook(THREE, 3, [row('wren')], RU);
      writeBook(FOUR, 4, [row('wren')]);
      const before = readRows(TWO);

      await run(ONE);
      expectShared(ONE, FOUR);
      expect(readRows(TWO)).toEqual(before);
      expect(await heard(FOUR)).toBe('DESIGN-1');

      await run(TWO);
      expectShared(TWO, THREE);
      expect(await Promise.all([ONE, TWO, THREE, FOUR].map((t) => heard(t)))).toEqual([
        'DESIGN-1',
        'DESIGN-2',
        'DESIGN-2',
        'DESIGN-1',
      ]);
    });

    it.each([
      ['English', ONE, FOUR, TWO, THREE],
      ['Russian', TWO, THREE, ONE, FOUR],
    ])('parts one file of two languages when the %s row is designed again', async (_l, mine, mate, other, otherMate) => {
      /* The full-cast job passes over a row with a voice. */
      if (_name !== 'the design route') return;
      sharedFile();
      await run(mine);
      expect(await heard(mine)).toBe('DESIGN-1');
      expect(await heard(mate)).toBe('DESIGN-1');
      expect(await heard(other)).toBe('OLD-VOICE');
      expect(await heard(otherMate)).toBe('OLD-VOICE');
      expect(await heard(other, 'angry')).toBe('OLD-ANGRY');
      expectShared(mine, mate);
      expectShared(other, otherMate);
      expect(readRow(other).voiceUuid).not.toBe(readRow(mine).voiceUuid);

      await run(other);
      expect(await heard(mine)).toBe('DESIGN-1');
      expect(await heard(otherMate)).toBe('DESIGN-2');
      expectShared(other, otherMate);
    });
  });

  it.each([
    ['no language', {}],
    ['a null language', { language: null }],
    ['a blank language', { language: ' ' }],
    ['the same language in capitals', { language: 'EN' }],
    ['the same language with a region', { language: 'en-US' }],
  ])('shares as before with a book of %s', async (what, state) => {
    const other = what === 'no language' ? { language: undefined } : state;
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')], other);
    await designed(ONE);
    expectShared(ONE, TWO);
    await designed(ONE);
    expectShared(ONE, TWO);
    expect(await heard(TWO)).toBe('DESIGN-2');
  });

  it.each([
    ['', false],
    [' when no unfinished id can be looked for', true],
  ])('gives designs at once one voice for each language%s', async (_what, fails) => {
    lookup.fails = fails;
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')], RU);
    writeBook(THREE, 3, [row('wren')], RU);
    writeBook(FOUR, 4, [row('wren')]);
    const all = await Promise.all([ONE, TWO, FOUR, THREE].map((t) => design(t)));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expectShared(ONE, FOUR);
    expectShared(TWO, THREE);
    expect(readRow(ONE).voiceUuid).not.toBe(readRow(TWO).voiceUuid);
    expect(voiceFiles()).toHaveLength(2);
  });

  it('gives a design the voice id of one of its language that still lands, whatever language came between', async () => {
    const { withBookOp } = await import('../workspace/book-op-lock.js');
    lookup.fails = true;
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')], RU);
    writeBook(FOUR, 4, [row('wren')]);
    const held: Array<() => void> = (save.held = []);
    const designs: Array<Promise<request.Response>> = [];
    for (const t of [ONE, TWO, FOUR]) {
      designs.push(design(t).then((r) => r));
      await vi.waitFor(() => expect(held).toHaveLength(designs.length), 8000);
    }
    /* A first design lands under the book-op of every book it may share with, so each one waits
       here with the id it took on its row. */
    await withBookOp(bookId(FOUR), async () => {
      for (const [i, t] of [ONE, TWO, FOUR].entries()) {
        held[i]();
        await vi.waitFor(() => expect(readRow(t).voiceUuid).toBeTruthy(), 3000);
      }
    });
    expect((await Promise.all(designs)).map((r) => r.status)).toEqual([200, 200, 200]);
    expectShared(ONE, FOUR);
    expect(voiceFiles()).toHaveLength(2);
  });

  describe('an id whose first design left no file', () => {
    it('is not taken by a book of another language', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: OLD })]);
      writeBook(TWO, 2, [row('wren')], RU);
      await designed(TWO);
      expect(readRow(TWO).voiceUuid).not.toBe(OLD);
      expect(readRow(ONE).voiceUuid).toBe(OLD);
    });

    it('is taken within its language, whatever voice another language has', async () => {
      writePt('qwen-done', 'DONE-VOICE');
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'done', ...slot('done') })]);
      writeBook(TWO, 2, [row('wren', { voiceUuid: OLD })], RU);
      writeBook(THREE, 3, [row('wren')], RU);
      await designed(THREE);
      expect(readRow(THREE).voiceUuid).toBe(OLD);
      expect(await heard(ONE)).toBe('DONE-VOICE');
    });

    it('is not taken while a row of another language is on it too', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: OLD })]);
      writeBook(TWO, 2, [row('wren', { voiceUuid: OLD })], RU);
      writeBook(THREE, 3, [row('wren')], RU);
      await designed(THREE);
      expect(readRow(THREE).voiceUuid).not.toBe(OLD);
    });

    it('is left to the language that designs on it', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: OLD })]);
      writeBook(TWO, 2, [row('wren', { voiceUuid: OLD })], RU);
      await designed(ONE);
      await designed(TWO);
      expect(await heard(ONE)).toBe('DESIGN-1');
      expect(await heard(TWO)).toBe('DESIGN-2');
    });
  });

  it('copies a voice from before ids for the rows of its language alone', async () => {
    writePt('qwen-wren', 'LEGACY-VOICE');
    writeBook(ONE, 1, [row('wren', slot('wren'))]);
    writeBook(TWO, 2, [row('wren', slot('wren'))], RU);
    writeBook(THREE, 3, [row('wren', slot('wren'))], RU);
    writeBook(FOUR, 4, [row('wren', slot('wren'))]);
    const before = readRows(TWO);

    await designed(ONE);
    expect(readRows(TWO)).toEqual(before);
    expect(await heard(TWO)).toBe('LEGACY-VOICE');
    expect(await heard(FOUR)).toBe('DESIGN-1');

    await designed(TWO);
    expect(await heard(ONE)).toBe('DESIGN-1');
    expect(await heard(THREE)).toBe('DESIGN-2');
  });

  it('parts the languages when a preview is kept', async () => {
    sharedFile();
    const preview = await design(ONE, { preview: true });
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expect(readRow(TWO).voiceUuid).toBe('shared');
    const kept = await keep(ONE, preview.body.voiceId);
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(await heard(FOUR)).toBe('DESIGN-1');
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expectShared(TWO, THREE);
  });

  it('shares a kept first design within its language alone', async () => {
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')], RU);
    writeBook(FOUR, 4, [row('wren')]);
    const preview = await design(ONE, { preview: true });
    expect((await keep(ONE, preview.body.voiceId)).status).toBe(200);
    expectShared(ONE, FOUR);
    expect(readRow(TWO).voiceUuid).toBeUndefined();
  });

  describe('the save after a design', () => {
    it("of the drawer changes no other language's row, with a voice or without", async () => {
      writePt('qwen-ru', 'RU-VOICE');
      writeBook(ONE, 1, [row('wren')]);
      writeBook(TWO, 2, [row('wren')], RU);
      writeBook(THREE, 3, [row('wren', { voiceUuid: 'shared', ttsEngine: 'kokoro' })], RU);
      writeBook(FOUR, 4, [row('wren')]);
      const before = [readRows(TWO), readRows(THREE)];
      const name = await designed(ONE);
      expect((await drawerSave(ONE, name)).status).toBeLessThan(300);
      expect([readRows(TWO), readRows(THREE)]).toEqual(before);
      expect(readRow(FOUR).overrideTtsVoices.qwen.name).toBe(name);
    });

    it('for the series changes no row of another language', async () => {
      writeBook(ONE, 1, [row('wren')]);
      writeBook(TWO, 2, [row('wren')], RU);
      writeBook(FOUR, 4, [row('wren')]);
      const before = readRows(TWO);
      const name = await designed(ONE);
      const res = await linkedSave(ONE, name);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.updated.map((u: Row) => u.bookId).sort()).toEqual([bookId(FOUR), bookId(ONE)]);
      expect(readRows(TWO)).toEqual(before);
      expect(await heard(FOUR)).toBe('DESIGN-1');
    });

    it.each(['drawer', 'series'])('of a ready-made voice still reaches both languages (%s)', async (by) => {
      writeBook(ONE, 1, [row('wren')]);
      writeBook(TWO, 2, [row('wren')], RU);
      const save = by === 'drawer' ? drawerSave : linkedSave;
      expect((await save(ONE, 'af_heart', 'kokoro')).status).toBeLessThan(300);
      expect(readRow(TWO).overrideTtsVoices.kokoro.name).toBe('af_heart');
    });

    it.each([
      ['drawer', {}],
      ['series', {}],
      ['series', { voiceUuid: OLD }],
    ])('of a My voices voice still reaches both languages (%s, %o)', async (by, uuid) => {
      const { writeEntry } = await import('../workspace/voice-library.js');
      await writeEntry({
        voiceUuid: OLD,
        name: 'Library Voice',
        provenance: 'designed',
        tags: [],
        pinned: false,
        engines: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      writePt(`qwen-${OLD}`, 'LIBRARY-VOICE');
      const mine = { overrideTtsVoices: { qwen: { name: `qwen-${OLD}`, libraryUuid: OLD, provenance: 'designed' } } };
      writeBook(ONE, 1, [row('wren', { ...mine, ...uuid })]);
      writeBook(TWO, 2, [row('wren')], RU);
      const save = by === 'drawer' ? drawerSave : linkedSave;
      expect((await save(ONE, `qwen-${OLD}`)).status).toBeLessThan(300);
      expect(readRow(TWO).overrideTtsVoices.qwen.libraryUuid).toBe(OLD);
    });
  });

  it('keeps the other language off a copy that a re-voice makes because of a broken book', async () => {
    sharedFile();
    writeFileSync(castPath(FOUR), '{ not json');
    writeBook(TWO, 2, [
      row('wren', {
        voiceUuid: 'shared',
        ...slot('shared'),
        matchedFrom: { bookId: bookId(ONE), characterId: 'wren' },
      }),
    ], RU);
    const res = await design(ONE, { moveOffUnreadable: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await heard(ONE)).toBe('DESIGN-1');
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expect(readPt('qwen-shared')).toBe('OLD-VOICE');
  });

  it('finishes a move that stopped half way on the copy it had made', async () => {
    sharedFile();
    const { mintVoiceCopy } = await import('./qwen-voice.js');
    const copy = await mintVoiceCopy('qwen-shared', true, true, 'language ru');
    writeBook(THREE, 3, [row('wren', { voiceUuid: copy.voiceUuid, ...slot(copy.voiceUuid) })], RU);
    await designed(ONE);
    expect(readRow(TWO).voiceUuid).toBe(copy.voiceUuid);
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expect(voiceFiles().filter((f) => !f.includes('__'))).toHaveLength(2);
    /* And the record is closed: nothing is left to finish. */
    await designed(ONE);
    expect(await heard(THREE)).toBe('OLD-VOICE');
  });

  it('gives the other language a copy of a "Don\'t reuse" voice that stays one and names no voice it left', async () => {
    const { isDeclineSeparatedVoiceSync, markDeclineSeparatedVoice, readSplitFromSync } = await import(
      '../workspace/separated-voices.js'
    );
    sharedFile();
    await markDeclineSeparatedVoice('shared', undefined);
    await designed(ONE);
    const { voiceUuid } = readRow(TWO);
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expect(isDeclineSeparatedVoiceSync(voiceUuid, false)).toBe(true);
    expect(readSplitFromSync(voiceUuid)).toEqual([]);
  });

  it('shares a later design of the language that moved with a book added since', async () => {
    sharedFile();
    await designed(TWO);
    writeBook(FIVE, 5, [row('wren')]);
    writeBook(SIX, 6, [row('wren')], RU);
    await designed(ONE);
    expectShared(ONE, FIVE);
    expect(await heard(FIVE)).toBe(await heard(ONE));
    expect(await heard(FIVE)).toBe('DESIGN-2');
    expect(await heard(SIX)).toBeNull();
  });

  it('leaves no two languages on one voice id, a row with no voice included', async () => {
    writePt('qwen-shared', 'OLD-VOICE');
    writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared') })]);
    writeBook(TWO, 2, [row('wren', { voiceUuid: 'shared' })], RU);
    await designed(ONE);
    expect(readRow(TWO).voiceUuid).toBeTruthy();
    expect(readRow(TWO).voiceUuid).not.toBe(readRow(ONE).voiceUuid);
  });

  it('still records the copy of a row that another character of her language left behind', async () => {
    const { isSeparatedVoice } = await import('../workspace/separated-voices.js');
    writePt('qwen-shared', 'OLD-VOICE');
    writePt('qwen-moved', 'MOVED-VOICE');
    writeBook(THREE, 3, [row('wren', { voiceUuid: 'moved', ...slot('moved') })]);
    const link = { matchedFrom: { bookId: bookId(THREE), characterId: 'wren' } };
    writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared'), ...link })]);
    writeBook(FOUR, 4, [row('zed', { name: 'Zed', voiceUuid: 'shared', ...slot('shared') })]);
    await designed(FOUR, 'zed');
    expect(await heard(ONE)).toBe('OLD-VOICE');
    expect(await isSeparatedVoice(readRow(ONE).voiceUuid)).toBe(true);
  });

  it('keeps the copy of a voice kept apart out of a book added since', async () => {
    const { recordSeparatedVoice, UNNAMED_OWN_STAMP } = await import('../workspace/separated-voices.js');
    sharedFile();
    await recordSeparatedVoice('shared', UNNAMED_OWN_STAMP);
    await designed(TWO);
    writeBook(FIVE, 5, [row('wren')]);
    await designed(ONE);
    expect(await heard(ONE)).toBe('DESIGN-2');
    expect(await heard(FIVE)).toBeNull();
  });

  it('refuses rather than overwrite a voice in a book of another language with no id', async () => {
    sharedFile();
    writeBook(TWO, 2, readRows(TWO), { ...RU, bookId: undefined, series: 'Another Series' });
    const res = await design(ONE);
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('has no book id');
    expect(readPt('qwen-shared')).toBe('OLD-VOICE');
  });

  it('sees the language of a book whose state is hidden for one look', async () => {
    sharedFile();
    hidden.dir = join(bookDir(TWO), '.audiobook');
    await designed(ONE);
    hidden.dir = '';
    expect(hidden.looks).toBeGreaterThan(1);
    expect(await heard(ONE)).toBe('DESIGN-1');
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expectShared(TWO, THREE);
  });

  it('gives a first design to no book of another language whose state is hidden for one look', async () => {
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')], RU);
    hidden.dir = join(bookDir(TWO), '.audiobook');
    await designed(ONE);
    hidden.dir = '';
    expect(hidden.looks).toBeGreaterThan(0);
    expect(readRow(TWO).voiceUuid).toBeUndefined();
  });

  it('takes a book whose state.json does not read for one of another language, unless its own is unknown', async () => {
    const { otherLanguageThan } = await import('../workspace/series-voice-group.js');
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')]);
    writeBook(THREE, 3, [row('wren')], { language: undefined });
    rmSync(join(bookDir(TWO), '.audiobook', 'state.json'));
    expect((await otherLanguageThan(bookDir(ONE)))({}, bookDir(TWO))).toBe(true);
    expect((await otherLanguageThan(bookDir(ONE)))({}, bookDir(THREE))).toBe(false);
    expect((await otherLanguageThan(bookDir(THREE)))({}, bookDir(TWO))).toBe(false);
    await expect(otherLanguageThan(bookDir(TWO))).rejects.toThrow('could not be read right now');
  });
});

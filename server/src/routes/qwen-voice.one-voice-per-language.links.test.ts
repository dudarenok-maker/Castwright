/* #7011 -- one voice per language, for a mood and for a character linked to one of another language:
   who moves to a copy, and who keeps the voice she has. Other cases are in
   qwen-voice.one-voice-per-language.test.ts. */
import {
  save,
  AUTHOR,
  SERIES,
  ONE,
  TWO,
  THREE,
  FOUR,
  FIVE,
  RU,
  workspaceRoot,
  bookDir,
  bookId,
  castPath,
  readRows,
  readRow,
  writeBook,
  writePt,
  row,
  slot,
  sharedFile,
  heard,
  design,
  keep,
  designed,
  moods,
  setupOneVoicePerLanguageApp,
  expectShared,
  type Row,
} from './__test-helpers__/one-voice-per-language.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

setupOneVoicePerLanguageApp();

describe('a voice is shared only within its language: moods and links (#7011)', () => {
  describe('a mood', () => {
    it('is added to the rows of its language alone, and the others keep theirs', async () => {
      sharedFile();
      const res = await design(ONE, { emotion: 'angry' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await heard(ONE, 'angry')).toBe('DESIGN-1');
      expect(await heard(FOUR, 'angry')).toBe('DESIGN-1');
      expect(await heard(TWO)).toBe('OLD-VOICE');
      expect(await heard(TWO, 'angry')).toBe('OLD-ANGRY');
      expect(await heard(THREE, 'angry')).toBe('OLD-ANGRY');
      expectShared(TWO, THREE);
    });

    it('is written to no row of another language that came onto the file since', async () => {
      const { persistEmotionVariant } = await import('./qwen-voice.js');
      sharedFile();
      writePt('qwen-shared__sad', 'NEW-SAD');
      const before = readRows(TWO);
      const series = { author: AUTHOR, series: SERIES };
      expect(await persistEmotionVariant(bookDir(ONE), 'wren', 'sad', 'qwen-shared__sad', series)).toBe('applied');
      expect(readRow(FOUR).overrideTtsVoices.qwen.variants.sad).toBeTruthy();
      expect(readRows(TWO)).toEqual(before);
    });

    /* A voice from before ids is on `qwen-<id>`, and so is the key of every row with that id and no voice. */
    describe.each(moods)('on a voice from before ids, designed %s', (_name, mood) => {
      const old = (id: string) => ({ overrideTtsVoices: { qwen: { name: `qwen-${id}` } } });

      it('leaves a linked row of another language on the voice of her source', async () => {
        writePt('qwen-wren', 'ENGLISH-VOICE');
        writePt('qwen-ru', 'RUSSIAN-VOICE');
        writeBook(ONE, 1, [row('wren', old('wren'))]);
        writeBook(TWO, 2, [row('wren', { voiceUuid: 'ru', ...slot('ru') })], RU);
        writeBook(THREE, 3, [row('wren', { matchedFrom: { bookId: bookId(TWO), characterId: 'wren' } })], RU);
        const before = readRows(THREE);
        await mood(ONE);
        expect(await heard(ONE, 'angry')).toBe('DESIGN-1');
        expect(readRows(THREE)).toEqual(before);
        expect(await heard(THREE)).toBe('RUSSIAN-VOICE');
      });

      it('does not tie the voiceless rows of two other series to one file', async () => {
        const narrator = () => row('narrator', { name: 'Narrator' });
        writePt('qwen-narrator', 'ENGLISH-VOICE');
        writeBook(ONE, 1, [{ ...narrator(), ...old('narrator') }]);
        writeBook(TWO, 1, [narrator()], { ...RU, series: 'Another Series' });
        writeBook(THREE, 1, [narrator()], { ...RU, series: 'A Third Series' });
        await mood(ONE, 'narrator');
        expect(readRow(TWO, 'narrator').voiceUuid).toBeUndefined();
        expect(readRow(THREE, 'narrator').voiceUuid).toBeUndefined();
        await designed(TWO, 'narrator');
        const theirs = await heard(TWO, undefined, 'narrator');
        await designed(THREE, 'narrator');
        expect(await heard(TWO, undefined, 'narrator')).toBe(theirs);
      });

      it('is not refused for a voiceless row in a book of another language with no id', async () => {
        writePt('qwen-wren', 'ENGLISH-VOICE');
        writePt('qwen-wren__angry', 'ENGLISH-ANGRY');
        writeBook(ONE, 1, [row('wren', old('wren'))]);
        writeBook(TWO, 2, [row('wren')], { ...RU, bookId: undefined, series: 'Another Series' });
        mkdirSync(join(workspaceRoot, 'books', AUTHOR, 'Another Series'));
        renameSync(bookDir(TWO), join(workspaceRoot, 'books', AUTHOR, 'Another Series', TWO));
        await mood(ONE);
        expect(await heard(ONE, 'angry')).toBe('DESIGN-1');
      });

      it('leaves a My voices voice of another language alone', async () => {
        const uuid = 'a-my-voice';
        writePt('qwen-wren', 'ENGLISH-VOICE');
        writeBook(ONE, 1, [row('wren', old('wren'))]);
        writeBook(TWO, 2, [row('wren', { overrideTtsVoices: { qwen: { name: `qwen-${uuid}`, libraryUuid: uuid } } })], RU);
        const before = readRows(TWO);
        await mood(ONE);
        expect(await heard(ONE, 'angry')).toBe('DESIGN-1');
        expect(readRows(TWO)).toEqual(before);
      });

      it('still keeps the old mood of a row of another language that has the voice', async () => {
        writePt('qwen-wren', 'OLD-VOICE');
        writePt('qwen-wren__angry', 'OLD-ANGRY');
        /* The full-cast job passes over a mood the row has. */
        writeBook(ONE, 1, [row('wren', old('wren'))]);
        const variants = { angry: { name: 'qwen-wren__angry' } };
        writeBook(TWO, 2, [row('wren', { overrideTtsVoices: { qwen: { name: 'qwen-wren', variants } } })], RU);
        await mood(ONE);
        expect(await heard(ONE, 'angry')).toBe('DESIGN-1');
        expect(await heard(TWO)).toBe('OLD-VOICE');
        expect(await heard(TWO, 'angry')).toBe('OLD-ANGRY');
      });

      it('keeps the old mood of the other language on a voice of its own under a shared id', async () => {
        writePt('qwen-v_old', 'OLD-VOICE');
        writePt('qwen-v_old__angry', 'OLD-ANGRY');
        const wren = (variants?: Row) =>
          row('wren', { voiceId: 'v_old', overrideTtsVoices: { qwen: { name: 'qwen-v_old', variants } } });
        /* A linked row with a voice of her own, alone in her group: a mood is written where the voice is. */
        const linked = { ownVoiceId: 'v_old', matchedFrom: { bookId: bookId(FOUR), characterId: 'wren' } };
        writeBook(ONE, 1, [{ ...wren(), ...linked }]);
        writeBook(TWO, 2, [wren({ angry: { name: 'qwen-v_old__angry' } })], RU);
        await mood(ONE);
        expect(await heard(ONE, 'angry')).toBe('DESIGN-1');
        expect(await heard(TWO)).toBe('OLD-VOICE');
        expect(await heard(TWO, 'angry')).toBe('OLD-ANGRY');
      });
    });
  });

  describe('a character linked by hand to one of another language', () => {
    const linkTo = (t: string): Row => ({ matchedFrom: { bookId: bookId(t), characterId: 'wren' } });
    const mood = { variants: { angry: { name: 'qwen-shared__angry' } } };
    beforeEach(() => {
      writePt('qwen-shared', 'OLD-VOICE');
      writePt('qwen-shared__angry', 'OLD-ANGRY');
    });
    /* [her own row, before her link gave her a voice] */
    const kinds: Array<[string, () => Row]> = [
      ['with a slot of her own', () => row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })],
      ['with no slot', () => row('wren')],
      ['with no slot and the id of the voice', () => row('wren', { voiceUuid: 'shared' })],
      ['with no slot, under another name', () => row('ren', { name: 'Рен' })],
    ];

    it.each(kinds)('%s keeps her voice when the other is designed again', async (_what, hers) => {
      const { id } = hers();
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...hers(), ...linkTo(ONE) }], RU);
      expect(await heard(TWO, undefined, id)).toBe('OLD-VOICE');
      await designed(ONE);
      expect(await heard(ONE)).toBe('DESIGN-1');
      expect(await heard(TWO, undefined, id)).toBe('OLD-VOICE');
      expect(await heard(TWO, 'angry', id)).toBe('OLD-ANGRY');
      expect(readRow(TWO, id).matchedFrom).toEqual(linkTo(ONE).matchedFrom);
    });

    it.each(kinds)('%s is designed without a change to the other', async (_what, hers) => {
      const { id } = hers();
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...hers(), ...linkTo(ONE) }], RU);
      await designed(TWO, id);
      expect(await heard(TWO, undefined, id)).toBe('DESIGN-1');
      expect(await heard(ONE)).toBe('OLD-VOICE');
      expect(await heard(ONE, 'angry')).toBe('OLD-ANGRY');
    });

    it('keeps her voice when a mood of the other is designed', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...row('wren'), ...linkTo(ONE) }], RU);
      expect((await design(ONE, { emotion: 'angry' })).status).toBe(200);
      expect(await heard(TWO, 'angry')).toBe('OLD-ANGRY');
    });

    it('keeps her voice when a preview of the other is kept', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...row('wren'), ...linkTo(ONE) }], RU);
      const preview = await design(ONE, { preview: true });
      expect((await keep(ONE, preview.body.voiceId)).status).toBe(200);
      expect(await heard(ONE)).toBe('DESIGN-1');
      expect(await heard(TWO)).toBe('OLD-VOICE');
    });

    it('does not part a row of one language from the voice she follows through her', async () => {
      /* No Save: it writes a slot on her row. */
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...row('wren'), ...linkTo(ONE) }], RU);
      writeBook(FOUR, 4, [{ ...row('wren'), ...linkTo(TWO) }]);
      expect((await design(ONE)).status).toBe(200);
      expect(await heard(FOUR)).toBe('DESIGN-1');
      expect(await heard(TWO)).toBe('OLD-VOICE');
    });

    it.each([
      ['no voice of its own', {}],
      ['a voice of its own', { voiceId: 'v_old', ownVoiceId: 'v_old' }],
      ['a voice of its own under its own id', { voiceId: 'wren', ownVoiceId: 'wren' }],
    ])('keeps one voice for a language linked through the other, on a voice with %s', async (_what, mark) => {
      const wren = () => row('wren', { voiceUuid: 'shared', ...slot('shared', mood) });
      const link = 'voiceId' in mark ? { voiceId: mark.voiceId } : {};
      writeBook(ONE, 1, [{ ...wren(), ...mark }]);
      writeBook(TWO, 2, [{ ...wren(), ...link, ...linkTo(ONE) }], RU);
      writeBook(FOUR, 4, [{ ...wren(), ...link, ...linkTo(TWO) }]);
      await designed(ONE);
      expect(await Promise.all([ONE, TWO, FOUR].map((t) => heard(t)))).toEqual(['DESIGN-1', 'OLD-VOICE', 'DESIGN-1']);
      await designed(TWO);
      const english = readRow(ONE).voiceUuid;
      await designed(FOUR);
      expect(await Promise.all([ONE, TWO, FOUR].map((t) => heard(t)))).toEqual(['DESIGN-3', 'DESIGN-2', 'DESIGN-3']);
      await designed(ONE);
      expect(await Promise.all([ONE, TWO, FOUR].map((t) => heard(t)))).toEqual(['DESIGN-4', 'DESIGN-2', 'DESIGN-4']);
      /* One voice all along: nobody was moved to a copy. */
      expect([readRow(ONE).voiceUuid, readRow(FOUR).voiceUuid]).toEqual([english, english]);
    });

    it.each([
      ['the row with the voice', ONE],
      ['the row linked through her', FOUR],
    ])('keeps one voice for a language linked through one already on a file of her own, by a design of %s', async (_what, first) => {
      const wren = (uuid: string) => row('wren', { voiceUuid: uuid, voiceId: 'wren', ...slot(uuid) });
      writePt('qwen-russian', 'RUSSIAN-VOICE');
      writeBook(ONE, 1, [{ ...wren('shared'), ownVoiceId: 'wren' }]);
      writeBook(TWO, 2, [{ ...wren('russian'), ...linkTo(ONE) }], RU);
      writeBook(FOUR, 4, [{ ...wren('shared'), ...linkTo(TWO) }]);
      expect((await design(first)).status).toBe(200);
      expect(await Promise.all([ONE, TWO, FOUR].map((t) => heard(t)))).toEqual(['DESIGN-1', 'RUSSIAN-VOICE', 'DESIGN-1']);
      /* Nobody else is on the file, so nobody moves to a copy. */
      expect([ONE, FOUR].map((t) => readRow(t).voiceUuid)).toEqual(['shared', 'shared']);
    });

    it('keeps the voice of one linked through a row on a file of her own, when the last one is designed', async () => {
      const wren = (uuid: string) => row('wren', { voiceUuid: uuid, voiceId: 'wren', ...slot(uuid) });
      writePt('qwen-russian', 'RUSSIAN-VOICE');
      writeBook(ONE, 1, [{ ...wren('shared'), ownVoiceId: 'wren' }], RU);
      writeBook(TWO, 2, [{ ...wren('russian'), ...linkTo(ONE) }], RU);
      writeBook(FOUR, 4, [{ ...wren('shared'), ...linkTo(TWO) }]);
      expect((await design(FOUR)).status).toBe(200);
      expect(await Promise.all([ONE, TWO, FOUR].map((t) => heard(t)))).toEqual(['OLD-VOICE', 'RUSSIAN-VOICE', 'DESIGN-1']);
    });

    it('keeps her language\'s own copy of a voice of its own out of a book added since', async () => {
      const wren = () => row('wren', { voiceUuid: 'shared', voiceId: 'v_old', ...slot('shared') });
      writeBook(ONE, 1, [{ ...wren(), ownVoiceId: 'v_old' }], RU);
      writeBook(FOUR, 4, [{ ...wren(), ...linkTo(ONE) }]);
      writeBook(FIVE, 5, [row('wren', { voiceId: 'v_old' })]);
      await designed(FOUR);
      expect(await heard(ONE)).toBe('OLD-VOICE');
      expect(await heard(FOUR)).toBe('DESIGN-1');
      expect(await heard(FIVE)).toBeNull();
    });

    it.each([ONE, TWO])('parts two rows of two languages that one character left behind, by a design in %s', async (t) => {
      const wren = (uuid: string, extra: Row = {}) => row('wren', { voiceUuid: uuid, ...slot(uuid), ...extra });
      writePt('qwen-moved', 'MOVED-VOICE');
      writeBook(THREE, 3, [wren('moved')]);
      writeBook(ONE, 1, [wren('shared', linkTo(THREE))]);
      writeBook(TWO, 2, [wren('shared', linkTo(THREE))], RU);
      expect((await design(t)).status).toBe(200);
      expect(await heard(t)).toBe('DESIGN-1');
      expect(await heard(t === ONE ? TWO : ONE)).toBe('OLD-VOICE');
      expect(await heard(THREE)).toBe('MOVED-VOICE');
    });

    it.each(['a design', 'Keep'])('does not refuse %s while the book she is linked to waits to be analysed again', async (by) => {
      const { castReuseCarryoverJsonPath } = await import('../workspace/paths.js');
      const wren = () => row('wren', { voiceUuid: 'shared', ...slot('shared') });
      writeBook(ONE, 1, [wren()], { castConfirmed: false });
      renameSync(castPath(ONE), castReuseCarryoverJsonPath(bookDir(ONE)));
      writeBook(TWO, 2, [{ ...row('wren'), ...linkTo(ONE) }], RU);
      writeBook(FOUR, 4, [wren()]);
      const before = readRows(TWO);
      const res = await design(FOUR, { preview: by === 'Keep' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      if (by === 'Keep') expect((await keep(FOUR, res.body.voiceId)).status).toBe(200);
      expect(await heard(FOUR)).toBe('DESIGN-1');
      /* She plays no voice while it waits, so there is none to keep. */
      expect(readRows(TWO)).toEqual(before);
    });

    it('keeps the voice of a row that speaks through her, when hers is designed', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...row('wren'), ...linkTo(ONE) }], RU);
      writeBook(THREE, 3, [{ ...row('wren'), ...linkTo(TWO) }], RU);
      writeBook(FOUR, 4, [{ ...row('wren'), ...linkTo(TWO) }]);
      await designed(TWO);
      expect(await Promise.all([ONE, TWO, THREE, FOUR].map((t) => heard(t)))).toEqual([
        'OLD-VOICE',
        'DESIGN-1',
        'DESIGN-1',
        'OLD-VOICE',
      ]);
    });

    it('leaves a row of the same language with no slot as it is', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...row('wren'), ...linkTo(ONE) }]);
      const before = readRows(TWO);
      expect((await design(ONE)).status).toBe(200);
      expect(readRows(TWO)).toEqual(before);
      expect(await heard(TWO)).toBe('DESIGN-1');
    });

    it('keeps the voice of a group whose books have two languages apart by language', async () => {
      const marked = { voiceUuid: 'shared', voiceId: 'v_old', ownVoiceId: 'v_old', ...slot('shared', mood) };
      const follower = { voiceUuid: 'shared', voiceId: 'v_old', ...slot('shared', mood) };
      const books = () => {
        writeBook(ONE, 1, [row('wren', marked)]);
        writeBook(TWO, 2, [{ ...row('wren', follower), ...linkTo(ONE) }], RU);
        writeBook(THREE, 3, [{ ...row('wren', follower), ...linkTo(TWO) }], RU);
      };
      books();
      await designed(ONE);
      expect(await Promise.all([ONE, TWO, THREE].map((t) => heard(t)))).toEqual([
        'DESIGN-1',
        'OLD-VOICE',
        'OLD-VOICE',
      ]);
      books();
      writePt('qwen-shared', 'OLD-VOICE');
      await designed(TWO);
      expect(await Promise.all([ONE, TWO, THREE].map((t) => heard(t)))).toEqual([
        'OLD-VOICE',
        'DESIGN-2',
        'DESIGN-2',
      ]);
    });

    it.each([false, true])('is not overwritten by one that only gives up a borrowed link (while it renders: %s)', async (late) => {
      /* Somebody else on the voice puts the link off until the design lands; she is gone by then. */
      if (late) {
        const zed = (extra: Row) => writeBook(THREE, 3, [row('zed', { name: 'Zed', ...extra })]);
        zed({ voiceUuid: 'shared', ...slot('shared') });
        save.meanwhile = () => zed({});
      }
      writeBook(ONE, 1, [
        row('wren', { voiceUuid: 'shared', voiceId: 'bob', ...slot('shared', mood) }),
        row('bob', { name: 'Bob', voiceUuid: 'bobs', ...slot('bobs') }),
      ]);
      writeBook(TWO, 2, [{ ...row('wren', { voiceUuid: 'shared', ...slot('shared', mood) }), ...linkTo(ONE) }], RU);
      await designed(ONE);
      expect(await heard(ONE)).toBe('DESIGN-1');
      expect(await heard(TWO)).toBe('OLD-VOICE');
    });
  });
});

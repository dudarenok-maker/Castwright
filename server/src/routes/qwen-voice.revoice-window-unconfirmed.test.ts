/* A design from the re-voice window (#6601, #6712): the kinds of voice from the eleventh on beside
   a book that cannot be read, and a book whose cast is not confirmed yet. New cases about an
   unconfirmed book go here; see the header of qwen-voice.revoice-window.test.ts for the rest.
   Shared mocks and fixtures: __test-helpers__/qwen-voice-revoice-window.ts. */
import {
  lockFault,
  QWEN_KEY,
  ZERO,
  ONE,
  TWO,
  THREE,
  type Row,
  workspaceRoot,
  recordPath,
  separated,
  bookDir,
  file,
  bookId,
  readRow,
  readPt,
  writeBook,
  wren,
  on,
  heard,
  post,
  design,
  approve,
  updatedBooks,
  voiceFiles,
  expectKept,
  setupRevoiceApp,
  series,
  BOB,
  withBob,
  kinds,
  damage,
  ways,
  revoice,
  reuse,
  sounds,
  unreadableBookCases,
} from './__test-helpers__/qwen-voice-revoice-window.js';
import { describe, it, expect } from 'vitest';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

setupRevoiceApp();

unreadableBookCases(Object.keys(kinds).slice(10));

describe('a repaired book and the next re-voice (#6712)', () => {
  /* A book whose cast is not confirmed: what is designed there stays there, before and after
     Confirm, whatever is wrong with another book. `control`: the same with every book readable. */
  describe('a book whose cast is not confirmed yet', () => {
    const eight = damage.map(([label]) => label);
    const control = 'nothing broken';
    const breaks = (t: string, way: string): (() => void) => {
      const files = ['cast.json', 'state.json'].map((name) => [name, readFileSync(file(t, name))] as const);
      if (way !== control) ways[way](t);
      return () => files.forEach(([name, bytes]) => writeFileSync(file(t, name), bytes));
    };
    const confirmed = (t: string, castConfirmed: boolean) => writeBook(t, [readRow(t)], { castConfirmed });
    /* The books a re-voice from `from` updates, and what each book then plays. */
    const revoiced = async (from: string) => {
      const { res, words } = await revoice(from);
      return { updated: updatedBooks(res).filter((t) => t !== ZERO).sort(), words };
    };
    const panel = async (t: string, extra: Row = {}) => {
      const res = await design({ moveOffUnreadable: undefined, ...extra }, t);
      expect([res.status, res.body.error]).toEqual([200, undefined]);
      return res;
    };

    it.each([control, ...eight])('re-voiced from it, with Book Two: %s, then from Book One', async (way) => {
      await reuse();
      confirmed(THREE, false);
      const repair = breaks(TWO, way);
      const zero = readRow(ZERO);
      const hers = await revoiced(THREE);
      expect(hers.updated).toEqual([THREE]);
      expect([heard(ONE), heard(THREE)]).toEqual(['SEPARATE-VOICE', hers.words]);
      /* The book she was separated from. */
      expect([readRow(ZERO), heard(ZERO)]).toEqual([zero, 'WREN-VOICE']);
      repair();
      confirmed(THREE, true);
      const { updated, words } = await revoiced(ONE);
      expect(updated).toEqual([ONE, TWO]);
      expect(sounds()).toEqual([words, words, hers.words]);
      expect([readRow(ZERO), heard(ZERO)]).toEqual([zero, 'WREN-VOICE']);
    });

    it('a "Don\'t reuse" voice recorded before the flag: re-voiced from it, the declined book keeps its own', async () => {
      withBob();
      writeBook(ZERO, [wren(BOB)]);
      await separated.recordSeparatedVoice('u1', { bookId: bookId(ONE), editEpoch: '' });
      series(on('u1', { declinedVoiceFrom: [bookId(ZERO)] }), on('u1'));
      confirmed(THREE, false);
      expect((await revoiced(THREE)).updated).toEqual([THREE]);
      expect(heard(ZERO)).toBe('BOB-VOICE');
    });

    it('an ordinary voice designed there is no "Don\'t reuse" one: a re-voice of the series still reaches it', async () => {
      series(on('u1'));
      confirmed(THREE, false);
      await panel(THREE);
      const { voiceUuid } = readRow(THREE);
      expect(voiceUuid).not.toBe('u1');
      expect(separated.isDeclineSeparatedVoiceSync(voiceUuid, false)).toBe(false);
      confirmed(THREE, true);
      const { updated, words } = await revoiced(ONE);
      expect(updated).toEqual([ONE, THREE, TWO].sort());
      expect(sounds()).toEqual([words, words, words]);
    });

    it.each([control, ...eight])('designed from its window only, with Book Two: %s', async (way) => {
      await reuse();
      confirmed(THREE, false);
      const repair = breaks(TWO, way);
      expect((await design({}, THREE)).status).toBe(200);
      repair();
      confirmed(THREE, true);
      expect(sounds()).toEqual(['SEPARATE-VOICE', 'SEPARATE-VOICE', 'DESIGN-1']);
      const { updated, words } = await revoiced(ONE);
      expect(updated).toEqual([ONE, TWO]);
      expect(sounds()).toEqual([words, words, 'DESIGN-1']);
    });

    it.each([control, ...eight])('designed from her panel after a re-voice that passed it over: %s', async (way) => {
      await reuse();
      confirmed(THREE, false);
      const repair = breaks(THREE, way);
      const first = await revoiced(ONE);
      expect(first.updated).toEqual([ONE, TWO]);
      repair();
      await panel(THREE);
      expect(sounds()).toEqual([first.words, first.words, 'DESIGN-2']);
      confirmed(THREE, true);
      const { updated, words } = await revoiced(ONE);
      expect(updated).toEqual([ONE, TWO]);
      expect(sounds()).toEqual([words, words, 'DESIGN-2']);
    });

    it('a design kept from Design & compare is hers alone too', async () => {
      await reuse();
      confirmed(THREE, false);
      const repair = breaks(THREE, eight[0]);
      await revoice(ONE);
      repair();
      const { body } = await panel(THREE, { preview: true });
      const kept = await post(THREE, 'wren/promote-voice', { previewVoiceId: body.voiceId, sampleVoiceId: 'wren', modelKey: QWEN_KEY });
      expect([kept.status, kept.body.error]).toEqual([200, undefined]);
      confirmed(THREE, true);
      expect((await revoiced(ONE)).updated).toEqual([ONE, TWO]);
      expect(heard(THREE)).toBe('DESIGN-2');
    });

    /* Only Books One and Three, so no other readable row tells that the voice was split. */
    it.each([control, 'a broken cast.json', 'a broken state.json', 'a missing state.json'])('designed from her panel while the book that left her voice is: %s', async (way) => {
      await reuse();
      rmSync(bookDir(TWO), { recursive: true, maxRetries: 5, retryDelay: 100 });
      confirmed(THREE, false);
      const repairThree = breaks(THREE, eight[0]);
      await revoice(ONE);
      repairThree();
      const repair = breaks(ONE, way);
      await panel(THREE);
      repair();
      confirmed(THREE, true);
      expect((await revoiced(ONE)).updated).toEqual([ONE]);
      expect(heard(THREE)).toBe('DESIGN-2');
    });

    it('parsed again after it left the voice, alone on the copy: a design there is hers alone', async () => {
      await reuse();
      rmSync(bookDir(TWO), { recursive: true, maxRetries: 5, retryDelay: 100 });
      const repair = breaks(THREE, eight[0]);
      await revoice(ONE);
      repair();
      writeBook(ONE, [readRow(ONE)], { castConfirmed: false, editEpoch: 'e2' });
      await panel(ONE);
      writeBook(ONE, [readRow(ONE)], { editEpoch: 'e2' });
      expect((await revoiced(THREE)).updated).toEqual([THREE]);
      expect(heard(ONE)).toBe('DESIGN-2');
    });

    it('an Approve there with no new design gives nobody the old voice back', async () => {
      await reuse();
      confirmed(THREE, false);
      const repair = breaks(THREE, eight[0]);
      const { words } = await revoiced(ONE);
      repair();
      const res = await approve(`qwen-${readRow(THREE).voiceUuid}`, THREE);
      expect(res.body.failed).toEqual([]);
      expect(sounds()).toEqual([words, words, 'SEPARATE-VOICE']);
    });

    it('an Approve there with no new design, beside a broken book, records no split', async () => {
      await reuse();
      confirmed(THREE, false);
      const was = readRow(THREE).voiceUuid;
      breaks(TWO, eight[0]);
      await approve(`qwen-${was}`, THREE);
      const { voiceUuid } = readRow(THREE);
      expect(voiceUuid).not.toBe(was);
      expect(separated.isDeclineSeparatedVoiceSync(voiceUuid, false)).toBe(true);
      expect(separated.readSplitFromSync(voiceUuid)).toEqual([]);
    });

    /* Wren in Book One left a copy behind while Book Two was broken, got two moods later, and the
       book was then parsed again. */
    describe('parsed again, with moods on a voice that records the one it left', () => {
      const drop = (t: string) => rmSync(bookDir(t), { recursive: true, maxRetries: 5, retryDelay: 100 });
      const parsedAgain = (castConfirmed: boolean) => writeBook(ONE, [readRow(ONE)], { castConfirmed, editEpoch: 'e2' });
      const addMoods = async () => {
        for (const emotion of ['angry', 'sad']) await panel(ONE, { emotion });
        parsedAgain(false);
      };
      /* What each mood of hers plays. */
      const moods = (): Record<string, string> => {
        const { voiceUuid, overrideTtsVoices } = readRow(ONE);
        const names = Object.keys(overrideTtsVoices.qwen.variants ?? {});
        return Object.fromEntries(names.map((e) => [e, readPt(`qwen-${voiceUuid}__${e}`)]));
      };
      /* Nobody else is on either half: Book Two always had a voice of its own. */
      const alone = async () => {
        await reuse();
        drop(THREE);
        withBob();
        writeBook(TWO, [wren(BOB)]);
        const repair = breaks(TWO, eight[0]);
        await revoice(ONE);
        repair();
        await addMoods();
        expect(separated.readSplitFromSync(readRow(ONE).voiceUuid)).not.toEqual([]);
      };
      const acts: Record<string, { act: () => Promise<unknown>; now: string; more?: Record<string, string> }> = {
        'another mood': { act: () => panel(ONE, { emotion: 'whisper' }), now: 'DESIGN-1', more: { whisper: 'MOOD-3' } },
        'a new base voice': { act: () => panel(ONE), now: 'DESIGN-2' },
        'a kept Design & compare': {
          act: async () => {
            const { body } = await panel(ONE, { preview: true });
            const kept = await post(ONE, 'wren/promote-voice', { previewVoiceId: body.voiceId, sampleVoiceId: 'wren', modelKey: QWEN_KEY });
            expect([kept.status, kept.body.error]).toEqual([200, undefined]);
          },
          now: 'DESIGN-2',
        },
      };

      it.each(Object.keys(acts))('alone on it: %s leaves her other moods, and no re-voice reaches her after Confirm', async (what) => {
        await alone();
        const { voiceUuid } = readRow(ONE);
        await acts[what].act();
        const hers = { angry: 'MOOD-1', sad: 'MOOD-2', ...acts[what].more };
        expect([readRow(ONE).voiceUuid, heard(ONE), moods()]).toEqual([voiceUuid, acts[what].now, hers]);
        /* Still a "Don't reuse" voice, that nobody joins any more. */
        expect(separated.isDeclineSeparatedVoiceSync(voiceUuid, false)).toBe(true);
        expect(separated.readSplitFromSync(voiceUuid)).toEqual([]);
        parsedAgain(true);
        expect((await revoiced(TWO)).updated).toEqual([TWO]);
        expect([heard(ONE), moods()]).toEqual([acts[what].now, hers]);
      });

      const isolated: Record<string, { make: () => Promise<unknown>; then?: () => void }> = {
        'another book is on her voice': {
          make: async () => {
            await reuse();
            const repair = breaks(THREE, eight[0]);
            await revoice(ONE);
            repair();
            drop(THREE);
            await addMoods();
            expect(readRow(TWO).voiceUuid).toBe(readRow(ONE).voiceUuid);
          },
        },
        'another book is on the voice she left': {
          make: async () => {
            await reuse();
            drop(THREE);
            const repair = breaks(TWO, eight[0]);
            await revoice(ONE);
            repair();
            await addMoods();
            expect(separated.readSplitFromSync(readRow(ONE).voiceUuid)).toContain(`qwen-${readRow(TWO).voiceUuid}`);
          },
        },
        'a book that cannot be read may be on one of them': {
          make: async () => {
            await alone();
            ways[eight[0]](TWO);
          },
          then: () => writeBook(TWO, [wren(BOB)]),
        },
        "the record of another book's voice cannot be read": {
          make: async () => {
            await alone();
            mkdirSync(recordPath('u-bob'), { recursive: true });
          },
          then: () => rmSync(recordPath('u-bob'), { recursive: true, maxRetries: 5, retryDelay: 100 }),
        },
        'another book joins her voice just before it is written': {
          make: async () => {
            await alone();
            const { voiceUuid } = readRow(ONE);
            lockFault.before = () => writeBook(TWO, [wren(on(voiceUuid))]);
          },
        },
      };
      it.each(Object.keys(isolated))('%s: a mood designed there moves her to a voice of her own', async (what) => {
        await isolated[what].make();
        const { voiceUuid } = readRow(ONE);
        await panel(ONE, { emotion: 'whisper' });
        expect(readRow(ONE).voiceUuid).not.toBe(voiceUuid);
        expect([heard(ONE), moods()]).toEqual(['DESIGN-1', { angry: 'MOOD-1', sad: 'MOOD-2', whisper: 'MOOD-3' }]);
        isolated[what].then?.();
        parsedAgain(true);
        expect((await revoiced(TWO)).updated).toEqual([TWO]);
        expect(heard(ONE)).toBe('DESIGN-1');
      });

      it('the book on the voice she left lies outside the library during the design: it does not take her back', async () => {
        await reuse();
        drop(TWO);
        const repair = breaks(THREE, eight[0]);
        await revoice(ONE);
        const away = join(workspaceRoot, 'away');
        renameSync(bookDir(THREE), away);
        await addMoods();
        await panel(ONE);
        parsedAgain(true);
        renameSync(away, bookDir(THREE));
        repair();
        expect((await revoiced(THREE)).updated).toEqual([THREE]);
        expect([heard(ONE), moods()]).toEqual(['DESIGN-2', { angry: 'MOOD-1', sad: 'MOOD-2' }]);
      });

      it.each(['written', 'read'])('the record of her voice cannot be %s: the design is refused and nothing changes', async (what) => {
        await alone();
        const row = readRow(ONE);
        const path = recordPath(row.voiceUuid);
        const record = readFileSync(path);
        if (what === 'written') chmodSync(path, 0o444);
        else {
          rmSync(path);
          mkdirSync(path);
        }
        const before = voiceFiles();
        const refused = await design({ moveOffUnreadable: undefined }, ONE);
        expect(refused.status).toBe(500);
        expect(refused.body.error).not.toContain(workspaceRoot);
        expect(readRow(ONE)).toEqual(row);
        expectKept(before);
        if (what === 'written') {
          expect(readFileSync(path)).toEqual(record);
          chmodSync(path, 0o666);
        } else {
          rmSync(path, { recursive: true, maxRetries: 5, retryDelay: 100 });
          writeFileSync(path, record);
        }
        await panel(ONE);
        expect([readRow(ONE).voiceUuid, moods()]).toEqual([row.voiceUuid, { angry: 'MOOD-1', sad: 'MOOD-2' }]);
      });
    });
  });
});

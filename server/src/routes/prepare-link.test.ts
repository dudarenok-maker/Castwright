/* The shared mocks come first. */
import {
  setupOwnVoiceApp,
  bookDir,
  bookId,
  readRow,
  readRows,
  readPt,
  writeBook,
  writePt,
  row,
  designed,
  design,
  post,
  voiceFiles,
  libraryEntry,
  writeEntry,
  QWEN_KEY,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { describe, it, expect, beforeAll } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

setupOwnVoiceApp();

let prepare: typeof import('./prepare-link.js');
let linkedVoice: typeof import('../workspace/linked-voice.js');
let asRendered: typeof import('../tts/cast-as-rendered.js');
let mapping: typeof import('../tts/voice-mapping.js');
beforeAll(async () => {
  prepare = await import('./prepare-link.js');
  linkedVoice = await import('../workspace/linked-voice.js');
  asRendered = await import('../tts/cast-as-rendered.js');
  mapping = await import('../tts/voice-mapping.js');
});

const TITLES = ['Book Zero', 'Book One', 'Book Two'];
const from = (title: string, id: string) => ({ bookId: bookId(title), characterId: id });

function save(title: string, next: Row) {
  const characters = readRows(title).map((c) => (c.id === next.id ? next : c));
  writeFileSync(join(bookDir(title), '.audiobook', 'cast.json'), JSON.stringify({ characters }));
}

function prepared(title: string, id: string, his: string, hisId: string, byHand = true) {
  const link = readRow(title, id).matchedFrom;
  const source = link && TITLES.find((t) => bookId(t) === link.bookId);
  return prepare.prepareLink({
    rows: readRows(title) as never,
    characterId: id,
    language: 'en',
    linked: source ? (readRow(source, link.characterId) as never) : undefined,
    target: { bookId: bookId(his), characterId: hisId, rows: readRows(his) as never },
    byHand,
  });
}

/* What a route does with the helper: prepare, take, and save the row. */
async function link(title: string, id: string, his: string, hisId: string, byHand = true) {
  const p = await prepared(title, id, his, hisId, byHand);
  const to = from(his, hisId);
  const taken = linkedVoice.takeFromLink(p.row, p.voice, to, p.context);
  const next = { ...linkedVoice.withLinkId(p.row, taken, p.voiceId), matchedFrom: to } as Row;
  save(title, next);
  return { p, next };
}

/* The bytes of the file a render reads for the row. */
async function plays(title: string, id: string): Promise<string> {
  const [shown] = await asRendered.castAsRendered([readRow(title, id) as never]);
  const r = shown as Row;
  const entry = r.overrideTtsVoices?.qwen?.libraryUuid;
  return readPt(entry ? `qwen-${entry}` : mapping.qwenStorageKey(r, r.id));
}

const linkedTo = (title: string, id: string) => ({ matchedFrom: from(title, id), voiceId: id });
const bob = (extra: Row = {}) => designed('bob', 'bob-uuid', extra);
const clone: Row = {
  ttsEngine: 'qwen',
  overrideTtsVoices: {
    qwen: { name: 'qwen-lib-c', libraryUuid: 'lib-c', provenance: 'cloned' },
  },
};
/* A slot that says `designed` and names a My voice that is a clone. */
const linkedCopy = { name: 'qwen-lib-c', libraryUuid: 'lib-c', provenance: 'designed' };
const clonedEntry = () =>
  writeEntry({
    voiceUuid: 'lib-c',
    name: 'A Real Person',
    consent: {
      personName: 'A Person',
      relationship: 'self',
      permittedUse: 'test',
      attestedAt: '2026-01-01T00:00:00.000Z',
      attestedBy: 'test',
    } as never,
    provenance: 'cloned',
    tags: [],
    pinned: false,
    engines: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

/* Bob in Book One, Wren in Book Two; `wren` says what she is. */
function twoBooks(wren: Row, his: Row = bob(), zero: Row[] = []) {
  writePt('qwen-bob-uuid', 'BOB');
  writeBook('Book Zero', 0, zero);
  writeBook('Book One', 1, [his]);
  writeBook('Book Two', 2, [row('wren', wren)]);
}

const ann = () => designed('ann', 'ann-uuid');
const lentFromAnn = (): Row => ({
  ...linkedTo('Book Zero', 'ann'),
  voiceUuid: 'ann-uuid',
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: 'qwen-ann-uuid' } },
});

describe('prepareLink', () => {
  it('judges a row without a mark against the row she is linked to now', async () => {
    writePt('qwen-ann-uuid', 'ANN');
    twoBooks(lentFromAnn(), bob(), [ann()]);
    await link('Book Two', 'wren', 'Book One', 'bob');
    expect(await plays('Book Two', 'wren')).toBe('BOB');
  });

  describe('a voice designed for her and never saved', () => {
    const unsaved = { voiceUuid: 'mine-uuid', ttsEngine: 'qwen' };

    it('stays on a link to a character with a voice', async () => {
      writePt('qwen-mine-uuid', 'MINE');
      twoBooks(unsaved);
      await link('Book Two', 'wren', 'Book One', 'bob');
      expect(await plays('Book Two', 'wren')).toBe('MINE');
    });

    it('stays on a link to a character with a clone', async () => {
      writePt('qwen-mine-uuid', 'MINE');
      writePt('qwen-lib-c', 'CLONE');
      twoBooks(unsaved, row('bob', clone));
      await link('Book Two', 'wren', 'Book One', 'bob');
      expect(await plays('Book Two', 'wren')).toBe('MINE');
    });

    it('is replaced by a hand link when its file is missing', async () => {
      twoBooks(unsaved);
      await link('Book Two', 'wren', 'Book One', 'bob');
      expect(await plays('Book Two', 'wren')).toBe('BOB');
    });

    it('is left on her by a match or a follow step when its file is missing', async () => {
      twoBooks(unsaved);
      const { next } = await link('Book Two', 'wren', 'Book One', 'bob', false);
      expect(next.voiceUuid).toBe('mine-uuid');
    });

    it('is not what a uuid from the link is: that one goes', async () => {
      writePt('qwen-ann-uuid', 'ANN');
      twoBooks({ ...linkedTo('Book Zero', 'ann'), voiceUuid: 'ann-uuid' }, bob(), [ann()]);
      await link('Book Two', 'wren', 'Book One', 'bob');
      expect(await plays('Book Two', 'wren')).toBe('BOB');
    });
  });

  it('leaves out a borrowed slot whose file is gone', async () => {
    twoBooks({
      voiceId: 'old',
      ownVoiceId: 'old',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-old' } },
    });
    await link('Book Two', 'wren', 'Book One', 'bob');
    expect(await plays('Book Two', 'wren')).toBe('BOB');
  });

  it('keeps a slot of her own whose file is missing', async () => {
    twoBooks({ voiceUuid: 'gone-uuid', overrideTtsVoices: { qwen: { name: 'qwen-gone-uuid' } } });
    const { next } = await link('Book Two', 'wren', 'Book One', 'bob');
    expect(next.overrideTtsVoices.qwen).toEqual({ name: 'qwen-gone-uuid' });
    expect(next.voiceUuid).toBe('gone-uuid');
  });

  describe('a voice without a uuid', () => {
    const noUuid = {
      voiceId: 'old',
      ttsEngine: 'qwen',
      overrideTtsVoices: {
        qwen: { name: 'qwen-old', variants: { angry: { name: 'qwen-old__angry' } } },
      },
    };
    const files = () => {
      writePt('qwen-old', 'OLD');
      writePt('qwen-old__angry', 'OLD ANGRY');
    };

    it('survives the change of her voiceId, emotions included', async () => {
      files();
      twoBooks(noUuid);
      const { next } = await link('Book Two', 'wren', 'Book One', 'bob');
      expect(next.voiceId).toBe('bob');
      expect(await plays('Book Two', 'wren')).toBe('OLD');
      expect(readPt(next.overrideTtsVoices.qwen.variants.angry.name)).toBe('OLD ANGRY');
    });

    it('leaves no new file after undo', async () => {
      files();
      twoBooks(noUuid);
      const before = voiceFiles();
      const p = await prepared('Book Two', 'wren', 'Book One', 'bob');
      expect(voiceFiles().length).toBeGreaterThan(before.length);
      await p.undo();
      expect(voiceFiles()).toEqual(before);
    });

    it('is copied when she only has it through the link and the new character has a clone', async () => {
      writePt('qwen-ann', 'ANN');
      writePt('qwen-lib-c', 'CLONE');
      const source = row('ann', {
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-ann' } },
      });
      twoBooks(linkedTo('Book Zero', 'ann'), row('bob', clone), [source]);
      const { next } = await link('Book Two', 'wren', 'Book One', 'bob');
      expect(next.voiceUuid).toBeTruthy();
      expect(await plays('Book Two', 'wren')).toBe('ANN');
    });

    it('gets none when it is replaced', async () => {
      writePt('qwen-ann', 'ANN');
      const source = row('ann', { overrideTtsVoices: { qwen: { name: 'qwen-ann' } } });
      twoBooks(linkedTo('Book Zero', 'ann'), bob(), [source]);
      const before = voiceFiles();
      await link('Book Two', 'wren', 'Book One', 'bob');
      expect(voiceFiles()).toEqual(before);
    });
  });

  describe('her own voice on a file the new character plays', () => {
    const shared = {
      voiceUuid: 'shared-uuid',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-shared-uuid' } },
    };
    const marked = (id: string) => ({ voiceId: id, ownVoiceId: id });
    const designOf = (title: string, id: string) =>
      post(title, `${id}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: id });

    it('is copied when a marked Bob plays it, and a design of him leaves her bytes', async () => {
      writePt('qwen-shared-uuid', 'SHARED');
      twoBooks(shared, designed('bob', 'shared-uuid', marked('bob')));
      const { next } = await link('Book Two', 'wren', 'Book One', 'bob');
      expect(next.voiceUuid).not.toBe('shared-uuid');
      expect((await designOf('Book One', 'bob')).status).toBe(200);
      expect(await plays('Book Two', 'wren')).toBe('SHARED');
    });

    it('is copied when a marked row above him plays it, and a design of either leaves her bytes', async () => {
      writePt('qwen-shared-uuid', 'SHARED');
      twoBooks(shared, bob(linkedTo('Book Zero', 'ann')), [
        designed('ann', 'shared-uuid', marked('ann')),
      ]);
      const { next } = await link('Book Two', 'wren', 'Book One', 'bob');
      expect(next.voiceUuid).not.toBe('shared-uuid');
      expect((await designOf('Book Zero', 'ann')).status).toBe(200);
      expect(await plays('Book Two', 'wren')).toBe('SHARED');
      expect((await designOf('Book One', 'bob')).status).toBe(200);
      expect(await plays('Book Two', 'wren')).toBe('SHARED');
    });

    it('is not copied when she is already linked to him', async () => {
      writePt('qwen-shared-uuid', 'SHARED');
      twoBooks({ ...shared, ...linkedTo('Book One', 'bob') }, designed('bob', 'shared-uuid'));
      const before = voiceFiles();
      await link('Book Two', 'wren', 'Book One', 'bob');
      expect(voiceFiles()).toEqual(before);
    });

    it('leaves his bytes when she is designed after the link', async () => {
      writePt('qwen-shared-uuid', 'SHARED');
      twoBooks(shared, designed('bob', 'shared-uuid', marked('bob')));
      await link('Book Two', 'wren', 'Book One', 'bob');
      expect((await design('wren/design-voice', { sampleVoiceId: 'wren' })).status).toBe(200);
      expect(await plays('Book One', 'bob')).toBe('SHARED');
    });
  });

  describe('a linked copy of a clone', () => {
    it('on the new character: nothing is lent and no cloned label is saved', async () => {
      writePt('qwen-ann-uuid', 'ANN');
      writePt('qwen-lib-c', 'CLONE');
      await clonedEntry();
      twoBooks(
        lentFromAnn(),
        row('bob', { ttsEngine: 'qwen', overrideTtsVoices: { qwen: linkedCopy } }),
        [ann()],
      );
      const { next } = await link('Book Two', 'wren', 'Book One', 'bob');
      expect(await plays('Book Two', 'wren')).toBe('ANN');
      expect(linkedVoice.lentOf(next as never).slots).toEqual([]);
      expect(JSON.stringify(next)).not.toContain('cloned');
    });

    it('on her, although the mark calls it lent: it stays, with its stored label', async () => {
      writePt('qwen-lib-c', 'CLONE');
      await clonedEntry();
      twoBooks({
        ...linkedTo('Book Zero', 'ann'),
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: linkedCopy },
        linkedVoice: {
          from: from('Book Zero', 'ann'),
          slots: { qwen: { name: 'qwen-lib-c', libraryUuid: 'lib-c' } },
        },
      });
      const { next } = await link('Book Two', 'wren', 'Book One', 'bob');
      expect(next.overrideTtsVoices.qwen).toEqual(linkedCopy);
      expect(linkedVoice.lentOf(next as never).slots).toEqual([]);
      expect(await plays('Book Two', 'wren')).toBe('CLONE');
    });

    it('whose entry cannot be read gives the error, not a link', async () => {
      writePt('qwen-lib-x', 'BYTES');
      const slot = { name: 'qwen-lib-x', libraryUuid: 'lib-x', provenance: 'designed' };
      twoBooks({}, row('bob', { overrideTtsVoices: { qwen: slot } }));
      await expect(prepared('Book Two', 'wren', 'Book One', 'bob')).rejects.toBeInstanceOf(
        prepare.LinkVoiceUnreadableError,
      );
    });
  });

  it('keeps a lent My voice when the new character has a clone', async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY');
    writePt('qwen-lib-c', 'CLONE');
    const slot = { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'designed' };
    const mine = { ttsEngine: 'qwen', overrideTtsVoices: { qwen: slot } };
    twoBooks(
      {
        ...linkedTo('Book Zero', 'ann'),
        ...mine,
        linkedVoice: {
          from: from('Book Zero', 'ann'),
          ttsEngine: 'qwen',
          slots: { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1' } },
        },
      },
      row('bob', clone),
      [row('ann', mine)],
    );
    await link('Book Two', 'wren', 'Book One', 'bob');
    expect(await plays('Book Two', 'wren')).toBe('LIBRARY');
  });

  it('gives the voice the new character plays through a link of his own', async () => {
    writePt('qwen-ann-uuid', 'ANN');
    twoBooks({}, row('bob', linkedTo('Book Zero', 'ann')), [ann()]);
    const { p } = await link('Book Two', 'wren', 'Book One', 'bob');
    expect(await plays('Book Two', 'wren')).toBe('ANN');
    expect(p.context).toMatchObject({ engine: 'kokoro', language: 'en' });
    expect(p.voiceId).toBe('ann');
  });
});

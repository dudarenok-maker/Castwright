/* Plan 317, "A hand link takes the linked character's voice": the state table through the real
   link route. "Plays" is the bytes of the file a render would read. The expected letters are
   written by hand from the plan. */
import {
  setupOwnVoiceApp,
  writeBook,
  writePt,
  row,
  designed,
  post,
  readRow,
  readRows,
  readPt,
  bookId,
  bookDir,
  libraryEntry,
  libSlot,
  renameFault,
  voiceFiles,
  stateOf,
  app,
  QWEN_KEY,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

setupOwnVoiceApp();

let separatedVoicePath: (uuid: string) => string;
beforeEach(async () => {
  ({ separatedVoicePath } = await import('../workspace/paths.js'));
});

const ONE = 'Book One'; // the old Wren, whom she follows
const TWO = 'Book Two'; // Bob
const THREE = 'Book Three'; // her
const FOUR = 'Book Four'; // Z, on the file she leaves, with no link

const NEW = 'STAGED-BY-SIDECAR'; // what the fake engine designs

beforeEach(() => {
  renameFault.suffix = '';
  writePt('qwen-a-uuid', 'A-VOICE');
  writePt('qwen-b-uuid', 'B-VOICE');
  writePt('qwen-t-uuid', 'T-VOICE');
  writePt('qwen-u-uuid', 'U-VOICE');
  writePt('qwen-c', 'C-VOICE');
});

const slot = (uuid: string) => ({ name: `qwen-${uuid}` });
const from = (title: string, characterId = 'wren') => ({ bookId: bookId(title), characterId });
const linkedTo = (title: string, characterId = 'wren') => ({
  matchedFrom: { ...from(title, characterId), bookTitle: title, confidence: 1 },
});

const oldWren = (extra: Row = {}) =>
  designed('wren', 'a-uuid', {
    name: 'Wren',
    overrideTtsVoices: { qwen: slot('a-uuid'), kokoro: { name: 'af_old' } },
    ...extra,
  });
const wrenOnT = () => designed('wren', 't-uuid', { name: 'Wren', voiceStyle: 'a newer voice' });

const bob = (extra: Row = {}) =>
  designed('bob', 'b-uuid', { name: 'Bob', voiceStyle: 'bob persona', ...extra });
const bobWithKokoro = () =>
  bob({ overrideTtsVoices: { qwen: slot('b-uuid'), kokoro: { name: 'bm_bob' } } });
const silentBob = (id = 'bob') => row(id, { name: 'Bob' });

/** Wren, linked to the old Wren, every value of hers lent. */
const lentA = (extra: Row = {}) =>
  row('wren', {
    name: 'Wren',
    voiceId: 'wren',
    voiceUuid: 'a-uuid',
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: slot('a-uuid') },
    linkedVoice: {
      from: from(ONE),
      voiceUuid: 'a-uuid',
      ttsEngine: 'qwen',
      voiceStyle: 'a bright voice',
      slots: { qwen: slot('a-uuid') },
    },
    ...linkedTo(ONE),
    ...extra,
  });
const lentAK = () =>
  lentA({
    overrideTtsVoices: { qwen: slot('a-uuid'), kokoro: { name: 'af_old' } },
    linkedVoice: {
      from: from(ONE),
      voiceUuid: 'a-uuid',
      ttsEngine: 'qwen',
      voiceStyle: 'a bright voice',
      slots: { qwen: slot('a-uuid'), kokoro: { name: 'af_old' } },
    },
  });

function library(wren: Row, theBob: Row, source: Row = oldWren(), z = 'a-uuid') {
  writeBook(ONE, 1, [source]);
  writeBook(TWO, 2, [theBob]);
  writeBook(THREE, 3, [wren]);
  writeBook(FOUR, 4, [designed('zed', z, { name: 'Zed' })]);
}

const link = (targetTitle = TWO, targetId = 'bob', sourceId = 'wren') =>
  post(THREE, 'link-prior', {
    confirmLastVoice: true,
    sourceCharacterId: sourceId,
    targetBookId: bookId(targetTitle),
    targetCharacterId: targetId,
  });
const linked = async (...args: Parameters<typeof link>) => {
  const res = await link(...args);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
};

const design = async (title: string, id: string) => {
  const res = await post(title, `${id}/design-voice`, {
    modelKey: QWEN_KEY,
    sampleVoiceId: id,
    persona: 'a bright voice',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

const save = async (id: string, title: string, override: Row | null, extra: Row = {}) => {
  const res = await request(app)
    .put(`/api/voices/${id}/override`)
    .send({ confirmLastVoice: true, override, scope: 'series', bookId: bookId(title), ...extra });
  expect([200, 204], JSON.stringify(res.body)).toContain(res.status);
};
/** A design and the Save after it, as the drawer sends them. */
const designAndSave = async (title: string, id: string) => {
  const before = readRow(title, id).overrideTtsVoices?.qwen ?? null;
  await design(title, id);
  const after = readRow(title, id);
  const name = after.voiceUuid ? `qwen-${after.voiceUuid}` : after.overrideTtsVoices.qwen.name;
  const extra = { characterId: id, voiceBefore: before };
  await save(after.voiceId ?? id, title, { engine: 'qwen', name }, extra);
};
/** What a render of the row would play: the bytes of its Qwen file, or the ready-made voice. */
async function plays(title: string, id: string): Promise<string> {
  const { castAsRendered } = await import('../tts/cast-as-rendered.js');
  const { createWorkspaceCastLoader } = await import('../tts/hydrate-reused-voice-workspace.js');
  const { qwenStorageKey } = await import('../tts/voice-mapping.js');
  const [r] = (await castAsRendered(
    [readRow(title, id) as never],
    createWorkspaceCastLoader(),
  )) as Row[];
  const engine = r.ttsEngine ?? 'qwen';
  const held = r.overrideTtsVoices?.[engine];
  if (!held) return 'automatic';
  if (engine !== 'qwen') return held.name;
  return readPt(held.libraryUuid ? `qwen-${held.libraryUuid}` : qwenStorageKey(r as never, r.id));
}

/** Every book saved with what the app reads. */
async function saveEveryBook() {
  for (const title of [ONE, TWO, THREE, FOUR]) {
    const got = await request(app).get(`/api/books/${bookId(title)}/state`);
    expect(got.status).toBe(200);
    const put = await request(app)
      .put(`/api/books/${bookId(title)}/state`)
      .send({ slice: 'cast', patch: { characters: got.body.cast.characters } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
  }
}

interface Case {
  wren: () => Row;
  bob: () => Row;
  source?: () => Row;
  /** The uuid of the file Z is on: the one she is on before the link. */
  z?: string;
  target?: [string, string];
  sound: string;
  /** The engines of the slots the new mark names. */
  lent: string[];
  check?: (r: Row) => void;
}

const CASES: Record<string, Case> = {
  'row 1: lent A and Kokoro take B and the Kokoro voice': {
    wren: lentAK,
    bob: bobWithKokoro,
    sound: 'B-VOICE',
    lent: ['kokoro', 'qwen'],
    check: (r) => expect(r.overrideTtsVoices.kokoro.name).toBe('bm_bob'),
  },
  'row 2: Bob has only B, so the Kokoro slot goes': {
    wren: lentAK,
    bob,
    sound: 'B-VOICE',
    lent: ['qwen'],
    check: (r) => expect(r.overrideTtsVoices.kokoro).toBeUndefined(),
  },
  'row 3: Bob has no voice, so the lent one goes': {
    wren: lentA,
    bob: silentBob,
    sound: 'automatic',
    lent: [],
    check: (r) => expect(r.voiceUuid).toBeUndefined(),
  },
  'row 5: Bob has a clone, so she keeps A as her own': {
    wren: lentA,
    bob: () =>
      row('bob', {
        name: 'Bob',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-c', libraryUuid: 'c', provenance: 'cloned' } },
      }),
    sound: 'A-VOICE',
    lent: [],
  },
  'row 7: her own Kokoro voice stays, the Qwen gap takes B': {
    wren: () =>
      lentA({
        ttsEngine: 'kokoro',
        overrideTtsVoices: { qwen: slot('a-uuid'), kokoro: { name: 'af_own' } },
        linkedVoice: {
          from: from(ONE),
          voiceUuid: 'a-uuid',
          voiceStyle: 'a bright voice',
          slots: { qwen: slot('a-uuid') },
        },
      }),
    bob: bobWithKokoro,
    sound: 'af_own',
    lent: ['qwen'],
    check: (r) => {
      expect(r.ttsEngine).toBe('kokoro');
      expect(r.linkedVoice.ttsEngine).toBeUndefined();
      expect(readPt(r.overrideTtsVoices.qwen.name)).toBe('B-VOICE');
      expect(r.voiceStyle).toBe('bob persona');
    },
  },
  'row 8: a tuned row takes B': {
    wren: () => lentA({ voiceState: 'tuned' }),
    bob,
    sound: 'B-VOICE',
    lent: ['qwen'],
  },
  'row 9: a locked row is not linked': {
    wren: () => lentA({ voiceState: 'locked' }),
    bob,
    source: wrenOnT,
    sound: 'A-VOICE',
    lent: ['qwen'],
    check: (r) => expect(r.matchedFrom.bookId).toBe(bookId(ONE)),
  },
  'row 10: no mark, on the file of the linked Wren': {
    wren: () =>
      lentA({
        linkedVoice: undefined,
        overrideTtsVoices: { qwen: slot('a-uuid'), kokoro: { name: 'af_old' } },
      }),
    bob,
    sound: 'B-VOICE',
    lent: ['qwen'],
    check: (r) => {
      expect(r.voiceStyle).toBe('bob persona');
      expect(r.linkedVoice.voiceStyle).toBe('bob persona');
      expect(r.overrideTtsVoices.kokoro).toBeUndefined();
    },
  },
  'row 11: no mark, on another file': {
    wren: () =>
      lentA({
        linkedVoice: undefined,
        voiceUuid: 'u-uuid',
        overrideTtsVoices: { qwen: slot('u-uuid') },
      }),
    bob,
    z: 'u-uuid',
    sound: 'U-VOICE',
    lent: [],
  },
  'row 11: no mark, only an equal preset': {
    wren: () =>
      row('wren', {
        name: 'Wren',
        voiceId: 'wren',
        ttsEngine: 'kokoro',
        overrideTtsVoices: { kokoro: { name: 'af_old' } },
        ...linkedTo(ONE),
      }),
    bob,
    source: () => oldWren({ ttsEngine: 'kokoro' }),
    sound: 'af_old',
    lent: ['qwen'],
  },
  'row 12: linked to the same Wren, who moved to T': {
    wren: lentA,
    bob,
    source: wrenOnT,
    target: [ONE, 'wren'],
    sound: 'T-VOICE',
    lent: ['qwen'],
  },
  'a link that changed while the old mark stayed: what equals that mark is hers': {
    wren: () => lentA({ ...linkedTo(TWO, 'bob') }),
    bob,
    target: [ONE, 'wren'],
    source: wrenOnT,
    sound: 'A-VOICE',
    lent: [],
  },
  'a designed voice never saved stays hers': {
    wren: () => row('wren', { name: 'Wren', voiceUuid: 'u-uuid', ttsEngine: 'qwen' }),
    bob,
    z: 'u-uuid',
    sound: 'U-VOICE',
    lent: [],
  },
  'a voice with no uuid stays hers': {
    wren: () => {
      writePt('qwen-wren-own', 'OLD-VOICE');
      return row('wren', {
        name: 'Wren',
        voiceId: 'wren-own',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-wren-own' } },
      });
    },
    bob,
    sound: 'OLD-VOICE',
    lent: [],
  },
};

const markedSlots = (r: Row) => Object.keys(r.linkedVoice?.slots ?? {}).sort();

describe('the state table through the route', () => {
  it.each(Object.entries(CASES))('%s', async (_name, c) => {
    library(c.wren(), c.bob(), c.source?.(), c.z);

    await linked(...(c.target ?? []));

    const check = async () => {
      expect(await plays(THREE, 'wren')).toBe(c.sound);
      const after = readRow(THREE, 'wren');
      expect(markedSlots(after)).toEqual(c.lent);
      c.check?.(after);
    };
    await check();
    await design(FOUR, 'zed');
    await check();
    await saveEveryBook();
    await check();
  });

  it('row 4: after row 3 Bob gets his first design, and she hears it through the link', async () => {
    library(lentA(), silentBob());
    await linked();

    await designAndSave(TWO, 'bob');

    expect(await plays(THREE, 'wren')).toBe(NEW);
    await design(FOUR, 'zed');
    expect(await plays(THREE, 'wren')).toBe(NEW);
    await saveEveryBook();
    expect(await plays(THREE, 'wren')).toBe(NEW);
  });

  it('writes the link, the mark and the voice together, with the link made by hand', async () => {
    library(lentA(), bob());

    await linked();

    expect(readRow(THREE, 'wren')).toMatchObject({
      voiceId: 'bob',
      voiceUuid: 'b-uuid',
      matchedFrom: { ...from(TWO, 'bob'), byHand: true },
      linkedVoice: { from: from(TWO, 'bob'), voiceUuid: 'b-uuid' },
    });
  });
});

describe('a tuned voice of her own (row 6, the link half)', () => {
  it.each(['bob', 'wren'])('with the id %s she is linked to Bob and plays T', async (id) => {
    library(
      designed(id, 't-uuid', { name: 'Wren', voiceId: id, voiceState: 'tuned' }),
      bob(),
      oldWren(),
      't-uuid',
    );

    await linked(TWO, 'bob', id);

    expect(await plays(THREE, id)).toBe('T-VOICE');
    expect(markedSlots(readRow(THREE, id))).toEqual([]);
  });
});

const everything = () => ({
  casts: [ONE, TWO, THREE, FOUR].map((t) => readRows(t)),
  files: voiceFiles().map((f) => `${f}=${readPt(f.replace(/\.pt$/, ''))}`),
});

describe('a link writes once, or not at all', () => {
  it('a second identical request changes nothing', async () => {
    library(lentAK(), bobWithKokoro());
    await linked();
    const first = everything();

    await linked();

    expect(everything()).toEqual(first);
  });

  it('a failed write of her cast leaves both casts and the voice files as they were', async () => {
    /* No uuid: the link copies her file first, and takes the copy back. */
    writePt('qwen-wren-own', 'OLD-VOICE');
    library(
      row('wren', {
        name: 'Wren',
        voiceId: 'wren-own',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-wren-own' } },
      }),
      bob(),
    );
    const before = everything();
    renameFault.dest = join(bookDir(THREE), '.audiobook', 'cast.json');

    const res = await link();

    renameFault.dest = '';
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(everything()).toEqual(before);
  });
});

/* What an analysis leaves when it removes a link: the voice is hers, under her own id. */
const kept = (extra: Row) =>
  row('wren', { name: 'Wren', voiceId: 'wren', ownVoiceId: 'wren', ...extra });
const KEPT: Record<string, { wren: () => Row; sound: string }> = {
  'a designed voice on the file of her old source': {
    wren: () =>
      kept({
        voiceUuid: 'a-uuid',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: slot('a-uuid') },
      }),
    sound: 'A-VOICE',
  },
  'a Kokoro voice': {
    wren: () => kept({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_own' } } }),
    sound: 'af_own',
  },
  'a My voice': { wren: () => kept(libSlot), sound: 'LIB-VOICE' },
};

describe('a kept voice stays kept', () => {
  const BOBS: Record<string, () => Row> = {
    'a Bob without a voice': () => silentBob('wren'),
    'a Bob with a voice': () => bob({ id: 'wren' }),
  };

  describe.each(Object.entries(KEPT))('%s', (_name, k) => {
    it.each(Object.entries(BOBS))('linked to %s, she plays what she played', async (_b, theBob) => {
      await libraryEntry();
      writePt('qwen-lib-1', 'LIB-VOICE');
      library(k.wren(), theBob());

      await linked(TWO, 'wren');
      expect(await plays(THREE, 'wren')).toBe(k.sound);

      for (const title of [ONE, TWO]) {
        await designAndSave(title, 'wren');
        expect(await plays(THREE, 'wren'), `design on ${title}`).toBe(k.sound);
        await save('wren', title, { engine: 'kokoro', name: 'bm_george' });
        expect(await plays(THREE, 'wren'), `pick on ${title}`).toBe(k.sound);
        await save('wren', title, null);
        expect(await plays(THREE, 'wren'), `Auto on ${title}`).toBe(k.sound);
      }
      expect(readRows(THREE)).toHaveLength(1);
    });
  });
});

/* Plan 317 decision 19: after "Don't reuse" she is on a copy of the declined character's voice.
   An untouched copy counts as lent on a later hand link; a voice she got since stays hers. */
describe('an untouched "Don\'t reuse" copy', () => {
  /** "Don't reuse" of the old Wren, and the uuid of the copy it made. */
  const decline = async () => {
    const res = await post(THREE, 'wren/decline-voice-link', { fromBookId: bookId(ONE) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.separated).toBe(true);
    const uuid = readRow(THREE, 'wren').voiceUuid as string;
    expect(uuid).not.toBe('a-uuid');
    return uuid;
  };
  const record = (uuid: string) => JSON.parse(readFileSync(separatedVoicePath(uuid), 'utf8'));
  const pickOnHer = (override: Row | null) =>
    save('wren', THREE, override, { scope: 'book', characterId: 'wren', series: 'book' });
  const lentWith = (extra: Record<string, { name: string; libraryUuid?: string }>) => () => {
    const slots = { qwen: slot('a-uuid'), ...extra };
    return lentA({
      overrideTtsVoices: slots,
      linkedVoice: { ...lentA().linkedVoice, slots },
    });
  };
  const oldWrenWith = (extra: Row) => oldWren({ overrideTtsVoices: { qwen: slot('a-uuid'), ...extra } });

  it('records the hash of the copy and the ready-made voice she only had through the link', async () => {
    library(lentAK(), bob());

    const uuid = await decline();

    expect(record(uuid)).toEqual({
      declined: true,
      copy: {
        pt: createHash('sha256').update('A-VOICE').digest('hex'),
        slots: { kokoro: 'af_old' },
      },
    });
  });

  it('a row with no mark records what the old link gave it', async () => {
    const { linkedVoice: _mark, ...unmarked } = lentAK();
    library(unmarked, bob());

    const uuid = await decline();

    expect(record(uuid).copy.slots).toEqual({ kokoro: 'af_old' });
  });

  it('a hand link to Bob: she plays B, and follows what Bob plays afterwards', async () => {
    library(lentA(), bob());
    await decline();

    await linked();

    expect(await plays(THREE, 'wren')).toBe('B-VOICE');
    expect(markedSlots(readRow(THREE, 'wren'))).toEqual(['qwen']);
    await designAndSave(TWO, 'bob');
    await saveEveryBook();
    expect(await plays(THREE, 'wren')).toBe(await plays(TWO, 'bob'));
    expect(await plays(THREE, 'wren')).toBe(NEW);
  });

  it('a voice designed and saved for her on the copy stays hers', async () => {
    library(lentA(), bob());
    await decline();
    await designAndSave(THREE, 'wren');

    await linked();

    expect(await plays(THREE, 'wren')).toBe(NEW);
    expect(markedSlots(readRow(THREE, 'wren'))).toEqual([]);
  });

  it('an emotion designed on the untouched copy: she takes B and the emotion file stays', async () => {
    library(lentA(), bob());
    const uuid = await decline();
    const res = await post(THREE, 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
      persona: 'a bright voice',
      emotion: 'angry',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(voiceFiles()).toContain(`qwen-${uuid}__angry.pt`);

    await linked();

    expect(await plays(THREE, 'wren')).toBe('B-VOICE');
    expect(voiceFiles()).toContain(`qwen-${uuid}__angry.pt`);
    expect(voiceFiles()).toContain(`qwen-${uuid}.pt`);
  });

  it('Bob has no voice: the copy goes, and she gets his first design', async () => {
    library(lentA(), silentBob());
    await decline();

    await linked();

    expect(await plays(THREE, 'wren')).toBe('automatic');
    await designAndSave(TWO, 'bob');
    expect(await plays(THREE, 'wren')).toBe(NEW);
  });

  it('Bob has a clone: she keeps the copy as her own', async () => {
    library(lentA(), CASES['row 5: Bob has a clone, so she keeps A as her own'].bob());
    await decline();

    await linked();

    expect(await plays(THREE, 'wren')).toBe('A-VOICE');
    expect(markedSlots(readRow(THREE, 'wren'))).toEqual([]);
  });

  it.each([
    ['Kokoro voice', 'kokoro', { name: 'af_old' }],
    ['My voice', 'coqui', { name: 'qwen-lib-1', libraryUuid: 'lib-1' }],
  ])('a lent %s goes with the untouched copy', async (_n, engine, value) => {
    library(lentWith({ [engine]: value })(), bob(), oldWrenWith({ [engine]: value }));
    await decline();
    expect(readRow(THREE, 'wren').overrideTtsVoices[engine].name).toBe(value.name);

    await linked();

    expect(await plays(THREE, 'wren')).toBe('B-VOICE');
    expect(readRow(THREE, 'wren').overrideTtsVoices[engine]).toBeUndefined();
  });

  it.each(['lib-1', undefined])(
    'a lent My voice on Qwen goes (her uuid before "Don\'t reuse": %s)',
    async (uuid) => {
      await libraryEntry();
      writePt('qwen-lib-1', 'LIB-VOICE');
      const mine = { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'designed' };
      const held = { ttsEngine: 'qwen', voiceUuid: uuid, overrideTtsVoices: { qwen: mine } };
      library(
        lentA({ ...held, linkedVoice: { from: from(ONE), voiceUuid: uuid, slots: { qwen: mine } } }),
        bob(),
        row('wren', { name: 'Wren', ...held }),
      );
      await decline();

      await linked();

      expect(await plays(THREE, 'wren')).toBe('B-VOICE');
    },
  );

  it('a different Kokoro voice picked after "Don\'t reuse" stays', async () => {
    library(lentAK(), bob(), oldWrenWith({ kokoro: { name: 'af_old' } }));
    await decline();
    await pickOnHer({ engine: 'kokoro', name: 'bm_george' });

    await linked();

    expect(readRow(THREE, 'wren').overrideTtsVoices.kokoro.name).toBe('bm_george');
    expect(await plays(THREE, 'wren')).toBe('bm_george');
    expect(markedSlots(readRow(THREE, 'wren'))).toEqual(['qwen']);
  });

  it.each([
    ['an empty record', (p: string) => writeFileSync(p, '')],
    ['a record without a copy', (p: string) => writeFileSync(p, '{"declined":true}')],
    ['a record that is not JSON', (p: string) => writeFileSync(p, 'not json')],
    [
      'a record that cannot be read',
      (p: string) => {
        rmSync(p);
        mkdirSync(p);
      },
    ],
  ])('with %s she keeps her voice', async (_n, damage) => {
    library(lentA(), bob());
    const uuid = await decline();
    damage(separatedVoicePath(uuid));

    await linked();

    expect(await plays(THREE, 'wren')).toBe('A-VOICE');
    expect(markedSlots(readRow(THREE, 'wren'))).toEqual([]);
  });
});

/* Step 16: the answer says what every character of her book has now, and the page takes it. */

/* The page's own functions, loaded by path as borrowed-voice-saves.test.ts does. */
const clientModule = (file: string) =>
  import(/* @vite-ignore */ new URL(`../../../src/${file}`, import.meta.url).href);

const castBytes = () =>
  [ONE, TWO, THREE, FOUR].map((t) => readFileSync(join(bookDir(t), '.audiobook', 'cast.json'), 'utf8'));

describe('the answer of a link', () => {
  it('says what every character of her book has now, and that the link is by hand', async () => {
    library(lentAK(), bobWithKokoro());

    const res = await linked();

    expect(res.body.matchedFrom).toEqual({
      ...from(TWO, 'bob'),
      bookTitle: TWO,
      confidence: 1,
      byHand: true,
    });
    expect(res.body.voice).toBeUndefined();
    expect(res.body.castVoices).toHaveLength(readRows(THREE).length);
    expect(res.body.castVoices[0]).toMatchObject({
      id: 'wren',
      voiceId: 'bob',
      voiceUuid: 'b-uuid',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: slot('b-uuid'), kokoro: { name: 'bm_bob' } },
    });
  });

  it('says that no link was saved on a locked row', async () => {
    library(lentA({ voiceState: 'locked' }), bob());

    const res = await linked();

    expect(res.body.matchedFrom.byHand).toBeUndefined();
    expect(res.body.castVoices[0]).toMatchObject({ id: 'wren', voiceUuid: 'a-uuid' });
  });

  it('is a 409 while her book is analysed, and nothing is written', async () => {
    library(lentA(), bob());
    const before = castBytes();
    const { runBookJob } = await import('../workspace/book-jobs.js');
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    const job = await runBookJob(bookId(THREE), 'analysis', () => gate);

    const res = await link();

    finish();
    await (job as { done: Promise<unknown> }).done;
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('book_busy');
    expect(castBytes()).toEqual(before);
  });

  it('a write error answers a sentence without a path', async () => {
    library(lentA(), bob());
    renameFault.dest = join(bookDir(THREE), '.audiobook', 'cast.json');

    const res = await link();

    renameFault.dest = '';
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/^[A-Z].*\.$/);
    expect(res.body.error).not.toMatch(/[\\/]|cast\.json|EPERM|EBUSY|EACCES/);
  });
});

describe('the cast save after the link', () => {
  it.each(['tuned', 'generated'])(
    'keeps the link, the voice and the engine of a %s row',
    async (voiceState) => {
      const { withSavedVoices } = await clientModule('lib/saved-voices.ts');
      const { castSlice } = await clientModule('store/cast-slice.ts');
      library(
        row('wren', { name: 'Wren', voiceId: 'v_mine', voiceState, ttsEngine: null }),
        bob(),
      );
      const state = await request(app).get(`/api/books/${bookId(THREE)}/state`);
      const held = state.body.cast.characters as Row[];
      const res = await linked();

      /* As the page does it: the voices of the answer, then the link. */
      const characters = castSlice.reducer(
        { characters: withSavedVoices(held, held, res.body.castVoices) },
        castSlice.actions.applyManualMatch({ characterId: 'wren', ...res.body }),
      ).characters as Row[];
      expect(characters[0].matchedFrom).toMatchObject({ ...from(TWO, 'bob'), byHand: true });

      const put = await request(app)
        .put(`/api/books/${bookId(THREE)}/state`)
        .send({ slice: 'cast', patch: { characters } });
      expect(put.status, JSON.stringify(put.body)).toBe(200);

      expect(readRow(THREE, 'wren')).toMatchObject({
        voiceId: 'bob',
        voiceUuid: 'b-uuid',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: slot('b-uuid') },
        matchedFrom: { ...from(TWO, 'bob'), byHand: true },
      });
      expect(await plays(THREE, 'wren')).toBe('B-VOICE');
    },
  );
});

/* Plan 317, "The automatic match": a link made by hand stays. The server sees a match as a cast save
   in which `matchedFrom` changed. */
describe('the automatic match leaves a link made by hand alone', () => {
  const getRows = async (): Promise<Row[]> => {
    const got = await request(app).get(`/api/books/${bookId(THREE)}/state`);
    expect(got.status).toBe(200);
    return got.body.cast.characters;
  };
  const putRows = async (characters: Row[]) => {
    const put = await request(app)
      .put(`/api/books/${bookId(THREE)}/state`)
      .send({ slice: 'cast', patch: { characters } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
  };
  /** The row as the page sends it after a match to the old Wren: link, id and voice are hers. */
  const matchedToWren = (r: Row): Row => ({
    ...r,
    voiceId: 'wren',
    voiceState: 'reused',
    voiceUuid: 'a-uuid',
    ttsEngine: 'qwen',
    voiceStyle: 'a stale persona',
    overrideTtsVoices: { qwen: slot('a-uuid') },
    matchedFrom: { ...from(ONE), bookTitle: ONE, confidence: 0.9 },
    matchFactors: [],
  });
  const visit = async () =>
    putRows((await getRows()).map((r) => (r.id === 'wren' ? matchedToWren(r) : r)));
  const held = () => {
    const r = readRow(THREE, 'wren');
    return {
      link: [r.matchedFrom?.bookId, r.matchedFrom?.characterId],
      voiceId: r.voiceId,
      voiceUuid: r.voiceUuid,
      ttsEngine: r.ttsEngine,
      voiceStyle: r.voiceStyle,
      slots: r.overrideTtsVoices,
    };
  };
  /** An old hand link: a full link to Bob, his voice on her row, no mark and no flag. */
  const oldHandLink = () =>
    row('wren', {
      name: 'Wren',
      voiceId: 'bob',
      voiceUuid: 'b-uuid',
      voiceState: 'reused',
      voiceStyle: 'bob persona',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: slot('b-uuid') },
      ...linkedTo(TWO, 'bob'),
    });
  const START: Record<string, () => Promise<void>> = {
    'a link made by hand': async () => {
      library(lentA(), bob());
      await linked();
    },
    'an old full link with no flag and no mark': async () => library(oldHandLink(), bob()),
  };

  describe.each(Object.entries(START))('%s', (_name, start) => {
    it('row 14: a changed link in a cast save changes nothing', async () => {
      await start();
      const before = held();

      await visit();

      expect(held()).toEqual(before);
      expect(await plays(THREE, 'wren')).toBe('B-VOICE');
    });

    it('survives three visits to the confirm step, and has its mark and the flag', async () => {
      await start();
      const before = held();

      for (let i = 0; i < 3; i++) {
        await visit();
        await putRows(await getRows());
      }

      expect(held()).toEqual(before);
      const r = readRow(THREE, 'wren');
      expect(r.matchedFrom.byHand).toBe(true);
      expect(r.linkedVoice.from).toEqual(from(TWO, 'bob'));
    });

    it('can still be removed by a save with no link', async () => {
      await start();

      await putRows(
        (await getRows()).map((r) => {
          if (r.id !== 'wren') return r;
          const { matchedFrom: _gone, ...rest } = r;
          return rest;
        }),
      );

      expect(readRow(THREE, 'wren').matchedFrom).toBeUndefined();
    });

    it('is not touched by the link pass of an analysis, which has a better match', async () => {
      await start();
      const { linkSeriesReuseAtAnalysis } = await import('../workspace/series-reuse-link.js');
      const rows = readRows(THREE);
      const before = structuredClone(rows);

      expect(await linkSeriesReuseAtAnalysis(bookId(THREE), rows as never)).toBe(0);

      expect(rows).toEqual(before);
    });
  });

  it('a link of an analysis, marked and with no flag, still moves', async () => {
    library(lentA({ ...linkedTo(TWO, 'bob'), linkedVoice: { from: from(TWO, 'bob') } }), bob());

    await visit();

    expect(readRow(THREE, 'wren').matchedFrom).toMatchObject(from(ONE));
  });

  it('a second hand link moves the link', async () => {
    library(lentA(), bob());
    await linked();

    await linked(ONE, 'wren');

    expect(readRow(THREE, 'wren').matchedFrom).toMatchObject({ ...from(ONE), byHand: true });
    expect(await plays(THREE, 'wren')).toBe('A-VOICE');
  });

  it('a character added from the roster by hand keeps her link', async () => {
    library(lentA(), bob());
    const res = await post(THREE, 'add-from-roster', {
      targetBookId: bookId(TWO),
      targetCharacterId: 'bob',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const added = res.body.character;
    expect(added.matchedFrom.byHand).toBe(true);

    await putRows(
      (await getRows()).map((r) => (r.id === added.id ? matchedToWren(r) : r)),
    );

    expect(readRow(THREE, added.id).matchedFrom).toMatchObject({
      ...from(TWO, 'bob'),
      byHand: true,
    });
  });

  it('the clean-up still removes an outdated link by hand, and she keeps her voice', async () => {
    library(lentA(), bob());
    await linked();
    /* Bob's book now comes after hers, so the link is out of date. */
    writeBook(TWO, 5, [bob()]);
    const { staleReuseLinkKeys, applyStaleLinkPrune } = await import(
      '../workspace/series-reuse-link.js'
    );
    const rows = readRows(THREE) as never as Parameters<typeof applyStaleLinkPrune>[0];

    expect(await applyStaleLinkPrune(rows, await staleReuseLinkKeys(bookId(THREE), rows))).toBe(1);

    const r = rows[0] as Row;
    expect(r.matchedFrom).toBeUndefined();
    expect(readPt(r.overrideTtsVoices.qwen.name)).toBe('B-VOICE');
  });
});

/* Plan 317 decision 15: a cast save that moves a link an analysis made (the automatic match). Only
   the link moves, and she keeps the voice she plays as her own. */
describe('the automatic match moves the link, not the voice', () => {
  const ZERO = 'Book Zero'; // a book above Bob

  /** The page's save after a match: the new link, and the voice it already shows for him. */
  const match = async (title = TWO, id = 'bob') => {
    const got = await request(app).get(`/api/books/${bookId(THREE)}/state`);
    expect(got.status).toBe(200);
    const characters = (got.body.cast.characters as Row[]).map((r) =>
      r.id !== 'wren'
        ? r
        : {
            ...r,
            voiceId: id,
            voiceState: 'reused',
            voiceUuid: 'b-uuid',
            ttsEngine: 'qwen',
            overrideTtsVoices: { qwen: slot('b-uuid') },
            matchedFrom: { ...from(title, id), bookTitle: title, confidence: 0.9 },
          },
    );
    const put = await request(app)
      .put(`/api/books/${bookId(THREE)}/state`)
      .send({ slice: 'cast', patch: { characters } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    return put;
  };

  const marked = (slots: Row, extra: Row = {}): Row => ({
    voiceId: 'wren',
    ...extra,
    linkedVoice: { from: from(ONE), slots, ...(extra.voiceUuid ? { voiceUuid: extra.voiceUuid } : {}) },
    ...linkedTo(ONE),
  });
  const wrenRow = (extra: Row) => row('wren', { name: 'Wren', ...extra });

  interface Move {
    source: () => Row;
    wren: () => Row;
    sound: string;
    /** The slots the new mark names when Bob has a Qwen voice. */
    filled: string[];
    ownMark: boolean;
  }
  const noUuid = { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-v_wren' } } };
  const presetA = { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_old' } } };
  const MOVES: Record<string, Move> = {
    'a designed voice stored on her row': {
      source: () => oldWren(),
      wren: () => lentA(),
      sound: 'A-VOICE',
      filled: [],
      ownMark: true,
    },
    'a designed voice she only has through the link': {
      source: () => oldWren(),
      wren: () => wrenRow({ voiceId: 'wren', linkedVoice: { from: from(ONE) }, ...linkedTo(ONE) }),
      sound: 'A-VOICE',
      filled: [],
      ownMark: true,
    },
    'a designed voice without a uuid': {
      source: () => wrenRow({ voiceId: 'v_wren', ...noUuid }),
      wren: () => wrenRow({ ...noUuid, ...marked(noUuid.overrideTtsVoices, { voiceId: 'v_wren' }) }),
      sound: 'A-VOICE',
      filled: [],
      ownMark: true,
    },
    'a My voice': {
      source: () => wrenRow({ voiceId: 'wren', ...libSlot }),
      wren: () => wrenRow({ ...libSlot, ...marked(libSlot.overrideTtsVoices) }),
      sound: 'LIB-VOICE',
      filled: [],
      ownMark: true,
    },
    'a Kokoro voice': {
      source: () => wrenRow({ voiceId: 'wren', ...presetA }),
      wren: () => wrenRow({ ...presetA, ...marked(presetA.overrideTtsVoices) }),
      sound: 'af_old',
      filled: ['qwen'],
      ownMark: false,
    },
  };

  beforeEach(async () => {
    writePt('qwen-v_wren', 'A-VOICE');
    writePt('qwen-lib-1', 'LIB-VOICE');
    await libraryEntry();
  });

  const BOBS: Record<string, () => Row> = {
    'a Bob with a voice': () => bob(),
    'a Bob without a voice': () => silentBob(),
  };

  describe.each(Object.entries(MOVES))('row 13: %s', (_name, m) => {
    it.each(Object.entries(BOBS))('moved to %s, she keeps it', async (bobName, theBob) => {
      library(m.wren(), theBob(), m.source(), 't-uuid');

      const res = await match();

      expect(await plays(THREE, 'wren')).toBe(m.sound);
      const r = readRow(THREE, 'wren');
      expect(r.matchedFrom).toMatchObject(from(TWO, 'bob'));
      expect(r.matchedFrom.byHand).toBeUndefined();
      expect(r.voiceId).toBe('bob');
      expect(r.linkedVoice.from).toEqual(from(TWO, 'bob'));
      expect(markedSlots(r)).toEqual(bobName === 'a Bob with a voice' ? m.filled : []);
      expect(r.ownVoiceId).toBe(m.ownMark ? 'bob' : undefined);
      const answered = res.body.castVoices.find((v: Row) => v.id === 'wren');
      expect(answered.overrideTtsVoices).toEqual(r.overrideTtsVoices);
    });
  });

  /* Row 80: after the move, a design and its Save on one character changes that one only. */
  const SHAPES: Record<string, { move: keyof typeof MOVES; bob: () => Row }> = {
    'a designed voice': { move: 'a designed voice stored on her row', bob: () => bob() },
    'a Kokoro voice': { move: 'a Kokoro voice', bob: () => bob() },
    'a Kokoro voice, and a Bob without a voice on her voice id': {
      move: 'a Kokoro voice',
      bob: () => row('bob', { name: 'Bob', voiceId: 'wren' }),
    },
    'a Kokoro voice, and a Bob without a voice': {
      move: 'a Kokoro voice',
      bob: () => silentBob(),
    },
    'a designed voice, and a Bob without a voice': {
      move: 'a designed voice stored on her row',
      bob: () => silentBob(),
    },
    'a Bob on file A with his own mark': {
      move: 'a designed voice stored on her row',
      bob: () => designed('bob', 'a-uuid', { name: 'Bob', voiceId: 'bob', ownVoiceId: 'bob' }),
    },
    'a Bob on file A, which the marked row one above him owns': {
      move: 'a designed voice stored on her row',
      bob: () => {
        writeBook(ZERO, 0, [
          designed('elder', 'a-uuid', { name: 'Elder', voiceId: 'elder', ownVoiceId: 'elder' }),
        ]);
        return designed('bob', 'a-uuid', {
          name: 'Bob',
          voiceId: 'elder',
          linkedVoice: { from: from(ZERO, 'elder'), voiceUuid: 'a-uuid', slots: { qwen: slot('a-uuid') } },
          ...linkedTo(ZERO, 'elder'),
        });
      },
    },
  };
  const OTHERS: Record<string, [string, string]> = {
    'her old source': [ONE, 'wren'],
    Bob: [TWO, 'bob'],
  };

  describe.each(Object.entries(SHAPES))('row 80: %s', (_name, shape) => {
    const moved = async () => {
      const m = MOVES[shape.move];
      library(m.wren(), shape.bob(), m.source(), 't-uuid');
      await match();
      return m.sound;
    };

    it.each(Object.entries(OTHERS))('a design of %s leaves her voice', async (_o, [title, id]) => {
      const sound = await moved();

      await designAndSave(title, id);

      expect(await plays(THREE, 'wren')).toBe(sound);
    });

    it.each([true, false])('a design of her changes only her (confirmed: %s)', async (confirmed) => {
      const sound = await moved();
      stateOf(THREE, { castConfirmed: confirmed });
      const before = [await plays(ONE, 'wren'), await plays(TWO, 'bob')];

      await designAndSave(THREE, 'wren');

      expect(await plays(THREE, 'wren')).toBe(NEW);
      expect([await plays(ONE, 'wren'), await plays(TWO, 'bob')]).toEqual(before);
      for (const [title, id] of Object.values(OTHERS)) {
        /* For that row alone: a series write by voice id passes over a row with a mark. */
        const onRow = { scope: 'book', series: 'book' };
        await save(id, title, { engine: 'kokoro', name: 'bm_george' }, onRow);
        expect(readRow(title, id).overrideTtsVoices.kokoro.name).toBe('bm_george');
        expect(await plays(THREE, 'wren'), `pick on ${title}`).toBe(NEW);
        await save(id, title, null, onRow);
        expect(await plays(THREE, 'wren'), `Auto on ${title}`).toBe(NEW);
      }
      expect(sound).not.toBe(NEW);
    });
  });

  it('the save that also confirms the cast leaves her voice', async () => {
    library(lentA(), bob());
    stateOf(THREE, { castConfirmed: false });

    await match();
    const put = await request(app)
      .put(`/api/books/${bookId(THREE)}/state`)
      .send({ slice: 'state', patch: { castConfirmed: true } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    await saveEveryBook();

    expect(await plays(THREE, 'wren')).toBe('A-VOICE');
  });

  const clone = { name: 'qwen-c', libraryUuid: 'c', provenance: 'cloned' };
  it.each<[string, () => Row]>([
    ['no voice at all', () => wrenRow({ voiceId: 'wren' })],
    [
      'only a clone through the link',
      () => wrenRow({ voiceId: 'wren', ttsEngine: 'qwen', overrideTtsVoices: { qwen: clone } }),
    ],
  ])('with %s on her old source she takes the new voice, lent', async (_name, source) => {
    library(
      row('wren', {
        name: 'Wren',
        voiceId: 'wren',
        voiceState: 'reused',
        linkedVoice: { from: from(ONE) },
        ...linkedTo(ONE),
      }),
      bob(),
      source(),
      't-uuid',
    );

    await match();

    expect(await plays(THREE, 'wren')).toBe('B-VOICE');
    expect(markedSlots(readRow(THREE, 'wren'))).toEqual(['qwen']);
  });

  it('a link moves twice and she still plays A', async () => {
    library(lentA(), bob());

    await match();
    await saveEveryBook();
    await match(ONE, 'wren');

    expect(readRow(THREE, 'wren').matchedFrom).toMatchObject(from(ONE));
    expect(await plays(THREE, 'wren')).toBe('A-VOICE');
  });

  it('a hand link afterwards leaves the kept voice', async () => {
    library(lentA(), bob());
    await match();

    await linked();

    expect(await plays(THREE, 'wren')).toBe('A-VOICE');
  });

  /* The row on disk stays, old link and all; the next match tries again. */
  const castOf = (title: string) => join(bookDir(title), '.audiobook', 'cast.json');
  it.each<[string, () => void]>([
    ['her old source cannot be read', () => writeFileSync(castOf(ONE), '{ not json')],
    ['the new character cannot be read', () => writeFileSync(castOf(TWO), '{ not json')],
    [
      'her never saved voice has no file',
      () => {
        const r = readRow(THREE, 'wren');
        delete r.overrideTtsVoices;
        delete r.linkedVoice.slots;
        r.voiceUuid = 'u-gone';
        writeBook(THREE, 3, [r]);
      },
    ],
  ])('row stays as it is when %s', async (_name, break_) => {
    library(lentA(), bob());
    /* Her book must keep a mark for its old link: a full link with none counts as made by hand. */
    break_();
    const before = readRow(THREE, 'wren');
    const put = await request(app)
      .put(`/api/books/${bookId(THREE)}/state`)
      .send({
        slice: 'cast',
        patch: {
          characters: [
            {
              ...before,
              voiceId: 'bob',
              voiceUuid: 'b-uuid',
              overrideTtsVoices: { qwen: slot('b-uuid') },
              matchedFrom: { ...from(TWO, 'bob'), bookTitle: TWO, confidence: 0.9 },
            },
          ],
        },
      });

    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(readRow(THREE, 'wren')).toEqual(before);
  });
});

/* Plan 317, "The automatic match": a first link, and a move within one person (step 18b). The save
   is sent as the page sends a match: the new link and id, and no voice of the new character. */
const matchOnConfirm = async (title: string, id: string) => {
  const got = await request(app).get(`/api/books/${bookId(THREE)}/state`);
  expect(got.status).toBe(200);
  const characters = (got.body.cast.characters as Row[]).map((r) => ({
    ...r,
    voiceId: id,
    voiceState: 'reused',
    matchedFrom: { ...from(title, id), bookTitle: title, confidence: 0.9 },
  }));
  const put = await request(app)
    .put(`/api/books/${bookId(THREE)}/state`)
    .send({ slice: 'cast', patch: { characters } });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  return put;
};

describe('the first link of the automatic match', () => {
  const wrenRow = (extra: Row) => row('wren', { name: 'Wren', ...extra });

  interface First {
    wren: () => Row;
    sound: string;
    qwen: boolean;
  }
  const OWN: Record<string, First> = {
    'a designed voice': {
      wren: () => designed('wren', 'u-uuid', { name: 'Wren' }),
      sound: 'U-VOICE',
      qwen: true,
    },
    'a designed voice never saved': {
      wren: () => wrenRow({ voiceUuid: 'u-uuid', ttsEngine: 'qwen' }),
      sound: 'U-VOICE',
      qwen: true,
    },
    'a designed voice without a uuid': {
      wren: () =>
        wrenRow({
          voiceId: 'v_wren',
          ttsEngine: 'qwen',
          overrideTtsVoices: { qwen: { name: 'qwen-v_wren' } },
        }),
      sound: 'V-VOICE',
      qwen: true,
    },
    'a My voice': { wren: () => wrenRow({ ...libSlot }), sound: 'LIB-VOICE', qwen: true },
    'a Kokoro voice': {
      wren: () =>
        wrenRow({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_old' } } }),
      sound: 'af_old',
      qwen: false,
    },
    'a designed voice on the file Bob plays': {
      wren: () => designed('wren', 'b-uuid', { name: 'Wren' }),
      sound: 'B-VOICE',
      qwen: true,
    },
  };
  const BOBS: Record<string, () => Row> = {
    'a Bob with a voice': () => bob(),
    'a Bob without a voice': () => silentBob(),
  };

  beforeEach(async () => {
    writePt('qwen-v_wren', 'V-VOICE');
    writePt('qwen-lib-1', 'LIB-VOICE');
    await libraryEntry();
  });

  describe.each(Object.entries(OWN))('with %s', (_name, first) => {
    it.each(Object.entries(BOBS))('linked to %s, she keeps it', async (bobName, theBob) => {
      library(first.wren(), theBob(), oldWren(), 't-uuid');

      const res = await matchOnConfirm(TWO, 'bob');

      expect(await plays(THREE, 'wren')).toBe(first.sound);
      const r = readRow(THREE, 'wren');
      expect(r.matchedFrom).toMatchObject(from(TWO, 'bob'));
      expect(r.matchedFrom.byHand).toBeUndefined();
      expect(r.voiceId).toBe('bob');
      expect(r.linkedVoice.from).toEqual(from(TWO, 'bob'));
      expect(markedSlots(r)).toEqual(
        !first.qwen && bobName === 'a Bob with a voice' ? ['qwen'] : [],
      );
      expect(r.ownVoiceId).toBe(first.qwen ? 'bob' : undefined);
      const answered = res.body.castVoices.find((v: Row) => v.id === 'wren');
      expect(answered.overrideTtsVoices).toEqual(r.overrideTtsVoices);
    });

    it('a design of Bob afterwards leaves her voice', async () => {
      library(first.wren(), bob(), oldWren(), 't-uuid');
      await matchOnConfirm(TWO, 'bob');

      await designAndSave(TWO, 'bob');

      expect(await plays(THREE, 'wren')).toBe(first.sound);
    });
  });

  it('with no voice of her own she takes the linked one, lent', async () => {
    library(wrenRow({}), bob(), oldWren(), 't-uuid');

    await matchOnConfirm(TWO, 'bob');

    expect(await plays(THREE, 'wren')).toBe('B-VOICE');
    const r = readRow(THREE, 'wren');
    expect(markedSlots(r)).toEqual(['qwen']);
    expect(r.ownVoiceId).toBeUndefined();
  });

  /* She kept her voice after a removed link: her own id and the own-voice mark. Bob has her id. */
  const kept = () =>
    designed('wren', 'a-uuid', { name: 'Wren', voiceId: 'wren', ownVoiceId: 'wren' });
  const NAMESAKES: Record<string, () => Row> = {
    'a voice': () => designed('wren', 'b-uuid', { name: 'Bob' }),
    'no voice': () => row('wren', { name: 'Bob' }),
  };
  const AFTER: Record<string, () => Promise<void>> = {
    'a design of Bob': () => designAndSave(TWO, 'wren'),
    'a Kokoro pick on Bob': () =>
      save('wren', TWO, { engine: 'kokoro', name: 'bm_george' }, { scope: 'book', series: 'book' }),
    'Auto on Bob': () => save('wren', TWO, null, { scope: 'book' }),
    'a design of her old source': () => designAndSave(ONE, 'wren'),
  };

  describe.each(Object.entries(NAMESAKES))('a kept voice, and a Bob with %s', (_name, theBob) => {
    it.each(Object.entries(AFTER))('stays hers after %s', async (_a, act) => {
      library(kept(), theBob(), oldWren(), 't-uuid');
      await matchOnConfirm(TWO, 'wren');
      expect(readRow(THREE, 'wren').matchedFrom).toMatchObject(from(TWO, 'wren'));
      expect(await plays(THREE, 'wren')).toBe('A-VOICE');

      await act();

      expect(await plays(THREE, 'wren')).toBe('A-VOICE');
    });
  });

  const castOf = (title: string) => join(bookDir(title), '.audiobook', 'cast.json');
  it.each<[string, () => void]>([
    ['the new character cannot be read', () => writeFileSync(castOf(TWO), '{ not json')],
    [
      'her never saved voice has no file',
      () => writeBook(THREE, 3, [wrenRow({ voiceUuid: 'u-gone', ttsEngine: 'qwen' })]),
    ],
  ])('the row stays as it is when %s', async (_name, break_) => {
    library(designed('wren', 'u-uuid', { name: 'Wren' }), bob(), oldWren(), 't-uuid');
    break_();
    const before = readRow(THREE, 'wren');

    await matchOnConfirm(TWO, 'bob');

    /* `lines` is what the page's copy of the row adds. */
    expect(readRow(THREE, 'wren')).toEqual({ ...before, lines: 0 });
  });
});

describe('the automatic match moves a link within one person', () => {
  /** Wren in Book Two, on the file `uuid`. */
  const wrenTwo = (uuid: string, extra: Row = {}) => designed('wren', uuid, { name: 'Wren', ...extra });
  const oneFile = () => library(lentA(), wrenTwo('a-uuid'), oldWren(), 't-uuid');

  it('on one file, Wren in two books: the voice stays lent, with no copy', async () => {
    oneFile();
    const files = voiceFiles();

    await matchOnConfirm(TWO, 'wren');

    const r = readRow(THREE, 'wren');
    expect(r.matchedFrom).toMatchObject(from(TWO, 'wren'));
    expect(r.linkedVoice.from).toEqual(from(TWO, 'wren'));
    expect(markedSlots(r)).toEqual(['qwen']);
    expect(r.voiceUuid).toBe('a-uuid');
    expect(r.ownVoiceId).toBeUndefined();
    expect(voiceFiles()).toEqual(files);
  });

  it.each<[string, string, string]>([
    ['the old source', ONE, 'wren'],
    ['the new one', TWO, 'wren'],
  ])('on one file, Wren in two books: a design of %s changes her too', async (_n, title, id) => {
    oneFile();
    await matchOnConfirm(TWO, 'wren');

    await designAndSave(title, id);

    expect(await plays(THREE, 'wren')).toBe(NEW);
  });

  it('a voice she only has through the link stays lent', async () => {
    library(
      row('wren', {
        name: 'Wren',
        voiceId: 'wren',
        linkedVoice: { from: from(ONE) },
        ...linkedTo(ONE),
      }),
      wrenTwo('a-uuid'),
      oldWren(),
      't-uuid',
    );

    await matchOnConfirm(TWO, 'wren');

    expect(await plays(THREE, 'wren')).toBe('A-VOICE');
    const r = readRow(THREE, 'wren');
    expect(markedSlots(r)).toContain('qwen');
    expect(r.ownVoiceId).toBeUndefined();
  });

  it('a voice without a uuid on one file stays lent, with no copy', async () => {
    writePt('qwen-v_wren', 'V-VOICE');
    const noUuid = {
      name: 'Wren',
      voiceId: 'v_wren',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-v_wren' } },
    };
    library(
      row('wren', {
        ...noUuid,
        linkedVoice: { from: from(ONE), slots: noUuid.overrideTtsVoices, ttsEngine: 'qwen' },
        ...linkedTo(ONE),
      }),
      row('wren', noUuid),
      row('wren', noUuid),
      't-uuid',
    );
    const files = voiceFiles();

    await matchOnConfirm(TWO, 'wren');

    const r = readRow(THREE, 'wren');
    expect(r.matchedFrom).toMatchObject(from(TWO, 'wren'));
    expect(markedSlots(r)).toEqual(['qwen']);
    expect(r.voiceUuid).toBeUndefined();
    expect(await plays(THREE, 'wren')).toBe('V-VOICE');
    expect(voiceFiles()).toEqual(files);
  });

  it('with another voice in Book Two she keeps hers, as her own', async () => {
    library(lentA(), wrenTwo('b-uuid'), oldWren(), 't-uuid');

    await matchOnConfirm(TWO, 'wren');

    const r = readRow(THREE, 'wren');
    expect(r.matchedFrom).toMatchObject(from(TWO, 'wren'));
    expect(markedSlots(r)).toEqual([]);
    expect(r.ownVoiceId).toBe('wren');
    expect(await plays(THREE, 'wren')).toBe('A-VOICE');

    await designAndSave(TWO, 'wren');

    expect(await plays(THREE, 'wren')).toBe('A-VOICE');
  });
});

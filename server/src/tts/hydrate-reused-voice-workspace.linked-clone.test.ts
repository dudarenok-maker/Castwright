/* #5811 — a source character whose qwen slot links to a `cloned` voice-library
   entry must refuse to hydrate into a reusing character, as a `provenance:
   'cloned'` slot already does (#1885 Property 1). The relabel
   (`markLinkedCloneSlots`, #5766) runs inside the workspace cast loader, so it
   reaches the SOURCE characters the resolver consults. Only the three workspace
   edges are mocked; the loader and hydrators are real. */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const findBookByBookId = vi.fn();
const readJson = vi.fn();
const readEntry = vi.fn();

vi.mock('../workspace/scan.js', () => ({
  findBookByBookId: (...a: unknown[]) => findBookByBookId(...a),
}));
vi.mock('../workspace/state-io.js', () => ({
  readJson: (...a: unknown[]) => readJson(...a),
}));
vi.mock('../workspace/voice-library.js', () => ({
  readEntry: (...a: unknown[]) => readEntry(...a),
}));
/* The fail-closed arm asks whether the voice's `.pt` exists; point it at a path the test controls. */
const ptDir = mkdtempSync(join(tmpdir(), 'linked-clone-pt-'));
/* Set `throws` to make ONLY the relabel throw (it is the one caller of this mock). */
const ptFlags = vi.hoisted(() => ({ throws: false }));
vi.mock('../workspace/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/paths.js')>();
  return {
    ...actual,
    qwenVoicePtPath: (name: string) => {
      if (ptFlags.throws) throw new Error('boom');
      return join(ptDir, `${name}.pt`);
    },
  };
});

import { createWorkspaceCastLoader, hydrateCastReusedVoices } from './hydrate-reused-voice-workspace.js';
import { hydrateCharacterVoice, type ReuseHydratable } from './hydrate-reused-voice.js';
import { markLinkedCloneSlots } from './mark-linked-clone-slots.js';

type Slot = NonNullable<NonNullable<ReuseHydratable['overrideTtsVoices']>['qwen']>;

function setSource(slot: Slot): void {
  readJson.mockResolvedValue({
    characters: [{ id: 'src', ttsEngine: 'qwen', overrideTtsVoices: { qwen: slot } }],
  });
}

const reuser = (id: string): ReuseHydratable => ({
  id,
  matchedFrom: { bookId: 'book-1', characterId: 'src' },
});

const entry = (provenance: 'cloned' | 'designed', revoked = false) => ({
  voiceUuid: 'lib-copy',
  name: 'copy',
  provenance,
  tags: [],
  pinned: false,
  engines: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  consent: {
    personName: 'Real Person',
    relationship: 'self',
    permittedUse: 'personal',
    attestedAt: '2026-01-01T00:00:00.000Z',
    attestedBy: 'Real Person',
    ...(revoked ? { revokedAt: '2026-02-01T00:00:00.000Z' } : {}),
  },
});

/* A factory: the relabel mutates the slot in place, so tests must not share one. */
const linked = (): Slot => ({ name: 'qwen-lib-copy', libraryUuid: 'lib-copy', provenance: 'designed' });

afterAll(() => rmSync(ptDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

beforeEach(() => {
  ptFlags.throws = false;
  rmSync(join(ptDir, 'qwen-lib-copy.pt'), { force: true });
  findBookByBookId.mockReset().mockResolvedValue({ bookDir: 'C:/books/book-1' });
  readJson.mockReset();
  readEntry.mockReset();
});

describe('workspace cast loader relabels linked clone copies (#5811)', () => {
  it('(a) a linked copy of a cloned entry does not hydrate', async () => {
    setSource(linked());
    readEntry.mockResolvedValue(entry('cloned'));
    const out = await hydrateCharacterVoice(reuser('r1'), createWorkspaceCastLoader());
    expect(out.overrideTtsVoices).toBeUndefined();
    expect(out.ttsEngine).toBeUndefined();
  });

  it('(b) a revoked linked copy also does not hydrate', async () => {
    setSource(linked());
    readEntry.mockResolvedValue(entry('cloned', true));
    const out = await hydrateCharacterVoice(reuser('r1'), createWorkspaceCastLoader());
    expect(out.overrideTtsVoices).toBeUndefined();
  });

  it('(c) control: a designed entry still hydrates', async () => {
    setSource(linked());
    readEntry.mockResolvedValue(entry('designed'));
    const out = await hydrateCharacterVoice(reuser('r1'), createWorkspaceCastLoader());
    expect(out.overrideTtsVoices?.qwen?.name).toBe('qwen-lib-copy');
    expect(out.ttsEngine).toBe('qwen');
  });

  it('(d) control: a slot that is itself cloned does not hydrate', async () => {
    setSource({ name: 'qwen-clone', libraryUuid: 'lib-copy', provenance: 'cloned' });
    const out = await hydrateCharacterVoice(reuser('r1'), createWorkspaceCastLoader());
    expect(out.overrideTtsVoices).toBeUndefined();
  });

  /* The rule (#5811, plan 271 (h)): fail-closed is for the paths that SAVE a copy
     of the voice, and is opted into with { failClosed: true }. The default
     loader, used by every render-time hydration, stays fail-open as on main. */
  it('(e) a rejecting entry read with the voice bytes on disk fails closed: no hydration', async () => {
    setSource(linked());
    writeFileSync(join(ptDir, 'qwen-lib-copy.pt'), 'x');
    readEntry.mockRejectedValue(new Error('boom'));
    const out = await hydrateCharacterVoice(reuser('r1'), createWorkspaceCastLoader({ failClosed: true }));
    expect(out.overrideTtsVoices).toBeUndefined();
  });

  it('(e) a null entry read with the voice bytes on disk fails closed: no hydration', async () => {
    setSource(linked());
    writeFileSync(join(ptDir, 'qwen-lib-copy.pt'), 'x');
    readEntry.mockResolvedValue(null);
    const out = await hydrateCharacterVoice(reuser('r1'), createWorkspaceCastLoader({ failClosed: true }));
    expect(out.overrideTtsVoices).toBeUndefined();
  });

  it('(e) control: no manifest AND no bytes has nothing to be a clone of, and still hydrates', async () => {
    setSource(linked());
    readEntry.mockResolvedValue(null);
    const out = await hydrateCharacterVoice(reuser('r1'), createWorkspaceCastLoader({ failClosed: true }));
    expect(out.overrideTtsVoices?.qwen?.name).toBe('qwen-lib-copy');
  });

  it('(g) the DEFAULT loader (render-time) stays fail-open: an unreadable manifest with the bytes on disk still uses the designed voice', async () => {
    setSource(linked());
    writeFileSync(join(ptDir, 'qwen-lib-copy.pt'), 'x');
    for (const unreadable of [() => readEntry.mockResolvedValue(null), () => readEntry.mockRejectedValue(new Error('boom'))]) {
      unreadable();
      const out = await hydrateCharacterVoice(reuser('r1'), createWorkspaceCastLoader());
      expect(out.overrideTtsVoices?.qwen?.name).toBe('qwen-lib-copy');
      expect(out.ttsEngine).toBe('qwen');
    }
    const batch = await hydrateCastReusedVoices([reuser('r2')]);
    expect(batch[0].overrideTtsVoices?.qwen?.name).toBe('qwen-lib-copy');
  });

  it('a throw out of the relabel fails closed: the book is unresolved, not served un-relabelled', async () => {
    /* ONLY the relabel throws (its .pt probe); the cast and the manifest read fine. Were the
       loader to serve the un-relabelled chars, the designed-labelled copy would hydrate. */
    setSource(linked());
    readEntry.mockResolvedValue(null);
    ptFlags.throws = true;
    const out = await hydrateCharacterVoice(reuser('r1'), createWorkspaceCastLoader({ failClosed: true }));
    expect(out.overrideTtsVoices).toBeUndefined();
  });

  it('a linked copy on the SECOND character of the source cast is refused; the first still hydrates', async () => {
    readJson.mockResolvedValue({
      characters: [
        { id: 'src-a', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-plain', libraryUuid: 'lib-plain', provenance: 'designed' } } },
        { id: 'src', ttsEngine: 'qwen', overrideTtsVoices: { qwen: linked() } },
      ],
    });
    readEntry.mockImplementation(async (uuid: string) => entry(uuid === 'lib-copy' ? 'cloned' : 'designed'));
    const load = createWorkspaceCastLoader();
    const second = await hydrateCharacterVoice(reuser('r1'), load);
    const first = await hydrateCharacterVoice(
      { id: 'r2', matchedFrom: { bookId: 'book-1', characterId: 'src-a' } },
      load,
    );
    expect(second.overrideTtsVoices).toBeUndefined();
    expect(first.overrideTtsVoices?.qwen?.name).toBe('qwen-plain');
  });

  it('a two-hop chain does not launder it: book 3 -> voiceless book 2 -> book 1 linked copy', async () => {
    findBookByBookId.mockImplementation(async (id: string) => ({ bookDir: `C:/books/${id}` }));
    readJson.mockImplementation(async (path: string) =>
      String(path).includes('book-2')
        ? { characters: [{ id: 'mid', matchedFrom: { bookId: 'book-1', characterId: 'src' } }] }
        : { characters: [{ id: 'src', ttsEngine: 'qwen', overrideTtsVoices: { qwen: linked() } }] },
    );
    readEntry.mockResolvedValue(entry('cloned'));
    const out = await hydrateCharacterVoice(
      { id: 'r3', matchedFrom: { bookId: 'book-2', characterId: 'mid' } },
      createWorkspaceCastLoader(),
    );
    expect(out.overrideTtsVoices).toBeUndefined();
    expect(out.ttsEngine).toBeUndefined();
  });

  it('hydrateCastReusedVoices applies the same refusal to a whole cast', async () => {
    setSource(linked());
    readEntry.mockResolvedValue(entry('cloned'));
    const out = await hydrateCastReusedVoices([reuser('r1')]);
    expect(out[0].overrideTtsVoices).toBeUndefined();
  });

  it('(f) the source book is read once for several reusers', async () => {
    setSource(linked());
    readEntry.mockResolvedValue(entry('designed'));
    const load = createWorkspaceCastLoader();
    const first = await hydrateCharacterVoice(reuser('r1'), load);
    const second = await hydrateCharacterVoice(reuser('r2'), load);
    expect([first, second].map((c) => c.overrideTtsVoices?.qwen?.name)).toEqual([
      'qwen-lib-copy',
      'qwen-lib-copy',
    ]);
    expect(findBookByBookId).toHaveBeenCalledTimes(1);
  });

  it('and once for a whole cast, whose rows are hydrated side by side (#6259)', async () => {
    setSource(linked());
    readEntry.mockResolvedValue(entry('designed'));
    const out = await hydrateCastReusedVoices([reuser('r1'), reuser('r2')]);
    expect(out.map((c) => c.overrideTtsVoices?.qwen?.name)).toEqual(['qwen-lib-copy', 'qwen-lib-copy']);
    expect(findBookByBookId).toHaveBeenCalledTimes(1);
  });
});

/* #6677 */
describe('the second look for the bytes of voices with no entry', () => {
  it('is one for the whole cast, and still finds bytes that come back', async () => {
    const rows = ['a', 'b', 'c'].map((libraryUuid) => ({
      overrideTtsVoices: { qwen: { libraryUuid } as Slot },
    }));
    const looks: string[] = [];
    const unreadable: string[] = [];
    const noEntry: string[] = [];
    await markLinkedCloneSlots(rows, async () => null, {
      failClosed: true,
      onUnreadable: (u) => unreadable.push(u),
      onNoEntry: (u) => noEntry.push(u),
      /* c is there; b is hidden for the first look at the cast */
      bytesExist: (u) => {
        looks.push(u);
        return u === 'c' || (u === 'b' && looks.filter((x) => x === 'b').length > 1);
      },
    });
    expect(looks).toEqual(['a', 'b', 'c', 'a', 'b']);
    expect(rows.map((r) => r.overrideTtsVoices.qwen.provenance)).toEqual([undefined, 'cloned', 'cloned']);
    expect(unreadable).toEqual(['b', 'c']);
    expect(noEntry).toEqual(['a']);
  });
});

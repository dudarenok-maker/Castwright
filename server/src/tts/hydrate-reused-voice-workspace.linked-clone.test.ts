/* #5811 — a source character whose qwen slot links to a `cloned` voice-library
   entry must refuse to hydrate into a reusing character, as a `provenance:
   'cloned'` slot already does (#1885 Property 1). The relabel
   (`markLinkedCloneSlots`, #5766) runs inside the workspace cast loader, so it
   reaches the SOURCE characters the resolver consults. Only the three workspace
   edges are mocked; the loader and hydrators are real. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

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

import { createWorkspaceCastLoader, hydrateCastReusedVoices } from './hydrate-reused-voice-workspace.js';
import { hydrateCharacterVoice, type ReuseHydratable } from './hydrate-reused-voice.js';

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

beforeEach(() => {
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

  it('(e) a rejecting entry read leaves the source designed and it hydrates', async () => {
    setSource(linked());
    readEntry.mockRejectedValue(new Error('boom'));
    const out = await hydrateCharacterVoice(reuser('r1'), createWorkspaceCastLoader());
    expect(out.overrideTtsVoices?.qwen?.name).toBe('qwen-lib-copy');
  });

  it('(e) a null entry read leaves the source designed and it hydrates', async () => {
    setSource(linked());
    readEntry.mockResolvedValue(null);
    const out = await hydrateCharacterVoice(reuser('r1'), createWorkspaceCastLoader());
    expect(out.overrideTtsVoices?.qwen?.name).toBe('qwen-lib-copy');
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
});

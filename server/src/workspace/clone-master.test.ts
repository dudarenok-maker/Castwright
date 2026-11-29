import { describe, it, expect } from 'vitest';
import { masterOwnerUuid, withOriginalMaster } from './clone-master.js';
import type { VoiceLibraryEntry } from './voice-library.js';

const MASTER = { clipFile: 'master.wav', refText: 'hello', durationSec: 5, sampleRate: 24000 } as unknown as VoiceLibraryEntry['master'];
const OWN = { clipFile: 'own.wav', refText: 'mine', durationSec: 5, sampleRate: 24000 } as unknown as VoiceLibraryEntry['master'];

function entry(o: Partial<VoiceLibraryEntry>): VoiceLibraryEntry {
  return { voiceUuid: 'x', name: 'x', provenance: 'cloned', engines: {}, ...o } as VoiceLibraryEntry;
}

describe('clone-master (#4952)', () => {
  it("a master-less linked copy borrows the clone's master and its clip folder is the clone's", async () => {
    const clone = entry({ voiceUuid: 'orig', master: MASTER });
    const copy = entry({ voiceUuid: 'copy', clonedFrom: 'orig' });
    const out = await withOriginalMaster(copy, async () => clone);
    expect(out.master).toBe(MASTER);
    expect(masterOwnerUuid(out, 'copy')).toBe('orig');
    expect(copy.master).toBeUndefined(); // input untouched
  });

  it('a copy with its OWN master keeps it, and its clip folder is its own (not the clone)', async () => {
    const clone = entry({ voiceUuid: 'orig', master: MASTER });
    const copy = entry({ voiceUuid: 'copy', clonedFrom: 'orig', master: OWN });
    const out = await withOriginalMaster(copy, async () => clone);
    expect(out.master).toBe(OWN);
    expect(masterOwnerUuid(out, 'copy')).toBe('copy');
    expect(masterOwnerUuid(copy, 'copy')).toBe('copy');
  });

  it('a non-copy is its own owner, and a copy of a recording-less clone stays master-less', async () => {
    expect(masterOwnerUuid(entry({ voiceUuid: 'a', master: MASTER }), 'a')).toBe('a');
    const copy = entry({ voiceUuid: 'copy', clonedFrom: 'orig' });
    const out = await withOriginalMaster(copy, async () => entry({ voiceUuid: 'orig' }));
    expect(out.master).toBeUndefined();
    expect(masterOwnerUuid(out, 'copy')).toBe('copy');
  });

  it('the borrowed marker does not survive a spread (so it cannot reach a write)', async () => {
    const clone = entry({ voiceUuid: 'orig', master: MASTER });
    const out = await withOriginalMaster(entry({ voiceUuid: 'copy', clonedFrom: 'orig' }), async () => clone);
    expect(Object.keys(out)).not.toContain('borrowed');
    expect(masterOwnerUuid({ ...out }, 'copy')).toBe('copy');
  });
});

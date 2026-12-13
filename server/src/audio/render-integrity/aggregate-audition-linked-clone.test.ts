/* #5766 — the audition renders under the SAME `cloned` flag the chapter does.

   An unrevoked library-linked copy of a cloned voice (a `designed` slot over a
   `cloned` library entry) is treated as cloned everywhere (owner decision on
   PR #5789). The three render routes relabel it in memory; `scoreBook` is a
   fourth entry point that synthesises the voice, and reads the cast through
   `loadCastContext`, so it must relabel too — otherwise the audition goes out
   `cloned:false`, `resolveWireLanguage` drops the book language, and the
   centroid is built from audio in the clone manifest's language. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { auditionSpy } = vi.hoisted(() => ({
  auditionSpy: vi.fn(async (_character: { modelKey: string }) => null),
}));
vi.mock('./audition-centroid.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./audition-centroid.js')>()),
  auditionCentroid: auditionSpy,
}));
vi.mock('../../workspace/voice-library.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace/voice-library.js')>()),
  readEntry: vi.fn(async (uuid: string) => (uuid === 'lib1' ? { provenance: 'cloned' } : null)),
}));

import { scoreBook } from './aggregate.js';
import { writeEmbeddings, EMBEDDINGS_VERSION } from './embeddings-io.js';

const vec = (θ: number) => Float32Array.from([Math.cos(θ), Math.sin(θ), 0, 0, 0, 0, 0, 0]);

async function makeBook(libraryUuid: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'spk-audition-linked-'));
  mkdirSync(join(dir, 'audio'), { recursive: true });
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  const rows = Array.from({ length: 3 }, (_, i) => ({
    characterId: 'thurid',
    sentenceIds: [i],
    vec: vec(0.02 * i),
  }));
  await writeEmbeddings(join(dir, 'audio', 'ch1.embeddings.json'), rows, EMBEDDINGS_VERSION);
  writeFileSync(
    join(dir, 'audio', 'ch1.segments.json'),
    JSON.stringify({
      chapterId: 1,
      modelKey: 'qwen3-tts-0.6b',
      segments: rows.map((r) => ({ characterId: 'thurid', sentenceIds: r.sentenceIds, renderedFallbackEngine: null })),
      characterSnapshots: { thurid: { voiceEngine: 'qwen', resolvedVoiceName: `qwen-${libraryUuid}` } },
    }),
  );
  writeFileSync(join(dir, '.audiobook', 'state.json'), JSON.stringify({ language: 'ru' }));
  writeFileSync(
    join(dir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [
        {
          id: 'thurid',
          name: 'Thurid',
          overrideTtsVoices: { qwen: { name: `qwen-${libraryUuid}`, libraryUuid, provenance: 'designed' } },
        },
      ],
    }),
  );
  return dir;
}

function auditionArg(): { language?: string; cloned?: boolean } {
  return auditionSpy.mock.calls[0][0] as unknown as { language?: string; cloned?: boolean };
}

describe('scoreBook — a linked copy of a cloned voice auditions as cloned (#5766)', () => {
  beforeEach(() => auditionSpy.mockClear());

  it('sends cloned:true with the book language for a designed slot over a cloned entry', async () => {
    const dir = await makeBook('lib1');
    await scoreBook(dir, [{ id: 1, slug: 'ch1' }]);
    expect(auditionArg().language).toBe('ru');
    expect(auditionArg().cloned).toBe(true);
  });

  it('keeps cloned:false for a designed slot over a designed entry', async () => {
    const dir = await makeBook('lib2');
    await scoreBook(dir, [{ id: 1, slug: 'ch1' }]);
    expect(auditionArg().cloned).toBe(false);
  });
});

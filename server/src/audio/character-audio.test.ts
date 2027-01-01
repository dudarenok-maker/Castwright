/* #6889 - which characters of a book have audio, read from real files. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCharacterAudio, withCharacterAudio } from './character-audio.js';
import type { CastIdHistoryReadResult } from '../store/cast-id-history.js';

let bookDir: string;
beforeEach(() => {
  bookDir = mkdtempSync(join(tmpdir(), 'character-audio-'));
});
afterEach(() => rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const CAST = [{ id: 'pell-a' }, { id: 'pell-b' }];
const history = (supersededBy: Record<string, string> = {}, status = 'ok') =>
  ({ status, history: { schema: 1, seq: 0, supersededBy } }) as unknown as CastIdHistoryReadResult;
const file = (name: string, body: unknown = 'x'): void => {
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  writeFileSync(join(bookDir, 'audio', name), typeof body === 'string' ? body : JSON.stringify(body));
};
const heard = async (h = history()): Promise<string[]> => {
  const has = await readCharacterAudio(bookDir, CAST, h);
  return CAST.map((c) => c.id).filter(has);
};
const segments = (id: string) => ({ chapterId: 1, segments: [{ characterId: id, sentenceIds: [1] }] });

describe('readCharacterAudio (#6889)', () => {
  it('nobody has audio in a book without an audio folder, or with an empty one', async () => {
    expect(await heard()).toEqual([]);
    mkdirSync(join(bookDir, 'audio'));
    expect(await heard()).toEqual([]);
  });

  it.each([
    ['the live take', '01-one'],
    ['a kept earlier take', '01-one.previous'],
    ['a take being installed', '01-one.next-abc'],
  ])('counts who speaks in %s, and nobody else', async (_label, stem) => {
    file(`${stem}.mp3`);
    file(`${stem}.segments.json`, segments('pell-b'));
    expect(await heard()).toEqual(['pell-b']);
  });

  it('counts a character the take holds a snapshot of', async () => {
    file('01-one.m4a');
    file('01-one.segments.json', { chapterId: 1, characterSnapshots: { 'pell-a': {} } });
    expect(await heard()).toEqual(['pell-a']);
  });

  it('counts the id a line was resolved to at render time', async () => {
    file('01-one.segments.json', {
      chapterId: 1,
      segments: [{ characterId: 'older', resolvedCharacterId: 'pell-b', sentenceIds: [1] }],
    });
    expect(await heard()).toEqual(['pell-b']);
  });

  it('counts an id merged away since for the character it now stands for', async () => {
    file('01-one.segments.json', segments('older'));
    expect(await heard(history({ older: 'pell-a' }))).toEqual(['pell-a']);
  });

  it.each([
    ['a take without a segments file', () => file('01-one.mp3'), history()],
    ['a damaged segments file', () => file('01-one.segments.json', '{ not json'), history()],
    ['a segments file that names nobody', () => file('01-one.segments.json', { chapterId: 1 }), history()],
    ['an unreadable merge history', () => file('01-one.segments.json', segments('pell-a')), history({}, 'degraded')],
    ['an audio folder that cannot be listed', () => writeFileSync(join(bookDir, 'audio'), 'a file'), history()],
  ])('%s: everybody counts as heard', async (_label, arrange, h) => {
    arrange();
    expect(await heard(h)).toEqual(['pell-a', 'pell-b']);
  });
});

describe('withCharacterAudio (#6889)', () => {
  it('reads nothing for a decision that does not ask', async () => {
    file('01-one.segments.json', '{ not json');
    let runs = 0;
    expect(await withCharacterAudio(bookDir, CAST, history(), () => ++runs)).toBe(1);
  });

  it('gives a decision that asks the real answer', async () => {
    file('01-one.segments.json', segments('pell-b'));
    const decide = (has: (id: string) => boolean) => [has('pell-a'), has('pell-b')];
    expect(await withCharacterAudio(bookDir, CAST, history(), decide)).toEqual([false, true]);
  });
});

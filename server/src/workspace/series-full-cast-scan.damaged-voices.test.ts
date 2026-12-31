/* #6868 — a book that waits for its analysis with a damaged cast-reuse-carryover.json is a book the
   series scan cannot read, also when the file is good JSON with no list of characters in it. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'castwright-scan-damaged-'));
  vi.stubEnv('WORKSPACE_DIR', workspace);
  vi.resetModules();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const scanWith = async (carryover: string, state?: string) => {
  const audiobook = join(workspace, 'books', 'Ann', 'Tides', 'Two', '.audiobook');
  mkdirSync(audiobook, { recursive: true });
  const good = { bookId: 'b2', title: 'Two', author: 'Ann', series: 'Tides', isStandalone: false, castConfirmed: false, chapters: [] };
  writeFileSync(join(audiobook, 'state.json'), state ?? JSON.stringify(good));
  writeFileSync(join(audiobook, 'cast-reuse-carryover.json'), carryover);
  const { scanSeriesFullCharacters } = await import('./series-full-cast-scan.js');
  return scanSeriesFullCharacters('Ann', 'Tides');
};

describe('scanSeriesFullCharacters and damaged saved voices (#6868)', () => {
  it.each([['not JSON', '{"characters": ['], ['no list', '{}'], ['an object as list', '{"characters":{"id":"wren"}}'], ['a row with no id', '{"characters":[{"name":"Wren"}]}']])(
    'lists the waiting book as unreadable: %s',
    async (_case, carryover) => {
      expect((await scanWith(carryover)).unconfirmed.map((b) => b.bookTitle)).toEqual(['Two']);
    },
  );

  it('reads a waiting book whose saved voices are good', async () => {
    const scan = await scanWith('{"characters":[{"id":"wren","name":"Wren"}]}');
    expect([scan.unconfirmed, scan.unreadable]).toEqual([[], []]);
  });

  it('gives no rows, rather than an empty list, for a book whose state.json is damaged too', async () => {
    const [book] = (await scanWith('{}', '{')).unreadable;
    expect([book?.bookTitle, book?.rows]).toEqual(['Two', undefined]);
  });
});

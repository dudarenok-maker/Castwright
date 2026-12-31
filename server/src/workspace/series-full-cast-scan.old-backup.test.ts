/* #6735 -- a confirmed book with no cast.json: one from an old backup never had a cast here, any
   other is a book the series scan cannot read. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* The next `looks` looks at a file with this ending do not find it. */
const hidden = vi.hoisted(() => ({ file: 'manuscript-edits.json', looks: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (path: Parameters<typeof actual.existsSync>[0]) =>
    !(String(path).endsWith(hidden.file) && hidden.looks > 0 && hidden.looks--) && actual.existsSync(path);
  return { ...actual, default: { ...actual, existsSync }, existsSync };
});

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'castwright-scan-old-backup-'));
  vi.stubEnv('WORKSPACE_DIR', workspace);
  vi.resetModules();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  hidden.looks = 0;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const unreadableWith = async (lines?: string) => {
  const audiobook = join(workspace, 'books', 'Ann', 'Tides', 'Two', '.audiobook');
  mkdirSync(audiobook, { recursive: true });
  const state = { bookId: 'b2', title: 'Two', author: 'Ann', series: 'Tides', isStandalone: false, castConfirmed: true, chapters: [] };
  writeFileSync(join(audiobook, 'state.json'), JSON.stringify(state));
  if (lines) writeFileSync(join(audiobook, 'manuscript-edits.json'), lines);
  const { scanSeriesFullCharacters } = await import('./series-full-cast-scan.js');
  return (await scanSeriesFullCharacters('Ann', 'Tides')).unreadable.map((b) => b.bookTitle);
};

describe('scanSeriesFullCharacters and a confirmed book with no cast.json (#6735)', () => {
  it('passes over a book from an old backup', async () => {
    expect(await unreadableWith()).toEqual([]);
  });

  it.each([
    ['are there', 0],
    ['are missing for one look', 1],
  ])('lists a book whose analysed lines %s as unreadable', async (_what, looks) => {
    hidden.looks = looks;
    expect(await unreadableWith('{"sentences":[{"id":1}]}')).toEqual(['Two']);
    expect(hidden.looks).toBe(0);
  });
});

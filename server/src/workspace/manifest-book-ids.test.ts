import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readManifestBookIds } from './manifest-book-ids.js';
import { bookExportManifestsDir } from './paths.js';

let dir: string;
let manifests: string;

function put(name: string, body: string): void {
  writeFileSync(join(manifests, name), body);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'manifest-book-ids-'));
  manifests = bookExportManifestsDir(dir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('readManifestBookIds', () => {
  it('gives [] when there is no manifests directory', async () => {
    expect(await readManifestBookIds(dir)).toEqual([]);
  });

  it('gives one id for two manifests that name the same id', async () => {
    mkdirSync(manifests, { recursive: true });
    put('a.json', JSON.stringify({ id: 'a', bookId: 'x-id' }));
    put('b.json', JSON.stringify({ id: 'b', bookId: 'x-id' }));
    expect(await readManifestBookIds(dir)).toEqual(['x-id']);
  });

  it('gives both ids for distinct ids', async () => {
    mkdirSync(manifests, { recursive: true });
    put('a.json', JSON.stringify({ bookId: 'x-id' }));
    put('b.json', JSON.stringify({ bookId: 'y-id' }));
    expect((await readManifestBookIds(dir)).sort()).toEqual(['x-id', 'y-id']);
  });

  it('skips junk: non-JSON, an array, no bookId, a numeric or empty bookId, and a non-.json file', async () => {
    mkdirSync(manifests, { recursive: true });
    put('junk.json', 'not json at all');
    put('array.json', JSON.stringify([{ bookId: 'in-array' }]));
    put('none.json', JSON.stringify({ id: 'n' }));
    put('num.json', JSON.stringify({ bookId: 42 }));
    put('empty.json', JSON.stringify({ bookId: '' }));
    put('null.json', 'null');
    put('ignored.txt', JSON.stringify({ bookId: 'in-txt' }));
    put('good.json', JSON.stringify({ bookId: 'x-id' }));
    expect(await readManifestBookIds(dir)).toEqual(['x-id']);
  });
});

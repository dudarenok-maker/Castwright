/* #6462 (plan 316 §6) -- a backup of a real book is several hundred megabytes:
   the importer reads it from a file, streams `audio/` into the staging folder,
   and has closed the zip before it removes that folder (Windows keeps an open
   file). The behaviour the two source forms share is covered by the other
   scan-import-folder suites, which run once per form. */

import { createHash, randomBytes } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { ZipFile } from 'yazl';
import { describeForms, inCurrentForm } from '../test-utils/portable-import-forms.js';

const seen = vi.hoisted(() => ({
  /* Zips opened from a file, and how many of those have closed their file. */
  opened: 0,
  closed: 0,
  /* For each removal of a staging folder: was every such zip closed? */
  closedAtStageRm: [] as boolean[],
  /* Entry names read whole into one Buffer. */
  buffered: [] as string[],
}));

vi.mock('yauzl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('yauzl')>();
  return {
    ...actual,
    fromFd: ((fd, options, callback) =>
      actual.fromFd(fd, options!, (err, zip) => {
        if (zip) {
          seen.opened += 1;
          zip.once('close', () => (seen.closed += 1));
        }
        callback!(err, zip);
      })) as typeof actual.fromFd,
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: (async (path: string, options?: Parameters<typeof actual.rm>[1]) => {
      if (path.includes(`.staging${sep}`)) seen.closedAtStageRm.push(seen.closed === seen.opened);
      return actual.rm(path, options);
    }) as typeof actual.rm,
  };
});
vi.mock('./portable-zip.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./portable-zip.js')>();
  return {
    ...actual,
    readEntryBuffer: (async (zip, entry) => {
      seen.buffered.push(entry.fileName);
      return actual.readEntryBuffer(zip, entry);
    }) as typeof actual.readEntryBuffer,
  };
});

const { importPortableBundle, InvalidBundleError, BundleConflictError } = await import(
  './scan-import-folder.js'
);
const { BOOKS_ROOT, audioDir } = await import('../workspace/paths.js');
const { ZipFile: YauzlZipFile } = await import('yauzl');

const AUDIO = 'audio/01-chapter-1.mp3';

function stateOf(title: string) {
  return {
    bookId: `demo__standalones__${title.toLowerCase().replace(/\s+/g, '-')}`,
    manuscriptId: `mns_${title.replace(/\s+/g, '_')}`,
    title,
    author: 'Demo Author',
    series: 'Standalones',
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: true,
    chapters: [{ id: 1, title: 'Chapter 1', slug: '01-chapter-1' }],
    coverGradient: ['#abc', '#def'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  };
}

interface Fixture {
  manuscript?: Buffer;
  audio?: [string, Buffer][];
  /* Entries beyond what a backup holds. */
  extra?: (string | [string, Buffer])[];
  compress?: boolean;
  manifestLast?: boolean;
}

/** Writes a bundle to a zip file of its own and returns the path. */
async function bundleFile(title: string, fixture: Fixture = {}): Promise<string> {
  const path = join(mkdtempSync(join(tmpdir(), 'from-file-')), 'bundle.zip');
  const zip = new ZipFile();
  const options = { compress: fixture.compress ?? true };
  const manifest = (): void =>
    zip.addBuffer(Buffer.from(JSON.stringify({ schemaVersion: 1 })), 'MANIFEST.json', options);
  if (!fixture.manifestLast) manifest();
  zip.addBuffer(Buffer.from(JSON.stringify(stateOf(title))), 'state.json', options);
  zip.addBuffer(fixture.manuscript ?? Buffer.from('body'), 'manuscript.txt', options);
  for (const [name, bytes] of fixture.audio ?? [[AUDIO, Buffer.from('mp3-bytes')]]) {
    zip.addBuffer(bytes, name, options);
  }
  for (const extra of fixture.extra ?? []) {
    const [name, bytes] = typeof extra === 'string' ? [extra, Buffer.from('unused')] : extra;
    zip.addBuffer(bytes, name, options);
  }
  if (fixture.manifestLast) manifest();
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(path));
  return path;
}

const targetOf = (title: string): string => join(BOOKS_ROOT, 'Demo Author', 'Standalones', title);
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

function stagingLeftovers(): string[] {
  const staging = join(process.env.WORKSPACE_DIR!, '.staging');
  return existsSync(staging) ? readdirSync(staging) : [];
}

/** Nothing stays staged, the zip was closed before the staging folder was
    removed, and the source file can be deleted at once. */
function expectCleanedUp(path: string): void {
  expect(stagingLeftovers()).toEqual([]);
  expect(seen.closedAtStageRm).not.toContain(false);
  expect(seen.closed).toBe(seen.opened);
  rmSync(path);
  expect(existsSync(path)).toBe(false);
}

beforeEach(() => {
  seen.opened = 0;
  seen.closed = 0;
  seen.closedAtStageRm.length = 0;
  seen.buffered.length = 0;
});

describe('portable import from a file on disk (#6462)', () => {
  it('imports a bundle over 50 MB without reading an audio entry into one Buffer', async () => {
    const audio: [string, Buffer][] = [1, 2, 3].map((n) => [
      `audio/0${n}-chapter-${n}.mp3`,
      randomBytes(18 * 1024 * 1024),
    ]);
    const path = await bundleFile('Large Backup', { audio, compress: false });
    expect(statSync(path).size).toBeGreaterThan(50 * 1024 * 1024);

    await importPortableBundle({ path }, { onConflict: 'fail' });

    for (const [name, bytes] of audio) {
      const restored = readFileSync(join(audioDir(targetOf('Large Backup')), name.slice(6)));
      expect(sha(restored)).toBe(sha(bytes));
    }
    expect(seen.buffered).toContain('state.json');
    expect(seen.buffered.filter((name) => name.startsWith('audio/'))).toEqual([]);
    expectCleanedUp(path);
  }, 60_000);

  it('never opens an entry whose name it does not use', async () => {
    const extra = ['notes.bin', 'voices/qwen/qwen-x.pt', '__MACOSX/state.json'];
    const path = await bundleFile('Unknown Entries', { extra });
    const open = vi.spyOn(YauzlZipFile.prototype, 'openReadStream');

    await importPortableBundle({ path }, { onConflict: 'fail' });

    expect(open.mock.calls.map(([entry]) => entry.fileName).sort()).toEqual(
      ['MANIFEST.json', 'state.json', 'manuscript.txt', AUDIO].sort(),
    );
    open.mockRestore();
    expectCleanedUp(path);
  });

  it.each([
    ['cover.jpg', ['cover.0', 'cover.jpg', 'cover.png'], ['cover.jpg']],
    ['the first that decodes', ['cover.bad', 'cover.png', 'cover.zzz'], ['cover.bad', 'cover.png']],
  ])('opens no cover entry beyond the one it uses: %s', async (label, names, opened) => {
    const image = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#123456' },
    })
      .png()
      .toBuffer();
    const title = `Covers ${label}`;
    const path = await bundleFile(title, {
      extra: names.map((name): [string, Buffer] => [
        name,
        name === 'cover.bad' ? Buffer.from('no image') : image,
      ]),
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const open = vi.spyOn(YauzlZipFile.prototype, 'openReadStream');

    await importPortableBundle({ path }, { onConflict: 'fail' });

    expect(
      open.mock.calls.map(([entry]) => entry.fileName).filter((n) => n.startsWith('cover.')),
    ).toEqual(opened);
    expect(existsSync(join(targetOf(title), '.audiobook', 'cover.jpg'))).toBe(true);
    vi.restoreAllMocks();
    expectCleanedUp(path);
  });

  it('a file that is not a zip is malformed_zip, and can be deleted at once', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'from-file-')), 'bundle.zip');
    writeFileSync(path, 'not a zip');

    await expect(importPortableBundle({ path })).rejects.toMatchObject({
      name: 'InvalidBundleError',
      reason: 'malformed_zip',
      /* From reading the file itself. */
      message: expect.stringContaining('End of central directory'),
    });
    expectCleanedUp(path);
  });

  it('a broken audio entry is malformed_zip and leaves nothing staged or open', async () => {
    const path = await bundleFile('Broken Audio', { audio: [[AUDIO, Buffer.alloc(200_000, 7)]] });
    const bytes = readFileSync(path);
    /* The first place the name appears is the entry's local header. */
    const nameAt = bytes.indexOf(AUDIO);
    const dataAt = nameAt + AUDIO.length + bytes.readUInt16LE(nameAt - 2);
    bytes.fill(0xff, dataAt, dataAt + 16);
    writeFileSync(path, bytes);

    const failure = await importPortableBundle({ path }).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(InvalidBundleError);
    expect(failure).toMatchObject({ reason: 'malformed_zip' });
    expect(seen.closedAtStageRm).toEqual([true]);
    expect(existsSync(targetOf('Broken Audio'))).toBe(false);
    expectCleanedUp(path);
  });

  it('closes the zip after an entry it reads into memory fails', async () => {
    const path = await bundleFile('Broken Text', { manuscript: randomBytes(300_000) });
    const bytes = readFileSync(path);
    const nameAt = bytes.indexOf('manuscript.txt');
    const dataAt = nameAt + 'manuscript.txt'.length + bytes.readUInt16LE(nameAt - 2);
    bytes.fill(0xff, dataAt, dataAt + 16);
    writeFileSync(path, bytes);

    await expect(importPortableBundle({ path })).rejects.toMatchObject({ reason: 'malformed_zip' });

    expect(seen.opened).toBe(1);
    expectCleanedUp(path);
  });

  it('a failure after staging leaves nothing staged or open', async () => {
    const path = await bundleFile('Already There');
    await importPortableBundle({ path }, { onConflict: 'fail' });
    seen.closedAtStageRm.length = 0;

    await expect(importPortableBundle({ path }, { onConflict: 'fail' })).rejects.toBeInstanceOf(
      BundleConflictError,
    );
    expect(seen.closedAtStageRm).toEqual([true]);
    expectCleanedUp(path);
  });

  it('a source file that is not there is the file system error, not a bad bundle', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'from-file-')), 'gone.zip');
    await expect(importPortableBundle({ path })).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describeForms('portable import: entry order and size (#6462)', () => {
  const importBytes = inCurrentForm(importPortableBundle);
  const bytesOf = async (title: string, fixture: Fixture): Promise<Buffer> =>
    readFileSync(await bundleFile(title, fixture));

  it('imports a bundle whose MANIFEST.json is the last entry', async () => {
    const bytes = await bytesOf('Manifest Last', { manifestLast: true });
    await importBytes(bytes, { onConflict: 'fail' });
    expect(readFileSync(join(audioDir(targetOf('Manifest Last')), AUDIO.slice(6)), 'utf8')).toBe(
      'mp3-bytes',
    );
  });

  it('refuses a non-audio entry over the limit as entry_too_large', async () => {
    const bytes = await bytesOf('Entry Too Large', { manuscript: Buffer.alloc(5000, 'a') });
    await expect(importBytes(bytes, { maxEntryBytes: 1000 })).rejects.toMatchObject({
      name: 'InvalidBundleError',
      reason: 'entry_too_large',
    });
    expect(existsSync(targetOf('Entry Too Large'))).toBe(false);
    expect(stagingLeftovers()).toEqual([]);
  });

  it('does not apply that limit to an audio entry', async () => {
    const bytes = await bytesOf('Long Audio', { audio: [[AUDIO, Buffer.alloc(5000, 1)]] });
    await importBytes(bytes, { maxEntryBytes: 1000, onConflict: 'fail' });
    expect(statSync(join(audioDir(targetOf('Long Audio')), AUDIO.slice(6))).size).toBe(5000);
  });
});

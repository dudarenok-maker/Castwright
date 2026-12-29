/* #6462 (plan 316 §6) -- the zip primitives of the portable import. A bundle
   comes as a Buffer or as a file on disk; either way its entries are listed
   from the central directory, so their order does not matter, and each is read
   into memory or streamed to a file as the importer decides. */

import { close as fsClose, createWriteStream, open as fsOpen } from 'node:fs';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { fromBuffer, fromFd, type Entry, type ZipFile } from 'yauzl';

export type BundleSource = Buffer | { path: string };

export interface BundleZip {
  zip: ZipFile;
  /** Resolves once the source file is closed. Safe to call again. */
  close: () => Promise<void>;
}

export async function openBundleZip(source: BundleSource): Promise<BundleZip> {
  const opened =
    (resolve: (zip: ZipFile) => void, reject: (err: unknown) => void) =>
    (err: Error | null, zip?: ZipFile): void => {
      if (err || !zip) reject(err ?? new Error('yauzl: empty zipFile'));
      else resolve(zip);
    };
  if (Buffer.isBuffer(source)) {
    const zip = await new Promise<ZipFile>((resolve, reject) => {
      fromBuffer(source, { lazyEntries: true }, opened(resolve, reject));
    });
    return { zip, close: async () => zip.close() };
  }
  /* The descriptor is opened here, not by yauzl.open: that one closes a file
     that is no zip without telling anyone when. */
  const fd = await promisify(fsOpen)(source.path, 'r');
  let zip: ZipFile;
  try {
    zip = await new Promise<ZipFile>((resolve, reject) => {
      fromFd(fd, { lazyEntries: true, autoClose: false }, opened(resolve, reject));
    });
  } catch (e) {
    await promisify(fsClose)(fd);
    throw e;
  }
  let closed: Promise<void> | undefined;
  return {
    zip,
    /* yauzl closes the file late: after the last open stream has ended. */
    close: () =>
      (closed ??= new Promise<void>((resolve) => {
        zip.once('close', () => resolve());
        zip.once('error', () => resolve());
        zip.close();
      })),
  };
}

/** Calls `visit` for every file entry, one at a time. */
export function forEachEntry(zip: ZipFile, visit: (entry: Entry) => Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    zip.on('error', reject);
    zip.on('end', () => resolve());
    zip.on('entry', (entry: Entry) => {
      /* Directory entries end in '/'. We skip them — the writer creates parent
         dirs implicitly via mkdir({ recursive: true }). */
      if (entry.fileName.endsWith('/')) zip.readEntry();
      else visit(entry).then(() => zip.readEntry(), reject);
    });
    zip.readEntry();
  });
}

function openEntry(zip: ZipFile, entry: Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err || !stream) reject(err ?? new Error('yauzl: empty read stream'));
      else resolve(stream);
    });
  });
}

/* Both readers destroy the entry's stream when they fail: until then yauzl
   holds the file, and `close()` never settles. */
export async function readEntryBuffer(zip: ZipFile, entry: Entry): Promise<Buffer> {
  const chunks: Buffer[] = [];
  /* Leaving `for await` by a throw destroys the stream. */
  for await (const chunk of await openEntry(zip, entry)) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** Streams an entry into `dest`. Settles with both streams closed. */
export async function writeEntryToFile(zip: ZipFile, entry: Entry, dest: string): Promise<void> {
  const stream = await openEntry(zip, entry);
  try {
    /* createWriteStream throws outright on a name no file can have, before
       pipeline has the entry's stream. */
    await pipeline(stream, createWriteStream(dest));
  } finally {
    stream.destroy();
  }
}

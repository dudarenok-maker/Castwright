/* Portable book bundle packer — plan 75.

   Walks a single book directory and bundles every artifact needed to
   re-create it on another machine into a single .zip:

     MANIFEST.json      (envelope — see PortableBundleManifest below)
     state.json         (BookStateJson — workspace/state-migrate.ts shape)
     manuscript.<ext>   (original ext preserved — txt/md/epub/pdf/mobi)
     cover.jpg          (optional)
     change-log.json    (optional — only when the book has one)
     manuscript-hints.json (optional — restructured chapter bodies, #3703)
     cast.json ... manuscript-edits.json (optional — the cast files and the
                         text corrections, workspace/portable-files.ts, #6396)
     audio/
       <chapter-slug>.mp3              (per-chapter audio; ext mirrors what's on disk)
       <chapter-slug>.segments.json    (timing metadata + speaker manifest)
       <chapter-slug>.peaks.json       (waveform peaks, when present)

   Entry names are relative to the root of the zip; there is no wrapper folder.

   Excluded from the bundle:

     - .audiobook/listen-progress.json — private user listening bookmark,
       not portable across machines. Intentionally never crosses the
       bundle boundary even when the file exists.
     - .audiobook/analysis-state.json   — in-flight analyzer scratch.
     - .audiobook/revisions.json        — points at earlier takes that do not travel.
     - .audiobook/script-review-pending.json, restructure-edits-journal.json
     - listening stats.
     - .audiobook/state.json.bak.*      — rotating backups handled
       implicitly by writeJsonAtomic, no point re-shipping them.
     - exports/, .audiobook/exports/    — staged export artifacts.
     - .audiobook/dropped-quotes.json   — operator-audit only, large,
       not needed to re-create the book.

   Uses yazl. Chapter audio files are added via addReadStream, but the zip
   output is collected into one Buffer, so the whole bundle, audio
   included, is held in RAM.

   Entries are emitted in deterministic order: MANIFEST first (for early
   schema-version sniffs), then state.json, manuscript, cover (if any),
   change-log (if any), manuscript-hints (if any), the cast files and edits (if
   any), then audio/ in chapter-id order. Deterministic
   ordering keeps round-trip checksum tests stable across runs. */

import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ZipFile } from 'yazl';
import {
  audioDir,
  changeLogJsonPath,
  coverImagePath,
  dotAudiobook,
  manuscriptHintsJsonPath,
  restructureEditsJournalPath,
} from '../workspace/paths.js';
import type { BookStateJson } from '../workspace/scan.js';
import {
  PORTABLE_CAST_FILES,
  PORTABLE_EDITS_FILE,
  checkPortableCast,
  checkPortableEdits,
  isPortableJson,
} from '../workspace/portable-files.js';
import { liveTakeParts, type LiveTakePart } from '../workspace/chapter-take.js';
import { onRecheck } from '../workspace/rename-optional.js';

/** Bundle MANIFEST schema version. Bump on incompatible shape changes; the
    import path refuses bundles with `schemaVersion` it doesn't know. */
export const PORTABLE_SCHEMA_VERSION = 1;

export interface PortableBundleManifestContents {
  /** sha256 hex digest of the serialised state.json bytes inside the bundle.
      Round-trip tests use this to confirm state.json arrived byte-identical
      to what was packed. */
  stateJsonHash: string;
  /** sha256 hex digest of the manuscript bytes inside the bundle. */
  manuscriptHash: string;
  /** sha256 hex digest of the cover image, when present. */
  coverHash?: string;
  /** Number of audio files (mp3/m4a/ogg) packed under audio/. */
  audioCount: number;
  /** Sum of bytes (uncompressed) of every entry written into the bundle. */
  totalSizeBytes: number;
}

export interface PortableBundleManifestExportedFrom {
  /** Server package version at export time (server/package.json `version`). */
  appVersion: string;
  /** Schema version of BookStateJson — taken verbatim from state.schema so an
      importer can reject bundles whose embedded state.json predates a known
      migration. Absent when state.schema is unset. */
  stateSchemaVersion?: number;
}

export interface PortableBundleManifest {
  schemaVersion: number;
  exportedAt: string;
  exportedFrom: PortableBundleManifestExportedFrom;
  /** Identifying info pulled from state.json so a quick `unzip -p MANIFEST.json`
      tells the operator what they're looking at without parsing state.json. */
  book: {
    bookId: string;
    title: string;
    author: string;
    series: string;
  };
  contents: PortableBundleManifestContents;
}

export interface BuildPortableBundleResult {
  /** Complete zip payload. Held in memory because the route streams it
      straight to the client; if a future caller needs a path-on-disk
      variant, add an `outPath` opt later. */
  buffer: Buffer;
  /** Total bytes of the zip (== buffer.length). */
  sizeBytes: number;
  /** Internal entry names in the order they were written. */
  entries: string[];
  /** Echo of the MANIFEST so callers can log/audit without re-reading the zip. */
  manifest: PortableBundleManifest;
}

/** Look up the server's own package version once at module load. Used by
    MANIFEST.exportedFrom.appVersion. Failure (missing file in some
    weird sandbox) falls back to '0.0.0' rather than crashing the export. */
const APP_VERSION = readAppVersion();

function readAppVersion(): string {
  try {
    /* server/package.json is two levels up from server/src/export/. */
    const url = new URL('../../package.json', import.meta.url);
    const raw = readFileSync(url, 'utf8');
    return (JSON.parse(raw) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Resolve the cover file extension from the path on disk. The only path
    passed in is `coverImagePath`, always `.audiobook/cover.jpg` (user
    uploads are re-encoded to JPEG and stored there too), so this returns
    `jpg`, which is also the fallback for a path without an extension. */
function coverExtFromPath(path: string): string {
  const m = path.toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : 'jpg';
}

/** The take parts we ship for a chapter: its live audio, `<slug>.segments.json`
    and `<slug>.peaks.json`, read through the take module's live-part list
    (#4330, F15) so a staged `.next-*` / `.discard-*` file, a `.previous.*`
    pair, a `*.tmp-*` leftover or `audio/.orphaned/` can never ship. The lufs,
    embeddings and verdict sidecars stay out, as before.

    Two edge differences from the old prefix/extension filter, both from the
    spec: a second live audio file of another extension is no longer shipped
    (§4.2: until step 0 resolves an ambiguous slug, exports read the first hit
    in EXT_PROBE_ORDER), and a `<slug>.opus` file is not a take part (it is
    not in the suffix table, §4.2/§4.3), so it is not shipped. A clean book's
    bundle is unchanged. */
function listAudioAssets(root: string, slug: string): LiveTakePart[] {
  if (!existsSync(root)) return [];
  const shipped = new Set<string>(['audio', 'segments', 'peaks']);
  return liveTakeParts(root, slug).filter((p) => shipped.has(p.part));
}

/** Every file of the bundle that may legitimately be absent. The export route
    reads them in one `book-op` span, so the edited ones are all from the same
    moment. */
export interface PortableSnapshot {
  changeLog: Buffer | null;
  manuscriptHints: Buffer | null;
  /** Cast files in list order, then the edits; only the ones on disk. */
  portableFiles: Array<{ name: string; buf: Buffer }>;
  cover: Buffer | null;
  /** Take-part file names under audio/, in chapter-id order. */
  audioFiles: string[];
  /** An unfinished chapter change was on disk: the edits may be stale. */
  pendingJournal: boolean;
}

async function readIfPresent(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Throws when `cast.json` or the edits fail their check: a backup never drops
    them silently and never contains what the import would refuse. The other
    files ship as they are.

    #6714 -- OneDrive or an antivirus scan can hide a file briefly, so whatever
    one look misses is looked for once more after a short wait, all of it
    together: one wait per backup. */
export async function readPortableSnapshot(
  bookDir: string,
  chapters: BookStateJson['chapters'],
): Promise<PortableSnapshot> {
  const castAndEdits = [...PORTABLE_CAST_FILES, PORTABLE_EDITS_FILE];
  const optional = new Map<string, string>([
    ...castAndEdits.map((name) => [name, join(dotAudiobook(bookDir), name)] as const),
    ['change-log.json', changeLogJsonPath(bookDir)],
    ['manuscript-hints.json', manuscriptHintsJsonPath(bookDir)],
  ]);
  const coverJpg = coverImagePath(bookDir);
  const audioRoot = audioDir(bookDir);
  const sortedChapters = [...chapters].sort((a, b) => a.id - b.id);

  const found = new Map<string, Buffer>();
  const takes = sortedChapters.map(() => new Map<LiveTakePart['part'], string>());
  let cover: Buffer | null = null;
  let pendingJournal = false;
  const look = async (): Promise<void> => {
    pendingJournal ||= existsSync(restructureEditsJournalPath(bookDir));
    for (const [name, path] of optional) {
      if (found.has(name)) continue;
      const buf = await readIfPresent(path);
      if (buf) found.set(name, buf);
    }
    if (!cover && existsSync(coverJpg)) cover = await readIfPresent(coverJpg);
    sortedChapters.forEach((ch, i) => {
      for (const p of listAudioAssets(audioRoot, ch.slug)) takes[i].set(p.part, p.name);
    });
  };
  /* Always both looks: the journal, at least, is nearly always absent. */
  await onRecheck(async () => {
    await look();
    return false;
  });

  const portableFiles: PortableSnapshot['portableFiles'] = [];
  for (const name of castAndEdits) {
    const buf = found.get(name);
    if (!buf) continue;
    const check =
      name === 'cast.json'
        ? checkPortableCast
        : name === PORTABLE_EDITS_FILE
          ? checkPortableEdits
          : null;
    const problem = check?.(buf);
    if (problem) throw new Error(`portable_export_failed: ${name} ${problem}`);
    portableFiles.push({ name, buf });
  }
  const changeLog = found.get('change-log.json') ?? null;
  const manuscriptHints = found.get('manuscript-hints.json') ?? null;
  for (const file of [
    ...portableFiles,
    { name: 'change-log.json', buf: changeLog },
    { name: 'manuscript-hints.json', buf: manuscriptHints },
  ]) {
    if (file.buf && !isPortableJson(file.buf)) {
      console.warn(`[portable-export] ${file.name} is not valid JSON; packed as it is`);
    }
  }
  return {
    changeLog,
    manuscriptHints,
    portableFiles,
    cover,
    /* Deterministic order keeps round-trip checksums stable. */
    audioFiles: takes.flatMap((parts) => [...parts.values()].sort()),
    pendingJournal,
  };
}

/** Build the bundle for the book rooted at `bookDir`. Caller already has
    the state.json in hand (e.g. from `findBookByBookId`), so we don't
    re-read it here — that also guarantees the bytes hashed into the
    MANIFEST match what we just packed. Without a `snapshot` the optional
    files are read here, unlocked. */
export async function buildPortableBundle(
  bookDir: string,
  state: BookStateJson,
  snapshot?: PortableSnapshot,
): Promise<BuildPortableBundleResult> {
  const { changeLog, manuscriptHints, portableFiles, cover, audioFiles } =
    snapshot ?? (await readPortableSnapshot(bookDir, state.chapters));

  /* Serialise state.json deterministically (sorted-output not needed — JSON
     object key order is preserved in modern Node and the round-trip test
     hashes the exact bytes we write). */
  const stateBuf = Buffer.from(JSON.stringify(state, null, 2), 'utf8');
  const stateJsonHash = sha256Hex(stateBuf);

  /* Manuscript bytes — read straight from disk so we don't double-buffer
     for large EPUBs. */
  const manuscriptPath = join(bookDir, state.manuscriptFile);
  if (!existsSync(manuscriptPath)) {
    throw new Error(`portable_export_failed: manuscript file missing at ${manuscriptPath}`);
  }
  const manuscriptBuf = readFileSync(manuscriptPath);
  const manuscriptHash = sha256Hex(manuscriptBuf);

  /* Cover — optional. Only the workspace's canonical cover.jpg is read. When
     the bytes are missing the bundle simply omits cover.*. */
  const coverEntry = cover
    ? {
        name: `cover.${coverExtFromPath(coverImagePath(bookDir))}`,
        buf: cover,
        hash: sha256Hex(cover),
      }
    : null;

  /* Change-log — optional but very small when present. */
  const changeLogEntry = changeLog ? { name: 'change-log.json', buf: changeLog } : null;

  /* Restructured chapter bodies (#3703) — optional. Without it the imported
     book hydrates from a fresh parse, misaligned with the restructured
     state.json. Still valid after import: the key is the manuscript's sha256
     plus state.json's chapter uuid sequence, and both travel verbatim. */
  const manuscriptHintsEntry = manuscriptHints
    ? { name: 'manuscript-hints.json', buf: manuscriptHints }
    : null;

  /* Audio assets — in chapter-id order. Excluded chapters are skipped (no
     audio on disk) but we DO ship excluded-but-rendered audio in case the
     operator later un-excludes the chapter and wants the bytes back without
     re-rendering. Excluded chapters are filtered out by listing only chapter
     slugs that appear in state.chapters. */
  const audioRoot = audioDir(bookDir);
  const audioFilesByEntry: Array<{ entryName: string; diskPath: string; size: number }> = [];
  let audioCount = 0;
  /* #6714 -- a listed file can be hidden again by now: all that are missed are
     asked for once more after one wait. Still missing fails the export. */
  const sizes = new Map<string, number>();
  let missed: unknown;
  await onRecheck(async () => {
    missed = undefined;
    for (const fileName of audioFiles) {
      if (sizes.has(fileName)) continue;
      try {
        sizes.set(fileName, (await stat(join(audioRoot, fileName))).size);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        missed = err;
      }
    }
    return !missed;
  });
  if (missed) throw missed;
  for (const fileName of audioFiles) {
    audioFilesByEntry.push({
      entryName: `audio/${fileName}`,
      diskPath: join(audioRoot, fileName),
      size: sizes.get(fileName)!,
    });
    if (/\.(mp3|m4a|ogg|opus)$/i.test(fileName)) audioCount += 1;
  }

  /* Total-bytes ledger for the MANIFEST — sum of uncompressed sizes of
     every entry we're about to write. The audio-listing above already
     stat'd each file; we add the in-memory entries' lengths here. */
  let totalSizeBytes =
    stateBuf.length +
    manuscriptBuf.length +
    (coverEntry?.buf.length ?? 0) +
    (changeLogEntry?.buf.length ?? 0) +
    (manuscriptHintsEntry?.buf.length ?? 0);
  for (const f of portableFiles) totalSizeBytes += f.buf.length;
  for (const a of audioFilesByEntry) totalSizeBytes += a.size;

  const manifest: PortableBundleManifest = {
    schemaVersion: PORTABLE_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    exportedFrom: {
      appVersion: APP_VERSION,
      ...(state.schema ? { stateSchemaVersion: state.schema } : {}),
    },
    book: {
      bookId: state.bookId,
      title: state.title,
      author: state.author,
      series: state.series,
    },
    contents: {
      stateJsonHash,
      manuscriptHash,
      ...(coverEntry ? { coverHash: coverEntry.hash } : {}),
      audioCount,
      totalSizeBytes,
    },
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');

  /* Drive yazl into an in-memory Buffer rather than a write stream. The
     resulting Buffer is what the route streams to the client and what the
     round-trip test re-imports without disk I/O. yazl's outputStream emits
     'data' Buffers and 'end' once finalised; we concatenate them. */
  const zip = new ZipFile();
  const chunks: Buffer[] = [];
  /* Hoisted so the audio-entries loop below can route a read-stream
     failure into the same rejection as everything else — same gap and
     same fix as build-mp3-zip.ts / build-codec-zip.ts: yazl's `addFile`
     attaches its own `readStream.on('error', ...)` before pumping, but
     `addReadStream` — what the audio loop uses — does not, and `.pipe()`
     never forwards 'error' from source to destination. An unforwarded
     error on one of these streams (e.g. an audio file vanishing mid-build)
     had zero listeners: Node throws it as an uncaught exception, taking
     the whole server down (crash-logging.ts's uncaughtException handler
     exits 1) instead of failing just this export.

     No `done.catch(() => {})` no-op guard is needed here (unlike the
     other two builders): the audio loop below has no `await` between
     `addReadStream` calls, so `await done` is reached synchronously right
     after `zip.end()` — before any async fs error could possibly fire —
     and `await` itself attaches a consumer, closing the unhandled-
     rejection window before it can open.

     N6 (newly reachable once a build failure no longer crashes the
     process — found in passing while reviewing this PR): `onData` below
     is detached the instant the promise settles, not left running. Before
     this PR, an unforwarded 'error' terminated the process immediately,
     so nothing after it ever ran. Once errors started rejecting instead
     of crashing, a rejection here left `zip.outputStream` still flowing —
     `chunks.push` kept accumulating the rest of the bundle's bytes into
     memory for a Buffer nobody would ever read, so peak memory on a
     failed build was the same as a fully successful one. */
  let settled = false;
  let rejectBuild: (reason?: unknown) => void = () => {};
  const done = new Promise<Buffer>((resolve, reject) => {
    const onData = (c: Buffer) => chunks.push(c);
    rejectBuild = (reason?: unknown) => {
      if (settled) return;
      settled = true;
      zip.outputStream.off('data', onData);
      reject(reason);
    };
    zip.outputStream.on('data', onData);
    zip.outputStream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    zip.outputStream.on('error', rejectBuild);
    /* yazl's ZipFile also emits its own internal validation failures
       (e.g. "file data stream has unexpected number of bytes") via
       `self.emit('error', ...)` on the ZipFile object itself, not on
       `outputStream` — same zero-listener/uncaught-exception gap. */
    zip.on('error', rejectBuild);
  });

  const entries: string[] = [];

  /* Stable mtime for every entry so the zip is byte-deterministic across
     runs of the same fixture — used by the round-trip test. We don't need
     anything realistic since import doesn't honour entry mtime. */
  const stableMtime = new Date('2024-01-01T00:00:00Z');

  function addBuffer(name: string, buf: Buffer): void {
    zip.addBuffer(buf, name, { mtime: stableMtime, compress: false });
    entries.push(name);
  }

  /* MANIFEST first so a partial-download / range-read can sniff schemaVersion
     before the rest of the bundle materialises. */
  addBuffer('MANIFEST.json', manifestBuf);
  addBuffer('state.json', stateBuf);
  addBuffer(state.manuscriptFile, manuscriptBuf);
  if (coverEntry) addBuffer(coverEntry.name, coverEntry.buf);
  if (changeLogEntry) addBuffer(changeLogEntry.name, changeLogEntry.buf);
  if (manuscriptHintsEntry) addBuffer(manuscriptHintsEntry.name, manuscriptHintsEntry.buf);
  for (const f of portableFiles) addBuffer(f.name, f.buf);

  for (const a of audioFilesByEntry) {
    const readStream = createReadStream(a.diskPath);
    readStream.on('error', rejectBuild);
    zip.addReadStream(readStream, a.entryName, {
      size: a.size,
      mtime: stableMtime,
      compress: false,
    });
    entries.push(a.entryName);
  }

  zip.end();
  const buffer = await done;
  return {
    buffer,
    sizeBytes: buffer.length,
    entries,
    manifest,
  };
}


/* The export records of a book, one JSON file each under
   `.audiobook/export-manifests/`, and where their files lie. Read by the export
   route (routes/export.ts) and by the share link (routes/share.ts). */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bookExportManifestsDir, bookExportsDir } from '../workspace/paths.js';
import { sanitizeIdSegment } from '../util/safe-path.js';

/* Mirrors the OpenAPI BookExportJob schema. Kept in sync by hand — the
   server doesn't import the generated frontend types. */
export interface BookExportJob {
  id: string;
  bookId: string;
  /** Plan 72 widened the union with `aac-m4a-zip` and `opus-ogg-zip` — the
      codec-zip companions to `mp3-zip`. Same per-chapter packing
      contract; no ID3 retag (those containers use different metadata
      systems and the v1 wires straight from the encoded chapter
      files). */
  format: 'mp3-zip' | 'm4b' | 'mp3-folder' | 'aac-m4a-zip' | 'opus-ogg-zip' | 'captions';
  /** fs-52 — only set (and only meaningful) when format === 'captions'.
      Persisted on the job record (not just the request) so revokeStaleSameFormat's
      de-dupe key survives a server restart via rehydrateBook. */
  captionFileFormat?: 'srt' | 'vtt';
  captionGranularity?: 'line' | 'sentence' | 'word';
  captionScope?: 'whole-book' | 'per-chapter';
  destination: 'download' | 'sync-folder';
  /** `cancelling` is non-terminal: DELETE asked the job to stop and its work is
      still running; `cancelled` is set only once that work has stopped. */
  status: 'queued' | 'in_progress' | 'cancelling' | 'done' | 'failed' | 'cancelled';
  filename: string;
  sizeBytes: number | null;
  progress: number | null;
  downloadUrl: string | null;
  syncPath: string | null;
  /** True while an un-cancellable sync-folder copy is in flight (the mp3-folder
      copy, or a single-file commit rename). A client that cancelled keeps
      following the job until this clears, then reads `syncPath` to learn
      whether the copy landed anyway (#4228). */
  syncCopyInFlight?: boolean | null;
  errorReason: string | null;
  createdAt: string;
  completedAt: string | null;
  /** Round-2-of-plan-review decision (fs-52): a non-fatal, PERSISTED
      heads-up — distinct from the disk-guard's ad-hoc POST-response-only
      `warning` (bolted onto the 201 body via object spread, never stored
      on `job`). This one is set on the job object itself once the async
      build completes, so it survives into the manifest and the polling
      `GET`. Currently only `buildCaptions` sets it (unverifiable
      pre-#1105 staleness); `null`/absent otherwise. */
  warning?: string | null;
}

export function exportManifestPath(bookDir: string, exportId: string): string {
  return join(bookExportManifestsDir(bookDir), `${exportId}.json`);
}

/** Every readable record of `bookId` in `bookDir`, as it stands on disk; a file
    that does not parse or names another book is skipped. A missing folder is an
    empty list; `null` is a folder that could not be read, which says nothing
    about what it holds. `onUnread` is called for a record file that is there but
    cannot be read now (held by another program, for one). */
export async function readExportRecords(
  bookDir: string,
  bookId: string,
  onUnread?: () => void,
): Promise<{ path: string; job: BookExportJob }[] | null> {
  const dir = bookExportManifestsDir(bookDir);
  let names: string[] = [];
  if (existsSync(dir)) {
    try {
      names = await readdir(dir);
    } catch {
      return null;
    }
  }
  const records: { path: string; job: BookExportJob }[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    try {
      const job = JSON.parse(await readFile(path, 'utf8')) as BookExportJob;
      if (!job.id || job.bookId !== bookId) continue;
      records.push({ path, job });
    } catch (e) {
      /* Corrupt manifest — skip. Only an fs error carries a code. */
      const { code } = e as NodeJS.ErrnoException;
      if (code && code !== 'ENOENT') onUnread?.();
    }
  }
  return records;
}

/* Resolve the on-disk artifact path for a job. The manifest stores
   `filename` (e.g. `<slug>.m4b` or `<slug>` for mp3-folder); we join it
   against the per-book exports dir at read time so the workspace can
   move between machines without breaking download links. */
export function resolveArtifactPath(bookDir: string, job: BookExportJob): string {
  /* `job.filename` is derived from the book title (slugified) but can also be
     rehydrated from an on-disk manifest, so sanitise it as a single path
     segment at every join. sanitizeIdSegment is a no-op on real export
     filenames (`<slug>.zip`, `<slug>.sentence.srt`) — no separators, no `..`
     runs — but neutralises any `..`/separator a tampered manifest could carry. */
  return join(bookExportsDir(bookDir), sanitizeIdSegment(job.filename));
}

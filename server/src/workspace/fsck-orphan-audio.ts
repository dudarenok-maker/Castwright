/* Sibling fsck for the chapter-audio rollback-preservation set (plan 20).
 *
 * `commitTake` (`chapter-take.ts`) renames the live audio
 * `<slug>.{mp3,m4a,ogg}` and its sidecars (`<slug>.segments.json` among them)
 * to `<slug>.previous.*` before a regen installs the new take (#4320). The
 * renames are journalled but not atomic: a crash between them leaves a
 * half-preserved state, which the take journal's replay settles first.
 *
 * Run once on server startup, `fsckAllBooks` runs the take module on each book:
 * `reconcileBook` (book journals), then the per-chapter `reconcileSlug` (#4339)
 * on every chapter slug, then `sweepSlug` for any other slug that left something
 * behind. That can replay a take journal, rename a wrong-named live file to its
 * real extension, demote or quarantine a duplicate live file to
 * `audio/.orphaned/`, mint ids into the live segments and embeddings, unlink
 * temp files and abandoned staged parts, and quarantine other leftovers (an
 * orphan `<slug>.previous.segments.json` among them). A chapter with a previous
 * take and no live audio has it promoted by `reconcileSlug`'s journalled
 * `restoreTake` (R3-5), or quarantined when the chapter is excluded. This file
 * itself renames no take.
 *
 * Safe to run on every server start: every operation is idempotent. */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { withBookOpAtDir } from './book-op-lock.js';
import {
  listSweepSlugs,
  listTakeJournals,
  quarantineConflictingJournals,
  reconcileBook,
  reconcileSlug,
  sweepSlug,
  TakeJournalConflictError,
  type TakeJournalListing,
} from './chapter-take.js';
import type { AnyBookHandle } from './book-op-lock.js';
import { BOOKS_ROOT, audioDir, bookDirByDisplay, stateJsonPath } from './paths.js';
import { readStateJsonWithRecovery } from './state-migrate.js';

export interface FsckOrphanAudioResult {
  /** Per-(audioRoot, slug) entry that the fsck recovered or repaired itself.
      Always empty since R3-5's promotion moved into `reconcileSlug`. */
  recovered: Array<{ audioRoot: string; slug: string; action: FsckAction }>;
  errors: Array<{ audioRoot: string; slug: string; action: FsckAction; message: string }>;
}

export type FsckAction = 'promoted-previous-to-live';

/* `reconcileSlug`, with the fsck's way out of a conflict (spec 2250-2256): every
   unsuperseded journal of the slug is quarantined, then the slug is decided from
   what is left. */
async function reconcileForFsck(
  handle: AnyBookHandle,
  slug: string,
  opts: { listing: TakeJournalListing; migrate?: boolean },
): Promise<void> {
  try {
    await reconcileSlug(handle, slug, opts);
  } catch (err) {
    if (!(err instanceof TakeJournalConflictError)) throw err;
    if ((await quarantineConflictingJournals(handle, slug)) === null) throw err;
    await reconcileForFsck(handle, slug, { ...opts, listing: await listTakeJournals(handle) });
  }
}

/** The per-audio-root step of the fsck. It has nothing left to do: its one
    rename, the unjournalled promotion of a lone previous take, is now
    `reconcileSlug`'s step 6, which `fsckAllBooks` runs on every chapter slug.
    Never throws. */
export async function fsckOrphanAudio(_audioRoot: string): Promise<FsckOrphanAudioResult> {
  return { recovered: [], errors: [] };
}

/** File count and total bytes under `audio/.orphaned/`, recursively, or `null`
    when the folder does not exist (§6.1 step 2: the fsck logs this per book on
    every boot). Never throws: an unreadable entry is skipped. */
export function orphanedSummary(audioRoot: string): { files: number; bytes: number } | null {
  const dir = join(audioRoot, '.orphaned');
  if (!existsSync(dir)) return null;
  let files = 0;
  let bytes = 0;
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(d, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else {
          files += 1;
          bytes += st.size;
        }
      } catch {
        /* vanished mid-walk: not counted */
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

/** Walk every book on disk and run the fsck against its `audio/` root.
    Called once on server startup via a fire-and-forget pattern in
    `server/src/index.ts`; safe to invoke from anywhere. Returns the
    aggregated report so the caller can log a summary. */
export async function fsckAllBooks(): Promise<FsckOrphanAudioResult> {
  const recovered: FsckOrphanAudioResult['recovered'] = [];
  const errors: FsckOrphanAudioResult['errors'] = [];

  if (!existsSync(BOOKS_ROOT)) return { recovered, errors };

  const safeReaddir = (p: string): string[] => {
    try {
      return readdirSync(p);
    } catch {
      return [];
    }
  };

  for (const author of safeReaddir(BOOKS_ROOT)) {
    const authorDir = join(BOOKS_ROOT, author);
    for (const series of safeReaddir(authorDir)) {
      const seriesDir = join(authorDir, series);
      for (const title of safeReaddir(seriesDir)) {
        const walkedDir = bookDirByDisplay(author, series, title);
        /* #3711 — per-book step under book-op, on the folder the book lives in
           NOW: a rename queued ahead of the sweep must not leave the promote/drop
           renames landing in a vacated path. A throw for one book (its state
           turning unreadable under the lock, a lock timeout behind a slow
           holder) skips THAT book only; the next startup retries it (PR #3714
           review pass 3). */
        try {
          await withBookOpAtDir(walkedDir, async (handle) => {
            /* One listing for the book's span (R7-8). Book journals first; a
               failure is logged and the slugs still run. */
            const listing = await listTakeJournals(handle);
            try {
              await reconcileBook(handle, listing, { touches: 'book-wide' });
            } catch (err) {
              console.warn('[fsck-orphan-audio] book journal reconcile failed; continuing', err);
            }
            /* Replay, sweep and lazy migration (§6.1) for every chapter slug.
               A failure for one slug is logged and the walk
               continues. A replay stamp that fails here is one of them: there is
               nothing to fail into, and its journal stays. */
            let slugs: string[] = [];
            try {
              const st = await readStateJsonWithRecovery(stateJsonPath(handle.bookDir));
              slugs = (st?.chapters ?? []).map((c) => c.slug).filter((x): x is string => typeof x === 'string');
            } catch (err) {
              console.warn('[fsck-orphan-audio] could not read chapter slugs; skipping migration', err);
            }
            for (const slug of slugs) {
              try {
                await reconcileForFsck(handle, slug, { listing });
              } catch (err) {
                console.warn(`[fsck-orphan-audio] reconcile failed for ${slug}; continuing`, err);
              }
            }
            /* A slug `state.json` no longer lists: replay (or quarantine) its
               journals first, because the sweep skips a slug a journal names and a
               journal left here blocks book journals (spec 2093-2099). Then sweep
               its leftovers. */
            const unlisted = [...(await listTakeJournals(handle)).journals.keys()].filter(
              (slug) => !slugs.includes(slug),
            );
            for (const slug of unlisted) {
              try {
                await reconcileForFsck(handle, slug, {
                  listing: await listTakeJournals(handle),
                  migrate: false,
                });
              } catch (err) {
                console.warn(`[fsck-orphan-audio] replay failed for unlisted ${slug}; continuing`, err);
              }
            }
            const leftovers = new Set([...unlisted, ...(await listSweepSlugs(handle))]);
            const afterReplay = await listTakeJournals(handle);
            for (const slug of leftovers) {
              if (!slugs.includes(slug)) await sweepSlug(handle, slug, afterReplay);
            }
            const result = await fsckOrphanAudio(audioDir(handle.bookDir));
            recovered.push(...result.recovered);
            errors.push(...result.errors);
            const orphaned = orphanedSummary(audioDir(handle.bookDir));
            if (orphaned) {
              console.log(
                `[fsck-orphan-audio] ${walkedDir}: .orphaned/ holds ${orphaned.files} file(s), ${orphaned.bytes} bytes`,
              );
            }
          });
        } catch (err) {
          console.warn('[fsck-orphan-audio] skipping a book this startup', err);
        }
      }
    }
  }

  return { recovered, errors };
}

/* Per-book export job tracker. Drives the Listen view's Export modal and
   the `ExportQueue` rail beneath the Listen view.

   Shape:
   - `byBookId[bookId]` — newest-first list of jobs for that book. The
     modal pushes a job on `createBookExport` (`exportStarted`); the
     store-level `exportPollMiddleware` then polls `getBookExport` and
     dispatches `exportUpdated` as the server reports back, until the
     job reaches a terminal state.
   - `lanUrls` — non-loopback IPv4 URLs the server is reachable on.
     Hydrated once when the modal opens so the user can scan the QR to
     download the audiobook to their Android phone over Wi-Fi. */

import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { BookExportJob } from '../lib/types';

export interface ExportsState {
  byBookId: Record<string, BookExportJob[]>;
  lanUrls: string[];
  lanPort: number | null;
  /** fs-54 — per-book terminal-completion snapshot for the global Export
      status pill's brief "done"/"failed" summary. Keyed by bookId; a later
      completion for the same book overwrites an earlier one (consistent
      with how the other three status pills aggregate per-book, not
      per-job). Populated + cleared by export-pill-middleware.ts. */
  linger: Record<string, { state: 'done' | 'failed' }>;
}

const initialState: ExportsState = {
  byBookId: {},
  lanUrls: [],
  lanPort: null,
  linger: {},
};

export const exportsSlice = createSlice({
  name: 'exports',
  initialState,
  reducers: {
    /* Newest-first prepend so the modal's "current export" view shows the
       latest job at the top of the queue without filtering. */
    exportStarted: (s, a: PayloadAction<BookExportJob>) => {
      const job = a.payload;
      const list = s.byBookId[job.bookId] ?? (s.byBookId[job.bookId] = []);
      list.unshift(job);
    },

    /* Patch in-place on poll updates. We accept the full BookExportJob
       payload because the server is the source of truth for every
       transient field — partial merges would just risk drift. */
    exportUpdated: (s, a: PayloadAction<BookExportJob>) => {
      const job = a.payload;
      const list = s.byBookId[job.bookId];
      if (!list) {
        s.byBookId[job.bookId] = [job];
        return;
      }
      const idx = list.findIndex((j) => j.id === job.id);
      if (idx < 0) list.unshift(job);
      else list[idx] = job;
    },

    /* Remove a job from the rail. Dispatched by the row's Remove (shown
       only on done/failed rows) in the export modal and the Listen rail, by
       both Retry paths (retryExport and the modal's handleRetry) to drop the
       failed row before re-submitting, and by the poller when a user-cancelled
       job settles. */
    exportDismissed: (s, a: PayloadAction<{ bookId: string; exportId: string }>) => {
      const list = s.byBookId[a.payload.bookId];
      if (!list) return;
      s.byBookId[a.payload.bookId] = list.filter((j) => j.id !== a.payload.exportId);
    },

    /* Replace a book's job list from a server snapshot (Listen-mount
       rehydrate). On a fresh mount the slice is empty so this seeds it;
       on a revisit it reconciles to the server's authoritative set. The
       poll middleware picks up any non-terminal jobs from here. */
    exportsHydrated: (s, a: PayloadAction<{ bookId: string; jobs: BookExportJob[] }>) => {
      s.byBookId[a.payload.bookId] = a.payload.jobs;
    },

    lanUrlsHydrated: (s, a: PayloadAction<{ urls: string[]; port: number }>) => {
      s.lanUrls = a.payload.urls;
      s.lanPort = a.payload.port;
    },

    /* fs-54 — Export pill completion linger (see ExportsState.linger doc).
       Dispatched by export-pill-middleware.ts. */
    exportLingerSet: (s, a: PayloadAction<{ bookId: string; state: 'done' | 'failed' }>) => {
      s.linger[a.payload.bookId] = { state: a.payload.state };
    },
    exportLingerCleared: (s, a: PayloadAction<{ bookId: string }>) => {
      delete s.linger[a.payload.bookId];
    },
  },
});

export const exportsActions = exportsSlice.actions;

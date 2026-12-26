/* Per-book voice-design serialization + a cross-operation busy registry.

   The "Design full cast" bulk job (server/src/routes/cast-design.ts) and the
   single-voice design route (server/src/routes/qwen-voice.ts) both call the
   sidecar's `/qwen/design-voice` for a STABLE derived voiceId
   (`deriveQwenVoiceId`). If two designs for the same book ran at once they
   would clobber each other's sidecar `.pt`/`.json` embedding AND the shared
   audition-cache file (both keyed deterministically). `withDesignLock(bookDir)`
   serializes them — only one design per book at a time.

   The busy registry guards the OTHER destructive interaction: a re-analysis
   rewrites the whole cast.json, so it must not run concurrently with a bulk
   design (which writes per-character overrides). Analysis ref-counts its busy
   state (a main + a subset job can coexist); design holds one bulk flag and a
   count of live single designs per book (#5182).
   Everything keys on `bookDir` — the one identifier both routes hold (the
   analysis route works in manuscriptId, the design routes in bookId, but both
   resolve a bookDir).

   LOCK ORDER (#3711, reconciled with #3594): design -> library-voice -> book-op
   -> book-path-claim -> cast -> book -> state-json. `withDesignLock` is held only inside design jobs, which hold no book-op;
   the series sweeps it wraps take a book-op per OTHER book INSIDE it, because
   those books are not registered. Nothing that holds a book-op takes the design
   lock, and a design job's book-folder protection against a rename is its
   `runBookJob` registration (workspace/book-jobs.ts), not this path-keyed busy
   registry. */

/* Per-bookDir promise chain — the same idiom as
   `serializeQueueMutation` (workspace/queue-mutex.ts). A waiter chains onto the tail; the lock is released
   when its critical section settles. */
const designChains = new Map<string, Promise<unknown>>();

/** Run `fn` while holding the per-book design lock. Awaits any in-flight design
    for the same book first, so two designs for one book never overlap. */
export async function withDesignLock<T>(bookDir: string, fn: () => Promise<T>): Promise<T> {
  const prior = designChains.get(bookDir) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  /* The next waiter chains onto `gate` (resolved in our finally), so it can't
     start until we're done. Swallow prior rejections so one failed design
     doesn't reject the whole chain.

     #2088 R5 review fix (PR #2126) — the map must store (and the tail check
     below must compare against) THIS SAME promise object, not `gate` itself.
     `prior.then(() => gate, () => gate)` constructs a NEW promise every call
     — one that resolves to `gate`'s value once `gate` settles, but is never
     `===` to `gate`. The tail check at the bottom used to compare against
     `gate`, which is a different object than whatever the map actually
     holds, so it was always false and the map entry for this bookDir was
     NEVER deleted — one settled promise accumulated per book, forever, for
     the life of the process. */
  const chained = prior.then(() => gate, () => gate);
  designChains.set(bookDir, chained);
  await prior.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    /* Tidy up when we're the chain tail (nobody queued behind us), so the
       map doesn't grow unbounded. Compare against `chained` — the object
       actually stored above — not `gate`. */
    if (designChains.get(bookDir) === chained) designChains.delete(bookDir);
  }
}

/** #2088 R5 review fix — test-only introspection of the chain map's size, so
    a test can assert the tail-cleanup actually fires instead of leaking one
    entry per book forever. Mirrors the `_reset*ForTests` / `_*ForTests`
    convention used elsewhere (e.g. `gpu/engine-device-state.ts`). */
export function _designChainsSizeForTests(): number {
  return designChains.size;
}

/* ── Cross-operation busy registry (mutual exclusion) ───────────────────── */

const analysisBusy = new Map<string, number>(); // bookDir → ref count (main + subset)
/* #5154 -- an analysis START's claim on its book, before any job exists. Kept apart from
   `analysisBusy` so a pending start counts for the per-book design exclusion (`isAnalysisBusy`) but
   NOT as a running analyzer: the global readers (`isAnyAnalyzerRunBusy`, `isAnyAnalysisBusy`) answer
   keep-alive, the end-of-run Ollama evict and GPU-busy, and a claim that starts no job would
   otherwise strand a pinned model that no job's end will evict. */
const analysisClaims = new Map<string, number>(); // bookDir -> pending start claims
const reviewBusy = new Map<string, number>(); // bookDir → ref count (script-review runs)
/** Which design holds the flag: the bulk "Design full cast" job or a single voice design (#5001). */
export type DesignKind = 'bulk' | 'single';
/* bookDir -> its live design claims: the one bulk flag and the count of single designs (#5182).
   An entry exists only while at least one of the two holds. */
const designBusy = new Map<string, { bulk: boolean; single: number }>();

/* #6304 — the rows a design is running for right now. Designs of one row queue on the
   book's design lock, so a set is enough. */
const designingRows = new Set<string>();
export function markRowDesigning(bookId: string, characterId: string): void {
  designingRows.add(`${bookId}|${characterId}`);
}
export function clearRowDesigning(bookId: string, characterId: string): void {
  designingRows.delete(`${bookId}|${characterId}`);
}
export function isRowDesigning(bookId: string, characterId: string): boolean {
  return designingRows.has(`${bookId}|${characterId}`);
}

export function markAnalysisBusy(bookDir: string): void {
  analysisBusy.set(bookDir, (analysisBusy.get(bookDir) ?? 0) + 1);
}
export function clearAnalysisBusy(bookDir: string): void {
  const n = (analysisBusy.get(bookDir) ?? 0) - 1;
  if (n <= 0) analysisBusy.delete(bookDir);
  else analysisBusy.set(bookDir, n);
}
export function markAnalysisClaim(bookDir: string): void {
  analysisClaims.set(bookDir, (analysisClaims.get(bookDir) ?? 0) + 1);
}
export function clearAnalysisClaim(bookDir: string): void {
  const n = (analysisClaims.get(bookDir) ?? 0) - 1;
  if (n <= 0) analysisClaims.delete(bookDir);
  else analysisClaims.set(bookDir, n);
}
/** True while a job or a pending start claim holds the book (the design exclusion). */
export function isAnalysisBusy(bookDir: string): boolean {
  return (analysisBusy.get(bookDir) ?? 0) > 0 || (analysisClaims.get(bookDir) ?? 0) > 0;
}
/** #5154 — test-only: the analysing ref count (jobs plus pending start claims), so a test can tell
    a leaked or doubly-released claim from the boolean `isAnalysisBusy`. */
export function _analysisBusyCountForTests(bookDir: string): number {
  return (analysisBusy.get(bookDir) ?? 0) + (analysisClaims.get(bookDir) ?? 0);
}

/** `'bulk'` sets the book's bulk flag; `'single'` adds one to its count of single designs. */
export function markDesignBusy(bookDir: string, kind: DesignKind = 'bulk'): void {
  const entry = designBusy.get(bookDir) ?? { bulk: false, single: 0 };
  if (kind === 'bulk') entry.bulk = true;
  else entry.single += 1;
  designBusy.set(bookDir, entry);
}
/** `'single'` releases one single design; `'bulk'` clears the bulk flag; no kind removes every
    claim on the book. */
export function clearDesignBusy(bookDir: string, kind?: DesignKind): void {
  const entry = designBusy.get(bookDir);
  if (!entry) return;
  if (kind === 'single') entry.single = Math.max(0, entry.single - 1);
  else if (kind === 'bulk') entry.bulk = false;
  if (kind === undefined || (!entry.bulk && entry.single === 0)) designBusy.delete(bookDir);
}
/** The kind of design live for this book (`'bulk'` wins over `'single'`), or undefined when none is. */
export function designBusyKind(bookDir: string): DesignKind | undefined {
  const entry = designBusy.get(bookDir);
  if (!entry) return undefined;
  return entry.bulk ? 'bulk' : 'single';
}
/** #5182 — test-only: the live single-design count. */
export function _singleDesignCountForTests(bookDir: string): number {
  return designBusy.get(bookDir)?.single ?? 0;
}
export function isDesignBusy(bookDir: string): boolean {
  return designBusy.has(bookDir);
}

/** True when ANY book has a voice-design job in flight. Used by the
    accelerator-profile switch (AMD phase 2) to refuse a venv rebuild mid-design. */
export function isAnyDesignBusy(): boolean {
  return designBusy.size > 0;
}

/** True when ANY book has a BULK voice-design job in flight. A single design (the REST routes) never
    calls the analyzer LLM; a bulk job's persona pass does — the Ollama capacity lever gates on this. */
export function isAnyBulkDesignBusy(): boolean {
  for (const entry of designBusy.values()) if (entry.bulk) return true;
  return false;
}

/** True when a design is live for some book OTHER than `bookDir`. The
    persona pre-pass marks ITS book busy before probing, so the self-exclusion
    matters — `isAnyDesignBusy()` would always be true for the running job. */
export function isOtherBookDesignBusy(bookDir: string): boolean {
  for (const d of designBusy.keys()) if (d !== bookDir) return true;
  return false;
}

/** True when ANY book has an analysis job in flight (main or subset). */
export function isAnyAnalysisBusy(): boolean {
  return analysisBusy.size > 0;
}

/* ── Script-review runs (separate from analysisBusy so a review does NOT trip
      the analysis↔design mutual exclusion, but DOES drive the analyzer
      keep-alive pin — a review re-runs the local analyzer per chapter with the
      same minutes-apart call cadence as analysis). ─────────────────────────── */
export function markReviewBusy(bookDir: string): void {
  reviewBusy.set(bookDir, (reviewBusy.get(bookDir) ?? 0) + 1);
}
export function clearReviewBusy(bookDir: string): void {
  const n = (reviewBusy.get(bookDir) ?? 0) - 1;
  if (n <= 0) reviewBusy.delete(bookDir);
  else reviewBusy.set(bookDir, n);
}
export function isAnyReviewBusy(): boolean {
  return reviewBusy.size > 0;
}

/** True while ANY local-analyzer run — main/subset analysis OR script review —
    is in flight. Drives the analyzer keep-alive pin (analyzer/ollama.ts
    keepAliveFor): both send /api/chat calls minutes apart, so any finite idle
    TTL lets Ollama evict the model between calls and cold-reload on the next. */
export function isAnyAnalyzerRunBusy(): boolean {
  return analysisBusy.size > 0 || reviewBusy.size > 0;
}

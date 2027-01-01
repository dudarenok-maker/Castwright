/* #3967 — bounded book-state reads, moved out of components/layout.tsx so store
   middleware and views can share them without importing a component (#3426). */

const REVISIONS_HYDRATE_RETRY_BASE_MS = 2000;
const REVISIONS_HYDRATE_RETRY_MAX_MS = 30000;
export const BOOK_READ_TIMEOUT_MS = 15000;
const BOOK_READ_TIMEOUT_MAX_MS = 60000;
/** The per-attempt bound: 15 s on the first attempt, doubling to a 60 s cap, so a read that
    takes longer than 15 s (up to 60 s) every time still lands on a later attempt instead of
    being aborted a second before it would answer. A read slower than the 60 s cap never lands. */
export const attemptBoundMs = (attempt: number) =>
  Math.min(BOOK_READ_TIMEOUT_MS * 2 ** attempt, BOOK_READ_TIMEOUT_MAX_MS);
export const retryDelayMs = (attempt: number) =>
  Math.min(REVISIONS_HYDRATE_RETRY_BASE_MS * 2 ** attempt, REVISIONS_HYDRATE_RETRY_MAX_MS);

/** #6919 -- the server's 503: the book's file is held by another program. The message is its
    own sentence. */
export class BookInUseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BookInUseError';
  }
}

/** The sentence of a "book in use" answer, or null for any other answer. */
export function bookInUseSentence(status: number, body: string): string | null {
  if (status !== 503) return null;
  try {
    const { error } = JSON.parse(body) as { error?: unknown };
    return typeof error === 'string' ? error : null;
  } catch {
    return null;
  }
}

/** The rejection `within` gives an expired bound — told apart by type, not message. */
export class ReadTimeoutError extends Error {
  constructor(ms: number) {
    super(`timed out after ${ms} ms`);
    this.name = 'ReadTimeoutError';
  }
}

/* #3967 — a bounded book-state read that retries an EXPIRED attempt on the
   hydrate's schedule (retryDelayMs) until it lands: the late answer a bare
   `within` gave up on is not lost for good. The bound grows per attempt
   (attemptBoundMs), so a read slower than 15 s every time lands too, up to the 60 s
   cap (a read slower than 60 s never lands); the first attempt is still aborted at
   15 s. `onExpire` fires on each expiry
   (attempt index). Aborting `outer` — the caller's cleanup — aborts the
   in-flight read, cancels the pending retry timer, and rejects with an
   AbortError; a non-timeout rejection passes through unretried. */
export function readWithRetry<T>(
  read: (signal: AbortSignal) => Promise<T>,
  outer: AbortSignal,
  timers: Set<ReturnType<typeof setTimeout>>,
  onExpire?: (attempt: number) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let inner: AbortController | undefined;
    const onAbort = () => {
      if (retryTimer) clearTimeout(retryTimer);
      inner?.abort();
      reject(new DOMException('aborted', 'AbortError'));
    };
    if (outer.aborted) return onAbort();
    outer.addEventListener('abort', onAbort, { once: true });
    const attempt = (n: number): void => {
      const ctrl = new AbortController();
      inner = ctrl;
      within(read(ctrl.signal), attemptBoundMs(n), timers, () => ctrl.abort()).then(
        (v) => {
          outer.removeEventListener('abort', onAbort);
          resolve(v);
        },
        (e) => {
          if (outer.aborted) return;
          if (e instanceof ReadTimeoutError) {
            onExpire?.(n);
            const t = setTimeout(() => {
              timers.delete(t);
              attempt(n + 1);
            }, retryDelayMs(n));
            retryTimer = t;
            timers.add(t);
            return;
          }
          outer.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    };
    attempt(0);
  });
}

/* #3426 — settle `p`, or reject after `ms` if it hasn't. `onExpire` (after the
   rejection) lets the caller abort the request; otherwise `p` is not cancelled
   and its late answer is discarded. `timers` collects the bound's timer so the
   caller's cleanup can clear it. */
export function within<T>(
  p: Promise<T>,
  ms: number,
  timers: Set<ReturnType<typeof setTimeout>>,
  onExpire?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      reject(new ReadTimeoutError(ms));
      onExpire?.();
    }, ms);
    timers.add(timer);
    p.then(
      (v) => { clearTimeout(timer); timers.delete(timer); resolve(v); },
      (e) => { clearTimeout(timer); timers.delete(timer); reject(e); },
    );
  });
}

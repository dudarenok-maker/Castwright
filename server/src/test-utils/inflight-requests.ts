/* #5988 — isolation for vitest cases that drive an express app in a loop.
   On a timeout vitest aborts the case's `context.signal` but does NOT stop its body: the
   loop keeps seeding files and firing requests into the retry and the next case.
   - `roundsUntilAborted(signal, n, body)` checks the signal at every round boundary.
   - `trackInflight(app)` records every request the app has accepted; an `afterEach` that
     awaits `settle()` before it removes the workspace lets the orphan's last requests land. */
import type { Express } from 'express';

export async function roundsUntilAborted(
  signal: AbortSignal,
  rounds: number,
  body: (round: number) => Promise<void>,
): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    signal.throwIfAborted();
    await body(round);
  }
  signal.throwIfAborted();
}

export function trackInflight(app: Express): { settle: () => Promise<void> } {
  const pending = new Set<Promise<void>>();
  app.use((_req, res, next) => {
    const done = new Promise<void>((resolve) => {
      res.once('close', resolve);
    });
    pending.add(done);
    void done.then(() => pending.delete(done));
    next();
  });
  return {
    async settle() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  };
}

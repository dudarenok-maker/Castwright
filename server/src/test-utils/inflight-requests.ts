/* #5988 — isolation for vitest cases that drive an express app in a loop.
   On a timeout vitest aborts the case's `context.signal` but does NOT stop its body: the
   loop keeps seeding files and firing requests into the retry and the next case.
   - `roundsUntilAborted(signal, n, body)` checks the signal at every round boundary.
   - `trackInflight(app)` records every request the app has accepted, and `.request(app)` (use it in
     place of supertest's `request`) every request the body has sent, even before the app accepts it
     (supertest connects asynchronously, so a burst of requests is partly un-accepted); an `afterEach` that
     awaits `settle()` before it removes the workspace lets the orphan's last requests land.
     It must be mounted BEFORE every router (and before `express.json()`): mounted later, a
     request a router answers never reaches it and `settle()` fails open.
   settle() cannot see a request the body has not sent yet (it is still awaiting a seed, a
   delay, an earlier request): follow every such await with `signal.throwIfAborted()`. */
import type { Express } from 'express';
import supertest from 'supertest';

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

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete']);
const noop = (): void => {};

export function trackInflight(app: Express): {
  settle: (maxMs?: number) => Promise<void>;
  request: (target: Express) => ReturnType<typeof supertest>;
} {
  const pending = new Set<PromiseLike<unknown>>();
  app.use((_req, res, next) => {
    const done = new Promise<void>((resolve) => {
      res.once('close', resolve);
    });
    pending.add(done);
    void done.then(() => pending.delete(done));
    next();
  });
  return {
    request(target) {
      const agent = supertest(target);
      return new Proxy(agent, {
        get(obj, prop, receiver) {
          const value = Reflect.get(obj, prop, receiver) as unknown;
          if (typeof prop !== 'string' || !VERBS.has(prop) || typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            const test = (value as (...a: unknown[]) => PromiseLike<unknown>).apply(obj, args);
            const origThen = test.then.bind(test) as PromiseLike<unknown>['then'];
            // Sent when first awaited (after .send()/.set()); tracked from that moment, i.e.
            // before the app has accepted it (supertest connects asynchronously).
            test.then = ((onOk?: never, onErr?: never) => {
              const full = origThen();
              const tracked = full.then(noop, noop);
              pending.add(tracked);
              void tracked.then(() => pending.delete(tracked));
              return origThen(onOk, onErr);
            }) as PromiseLike<unknown>['then'];
            return test;
          };
        },
      });
    },
    /* Bounded (default 20 s, under the files' 60 s hook budget): a request that never ends (a held
       mock whose release was skipped by a failed assertion) must cost ONE case, with a message naming
       it, not time out the afterEach of every later case. The stuck requests are dropped. */
    async settle(maxMs = 20_000) {
      const drained = (async () => {
        while (pending.size > 0) await Promise.allSettled([...pending].map((p) => Promise.resolve(p)));
      })();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<'expired'>((resolve) => {
        timer = setTimeout(() => resolve('expired'), maxMs);
      });
      try {
        if ((await Promise.race([drained.then(() => 'done' as const), expired])) === 'expired') {
          const stuck = pending.size;
          pending.clear();
          throw new Error(`settle(): ${stuck} request(s) (counting each request once client-side and once server-side) still in flight after ${maxMs} ms; dropped so later cases are not blocked`);
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/* An afterEach that awaits several settlers one after another loses the later ones the moment an
   earlier one throws (settle() throws on a hung request): the timed-out case's body is then still
   live when the next case's beforeEach resets the shared fixtures. Start them all, wait for every
   one, THEN surface the first failure. */
export async function settleTogether(...settlers: Array<PromiseLike<unknown>>): Promise<void> {
  const results = await Promise.allSettled(settlers);
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
}

/* #5988 — a timed-out vitest case keeps its body running (vitest aborts `context.signal`
   but cannot stop the code), so its requests and its next rounds land in the NEXT case.
   These pin the two halves of the guard: `roundsUntilAborted` stops a round loop at the
   next boundary, and `trackInflight(...).settle()` waits out requests already sent. */
import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { roundsUntilAborted, settleTogether, trackInflight } from './inflight-requests.js';

describe('roundsUntilAborted', () => {
  it('runs every round when the signal never aborts', async () => {
    const seen: number[] = [];
    await roundsUntilAborted(new AbortController().signal, 4, async (round) => {
      seen.push(round);
    });
    expect(seen).toEqual([0, 1, 2, 3]);
  });

  it('stops at the next boundary once the signal aborts: the orphaned loop never runs another round', async () => {
    const ac = new AbortController();
    const seen: number[] = [];
    // The abort lands DURING round 1 (what a vitest timeout does to a running body).
    const loop = roundsUntilAborted(ac.signal, 10, async (round) => {
      seen.push(round);
      if (round === 1) ac.abort();
      await new Promise((r) => setTimeout(r, 5));
    });
    await expect(loop).rejects.toThrow();
    expect(seen).toEqual([0, 1]);
    await new Promise((r) => setTimeout(r, 40));
    expect(seen).toEqual([0, 1]);
  });
});

describe('trackInflight', () => {
  it('settle() resolves only after a request the test stopped awaiting has finished', async () => {
    const app = express();
    const guard = trackInflight(app);
    let handlerDone = false;
    let started!: () => void;
    const handlerStarted = new Promise<void>((r) => (started = r));
    app.get('/slow', async (_req, res) => {
      started();
      await new Promise((r) => setTimeout(r, 80));
      handlerDone = true;
      res.json({ ok: true });
    });
    void request(app).get('/slow').then(() => {}, () => {}); // fired and forgotten, like a timed-out body
    await handlerStarted;
    expect(handlerDone).toBe(false);
    await guard.settle();
    expect(handlerDone).toBe(true);
  });

  it('settle() keeps waiting when a second request is accepted while it is already waiting on the first', async () => {
    const app = express();
    const guard = trackInflight(app);
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((r) => (releaseFirst = r));
    let firstStarted!: () => void;
    const firstIn = new Promise<void>((r) => (firstStarted = r));
    let secondStarted!: () => void;
    const secondIn = new Promise<void>((r) => (secondStarted = r));
    let secondDone = false;
    app.get('/first', async (_req, res) => {
      firstStarted();
      await firstHeld;
      res.json({ ok: 1 });
    });
    app.get('/second', async (_req, res) => {
      secondStarted();
      await new Promise((r) => setTimeout(r, 60));
      secondDone = true;
      res.json({ ok: 2 });
    });
    void request(app).get('/first').then(() => {}, () => {});
    await firstIn;
    const settled = guard.settle(); // already waiting on /first
    void request(app).get('/second').then(() => {}, () => {}); // accepted while settle() waits
    await secondIn;
    releaseFirst();
    await settled;
    expect(secondDone).toBe(true);
  });

  it('settle() waits for a request the body has sent through guard.request even before the app accepts it', async () => {
    const app = express();
    const guard = trackInflight(app);
    let handlerDone = false;
    app.get('/slow', async (_req, res) => {
      await new Promise((r) => setTimeout(r, 50));
      handlerDone = true;
      res.json({ ok: true });
    });
    // supertest connects asynchronously: at this point the app has accepted nothing yet, which is
    // all a server-side tracker can see. A timed-out body's burst of requests is in this state.
    void guard.request(app).get('/slow').then(() => {}, () => {});
    await guard.settle();
    expect(handlerDone).toBe(true);
  });

  it('settle(maxMs) gives up on a request that never ends: names the stuck records and does not block the next settle()', async () => {
    const app = express();
    const guard = trackInflight(app);
    let started!: () => void;
    const handlerStarted = new Promise<void>((r) => (started = r));
    app.get('/never', () => started()); // never answers
    void guard.request(app).get('/never').then(() => {}, () => {});
    await handlerStarted;
    await expect(guard.settle(100)).rejects.toThrow(/request\(s\).*still in flight/);
    await guard.settle(100); // the stuck request was dropped: one hung case costs one case
  }, 5000);

  it('settle() with nothing in flight resolves at once', async () => {
    const guard = trackInflight(express());
    await guard.settle();
  });
});

describe('settleTogether', () => {
  it('awaits a pending case body before rethrowing a hung request, so the body cannot leak into the next case', async () => {
    const app = express();
    const guard = trackInflight(app);
    let started!: () => void;
    const handlerStarted = new Promise<void>((r) => (started = r));
    app.get('/never', () => started()); // never answers
    void guard.request(app).get('/never').then(() => {}, () => {});
    await handlerStarted;
    let bodyDone = false;
    const body = new Promise<void>((r) =>
      setTimeout(() => {
        bodyDone = true;
        r();
      }, 150),
    );
    // settle gives up at 50 ms; the body is still running then. The sequential form
    // (`await settle(); await body`) would reject here with bodyDone still false.
    await expect(settleTogether(guard.settle(50), body)).rejects.toThrow(/still in flight/);
    expect(bodyDone).toBe(true);
  }, 5000);

  it('resolves when every settler resolves', async () => {
    await settleTogether(Promise.resolve(), Promise.resolve(1));
  });
});

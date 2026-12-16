/* #5988 — a timed-out vitest case keeps its body running (vitest aborts `context.signal`
   but cannot stop the code), so its requests and its next rounds land in the NEXT case.
   These pin the two halves of the guard: `roundsUntilAborted` stops a round loop at the
   next boundary, and `trackInflight(...).settle()` waits out requests already sent. */
import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { roundsUntilAborted, trackInflight } from './inflight-requests.js';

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

  it('settle() with nothing in flight resolves at once', async () => {
    const guard = trackInflight(express());
    await guard.settle();
  });
});

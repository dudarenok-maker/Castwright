/* Shared by the linear-time timing tests (#5875). Best of up to 3 attempts, stopping at the
   first one under `budget`: a stalled first run (cold module/JIT, a busy runner) cannot flip
   a linear pass, a healthy case costs one attempt, and a quadratic one takes seconds on every
   attempt, so its best is still seconds. `run` may be sync or async; each attempt is awaited. */
export async function bestMs(run: () => unknown, budget: number): Promise<number> {
  let best = Infinity;
  for (let i = 0; i < 3 && best >= budget; i++) {
    const t0 = performance.now();
    await run();
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}

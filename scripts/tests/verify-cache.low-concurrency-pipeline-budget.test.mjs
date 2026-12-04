// Behavioural runPipeline pipeline-budget-under-LOW_CONCURRENCY test
// (Castwright#3361). Its own file: it runs two real hanging steps.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runHangingStepAppliedBudgetMs,
} from './verify-cache-test-support.mjs';


test('runPipeline: the pipeline budget is not widened under LOW_CONCURRENCY (Castwright#3361, behavioural)', async () => {
  // Pipeline deadline is the binding constraint in both runs: the step's own
  // budget (10 min, x2 under throttle) dwarfs the run floor, so the step is
  // clamped to the deadline and the timer runPipeline arms for it is what is
  // left of the pipeline budget. The budgets are read from that timer, not timed
  // on the wall clock (#4983). Correct code: both are at most the flat
  // FLOOR_MS (less whatever startup already used). A 2x widening of the pipeline
  // budget under throttle: throttled ~ 2 * FLOOR_MS.
  const FLOOR_MS = 10000;
  const env = {
    CASTWRIGHT_RUN_TIMEOUT_MIN: String(FLOOR_MS / 60000),
    CASTWRIGHT_STEP_TIMEOUT_MIN: '10',
  };
  const throttledMs = await runHangingStepAppliedBudgetMs({ ...env, LOW_CONCURRENCY: '1' });
  // An explicit '0' so an inherited LOW_CONCURRENCY=1 cannot throttle the control.
  const controlMs = await runHangingStepAppliedBudgetMs({ ...env, LOW_CONCURRENCY: '0' });
  const applied = `(applied step budget: throttled ${throttledMs}ms, control ${controlMs}ms)`;
  // The control ceiling stops a never-clamped control (the 10 min step budget) from passing vacuously.
  assert.ok(
    controlMs > 0 && controlMs <= FLOOR_MS,
    `control run must be clamped to the flat ${FLOOR_MS}ms run floor ${applied}`,
  );
  assert.ok(
    throttledMs > 0 && throttledMs <= FLOOR_MS,
    `pipeline budget must not widen under throttle ${applied}`,
  );
});

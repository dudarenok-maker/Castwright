// Behavioural runPipeline per-step-budget-widened-under-LOW_CONCURRENCY test
// (Castwright#3361). Its own file: it runs two real hanging steps.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runHangingStepAppliedBudgetMs,
} from './verify-cache-test-support.mjs';


test('runPipeline: the per-step budget IS widened under LOW_CONCURRENCY for a vitest-backed step (Castwright#3361, behavioural)', async () => {
  // Mirror image: the run budget is huge, the step floor small, so the step's
  // own budget binds. Correct code: throttled ~ 2x control (diff ~ +FLOOR_MS).
  // stepContentionMultiplier forced to 1: diff ~ 0. The budgets are read from
  // the timer runPipeline arms, not timed on the wall clock (#4983).
  const FLOOR_MS = 10000;
  const env = {
    CASTWRIGHT_RUN_TIMEOUT_MIN: '10',
    CASTWRIGHT_STEP_TIMEOUT_MIN: String(FLOOR_MS / 60000),
  };
  const throttledMs = await runHangingStepAppliedBudgetMs({ ...env, LOW_CONCURRENCY: '1' });
  // An explicit '0' so an inherited LOW_CONCURRENCY=1 cannot throttle the control.
  const controlMs = await runHangingStepAppliedBudgetMs({ ...env, LOW_CONCURRENCY: '0' });
  assert.ok(
    controlMs > FLOOR_MS / 2 && controlMs <= FLOOR_MS,
    `control run must get the ${FLOOR_MS}ms step floor, got ${controlMs}ms`,
  );
  assert.ok(
    throttledMs - controlMs >= FLOOR_MS / 2,
    `step budget must widen under throttle: throttled got ${throttledMs}ms vs control ${controlMs}ms`,
  );
});

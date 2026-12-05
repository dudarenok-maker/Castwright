// The CLA workflow is comment-driven (#5233). Its condition must sit on the
// job, not the step, so a runner starts only for `recheck` or the sign
// sentence on a PR, not for every comment in the repo.

import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readNormalized } from '../lib/read-normalized.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const claYml = resolve(repoRoot, '.github', 'workflows', 'cla.yml');

// Non-comment lines only, so the header comment can describe the condition.
const lines = readNormalized(claYml)
  .split('\n')
  .map((line) => line.replace(/#.*$/, ''));

test('cla.yml has a job named cla (anti-vacuity)', () => {
  assert.ok(lines.some((l) => /^ {2}cla:\s*$/.test(l)), 'no `cla:` job found');
});

test('the cla job carries the comment condition at job level', () => {
  const jobLines = lines.filter((l) => /^ {4}if:/.test(l));
  assert.equal(jobLines.length, 1, 'expected one job-level `if:` (4 spaces)');
  const cond = jobLines[0].replace(/^ {4}if:\s*/, '').trim();
  assert.equal(
    cond,
    "github.event.issue.pull_request && (github.event.comment.body == 'recheck' || github.event.comment.body == 'I have read the CLA Document and I hereby sign the CLA')",
  );
});

test('no step-level if: remains on the action step', () => {
  const stepLevel = lines.filter((l) => /^ {8}if:/.test(l));
  assert.deepEqual(stepLevel, [], 'step-level `if:` found; gate the job instead');
});

// GitHub blocks the `pull_request_target` trigger on public repos by default
// (enforced 2026-12-02), so a workflow that uses it fails at startup on every
// PR event (#5233). Fail the build if one comes back.

import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';
import { readNormalized } from '../lib/read-normalized.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflowsDir = resolve(repoRoot, '.github', 'workflows');
const files = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f));

// Non-comment lines only, so an explanatory comment naming the trigger is fine.
function codeLines(source) {
  return source.split('\n').map((line) => line.replace(/#.*$/, ''));
}

test('at least one workflow file was scanned (anti-vacuity)', () => {
  assert.ok(files.length > 0, `no *.yml/*.yaml found in ${workflowsDir}`);
});

for (const file of files) {
  test(`${file} does not use the pull_request_target trigger`, () => {
    const lines = codeLines(readNormalized(join(workflowsDir, file)));
    const hits = lines.filter((l) => /\bpull_request_target\b/.test(l));
    assert.deepEqual(hits, [], `${file} uses pull_request_target (blocked by default on public repos, #5233)`);
  });
}

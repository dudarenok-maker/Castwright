// Guards the decision release.yml's `docker-image` job takes before it moves the
// `latest` image tag (#433, plan 307 task 12).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isHighestRelease } from '../release-is-latest.mjs';

const RELEASED = ['v1.18.0', 'v1.17.0', 'v1.9.0'];

test('the highest released version moves latest', () => {
  assert.equal(isHighestRelease('v1.18.0', RELEASED), true);
});

test('a patch of an older line does not', () => {
  assert.equal(isHighestRelease('v1.17.1', [...RELEASED, 'v1.17.1']), false);
});

test('versions compare as numbers, part by part', () => {
  assert.equal(isHighestRelease('v1.9.0', ['v1.9.0', 'v1.10.0']), false);
  assert.equal(isHighestRelease('v1.10.0', ['v1.9.0', 'v1.10.0']), true);
  assert.equal(isHighestRelease('v2.0.0', ['v2.0.0', 'v1.99.99']), true);
  assert.equal(isHighestRelease('v1.2.3', ['v1.2.3', 'v1.2.10']), false);
});

test('a pre-release never moves latest, and never holds it back', () => {
  assert.equal(isHighestRelease('v1.19.0-rc.1', [...RELEASED, 'v1.19.0-rc.1']), false);
  assert.equal(isHighestRelease('v1.18.0', [...RELEASED, 'v1.19.0-rc.1']), true);
});

test('a tag that is not among the releases does not move latest', () => {
  assert.equal(isHighestRelease('v1.19.0', RELEASED), false);
  assert.equal(isHighestRelease('v1.19.0', []), false);
});

test('the CLI reads one release tag per line and prints true or false', () => {
  const cli = fileURLToPath(new URL('../release-is-latest.mjs', import.meta.url));
  const run = (tag, input) =>
    spawnSync(process.execPath, [cli, tag], { input, encoding: 'utf8', windowsHide: true });
  const newest = run('v1.18.0', 'v1.18.0\r\nv1.17.0\r\n');
  assert.equal(newest.status, 0, newest.stderr);
  assert.equal(newest.stdout.trim(), 'true');
  assert.equal(run('v1.17.0', 'v1.18.0\nv1.17.0\n').stdout.trim(), 'false');
  assert.equal(run('', 'v1.18.0\n').status, 2);
});

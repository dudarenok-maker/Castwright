// #5772 / #5784 — findInstallRoot: the versioned-install layout probe shared by
// stop-app.mjs and node-runtime-guard.mjs.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findInstallRoot } from '../lib/install-root.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'install-root-'));
after(() => rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

function layout(name, parent, withLaunch) {
  const install = join(TMP, name);
  const release = join(install, parent, 'v1.0.0');
  mkdirSync(release, { recursive: true });
  if (withLaunch) writeFileSync(join(install, 'launch.mjs'), '');
  return { install, release };
}

test('a releases/vX folder under an install with launch.mjs returns the install root', () => {
  const { install, release } = layout('a', 'releases', true);
  assert.equal(findInstallRoot(release), install);
});

test('the same layout without launch.mjs returns null', () => {
  const { release } = layout('b', 'releases', false);
  assert.equal(findInstallRoot(release), null);
});

test('a parent not named releases returns null even with launch.mjs', () => {
  const { release } = layout('c', 'versions', true);
  assert.equal(findInstallRoot(release), null);
});

test('a plain checkout path returns null', () => {
  const checkout = join(TMP, 'd', 'Audiobook-Generator');
  mkdirSync(checkout, { recursive: true });
  assert.equal(findInstallRoot(checkout), null);
});

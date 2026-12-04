#!/usr/bin/env node
// scripts/check-home-path.mjs
//
// CI guard (#4915): fail on any real Windows/macOS/Linux home path (an account
// name that is not an obvious placeholder) in docs/**, the sidecar README, or
// the mock layer. The same scan also runs as src/mocks/no-real-home-path.test.ts,
// but that test reads these files at runtime, so vitest's `--changed` selection
// never picks it up for a docs-only or handlers-only diff; this step runs on
// every PR (unconditional, no scope gate) so a real path cannot merge green.
// The matcher and file sets live in scripts/lib/home-path.mjs, shared with the test.
//
// Usage:
//   node scripts/check-home-path.mjs      # scan the repo at the cwd
//
// Exits 0 if clean; exits 1 and names each offending file otherwise. The
// account name itself is never printed, only its length.

import { scanDocs, scanMockLayer } from './lib/home-path.mjs';
import { isDirectlyInvoked } from './lib/is-main-module.mjs';

if (isDirectlyInvoked(import.meta.url)) {
  const root = process.cwd();
  const offenders = [...scanDocs(root), ...scanMockLayer(root)];
  if (offenders.length === 0) {
    process.stdout.write('check-home-path: OK — no real home paths in docs/ or the mock layer.\n');
    process.exitCode = 0;
  } else {
    process.stdout.write('check-home-path: FAIL — real home paths:\n');
    for (const o of offenders) process.stdout.write(`  ${o}\n`);
    process.stdout.write('Fix: replace the account name with a placeholder such as <you> or `you`.\n');
    process.exitCode = 1;
  }
}

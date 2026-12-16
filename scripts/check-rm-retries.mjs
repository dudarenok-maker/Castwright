#!/usr/bin/env node
// scripts/check-rm-retries.mjs (#5975)
//
// Fails when a test file, e2e spec or test helper does a recursive directory
// delete (`rmSync` / `rm` / `rmdirSync` / `rmdir` with `recursive`) without
// `maxRetries`. On Windows a bare one flakes with EBUSY / EPERM / ENOTEMPTY
// when a process briefly holds a file. Fix: add `maxRetries: 5, retryDelay: 100`.
//
// Usage: node scripts/check-rm-retries.mjs [repoRoot]
//
// Scan scope, shape, and blind spots: scripts/lib/rm-retries-scan.mjs and
// scripts/tests/rm-retries-guard.test.mjs (which covers the scanner itself).

import { resolve } from 'node:path';
import { scanRepo } from './lib/rm-retries-scan.mjs';
import { isDirectlyInvoked } from './lib/is-main-module.mjs';

if (isDirectlyInvoked(import.meta.url)) {
  const root = resolve(process.argv[2] ?? process.cwd());
  const { fileCount, offenders } = await scanRepo(root);
  if (fileCount === 0) {
    process.stderr.write(`check-rm-retries: no files matched under ${root} - a scan glob broke.\n`);
    process.exit(1);
  }
  if (offenders.length === 0) {
    process.stdout.write(`check-rm-retries: OK - ${fileCount} files, no recursive delete without maxRetries.\n`);
    process.exit(0);
  }
  process.stderr.write('check-rm-retries: FAIL - recursive delete without maxRetries (flakes on Windows, #5975):\n\n');
  for (const o of offenders) process.stderr.write(`  ${o}\n`);
  process.stderr.write('\nFix: add `maxRetries: 5, retryDelay: 100` to the options.\n');
  process.exit(1);
}

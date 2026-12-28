#!/usr/bin/env node
/* #433 (plan 307 task 12) — may this release move the `latest` image tag? Only
   the highest released version may, so a patch of an older line cannot move it
   back. Used by release.yml's `docker-image` job:

     node scripts/release-is-latest.mjs <tag>   (release tag names on stdin)

   Prints `true` or `false`. */
import { readFileSync } from 'node:fs';
import { isDirectlyInvoked } from './lib/is-main-module.mjs';

/** `vX.Y.Z` as three numbers, or null: a pre-release or any other tag. */
function version(tag) {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return m ? m.slice(1).map(Number) : null;
}

const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** A tag that is not among the releases is a sign the list is wrong: false. */
export function isHighestRelease(tag, released) {
  const mine = version(tag);
  if (!mine || !released.includes(tag)) return false;
  return released.every((other) => {
    const theirs = version(other);
    return !theirs || compare(mine, theirs) >= 0;
  });
}

if (isDirectlyInvoked(import.meta.url)) {
  const tag = process.argv[2];
  if (!tag) {
    process.stderr.write('usage: release-is-latest.mjs <tag>  (release tags on stdin)\n');
    process.exit(2);
  }
  const released = readFileSync(0, 'utf8').split(/\s+/).filter(Boolean);
  process.stdout.write(`${isHighestRelease(tag, released)}\n`);
}

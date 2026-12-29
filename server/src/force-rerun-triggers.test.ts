/* Regression coverage for the two independent ways these configs'
   `forceRerunTriggers` have silently matched nothing:

   ops-30/#1848 — vitest's documented default entry for config files (a
   brace-alternation with a wildcarded extension, followed by a trailing
   wildcard suffix) matches NOTHING under picomatch 4: a wildcard inside a
   path segment kills the trailing-wildcard-suffix-also-matches-the-file
   behaviour. verify.yml runs BOTH server/vitest.config.ts and
   server/vitest.config.slow.ts with `--changed`; the main config re-listed
   the dead copy of vitest's defaults, and the slow config set no override at
   all, so it fell back to vitest's own broken default.

   ops-33/#1868 — picomatch's `**` refuses to cross a dot-prefixed path
   segment unless `{ dot: true }` is passed, and vitest passes no options
   when it builds these matchers. Claude-Code-harness worktrees live under
   `.claude/worktrees/…`, so every entry matched nothing whenever the suite
   ran from one.

   Either way the consequence is the same and it reads as success: a
   config-only diff selects zero tests, exits 0, and merges unexercised.

   This imports the REAL forceRerunTriggers array from each config module
   (not a re-declared copy) and checks it against every file that config
   documents as needing full-rerun coverage, at three checkout shapes. A
   regression to either broken glob, or a covered file going missing, fails
   this test. */
import { describe, it, expect } from 'vitest';
import picomatch from 'picomatch';
import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { COQUI_RESIDENCY_POLICY_GUARD_SCAN_GLOBS } from './tts/coqui-residency-policy.guard-targets.js';
import { STATE_LANGUAGE_GUARD_SCAN_GLOB } from './workspace/state-language.guard-targets.js';
import { SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS } from './spawn-windows-hide.guard-targets.js';
import { CAST_LOCK_GUARD_SCAN_GLOB } from './workspace/cast-lock.guard-targets.js';
import { ENGINE_LANGUAGE_COVERAGE_GUARD_SCAN_GLOB } from './tts/engine-language-coverage.guard-targets.js';
import { PARSER_VERSION_GUARD_SCAN_GLOB } from './parsers/version.guard-targets.js';

const SERVER_ROOT = resolve(__dirname, '..');
const REPO_ROOT = resolve(SERVER_ROOT, '..');

type ViteConfigModule = { default: { test?: { forceRerunTriggers?: string[] } } };

/* server/vitest.config.ts and vitest.config.slow.ts live OUTSIDE server's
   rootDir (server/src), so `tsc -p .` (server typecheck) rejects a STATIC
   import of them ("File is not under rootDir"). A dynamic import with a
   runtime-computed specifier isn't statically resolved by TS, so it can't
   pull the file into the rootDir-checked program. */
async function loadForceRerunTriggers(configAbsPath: string): Promise<string[]> {
  const mod = (await import(pathToFileURL(configAbsPath).href)) as ViteConfigModule;
  return mod.default.test?.forceRerunTriggers ?? [];
}

const mainTriggers = await loadForceRerunTriggers(resolve(SERVER_ROOT, 'vitest.config.ts'));
const slowTriggers = await loadForceRerunTriggers(resolve(SERVER_ROOT, 'vitest.config.slow.ts'));

function matchesTrigger(triggers: string[], absPath: string): boolean {
  return triggers.some((pattern) => picomatch(pattern)(absPath));
}

/* Vitest normalises to forward slashes (it resolves through `pathe`) before
   consulting these patterns, but node's `path.resolve` does not. Without
   this, the real-checkout assertion below would fail on Windows for reasons
   that have nothing to do with the patterns. */
const toPosix = (p: string): string => p.replace(/\\/g, '/');

/* Every covered file is asserted at all three shapes.

   The dot-prefixed shape is the ops-33 pin, and it is REQUIRED even though
   CI never runs from such a path: without it, dropping the dot-tolerant half
   of a trigger would pass CI unnoticed and break only on developer machines
   — which is precisely how #1868 survived as long as it did.

   The real on-disk shape proves the mechanism works where this suite is
   actually executing, not merely in the abstract. Before #1868 was fixed
   that assertion could not be made at all: this suite runs from
   `.claude/worktrees/…` often enough that it would have failed for reasons
   unrelated to the patterns. */
const ROOT_SHAPES = [
  { shape: 'a clean checkout', root: '/repo' },
  { shape: 'a dot-prefixed checkout', root: '/repo/.claude/worktrees/wt' },
  { shape: 'this checkout', root: toPosix(REPO_ROOT) },
];

/* Confirms `relFromBase` (relative to `base`) names a real file, then builds
   the absolute path to check under the given synthetic/real repo root.

   The composed path reflects `base`'s real nesting under the repo — finding
   11 of the ops-30 review: this used to return `/repo/${relFromBase}`
   regardless of `base`, so "server package.json" actually asserted against
   `/repo/package.json`, not `/repo/server/package.json`. Every trigger
   starts with a leading globstar segment, so nested paths match in reality
   either way, which is why the bug never failed a test — but the test wasn't
   proving what its own label claimed.

   The nesting is derived rather than compared against SERVER_ROOT: an
   identity check re-introduces exactly that bug the moment a third base is
   added (it would silently fall through to the repo-root branch). */
function absPathUnder(root: string, base: string, relFromBase: string): string {
  expect(existsSync(resolve(base, relFromBase))).toBe(true);
  return [root, toPosix(relative(REPO_ROOT, base)), relFromBase].filter(Boolean).join('/');
}

const MAIN_COVERED = [
  { rel: 'package.json', file: 'server package.json', base: SERVER_ROOT },
  { rel: 'vitest.config.ts', file: 'this config file', base: SERVER_ROOT },
  /* The slow config is NOT matched by the `{vitest,vite}.config.ts` brace —
     it needs its own trigger, and this suite is where its guard lives. */
  { rel: 'vitest.config.slow.ts', file: 'the slow-tier config', base: SERVER_ROOT },
  /* Pins the `vite` half of the brace. Without a case for it, narrowing the
     trigger to `vitest.config.ts` would leave every assertion green while
     silently dropping coverage for the vite build config. Also one of the
     concrete root files SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS[5] names
     (#3085) — its coverage here doubles as that guard's file-coverage case. */
  { rel: 'vite.config.ts', file: 'the vite build config', base: REPO_ROOT },
  { rel: 'openapi.yaml', file: 'the API contract', base: REPO_ROOT },
  /* #2567 review round 3, re-derived from SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS
     (#3085): spawn-windows-hide.test.ts (this suite) reads these trees as
     TEXT at RUNTIME to scan for a missing windowsHide — no module-graph
     edge, so a diff confined to any of them selected zero tests under
     `vitest run --changed` before these triggers existed. Each `rel` below
     is DERIVED from the guard's own declared scope, not a second hand-typed
     literal that happens to agree with it today. */
  {
    rel: SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS[1].replace(/\*\*$/, 'verify-cache.mjs'),
    file: 'an arbitrary scripts/** file (SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS)',
    base: REPO_ROOT,
  },
  {
    rel: SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS[2].replace(/\*\*$/, 'install-ort.mjs'),
    file: 'a server/tts-sidecar/scripts/** file (via the scripts/** trigger; SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS)',
    base: REPO_ROOT,
  },
  {
    rel: SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS[3].replace(/\*\*$/, 'resolve-release.js'),
    file: 'a pinokio-scripts/** file (SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS)',
    base: REPO_ROOT,
  },
  {
    rel: SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS[4],
    file: 'the e2e Playwright teardown (SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS)',
    base: REPO_ROOT,
  },
  {
    rel: SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS[7].replace(/\*\*$/, 'paragraph-degradation-scan.mts'),
    file: 'a server/scripts/** file (via the scripts/** trigger; SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS)',
    base: REPO_ROOT,
  },
  {
    rel: SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS[6],
    file: 'the versioned-dir launcher (SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS)',
    base: REPO_ROOT,
  },
  /* #2588 pass-2 review: venv-migration.test.ts (this suite) reads BOTH of these
     at RUNTIME — .gitattributes to assert the requirements/*.txt LF pin rule is
     declared, the requirements files themselves to assert the pin materialised
     and to hash reqHash oracles against. No module-graph edge to either. */
  { rel: '.gitattributes', file: 'the git line-ending/binary pin rules', base: REPO_ROOT },
  {
    rel: 'server/tts-sidecar/requirements/base.txt',
    file: 'a server/tts-sidecar/requirements/** file',
    base: REPO_ROOT,
  },
  /* #1932 (side-18) — coqui-residency-policy.guard.test.ts reads these three
     files at RUNTIME to catch cross-reference rot across the two eviction
     mechanisms and their policy doc. The sidecar main.py and docs file have no
     module-graph edges (same #1847 runtime-read trap); synthesise-chapter.ts
     IS importable but is included here for consistency with the guard's uniform
     readFileSync approach rather than being split into two separate tracking
     mechanisms. Each `rel` below is DERIVED from
     COQUI_RESIDENCY_POLICY_GUARD_SCAN_GLOBS (#3085, #3151 follow-up), the
     same constant the guard itself declares, not a second hand-typed literal
     that happens to agree with it today. */
  {
    rel: COQUI_RESIDENCY_POLICY_GUARD_SCAN_GLOBS[0],
    file: 'the Node Coqui eviction mechanism (COQUI_RESIDENCY_POLICY_GUARD_SCAN_GLOBS)',
    base: REPO_ROOT,
  },
  {
    rel: COQUI_RESIDENCY_POLICY_GUARD_SCAN_GLOBS[1],
    file: 'the sidecar Coqui eviction mechanism (COQUI_RESIDENCY_POLICY_GUARD_SCAN_GLOBS)',
    base: REPO_ROOT,
  },
  {
    rel: COQUI_RESIDENCY_POLICY_GUARD_SCAN_GLOBS[2],
    file: 'the Coqui residency policy doc (COQUI_RESIDENCY_POLICY_GUARD_SCAN_GLOBS)',
    base: REPO_ROOT,
  },
  /* #3059 — engine-language-coverage.guard.test.ts's third assertion reads
     generation.ts at RUNTIME (readFileSync + a TypeScript parse) to scan for
     the resolveEligibleEngines(...) call site; the same #1847 runtime-read
     trap as the entries above, since the guard scans the file's source text
     rather than importing it. The rel path below is DERIVED from
     ENGINE_LANGUAGE_COVERAGE_GUARD_SCAN_GLOB (#3085), the same constant the
     guard itself declares, not a second hand-typed literal that happens to
     agree with it today. */
  {
    rel: ENGINE_LANGUAGE_COVERAGE_GUARD_SCAN_GLOB,
    file: 'the generation route (resolveEligibleEngines call site)',
    base: REPO_ROOT,
  },
  /* version.guard.test.ts (#3837, M17): reads this file's source text at
     RUNTIME for a real checkParseHintsPairing( call - the same #1847
     runtime-read trap. The rel path is DERIVED from
     PARSER_VERSION_GUARD_SCAN_GLOB, the constant the guard itself imports. */
  {
    rel: PARSER_VERSION_GUARD_SCAN_GLOB,
    file: 'the book-state route (parser-version tripwire scan target)',
    base: REPO_ROOT,
  },
  /* cast-lock.guard.test.ts (#3085): a tree-wide scanner — collectSourceFiles
     (SRC_ROOT) reads every non-test .ts file under server/src/** at RUNTIME,
     no module-graph edge to any of them. The rel path below is DERIVED from
     CAST_LOCK_GUARD_SCAN_GLOB (the same constant the guard itself imports),
     not a second hand-typed literal that happens to agree with it today —
     so this assertion and the guard's declared scope can never
     independently drift. Same underlying glob text as
     STATE_LANGUAGE_GUARD_SCAN_GLOB below (both guards' real scope IS the
     whole server/src/** tree), sourced from cast-lock's own constant so the
     two guards' declarations are verified independently. */
  {
    rel: CAST_LOCK_GUARD_SCAN_GLOB.replace(/\*\*$/, 'index.ts'),
    file: 'a file under the cast-lock guard scan scope (CAST_LOCK_GUARD_SCAN_GLOB)',
    base: REPO_ROOT,
  },
  /* #3139/#3146: registry-knob-read.guard.test.ts reads this file's source
     text at RUNTIME to verify its DECLARED_DYNAMIC_READERS claim — the same
     #1847 runtime-read trap as the entries above. */
  { rel: 'src/tts/segment-asr-qa.ts', file: 'the per-language maxWer dynamic-reader lookup', base: SERVER_ROOT },
  /* state-language.guard.test.ts (#3085): a tree-wide scanner —
     collectSourceFiles(SRC_ROOT) reads every non-test .ts file under
     server/src/** at RUNTIME, no module-graph edge to any of them. The rel
     path below is DERIVED from STATE_LANGUAGE_GUARD_SCAN_GLOB (the same
     constant the guard itself imports), not a second hand-typed literal that
     happens to agree with it today — so this assertion and the guard's
     declared scope can never independently drift. */
  {
    rel: STATE_LANGUAGE_GUARD_SCAN_GLOB.replace(/\*\*$/, 'index.ts'),
    file: 'a file under the state-language guard scan scope (STATE_LANGUAGE_GUARD_SCAN_GLOB)',
    base: REPO_ROOT,
  },
  /* #6708: analysis-cache-rebuild.test.ts loads the Generate view's stale check at
     RUNTIME by a computed path, and it in turn imports audio-tags.ts. */
  { rel: 'src/lib/stale-chapters.ts', file: 'the Generate view stale check', base: REPO_ROOT },
  { rel: 'src/lib/audio-tags.ts', file: 'the frontend tag stripper the stale check uses', base: REPO_ROOT },
];

const SLOW_COVERED = [
  { rel: 'package.json', file: 'server package.json', base: SERVER_ROOT },
  { rel: 'vitest.config.slow.ts', file: 'this config file', base: SERVER_ROOT },
];

/* Real files that must NOT match. More than one shape, so widening a dead
   trigger to something like `**` + a suffix glob is caught rather than only
   the crudest `**`. */
const NOT_COVERED = [
  { rel: 'tsconfig.json', file: 'a JSON file that is not a manifest', base: REPO_ROOT },
  { rel: 'apps/android/pubspec.yaml', file: 'a YAML file that is not the contract', base: REPO_ROOT },
];

/* The slow config's triggers are untouched by #3085, so an ordinary server
   source file is still a valid not-covered case there. */
const SLOW_NOT_COVERED = [
  ...NOT_COVERED,
  { rel: 'src/index.ts', file: 'an ordinary server source file', base: SERVER_ROOT },
  /* #6708: only a main-suite test loads these two, so the slow tier needs no trigger. */
  { rel: 'src/lib/stale-chapters.ts', file: 'the Generate view stale check', base: REPO_ROOT },
  { rel: 'src/lib/audio-tags.ts', file: 'the frontend tag stripper', base: REPO_ROOT },
];

/* #3085: state-language.guard.test.ts's new trigger deliberately covers the
   whole server/src/** tree, so "an ordinary server source file" is no longer
   a valid not-covered case for the MAIN config — matching it is the point.
   Swap in files outside every guard's declared scope instead — one for each
   major extension type (non-source, source-extension) so widening a trigger
   to a broad glob (e.g. ** + any-extension) is caught rather than only the
   crudest widening. */
const MAIN_NOT_COVERED = [
  ...NOT_COVERED,
  { rel: 'CONTRIBUTING.md', file: 'an ordinary repo file outside every guard scope', base: REPO_ROOT },
  { rel: 'src/lib/account-defaults.ts', file: 'a frontend source file outside every guard scope', base: REPO_ROOT },
];

const crossProduct = (covered: typeof MAIN_COVERED) =>
  covered.flatMap((entry) => ROOT_SHAPES.map((rootShape) => ({ ...entry, ...rootShape })));

describe('server/vitest.config.ts forceRerunTriggers', () => {
  it.each(crossProduct(MAIN_COVERED))(
    'covers $file from $shape so a config-only diff still forces a full --changed run',
    ({ rel, base, root }) => {
      expect(matchesTrigger(mainTriggers, absPathUnder(root, base, rel))).toBe(true);
    },
  );

  /* #3085/#3151 follow-up: the file-coverage case above only proves the
     CURRENT scope is covered. This assertion checks the trigger array contains
     the EXACT brace-glob built from each imported constant, so narrowing OR
     widening the constant without updating vitest.config.ts's literal entry
     to match is caught either way — a drift in either direction fails this test. */
  it.each(COQUI_RESIDENCY_POLICY_GUARD_SCAN_GLOBS)(
    'main forceRerunTriggers has the exact entry derived from COQUI_RESIDENCY_POLICY_GUARD_SCAN_GLOBS entry %s (#3085, #3151 follow-up)',
    (glob) => {
      const expected = `{**/${glob},**/.*/**/${glob}}`;
      expect(mainTriggers).toContain(expected);
    },
  );

  /* #3085: the file-coverage case above only proves the CURRENT scope is
     covered — narrowing STATE_LANGUAGE_GUARD_SCAN_GLOB to a subtree (e.g.
     'server/src/tts/**') would still pass it, because a narrower scope is
     still a subset of the real (unchanged) trigger below. This assertion
     checks the trigger array contains the EXACT brace-glob built from the
     imported constant, so narrowing OR widening the constant without
     updating vitest.config.ts's literal entry to match is caught either way. */
  it('main forceRerunTriggers has the exact entry derived from STATE_LANGUAGE_GUARD_SCAN_GLOB (#3085)', () => {
    const expected = `{**/${STATE_LANGUAGE_GUARD_SCAN_GLOB},**/.*/**/${STATE_LANGUAGE_GUARD_SCAN_GLOB}}`;
    expect(mainTriggers).toContain(expected);
  });

  /* Same check as above, independently sourced from cast-lock's own
     constant — both guards' real scope happens to be the whole
     server/src/** tree today, and each is verified against
     server/vitest.config.ts on its own terms rather than assuming the two
     can never diverge. */
  it('main forceRerunTriggers has the exact entry derived from CAST_LOCK_GUARD_SCAN_GLOB (#3085)', () => {
    const expected = `{**/${CAST_LOCK_GUARD_SCAN_GLOB},**/.*/**/${CAST_LOCK_GUARD_SCAN_GLOB}}`;
    expect(mainTriggers).toContain(expected);
  });

  it('main forceRerunTriggers has the exact entry derived from ENGINE_LANGUAGE_COVERAGE_GUARD_SCAN_GLOB (#3085)', () => {
    const expected =
      `{**/${ENGINE_LANGUAGE_COVERAGE_GUARD_SCAN_GLOB},` +
      `**/.*/**/${ENGINE_LANGUAGE_COVERAGE_GUARD_SCAN_GLOB}}`;
    expect(mainTriggers).toContain(expected);
  });

  it('main forceRerunTriggers has the exact entry derived from PARSER_VERSION_GUARD_SCAN_GLOB (#3837)', () => {
    const expected =
      `{**/${PARSER_VERSION_GUARD_SCAN_GLOB},` +
      `**/.*/**/${PARSER_VERSION_GUARD_SCAN_GLOB}}`;
    expect(mainTriggers).toContain(expected);
  });

  /* coqui-residency-policy.guard.test.ts (#1932, side-18) reads
     server/src/tts/synthesise-chapter.ts at RUNTIME — the file is importable
     but the guard doesn't import it, it scans its source text for eviction
     policy cross-references, so there is no module-graph edge from the guard
     to this file. The new broad server/src/** trigger added in #3085 now
     covers this file, making the specific entry able to be deleted without
     failing this test suite — but the guard still declares
     synthesise-chapter.ts as its own scope. This exact-entry pin guards against
     the entry being silently deleted on the assumption that the broader trigger
     handles it (it does, today, but the guard's scope is still the specific
     file). */
  it('main forceRerunTriggers has the exact entry for coqui-residency-policy.guard.test.ts synthesise-chapter.ts (#3085)', () => {
    const coquiSynthesiseEntry = '{**/server/src/tts/synthesise-chapter.ts,**/.*/**/server/src/tts/synthesise-chapter.ts}';
    expect(mainTriggers).toContain(coquiSynthesiseEntry);
  });

  /* Only entries 1, 4 and 6 have their OWN literal brace-glob trigger to pin
     exactly (NOTE: don't write the glob text itself, globstar-slash, inline
     in a block comment — see the "don't write the glob text" note in
     server/vitest.config.ts for why that closes the comment early):
       - [0], scope index 0, is the same literal glob
         STATE_LANGUAGE_GUARD_SCAN_GLOB's exact-entry check above already
         pins.
       - [2], the tts-sidecar scripts subtree, has no entry of its own — it
         rides the broader [1] entry (the top-level scripts subtree), which
         matches any path with a 'scripts' segment anywhere (see that
         entry's own comment in server/vitest.config.ts); the file-coverage
         case above already proves that reuse still covers it.
       - [3], the pinokio-scripts lib subtree, similarly rides a broader
         pinokio-scripts entry, not one scoped to its lib subfolder.
       - [5], vite.config.ts, is covered by the vitest/vite config brace, a
         different shape this simple form doesn't match — its own
         MAIN_COVERED entry (the vite build config case) is that guard's
         proof instead. */
  it.each(
    [1, 4, 6].map((i) => SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS[i]),
  )('main forceRerunTriggers has the exact entry derived from SPAWN_WINDOWS_HIDE_GUARD_SCAN_GLOBS entry %s (#3085)', (glob) => {
    const expected = `{**/${glob},**/.*/**/${glob}}`;
    expect(mainTriggers).toContain(expected);
  });

  /* Guards against "fixing" a dead trigger by widening it to something that
     matches everything — that would force a full run on every diff and
     quietly undo the point of --changed. */
  it.each(crossProduct(MAIN_NOT_COVERED))('does not match $file from $shape', ({ rel, base, root }) => {
    expect(matchesTrigger(mainTriggers, absPathUnder(root, base, rel))).toBe(false);
  });
});

describe('server/vitest.config.slow.ts forceRerunTriggers', () => {
  it.each(crossProduct(SLOW_COVERED))(
    'covers $file from $shape so a config-only diff still forces a full --changed run',
    ({ rel, base, root }) => {
      expect(matchesTrigger(slowTriggers, absPathUnder(root, base, rel))).toBe(true);
    },
  );

  it.each(crossProduct(SLOW_NOT_COVERED))('does not match $file from $shape', ({ rel, base, root }) => {
    expect(matchesTrigger(slowTriggers, absPathUnder(root, base, rel))).toBe(false);
  });
});

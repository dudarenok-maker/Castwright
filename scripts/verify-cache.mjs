#!/usr/bin/env node
// Verify-cache runner — replaces the &&-chain in `npm run verify`. Each step
// computes a SHA-256 of its inputs (filtered from `git ls-files`) + lockfile
// hashes + an optional tool fingerprint; matches against `.verify-cache.json`
// to skip steps whose inputs haven't changed since the last green run. See
// docs/features/archive/50-verify-cache.md for the design.

import { createHash } from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowConcurrency } from './test-concurrency.mjs';
import { resolveVenvPython, REPORT_SKIP_ENV, SKIP_EXIT_CODE } from './run-sidecar-tests.mjs';
import { scrubGitEnv } from './git-env.mjs';
import { isDirectlyInvoked } from './lib/is-main-module.mjs';
// Part 3 (#3047) prior art, reused rather than reimplemented: killTree is the
// taskkill /PID <pid> /T /F wrapper (Windows-only, no-op elsewhere) and
// runCensus is the classify+kill sweep. Both are called from the timeout-kill
// path below — see Part 2's design doc section, "Tree-kill on Windows".
import {
  killTree,
  runCensus,
  collectProcessSnapshot,
  ownAncestryPids,
} from './reap-stale-batteries.mjs';
import { pidIsAlive } from './lib/pid-alive.mjs';
import { SCAN_GLOBS } from './lib/rm-retries-scan.mjs';

const SCHEMA_VERSION = 1;
const CACHE_FILENAME = '.verify-cache.json';

// Pipeline ordering — preserve today's `verify` chain exactly.
// Reorder with care; the same order is what shows up in the runner output.
export const STEPS = [
  {
    name: 'lint',
    inputs: {
      globs: ['**/*.{ts,tsx,js,jsx,cjs,mjs}'],
      extraFiles: ['eslint.config.mjs', '.prettierrc', '.prettierignore'],
      includeLockfiles: ['root'],
    },
  },
  {
    name: 'typecheck',
    inputs: {
      globs: ['src/**', 'server/src/**', 'e2e/**/*.ts'],
      /* server/package.json (bare, NOT the lockfile): stepTouchedByDiff's
         includeLockfiles branch below only special-cases the literal
         server/package-lock.json path, so a manual server dependency/types
         edit that hasn't been `npm install`-ed into the lockfile yet
         invalidated NOTHING here (verified against the live module: it
         touched zero steps) — a real local-cache + CI-scope hole, since a
         new/removed server dependency's types can change `tsc`'s output.
         Added as an explicit extraFiles entry (not a stepTouchedByDiff
         lockfile-branch extension) to avoid also making this step hash the
         FULL server lockfile the way `includeLockfiles: ['server']` would. */
      extraFiles: [
        'tsconfig.json',
        'server/tsconfig.json',
        'e2e/tsconfig.json',
        'playwright.config.ts',
        'playwright.marketing.config.ts',
        'scripts/lib/playwright-port.d.mts',
        'vite.config.ts',
        'vitest.config.ts',
        'server/package.json',
        /* server/src imports scripts/lib/{server-owner,node-runtime-guard}.mjs;
           tsc resolves their types from these sibling .d.mts files, which sit
           outside the globs above. (The .mjs bodies are not type-checked: no
           allowJs.) */
        'scripts/lib/server-owner.d.mts',
        'scripts/lib/node-runtime-guard.d.mts',
      ],
      includeLockfiles: ['root', 'server'],
    },
  },
  {
    /* Drift guard: fails if server/.env.example is out of sync with the
       config registry. Cheap — just renders the block and diffs. Placed
       before tests so a divergent registry is caught early. */
    name: 'config:check',
    inputs: {
      globs: ['server/src/config/*.ts'],
      // server/package.json: same gap/fix as `typecheck` above — see that
      // step's comment. Least certain of the five: config:check's own
      // pass/fail doesn't read package.json content, but it's a
      // server-tagged step per the branch owner's explicit ruling.
      extraFiles: [
        'server/.env.example',
        'server/scripts/sync-env-example.ts',
        'server/package.json',
      ],
      includeLockfiles: [],
    },
  },
  {
    /* On-box register consistency: folded in from the separate, path-filtered,
       non-required onbox-register-check.yml workflow (#3138) so the checks run
       as part of the already-required `npm run verify` context instead of a
       job that can never become required itself. Globs mirror that workflow's
       own path filter, plus .github/workflows/verify.yml — the wiring step itself
       — so a diff touching the check's own gate (e.g. changing the `if:` condition
       on the three steps in verify.yml) puts this scope key in scope (#3138).
       Without this, a verify.yml-only diff reports [cached] and the check never
       re-runs on exactly the diff that might break its wiring. */
    name: 'check:onbox-register',
    inputs: {
      globs: [
        // IMPORTANT: These paths must stay in sync with the path constants at
        // scripts/check-onbox-register.mjs around line 1613 (REGISTER and LIVE_VIEW).
        // If these paths change, update both locations.
        'docs/testing/onbox-acceptance-register.md',
        'docs/testing/onbox-acceptance-register-live-view.html',
        'scripts/**/*.mjs',
        '.github/workflows/verify.yml',
      ],
      includeLockfiles: [],
    },
  },
  {
    name: 'test:hooks',
    inputs: {
      /* fixtures/** is an input because ffmpeg-version.test.mjs drives its
         cases from scripts/tests/fixtures/ffmpeg-version-cases.json at RUNTIME
         — no module-graph edge, so without this a fixture-only diff (the
         intended way to add a drift case) would skip the very test it adds.
         Same #1847 trap test:pinokio's comment below documents. */
      globs: [
        /* #2216 review round 3 — widened from *.{mjs,cjs} to match the
           SCANNED_EXTENSIONS both scripts/tests/gh-chokepoint.test.mjs and
           scripts/tests/git-scrub.test.mjs actually scan (.mjs/.cjs/.js/
           .mts/.cts/.ts). This was a real, not just theoretical, gap: four
           .mts files already exist under scripts/ today (audit-audio-asr-
           drift.mts, audit-missing-speakers.mts, audit-stage2-coverage.mts,
           repair-missing-speakers.mts — none currently spawns git/gh, so no
           live miss yet, but a future one would print test:hooks [cached]
           on exactly the diff that introduced it). .js/.ts currently match
           no file under scripts/, so this costs nothing today. */
        'scripts/**/*.{mjs,cjs,js,mts,cts,ts}',
        /* Root *.config.{ts,mts}: clear-stale-vite-lock.test.mjs (#5004)
           discovers and reads every one at RUNTIME (see extraFiles). */
        '*.config.{ts,mts}',
        /* **\/*.{ps1,psm1} is an input because scripts/tests/ps-ascii-scan.test.mjs
           enumerates EVERY tracked PowerShell file with `git ls-files` and
           readFileSync's each at RUNTIME — no module-graph edge, and the set
           deliberately reaches outside scripts/** (server/tts-sidecar/**).
           Without this glob a PowerShell-only diff — precisely the diff shape
           that can reintroduce #3055's 5.1-unparseable module — scores
           step_test_hooks=false through ci-scope.mjs's computeScopes, so
           verify.yml skips the leg, and locally verify-cache.mjs prints
           test:hooks [cached]. Measured on PR #3055 itself: the guard ran
           there ONLY because the PR touches root package.json, which trips
           computeShared. Third spelling of the #1847 trap fixtures/** above
           documents and the #2216 one below it. Repo-wide rather than
           scripts/**-scoped so it tracks the guard's own file set; both
           diffFiles and the hashed fileList come from tracked git output, so
           this can never sweep .venv/node_modules PowerShell. */
        '**/*.{ps1,psm1}',
        'scripts/tests/fixtures/**',
        /* mobile-visual-gate.test.mjs lists these baseline dirs at RUNTIME and
           fails if one is empty. */
        'e2e/linux/responsive/visual.spec.ts/{mobile,tablet}-chrome/*.png',
        /* pinokio-scripts/** is an input because scripts/tests/git-scrub.test.mjs
           (#2216) scans that whole directory for unscrubbed `git` spawns — the
           first hooks test whose scan surface reaches outside scripts/** at
           all. Without this glob, a pinokio-scripts-only diff (e.g. deleting
           `env: scrubGitEnv()` from resolve-release.js's `git checkout` — the
           highest-risk site the guard covers, since it runs on an end user's
           machine with no `cwd` at all) prints test:hooks [cached] locally and
           schedules only test:pinokio in cloud CI (ci-scope.mjs derives both
           from this same STEPS[] entry) — neither of which runs
           git-scrub.test.mjs. Same #1847 trap the entries above already
           document, just for a directory the guard reads rather than a single
           runtime-read file. */
        'pinokio-scripts/**',
        /* .github/workflows/** is an input because this step's own tests
           (verify-cache.test.mjs) assert stepTouchedByDiff against real
           workflow paths, so a workflow-only diff must stay in scope for the
           step that exercises those assertions. Without this, a
           workflow-only diff — precisely the edit that breaks the wiring —
           prints [cached] and the assertion sits stale-green. Same #1847
           trap as fixtures/** above (defect D, #2119 review). */
        '.github/workflows/**',
        /* .github/actions/** is now ALSO a `computeShared` member (ops-21,
           #2152, resolving the "open question" #2146 left here) — the
           composite setup action needs every leg able to catch a soft
           failure in it, not just this one. The glob stays here too, and
           deliberately: `shared` only widens the pre-commit/pre-push scope
           filter — the `scopeShared` guard at the head of `runPipeline`'s
           per-step loop (cited by name, not line, because a bare line
           number is exactly what staled here last time — don't "helpfully"
           add one back); the input-hash cache below that filter runs per
           step regardless of scope. With no step's glob matching, a LOCAL
           actions-only diff would move no step's input hash, so every step
           would print [cached] and the run would gate nothing — `shared`
           alone would quietly re-open the exact hole this glob was added to
           close. Do NOT delete this glob because "shared covers it" — shared
           covers CI; this glob is what makes the local cache notice the
           diff. It is now ALSO scripts/tests/setup-action.test.mjs's input:
           that test `readFileSync`s .github/actions/setup/action.yml at
           RUNTIME, not via a module-graph edge, so without this glob an
           actions-only diff would leave that test stale-green on the very
           file it exists to check — same #1847 trap as fixtures/** above. */
        '.github/actions/**',
        /* .husky/** used to be covered ONLY by verify.yml's `hooks` bash
           matcher, which A2 deletes, and used to be an input to no step —
           this glob is what closed that gap. (Corrected 2026-09, ops-2997:
           a stale copy of "and it is an input to no step" describing the
           pre-fix state survived here after the fix landed — this line
           itself is that input, to this very step.) Without it, a
           .husky-only PR would run zero legs after A2.
           release-manifest.test.mjs's sample-path array includes
           .husky/pre-commit as a literal string fed to a pure classifier —
           it does not read the file from disk (plan review round 2 named
           the wrong file/mechanism; M1, #2146 review). */
        '.husky/**',
        /* .claude/skills/** is an input because review-gate-mechanism.test.mjs
           reads those files as TEXT at RUNTIME. This was three literal paths
           until 2026-08-13; a literal list cannot see a file that does not
           exist yet, so every reference file added later would have needed
           hand-registering here or its diff would print test:hooks [cached]
           and leave the guard stale-green. Same #1847 trap as fixtures/**
           above, with the enumeration failure mode on top. */
        '.claude/skills/**',
        /* .claude/agents/** is an input for the same reason .claude/skills/**
           is: review-gate-mechanism.test.mjs reads the six role definitions as
           TEXT at RUNTIME to check them against model-routing's role table.
           Without this glob a definitions-only diff — flipping an `effort:`
           value being the obvious one — prints test:hooks [cached] and runs
           the guard on nothing, locally AND in cloud CI (ci-scope.mjs derives
           from this same STEPS[]). The guard would certify the value it just
           stopped checking. Same #1847 trap as fixtures/** above. */
        '.claude/agents/**',
        /* docs/testing/** is an input because review-gate-mechanism.test.mjs's
           linkScanSet() now reads every .md file under this directory as TEXT
           at RUNTIME, alongside CLAUDE.md/CONTRIBUTING.md/.claude/skills/**
           above. Without this glob, a docs/testing/**-only diff — exactly the
           shape that adds or breaks a link the scan exists to catch — prints
           test:hooks [cached] and leaves the guard stale-green. Same #1847
           trap as .claude/skills/** above. */
        'docs/testing/**',
        /* docs/features/** is an input because check-register-row-citations.mjs's
           scannedFiles() reads every .md file under this directory at RUNTIME
           (via git ls-files) to resolve register-row citations. Without this
           glob, a docs/features/**-only diff — exactly the shape that could add
           or break a citation — prints test:hooks [cached] and leaves the
           citation checker stale-green. Same #1847 trap as docs/testing/** above. */
        'docs/features/**',
        /* The Docker files (ops-2, #433): docker-files.test.mjs reads each as
           TEXT at RUNTIME. Without these, a diff that opens a published port to
           the network would not run the test that forbids it. */
        'Dockerfile',
        '.dockerignore',
        'docker-compose*.yml',
        'docker/**',
        /* docker-files.test.mjs compares docker/constraints.txt with the Qwen pin
           in these files, read as TEXT at RUNTIME (#1228). */
        'server/tts-sidecar/requirements/**',
        'server/tts-sidecar/python-tag.txt',
        /* python-version-text.test.mjs (#433) reads both as TEXT at RUNTIME. */
        'server/tts-sidecar/start.sh',
        'src/components/venv-bootstrap.tsx',
        /* install-docs-address.test.mjs (#433) reads both install guides as TEXT
           at RUNTIME. */
        'INSTALL.md',
        'docs/wiki/Installing-Castwright.md',
      ],
      /* preflight-ffmpeg.cjs is an input because ffmpeg-version.test.mjs
         requires it — a diff that breaks the parser must run its own test.
         RELEASE_NOTES.md / docs/release-notes-next.md / release-notes-gate.mjs
         are inputs because release-notes-gate.test.mjs asserts the mojibake
         gate against those real committed files at RUNTIME (#1956) — same
         #1847 trap as fixtures/** above: without them, a notes-only diff
         (exactly the shape that would reintroduce the corruption) never
         busts this step's input hash and the assertion sits stale-green.
         bump-version.mjs is the same trap (PR #2007 review, Minor 9):
         bump-version.test.mjs reads it as TEXT at RUNTIME (mirrors it into a
         throwaway repo, see `setupRepo`), not via a module-graph edge, so a
         bump-version.mjs-only diff would otherwise leave this step
         stale-green locally (CI is unaffected: verify.yml's `^scripts/`
         match already covers it).
         check-onbox-register.mjs and the two on-box register files are the
         same trap once more: check-onbox-register.test.mjs imports the first
         and reads the other two as TEXT at RUNTIME, asserting the live view
         still agrees with the markdown. Without them here, a register-only
         diff — precisely the edit that drifts the two apart — prints
         [cached] and the cross-check sits stale-green.
         check-register-row-citations.mjs is a parallel check: its scannedFiles()
         reads docs/testing/** and docs/features/** at RUNTIME (via git ls-files)
         to resolve register-row citations against the register. Without it here,
         a docs/testing/**- or docs/features/**-only diff — precisely the edit
         that could add or break a citation — prints [cached] and the citation
         checker sits stale-green. Same #1847 runtime-read trap. */
      extraFiles: [
        // check-audit.test.mjs reads this at RUNTIME (committed-waivers
        // validity); no module-graph edge, same #1847 trap.
        'audit-waivers.json',
        // check-audit.test.mjs also reads server/package.json at RUNTIME (the
        // server audit script's --omit-dev pin); same #1847 trap, and without
        // it a server/package.json-only diff skips the guard's CI leg (#4380).
        'server/package.json',
        'scripts/validate-commit-msg.mjs',
        'scripts/preflight-ffmpeg.cjs',
        'RELEASE_NOTES.md',
        'docs/release-notes-next.md',
        'scripts/release-notes-gate.mjs',
        'scripts/bump-version.mjs',
        'scripts/check-onbox-register.mjs',
        'scripts/check-register-row-citations.mjs',
        'docs/testing/onbox-acceptance-register.md',
        'docs/testing/onbox-acceptance-register-live-view.html',
        // launch.mjs lives at the repo root, outside scripts/**, so the
        // widened glob above doesn't reach it — launch.test.mjs imports it
        // directly (ops-18, #2115).
        'launch.mjs',
        // install-qwen3.mjs lives under server/tts-sidecar/scripts/, outside
        // scripts/**; the sidecar step's own globs only cover **/*.py +
        // requirements*.txt, so nothing else picks this up either.
        // install-qwen3-base17.test.mjs and install-qwen3-flash-attn.test.mjs
        // both import it (ops-18, #2115).
        'server/tts-sidecar/scripts/install-qwen3.mjs',
        // pip-constraints.mjs is a DIRECT import of install-qwen3.mjs itself
        // (which this PR hand-added above) — install-qwen3.test.mjs's two
        // dependents (install-qwen3-base17.test.mjs,
        // install-qwen3-flash-attn.test.mjs) reach it transitively via that
        // edge. No dedicated test imports it directly, so without this entry
        // a pip-constraints.mjs-only diff prints [cached] and both tests sit
        // stale-green (ops-17c review, #2115).
        'server/tts-sidecar/scripts/pip-constraints.mjs',
        // venv-hint.mjs is another: install-qwen3.mjs imports it, and
        // manual-setup-text.test.mjs imports it directly (#6602).
        'server/tts-sidecar/scripts/venv-hint.mjs',
        'server/tts-sidecar/run-tests.ps1',
        'server/tts-sidecar/run-golden-tests.ps1',
        'scripts/run-sidecar-tests.mjs',
        // manual-setup-text.test.mjs (#6602) reads these as TEXT at RUNTIME, so
        // that putting hand-made venv steps back into any one of them runs it.
        // The other files it reads are already covered by the entries here.
        'docs/wiki/Troubleshooting.md',
        'server/tts-sidecar/README.md',
        'server/src/tts/venv-bootstrap.ts',
        // pinokio.js sits at the repo root, outside scripts/**, so the
        // widened glob above doesn't reach it — pinokio-entry.test.mjs loads
        // it via createRequire + require('../../pinokio.js') (reproducing
        // Pinokio's own CJS kernel loader), which is a genuine direct import
        // edge the guard's `require()`-blind regex previously missed
        // (ops-17c review, #2115).
        'pinokio.js',
        // eslint.config.mjs is a RUNTIME/subprocess dependency, not a module
        // import: eslint-guardrail.test.mjs spawns `npx eslint` against this
        // real file to prove a planted violation is rejected. No
        // module-graph edge exists, so without this entry an
        // eslint.config.mjs-only diff (e.g. deleting the guarded rule)
        // prints [cached] here — only the separate `lint` step re-runs,
        // which proves nothing about the guardrail test itself
        // (ops-17c review, #2115).
        'eslint.config.mjs',
        // menu.js is a TRANSITIVE dep: pinokio-entry.test.mjs asserts on the
        // menu() item list, which is implemented here and reached via
        // pinokio.js. Editing it used to leave test:hooks [cached] locally,
        // while in cloud it set pinokio=true — running test:pinokio, a
        // DIFFERENT suite from the test that asserts on it (#2120a).
        'pinokio-scripts/lib/menu.js',
        // schemas.ts is reached from diff-analysis-ab.mjs, which imports it
        // with a .js specifier per the TypeScript convention.
        'server/src/handoff/schemas.ts',
        // #2012: knob-docs-sync.test.mjs reads BOTH of these as TEXT at
        // RUNTIME (regex extraction, not a module-graph edge) to assert every
        // registry.ts KNOBS[].label has a matching Advanced-Settings.md table
        // row. Without them here, a diff to either file alone (exactly the
        // shape that could drift the two apart) prints [cached] and the
        // guard never re-runs — same #1847 runtime-read trap as fixtures/**
        // above.
        'server/src/config/registry.ts',
        'docs/wiki/Advanced-Settings.md',
        // #2053: the SAME trap one file over (PR #2159 review, finding 3).
        // check-import-cycles.test.mjs asserts this allowlist's STRUCTURE and
        // runs under test:hooks — but the file was an input to `check:cycles`
        // only, which is cloud/full-verify-only. An allowlist-only commit
        // therefore left test:hooks [cached] locally and skipped its CI leg,
        // so the structural test never ran on the one diff shape it exists
        // to catch.
        'server/madge-cycles-allowlist.json',
        // ops-55 (#2241): review-gate-mechanism.test.mjs reads CLAUDE.md as
        // TEXT at RUNTIME (frontmatter + prose regex, not a module-graph
        // edge) to assert the mandated PR-review-gate mechanism stays
        // model-invocable and cross-referenced. CLAUDE.md sits at the repo
        // root, outside this step's own globs above (scripts/**,
        // pinokio-scripts/**, .github/**, .husky/**, .claude/skills/**) — so
        // without this entry a CLAUDE.md-only diff prints test:hooks
        // [cached] locally and (ci-scope.mjs derives its scope from this
        // same STEPS[] entry) skips the guard's CI leg too, on exactly the
        // diff shape that would break it. Same #1847 runtime-read trap as
        // fixtures/** above. The equivalent reads under .claude/skills/**
        // are covered by that tree's own glob above (2026-08-13) instead of
        // being listed here as literals — see that glob's comment.
        'CLAUDE.md',
        // #2375 review, finding 2: linkScanSet() reads CONTRIBUTING.md as
        // TEXT at RUNTIME too (the other root governance doc, alongside
        // CLAUDE.md above), but this entry was missing — a
        // CONTRIBUTING.md-only diff printed test:hooks [cached] locally and
        // (ci-scope.mjs derives its scope from this same STEPS[] entry)
        // skipped the guard's CI leg too, even though a CONTRIBUTING.md link
        // is exactly what the guard exists to check. Same #1847 runtime-read
        // trap as CLAUDE.md's own entry above.
        'CONTRIBUTING.md',
        // #2348 review, finding 1: dev-mock-command.test.mjs readFileSync's
        // both of these at RUNTIME (asserting .env.mock sets
        // VITE_USE_MOCKS=true and .env.development keeps it false) — no
        // module-graph edge, so without them here a diff touching only
        // .env.mock or .env.development (precisely the regression the test
        // exists to catch — e.g. flipping .env.development's flag back to
        // true) prints test:hooks [cached] locally, and ci-scope.mjs derives
        // cloud CI's legs from this same STEPS[] entry, so the cloud run
        // skips it too. Same #1847 runtime-read trap as fixtures/** above.
        // (package.json's dev:mock/dev:frontend:mock scripts are the test's
        // third leg, but need no entry here: a root package.json edit is
        // already `computeShared`'s global-override case, so it busts every
        // step, this one included, without a dedicated entry.)
        '.env.mock',
        '.env.development',
        // gitignore-secrets.test.mjs (#2531 review, finding 1) drives
        // `git check-ignore` against .gitignore's OWN patterns at RUNTIME —
        // no module-graph edge, so without this a .gitignore-only diff
        // (exactly the shape that could silently drop a secret pattern)
        // printed test:hooks [cached] locally and skipped its CI leg too.
        // Same #1847 runtime-read trap as fixtures/** above.
        '.gitignore',
        // playwright-port.test.mjs (#4207) copies playwright.config.ts and
        // loads it under Playwright at RUNTIME — no module-graph edge, so a
        // config-only diff (e.g. reintroducing process.cwd()) printed
        // test:hooks [cached] and skipped its CI leg. Same #1847 trap.
        'playwright.config.ts',
        // mobile-visual-gate.test.mjs (#6107) reads this spec's configured mode
        // at RUNTIME, so a spec-only diff must run the guard.
        'e2e/responsive/visual.spec.ts',
        // clear-stale-vite-lock.test.mjs (#5004) reads EVERY root
        // *.config.{ts,mts} webServer.command at RUNTIME (the marketing
        // config's clear prefix, a new config's vite launch) — same trap, so
        // it is a root glob rather than a literal.
        // marketing-warm-up-targets.test.mjs imports this .ts module (the
        // marketing warm-up's pure target list); it lives under e2e/, outside
        // this step's globs, so the completeness guard flags it.
        'e2e/marketing/warm-up-targets.ts',
      ],
      includeLockfiles: ['root'],
    },
  },
  {
    name: 'check:budget-poll',
    inputs: {
      /* Its own step rather than widening test:hooks' inputs: this scans
         server/src/**\/*.test.ts at RUNTIME, and server tests are the hottest
         surface in the repo. Folding them into test:hooks would bust a ~25s
         cache on every server test edit; as its own ~1s step it costs almost
         nothing AND it runs on a server-only staged diff, which is exactly
         the case verify:fast:scoped used to skip. */
      globs: ['server/src/**/*.test.ts'],
      extraFiles: ['scripts/check-no-budget-poll.mjs'],
    },
  },
  {
    name: 'check:rm-retries',
    inputs: {
      /* Its own step, same reasoning as check:budget-poll above: it scans the
         test trees at RUNTIME (SCAN_GLOBS, scripts/lib/rm-retries-scan.mjs, #5975),
         and folding them into test:hooks would bust that cache on every
         server test edit. The globs ARE SCAN_GLOBS (imported, not copied), so the
         scheduled scope cannot drift from the scanned set. */
      globs: [...SCAN_GLOBS],
      extraFiles: ['scripts/check-rm-retries.mjs', 'scripts/lib/rm-retries-scan.mjs'],
    },
  },
  {
    name: 'test:pinokio',
    inputs: {
      globs: ['pinokio-scripts/**'],
      /* package.json is an input because node-pin.test.js reads `engines.node`
         at RUNTIME to check the conda `nodejs=` pin still satisfies the floor.
         Without it the input hash ignores the one file that change lives in, so
         a floor raise touching nothing under pinokio-scripts/ prints [cached]
         and the drift guard never runs — green locally on exactly the
         regression it exists to catch. (Cloud CI still fires it: verify.yml's
         `shared` scope matches root package.json. This closes the LOCAL half.)
         Same shape as the runtime-read pin that went inert under
         `vitest --changed` in #1847. */
      /* The rest are imported or read by the tests from outside the glob (#6562).
         mac-support.mjs, nvidia-driver.mjs and accelerator-profile.mjs write the sentences
         reset-guard.js stops on. run-step.js imports venv-migration.mjs, and its test reads
         the runtime-entry list it copies from venv.ts (#6548). */
      extraFiles: [
        'pinokio.js',
        'scripts/run-pinokio-tests.mjs',
        'package.json',
        'server/tts-sidecar/scripts/mac-support.mjs',
        'server/tts-sidecar/scripts/nvidia-driver.mjs',
        'server/tts-sidecar/scripts/accelerator-profile.mjs',
        'server/tts-sidecar/scripts/venv-migration.mjs',
        'server/src/diagnostics/venv.ts',
        'scripts/git-env.mjs',
        'server/.env.example',
        'public/icon-512.png',
      ],
      includeLockfiles: [],
    },
  },
  {
    name: 'test',
    inputs: {
      /* e2e/**: src/mocks/no-real-home-path.test.ts scans it (#4875). On an
         e2e-, data- or mocks-only diff the Windows leg's unscoped `npm test`
         is what runs that guard (Ubuntu's `vitest --changed` cannot select
         it); workflow-wiring.test.mjs pins that leg to stay unscoped. */
      globs: ['src/**', 'e2e/**'],
      extraFiles: [
        'vitest.config.ts',
        'vite.config.ts',
        'index.html',
        /* api.clone-voice.test.ts pins the clone-transcript cap against the
           contract, so an openapi-only edit must bust this step's cache —
           otherwise the local run reports [cached] and the pin never fires. */
        'openapi.yaml',
        /* #4226 — script-review-apply.test.ts readFileSync()s these shared
           fixtures at runtime, locking the frontend copy against the server
           core. extraFiles are literal paths (no globs), so each is named. */
        'server/src/analyzer/attribution-eval/__fixtures__/anchor-offset-vectors.json',
        'server/src/analyzer/attribution-eval/__fixtures__/review-apply-vectors.json',
        /* #7120 — script-review-diff.restructure.test.tsx imports what the restructure route
           writes. */
        'server/src/routes/__fixtures__/script-review-restructure.json',
        /* The clone-readiness selectors and help-topics.clone-labels.test.tsx
           import this server module directly, so an edit to it alone must
           schedule the frontend suite. */
        'server/src/tts/clone-engines.ts',
        /* The certificate card (lan-cert-status.tsx) imports the container LAN hint, so an edit to
           it alone must schedule the frontend suite (#433). */
        'server/src/container-lan-hint.ts',
        /* #4915 — src/mocks/no-real-home-path.test.ts imports this matcher and
           holds all of its spelling cases, so an edit to it alone must run them. */
        'scripts/lib/home-path.mjs',
        /* #4980 — analyzer-endpoints-section.test.tsx reads this file's BASE_URL_ROUTE_SUFFIXES at
           runtime and compares it with the form's copy, so a server-only edit must schedule it. */
        'server/src/workspace/analyzer-endpoints.ts',
      ],
      includeLockfiles: ['root'],
    },
  },
  {
    name: 'test:server',
    inputs: {
      /* server/src/**: the primary surface. *.{mjs,ts} (root, non-recursive),
         scripts/**\/*.{mjs,cjs,js}, server/tts-sidecar/scripts/**\/*.mjs, and
         pinokio-scripts/lib/** (#2716 / #2687 / #2567): spawn-windows-
         hide.test.ts (a server/src test) builds an EXTERNAL_FILES_FLOOR by
         auto-detecting files with spawn calls in these four surfaces, rather
         than relying on a hand-maintained list that could go stale. These
         globs cover the scan surface so a diff touching any candidate file is
         recognized as in-scope for this step — including a brand-new file
         dropped into pinokio-scripts/lib/ (not just the one specific file,
         resolve-release.js, that used to be named via extraFiles below), and
         a brand-new root-level .mjs/.ts file (not just launch.mjs/
         vite.config.ts, the two that used to be named there — #2716 PR
         review, pass 3, found that naming only the two currently-known root
         spawners left every OTHER root config file, e.g. vitest.config.ts,
         playwright.config.ts, eslint.config.mjs, uncovered: the floor's own
         root scan is extension-based with no filename allowlist, so this
         step's scope must match that shape, not enumerate today's floor
         membership). *.{mjs,ts} is root-only (no recursive wildcard), same
         non-recursive scope externalFilesFloor()'s root scan itself uses. A
         glob here is safe: it's a superset of scripts/tests/**, which is
         harmless — those files are already covered by test:hooks/
         test:scripts, this just adds a redundant, safe extra invalidation. */
      globs: [
        'server/src/**',
        'server/scripts/**',
        '*.{mjs,ts}',
        'scripts/**/*.{mjs,cjs,js}',
        'server/tts-sidecar/scripts/**/*.mjs',
        'pinokio-scripts/lib/**',
        /* server/tts-sidecar/requirements/**: venv-migration.test.ts reads these files
           (and .gitattributes, in extraFiles below) at RUNTIME to assert the CRLF pin
           (#2586/#2588) and to hash reqHash oracles against — no module-graph edge, the
           same runtime-read gap openapi.yaml/scripts/** document above. Without this, a
           requirements/*.txt-only diff (e.g. a speaker-qa.txt version bump) reports
           [cached] and the reqHash guard never re-runs against it (#2588 pass-2 review). */
        'server/tts-sidecar/requirements/**',
      ],
      /* openapi.yaml: voice-library.test.ts pins the clone-transcript cap
         against it (see the `test` step above for the same reasoning).
         ffmpeg-version-cases.json: diagnostics/ffmpeg.test.ts drives its
         parser cases from that file at runtime, sharing the corpus with the
         CJS preflight parser so the two cannot drift. Without it here, a
         fixture-only diff re-checks only the CJS side.
         repair-cast-id-drift.mjs: cast-resolve.repair-pass-contract.test.ts
         imports it directly (#2130) — it lives outside server/src/**, so
         without this line an edit there reports [cached] and the contract
         test never re-runs against it.
         server/package.json: same lockfile-vs-manifest gap as `typecheck`
         above — includeLockfiles below only special-cases the literal
         server/package-lock.json path, so a manifest-only server dependency
         edit invalidated nothing (verified against the live module).
         e2e/global-teardown.ts (#2716 / #2567 review): the one remaining
         spawn-windows-hide.test.ts EXTERNAL_FILES_FLOOR entry that sits
         outside the four globs above — it lives in a tree this step has no
         other reason to watch (launch.mjs and vite.config.ts used to be
         named here too, but the *.{mjs,ts} root glob above now covers both,
         plus every other root config file the floor's own extension-based
         scan would catch).
         .gitattributes (#2588 pass-2 review): venv-migration.test.ts reads it at
         RUNTIME to assert the requirements/*.txt LF pin is actually declared — a
         .gitattributes-only diff (the file the pin itself lives in) touches no
         glob above, so without this line it reported [cached] and the guard the
         diff could most directly break never re-ran.
         server/vitest.config.slow.ts (#2998 review): slow-lane-mirror.guard.test.ts
         (this suite, not test:server-slow) reads it at RUNTIME to detect drift
         against server/vitest.config.ts — same #1847 runtime-read trap as
         openapi.yaml/scripts/** above. Without this entry, a diff confined to
         that file (exactly the shape the guard exists to catch) reported
         [cached] here while test:server-slow re-ran instead, so the guard
         never ran locally. */
      extraFiles: [
        'server/vitest.config.ts',
        'server/vitest.config.slow.ts',
        'server/tsconfig.json',
        'openapi.yaml',
        'scripts/tests/fixtures/ffmpeg-version-cases.json',
        'scripts/repair-cast-id-drift.mjs',
        'server/package.json',
        'e2e/global-teardown.ts',
        '.gitattributes',
        /* #1932 (side-18): coqui-residency-policy.guard.test.ts reads TWO of these at RUNTIME
           to guard cross-reference rot across Coqui eviction mechanisms and their policy doc
           — no module-graph edge, same #1847 runtime-read trap as openapi.yaml/scripts/** above.
           This is item 5 of that guard's own NOTE at server/src/tts/coqui-residency-policy.guard.test.ts.
           The three paths are DECLARED via COQUI_RESIDENCY_POLICY_GUARD_SCAN_GLOBS
           (server/src/tts/coqui-residency-policy.guard-targets.ts), the single source of truth
           for all three locations (server/vitest.config.ts, force-rerun-triggers.test.ts, and
           this entry). synthesise-chapter.ts is inert here (covered by server/src/** glob already),
           while main.py and the policy doc are not covered by any glob and would fail SILENTLY
           (hashFile returns a sentinel for a missing path rather than throwing), unlike the
           test's own POLICY_DOC_PATH which throws on readFileSync. */
        'server/tts-sidecar/main.py',
        'docs/features/264-vram-aware-gpu-placement.md',
        /* #6028: embedded-quote-stems-doc.test.ts reads the calibration doc at RUNTIME to
           check its stem list against the parser's — no module-graph edge, same #1847
           runtime-read trap as the policy doc above. Without this entry, a diff confined
           to the doc (exactly the shape the guard exists to catch) reported [cached] /
           out of scope, so a stale stem list merged green and broke the next server PR. */
        'docs/testing/6028-embedded-quote-calibration.md',
        /* #6708: analysis-cache-rebuild.test.ts loads the Generate view's stale check at RUNTIME
           by a computed path, so a diff to these two is invisible to the globs above. */
        'src/lib/stale-chapters.ts',
        'src/lib/audio-tags.ts',
      ],
      includeLockfiles: ['server'],
    },
  },
  {
    /* Plan 45 (vitest pool tuning) — 11 hot files (analyzer/gemini + routes test
       files) run serially in a separate vitest invocation so their
       mkdtempSync + module-import contention can't trip the main
       parallel test:server battery. Cache invalidates on the same
       inputs since the file list is wholly inside server/src/**. */
    name: 'test:server-slow',
    inputs: {
      globs: ['server/src/**'],
      // server/package.json: same gap/fix as `test:server` above.
      extraFiles: [
        'server/vitest.config.slow.ts',
        'server/vitest.config.ts',
        'server/tsconfig.json',
        'server/package.json',
      ],
      includeLockfiles: ['server'],
    },
  },
  {
    /* #2434 → #2779: npm audit's actual dependency is "what package-lock.json
       resolves to", not any source file, so this step is deliberately
       lockfile-only (no globs) — includeLockfiles is what makes a bare
       dependency bump (no source change at all) invalidate the cache entry.
       This means a newly-disclosed CVE against an unchanged lockfile will NOT
       trigger a re-run here; that gap is intentionally covered by the separate
       `cross-os.yml` cron, which runs the full unscoped battery on a fixed
       schedule to catch new CVEs. check-audit.mjs / audit-waivers.json are
       extraFiles because a waiver edit or a change to the checker's own logic
       must also bust the cache even though neither is a lockfile. */
    name: 'audit',
    inputs: {
      globs: [],
      extraFiles: ['scripts/check-audit.mjs', 'audit-waivers.json'],
      includeLockfiles: ['root'],
    },
  },
  {
    // Sibling to `audit` above, scoped to the server tree's own lockfile and
    // manifest (server/package.json decides --omit=dev's dependency set).
    name: 'audit:server',
    inputs: {
      globs: [],
      extraFiles: ['scripts/check-audit.mjs', 'audit-waivers.json', 'server/package.json'],
      includeLockfiles: ['server'],
    },
  },
  {
    /* #2053: madge's --circular pass over server/src is not free on this
       graph, so (per the repo-owner decision recorded on the issue) it's
       cloud/full-`npm run verify`-only, same tier as test:e2e/test:server-
       slow/test:scripts/test:pinokio below — NOT one of the three local
       `--steps` CSVs in package.json. See verify-cache.test.mjs's
       CLOUD_OR_FULL_VERIFY_ONLY_STEPS allowlist, which this name must also
       be added to or that guard fails the build (#2120/#2154 shipped this
       exact trap once already). */
    name: 'check:cycles',
    inputs: {
      globs: ['server/src/**'],
      extraFiles: [
        'server/madge-cycles-allowlist.json',
        // The madge VERSION is pinned inside this script's `npx --yes
        // madge@8.0.0` spawn line rather than in server/package.json (see the
        // script header for why it is not a devDependency), so this one file
        // covers both "the guard logic changed" and "the tool version
        // changed". No server manifest/lockfile input is needed here.
        'scripts/check-import-cycles.mjs',
      ],
    },
  },
  {
    name: 'test:scripts',
    inputs: {
      globs: [
        'scripts/lib/**',
        'scripts/tests/**/*.Tests.ps1',
        'scripts/tests/**/*.ps1',
        // run-golden-tests.Tests.ps1 shadows qwen_tts/torch/TTS onto
        // PYTHONPATH via these stub .py files at RUNTIME (see that test's own
        // BeforeAll block) — no module-graph edge, so without this glob a
        // stub-only diff (exactly the shape that would need re-verifying)
        // printed [cached] here. Same #1847 runtime-read trap `test:hooks`'s
        // fixtures/** entry documents; verified by reading the test file
        // before adding this, not assumed.
        'scripts/tests/fixtures/**',
      ],
      // run-powershell.mjs (#2567 review): `npm run test:scripts` actually
      // launches through this file (the `test:scripts` script in package.json), not run.ps1 directly —
      // without it here, an edit to the launcher itself (e.g. the pwsh/
      // powershell fallback logic) prints test:scripts [cached] and the
      // Pester battery never re-verifies the very script that runs it.
      // start-app.ps1 / stop-app.ps1 (PR #5004 review): Pester tests read both
      // at RUNTIME as source pins (log-utils.Tests.ps1, sidecar-sweep-port
      // .Tests.ps1) with no module-graph edge, so a diff touching only one
      // of them printed test:scripts [cached] / skipped it on CI.
      // run-golden-tests.ps1 (#5007 review): golden-bless-pytest-args.Tests.ps1
      // reads it at RUNTIME as a source pin and run-golden-tests.Tests.ps1 runs
      // it; same no-module-graph-edge shape as the two entries above.
      // coqui_compat.py (#1228): the runner's Coqui probe imports it, so
      // run-golden-tests.Tests.ps1 runs it too.
      extraFiles: [
        'scripts/tests/run.ps1',
        'scripts/run-powershell.mjs',
        'scripts/start-app.ps1',
        'scripts/stop-app.ps1',
        'server/tts-sidecar/run-golden-tests.ps1',
        'server/tts-sidecar/coqui_compat.py',
        // sidecar-start.Tests.ps1 runs it.
        'server/tts-sidecar/start.ps1',
      ],
      includeLockfiles: ['root'],
    },
    toolFingerprint: pesterFingerprint,
  },
  {
    name: 'test:sidecar',
    inputs: {
      /* Widened to the WHOLE sidecar tree (matching the legacy CI regex
         `^server/tts-sidecar/`, restored after A2's derivation narrowed it to
         .py/requirements/pytest.ini only — an under-declaration: any file in
         this tree, including non-.py sources, docs, and install scripts, can
         affect the pytest suite or its bootstrap). Safe without an explicit
         exclusion for .venv/**, models/, .coqui/, voices/, or sample.* —
         verified those are the exact paths .gitignore excludes under
         server/tts-sidecar/ (root .gitignore lines 108-113), and every
         diffFiles/fileList this glob is tested against already comes from
         `git diff`/`git ls-files --exclude-standard`, which never surfaces a
         gitignored path in the first place — so there's no churn risk to
         guard against, and globToRegex has no exclusion syntax to express one
         with regardless. */
      globs: ['server/tts-sidecar/**'],
      extraFiles: [
        'server/tts-sidecar/run-tests.ps1',
        // The npm script now invokes this instead; run-tests.ps1 is retained
        // for direct local/PowerShell use, so BOTH are inputs.
        'scripts/run-sidecar-tests.mjs',
        // M3 (#2146 review): '**/*.py' misses this — it has no .py extension
        // — so a pytest.ini-only diff (e.g. changing markers or addopts)
        // printed [cached] locally with nothing to invalidate the step.
        'server/tts-sidecar/pytest.ini',
        // test_probe_voice_files_are_binary_in_gitattributes reads the
        // `probe-voice/* binary` line through `git check-attr`, so a
        // .gitattributes-only diff must re-run the step (CI + local cache).
        '.gitattributes',
      ],
      includeLockfiles: [],
    },
    toolFingerprint: sidecarFingerprint,
    /* The runner's "some or all tests did not run" signal: no venv, no pytest,
       or no torch (#6614). */
    skipSignal: { env: REPORT_SKIP_ENV, exitCode: SKIP_EXIT_CODE },
  },
  {
    name: 'test:e2e',
    inputs: {
      globs: ['src/**', 'e2e/**'],
      /* index.html: same gap/fix as `build`'s extraFiles entry below — it
         carries the self-hosted webfonts <link>, the body's Tailwind
         classes, and the #root mount div, all three of which determine what
         Playwright mounts and what the visual baselines render. Without this,
         an index.html-only diff ran zero e2e shards (workflow-wiring review
         Finding 1). */
      extraFiles: [
        'playwright.config.ts',
        'scripts/lib/playwright-port.mjs',
        'scripts/clear-stale-vite-lock.mjs',
        'scripts/lib/is-main-module.mjs',
        'vite.config.ts',
        '.env.e2e',
        'index.html',
      ],
      includeLockfiles: ['root'],
    },
  },
  {
    /* Plan 37 (visual baselines) — visual baselines run in a separate serial
       step so they can't race the parallel test:e2e battery for the
       Vite dev server. Same `globs` as test:e2e so the cache invalidates
       whenever a source file or e2e spec changes. */
    name: 'test:e2e:visual',
    inputs: {
      globs: ['src/**', 'e2e/**'],
      // index.html: same reasoning as test:e2e's extraFiles entry above —
      // it directly determines what the visual baselines screenshot.
      extraFiles: [
        'playwright.config.ts',
        'scripts/lib/playwright-port.mjs',
        'scripts/clear-stale-vite-lock.mjs',
        'scripts/lib/is-main-module.mjs',
        'vite.config.ts',
        '.env.e2e',
        'index.html',
      ],
      includeLockfiles: ['root'],
    },
  },
  {
    name: 'build',
    inputs: {
      globs: ['src/**', 'server/src/**'],
      // server/package.json: same gap/fix as `typecheck`/`test:server` above.
      extraFiles: [
        'vite.config.ts',
        'tsconfig.json',
        'server/tsconfig.json',
        'index.html',
        'scripts/sync-docs-to-public.mjs',
        'scripts/clear-stale-vite-lock.mjs',
        'scripts/lib/is-main-module.mjs',
        'server/package.json',
      ],
      includeLockfiles: ['root', 'server'],
    },
  },
];

export function parseFlags(argv) {
  let steps = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--steps') {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        steps = parseStepsCsv(next);
        i += 1;
      } else {
        steps = [];
      }
    } else if (a.startsWith('--steps=')) {
      steps = parseStepsCsv(a.slice('--steps='.length));
    }
  }
  return {
    noCache: argv.includes('--no-cache'),
    steps,
    scopeStaged: argv.includes('--scope-staged'),
    scopeBranch: argv.includes('--scope-branch'),
  };
}

function parseStepsCsv(csv) {
  return csv
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// Pure decision function — no I/O. Returns 'run' | 'skip'.
export function decide({ stepName, currentHash, cache, noCache }) {
  if (noCache) return 'run';
  const entry = cache?.steps?.[stepName];
  if (!entry || typeof entry.inputHash !== 'string') return 'run';
  return entry.inputHash === currentHash ? 'skip' : 'run';
}

// SHA-256 hex of a Buffer or string.
function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

// SHA-256 hex of a single file's bytes. Missing file → empty marker so a
// later add/delete flips the hash naturally without throwing.
export function hashFile(absPath) {
  try {
    return sha256Hex(readFileSync(absPath));
  } catch {
    return '__missing__';
  }
}

// Run-wide, stat-validated file-hash memo (Castwright#3393 review pass 3). A
// file's hash is reused only while its stat identity (size, mtime, ctime, ino)
// is unchanged; any difference — or a file that vanished — re-reads it, so a
// step that rewrites an input mid-run is still seen by every later lookup,
// at the price of one statSync per lookup instead of a read + sha256. Known
// limit: a rewrite that keeps size, mtime, ctime AND ino identical is missed.
// On NTFS ctime moves on any content write, so that needs two same-size writes
// inside one filesystem timestamp tick (~15.6 ms) straddling a lookup. A step's
// own writes can't reach that window (npm/node start-up and a `git ls-files`
// spawn sit between steps); only an external writer saving twice within a tick
// could. Unlike git's index, this memo does no racy-entry re-check.
export function statIdentity(absPath, stat = statSync) {
  try {
    const s = stat(absPath);
    return `${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.ino}`;
  } catch {
    return null; // missing/unreadable
  }
}

export function makeStatHashMemo(cwd, { hash = hashFile, stat = statSync } = {}) {
  const memo = new Map(); // rel -> { id, hash }
  return (rel) => {
    const abs = join(cwd, rel);
    // null (missing/unreadable) falls through to hash(), which owns the sentinel
    const id = statIdentity(abs, stat);
    const hit = memo.get(rel);
    if (id !== null && hit && hit.id === id) return hit.hash;
    const h = hash(abs);
    if (id === null) memo.delete(rel);
    else memo.set(rel, { id, hash: h });
    return h;
  };
}

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

// Pre-sorted [posixPath, fileHash] entries → SHA-256 of `${path}\0${hash}\n` joined.
export function hashEntries(entries) {
  const h = createHash('sha256');
  for (const [path, hash] of entries) {
    h.update(`${path}\0${hash}\n`);
  }
  return h.digest('hex');
}

// Compose a step's input hash. Pure function; takes all dependencies as args.
export function composeInputHash({
  stepName,
  sortedFileEntries,
  lockHashes,
  nodeVer,
  schemaVer,
  toolFingerprint,
}) {
  const block = [
    stepName,
    String(schemaVer),
    nodeVer,
    toolFingerprint ?? '',
    lockHashes?.root ?? '',
    lockHashes?.server ?? '',
    hashEntries(sortedFileEntries),
  ].join('\n');
  return sha256Hex(block);
}

// Tolerant load: missing or corrupt file → empty default cache.
export function loadCache(absPath) {
  const empty = { schemaVersion: SCHEMA_VERSION, steps: {} };
  if (!existsSync(absPath)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(absPath, 'utf8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.schemaVersion === SCHEMA_VERSION &&
      parsed.steps &&
      typeof parsed.steps === 'object'
    ) {
      return parsed;
    }
    return empty;
  } catch {
    return empty;
  }
}

// Atomic save: write `<path>.tmp` then rename. Retry once on EBUSY (Windows
// antivirus shadow). Cache is best-effort, not load-bearing — a failed save
// just means the next run won't have the latest entry.
export function saveCache(absPath, cache) {
  const tmp = `${absPath}.tmp`;
  const payload = JSON.stringify(cache, null, 2);
  writeFileSync(tmp, payload, 'utf8');
  try {
    renameSync(tmp, absPath);
  } catch (err) {
    if (err && err.code === 'EBUSY') {
      const until = Date.now() + 60;
      while (Date.now() < until) {
        // tiny spin; <50ms total
      }
      try {
        renameSync(tmp, absPath);
      } catch {
        // give up — best-effort
      }
    }
  }
}

// Convert a glob list like `src/**` or `**/*.{ts,tsx}` into a single regex
// that matches against POSIX-normalized relative paths. Supports `**`, `*`,
// and a brace-list extension (`{ts,tsx,js}`); doesn't need to be a full
// glob implementation — our STEPS table only uses these forms.
function globToRegex(glob) {
  let i = 0;
  let out = '^';
  while (i < glob.length) {
    const c = glob[i];
    if (c === '{') {
      const close = glob.indexOf('}', i);
      if (close === -1) {
        out += '\\{';
        i += 1;
        continue;
      }
      const parts = glob
        .slice(i + 1, close)
        .split(',')
        .map((s) => s.replace(/[.+^$|()[\]\\]/g, '\\$&'));
      out += `(?:${parts.join('|')})`;
      i = close + 1;
    } else if (c === '*') {
      if (glob[i + 1] === '*') {
        // `**/` matches zero or more path segments; bare `**` matches anything
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (c === '?') {
      out += '[^/]';
      i += 1;
    } else if (/[.+^$|()[\]\\]/.test(c)) {
      out += `\\${c}`;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  out += '$';
  return new RegExp(out);
}

// Filter a flat POSIX file list against a step's globs + extraFiles. Returns
// a sorted, deduped list of POSIX-normalized relative paths.
export function selectStepFiles({ fileList, step }) {
  const regexes = (step.inputs.globs ?? []).map(globToRegex);
  const set = new Set();
  for (const f of fileList) {
    for (const re of regexes) {
      if (re.test(f)) {
        set.add(f);
        break;
      }
    }
  }
  for (const extra of step.inputs.extraFiles ?? []) {
    set.add(toPosix(extra));
  }
  return [...set].sort();
}

// --- Scope filter (pre-commit) -------------------------------------------
// Diff-driven gate that sits IN FRONT of the input-hash cache: a step whose
// scope the staged diff never touched is skipped outright, regardless of cache
// state. This closes the hole where a flaked prior run (no green entry) forces
// an out-of-scope suite to re-run. Mirrors the scope detection in
// .github/workflows/verify.yml; the STEPS `inputs.globs` ARE the scope map.

// Two things are treated as global, not just the one step whose glob happens
// to match. A root manifest/lockfile change is the first — a dep/lock bump
// can affect every leg. `.github/actions/**` is the second (ops-21, #2152):
// its composite setup action is `uses:`-ed with no `if:` in every
// verify.yml job that sets up Node, so a hard failure there already reddens
// everything regardless of routing — but a *soft* failure (setup succeeds,
// environment is wrong) needs every leg to be able to catch it, not just
// whichever one step's glob matched.
export function computeShared(diffFiles) {
  return diffFiles.some((f) => {
    const p = toPosix(f);
    return p === 'package.json' || p === 'package-lock.json' || p.startsWith('.github/actions/');
  });
}

// Does any staged diff file fall inside this step's declared scope? Reuses the
// step's own globs + extraFiles + server lockfile. Deliberately NOT
// selectStepFiles — that always injects extraFiles into its result, so it can
// never report "untouched". This needs a real membership predicate.
export function stepTouchedByDiff(step, diffFiles) {
  const regexes = (step.inputs.globs ?? []).map(globToRegex);
  for (const f of diffFiles) {
    if (regexes.some((re) => re.test(f))) return true;
  }
  const extras = new Set((step.inputs.extraFiles ?? []).map(toPosix));
  for (const f of diffFiles) {
    if (extras.has(f)) return true;
  }
  if (
    (step.inputs.includeLockfiles ?? []).includes('server') &&
    diffFiles.includes('server/package-lock.json')
  ) {
    return true;
  }
  return false;
}

// Is a --changed HEAD-only run of this step trustworthy for this diff?
//
// History (both rounds found LIVE, not hypothetical, against real commits on
// this branch): pass 2 (PR #2839) found `computeShared` only catches the ROOT
// package.json/package-lock.json, missing a step's OWN `extraFiles` (config
// files, docs, fixtures a test reads at runtime with no module-graph edge —
// the whole reason `extraFiles` exists) and the SERVER lockfile via
// `includeLockfiles`. Pass 3 then found the SAME shape at a third spelling:
// `test:server`'s `globs` themselves include root-level `*.{mjs,ts}` and
// `scripts/**` — real, matched-in-scope files (eslint.config.mjs,
// playwright.config.ts) that vitest's own `--changed` selection still can't
// reach, because "in this step's declared scope" and "in vitest's own
// selectable dependency graph" are different questions the STEPS table
// conflates. A fourth instance (`src/styles.css`, read via `readFileSync` by
// its guard tests, not imported) showed even a path UNDER a step's primary
// source glob isn't safe if it's not TS/TSX/JS source.
//
// Rather than chase a fifth spelling of "this file isn't really reachable",
// this is a POSITIVE allowlist: the diff is safe to narrow only if EVERY
// file sits under this step's own primary source root (`src/` for `test`,
// `server/src/` for `test:server` — never a glob, an extraFile, a lockfile,
// or any other declared input) AND carries a TS/TSX/JS source extension.
// That is deliberately narrower than "matches this step's scope" — it trades
// away narrowing for anything outside the primary source tree (a config-only
// or CSS-only commit now runs the full suite) for the one guarantee that
// actually matters: never silently running zero tests.
const CHANGED_ONLY_SOURCE_ROOT = { test: 'src/', 'test:server': 'server/src/' };
const CHANGED_ONLY_SAFE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

export function diffSafeForChangedOnly(step, diffFiles) {
  const root = CHANGED_ONLY_SOURCE_ROOT[step.name];
  if (!root) return false; // only test/test:server are ever substituted
  return diffFiles.every((f) => {
    const p = toPosix(f);
    if (!p.startsWith(root)) return false;
    const dot = p.lastIndexOf('.');
    return dot !== -1 && CHANGED_ONLY_SAFE_EXTENSIONS.has(p.slice(dot));
  });
}

// Files staged for commit. Returns POSIX paths, or null if git fails (→ caller
// disables the scope filter and runs everything; never skip on uncertainty).
// Exported (#2216) so its scrub (repo-location vars only — see gitEnv() below)
// can be unit-tested directly, including that it deliberately does NOT touch
// GIT_INDEX_FILE — see scripts/tests/verify-cache.test.mjs.
export function stagedDiffFiles(cwd) {
  const r = spawnSync('git', ['diff', '--cached', '--name-only', '--no-renames'], {
    cwd,
    encoding: 'utf8',
    env: gitEnv(),
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return null;
  return r.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(toPosix);
}

// Files touched by every commit on the current branch since it diverged
// from local `main` — the right basis for a pre-push-time check, where
// "staged" is usually empty (commits already exist). Returns POSIX paths,
// or null if the underlying git commands fail (→ caller disables the scope
// filter and runs everything; never skip on uncertainty). Distinct from
// that failure case: a SUCCESSFUL merge-base+diff that finds no changed
// files (branch fully merged into main, running directly on main, or a
// commit-less branch) legitimately returns an empty array — the scope
// filter correctly skips every step for that, which is fine given
// verify.yml is now the required backstop. Exported so it can be unit-tested
// directly (as of #2216, stagedDiffFiles above is too, for the same reason).
//
// Strips the ambient GIT_DIR/GIT_WORK_TREE/GIT_OBJECT_DIRECTORY/GIT_COMMON_DIR
// repo-LOCATION vars (scrubGitEnv, scripts/git-env.mjs) plus GIT_PREFIX before
// spawning: every function in this file that calls git is invoked with an
// explicit `cwd` and must resolve git state strictly relative to it. Without
// stripping, a caller running inside an enclosing process that already has
// one of these set (an operator's shell export, or a script invoked from
// inside another repo's tooling — NOT an ordinary git hook, which doesn't
// export GIT_DIR/GIT_WORK_TREE) would have git resolve against the ENCLOSING
// process's repo instead of `cwd` — harmless when `cwd` happens to be that
// same repo, but wrong whenever `cwd` points elsewhere (exactly what this
// file's own unit tests do). GIT_PREFIX is not one of scrubGitEnv's
// repo-location keys (it affects relative-path interpretation within an
// already-resolved repo, not which repo is resolved) but is stripped here
// too for the same cwd-pinning reason.
//
// Deliberately does NOT strip GIT_INDEX_FILE (#2216 correction — see
// git-env.mjs's header for the full account). stagedDiffFiles() above reads
// the index the in-flight commit is about; a hook stages `git commit -a` and
// `git commit -- <path>` through a TEMPORARY index and hands this function
// exactly that path via GIT_INDEX_FILE. Scrubbing it would make
// stagedDiffFiles() read `.git/index` instead of the real temp index — the
// wrong staged set, or an empty one, which (being a successful `[]`, not a
// `null`) would NOT trip verify-cache's "diff failed, run everything" safety
// branch. See scripts/tests/verify-cache.test.mjs for the behavioural proof.
function gitEnv() {
  const env = scrubGitEnv();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'GIT_PREFIX') delete env[key];
  }
  return env;
}

export function branchDiffFiles(cwd) {
  const env = gitEnv();
  const base = spawnSync('git', ['merge-base', 'HEAD', 'main'], {
    cwd,
    encoding: 'utf8',
    env,
    windowsHide: true,
  });
  if (base.error || base.status !== 0) return null;
  const baseSha = base.stdout.trim();
  const r = spawnSync('git', ['diff', '--name-only', '--no-renames', baseSha, 'HEAD'], {
    cwd,
    encoding: 'utf8',
    env,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return null;
  return r.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(toPosix);
}

// --- Contention guard ----------------------------------------------------
// A co-running GPU generation hammers CPU/disk and is the documented cause of
// "Worker exited unexpectedly" crashes and 250s+ environment-setup stalls in
// the test legs. When we detect a busy GPU we throttle test concurrency (soft —
// warn + dial down, never block).

// Utilisation-only, deliberately (#2164): VRAM occupancy does NOT count as
// contention. The failure this guard prevents is fs/tmpdir and CPU
// contention from *active* work (docs/features/archive/45-vitest-pool-tuning.md:
// tmpdir contention, AV/OneDrive interleaving, pool pressure) — a model
// parked in VRAM burns no CPU and touches no tmpdir. This box deliberately
// keeps models resident (PRELOAD_KOKORO, the button-loaded Qwen Base), so a
// residency trigger would pin LOW_CONCURRENCY=1 near-permanently while
// preventing no crash. The #2164 incident's busy card was at 91% util —
// squarely inside what max-across-GPUs already catches below. Host RAM
// pressure (that incident also had Ollama holding ~14GB of system RAM) is
// real contention neither utilisation nor VRAM occupancy measures — known
// out of scope, not implemented.
//
// Exported so run-golden-audio.mjs's own bless-time contention warning shares
// this exact value instead of redeclaring it (#2164 review finding 4) — two
// independent `= 40`s meant raising one could silently leave the other
// stale despite a comment claiming they mirror.
export const GPU_BUSY_THRESHOLD = 40; // % utilization

// Parse the first GPU's utilization (%) from nvidia-smi CSV output. Returns a
// number, or null if unparseable / no GPU line.
export function parseNvidiaSmiUtil(stdout) {
  if (!stdout) return null;
  const firstLine = stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)[0];
  if (!firstLine) return null;
  const n = Number.parseInt(firstLine.split(',')[0].trim(), 10);
  return Number.isFinite(n) ? n : null;
}

// Max utilization (%) across EVERY GPU line in nvidia-smi CSV output — unlike
// parseNvidiaSmiUtil above, which deliberately stays a single-line parser: that
// is its documented contract (see its own doc comment; #2036 chose not to
// widen it), and this function composes over it rather than duplicating it —
// re-applying parseNvidiaSmiUtil one line at a time and taking the max. On a
// multi-GPU box the busy card is not always index 0 (#2164: this dev box is
// cuda:0 4070 8GB idle / cuda:1 5070 Ti 16GB busy) — a first-line-only read
// misses exactly the contention this guard exists to catch. Lives here (moved
// from a local copy in run-golden-audio.mjs, #2036) so both callers share one
// implementation; run-golden-audio.mjs now imports this rather than keeping
// its own. Returns the max over every parseable line, or null when none parse.
export function maxNvidiaSmiUtil(stdout) {
  if (!stdout) return null;
  const lines = stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  let max = null;
  for (const line of lines) {
    const util = parseNvidiaSmiUtil(line);
    if (util !== null && (max === null || util > max)) max = util;
  }
  return max;
}

// Pure decision seam (#2164): given raw nvidia-smi stdout, decide contention.
// Split out from detectGpuContention so the decision is unit-testable without
// spawning a real nvidia-smi — mirrors how run-golden-audio.mjs already splits
// gpuBusyWarningFor out of warnIfGpuBusyForBless.
export function gpuContentionFor(stdout) {
  const util = maxNvidiaSmiUtil(stdout);
  return { busy: util !== null && util >= GPU_BUSY_THRESHOLD, util };
}

// Returns { busy, util }. nvidia-smi absent / errors → { busy:false, util:null }
// (e.g. CI ubuntu runners, non-NVIDIA boxes). Cheap (~100ms).
//
// The `--query-gpu=utilization.gpu` argument is load-bearing and must request
// ONLY that field: both parseNvidiaSmiUtil and maxNvidiaSmiUtil blindly read
// the FIRST CSV column of each line as the utilization percentage. Widening
// the query — e.g. to `index,utilization.gpu`, the richer shape #2164's own
// issue body pastes ("1, NVIDIA GeForce RTX 5070 Ti, 91 %, 15455 MiB") — would
// shift that first column to the GPU index (0/1, always under threshold) and
// silently reintroduce #2164's always-idle bug through the query string
// instead of the parser. Pinned by a source-regex test in
// scripts/tests/verify-cache.test.mjs.
function detectGpuContention() {
  const r = spawnSync(
    'nvidia-smi',
    ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'],
    { encoding: 'utf8', timeout: 5000, windowsHide: true },
  );
  if (r.error || r.status !== 0) return { busy: false, util: null };
  return gpuContentionFor(r.stdout);
}

// A co-running vitest/verify-cache battery from a SIBLING worktree is a
// documented cause of "Worker exited unexpectedly" fork-pool crashes even
// when the GPU is idle — the GPU probe above catches a generation run, not
// this. Observed 2026-09-01: six worktrees each running a full test:server
// battery concurrently (docs/features/archive/45-vitest-pool-tuning.md,
// [[r_vitest_pool_crash_low_concurrency]]/[[r_wedged_precommit_pileup]] in
// working-practice notes). Same soft throttle as the GPU guard: warn + dial
// down LOW_CONCURRENCY, never block.
//
// Threshold is 1 (any OTHER matching process) rather than a higher count:
// the crashes in the record above were reported with as few as two
// concurrent full batteries, not just under heavy pileups.
export const SIBLING_CONTENTION_THRESHOLD = 1;

// Pure decision seam, mirrors gpuContentionFor: given raw PID-list stdout
// (one PID per line, as emitted by the PowerShell probe below) and this
// process's own PID, decide contention. Unit-testable without spawning
// PowerShell.
export function siblingContentionFor(stdout, ownPid) {
  if (!stdout) return { busy: false, count: 0 };
  const count = stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number.parseInt(s, 10))
    .filter((pid) => Number.isFinite(pid) && pid !== ownPid).length;
  return { busy: count >= SIBLING_CONTENTION_THRESHOLD, count };
}

/** Returns true if any selected step is affected by LOW_CONCURRENCY.
 *  These are the vitest-backed steps: `LOW_CONCURRENCY` is read by
 *  `vitest.config.ts` / `server/vitest.config.ts` and by nothing else, so
 *  pytest, Pester, Playwright and node:test steps are all unaffected.
 *
 *  `test:pinokio` used to be listed here and is deliberately NOT: it spawns
 *  `node --test` (`scripts/run-pinokio-tests.mjs`), the identical runner
 *  `test:hooks` (`scripts/run-hooks-tests.mjs`) uses, and `test:hooks` was
 *  never listed. Neither reads `LOW_CONCURRENCY`, so no throttle is lost
 *  either way — this is consistency only, so that the set means exactly
 *  "vitest-backed" rather than "vitest-backed, plus one node:test step by
 *  accident". */
function hasVitestStep(selectedSteps) {
  const vitestStepNames = new Set(['test', 'test:server', 'test:server-slow']);
  return selectedSteps.some((step) => vitestStepNames.has(step.name));
}

// Returns { busy, count }. PowerShell absent / errors (non-Windows CI
// runners) → { busy:false, count:null } — same fallback shape as
// detectGpuContention. Cheap (~150-300ms): one Get-CimInstance query.
function detectSiblingContention() {
  const r = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      "(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | " +
        "Where-Object { $_.CommandLine -match 'vitest|verify-cache\\.mjs' } | " +
        'Select-Object -ExpandProperty ProcessId) -join "`n"',
    ],
    { encoding: 'utf8', timeout: 5000, windowsHide: true },
  );
  if (r.error || r.status !== 0) return { busy: false, count: null };
  return siblingContentionFor(r.stdout, process.pid);
}

// Tool fingerprints — strings that change when the relevant tool's
// availability or version changes. Used to invalidate the cache when a user
// installs/upgrades Pester, or bootstraps the pytest venv, replaces its
// interpreter, or changes its pytest version.
// (Neither skip is ever cached: Pester exits 1, a sidecar skip is SKIP_EXIT_CODE.)

// Same selection as scripts/tests/run.ps1 (highest Pester 5.x, via the shared
// select-pester5.ps1) under the shell run-powershell.mjs picks (pwsh first,
// else Windows PowerShell), so the fingerprint moves exactly when the Pester
// that actually runs changes. `spawn` and `lib` are parameters only so tests can
// pin the shell order and the failed-load path without installing anything.
export function pesterFingerprint(
  spawn = spawnSync,
  lib = join(dirname(fileURLToPath(import.meta.url)), 'lib', 'select-pester5.ps1'),
) {
  const script =
    "$ErrorActionPreference = 'Stop'; " +
    `. '${lib.replace(/'/g, "''")}'; ` +
    '$m = Select-Pester5Module -Modules (Get-Module -ListAvailable -Name Pester); ' +
    "if ($m) { \"$($m.Version)|$($m.Path)\" } else { 'unavailable' }";
  for (const shell of ['pwsh', 'powershell']) {
    // -ExecutionPolicy Bypass as run-powershell.mjs passes it: Windows
    // PowerShell 5.1's default (Restricted) blocks the dot-source above.
    const r = spawn(shell, ['-ExecutionPolicy', 'Bypass', '-NoProfile', '-Command', script], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    // A shell that cannot be spawned (ENOENT, EACCES, EFTYPE, ...) falls
    // through to the next, as run-powershell's which() does. A timeout does not
    // (pwsh resolved, so the runner would use it), and neither does a failed
    // load: it must not read as "no Pester" ('unavailable').
    if (r.error && r.error.code !== 'ETIMEDOUT') continue;
    if (r.error) return `error:${r.error.code ?? 'spawn'}`;
    if (r.status !== 0) return `error:exit${r.status}`;
    return (r.stdout ?? '').trim() || 'error:empty';
  }
  return 'unavailable';
}

// I2 (#2146 review): this used to hardcode the Windows venv layout
// (server/tts-sidecar/.venv/Scripts/python.exe), so on a POSIX box the
// fingerprint was the literal string 'unavailable' forever — bootstrapping
// the venv there never changed the fingerprint, so this step would report
// [cached] and never actually run post-bootstrap. Reuses
// run-sidecar-tests.mjs's own platform branch (resolveVenvPython) instead of
// duplicating the win32/posix ternary here. sidecarDir/platform are
// parameters (not read from process.cwd()/process.platform inline) purely so
// the test suite can pin the POSIX path without needing to run on POSIX.
export function sidecarFingerprint(
  sidecarDir = join(process.cwd(), 'server', 'tts-sidecar'),
  platform = process.platform,
) {
  const py = resolveVenvPython(sidecarDir, platform);
  if (!py) return 'unavailable';
  let mtime = '';
  try {
    mtime = String(statSync(py).mtimeMs);
  } catch {
    mtime = '0';
  }
  const r = spawnSync(py, ['-m', 'pytest', '--version'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return `present:${mtime}:no-pytest`;
  const ver = ((r.stdout ?? '') + (r.stderr ?? '')).trim().split(/\r?\n/)[0];
  return `${mtime}:${ver}`;
}

// Full tracked-plus-untracked-non-ignored file list, used to hash every
// step's input files below. `--cached` reads the same index stagedDiffFiles()
// does, so it inherits the same #2216 property: gitEnv() does not scrub
// GIT_INDEX_FILE, so during an in-flight `git commit -a` this reads the
// hook's TEMPORARY index (e.g. `.git/index.lock`), not `.git/index` — an
// unstated side effect of composing scrubGitEnv() uniformly across every
// function in this file, not something this function was written for on
// purpose. It fails safe either way: if that temp index isn't readable at
// the moment this runs, `r.status !== 0` and this returns `null`, and the
// caller below (`if (!fileList)`) falls back to running every step uncached
// rather than hashing against a wrong or incomplete file list.
function gitFileList(cwd) {
  const r = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    cwd,
    encoding: 'utf8',
    env: gitEnv(),
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return null;
  return r.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(toPosix);
}

function pickLockHashes(absRoot, which) {
  const out = {};
  if (which.includes('root')) {
    out.root = hashFile(join(absRoot, 'package-lock.json'));
  }
  if (which.includes('server')) {
    out.server = hashFile(join(absRoot, 'server', 'package-lock.json'));
  }
  return out;
}

function formatSecs(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

// Top-level orchestrator. Returns process exit code.

// Vitest fork-pool worker crash max attempts. Roughly 30% of runs on this dev box
// (and reported cross-platform) suffer TWO crashes in a single step under
// resource contention — a single retry (2 total attempts) is exhausted ~50% of
// the time. Evidence: #2192 implementation branch (4 occurrences in ~13 full
// server-suite runs). A cap of 3 total attempts (1 initial + 2 retries) lets
// nearly every run that crashes succeed; 4+ adds no practical value and risks
// masking a deeper instability. (A genuine test failure is never retried — only
// a crash signature that matches isVitestPoolCrash does.)
const MAX_POOL_ATTEMPTS = 3;

/* Vitest fork-pool steps that can suffer a transient WORKER crash (the process
   dies) under resource contention (busy GPU / a parallel session) — distinct
   from a red test. These warrant up to MAX_POOL_ATTEMPTS automatic attempts
   (1 initial + 2 retries). See issue #848 + docs/features/archive/45-vitest-pool-tuning.md. */
const RETRIABLE_POOL_STEPS = new Set(['test:server', 'test:server-slow']);

/** True iff `stderr` carries a vitest fork-pool PROCESS crash signature (a worker
    died), as opposed to a normal test failure. A real test failure must NOT match
    — retrying that would mask a flaky test. */
export function isVitestPoolCrash(stderr) {
  return /Worker exited unexpectedly|Worker forks emitted error|\[vitest-pool\]/i.test(
    stderr || '',
  );
}

// Pre-commit (--scope-staged) only: for these two steps, run vitest's own
// `--changed` selection against HEAD instead of the full suite. A step still
// runs in full under --scope-branch (pre-push) and in CI — this is a
// pre-commit-speed optimisation layered on TOP of the existing whole-step
// cache/scope skip above, not a replacement for it: that skip is all-or-
// nothing per step (any touched file under the step's globs reruns the WHOLE
// suite), which is what turns a one-file server commit into a multi-minute
// (or, under sibling contention, multi-hour) run. `--changed HEAD` picks up
// staged AND unstaged changes vs HEAD, which covers the staged diff
// --scope-staged itself is already keyed on. The retry-crash lookup in
// RETRIABLE_POOL_STEPS still keys on the ORIGINAL step name (`retryKey`
// below) — a narrower `--changed` run is exactly as crash-prone as a full one.
const CHANGED_ONLY_NPM_SCRIPT = {
  test: 'test:changed',
  'test:server': 'test:server:changed',
};

// --- Part 2 (ops-72): per-step-total / per-pipeline-total time budgets ----
//
// A prior incident measured a hang of up to 4h34m, non-progressing. Budget
// SHAPE is settled by the design doc (see docs/superpowers/specs/
// 2026-09-05-commit-gate-rebalance-design.md, "Part 2 — No run outlives a
// budget"): per-step TOTAL across all retries of that step, not per-attempt
// — a per-attempt shape composes multiplicatively (attempts x minutes) and
// is why an earlier draft's 20-minute-per-attempt figure false-positived
// constantly. These two knobs are env-overridable interim defaults; the
// self-calibrating target design below replaces both with
// max(FLOOR, K x lastGreenDurationMs) wherever a qualified baseline exists.
export const DEFAULT_STEP_TIMEOUT_MIN = 45;
export const DEFAULT_RUN_TIMEOUT_MIN = 180;

// K in max(FLOOR, K x lastGreenDurationMs). Chosen so the qualified #3025
// baseline (17.85 min at attempts: 1) lands almost exactly on the 45-min
// interim FLOOR (17.85 * 2.5 = 44.6 min) — i.e. today's static default is
// what this formula already converges to on this box.
const BUDGET_MULTIPLIER = 2.5;

// A budget calibrated at full concurrency is too tight once LOW_CONCURRENCY
// has actually engaged for THIS run — serverMaxForks/frontendPoolCap
// (test-concurrency.mjs) halve the fork pool, which roughly doubles a
// vitest-backed step's own wall-clock time for the identical work. Without
// this, the throttle runPipeline applies to itself above (contention guard)
// makes its OWN step timeout fire on an otherwise-healthy, merely-slower
// run (PR #3260 review pass 1, B2). 2x is the reciprocal of the 2->1 fork
// halving, not a new tuned constant.
const LOW_CONCURRENCY_BUDGET_MULTIPLIER = 2;

function envMinutes(env, key, fallbackMin) {
  const raw = env ? env[key] : undefined;
  if (raw === undefined || raw === null || raw === '') return fallbackMin;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallbackMin;
}

/** max(FLOOR, K x qualifiedDurationMs) — the self-calibrating target shape.
    `qualifiedDurationMs` must already be null for an uncalibratable baseline
    (see qualifiedDurationFor below); this function never divides
    durationMs/attempts itself — a crashed attempt aborts early, so that
    division is not a meaningful per-attempt unit (design doc's worked
    example: crash/crash/pass gives durationMs:1220000, attempts:3; dividing
    yields a budget ~2.7x too tight against the true 1100s pass). */
export function computeBudgetMs(qualifiedDurationMs, floorMs, k = BUDGET_MULTIPLIER) {
  if (qualifiedDurationMs === null || qualifiedDurationMs === undefined) return floorMs;
  return Math.max(floorMs, k * qualifiedDurationMs);
}

/** The qualified (attempts === 1) lastGreenDurationMs for one step's cache
    entry, or null when uncalibratable: no entry, or an entry with
    attempts > 1 (a crash-inflated baseline — not representative of a
    typical run; falls back to FLOOR rather than being divided down). */
export function qualifiedDurationFor(cache, stepName) {
  const entry = cache && cache.steps ? cache.steps[stepName] : undefined;
  if (!entry || typeof entry.durationMs !== 'number') return null;
  if (entry.attempts !== 1) return null;
  return entry.durationMs;
}

/** The real per-step budget computation runPipeline uses — extracted so a
 *  test can assert the exact millisecond value directly (PR #3260 review
 *  pass 3, B9/B11: the tests that raced a real `npm run` subprocess against
 *  a wall-clock budget went flaky on a box where process-launch overhead
 *  alone — 565-698ms measured on Windows — is comparable to the fixture's
 *  own sleep duration; a formula bug like B5's should never depend on
 *  outracing real subprocess overhead to be provable). The PER-STEP budget is
 *  the one that still widens under throttle — the whole-pipeline budget never
 *  does (Castwright#3361; see the comment at its call site in runPipeline).
 *  It widens the FLOOR, not computeBudgetMs' result: a calibrated baseline
 *  recorded under throttle already absorbed it, so multiplying the result
 *  double-counts it (PR #3260 review pass 2, B5). */
export function computeStepBudgetMs(cache, stepName, floorMs, multiplier) {
  return computeBudgetMs(qualifiedDurationFor(cache, stepName), floorMs * multiplier);
}

/** The real whole-pipeline budget computation runPipeline uses — same
 *  extraction rationale as computeStepBudgetMs. `qualifiedRunDurationMs` is
 *  the SUM of the qualified baselines of only the steps this run will
 *  actually execute — out-of-scope and planned-`[cached]` steps excluded
 *  (see sumQualifiedRunDurationMs); 0 when nothing is
 *  calibratable, treated as null/uncalibrated per computeBudgetMs. The
 *  pipeline budget is never widened by throttle, calibrated or not: at this
 *  repo's real run size the floor term dominates, and a widened floor lands
 *  at 2x DEFAULT_RUN_TIMEOUT_MIN (360 min) — past the 273.8-min incident this
 *  budget exists to bound (Castwright#3361) — while multiplying the
 *  calibrated result instead double-counts a throttle a baseline recorded
 *  under throttle already absorbed (PR #3260 review pass 2, B5: measured 4x
 *  instead of the intended 2x). The calibration's own 2.5x headroom already
 *  covers the 2x fork halving. The per-step budget (computeStepBudgetMs)
 *  still widens under throttle and stays subordinate to the pipeline
 *  deadline via the `Math.min(...)` clamp in runPipeline. */
export function computeRunBudgetMs(qualifiedRunDurationMs, floorMs) {
  const qualified = qualifiedRunDurationMs > 0 ? qualifiedRunDurationMs : null;
  return computeBudgetMs(qualified, floorMs);
}

/** The whole-pipeline budget calibration sum runPipeline uses — same
 *  extraction rationale as computeStepBudgetMs. Sums the qualified
 *  baselines (`qualifiedDurationFor`, attempts === 1) of the steps where
 *  `include(step)` is true; null baselines contribute 0, exactly as the
 *  inline reduce did before this was extracted. `include` is how a run
 *  keeps steps it will never execute out of its budget: runPipeline's
 *  predicate excludes BOTH the steps the scope filter skips and the steps
 *  its stepPlan pre-pass planned as `'skip'` (cached) — a scoped run whose
 *  only in-scope step is `lint` must be calibrated on `lint`'s baseline,
 *  and a cached step's baseline must not inflate a run that will not
 *  execute it either (Castwright#3361, tasks 2–3). */
export function sumQualifiedRunDurationMs(cache, steps, include) {
  return steps.reduce((sum, s) => {
    if (!include(s)) return sum;
    const d = qualifiedDurationFor(cache, s.name);
    return d === null ? sum : sum + d;
  }, 0);
}

// Cap on the tail-keeping stderr accumulator below — mirrors spawnSync's old
// `maxBuffer: 64 * 1024 * 1024` for the retriable/piped-capture shape.
const MAX_STDERR_BUFFER = 64 * 1024 * 1024;

/** Accumulates stdout/stderr chunks up to `maxBytes`, keeping the TAIL when
    it overflows — not the head. isVitestPoolCrash's signature ("Worker
    exited unexpectedly") appears at the END of a crashed run's output, so a
    head-keeping accumulator silently loses the signal under exactly the
    high-output contention where crashes happen. */
function makeTailAccumulator(maxBytes) {
  let buf = Buffer.alloc(0);
  return {
    push(chunk) {
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))]);
      if (buf.length > maxBytes) buf = buf.subarray(buf.length - maxBytes); // keep the TAIL
    },
    toString() {
      return buf.toString('utf8');
    },
  };
}

// The child currently in flight, if any — tracked at module scope so a
// SIGINT/SIGTERM/SIGHUP handler registered once at the CLI entry point
// (below) can reach it. Steps run sequentially (never concurrently), so a
// single slot is enough; guarded by identity on clear so a stale reference
// from an already-finished step can never clobber a newer one.
let activeStepChild = null;

/** Kill the whole tree rooted at `child`, cross-platform — shared by the
 *  per-step timeout path and the SIGINT/SIGTERM/SIGHUP forwarding below, so
 *  there is exactly one place that knows how. Windows: `taskkill /T /F`
 *  (killTree, reap-stale-batteries.mjs). POSIX: SIGKILL the whole process
 *  GROUP via a negative pid — requires the child to have been spawned with
 *  `detached: true` (see runOnce below); `child.kill()` alone only reaps the
 *  immediate shell, exactly as this function's callers already document.
 *  Windows, once Node has seen the child exit (`exitCode`/`signalCode` set):
 *  no-op. Node released the process handle at that point, so `child.pid` may
 *  already belong to an unrelated process, and `/T` on a dead pid would reach
 *  none of the step's orphans anyway (#3695). POSIX keeps the group kill: a
 *  pgid cannot be reused while any member of the group is alive. */
function killStepChildTree(child, { windows = process.platform === 'win32', treeKill = killTree } = {}) {
  if (windows) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    treeKill(child.pid);
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone — nothing left to kill.
    }
  }
}

// Timeout re-sweep (#3695). After a step-timeout kill, if the child's 'close'
// has not fired within TIMEOUT_RESWEEP_GRACE_MS, re-walk the original tree and
// taskkill survivors; up to TIMEOUT_RESWEEP_MAX sweeps, then settle without
// 'close'. 2s: a clean kill closes in milliseconds, so 2s separates "straggler"
// from "normal" without making a hung step linger. 3 sweeps: the first catches
// the late-spawn race, the next two cover a survivor that itself spawns again.
// Worst case past the budget: the pre-kill snapshot runs BEFORE the kill, so it
// also delays the kill itself (~0.9s local / ~2.5s on CI typically; a wedged WMI
// makes one collectProcessSnapshot up to ~30.25s: a 15s timeout, one retry, a
// 250ms gap). Then killTreeFn (up to KILL_TIMEOUT_MS = 15s), the census's own
// snapshot, 4 graces (8s) and up to TIMEOUT_RESWEEP_MAX re-sweep snapshots (each
// up to ~30.25s) plus a killTree spawn (up to 15s) per target. Typical is a few
// seconds; the wedged worst case is minutes, not the grace arithmetic alone.
// That pre-kill delay is accepted deliberately (#3952, owner decision
// 2026-10-31): it only hits a step that has already timed out, and a shorter or
// post-kill snapshot would weaken this re-sweep. The budget tests stub it
// (withInstantCensus, #3917) for speed; the real-process timeout tests run
// it under KILL_PATH_BOUND_MS, and C3 times the query itself.
export const TIMEOUT_RESWEEP_GRACE_MS = 2000;
export const TIMEOUT_RESWEEP_MAX = 3;
// Whether the step root's pid can be trusted comes from Node itself, not from
// a time window: until Node has processed the root's exit it holds the root's
// process handle, so the pid cannot be reused and a live row under it IS the
// root. From the 'exit' event on (`exitedAt`, taken in the listener) the handle
// is released, so a live holder of that pid is NEVER the root. libuv closes the
// handle only after the listener has run, so a recycled holder, and anything it
// spawns, starts no earlier than `exitedAt`; a genuine child of the root was
// created while the root lived, so before it. The walk therefore follows a
// root -> child edge after the exit only for a child started strictly before
// `exitedAt` (a same-ms genuine child is lost: fails closed).

/** The start-ordered walk shared by snapshotTree and resweepTree, so the
 *  pre-kill closure and the re-sweep's cannot drift apart (#3695). Breadth-first
 *  from `seeds` over `rows`, following a parent -> child edge only when the
 *  child started no earlier than the parent (`>=`: `taskkill /T`'s own
 *  ordering, ties included). An orphan keeps its dead parent's pid as its
 *  ppid, so without this an unrelated process that merely names a recycled pid
 *  would be followed. `parentStart(pid)` gives the bound for `pid`'s children
 *  (null: follow none, so an unknown start fails closed); the root's edges also
 *  take the `exitedAt` cap above. Returns the reached pids, seeds excluded. */
function startOrderedDescendants(seeds, rows, { parentStart, rootPid, exitedAt }) {
  const childrenByPpid = new Map();
  for (const r of rows) {
    if (!childrenByPpid.has(r.ppid)) childrenByPpid.set(r.ppid, []);
    childrenByPpid.get(r.ppid).push(r);
  }
  const reached = new Set();
  const visited = new Set(seeds);
  const queue = [...seeds];
  while (queue.length > 0) {
    const current = queue.shift();
    const min = parentStart(current);
    if (min == null) continue;
    const before = current === rootPid ? exitedAt : null;
    for (const child of childrenByPpid.get(current) ?? []) {
      if (visited.has(child.pid)) continue;
      if (child.startedAt == null || child.startedAt < min) continue;
      if (before != null && child.startedAt >= before) continue;
      visited.add(child.pid);
      reached.add(child.pid);
      queue.push(child.pid);
    }
  }
  return reached;
}

/** Pre-kill record of `rootPid`'s descendant closure: pid -> { startedAt,
 *  approx }, so the re-sweep can tell a surviving member from a recycled pid
 *  and seed its walk from intermediates that die in the kill. Built with the
 *  same start-ordered walk as the re-sweep. The root's start is its live row's
 *  only while `exitedAt` is null (see above; the snapshot is synchronous, so
 *  the 'exit' cannot be processed mid-snapshot); otherwise, or when the
 *  snapshot fails, it is `spawnedAt` (taken just before spawn, so <= the real
 *  creation time), a lower bound flagged `approx` that keeps the ordering
 *  check armed. Best-effort, never throws. */
function snapshotTree(snapshotFn, rootPid, spawnedAt, exitedAt) {
  const known = new Map();
  let rootStart = null;
  try {
    const rows = snapshotFn(rootPid);
    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const liveRootStart = exitedAt == null ? byPid.get(rootPid)?.startedAt : null;
    if (liveRootStart != null) rootStart = liveRootStart;
    const rootBound = rootStart ?? spawnedAt;
    const reached = startOrderedDescendants([rootPid], rows, {
      parentStart: (pid) => (pid === rootPid ? rootBound : (byPid.get(pid)?.startedAt ?? null)),
      rootPid,
      exitedAt,
    });
    for (const pid of reached) known.set(pid, { startedAt: byPid.get(pid).startedAt, approx: false });
  } catch {
    // Best-effort — the root alone still seeds the walk.
  }
  known.set(rootPid, rootStart != null ? { startedAt: rootStart, approx: false } : { startedAt: spawnedAt, approx: true });
  return known;
}

/** One re-sweep: snapshot now, expand the closure from every pre-kill pid
 *  (a dead intermediate's orphaned children keep their ParentProcessId on
 *  Windows, so they are found by walking FROM the dead pid), drop pids that
 *  were recycled to an unrelated process (alive with a different start), never
 *  touch pid 0 / this process / its ancestors, and taskkill the rest. Returns
 *  the pids it targeted.
 *
 *  The root is a live seed only while `exitedAt` is null, and then its live
 *  start replaces a `spawnedAt` bound (a failed pre-kill snapshot) since that
 *  row is provably the root; an exact recorded start must still match. After
 *  the exit it is a dead seed whose edges `exitedAt` caps. Every target is
 *  reached through start-ordered edges from a seed the start-ordered pre-kill
 *  walk recorded, so none can predate the root. */
function resweepTree({ known, rootPid, snapshotFn, sweepKillFn, exitedAt }) {
  let rows;
  try {
    rows = snapshotFn(rootPid);
  } catch {
    return [];
  }
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const protectedPids = new Set([0, process.pid, ...ownAncestryPids(rows)]);
  const seeds = [];
  const closure = new Set();
  for (const [seed, rec] of known) {
    const live = seed === rootPid && exitedAt != null ? null : byPid.get(seed);
    if (live) {
      const genuine =
        rec.approx
          ? live.startedAt != null && live.startedAt >= rec.startedAt
          : live.startedAt === rec.startedAt;
      if (!genuine) continue; // alive under the same pid with a different start => recycled
      closure.add(seed);
    }
    seeds.push(seed);
  }
  const reached = startOrderedDescendants(seeds, rows, {
    parentStart: (pid) =>
      (pid === rootPid && exitedAt != null ? null : byPid.get(pid)?.startedAt) ?? known.get(pid)?.startedAt ?? null,
    rootPid,
    exitedAt,
  });
  for (const pid of reached) closure.add(pid);
  const targets = [...closure].filter((pid) => !protectedPids.has(pid));
  for (const pid of targets) {
    try {
      sweepKillFn(pid);
    } catch {
      // Best-effort — a kill that throws must not stop the remaining ones.
    }
  }
  return targets;
}

/** Run one pipeline step (`npm run <npmScript>`) and return
    `{ code, attempts, timedOut }` — `attempts` is how many times the
    underlying process actually ran (always 1 for a non-retriable step).
    `timeoutMs` is the step's TOTAL budget shared across every retry, not a
    per-attempt allowance — a step or the whole pipeline breaching it is
    killed via `taskkill /PID <pid> /T /F` (never `child.kill()`: under
    `shell: true` the real process tree is
    `cmd.exe -> npm.cmd -> node(npm) -> node(vitest) -> N forks`, and
    `child.kill()` only reaps the shell, leaving the fork pool running), then
    swept by reap-stale-batteries.mjs's runCensus() so a fork whose parent
    PID link died before `/T`'s walk reached it still gets caught. A timeout
    is classified BEFORE the crash-retry check — a timed-out step must never
    be retried as a vitest pool crash. Retriable pool steps stream stdout
    LIVE but CAPTURE stderr (tail-kept, see makeTailAccumulator) so a
    fork-pool crash can be detected and the step retried; every other step
    inherits both streams unchanged. `retryKey` is the step's cache/identity
    name, used to look up RETRIABLE_POOL_STEPS/isVitestPoolCrash — it can
    differ from `npmScript` when CHANGED_ONLY_NPM_SCRIPT substitutes a
    different underlying script. */
export async function runStepProcess(
  npmScript,
  {
    cwd,
    env,
    retryKey = npmScript,
    timeoutMs = DEFAULT_STEP_TIMEOUT_MIN * 60 * 1000,
    // Injectable purely so the timeout re-sweep (#3695) is testable without a
    // real race; nothing in production passes them. `snapshotFn` is called with
    // the step root's pid so a test can build rows relative to it (the real
    // collectProcessSnapshot destructures its first arg and ignores a number).
    killTreeFn = killStepChildTree,
    snapshotFn = collectProcessSnapshot,
    sweepKillFn = killTree,
    censusFn = runCensus,
    logFn = (m) => process.stderr.write(m),
    windows = process.platform === 'win32',
    resweepGraceMs = TIMEOUT_RESWEEP_GRACE_MS,
    resweepMax = TIMEOUT_RESWEEP_MAX,
  } = {},
) {
  const deadline = Date.now() + timeoutMs;

  const runOnce = (capture) =>
    new Promise((settlePromise) => {
      const spawnedAt = Date.now();
      const child = spawn('npm', ['run', npmScript], {
        cwd,
        shell: true,
        env,
        windowsHide: true,
        // On POSIX, `detached: true` makes the shell the leader of its own
        // process group (setsid) without backgrounding it (we still await
        // its 'close' event normally) — that's what lets killStepChildTree
        // reach the whole `sh -c npm run ... -> npm -> node -> forks` tree
        // via a negative-pid signal, the same shape stop-app.mjs already
        // uses for the production server/sidecar. Windows has no
        // process-group equivalent; `taskkill /T /F` walks by parent PID
        // instead, so `detached` is left at its default there. NOTE: this
        // also takes the child out of the terminal's foreground process
        // group on POSIX — see the module-level SIGINT/SIGTERM handlers at
        // the CLI entry point below, which exist specifically to forward an
        // operator's Ctrl+C into this now-detached tree rather than leaving
        // it orphaned.
        ...(process.platform === 'win32' ? {} : { detached: true }),
        ...(capture ? { stdio: ['inherit', 'inherit', 'pipe'] } : { stdio: 'inherit' }),
      });
      activeStepChild = child;
      // When Node saw the root exit: from then on child.pid may be reused (see
      // the comment above startOrderedDescendants), so the timeout path stops
      // trusting it.
      let exitedAt = null;
      child.on('exit', () => {
        exitedAt = Date.now();
      });

      const stderrAcc = capture ? makeTailAccumulator(MAX_STDERR_BUFFER) : null;
      if (capture && child.stderr) {
        child.stderr.on('data', (chunk) => stderrAcc.push(chunk));
      }

      let settled = false;
      let timedOut = false;
      const remainingMs = Math.max(0, deadline - Date.now());
      let resweepTimer = null;
      const timer = setTimeout(() => {
        if (settled) return; // the step closed right at the deadline — nothing left to kill or reclassify
        timedOut = true;
        // Timeout path only (#3695): record the tree BEFORE the kill. `taskkill
        // /T` is a one-instant snapshot, and once the root dies a survivor's
        // chain back to it is cut (its parent pid is a dead process no later
        // snapshot lists), so a walk from the root pid alone cannot reach it.
        // The pre-kill closure supplies the intermediate pids to seed the
        // re-sweep's walk. The normal path never reaches this timer's body.
        // The kill delay this costs is accepted (#3952); see the note above
        // TIMEOUT_RESWEEP_GRACE_MS.
        const known = windows ? snapshotTree(snapshotFn, child.pid, spawnedAt, exitedAt) : null;
        // Windows: once the root has exited its pid may be an unrelated
        // process's, and `/T` from a dead pid reaches none of its orphans; the
        // re-sweep walks them from the dead root instead. POSIX: the group kill.
        if (!(windows && exitedAt != null)) killTreeFn(child);
        try {
          // Provably-orphaned only (dead parent), and ONLY roots from this
          // step's own pre-kill closure (`known`): the census is machine-wide,
          // and this sweep runs from pre-push (`--steps test:sidecar`), so an
          // unscoped kill would reap every other lane's orphaned battery
          // (#4222). Deliberately without the pre-push reap's stalled-rate
          // guard: this step's own orphans were busy when the timeout killed
          // their parent. POSIX has no `known` (group kill), so it restricts
          // to nothing.
          censusFn({ kill: true, killReasons: ['orphaned-unreachable'], restrictTo: known ?? new Map() });
        } catch {
          // Best-effort — never let the reaper sweep mask the timeout outcome.
        }
        // 'close' normally fires within milliseconds of the kill. If it has
        // not after a grace, a descendant spawned after the kill's snapshot is
        // still holding the inherited stderr pipe: re-walk and kill it, a
        // bounded number of times, then settle as a timeout anyway so the
        // budget is honoured. POSIX has no re-sweep (the process-group SIGKILL
        // already covers late children), but keeps the final settle bound for a
        // descendant that escaped the group (setsid) while holding the pipe.
        const sweepsAllowed = windows ? resweepMax : 0;
        let lastTargets = [];
        const step = (k) => {
          resweepTimer = setTimeout(() => {
            if (settled) return;
            if (k >= sweepsAllowed) {
              const alive = lastTargets.filter((p) => pidIsAlive(p));
              logFn(
                `[timeout] ${npmScript}: 'close' not seen after the kill and ${k} re-sweep(s); ` +
                  `settling as a timeout without it. Surviving pids still holding the step's pipe: ` +
                  `${alive.length > 0 ? alive.join(', ') : 'none identified'}\n`,
              );
              child.stderr?.destroy();
              finish(1);
              return;
            }
            lastTargets = resweepTree({ known, rootPid: child.pid, snapshotFn, sweepKillFn, exitedAt });
            step(k + 1);
          }, resweepGraceMs);
        };
        step(0);
      }, remainingMs);
      if (typeof timer.unref === 'function') timer.unref();

      const finish = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(resweepTimer);
        if (activeStepChild === child) activeStepChild = null;
        const stderr = stderrAcc ? stderrAcc.toString() : '';
        if (stderr) process.stderr.write(stderr); // captured stderr isn't echoed live — surface it
        settlePromise({ code: code ?? 1, stderr, timedOut });
      };

      child.on('close', (code) => finish(code));
      child.on('error', () => finish(1));
    });

  if (!RETRIABLE_POOL_STEPS.has(retryKey)) {
    const res = await runOnce(false);
    return { code: res.code, attempts: 1, timedOut: res.timedOut };
  }
  let lastRes = null;
  for (let attempt = 1; attempt <= MAX_POOL_ATTEMPTS; attempt += 1) {
    const res = await runOnce(true);
    lastRes = res;
    if (res.timedOut) {
      // Classified BEFORE the crash-retry check, on purpose: a timeout is a
      // distinct outcome, never a crash-retry candidate.
      return { code: res.code, attempts: attempt, timedOut: true };
    }
    if (res.code === 0 || !isVitestPoolCrash(res.stderr)) {
      return { code: res.code, attempts: attempt, timedOut: false }; // success or a genuine red test (not a crash)
    }
    if (attempt < MAX_POOL_ATTEMPTS) {
      console.log(
        `[retry] ${retryKey} — vitest fork-pool crash ("Worker exited unexpectedly"), not a test failure; re-running (attempt ${attempt + 1} of ${MAX_POOL_ATTEMPTS})`,
      );
    }
  }
  // Exhausted all MAX_POOL_ATTEMPTS attempts on crashes — return the last exit code
  return { code: lastRes.code, attempts: MAX_POOL_ATTEMPTS, timedOut: false };
}

// Unconditional local checks (#3140) --------------------------------------
//
// These scripts run on EVERY full `npm run verify` - never `[cached]`, never
// scope-skipped, and never as a `STEPS[]` entry. WHY they cannot live in
// STEPS[]: `scripts/ci-scope.mjs` auto-derives a `step_<slug>` scope key for
// every STEPS[] entry (computeScopes/slugFor), and
// scripts/tests/workflow-wiring.test.mjs's "every emitted scope key is
// referenced by the workflow" test then requires that key to be referenced by
// an `if:` condition in .github/workflows/verify.yml - while that same file's
// "register citation check: must be unconditional (no if: guard) - #3122" test
// requires the CI step for this exact check to have NO `if:` at all. A STEPS[]
// entry would force those two tests into direct contradiction.
//
// WHY unconditional-and-uncached rather than a step: the checker
// (scripts/check-register-citations.mjs) scans the WHOLE git-tracked tree for
// register-row citations, so no diff-scope and no input-glob set can predict
// whether one broke. Reached only via `test:hooks`, a diff touching any file
// outside that step's globs printed `test:hooks [cached]` and left a broken
// citation stale-green locally - #3140's local-wiring gap (#1847 is the same
// trap shape, one step further out).
//
// The same reasoning covers `check:plan-numbers` (#4582, scripts/check-plan-numbers.mjs):
// it scans the WHOLE docs/features tree for duplicate plan numbers.
export const UNCONDITIONAL_LOCAL_CHECK_SCRIPTS = Object.freeze([
  'check:register-citations',
  'check:plan-numbers',
]);

// Runs each UNCONDITIONAL_LOCAL_CHECK_SCRIPTS entry through the SAME spawn
// mechanism (`runStepProcess`) the STEPS[] loop uses, and reports the SAME
// [run]/[pass]/[fail] shape - only the cache-hash and scope-filter machinery
// is absent. Returns the first non-zero exit code, failing the whole run
// exactly like a failed step; 0 when every check passed.
export async function runUnconditionalLocalChecks({ cwd, env }) {
  for (const script of UNCONDITIONAL_LOCAL_CHECK_SCRIPTS) {
    console.log(`[run] ${script} (unconditional)`);
    const t0 = Date.now();
    const { code } = await runStepProcess(script, { cwd, env, retryKey: script });
    const dt = Date.now() - t0;
    if (code !== 0) {
      console.log(`[fail] ${script} (exit ${code}, took ${formatSecs(dt)})`);
      return code;
    }
    console.log(`[pass] ${script} (took ${formatSecs(dt)})`);
  }
  return 0;
}

export async function runPipeline({ argv = [], cwd = process.cwd(), env = process.env } = {}) {
  const flags = parseFlags(argv);
  const validNames = STEPS.map((s) => s.name);
  let activeSteps = STEPS;
  if (flags.steps && flags.steps.length > 0) {
    const unknown = flags.steps.filter((n) => !validNames.includes(n));
    if (unknown.length > 0) {
      console.error(
        `[verify-cache] unknown step name(s): ${unknown.join(', ')}\n` +
          `[verify-cache] valid steps: ${validNames.join(', ')}`,
      );
      return 2;
    }
    const selected = new Set(flags.steps);
    activeSteps = STEPS.filter((s) => selected.has(s.name));
  }

  // Unconditional local checks (#3140) — run at the HEAD of the pipeline, so a
  // broken citation fails the run before any cached/skipped step can report
  // [pass] on stale evidence. Full runs only: a `--steps` run is a
  // deliberately narrow filter — package.json's verify:fast* scripts (manual,
  // developer-invoked) and `.husky/pre-push`'s own `--steps test:sidecar
  // --scope-branch` call both use it — and the same `flags.steps` condition
  // the selection block above uses is what distinguishes "full" from
  // "filtered". Deliberately NOT wrapped in a cache check or a scope check —
  // see runUnconditionalLocalChecks' own header for why both are impossible
  // here.
  if (!flags.steps || flags.steps.length === 0) {
    const checkCode = await runUnconditionalLocalChecks({ cwd, env });
    if (checkCode !== 0) return checkCode;
  }

  // Contention guard — if a generation run is hammering the GPU, throttle the
  // child test runs (soft: warn + dial down, never block). Skip the probe when
  // already throttled, explicitly disabled, or when no selected step is affected
  // by LOW_CONCURRENCY (vitest-only; pytest, Pester, Playwright are unaffected).
  const affectedByContention = hasVitestStep(activeSteps);
  if (affectedByContention && !env.SKIP_CONTENTION_CHECK && !lowConcurrency(env)) {
    const { busy, util } = detectGpuContention();
    if (busy) {
      console.log(`[contention] GPU busy (~${util}% util) — a generation run may be active.`);
      console.log(
        '[contention] Throttling test concurrency (LOW_CONCURRENCY=1). Set SKIP_CONTENTION_CHECK=1 to disable.',
      );
      env.LOW_CONCURRENCY = '1';
    }
  }
  if (affectedByContention && !env.SKIP_CONTENTION_CHECK && !lowConcurrency(env)) {
    const { busy, count } = detectSiblingContention();
    if (busy) {
      console.log(
        `[contention] ${count} sibling vitest/verify-cache process(es) already running — likely another worktree's test battery.`,
      );
      console.log(
        '[contention] Throttling test concurrency (LOW_CONCURRENCY=1). Set SKIP_CONTENTION_CHECK=1 to disable.',
      );
      env.LOW_CONCURRENCY = '1';
    }
  }

  // Scope filter (pre-commit / pre-push) — compute the diff once; per-step
  // skip happens at the top of the loop below. --scope-staged (staged diff)
  // and --scope-branch (branch-vs-main diff) are mutually exclusive scope
  // bases feeding the SAME per-step filter.
  let scopeDiff = null;
  let scopeShared = false;
  if (flags.scopeStaged) {
    scopeDiff = stagedDiffFiles(cwd);
    if (scopeDiff === null) {
      console.log('[scope] git diff --cached failed; running all selected steps');
    } else if (computeShared(scopeDiff)) {
      scopeShared = true;
      console.log('[scope] shared-scope change detected — all selected steps in scope');
    }
  } else if (flags.scopeBranch) {
    scopeDiff = branchDiffFiles(cwd);
    if (scopeDiff === null) {
      console.log('[scope] git merge-base/diff against main failed; running all selected steps');
    } else if (scopeDiff.length === 0) {
      console.log('[scope] no diff vs main — nothing in scope, selected steps will skip');
    } else if (computeShared(scopeDiff)) {
      scopeShared = true;
      console.log('[scope] shared-scope change detected — all selected steps in scope');
    }
  }

  // Will this run execute the step? The scope test is defined ONCE here —
  // after scopeDiff/scopeShared are known — and shared by BOTH the pipeline
  // budget sum below and the step loop's skip, so the two can never diverge
  // (Castwright#3361: a scoped run must budget only on in-scope steps).
  const outOfScope = (step) =>
    scopeDiff !== null && !scopeShared && !stepTouchedByDiff(step, scopeDiff);

  const cachePath = join(cwd, CACHE_FILENAME);
  let fileList = gitFileList(cwd);
  const nodeVer = process.version;
  const schemaVer = SCHEMA_VERSION;
  let cache = loadCache(cachePath);
  if (cache.schemaVersion !== schemaVer) {
    cache = { schemaVersion: schemaVer, steps: {} };
  }
  const hashOf = makeStatHashMemo(cwd); // run-wide; stat-validated, so never stale

  if (!fileList) {
    console.log('[verify-cache] git ls-files failed; running uncached');
  }

  // Castwright#3361 (task 3): plan every step this run could execute BEFORE the
  // pipeline budget is fixed, so the calibration sum can exclude steps that
  // will be skipped as `[cached]`, not only out-of-scope ones. This is the
  // per-step hash + decision, in ONE helper — the sole call site of
  // composeInputHash — and out-of-scope steps are never hashed. The pre-pass
  // result feeds the BUDGET ESTIMATE only. The step loop calls planStep again
  // as each step is about to start, because an earlier step can rewrite a
  // later step's inputs while it runs (Castwright#3393 review pass 2): the
  // run/skip decision and the hash written to the cache on a pass must
  // describe the inputs at that moment, so neither may come from the pre-pass
  // result. Both passes share ONE run-wide memo (`hashOf`) that re-validates
  // each file by stat on every lookup, so a rewritten file is re-hashed while
  // an unchanged one is read once per run, not once per step. The file SET
  // obeys the same rule (pass 3): an earlier step can also CREATE a file inside
  // this step's globs, so the loop re-takes `fileList` before each planStep —
  // the pre-pass list (taken once, up front) is only good for the estimate.
  function planStep(step) {
    const files = fileList ? selectStepFiles({ fileList, step }) : [];
    const entries = files.map((rel) => [rel, hashOf(rel)]);
    // Stat identity of the same files, for the #3413 post-run check: content
    // alone cannot tell an input that was edited and restored during a step
    // from one that never moved, a restore still moves mtime/ctime.
    // The lockfiles are hashed into currentHash too (pickLockHashes below), and
    // for the lockfile-only audit steps they are the ONLY input, so they join
    // the signature (#3413 review pass 2).
    const lockRels = [];
    if ((step.inputs.includeLockfiles ?? []).includes('root')) lockRels.push('package-lock.json');
    if ((step.inputs.includeLockfiles ?? []).includes('server')) lockRels.push('server/package-lock.json');
    const statSig = [...files, ...lockRels].map((rel) => `${rel}\0${statIdentity(join(cwd, rel))}`).join('\n');
    const lockHashes = pickLockHashes(cwd, step.inputs.includeLockfiles ?? []);
    const fp = step.toolFingerprint ? step.toolFingerprint() : null;
    const currentHash = composeInputHash({
      stepName: step.name,
      sortedFileEntries: entries,
      lockHashes,
      nodeVer,
      schemaVer,
      toolFingerprint: fp,
    });

    const action =
      fileList === null
        ? 'run'
        : decide({
            stepName: step.name,
            currentHash,
            cache,
            noCache: flags.noCache,
          });

    return { currentHash, action, statSig };
  }
  const stepPlan = new Map();
  for (const step of activeSteps) {
    if (outOfScope(step)) continue;
    stepPlan.set(step.name, planStep(step));
  }

  // Part 2 (ops-72) budgets — see the constants' own doc comments above for
  // the max(FLOOR, K x lastGreenDurationMs) shape. The whole-pipeline budget
  // is calibrated off the SUM of the qualified baselines of only the steps
  // this run will execute — active steps neither excluded by the shared
  // `outOfScope` predicate nor planned as `'skip'` (cached) by the `stepPlan`
  // pre-pass above (Castwright#3361) — falling back to the flat FLOOR when
  // nothing is calibratable, so the per-step-total shape composes additively
  // with this pipeline cap exactly as the design doc requires.
  const stepTimeoutFloorMs = envMinutes(env, 'CASTWRIGHT_STEP_TIMEOUT_MIN', DEFAULT_STEP_TIMEOUT_MIN) * 60 * 1000;
  const runTimeoutFloorMs = envMinutes(env, 'CASTWRIGHT_RUN_TIMEOUT_MIN', DEFAULT_RUN_TIMEOUT_MIN) * 60 * 1000;
  const qualifiedRunDurationMs = sumQualifiedRunDurationMs(
    cache,
    activeSteps,
    (s) => !outOfScope(s) && stepPlan.get(s.name).action !== 'skip',
  );
  // The whole-pipeline budget is NEVER widened by throttle, calibrated or not
  // (Castwright#3361). Widening the floor lands the budget at 2x
  // DEFAULT_RUN_TIMEOUT_MIN (360 min) under throttle — past the 273.8-min
  // incident this budget exists to bound — because the floor term dominates
  // at this repo's real run size (~45 min). Multiplying the calibrated term
  // instead double-counts a throttle a baseline recorded under throttle has
  // already absorbed (PR #3260 review pass 2, B5: measured 4x instead of the
  // intended 2x). The calibration's own 2.5x headroom already covers the 2x
  // fork halving (q = 44.9 min → 112 min; a throttled q ≈ 90 min → 225 min;
  // both under 273.8). The PER-STEP budget still widens under throttle
  // (computeStepBudgetMs with stepContentionMultiplier in the loop below) and
  // remains clamped by the pipeline deadline via the Math.min(...) there.
  const runBudgetMs = computeRunBudgetMs(qualifiedRunDurationMs, runTimeoutFloorMs);
  const runDeadline = Date.now() + runBudgetMs;

  for (const step of activeSteps) {
    if (outOfScope(step)) {
      console.log(`[skip] ${step.name} (out of scope)`);
      continue;
    }
    // The stepPlan pre-pass above only sized the budget (Castwright#3361 task
    // 3). Hash + decide again NOW (stat-validated lookups), so an earlier
    // step's mid-run edit to this step's inputs is seen; if it disagrees with the
    // plan, this decision wins and the budget is not recomputed. The file list
    // is re-taken too (only when the up-front listing succeeded — a failed
    // one keeps the whole run uncached, as announced above). A listing that
    // fails here nulls `fileList`, so this step and the rest of the run go
    // uncached, and the same notice is logged (once, since `fileList` stays
    // null from then on), exactly as if the up-front listing had failed.
    if (fileList !== null) {
      fileList = gitFileList(cwd);
      if (fileList === null) {
        console.log('[verify-cache] git ls-files failed; running uncached');
      }
    }
    const { currentHash, action, statSig } = planStep(step);

    if (action === 'skip') {
      console.log(`[cached] ${step.name} (input hash unchanged)`);
      continue;
    }

    if (Date.now() >= runDeadline) {
      console.log(
        `[timeout] pipeline run budget exceeded (${formatSecs(runBudgetMs)}) before starting ${step.name}`,
      );
      return 1;
    }

    // --changed HEAD only ever substitutes on an UNSHARED --scope-staged run
    // (pre-commit, one narrow diff) whose diff is known (scopeDiff !== null)
    // and is CONFINED to this step's own primary source tree with a safe
    // extension (see diffSafeForChangedOnly's own header — three rounds of
    // review found progressively narrower live gaps in scope-based checks,
    // which is why this is a positive allowlist, not an exclusion list).
    // `!scopeShared` is redundant with that allowlist today (nothing shared
    // — root manifest, .github/actions/** — can ever sit under src/ or
    // server/src/) but kept as cheap, self-documenting defense in depth.
    const changedOnlyScript =
      flags.scopeStaged &&
      !scopeShared &&
      scopeDiff !== null &&
      diffSafeForChangedOnly(step, scopeDiff)
        ? CHANGED_ONLY_NPM_SCRIPT[step.name]
        : undefined;
    if (changedOnlyScript) {
      console.log(`[run] ${step.name} (--changed HEAD only)`);
    } else {
      console.log(`[run] ${step.name}`);
    }
    // Only a vitest-backed step is actually slowed by LOW_CONCURRENCY (see
    // hasVitestStep's own doc comment) — widening a step this throttle
    // doesn't affect would just mask a genuine hang in it for longer.
    // See computeStepBudgetMs's own doc comment for why FLOOR is widened,
    // not the whole computed result.
    const stepContentionMultiplier =
      hasVitestStep([step]) && lowConcurrency(env) ? LOW_CONCURRENCY_BUDGET_MULTIPLIER : 1;
    const stepBudgetMs = Math.min(
      computeStepBudgetMs(cache, step.name, stepTimeoutFloorMs, stepContentionMultiplier),
      Math.max(0, runDeadline - Date.now()),
    );
    const t0 = Date.now();
    const { code, attempts, timedOut } = await runStepProcess(changedOnlyScript ?? step.name, {
      cwd,
      env: step.skipSignal ? { ...env, [step.skipSignal.env]: '1' } : env,
      retryKey: step.name,
      timeoutMs: stepBudgetMs,
    });
    const dt = Date.now() - t0;
    const attemptsNote = attempts > 1 ? `, ${attempts} attempts` : '';
    if (timedOut) {
      console.log(`[timeout] ${step.name} (exceeded budget after ${formatSecs(dt)}${attemptsNote})`);
      return code === 0 ? 1 : code;
    }
    // Not everything ran: not a failure, and never cached as green (#6614).
    if (step.skipSignal && code === step.skipSignal.exitCode) {
      console.log(`[skip] ${step.name} (some or all tests did NOT run; see the SKIP message above)`);
      continue;
    }
    if (code === 0) {
      console.log(`[pass] ${step.name} (took ${formatSecs(dt)}${attemptsNote})`);
      // A --changed-only pass covers a NARROWER set of tests than currentHash's
      // declared inputs claim to have verified — caching it under the full
      // step's hash would let a later --scope-branch/CI run (no diff since,
      // same hash) read [cached] and skip a full run that never actually
      // happened (review finding: this silently removed the full-suite net
      // pre-push and CI both depend on). Only a full run is cache-worthy.
      // The entry is keyed on the START-time hash, so it is written only if
      // the step's inputs hash the same after it finished: an input edited
      // while the step ran would otherwise be vouched for under its old
      // content (#3413). The file list is re-taken first — the step may have
      // created a file inside its own globs.
      if (fileList !== null && !changedOnlyScript) {
        fileList = gitFileList(cwd);
        // Content AND stat identity: an input edited then restored before the
        // step exited hashes the same but its mtime/ctime moved. Known limits:
        // two writes inside one filesystem timestamp tick (see ~:773) move
        // neither; and a file CREATED then DELETED inside the step's globs
        // while it runs is invisible to both the hash and statSig (absent at
        // both ends — only the parent directory's stat moves), e.g. switching
        // to a branch that only adds files and back during a long step. A
        // false green needs an end-state tree that fails in a way the
        // transient file hid. Directory stat identity in statSig was
        // considered and deliberately not done: it would stop caching any
        // step that creates/removes its own scratch files in an input dir, and
        // the per-step audit measured files, not directories.
        const end = fileList === null ? null : planStep(step);
        if (end === null) {
          console.log('[verify-cache] git ls-files failed; running uncached');
        } else if (end.currentHash !== currentHash || end.statSig !== statSig) {
          console.log(`[verify-cache] ${step.name} inputs changed while it ran; not caching`);
        } else {
          cache.steps[step.name] = {
            inputHash: currentHash,
            lastGreenAt: new Date().toISOString(),
            durationMs: dt,
            attempts,
          };
          saveCache(cachePath, cache);
        }
      }
    } else {
      console.log(`[fail] ${step.name} (exit ${code}, took ${formatSecs(dt)}${attemptsNote})`);
      return code;
    }
  }
  return 0;
}

// See scripts/lib/is-main-module.mjs (#2291) for the symlink/junction guard
// mechanism.
const isDirectInvocation = isDirectlyInvoked(import.meta.url);

if (isDirectInvocation) {
  // On POSIX, the in-flight step's child is `detached: true` (see
  // runStepProcess), which calls setsid() — the child becomes a new SESSION
  // leader with no controlling terminal, and its whole process group can be
  // SIGKILLed on timeout. Two consequences follow, both closed here:
  // Ctrl+C (SIGINT) or a `kill` (SIGTERM) sent to THIS process no longer
  // reaches the child on its own, since it's out of the terminal's
  // foreground process group; and closing the terminal / an SSH session
  // dropping delivers SIGHUP to THIS process's (old) session, never to the
  // child's (new) one (PR #3260 review pass 2, B7 — SIGHUP was missing from
  // an earlier round of this same fix, leaving the identical orphan outcome
  // reachable by a different, arguably more common, real-world trigger).
  // Forward all three into the active child's tree before this process
  // exits. Exit codes follow the POSIX shell convention (128 + signal
  // number) once there is no active child left to kill.
  const EXIT_CODE_FOR_SIGNAL = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
  for (const sig of Object.keys(EXIT_CODE_FOR_SIGNAL)) {
    process.on(sig, () => {
      if (activeStepChild) killStepChildTree(activeStepChild);
      process.exit(EXIT_CODE_FOR_SIGNAL[sig]);
    });
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, '..');
  const code = await runPipeline({ argv: process.argv.slice(2), cwd: repoRoot, env: process.env });
  process.exit(code);
}

// For tests that want to know the schema version / cache filename without
// hardcoding string literals.
//
// makeTailAccumulator + MAX_STDERR_BUFFER are the regression-test seam for
// Part 2's tail-keeping stderr accumulator (#3258): the test drives it
// directly with more than MAX_STDERR_BUFFER bytes, asserting the
// isVitestPoolCrash signature survives (i.e. the tail is kept, not the head).
export const _internals = {
  SCHEMA_VERSION,
  CACHE_FILENAME,
  toPosix,
  globToRegex,
  hasVitestStep,
  makeTailAccumulator,
  MAX_STDERR_BUFFER,
  killStepChildTree,
  LOW_CONCURRENCY_BUDGET_MULTIPLIER,
};


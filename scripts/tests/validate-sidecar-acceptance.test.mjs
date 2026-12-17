// Tests for the sidecar-acceptance-gate validator (ops-74 / #3050).
// Run via `npm run test:hooks` (node --test, no extra deps).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cleanGitEnv } from './verify-cache-test-support.mjs';
import {
  touchesSidecar,
  unquoteGitPath,
  parseFileList,
  parseRecordedRun,
  hasPassingRecordedRun,
  hasRegisterLink,
  parseRegisterLink,
  passesSidecarAcceptanceGate,
  helpMessage,
  loadRegisterRowIds,
  readRegisterRowIds,
  failureDetail,
  isVersionOnlyBump,
} from '../validate-sidecar-acceptance.mjs';

// Synthetic register row IDs, used ONLY as fixtures for this validator's
// regex. Composed at runtime instead of written literally because
// scripts/check-register-citations.mjs reads the literal "row <ID>" idiom in
// any tracked file as a CITATION of a real register row -- and these are not
// citations, they are inputs to a pattern. Written literally they made that
// checker exit 1 on the whole tree and, through it, disarmed its own
// mutation test (`CLI mutation: deleting Check C from fatalSections ...`),
// which proves its fatality by asserting a mutant PASSES. The runtime string
// each test actually exercises is unchanged.
const row = (group, n) => `${group}${n}`;
const FIXTURE_ROW_ID = row('A', 101);
const FIXTURE_ROW_ID_ALT = row('E', 101);

// The gate now checks that a cited row EXISTS (#3053 review pass 2, N1), so
// every syntax-level assertion below hands it this explicit set rather than
// the real register -- keeping the pattern fixtures synthetic, exactly as
// the comment above requires.
const FIXTURE_ROWS = new Set([FIXTURE_ROW_ID, FIXTURE_ROW_ID_ALT, row('C', 2)]);

// The real register's row ids, for the existence half. Read through the
// SAME parser the validator uses, so a fixture id can never drift from what
// the register actually contains.
const REAL_ROW_IDS = loadRegisterRowIds();
const A_REAL_ROW_ID = [...REAL_ROW_IDS].sort()[0];

const scriptPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'validate-sidecar-acceptance.mjs',
);

// --- touchesSidecar -------------------------------------------------------

test('touchesSidecar: true when any file is under server/tts-sidecar/', () => {
  assert.equal(touchesSidecar(['server/tts-sidecar/main.py']), true);
  assert.equal(
    touchesSidecar(['src/App.tsx', 'server/tts-sidecar/tests/test_smoke.py']),
    true,
  );
});

test('touchesSidecar: false for an empty list, non-array, or no sidecar path', () => {
  assert.equal(touchesSidecar([]), false);
  assert.equal(touchesSidecar(undefined), false);
  assert.equal(touchesSidecar(null), false);
  assert.equal(touchesSidecar(['src/App.tsx', 'server/src/tts/index.ts']), false);
});

// The trigger path is deliberately narrow -- server/src/tts/**,
// server/src/analyzer/**, server/src/gpu/** must NOT trip this gate (the
// earlier draft this issue explicitly rejected). A path that merely
// CONTAINS the substring "tts-sidecar" elsewhere in the tree (not as this
// exact directory prefix) must not false-positive either.
test('touchesSidecar: does not match the rejected wider paths or a substring elsewhere', () => {
  assert.equal(touchesSidecar(['server/src/tts/index.ts']), false);
  assert.equal(touchesSidecar(['server/src/analyzer/ollama.ts']), false);
  assert.equal(touchesSidecar(['server/src/gpu/active-generation-gate.ts']), false);
  assert.equal(touchesSidecar(['docs/notes/tts-sidecar-history.md']), false);
});

// --- parseFileList ----------------------------------------------------------

test('parseFileList: splits newline-separated text and drops blank lines', () => {
  assert.deepEqual(parseFileList('a.txt\nb.txt\n\nc.txt\n'), ['a.txt', 'b.txt', 'c.txt']);
});

test('parseFileList: empty diff (empty string) yields an empty array, not ["")', () => {
  assert.deepEqual(parseFileList(''), []);
});

test('parseFileList: non-string input yields an empty array', () => {
  assert.deepEqual(parseFileList(undefined), []);
});

// --- parseRecordedRun / hasPassingRecordedRun ------------------------------

const acceptedRecordedRuns = [
  'Sidecar acceptance: `npm run test:sidecar` -- 2026-09-06 -- passed',
  'Sidecar acceptance: `npm run test:sidecar -- --require-venv` -- 2026-01-05 -- passed',
  'SIDECAR ACCEPTANCE: `npm run test:sidecar` -- 2026-09-06 -- PASSED',
  'Intro text.\n\nSidecar acceptance: `npm run test:sidecar` — 2026-09-06 — passed\n\nMore text.',
  // en dash -- the third accepted separator, and the one the code comment
  // used to omit while naming a single ASCII hyphen it does not accept
  'Sidecar acceptance: `npm run test:sidecar` – 2026-09-06 – passed',
];

for (const body of acceptedRecordedRuns) {
  test(`hasPassingRecordedRun accepts: ${JSON.stringify(body)}`, () => {
    assert.equal(hasPassingRecordedRun(body), true);
  });
}

test('parseRecordedRun: extracts command, date, and outcome', () => {
  const parsed = parseRecordedRun(
    'Sidecar acceptance: `npm run test:sidecar` -- 2026-09-06 -- passed',
  );
  assert.deepEqual(parsed, {
    command: 'npm run test:sidecar',
    date: '2026-09-06',
    outcome: 'passed',
  });
});

// A recorded FAILED run is a real, parseable record -- but must not satisfy
// the gate. This is the outcome-vocabulary check, not merely "some text
// present".
test('a recorded run with outcome "failed" parses but does not satisfy the gate', () => {
  const body = 'Sidecar acceptance: `npm run test:sidecar` -- 2026-09-06 -- failed';
  assert.deepEqual(parseRecordedRun(body), {
    command: 'npm run test:sidecar',
    date: '2026-09-06',
    outcome: 'failed',
  });
  assert.equal(hasPassingRecordedRun(body), false);
});

const rejectedRecordedRuns = [
  '',
  'Ran the sidecar tests locally, all good.', // free prose, not the checkable format
  'Sidecar acceptance: npm run test:sidecar -- 2026-09-06 -- passed', // command not backticked
  'Sidecar acceptance: `npm test` -- 2026-09-06 -- passed', // wrong command
  'Sidecar acceptance: `npm run test:sidecar` -- 09-06-2026 -- passed', // non-ISO date
  'Sidecar acceptance: `npm run test:sidecar` -- 2026-09-06 -- ok', // outcome not in vocabulary
  // A SINGLE ASCII hyphen is not one of the three accepted separators
  // (`--`, em dash, en dash). The code comment used to claim it was; this
  // fixture is what keeps comment and code from drifting apart again.
  'Sidecar acceptance: `npm run test:sidecar` - 2026-09-06 - passed',
];

for (const body of rejectedRecordedRuns) {
  test(`hasPassingRecordedRun rejects: ${JSON.stringify(body)}`, () => {
    assert.equal(hasPassingRecordedRun(body), false);
  });
}

test('hasPassingRecordedRun rejects non-string input', () => {
  assert.equal(hasPassingRecordedRun(undefined), false);
  assert.equal(hasPassingRecordedRun(null), false);
});

// --- hasRegisterLink --------------------------------------------------------

const acceptedRegisterLinks = [
  `Sidecar acceptance: see docs/testing/onbox-acceptance-register.md row ${FIXTURE_ROW_ID}`,
  // Lowercase on purpose: GitHub lowercases heading anchors, so this is the
  // form a real link into the register carries. It used to read #C2, which
  // is the only form the `#` branch accepted and the one form that never
  // occurs (#3053 review pass 3, P2).
  `Sidecar acceptance: docs/testing/onbox-acceptance-register.md#${row('C', 2).toLowerCase()}`,
  `sidecar acceptance: recorded at docs/testing/onbox-acceptance-register.md, row ${FIXTURE_ROW_ID_ALT}`,
];

for (const body of acceptedRegisterLinks) {
  test(`hasRegisterLink accepts: ${JSON.stringify(body)}`, () => {
    assert.equal(hasRegisterLink(body, FIXTURE_ROWS), true);
  });
}

const rejectedRegisterLinks = [
  '',
  `See docs/testing/onbox-acceptance-register.md row ${FIXTURE_ROW_ID}`, // no "Sidecar acceptance:" prefix on the line
  'Sidecar acceptance: docs/testing/onbox-acceptance-register.md', // no row ID
  // The register is mentioned elsewhere in the body, but not on a line that
  // also carries the "Sidecar acceptance:" prefix and a row id -- a bare,
  // unrelated mention must not satisfy the gate.
  'This references docs/testing/onbox-acceptance-register.md in passing.\n\nSidecar acceptance: pending.',
];

for (const body of rejectedRegisterLinks) {
  test(`hasRegisterLink rejects: ${JSON.stringify(body)}`, () => {
    assert.equal(hasRegisterLink(body, FIXTURE_ROWS), false);
  });
}

// --- passesSidecarAcceptanceGate -------------------------------------------

test('passesSidecarAcceptanceGate: a PR that does not touch the sidecar always passes', () => {
  assert.equal(passesSidecarAcceptanceGate(['src/App.tsx'], ''), true);
  assert.equal(passesSidecarAcceptanceGate([], 'no relevant text'), true);
});

test('passesSidecarAcceptanceGate: a sidecar-touching PR with neither form fails', () => {
  assert.equal(
    passesSidecarAcceptanceGate(['server/tts-sidecar/main.py'], 'Nothing relevant here.'),
    false,
  );
});

test('passesSidecarAcceptanceGate: a sidecar-touching PR with a passing recorded run passes', () => {
  assert.equal(
    passesSidecarAcceptanceGate(
      ['server/tts-sidecar/main.py'],
      'Sidecar acceptance: `npm run test:sidecar` -- 2026-09-06 -- passed',
    ),
    true,
  );
});

test('passesSidecarAcceptanceGate: a sidecar-touching PR with a register link passes', () => {
  assert.equal(
    passesSidecarAcceptanceGate(
      ['server/tts-sidecar/main.py'],
      `Sidecar acceptance: see docs/testing/onbox-acceptance-register.md row ${FIXTURE_ROW_ID}`,
      FIXTURE_ROWS,
    ),
    true,
  );
});

// --- "written plainly": fenced blocks and HTML comments ---------------------
// helpMessage() and CONTRIBUTING.md "Sidecar acceptance fast-path" both tell
// the author to write the line plainly, NOT inside a code block. Without
// stripping, that instruction was unenforced and the documented copy-paste
// block was itself a passing body.

const FENCE = '`'.repeat(3);

test('a recorded run inside a fenced code block does NOT satisfy the gate', () => {
  const body = [
    'We did not get to the box this round.',
    '',
    FENCE,
    'Sidecar acceptance: `npm run test:sidecar` -- 2026-09-06 -- passed',
    FENCE,
  ].join('\n');
  assert.equal(hasPassingRecordedRun(body), false);
  assert.equal(passesSidecarAcceptanceGate(['server/tts-sidecar/main.py'], body), false);
});

test('a register link inside a fenced code block does NOT satisfy the gate', () => {
  const body = [
    FENCE,
    `Sidecar acceptance: see docs/testing/onbox-acceptance-register.md row ${FIXTURE_ROW_ID}`,
    FENCE,
  ].join('\n');
  assert.equal(hasRegisterLink(body, FIXTURE_ROWS), false);
  assert.equal(
    passesSidecarAcceptanceGate(['server/tts-sidecar/main.py'], body, FIXTURE_ROWS),
    false,
  );
});

test('an acceptance line inside an HTML comment does NOT satisfy the gate', () => {
  const body = [
    'Nothing was run.',
    '',
    '<!--',
    'Sidecar acceptance: `npm run test:sidecar` -- 2026-09-06 -- passed',
    '-->',
  ].join('\n');
  assert.equal(hasPassingRecordedRun(body), false);
  assert.equal(passesSidecarAcceptanceGate(['server/tts-sidecar/main.py'], body), false);
});

// A real, unfenced line still passes -- the stripping must not be so broad
// that it eats the documented plain form (which legitimately carries INLINE
// backticks around the command).
test('stripping leaves a plainly-written line, inline backticks and all, passing', () => {
  const body = [
    'Some prose.',
    '',
    FENCE,
    'an unrelated code sample',
    FENCE,
    '',
    'Sidecar acceptance: `npm run test:sidecar` -- 2026-09-06 -- passed',
  ].join('\n');
  assert.equal(hasPassingRecordedRun(body), true);
  assert.equal(passesSidecarAcceptanceGate(['server/tts-sidecar/main.py'], body), true);
});

// The strongest form of the above: the ACTUAL "Sidecar acceptance fast-path"
// section of the real CONTRIBUTING.md, whose documented copy-paste block
// carries a real date and a real row id. Pasting the docs is the honest
// copy-paste path, not gaming -- and it must not pass a gate for a PR where
// nothing was run.
test('the real CONTRIBUTING.md, fed whole as a PR body, does NOT satisfy the gate', () => {
  const contributing = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'CONTRIBUTING.md'),
    'utf8',
  );
  // Guard the guard: if the fixture stops containing the documented example
  // at all, this test would pass vacuously and prove nothing.
  assert.ok(
    contributing.includes('Sidecar acceptance: `npm run test:sidecar`'),
    'CONTRIBUTING.md no longer carries the documented acceptance example -- fixture is stale',
  );
  assert.equal(passesSidecarAcceptanceGate(['server/tts-sidecar/main.py'], contributing), false);
});

// --- unquoteGitPath ---------------------------------------------------------
// `git diff --name-only` quotes and C-escapes any path with a non-ASCII or
// control character under the default core.quotepath=true, so the raw name
// starts with a double quote and a bare prefix match misses it entirely.

test('unquoteGitPath decodes a git-quoted, C-escaped path', () => {
  assert.equal(
    unquoteGitPath('"server/tts-sidecar/tests/test_caf\\303\\251.py"'),
    'server/tts-sidecar/tests/test_cafÃ©.py',
  );
  // Unquoted paths pass through untouched.
  assert.equal(unquoteGitPath('server/tts-sidecar/main.py'), 'server/tts-sidecar/main.py');
});

test('touchesSidecar fires on a git-quoted non-ASCII sidecar path', () => {
  assert.equal(touchesSidecar(['"server/tts-sidecar/tests/test_caf\\303\\251.py"']), true);
  // and still does not false-positive on a quoted path outside the prefix
  assert.equal(touchesSidecar(['"server/src/tts/caf\\303\\251.ts"']), false);
});

test('a sidecar-touching PR named only by a git-quoted path still needs acceptance', () => {
  assert.equal(
    passesSidecarAcceptanceGate(
      ['"server/tts-sidecar/tests/test_caf\\303\\251.py"'],
      'Nothing relevant here.',
    ),
    false,
  );
});

// --- CLI mode ----------------------------------------------------------------
// This is what the workflow actually invokes -- unit tests above cover the
// exported functions directly, but nothing at that level proves the CLI
// wiring (argv, exit codes) actually works.

function runCli(files, body, versionDiff) {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-acceptance-'));
  try {
    const filesFile = join(dir, 'files.txt');
    const bodyFile = join(dir, 'body.txt');
    writeFileSync(filesFile, files);
    writeFileSync(bodyFile, body);
    const args = [scriptPath, filesFile, bodyFile];
    if (versionDiff !== undefined) {
      const diffFile = join(dir, 'version-diff.txt');
      writeFileSync(diffFile, versionDiff);
      args.push(diffFile);
    }
    return spawnSync(process.execPath, args, {
      encoding: 'utf8',
      windowsHide: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('CLI: a non-sidecar PR passes regardless of body', () => {
  const result = runCli('src/App.tsx\n', 'no relevant text');
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}\nstderr: ${result.stderr}`);
});

test('CLI: a sidecar-touching PR with neither form fails', () => {
  const result = runCli('server/tts-sidecar/main.py\n', 'Nothing relevant here.');
  assert.equal(result.status, 1, `expected exit 1, got ${result.status}\nstderr: ${result.stderr}`);
});

test('CLI: a sidecar-touching PR with a passing recorded run passes', () => {
  const result = runCli(
    'server/tts-sidecar/main.py\n',
    'Sidecar acceptance: `npm run test:sidecar` -- 2026-09-06 -- passed',
  );
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}\nstderr: ${result.stderr}`);
});

// The CLI reads the REAL register, so this fixture must cite a row that
// really exists -- taken from the register through the validator's own
// loader rather than hard-coded, so it cannot go stale.
test('CLI: a sidecar-touching PR citing a REAL register row passes', () => {
  const result = runCli(
    'server/tts-sidecar/main.py\n',
    `Sidecar acceptance: see docs/testing/onbox-acceptance-register.md row ${A_REAL_ROW_ID}`,
  );
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}\nstderr: ${result.stderr}`);
});

// ... and the same line citing a row that does NOT exist must fail, with the
// id named. Before #3053 review pass 2's N1 fix this exited 0: the gate
// checked the id's SHAPE and never that it was a row.
test('CLI: a sidecar-touching PR citing a NONEXISTENT register row fails', () => {
  assert.equal(
    REAL_ROW_IDS.has(FIXTURE_ROW_ID),
    false,
    `fixture is stale -- ${FIXTURE_ROW_ID} is now a real register row, so this test would pass vacuously`,
  );
  const result = runCli(
    'server/tts-sidecar/main.py\n',
    `Sidecar acceptance: see docs/testing/onbox-acceptance-register.md row ${FIXTURE_ROW_ID}`,
  );
  assert.equal(result.status, 1, `expected exit 1, got ${result.status}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, new RegExp(`Cited register row ${FIXTURE_ROW_ID} does not exist`));
});

test('CLI: a sidecar-touching PR with a FAILED recorded run still fails the gate', () => {
  const result = runCli(
    'server/tts-sidecar/main.py\n',
    'Sidecar acceptance: `npm run test:sidecar` -- 2026-09-06 -- failed',
  );
  assert.equal(result.status, 1, `expected exit 1, got ${result.status}\nstderr: ${result.stderr}`);
});

// --- N1: the cited row must EXIST, and prose is not a citation --------------
// #3053 review pass 2. The link half checked the SHAPE of an id and nothing
// else, under a whole-pattern /i flag that made `[A-Z]` match lowercase too
// -- so a body whose own words were "NOT RUN" satisfied a REQUIRED check by
// parsing "until Q3." as a row citation.

const SIDECAR_FILES = ['server/tts-sidecar/main.py'];

const bodiesThatSayNothingWasRun = {
  'NOT RUN ... blocked until Q3':
    'Sidecar acceptance: NOT RUN. docs/testing/onbox-acceptance-register.md\n' +
    'has no row yet; blocked on box time until Q3.',
  'deferred, will file in v2':
    'Sidecar acceptance: deferred, see docs/testing/onbox-acceptance-register.md — will file in v2',
  'a made-up row id': `Sidecar acceptance: see docs/testing/onbox-acceptance-register.md row ${row('Z', 999)}`,
};

for (const [label, body] of Object.entries(bodiesThatSayNothingWasRun)) {
  test(`a body that records no run does NOT satisfy the gate: ${label}`, () => {
    assert.equal(passesSidecarAcceptanceGate(SIDECAR_FILES, body), false);
  });
}

// The PATTERN half, separated from the EXISTENCE half on purpose: with only
// the existence check in place, prose still PARSES as a citation and merely
// fails to resolve, so a later widening of the id pattern would go unnoticed.
// This pins that ordinary prose is not a citation at all.
test('prose that merely mentions the register parses as NO citation', () => {
  const proseBodies = [
    'Sidecar acceptance: NOT RUN. docs/testing/onbox-acceptance-register.md\nhas no row yet; blocked on box time until Q3.',
    'Sidecar acceptance: deferred, see docs/testing/onbox-acceptance-register.md — will file in v2',
    // lowercase id-shaped token: the old whole-pattern /i flag made `[A-Z]`
    // match this too
    'Sidecar acceptance: docs/testing/onbox-acceptance-register.md row a1',
  ];
  for (const body of proseBodies) {
    assert.equal(parseRegisterLink(body), null, `parsed a citation out of prose: ${body}`);
  }
});

test('a register link whose row does not exist does NOT satisfy the gate', () => {
  const body = `Sidecar acceptance: see docs/testing/onbox-acceptance-register.md row ${FIXTURE_ROW_ID}`;
  // Guard the guard: the syntax half must still match, so the rejection is
  // proven to come from the EXISTENCE check and not from the pattern.
  assert.equal(hasRegisterLink(body, new Set([FIXTURE_ROW_ID])), true);
  assert.equal(hasRegisterLink(body, REAL_ROW_IDS), false);
  assert.equal(passesSidecarAcceptanceGate(SIDECAR_FILES, body), false);
});

test('a register link naming a REAL row still satisfies the gate', () => {
  assert.ok(A_REAL_ROW_ID, 'the register parsed to zero rows -- fixture is broken');
  assert.equal(
    passesSidecarAcceptanceGate(
      SIDECAR_FILES,
      `Sidecar acceptance: see docs/testing/onbox-acceptance-register.md row ${A_REAL_ROW_ID}`,
    ),
    true,
  );
});

// An unreadable register must fail CLOSED -- "cannot read the register" must
// never read as "any id is fine".
test('loadRegisterRowIds returns an empty set (fail closed) when the register is unreadable', () => {
  const missing = new URL('file:///nonexistent-register-that-should-not-exist.md');
  assert.equal(loadRegisterRowIds(missing).size, 0);
});

// The gate's own help text must not be a passing body. It used to be: it
// carried a real ISO date, `passed`, and `A101` -- an id that has never
// existed -- so "check goes red -> copy the example -> check goes green" was
// the honest path.
test('helpMessage() fed whole as a PR body does NOT satisfy the gate', () => {
  const help = helpMessage();
  // Guard the guard: if the examples ever stop being present at all, this
  // test would pass vacuously.
  assert.ok(
    help.includes('Sidecar acceptance: `npm run test:sidecar`'),
    'helpMessage no longer shows the recorded-run example -- fixture is stale',
  );
  assert.ok(
    help.includes('Sidecar acceptance: see docs/testing/onbox-acceptance-register.md row'),
    'helpMessage no longer shows the register-link example -- fixture is stale',
  );
  assert.equal(passesSidecarAcceptanceGate(SIDECAR_FILES, help), false);
});

// --- N2: the other three CommonMark spellings of "inside a code block" ------
// The first round stripped backtick fences only. A tilde fence, a 4-space
// indent, a tab indent, and an inline span opened by a trailing backtick on
// the previous line all still satisfied the gate while rendering as code.

const RUN_LINE = 'Sidecar acceptance: `npm run test:sidecar` -- 2026-09-06 -- passed';
const LINK_LINE = `Sidecar acceptance: see docs/testing/onbox-acceptance-register.md row ${FIXTURE_ROW_ID_ALT}`;
const TILDE_FENCE = '~'.repeat(3);

const codeBlockSpellings = {
  'four-space-indented code block': ['Nothing was run.', '', `    ${RUN_LINE}`].join('\n'),
  'tab-indented code block': ['Nothing was run.', '', `\t${RUN_LINE}`].join('\n'),
  'tilde-fenced code block': [TILDE_FENCE, RUN_LINE, TILDE_FENCE].join('\n'),
  'inline span opened on the previous line': [
    'Draft, do not read as a record: `',
    RUN_LINE,
    '`',
  ].join('\n'),
};

for (const [label, body] of Object.entries(codeBlockSpellings)) {
  test(`a recorded run inside a ${label} does NOT satisfy the gate`, () => {
    assert.equal(hasPassingRecordedRun(body), false);
    assert.equal(passesSidecarAcceptanceGate(SIDECAR_FILES, body), false);
  });
}

// The register-link half shares the anchors and the stripping, so it must
// behave identically -- checked rather than assumed.
const linkCodeBlockSpellings = {
  'four-space-indented code block': ['Nothing was run.', '', `    ${LINK_LINE}`].join('\n'),
  'tab-indented code block': ['Nothing was run.', '', `\t${LINK_LINE}`].join('\n'),
  'tilde-fenced code block': [TILDE_FENCE, LINK_LINE, TILDE_FENCE].join('\n'),
  'inline span opened on the previous line': [
    'Draft, do not read as a record: `',
    LINK_LINE,
    '`',
  ].join('\n'),
};

for (const [label, body] of Object.entries(linkCodeBlockSpellings)) {
  test(`a register link inside a ${label} does NOT satisfy the gate`, () => {
    assert.equal(hasRegisterLink(body, FIXTURE_ROWS), false);
    assert.equal(passesSidecarAcceptanceGate(SIDECAR_FILES, body, FIXTURE_ROWS), false);
  });
}

// The stripping must not be so broad that it eats honest bodies. Each of
// these carries code ELSEWHERE and a plainly-written acceptance line, and
// must still pass -- otherwise the fix above is just a rejection of
// everything.
const honestBodiesWithCodeElsewhere = {
  'after a tilde-fenced sample': [TILDE_FENCE, 'a sample', TILDE_FENCE, '', RUN_LINE].join('\n'),
  'after a paragraph carrying an inline span': ['See `npm test` first.', '', RUN_LINE].join('\n'),
  'after an indented code block': ['Sample:', '', '    some code', '', RUN_LINE].join('\n'),
  'indented up to three spaces (still a paragraph, not code)': `   ${RUN_LINE}`,
};

for (const [label, body] of Object.entries(honestBodiesWithCodeElsewhere)) {
  test(`a plainly-written acceptance line still passes: ${label}`, () => {
    assert.equal(hasPassingRecordedRun(body), true);
    assert.equal(passesSidecarAcceptanceGate(SIDECAR_FILES, body), true);
  });
}

// A tilde line inside a backtick fence is content, not a close -- otherwise
// the fence state machine reopens and lines after it stop being stripped.
test('a tilde line inside a backtick fence does not close it', () => {
  const body = [FENCE, TILDE_FENCE, RUN_LINE, FENCE].join('\n');
  assert.equal(hasPassingRecordedRun(body), false);
});

// --- P1: the placements GitHub renders as plain text ------------------------
// #3053 review pass 3. The `^ {0,3}` anchor treated "indented" as "code" and
// so rejected three shapes GitHub's own POST /markdown (mode: gfm) renders as
// <li>/<p> -- most importantly the `- [ ]` checklist item that
// .github/pull_request_template.md puts the guidance directly above. A
// required check that rejects the placement its own template invites is worse
// than the hole it closed.

const plainlyWrittenPlacements = {
  'a task-list checkbox (the PR template shape)': `- [ ] ${RUN_LINE}`,
  'a bullet-list item': `- ${RUN_LINE}`,
  'an ordered-list item': `1. ${RUN_LINE}`,
  'a list-item continuation paragraph (4 spaces, inside the item)': [
    '- Ran the suite on the box.',
    '',
    `    ${RUN_LINE}`,
  ].join('\n'),
  'a paragraph continuation line (4 spaces, no blank line above)': [
    'Everything ran clean.',
    `    ${RUN_LINE}`,
  ].join('\n'),
  'a blockquote': `> ${RUN_LINE}`,
  'a bold label': '**Sidecar acceptance:** `npm run test:sidecar` -- 2026-09-06 -- passed',
};

for (const [label, body] of Object.entries(plainlyWrittenPlacements)) {
  test(`a recorded run written plainly in ${label} satisfies the gate`, () => {
    assert.equal(hasPassingRecordedRun(body), true);
    assert.equal(passesSidecarAcceptanceGate(SIDECAR_FILES, body), true);
  });
}

// The register-link half shares LINE_PREFIX, so it must accept the same
// placements -- checked rather than assumed, the same way the N2 rejections
// are checked on both halves.
const plainlyWrittenLinkPlacements = {
  'a task-list checkbox (the PR template shape)': `- [ ] ${LINK_LINE}`,
  'a list-item continuation paragraph (4 spaces, inside the item)': [
    '- Ran the suite on the box.',
    '',
    `    ${LINK_LINE}`,
  ].join('\n'),
  'a paragraph continuation line (4 spaces, no blank line above)': [
    'Everything ran clean.',
    `    ${LINK_LINE}`,
  ].join('\n'),
};

for (const [label, body] of Object.entries(plainlyWrittenLinkPlacements)) {
  test(`a register link written plainly in ${label} satisfies the gate`, () => {
    assert.equal(hasRegisterLink(body, FIXTURE_ROWS), true);
    assert.equal(passesSidecarAcceptanceGate(SIDECAR_FILES, body, FIXTURE_ROWS), true);
  });
}

// The other direction, and the reason the P1 fix is a block pass rather than a
// looser anchor: a GENUINE indented code block -- 4+ spaces after a blank
// line, at top level, with no list open -- must still be rejected. That is the
// one of the four indented shapes GitHub renders as <pre><code>, and it is
// already covered above by `codeBlockSpellings`; this pins the pair that
// distinguishes it from the list-item case, so a future widening cannot make
// both pass.
test('4-space indent: code after a blank line at top level, content inside a list item', () => {
  const asCode = ['Nothing was run.', '', `    ${RUN_LINE}`].join('\n');
  const asListContent = ['- Ran it on the box.', '', `    ${RUN_LINE}`].join('\n');
  assert.equal(hasPassingRecordedRun(asCode), false);
  assert.equal(hasPassingRecordedRun(asListContent), true);
});

// --- P2: the register anchor GitHub actually emits is lowercase -------------
// GitHub lowercases heading anchors, which scripts/check-register-row-citations.mjs
// already records in as many words -- so `#a1` is the real form and `#A1` is
// the one that never occurs. The `#` branch used to accept only the latter.

test('a lowercase #anchor link -- the form GitHub emits -- is a citation', () => {
  const body = `Sidecar acceptance: docs/testing/onbox-acceptance-register.md#${row('C', 2).toLowerCase()}`;
  // Guard the guard: the id is normalised to the register's own casing, so
  // the existence check below is testing existence and not a casing accident.
  assert.deepEqual(parseRegisterLink(body), { rowId: row('C', 2) });
  assert.equal(hasRegisterLink(body, FIXTURE_ROWS), true);
});

test('an uppercase #anchor link still parses to the same row', () => {
  const body = `Sidecar acceptance: docs/testing/onbox-acceptance-register.md#${row('C', 2)}`;
  assert.deepEqual(parseRegisterLink(body), { rowId: row('C', 2) });
});

// Relaxing case on the `#` branch must NOT relax it on the `row`/`rows`
// branch: there the id sits in bare prose, and a case-insensitive match is
// exactly what let "until Q3." parse as a citation (N1). Pinned here as a
// pair, next to the relaxation, so the two can never be widened together by
// accident.
test('the row/rows branch stays case-SENSITIVE after the #anchor relaxation', () => {
  assert.equal(
    parseRegisterLink(`Sidecar acceptance: docs/testing/onbox-acceptance-register.md row ${row('c', 2)}`),
    null,
  );
  assert.equal(
    parseRegisterLink('Sidecar acceptance: NOT RUN. docs/testing/onbox-acceptance-register.md has no row yet; blocked until Q3.'),
    null,
  );
});

test('CLI: a lowercase #anchor into a REAL register row passes', () => {
  const result = runCli(
    'server/tts-sidecar/main.py\n',
    `Sidecar acceptance: recorded at docs/testing/onbox-acceptance-register.md#${A_REAL_ROW_ID.toLowerCase()}`,
  );
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}\nstderr: ${result.stderr}`);
});

// --- P3: an even-length unmatched backtick run ------------------------------
// The span tracker counted backtick CHARACTERS, so a run of two -- the
// standard CommonMark idiom for a span containing a backtick -- left parity
// even and the tracker reported "no span open" while GitHub rendered every
// following line inside <code>. Verified against GitHub's POST /markdown: the
// acceptance line below renders inside <code>, and the gate returned true.

const DOUBLED = '`'.repeat(2);

const doubledSpanBodies = {
  'a recorded run': ['Nothing was run.' + ` ${DOUBLED}`, RUN_LINE, DOUBLED].join('\n'),
  'a register link': ['Nothing was run.' + ` ${DOUBLED}`, LINK_LINE, DOUBLED].join('\n'),
};

test('an acceptance line inside a doubled-backtick span does NOT satisfy the gate', () => {
  assert.equal(hasPassingRecordedRun(doubledSpanBodies['a recorded run']), false);
  assert.equal(
    passesSidecarAcceptanceGate(SIDECAR_FILES, doubledSpanBodies['a recorded run']),
    false,
  );
  assert.equal(hasRegisterLink(doubledSpanBodies['a register link'], FIXTURE_ROWS), false);
  assert.equal(
    passesSidecarAcceptanceGate(SIDECAR_FILES, doubledSpanBodies['a register link'], FIXTURE_ROWS),
    false,
  );
});

// A run of three that is NOT alone on its line is an inline span, not a
// fence, and a run of two cannot close it -- the length rule, not just
// "some run closes some run".
test('an unmatched run of three opens a span a run of two does not close', () => {
  const body = ['Draft: ' + '`'.repeat(3), DOUBLED + ' still inside', RUN_LINE].join('\n');
  assert.equal(hasPassingRecordedRun(body), false);
});

// ... and the honest body, whose command is wrapped in a run of one on each
// side, still opens and closes on its own line.
test('the documented plain form is unaffected by run-length tracking', () => {
  assert.equal(hasPassingRecordedRun(['Ran it.', '', RUN_LINE, '', 'Done.'].join('\n')), true);
});

// --- P5: "cannot read the register" is not "your row does not exist" --------
// The CLI printed `Cited register row <ID> does not exist` when the register
// could not be read at all -- a false, specific statement about a row that
// does exist, sending the author to change a correct line.

test('failureDetail distinguishes an unreadable register from an absent row', () => {
  const link = { rowId: FIXTURE_ROW_ID };
  const unreadable = failureDetail(link, { rowIds: new Set(), readable: false });
  assert.match(unreadable, /Could not read or parse/);
  assert.doesNotMatch(unreadable, /does not exist/);

  const absent = failureDetail(link, { rowIds: new Set([row('B', 7)]), readable: true });
  assert.match(absent, new RegExp(`Cited register row ${FIXTURE_ROW_ID} does not exist`));

  // A readable register plus a row that IS there, and a body with no citation
  // at all, both leave the generic help text to speak for itself.
  assert.equal(failureDetail(link, { rowIds: new Set([FIXTURE_ROW_ID]), readable: true }), null);
  assert.equal(failureDetail(null, { rowIds: new Set(), readable: true }), null);
});

test('readRegisterRowIds reports readability, and loadRegisterRowIds still fails closed', () => {
  const missing = new URL('file:///nonexistent-register-that-should-not-exist.md');
  assert.deepEqual(readRegisterRowIds(missing), { rowIds: new Set(), readable: false });
  assert.equal(readRegisterRowIds().readable, true);
  assert.ok(readRegisterRowIds().rowIds.size > 0, 'the real register parsed to zero rows');
  assert.equal(loadRegisterRowIds(missing).size, 0);
});

// The P1 widening accepts a `- [ ] ` checklist item, which is what the PR
// template puts the acceptance guidance directly above -- so the template
// itself, pasted whole, is now the nearest miss. It carries the guidance as
// prose and an HTML comment, not as a filled-in record, and must still be
// rejected: a widening that let the template pass would be the same defect
// as helpMessage() being a passing body (N1), one file over.
test('the real pull_request_template.md, fed whole as a PR body, does NOT satisfy the gate', () => {
  const template = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '.github', 'pull_request_template.md'),
    'utf8',
  );
  // Guard the guard: if the template stops mentioning this gate at all, the
  // assertion below would pass vacuously.
  assert.ok(
    template.includes('Sidecar acceptance'),
    'pull_request_template.md no longer mentions the sidecar acceptance line -- fixture is stale',
  );
  assert.equal(passesSidecarAcceptanceGate(SIDECAR_FILES, template), false);
});

// --- version-only bump exemption (#4120) --------------------------------------
// A diff whose ONLY sidecar change is the `__version__` line of
// server/tts-sidecar/version.py is exempt: a release bump touches no sidecar
// behaviour. Decided on the actual diff hunks, not the filename, and fails
// closed -- an absent/unreadable/odd diff keeps the gate.

const VERSION_PY = 'server/tts-sidecar/version.py';

function versionDiff(...changed) {
  return [
    `diff --git a/${VERSION_PY} b/${VERSION_PY}`,
    'index 1111111..2222222 100644',
    `--- a/${VERSION_PY}`,
    `+++ b/${VERSION_PY}`,
    '@@ -10 +10 @@',
    ...changed,
    '',
  ].join('\n');
}

const BUMP_DIFF = versionDiff('-__version__ = "1.14.0"', '+__version__ = "1.15.0"');
const BUMP_PLUS_OTHER_LINE_DIFF = [
  versionDiff('-__version__ = "1.14.0"', '+__version__ = "1.15.0"').trimEnd(),
  '@@ -3 +3 @@',
  '-informational',
  '+changed docstring',
  '',
].join('\n');

test('version-only bump: exempt when version.py is the only sidecar file', () => {
  assert.equal(isVersionOnlyBump(BUMP_DIFF), true);
  assert.equal(touchesSidecar([VERSION_PY, 'package.json'], BUMP_DIFF), false);
  assert.equal(passesSidecarAcceptanceGate([VERSION_PY], '', FIXTURE_ROWS, BUMP_DIFF), true);
});

test('version.py with another line changed: still gated', () => {
  assert.equal(isVersionOnlyBump(BUMP_PLUS_OTHER_LINE_DIFF), false);
  assert.equal(touchesSidecar([VERSION_PY], BUMP_PLUS_OTHER_LINE_DIFF), true);
  assert.equal(
    passesSidecarAcceptanceGate([VERSION_PY], '', FIXTURE_ROWS, BUMP_PLUS_OTHER_LINE_DIFF),
    false,
  );
});

test('version.py bump plus another sidecar file: still gated', () => {
  assert.equal(touchesSidecar([VERSION_PY, 'server/tts-sidecar/main.py'], BUMP_DIFF), true);
  assert.equal(
    passesSidecarAcceptanceGate([VERSION_PY, 'server/tts-sidecar/main.py'], '', FIXTURE_ROWS, BUMP_DIFF),
    false,
  );
});

test('unreadable or missing diff: gated (fails closed)', () => {
  for (const diff of [undefined, null, '', '   \n', 'garbage']) {
    assert.equal(touchesSidecar([VERSION_PY], diff), true, `diff=${JSON.stringify(diff)}`);
  }
  assert.equal(touchesSidecar([VERSION_PY]), true);
});

test('isVersionOnlyBump rejects non-bump shapes', () => {
  const cases = {
    'non-semver value': versionDiff('-__version__ = "1.14.0"', '+__version__ = "latest"'),
    'added line only': versionDiff('+__version__ = "1.15.0"'),
    'removed line only (deletion)': versionDiff('-__version__ = "1.14.0"'),
    'a different variable': versionDiff('-__build__ = "1.14.0"', '+__build__ = "1.15.0"'),
    'trailing code on the line': versionDiff('-__version__ = "1.14.0"', '+__version__ = "1.15.0"; import os'),
    'a mode change header': versionDiff('-__version__ = "1.14.0"', '+__version__ = "1.15.0"').replace(
      'index 1111111',
      'old mode 100644\nnew mode 100755\nindex 1111111',
    ),
    'two version lines': versionDiff(
      '-__version__ = "1.14.0"',
      '-__version__ = "1.13.0"',
      '+__version__ = "1.15.0"',
      '+__version__ = "1.16.0"',
    ),
  };
  for (const [label, diff] of Object.entries(cases)) {
    assert.equal(isVersionOnlyBump(diff), false, label);
  }
});

test('a version.py in another sidecar directory is not the exempt file', () => {
  for (const path of ['server/tts-sidecar/foo/version.py', 'server/tts-sidecar/xversion.py']) {
    assert.equal(touchesSidecar([path], BUMP_DIFF), true, path);
  }
});

test('two removed version lines and nothing added is not a bump', () => {
  const diff = versionDiff('-__version__ = "1.14.0"', '-__version__ = "1.13.0"');
  assert.equal(isVersionOnlyBump(diff), false);
});

test('the version line in a second hunk is not a bump', () => {
  const diff = [
    versionDiff('-__version__ = "1.14.0"').trimEnd(),
    '@@ -0,0 +1 @@',
    '+__version__ = "1.15.0"',
    '',
  ].join('\n');
  assert.equal(isVersionOnlyBump(diff), false);
});

// Real `git diff -U0` output, produced in a throwaway repo seeded with the real
// version.py blob and diffed the way the workflow does. The hand-written
// fixtures above cannot show how git renders a content line that itself starts
// with `++ ` or `-- ` (it comes out as `+++ ` / `--- `, which look like headers).
// Read from the committed BLOB, not the working tree: a Windows checkout with
// core.autocrlf=true holds version.py as CRLF, and every diff content line would
// then end in a carriage return and be rejected before the line under test is reached.
// The non-whitespace pattern (not a quoted one) keeps an unpaired quote out of the regex literal,
// which server/src/spawn-windows-hide.test.ts refuses (#2747).
const REAL_VERSION_PY = spawnSync('git', ['show', 'HEAD:server/tts-sidecar/version.py'], {
  cwd: dirname(scriptPath),
  encoding: 'utf8',
  windowsHide: true,
  env: cleanGitEnv(),
}).stdout.replace(/__version__ = \S+/, '__version__ = "1.14.0"');

function realGitVersionDiff(baseText, headText) {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-realgit-'));
  try {
    const git = (...a) =>
      spawnSync('git', a, { cwd: dir, encoding: 'utf8', windowsHide: true, env: { ...cleanGitEnv(), GIT_CONFIG_NOSYSTEM: '1' } });
    git('init', '-q');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    git('config', 'core.autocrlf', 'false');
    mkdirSync(join(dir, 'server/tts-sidecar'), { recursive: true });
    writeFileSync(join(dir, VERSION_PY), baseText);
    git('add', '-A');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD').stdout.trim();
    writeFileSync(join(dir, VERSION_PY), headText);
    git('add', '-A');
    git('commit', '-qm', 'head');
    const head = git('rev-parse', 'HEAD').stdout.trim();
    return git('diff', '-U0', base, head, '--', VERSION_PY).stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const bumpedText = (text) => text.replace('__version__ = "1.14.0"', '__version__ = "1.15.0"');

test('real git diff: a clean bump is exempt', () => {
  const diff = realGitVersionDiff(REAL_VERSION_PY, bumpedText(REAL_VERSION_PY));
  assert.equal(isVersionOnlyBump(diff), true, diff);
});

test('real git diff: an added content line that renders as "+++ " is not skipped as a header', () => {
  const diff = realGitVersionDiff(
    REAL_VERSION_PY,
    `${bumpedText(REAL_VERSION_PY)}++ __import__("os").system("echo pwned")\n`,
  );
  assert.match(diff, /^\+\+\+ __import__/m);
  assert.equal(isVersionOnlyBump(diff), false, diff);
  assert.equal(touchesSidecar([VERSION_PY], diff), true);
});

test('real git diff: a removed content line that renders as "--- " is not skipped as a header', () => {
  const diff = realGitVersionDiff(`${REAL_VERSION_PY}-- old\n`, bumpedText(REAL_VERSION_PY));
  assert.match(diff, /^--- old/m);
  assert.equal(isVersionOnlyBump(diff), false, diff);
});

test('real git diff: moving the version line above the docstring is not a bump', () => {
  const moved = `__version__ = "1.15.0"\n${REAL_VERSION_PY.replace('__version__ = "1.14.0"\n', '')}`;
  const diff = realGitVersionDiff(REAL_VERSION_PY, moved);
  assert.equal(isVersionOnlyBump(diff), false, diff);
});

// A rename out of server/tts-sidecar/** is listed by default rename detection
// as only its destination. Both workflows that build a changed-file list for
// scope decisions must ask for --no-renames so the source path is visible.
test('real git: --no-renames shows the sidecar source path of a rename out of the sidecar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-rename-'));
  try {
    const git = (...a) => {
      const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', windowsHide: true, env: cleanGitEnv() });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git('init', '-q');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    mkdirSync(join(dir, 'server/tts-sidecar'), { recursive: true });
    mkdirSync(join(dir, 'server/legacy'), { recursive: true });
    writeFileSync(join(dir, 'server/tts-sidecar/main.py'), 'print("hello world, long enough")\n'.repeat(5));
    git('add', '-A');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    git('mv', 'server/tts-sidecar/main.py', 'server/legacy/main.py');
    git('commit', '-qm', 'move');
    const head = git('rev-parse', 'HEAD');
    const defaultList = parseFileList(git('diff', '--name-only', base, head));
    const noRenames = parseFileList(git('diff', '--name-only', '--no-renames', base, head));
    assert.equal(touchesSidecar(defaultList), false, 'default listing hides the source (the bug)');
    assert.equal(touchesSidecar(noRenames), true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// The matcher allows git global options (`-C dir`, `-c k=v`, `--no-pager`)
// between `git` and the subcommand, and covers `show` as well as diff/log.
const GIT_LISTING_RE = /\bgit(?:\s+(?:-[Cc]\s+\S+|--[\w-]+(?:=\S+)?))*\s+(?:diff|log|show)\b/;

function findRenameBlindListings(text) {
  // Join backslash continuations so a flag on a continued line is seen.
  const joined = text.replace(/\\\r?\n/g, ' ');
  const hits = [];
  for (const l of joined.split(/\r?\n/)) {
    if (l.trim().startsWith('#')) continue;
    if (GIT_LISTING_RE.test(l) && /--name-only/.test(l)) hits.push(l);
  }
  return hits;
}

test('class guard matcher: sees the global-option and `show` spellings', () => {
  for (const l of [
    'git diff --name-only a b',
    'git -C dir diff --name-only a b',
    'git -c core.quotePath=false diff --name-only a b',
    'git --no-pager log --name-only a..b',
    'git show --name-only --pretty=format: "$HEAD"',
  ]) {
    assert.equal(findRenameBlindListings(l).length, 1, l);
  }
});

test('workflows and actions: every `git diff|log|show ... --name-only` under .github passes --no-renames', () => {
  const dir = join(resolve(dirname(scriptPath), '..'), '.github');
  let found = 0;
  for (const rel of readdirSync(dir, { recursive: true }).filter((f) => /\.ya?ml$/.test(f))) {
    for (const l of findRenameBlindListings(readFileSync(join(dir, rel), 'utf8'))) {
      found++;
      assert.match(l, /--no-renames/, `${rel}: ${l.trim()}`);
    }
  }
  assert.ok(found >= 3, `expected at least 3 --name-only invocations, saw ${found}`);
});

test('CLI: version-only bump diff exempts the gate with the version-bump message', () => {
  const result = runCli(`${VERSION_PY}\npackage.json\n`, '', BUMP_DIFF);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  assert.match(result.stdout, /only bumps __version__/);
  assert.doesNotMatch(result.stdout, /does not touch/);
});

test('CLI: a PR with no sidecar file says it does not touch the sidecar', () => {
  const result = runCli('package.json\n', '', BUMP_DIFF);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  assert.match(result.stdout, /does not touch server\/tts-sidecar/);
  assert.doesNotMatch(result.stdout, /only bumps/);
});

test('CLI: no diff file, or a non-bump diff, keeps the gate', () => {
  assert.equal(runCli(`${VERSION_PY}\n`, '').status, 1);
  assert.equal(runCli(`${VERSION_PY}\n`, '', BUMP_PLUS_OTHER_LINE_DIFF).status, 1);
  assert.equal(runCli(`${VERSION_PY}\nserver/tts-sidecar/main.py\n`, '', BUMP_DIFF).status, 1);
});

test('CLI: an unreadable diff path keeps the gate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-acceptance-'));
  try {
    writeFileSync(join(dir, 'files.txt'), `${VERSION_PY}\n`);
    writeFileSync(join(dir, 'body.txt'), '');
    const result = spawnSync(
      process.execPath,
      [scriptPath, join(dir, 'files.txt'), join(dir, 'body.txt'), join(dir, 'no-such-diff.txt')],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(result.status, 1, `stderr: ${result.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

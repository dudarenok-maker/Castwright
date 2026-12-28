import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COLUMNS,
  buildRow,
  sortRowsByShareDescending,
  worstChapter,
  formatShare,
  formatStateCell,
  rowsMissingNarratorSpoken,
  wantsNarratorSpoken,
  measureBooks,
  resolveReportPath,
  main,
} from '../measure-attribution.mjs';

/* #1984 Wave 1 Task 8. Pure helpers only — no server/dist build needed.
   The io-level plumbing (resolveAttributionState, attributionShare) is
   Task 7's own, unit tested in server/src/store/attribution-health-io.test.ts;
   this file only pins the script's own formatting/sorting/row-shaping
   logic. */

function fakeMeasurement(overrides = {}) {
  return {
    language: 'ru',
    languageSource: 'declared',
    spokenTotal: 10,
    tagTotal: 2,
    unattributedSpeech: 0,
    splitSpeech: 0,
    lumpedSpeech: 0,
    narratorIdSpoken: 3,
    modelNarrator: 2,
    demotedNarrator: 1,
    unknownOriginNarrator: 0,
    orphanSpoken: 0,
    orphanIds: [],
    attributableSpoken: 10,
    tagNarratorSpan: 1,
    dashOnlySpoken: 5,
    castCount: 4,
    chapters: [],
    ...overrides,
  };
}

test('COLUMNS excludes the three revision-7 gap columns (F3/F4/F5)', () => {
  assert.equal(COLUMNS.includes('pipelineSpoken'), false);
  assert.equal(COLUMNS.includes('blindSpoken'), false);
  assert.equal(COLUMNS.includes('overcountSpoken'), false);
});

test('buildRow pulls every measurement field through, plus the state/reason', () => {
  const row = buildRow('Author / Series / Title', { state: 'ok', reason: 'healthy', measurement: fakeMeasurement() }, 0.3);
  assert.equal(row.title, 'Author / Series / Title');
  assert.equal(row.spokenTotal, 10);
  assert.equal(row.narratorIdSpoken, 3);
  assert.equal(row.share, 0.3);
  assert.equal(row.state, 'ok');
});

test('buildRow defaults every numeric field to 0 (not undefined/NaN) when measurement is null', () => {
  const row = buildRow('Never Analysed', { state: 'ok', reason: 'not analysed', measurement: null }, null);
  assert.equal(row.spokenTotal, 0);
  assert.equal(row.narratorIdSpoken, 0);
  assert.equal(row.castCount, 0);
  assert.equal(row.share, null);
  assert.equal(row.language, null);
});

test('formatShare: null renders as the literal "—", never 0 or 0%', () => {
  assert.equal(formatShare(null), '—');
  assert.equal(formatShare(0), '0.0%'); // a REAL 0% is still a real number
  assert.equal(formatShare(0.5), '50.0%');
});

test('sortRowsByShareDescending: highest share first, null share sorts LAST', () => {
  const rows = [
    { title: 'B', share: 0.2 },
    { title: 'A', share: 0.9 },
    { title: 'C', share: null },
    { title: 'D', share: 0.5 },
  ];
  const sorted = sortRowsByShareDescending(rows).map((r) => r.title);
  assert.deepEqual(sorted, ['A', 'D', 'B', 'C']);
});

test('sortRowsByShareDescending: a null share never sorts as if it were 0', () => {
  // MUTATION CONTROL for the "share ?? 0" trap: input order deliberately
  // puts the null-share row FIRST, ahead of the exact-0% row. A naive
  // `(b.share ?? 0) - (a.share ?? 0)` comparator treats the two as TIED
  // (both coerce to 0) and Array.prototype.sort's STABILITY then preserves
  // their original (wrong) relative order — so this fixture is the one
  // that actually distinguishes the two implementations; a fixture with the
  // rows already in the correct final order would pass under the mutant too
  // (verified: it does, by stability alone — the placebo this comment warns
  // against).
  const rows = [
    { title: 'nothing-to-say', share: null },
    { title: 'zero-percent', share: 0 },
  ];
  const sorted = sortRowsByShareDescending(rows).map((r) => r.title);
  assert.deepEqual(sorted, ['zero-percent', 'nothing-to-say']);
});

test('worstChapter: picks the chapter with the highest narrator share, ignoring chapters with spokenTotal 0', () => {
  const row = {
    chapters: [
      { chapterId: 1, spokenTotal: 0, narratorIdSpoken: 0 },
      { chapterId: 2, spokenTotal: 10, narratorIdSpoken: 2 },
      { chapterId: 3, spokenTotal: 5, narratorIdSpoken: 4 }, // 80% — worst
    ],
  };
  assert.equal(worstChapter(row).chapterId, 3);
});

test('worstChapter: null when there are no chapters with any spoken span', () => {
  assert.equal(worstChapter({ chapters: [{ chapterId: 1, spokenTotal: 0, narratorIdSpoken: 0 }] }), null);
  assert.equal(worstChapter({ chapters: [] }), null);
});

/* R-7M4 — four rows must be visibly distinct from a healthy book and from
   each other. Unit-tested at the formatter since no live book is in any of
   these states, so an on-box check of it would pass vacuously. */
test('formatStateCell: the four non-blank-row states are each visibly distinct', () => {
  const cast = formatStateCell({ state: 'missing', reason: 'cast built, nothing attributed' });
  const lang = formatStateCell({ state: 'unmeasurable', reason: 'language not corroborated' });
  const never = formatStateCell({ state: 'ok', reason: 'not analysed' });
  const noManuscript = formatStateCell({ state: 'unmeasurable', reason: 'no manuscript' });
  const healthy = formatStateCell({ state: 'ok', reason: 'healthy' });

  const cells = [cast, lang, never, noManuscript, healthy];
  assert.equal(new Set(cells).size, cells.length, 'all five cells must be textually distinct');
  for (const cell of cells) {
    assert.notEqual(cell.trim(), '', 'no cell may render blank');
  }
  assert.equal(healthy, 'ok'); // the one case allowed to render as the bare word
});

/* #5982 — the opt-in narrator-read listing. */
const DEFAULT_ROW_KEYS = [
  'title',
  'language',
  'languageSource',
  'spokenTotal',
  'tagTotal',
  'narratorIdSpoken',
  'share',
  'modelNarrator',
  'demotedNarrator',
  'unknownOriginNarrator',
  'unattributedSpeech',
  'splitSpeech',
  'orphanSpoken',
  'tagNarratorSpan',
  'dashOnlySpoken',
  'castCount',
  'state',
  'reason',
  'chapters',
];

test('buildRow without narratorSpoken keeps exactly the default report keys', () => {
  const row = buildRow('T', { state: 'ok', reason: 'healthy', measurement: fakeMeasurement() }, 0.3);
  assert.deepEqual(Object.keys(row), DEFAULT_ROW_KEYS);
});

test('rowsMissingNarratorSpoken: flags measured rows without the listing, ignores unmeasured ones', () => {
  const measured = (label, extra) =>
    buildRow(label, { state: 'ok', reason: 'healthy', measurement: fakeMeasurement(extra) }, 0.3);
  const unmeasured = buildRow('U', { state: 'unmeasurable', reason: 'unsupported language', measurement: null }, null);
  const rows = [measured('has', { narratorSpoken: [] }), measured('stale'), unmeasured];
  assert.deepEqual(
    rowsMissingNarratorSpoken(rows).map((r) => r.title),
    ['stale'],
  );
  assert.deepEqual(rowsMissingNarratorSpoken([rows[0], unmeasured]), []);
});

test('buildRow carries narratorSpoken through unchanged when the measurement has it', () => {
  const narratorSpoken = [
    { chapterId: 7, sentenceIds: [1, 2], origin: 'model', spanText: 's', paragraphText: 'p' },
  ];
  const measurement = fakeMeasurement({ narratorSpoken });
  const row = buildRow('T', { state: 'ok', reason: 'healthy', measurement }, 0.3);
  assert.equal(row.narratorSpoken, narratorSpoken);
});

test('wantsNarratorSpoken: only LIST_NARRATOR_SPOKEN=1 turns the listing on', () => {
  assert.equal(wantsNarratorSpoken({ LIST_NARRATOR_SPOKEN: '1' }), true);
  assert.equal(wantsNarratorSpoken({}), false);
  assert.equal(wantsNarratorSpoken({ LIST_NARRATOR_SPOKEN: '0' }), false);
  assert.equal(wantsNarratorSpoken({ LIST_NARRATOR_SPOKEN: 'true' }), false);
  assert.equal(wantsNarratorSpoken({ LIST_NARRATOR_SPOKEN: '' }), false);
});

// measureBooks: main()'s per-book loop with the server modules injected, so
// the LIST_NARRATOR_SPOKEN hand-off is testable without a server/dist build.
function fakeServer({ withSpoken = true, failFor = null } = {}) {
  const calls = [];
  return {
    calls,
    resolveAttributionState: async (bookDir, options) => {
      calls.push({ bookDir, options });
      if (bookDir === failFor) throw new Error('disk gone');
      const measurement = fakeMeasurement(
        withSpoken && options?.collectNarratorSpoken ? { narratorSpoken: [] } : {},
      );
      return { state: 'ok', reason: 'healthy', measurement };
    },
    attributionShare: () => 0.3,
  };
}
const BOOKS = [
  { bookDir: '/w/books/a/s/one', label: 'a / s / one' },
  { bookDir: '/w/books/a/s/two', label: 'a / s / two' },
];

test('measureBooks: LIST_NARRATOR_SPOKEN=1 passes { collectNarratorSpoken: true } and rows carry narratorSpoken', async () => {
  const fake = fakeServer();
  const rows = await measureBooks(BOOKS, fake, { LIST_NARRATOR_SPOKEN: '1' });
  assert.deepEqual(fake.calls.map((c) => c.options), [{ collectNarratorSpoken: true }, { collectNarratorSpoken: true }]);
  assert.deepEqual(rows.map((r) => r.narratorSpoken), [[], []]);
  assert.deepEqual(rows.map((r) => r.title), ['a / s / one', 'a / s / two']);
});

test('measureBooks: without the flag no options are passed and rows lack narratorSpoken', async () => {
  const fake = fakeServer();
  const rows = await measureBooks(BOOKS, fake, {});
  assert.deepEqual(fake.calls.map((c) => c.options), [undefined, undefined]);
  assert.equal(rows.every((r) => !('narratorSpoken' in r)), true);
});

test('measureBooks: under the flag, a measured row without narratorSpoken throws the rebuild message', async () => {
  const fake = fakeServer({ withSpoken: false });
  await assert.rejects(
    measureBooks(BOOKS, fake, { LIST_NARRATOR_SPOKEN: '1' }),
    /LIST_NARRATOR_SPOKEN=1 was set but 2 measured book\(s\) came back without narratorSpoken: server\/dist predates the option\. Run "cd server && npm run build"/,
  );
});

test('measureBooks: a book that throws becomes an unmeasurable row and the run continues', async () => {
  const fake = fakeServer({ failFor: '/w/books/a/s/one' });
  const rows = await measureBooks(BOOKS, fake, {});
  assert.equal(rows.length, 2);
  assert.equal(rows[0].state, 'unmeasurable');
  assert.equal(rows[0].reason, 'error: disk gone');
  assert.equal(rows[0].share, null);
  assert.equal(rows[1].state, 'ok');
});

test('measureBooks: the cache folder of the library it walks is passed on (#6599)', async () => {
  const fake = fakeServer();
  await measureBooks(BOOKS, fake, {}, '/w/.analysis-cache');
  assert.deepEqual(fake.calls.map((c) => c.options), [
    { cacheDir: '/w/.analysis-cache' },
    { cacheDir: '/w/.analysis-cache' },
  ]);
});

test('resolveReportPath: the default is outside the folder the analysis-cache pick-up reads (#6599)', () => {
  const before = process.env.REPORT_PATH;
  delete process.env.REPORT_PATH;
  try {
    const parts = resolveReportPath().split(/[\\/]/).slice(-4);
    assert.deepEqual(parts, ['server', 'handoff', 'outbox', 'attribution-measurement-report.json']);
  } finally {
    if (before !== undefined) process.env.REPORT_PATH = before;
  }
});

test('main: the walked library\'s own cache folder reaches the measurement (#6599)', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'measure-main-'));
  const saved = { WORKSPACE_DIR: process.env.WORKSPACE_DIR, REPORT_PATH: process.env.REPORT_PATH };
  try {
    mkdirSync(join(workspace, 'books', 'a', 's', 'one', '.audiobook'), { recursive: true });
    writeFileSync(join(workspace, 'books', 'a', 's', 'one', '.audiobook', 'state.json'), '{}');
    process.env.WORKSPACE_DIR = workspace;
    process.env.REPORT_PATH = join(workspace, 'report.json');
    const fake = fakeServer();
    await main({ loadModules: async () => fake });
    assert.deepEqual(fake.calls.map((c) => c.options), [{ cacheDir: join(workspace, '.analysis-cache') }]);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

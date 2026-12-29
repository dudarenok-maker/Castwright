import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import {
  applyGeneratedRegion,
  parseRegisterFigures,
  buildStripRegion,
  buildLiveView,
  parseBodyGroupCounts,
  parseTitledSectionBodyCounts,
  reconcileRowShells,
  rewriteGcountInSection,
  main,
} from '../build-register-live-view.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PATH_FOR_REGISTER_BUILD = join(HERE, '..', 'build-register-live-view.mjs');
const REPO_ROOT = join(HERE, '..', '..');

test('applyGeneratedRegion replaces only the marked region', () => {
  const html = 'before\n<!-- BEGIN GENERATED:x -->old<!-- END GENERATED:x -->\nafter';
  const result = applyGeneratedRegion(html, 'x', 'new');
  assert.equal(result, 'before\n<!-- BEGIN GENERATED:x -->new<!-- END GENERATED:x -->\nafter');
});

test('applyGeneratedRegion throws when the marker pair is missing', () => {
  assert.throws(
    () => applyGeneratedRegion('no markers here', 'x', 'new'),
    /missing generated-region marker pair "x"/,
  );
});

function buildRegisterFixture({
  owed = 61,
  oldest = '**2026-06-01**',
  glanceRows = [['A', 37], ['B', 2], ['C', 4], ['D', 3], ['E', 10], ['G', 2], ['H', 2]],
  blocked = 5,
  unconfirmed = 2,
  a1StillOwed = 40,
  a1Subtotal = 60,
} = {}) {
  const rows = glanceRows
    .map(([l, n]) => `| **${l}** | Setup ${l} | ${n} |`)
    .join('\n');
  return `# On-box acceptance register

## At a glance

| Group | Setup | Rows |
|---|---|---|
${rows}
| — | **Blocked** (hardware absent) | ${blocked} |
| — | **Unconfirmed** (not debts until substantiated) | ${unconfirmed} |

**${owed} owed.** Oldest: ${oldest} (plan 161).

---

## Group A — setup a

### A1 · A title

<!-- stat:a1-still-owed ${a1StillOwed} -->
<!-- stat:a1-subtotal ${a1Subtotal} -->

Some body text.
`;
}

// Companion live-view fixture for buildRegisterFixture. Matches its default
// group letters (A, B, C, D, E, G, H). Task 7 (row-shell reconciliation) and
// Task 8 (idempotence) call this bare and need a structurally-complete page —
// not just the strip/glance regions this task exercises — so every group gets
// a full <header> plus at least one real <details class="item"> shell.
function buildLiveViewFixture({
  glance = { A: 37, B: 2, C: 4, D: 3, E: 10, G: 2, H: 2 },
  setupText = 'Setup text for the group',
  blocked = 5,
  unconfirmed = 2,
} = {}) {
  const rows = Object.entries(glance)
    .map(
      ([letter, count]) =>
        `      <tr><td><a href="#g${letter.toLowerCase()}">${letter}</a></td><td>${setupText}</td><td><!-- BEGIN GENERATED:glance:${letter} -->${count}<!-- END GENERATED:glance:${letter} --></td></tr>`,
    )
    .join('\n');

  const sections = Object.entries(glance)
    .map(
      ([letter, count]) => `  <section class="group" id="g${letter.toLowerCase()}">
    <header>
      <h3 class="gtitle"><span class="gtag">${letter}</span> Group ${letter} <span class="gcount">${count} rows</span></h3>
    </header>
    <details class="item">
      <summary><span class="num">${letter}1</span><span class="iname">fixture item</span><span class="chev">›</span></summary>
      <div class="body">
        <p>Fixture body.</p>
      </div>
    </details>
  </section>`,
    )
    .join('\n\n');

  return `<!doctype html>
<html>
<body>
  <div class="strip">
    <!-- BEGIN GENERATED:strip -->placeholder<!-- END GENERATED:strip -->
  </div>

  <div class="tscroll">
  <table class="glance">
    <thead><tr><th>Group</th><th>Setup</th><th>Rows</th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>
  </div>

${sections}

  <section class="group is-blocked" id="blocked">
    <header>
      <h3 class="gtitle"><span class="gtag">BLK</span> Blocked <span class="gcount">${blocked} rows</span></h3>
    </header>
    <details class="item">
      <summary><span class="num">BLK101</span><span class="iname">fixture blocked item</span><span class="chev">›</span></summary>
      <div class="body">
        <p>Fixture body.</p>
      </div>
    </details>
  </section>

  <section class="group is-soft" id="unconfirmed">
    <header>
      <h3 class="gtitle"><span class="gtag">?</span> Unconfirmed <span class="gcount">${unconfirmed} rows</span></h3>
    </header>
    <details class="item">
      <summary><span class="num">UNC101</span><span class="iname">fixture unconfirmed item</span><span class="chev">›</span></summary>
      <div class="body">
        <p>Fixture body.</p>
      </div>
    </details>
  </section>
</body>
</html>
`;
}

test('buildLiveView rewrites only the glance count cells that changed', () => {
  const md = buildRegisterFixture({ glanceRows: [['A', 5], ['B', 2]] });
  const html = buildLiveViewFixture({ glance: { A: 99, B: 2 } });
  const next = buildLiveView(md, html);
  assert.match(next, /BEGIN GENERATED:glance:A -->5<!-- END/);
  assert.match(next, /BEGIN GENERATED:glance:B -->2<!-- END/); // unchanged value, still rewritten byte-identically
});

test('buildLiveView never touches the Setup cell or the jump link', () => {
  const md = buildRegisterFixture();
  const html = buildLiveViewFixture({ setupText: 'A hand-authored, editorially shortened description' });
  const next = buildLiveView(md, html);
  assert.match(next, /A hand-authored, editorially shortened description/);
  assert.match(next, /<a href="#ga">A<\/a>/);
});

test('parseRegisterFigures reads the owed total, oldest debt, and A1 markers', () => {
  const figures = parseRegisterFigures(buildRegisterFixture());
  assert.equal(figures.owedTotal, 61);
  assert.equal(figures.oldestDebtRaw, '**2026-06-01**');
  assert.equal(figures.a1StillOwed, 40);
  assert.equal(figures.a1Subtotal, 60);
});

test('parseRegisterFigures excludes Blocked/Unconfirmed from glanceGroups', () => {
  const figures = parseRegisterFigures(buildRegisterFixture());
  assert.deepEqual([...figures.glanceGroups.keys()].sort(), ['A', 'B', 'C', 'D', 'E', 'G', 'H']);
  assert.equal(figures.blockedCount, 5);
  assert.equal(figures.unconfirmedCount, 2);
});

test('buildStripRegion derives the Groups tile excluding Blocked/Unconfirmed, and the Oldest-debt tile strips markup and the year', () => {
  const inner = buildStripRegion(parseRegisterFigures(buildRegisterFixture()));
  // 7 lettered groups, not 9 (Blocked/Unconfirmed excluded) — tile markup is
  // number-then-label, matching the real live-view's existing tile order.
  assert.match(inner, /<div class="n">7<\/div><div class="l">Groups<\/div>/);
  assert.match(inner, /06-01/);
  assert.doesNotMatch(inner, /2026-06-01/);
});

test('buildStripRegion does not derive the A1 tile from the owed total — the coincidence trap', () => {
  const withDifferentOwed = buildRegisterFixture({ owed: 999 });
  const inner = buildStripRegion(parseRegisterFigures(withDifferentOwed));
  assert.match(inner, /\(of 60\)/); // still A1's own subtotal marker, unaffected by owed=999
});

test('a missing A1 marker is an explicit error, not a silent skip', () => {
  const noMarkers = buildRegisterFixture().replace(
    /<!-- stat:a1-still-owed \d+ -->\n<!-- stat:a1-subtotal \d+ -->\n/,
    '',
  );
  assert.throws(() => parseRegisterFigures(noMarkers), /stat:a1-still-owed/);
});

test('parseBodyGroupCounts counts headings, not the glance table', () => {
  const md = `## Group A — setup a

### A1 · one
### A2 · two

## Group B — setup b

### B1 · one
`;
  const counts = parseBodyGroupCounts(md);
  assert.deepEqual([...counts.entries()], [['A', 2], ['B', 1]]);
});

test('buildLiveView rewrites a gcount span located by its enclosing section id, leaving gtitle prose untouched', () => {
  const md = buildRegisterFixture() + '\n### A2 · two\n### A3 · three\n';
  const html = buildLiveViewFixture();
  const next = buildLiveView(md, html);
  assert.match(next, /id="ga"[\s\S]*?<span class="gcount">3 rows<\/span>/);
  assert.match(next, /<span class="gtag">A<\/span> Group A/);
});

test('buildLiveView writes "0 rows" for a group whose last row has left the register', () => {
  const md = buildRegisterFixture({ glanceRows: [['A', 1], ['D', 0]] }) + '\n## Group D — empty\n\nNo rows owed.\n';
  const html = buildLiveViewFixture({ glance: { A: 1, D: 1 } });
  const next = buildLiveView(md, html);
  assert.match(next, /id="gd">(?:(?!<\/section>)[\s\S])*?<span class="gcount">0 rows<\/span>/);
});

test('parseTitledSectionBodyCounts derives Blocked/Unconfirmed counts from real rows, ignoring the glance-table cell', () => {
  const md = `## At a glance

| Group | Setup | Rows |
|---|---|---|
| — | **Blocked** (hardware absent) | 99 |
| — | **Unconfirmed** (not debts until substantiated) | 99 |

## Blocked — hardware not available

### first
### second
### third

## Unconfirmed — not debts until substantiated

- **only one** — still needs proof.
`;
  assert.deepEqual(parseTitledSectionBodyCounts(md), { blockedCount: 3, unconfirmedCount: 1 });
});

test('buildLiveView writes Blocked/Unconfirmed gcount from real body rows, even when the glance-table cell AND the previously-committed gcount are both stale (silent-drift bug)', () => {
  // Regression test: before this fix, a Blocked/Unconfirmed row added or
  // removed from the .md without a matching "## At a glance" table edit
  // went undetected -- the generator copied the stale, hand-typed glance
  // figure straight into the gcount span instead of counting the real rows,
  // the way every lettered group's gcount already does via
  // parseBodyGroupCounts. Demonstrated live on the real files: deleting one
  // Blocked subsection while leaving the glance cell unchanged still passed
  // BOTH `register:build --check` and `check-onbox-register` before this fix.
  const md = buildRegisterFixture({ blocked: 99, unconfirmed: 99 }) + `
## Blocked — hardware not available

### BLK101 · fixture blocked item

## Unconfirmed — not debts until substantiated

- **UNC101 · fixture unconfirmed item** — needs a real GPU.
`;
  // The previously-committed live view claims 5/2 -- also stale, also wrong.
  const html = buildLiveViewFixture({ blocked: 5, unconfirmed: 2 });
  const next = buildLiveView(md, html);
  // Real body has exactly one Blocked row and one Unconfirmed row: gcount
  // must reflect THAT, not the glance table's "99" nor the committed "5"/"2".
  assert.match(next, /id="blocked"[\s\S]*?<span class="gcount">1 row<\/span>/);
  assert.match(next, /id="unconfirmed"[\s\S]*?<span class="gcount">1 row<\/span>/);
});

test('a row added to the .md inserts a placeholder shell, wrapped in <details>, in markdown order', () => {
  const md = `## Group A — setup a

### A1 · first
### A2 · second (new)
`;
  const html = `<section class="group" id="ga">
      <header><h3 class="gtitle"><span class="gtag">A</span> setup a <span class="gcount">1 row</span></h3></header>
      <details class="item">
        <summary><span class="num">A1</span><span class="iname">first</span><span class="risk">r</span><span class="chev">›</span></summary>
        <div class="body">existing body</div>
      </details>
  </section>`;
  const next = reconcileRowShells(md, html);
  const order = [...next.matchAll(/<span class="num">(A\d+)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(order, ['A1', 'A2']);
  assert.match(next, /A2[\s\S]*body-placeholder/);
  assert.equal((next.match(/<details class="item">/g) ?? []).length, 2);
  assert.equal((next.match(/<\/details>/g) ?? []).length, 2); // balanced — the defect an earlier draft shipped
});

test('the header block is preserved verbatim, including the gcount span Task 6 already wrote', () => {
  const md = `## Group A — setup a

### A1 · first
`;
  const html = `<section class="group" id="ga">
      <header><h3 class="gtitle"><span class="gtag">A</span> The GPU box <span class="gcount">1 row</span></h3><p class="setup">hand-authored</p></header>
      <details class="item">
        <summary><span class="num">A1</span><span class="iname">first</span><span class="risk">r</span><span class="chev">›</span></summary>
        <div class="body">b</div>
      </details>
  </section>`;
  const next = reconcileRowShells(md, html);
  assert.match(next, /hand-authored/);
  assert.match(next, /<span class="gcount">1 row<\/span>/);
});

test('a row removed from the .md deletes its shell and nothing adjacent', () => {
  const md = `## Group A — setup a

### A1 · first
`;
  const html = `<section class="group" id="ga">
      <header><h3 class="gtitle">…<span class="gcount">2 rows</span></h3></header>
      <details class="item">
        <summary><span class="num">A1</span><span class="iname">first</span><span class="risk">r</span><span class="chev">›</span></summary>
        <div class="body">keep me</div>
      </details>
      <details class="item">
        <summary><span class="num">A2</span><span class="iname">discharged</span><span class="risk">r</span><span class="chev">›</span></summary>
        <div class="body">gone</div>
      </details>
  </section>`;
  const next = reconcileRowShells(md, html);
  assert.match(next, /keep me/);
  assert.doesNotMatch(next, /gone/);
});

test('reordered .md rows reorder shells, each body following its own ID', () => {
  const md = `## Group A — setup a

### A2 · second
### A1 · first
`;
  const html = `<section class="group" id="ga">
      <header><h3 class="gtitle">…<span class="gcount">2 rows</span></h3></header>
      <details class="item">
        <summary><span class="num">A1</span><span class="iname">first</span><span class="risk">r</span><span class="chev">›</span></summary>
        <div class="body">body one</div>
      </details>
      <details class="item">
        <summary><span class="num">A2</span><span class="iname">second</span><span class="risk">r</span><span class="chev">›</span></summary>
        <div class="body">body two</div>
      </details>
  </section>`;
  const next = reconcileRowShells(md, html);
  assert.ok(next.indexOf('body two') < next.indexOf('body one'), 'A2 (now first in .md order) must come before A1');
});

// --- BLK/UNC allocate-once IDs (#3587): Blocked/Unconfirmed shells keyed by ID ---

function blkUncShell(num, iname, body) {
  return `      <details class="item">
        <summary><span class="num">${num}</span><span class="iname">${iname}</span><span class="risk">r</span><span class="chev">›</span></summary>
        <div class="body">${body}</div>
      </details>`;
}

function blockedSection(shells) {
  return `<section class="group is-blocked" id="blocked">
      <header><h3 class="gtitle">…<span class="gcount">${shells.length} rows</span></h3></header>
${shells.join('\n')}
  </section>`;
}

function unconfirmedSection(shells) {
  return `<section class="group is-soft" id="unconfirmed">
      <header><h3 class="gtitle">…<span class="gcount">${shells.length} rows</span></h3></header>
${shells.join('\n')}
  </section>`;
}

test('a Blocked heading matches its shell by ID, not position or title', () => {
  const md = `## Blocked — hardware not available
<!-- next-id: BLK103 -->

### BLK101 · First blocked thing (#111)
### BLK102 · Second blocked thing (#222)
`;
  const html = blockedSection([
    blkUncShell('BLK102', 'Second blocked thing', 'second body'),
    blkUncShell('BLK101', 'First blocked thing', 'first body'),
  ]);
  const next = reconcileRowShells(md, html);
  assert.ok(next.indexOf('BLK101') < next.indexOf('BLK102'), 'md order must be preserved, not html order');
  assert.match(next, /BLK101<\/span>[\s\S]*?first body/);
  assert.match(next, /BLK102<\/span>[\s\S]*?second body/);
});

test('a Blocked ID with no shell yields a placeholder shell numbered with that ID', () => {
  const md = `## Blocked — hardware not available
<!-- next-id: BLK102 -->

### BLK101 · Something with no shell (#333)
`;
  const next = reconcileRowShells(md, blockedSection([]));
  assert.match(next, /<span class="num">BLK101<\/span><span class="iname">Something with no shell \(#333\)<\/span>/);
  assert.match(next, /class="body-placeholder"/);
});

test('a stale Blocked shell whose ID left the markdown is dropped, the rest kept', () => {
  const md = `## Blocked — hardware not available
<!-- next-id: BLK103 -->

### BLK101 · Kept thing
`;
  const html = blockedSection([
    blkUncShell('BLK101', 'Kept thing', 'kept body'),
    blkUncShell('BLK102', 'Discharged thing', 'stale body'),
  ]);
  const next = reconcileRowShells(md, html);
  assert.match(next, /kept body/);
  assert.doesNotMatch(next, /stale body/);
});

test('an Unconfirmed bullet is matched by its UNC ID, not by title or title prefix', () => {
  const md = `## Unconfirmed — not debts until substantiated
<!-- next-id: UNC102 -->

- **UNC101 · fs-38 Wave 1** (designed-voice authoring, PR #1800) — no explicit owed callout
`;
  const html = unconfirmedSection([blkUncShell('UNC101', 'a wholly different iname', 'unc body')]);
  const next = reconcileRowShells(md, html);
  assert.match(next, /unc body/);
  assert.doesNotMatch(next, /body-placeholder/);
});

test('reordering the two Unconfirmed bullets does not re-pair their bodies', () => {
  const md = `## Unconfirmed — not debts until substantiated
<!-- next-id: UNC103 -->

- **UNC102 · Second bullet**
- **UNC101 · First bullet**
`;
  const html = unconfirmedSection([
    blkUncShell('UNC101', 'First bullet', 'first body'),
    blkUncShell('UNC102', 'Second bullet', 'second body'),
  ]);
  const next = reconcileRowShells(md, html);
  assert.ok(next.indexOf('Second bullet') < next.indexOf('First bullet'));
  assert.match(next, /Second bullet[\s\S]*?second body/);
  assert.match(next, /First bullet[\s\S]*?first body/);
});

test('an id-less Blocked heading throws the BLK-ID error, even when a shell with that title exists', () => {
  const md = `## Blocked — hardware not available
<!-- next-id: BLK102 -->

### Legacy thing
`;
  const html = blockedSection([blkUncShell('—', 'Legacy thing', 'legacy body')]);
  assert.throws(
    () => reconcileRowShells(md, html),
    /Blocked row \u0022Legacy thing\u0022 has no BLK ID: allocate one from the section\u0027s next-id marker \(e\.g\. BLK102\) and bump the marker/,
  );
});

test('the id-less hint reads the section marker, and says nothing of an example when there is none', () => {
  const html = blockedSection([]);
  const withMarker = `## Blocked — hardware not available
<!-- next-id: BLK131 -->

### Legacy thing
`;
  assert.throws(() => reconcileRowShells(withMarker, html), /\(e\.g\. BLK131\) and bump the marker/);
  const noMarker = `## Blocked — hardware not available

### Legacy thing
`;
  assert.throws(
    () => reconcileRowShells(noMarker, html),
    (err) => /has no BLK ID/.test(err.message) && !/e\.g\./.test(err.message) && /next-id/.test(err.message),
  );
});

test('a heading with the right ID but the wrong separator names the expected separator, not "no ID"', () => {
  const md = `## Blocked — hardware not available
<!-- next-id: BLK108 -->

### BLK107 - Hyphen separated thing
`;
  assert.throws(
    () => reconcileRowShells(md, blockedSection([])),
    (err) => /separator/.test(err.message) && /BLK107 · /.test(err.message) && !/has no BLK ID/.test(err.message),
  );
  const unc = `## Unconfirmed — not debts until substantiated
<!-- next-id: UNC103 -->

- **UNC102 - dash thing**
`;
  assert.throws(() => reconcileRowShells(unc, unconfirmedSection([])), /separator[\s\S]*UNC102 · /);
});

test('an id-less Unconfirmed bullet throws the UNC-ID error', () => {
  const md = `## Unconfirmed — not debts until substantiated
<!-- next-id: UNC102 -->

- **Legacy bullet** — no id
`;
  const html = unconfirmedSection([blkUncShell('—', 'Legacy bullet', 'legacy body')]);
  assert.throws(
    () => reconcileRowShells(md, html),
    /Unconfirmed row \u0022Legacy bullet\u0022 has no UNC ID: allocate one from the section\u0027s next-id marker \(e\.g\. UNC102\) and bump the marker/,
  );
});

test('a Blocked heading carrying a UNC ID (wrong section prefix) counts as id-less', () => {
  const md = `## Blocked — hardware not available

### UNC101 · Misfiled thing
`;
  assert.throws(() => reconcileRowShells(md, blockedSection([])), /has no BLK ID/);
});

test('the publish-token heading is not treated as a row', () => {
  const md = `## Live view

### The publish token — never hand-edit it

Some prose.

## Group A — setup a

### A1 · first
`;
  const html = `<section class="group" id="ga">
      <header><h3 class="gtitle">…<span class="gcount">1 row</span></h3></header>
      <details class="item">
        <summary><span class="num">A1</span><span class="iname">first</span><span class="risk">r</span><span class="chev">›</span></summary>
        <div class="body">b</div>
      </details>
  </section>`;
  const next = reconcileRowShells(md, html);
  const order = [...next.matchAll(/<span class="num">([^<]+)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(order, ['A1']);
});

test('build then build is a no-op on an LF checkout', () => {
  const md = buildRegisterFixture();
  const html = buildLiveViewFixture();
  const once = buildLiveView(md, html);
  const twice = buildLiveView(md, once);
  assert.equal(once, twice);
});

test('build then --check passes on an LF checkout', () => {
  const md = buildRegisterFixture();
  const html = buildLiveViewFixture();
  const built = buildLiveView(md, html);
  assert.equal(buildLiveView(md, built), built);
});

test('a CRLF-normalised input passes --check rather than failing on every line', () => {
  const md = buildRegisterFixture();
  const html = buildLiveViewFixture().replace(/\n/g, '\r\n');
  // main() reads via readNormalized, so the CRLF html degrades to a correct
  // comparison rather than a whole-file false failure — exercised at the
  // main()-level test below, not here (buildLiveView itself is CRLF-agnostic
  // string work; readNormalized is main()'s job).
  const built = buildLiveView(md, html.replace(/\r\n/g, '\n'));
  assert.doesNotMatch(built, /\r\n/);
});

test('main() writes LF even when the tracked file is CRLF, and --check passes after', () => {
  const dir = mkdtempSync(join(tmpdir(), 'register-build-'));
  try {
    const mdPath = join(dir, 'register.md');
    const htmlPath = join(dir, 'live-view.html');
    writeFileSync(mdPath, buildRegisterFixture().replace(/\n/g, '\r\n'));
    writeFileSync(htmlPath, buildLiveViewFixture().replace(/\n/g, '\r\n'));
    const writeExit = main('register.md', 'live-view.html', { repoRoot: dir, check: false });
    assert.equal(writeExit, 0);
    const written = readFileSync(htmlPath, 'utf8');
    assert.doesNotMatch(written, /\r\n/);
    const checkExit = main('register.md', 'live-view.html', { repoRoot: dir, check: true });
    assert.equal(checkExit, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('main() reports a clean exit-1 with the new error, not an uncaught crash, for an id-less Blocked row', () => {
  // reconcileTitledSection throws on a Blocked/Unconfirmed row without a
  // BLK/UNC ID. main() must turn that into the same clean, actionable exit-1
  // every other drift case reports, not a raw stack trace out of the CI step.
  const dir = mkdtempSync(join(tmpdir(), 'register-build-'));
  try {
    const mdPath = join(dir, 'register.md');
    const htmlPath = join(dir, 'live-view.html');
    const md = buildRegisterFixture() + `
## Blocked — hardware not available

### an id-less blocked row
`;
    writeFileSync(mdPath, md);
    writeFileSync(htmlPath, buildLiveViewFixture());
    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    let exit;
    try {
      exit = main('register.md', 'live-view.html', { repoRoot: dir, check: true });
    } finally {
      console.error = original;
    }
    assert.equal(exit, 1);
    assert.match(errors.join('\n'), /Blocked row "an id-less blocked row" has no BLK ID/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the real register and its real live view agree (register:build --check)', () => {
  const result = spawnSync(
    process.execPath,
    [CLI_PATH_FOR_REGISTER_BUILD, '--check'],
    { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('--check fails when a committed shell still carries the placeholder class, even if otherwise up to date', () => {
  const dir = mkdtempSync(join(tmpdir(), 'register-build-'));
  try {
    const mdPath = join(dir, 'register.md');
    const htmlPath = join(dir, 'live-view.html');
    writeFileSync(mdPath, buildRegisterFixture());
    const html = buildLiveViewFixture().replace(
      /<summary><span class="num">A1<\/span>.*?<\/summary>/s,
      (m) => `${m}\n<p class="body-placeholder">TODO</p>`,
    );
    writeFileSync(htmlPath, html);
    const exit = main('register.md', 'live-view.html', { repoRoot: dir, check: true });
    assert.equal(exit, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('reconcileOneSection preserves literal $1 and $& in row body text (string.replace special-pattern corruption bug)', () => {
  // Test the bug where body text containing $1, $&, etc. gets corrupted by
  // String.prototype.replace's special-pattern interpretation. When the
  // replacer is a string (not a function), $1 is interpreted as capture group 1,
  // and $& is the whole match. This test verifies the fix: using a replacer
  // function instead.
  const md = `## Group A — setup a

### A1 · title with shell
### A2 · title without shell
`;
  // Create HTML with one existing shell containing $1 and $& in the body
  const html = `<section class="group" id="ga">
      <header><h3 class="gtitle">…<span class="gcount">2 rows</span></h3></header>
      <details class="item">
        <summary><span class="num">A1</span><span class="iname">title with shell</span><span class="chev">›</span></summary>
        <div class="body">Shell says: bash deploy.sh $1 and check $& status</div>
      </details>
  </section>`;

  const result = reconcileRowShells(md, html);

  // The literal text "$1" and "$&" must appear unchanged in the output
  // (a sanity check, not the bug-discriminating assertion below: $&'s
  // bug-path expansion reinserts the whole original matched section
  // verbatim, which itself contains this literal text as a substring, so
  // this assertion alone cannot fail under the bug).
  assert.match(result, /bash deploy\.sh \$1 and check \$& status/);
  // Structural check: exactly one section open tag. Under the bug, "$1" in
  // the replacement string is read as sectionRegex's capture group 1
  // (headerAndOpen, itself containing `id="ga"`), and "$&" as the WHOLE
  // original match (which contains its own headerAndOpen too) -- each
  // expansion adds a duplicate `id="ga"` on top of the one the correct,
  // un-corrupted output already carries.
  assert.equal((result.match(/id="ga"/g) ?? []).length, 1);
});

test('reconcileTitledSection preserves literal $1 and $& in row body text (string.replace special-pattern corruption bug)', () => {
  // Test the same bug in reconcileTitledSection (Blocked/Unconfirmed sections).
  // The Blocked section keys its shells by BLK ID.
  //
  // A prior version of this test used "$PORT" and a whole-string substring
  // match, and it passed even against the un-fixed (buggy) code: "$P" is not
  // one of JavaScript's special replacement-pattern sequences (only $1-$99,
  // $&, $`, $', $$ and $<name> are), so "$PORT" survives untouched either
  // way; and $&'s bug-path expansion reinserts the WHOLE original matched
  // section (verbatim, including the row's own literal body text as a
  // substring of it), so a plain `assert.match` for that literal text still
  // finds it inside the reinjected blob. Neither assertion could ever fail.
  // This version uses "$1" — a real digit-group reference into
  // reconcileTitledSection's own 3-capture sectionRegex (header, body,
  // closeTag) — and a STRUCTURAL count (how many times `id="blocked"`
  // appears) rather than a substring match, since the bug's $1/$& expansions
  // each reinsert a copy of the section's own opening tag.
  const md = `## Blocked — hardware not available

### BLK101 · Server config
`;
  const html = `<section class="group is-blocked" id="blocked">
      <header><h3 class="gtitle">…<span class="gcount">1 row</span></h3></header>
      <details class="item">
        <summary><span class="num">BLK101</span><span class="iname">Server config</span><span class="chev">›</span></summary>
        <div class="body">Port is $1 and full match is $&amp; below</div>
      </details>
  </section>`;

  const result = reconcileRowShells(md, html);

  // The literal text "$1" and "$&" must survive unchanged (a sanity check,
  // not the bug-discriminating assertion below: $&'s bug-path expansion
  // reinserts the whole original matched section verbatim, which itself
  // contains this literal text as a substring, so this assertion alone
  // cannot fail under the bug).
  assert.match(result, /Port is \$1 and full match is \$&amp; below/);
  // Structural check: exactly one section open tag. Under the bug, "$1" in
  // the replacement string is read as sectionRegex's capture group 1
  // (headerAndOpen, itself containing `id="blocked"`), and "$&" as the
  // WHOLE original match (which contains its own headerAndOpen too) --
  // each expansion adds a duplicate `id="blocked"` on top of the one the
  // correct, un-corrupted output already carries.
  assert.equal((result.match(/id="blocked"/g) ?? []).length, 1);
});

test('SHELL_BY_ID_REGEX matches a shell with <summary> on its own line (hand-authored formatting)', () => {
  // Regression test for data-loss bug: if a shell's <summary> is on its own line
  // with indentation, the regex should still match and preserve the body.
  // This is a real, plausible authoring style when someone hand-edits the HTML.
  const md = `## Group A — setup a

### A1 · title
### A2 · another
`;
  // Create HTML where A1's shell has <summary> on its own line
  const html = `<section class="group" id="ga">
      <header><h3 class="gtitle">…<span class="gcount">2 rows</span></h3></header>
      <details class="item">
        <summary>
          <span class="num">A1</span><span class="iname">title</span><span class="chev">›</span>
        </summary>
        <div class="body">Real hand-authored content for A1</div>
      </details>
      <details class="item">
        <summary><span class="num">A2</span><span class="iname">another</span><span class="chev">›</span></summary>
        <div class="body">Content for A2</div>
      </details>
  </section>`;

  const result = reconcileRowShells(md, html);

  // The real body content must survive, not be replaced by the placeholder
  assert.match(result, /Real hand-authored content for A1/);
  assert.doesNotMatch(result, /A1[\s\S]*?Not yet published/);
  assert.doesNotMatch(result, /body-placeholder/);
  // Verify both rows are present in the correct order
  const rowIds = [...result.matchAll(/<span class="num">([^<]+)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(rowIds, ['A1', 'A2']);
});

test('SHELL_BY_ID_REGEX matches a BLK-numbered Blocked shell with <summary> on its own line (hand-authored formatting)', () => {
  // Companion to the Group A test above, for the Blocked section, which
  // reuses the same shell regex now that the title-matching path is retired.
  const md = `## Blocked — hardware not available

### BLK101 · Server config
`;
  const html = `<section class="group is-blocked" id="blocked">
      <header><h3 class="gtitle">…<span class="gcount">1 row</span></h3></header>
      <details class="item">
        <summary>
          <span class="num">BLK101</span><span class="iname">Server config</span><span class="chev">›</span>
        </summary>
        <div class="body">Real hand-authored content for the Blocked row</div>
      </details>
  </section>`;

  const result = reconcileRowShells(md, html);

  assert.match(result, /Real hand-authored content for the Blocked row/);
  assert.doesNotMatch(result, /body-placeholder/);
});

test('inter-shell content (blank lines, comments) between shells is NOT preserved during reconciliation', () => {
  // Regression test: verify that non-shell content between shells is dropped.
  // Shells are preserved verbatim, but the section body is rebuilt by joining
  // shells with newlines, so blank lines, HTML comments, or other markup
  // between shells does not survive.
  const md = `## Group A — setup a

### A1 · first
### A2 · second
`;
  // Create HTML with shells separated by blank lines and an HTML comment
  const html = `<section class="group" id="ga">
      <header><h3 class="gtitle">…<span class="gcount">2 rows</span></h3></header>
      <details class="item">
        <summary><span class="num">A1</span><span class="iname">first</span><span class="chev">›</span></summary>
        <div class="body">body one</div>
      </details>

      <!-- this comment between shells should not survive -->

      <details class="item">
        <summary><span class="num">A2</span><span class="iname">second</span><span class="chev">›</span></summary>
        <div class="body">body two</div>
      </details>
  </section>`;

  const result = reconcileRowShells(md, html);

  // Both shells must be present with their original body content
  assert.match(result, /body one/);
  assert.match(result, /body two/);
  // But the inter-shell comment and blank lines should be gone
  assert.doesNotMatch(result, /this comment between shells/);
  // Verify the shells are now adjacent with no extra blank lines between them
  // (shells are joined by '\n', and indentation is part of each shell's capture)
  assert.match(result, /<\/details>\n\s+<details class="item">/);
});

test('rewriteGcountInSection fails when target section gcount is missing, even if a later section has one', () => {
  // Regression test: the regex uses a lazy match [\\s\\S]*? between the section opening
  // and the gcount span, which is unbounded — it can match across section boundaries.
  // If the target section's gcount span is missing BUT another gcount span exists
  // later in the document, the unbounded lazy match would silently find the wrong span
  // instead of throwing a "no gcount span found" error. This test verifies that the
  // regex is now bounded to only search within the target section (up to </section>).
  const html = buildLiveViewFixture({ glance: { A: 2, B: 3, C: 4 } });

  // Manually remove the gcount span from section B (the middle section)
  // while leaving section C's gcount intact, simulating the failure mode.
  const htmlWithMissingGcountB = html.replace(
    /(<section class="group" id="gb">\s*<header>[\s\S]*?)<span class="gcount">3 rows<\/span>/,
    '$1'
  );

  // Verify that section B's gcount was actually removed
  assert.doesNotMatch(htmlWithMissingGcountB, /id="gb"[\s\S]*?<span class="gcount">3 rows/);
  // AND section C's gcount still exists (to trigger the unbounded-match failure mode)
  assert.match(htmlWithMissingGcountB, /id="gc"[\s\S]*?<span class="gcount">4 rows/);

  // Attempting to rewrite B's gcount should throw an error, NOT silently match C's gcount
  assert.throws(
    () => rewriteGcountInSection(htmlWithMissingGcountB, 'gb', 5),
    /no gcount span found in section#gb/
  );
});

// buildRegisterFixture() has no '## Blocked'/'## Unconfirmed' section, so the
// idempotence tests above ('build then build is a no-op', 'build then --check
// passes') never call reconcileTitledSection at all — reconcileRowShells only
// invokes it for a section whose title matches /^Blocked\b/ or /^Unconfirmed\b/
// (see reconcileRowShells' loop over splitMdSections' output), and neither
// heading exists in that fixture. A regression in reconcileTitledSection's own
// idempotence (e.g. reintroducing the extra '\n' the comment above it
// documents, "idempotence failure, Task 8 Step 2") would leave every existing
// fixture test green. These two tests close that gap by extending the .md
// fixture with real Blocked/Unconfirmed sections (titles matching
// buildLiveViewFixture()'s default "fixture blocked item"/"fixture
// unconfirmed item" shells) and running the same build-then-build check.
test('build then build is a no-op when the .md has Blocked and Unconfirmed sections', () => {
  const md = buildRegisterFixture() + `
## Blocked — hardware not available

### BLK101 · fixture blocked item

Needs a real GPU.

## Unconfirmed — not debts until substantiated

- **UNC101 · fixture unconfirmed item** — not yet run on real hardware.
`;
  const html = buildLiveViewFixture();
  const once = buildLiveView(md, html);
  const twice = buildLiveView(md, once);
  assert.equal(once, twice);
});

test('build then --check passes when the .md has Blocked and Unconfirmed sections', () => {
  const md = buildRegisterFixture() + `
## Blocked — hardware not available

### BLK101 · fixture blocked item

Needs a real GPU.

## Unconfirmed — not debts until substantiated

- **UNC101 · fixture unconfirmed item** — not yet run on real hardware.
`;
  const html = buildLiveViewFixture();
  const built = buildLiveView(md, html);
  assert.equal(buildLiveView(md, built), built);
});


// --- BLK/UNC allocate-once IDs (#3587): Blocked/Unconfirmed shells keyed by ID ---

test('ID-bearing Blocked rows are keyed by ID, not position: swapping them in the markdown moves each body with its ID', () => {
  const md = `## Blocked — hardware not available
<!-- next-id: BLK103 -->

### BLK102 · Second blocked thing
### BLK101 · First blocked thing
`;
  const html = blockedSection([
    blkUncShell('BLK101', 'First blocked thing', 'first body'),
    blkUncShell('BLK102', 'Second blocked thing', 'second body'),
  ]);
  const next = reconcileRowShells(md, html);
  assert.ok(next.indexOf('BLK102') < next.indexOf('BLK101'), 'md order must win');
  assert.match(next, /BLK102<\/span>[\s\S]*?second body/);
  assert.match(next, /BLK101<\/span>[\s\S]*?first body/);
  assert.ok(next.indexOf('second body') < next.indexOf('BLK101'), 'second body stays with BLK102');
});

test('a new BLK102 row with no shell gets a placeholder shell numbered BLK102, which --check then reports as body-placeholder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'register-build-'));
  try {
    const md = buildRegisterFixture() + `
## Blocked — hardware not available
<!-- next-id: BLK103 -->

### BLK101 · fixture blocked item
### BLK102 · A brand new blocked row
`;
    const html = buildLiveViewFixture().replace(
      '<span class="num">—</span><span class="iname">fixture blocked item',
      '<span class="num">BLK101</span><span class="iname">fixture blocked item',
    );
    const built = buildLiveView(md, html);
    assert.match(built, /<span class="num">BLK102<\/span><span class="iname">A brand new blocked row<\/span>/);
    assert.match(built, /class="body-placeholder"/);
    writeFileSync(join(dir, 'register.md'), md);
    writeFileSync(join(dir, 'live-view.html'), built);
    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    let exit;
    try {
      exit = main('register.md', 'live-view.html', { repoRoot: dir, check: true });
    } finally {
      console.error = original;
    }
    assert.equal(exit, 1);
    assert.match(errors.join('\n'), /body-placeholder/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('building twice is idempotent for ID-bearing Blocked and Unconfirmed sections', () => {
  const md = buildRegisterFixture() + `
## Blocked — hardware not available
<!-- next-id: BLK102 -->

### BLK101 · fixture blocked item

## Unconfirmed — not debts until substantiated
<!-- next-id: UNC102 -->

- **UNC101 · fixture unconfirmed item** (note)
`;
  const first = buildLiveView(md, buildLiveViewFixture());
  assert.match(first, /<span class="num">BLK101<\/span>/);
  assert.match(first, /<span class="num">UNC101<\/span>/);
  assert.equal(buildLiveView(md, first), first);
});

test('write mode names every row it left as a placeholder shell on stderr and exits 1, still writing the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'register-build-'));
  try {
    const md = buildRegisterFixture() + `
## Blocked — hardware not available
<!-- next-id: BLK103 -->

### BLK101 · fixture blocked item
### BLK102 · A brand new blocked row
`;
    const html = buildLiveViewFixture().replace(
      '<span class="num">—</span><span class="iname">fixture blocked item',
      '<span class="num">BLK101</span><span class="iname">fixture blocked item',
    );
    writeFileSync(join(dir, 'register.md'), md);
    writeFileSync(join(dir, 'live-view.html'), html);
    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    let exit;
    try {
      exit = main('register.md', 'live-view.html', { repoRoot: dir });
    } finally {
      console.error = original;
    }
    assert.equal(exit, 1);
    assert.match(errors.join('\n'), /BLK102/);
    assert.doesNotMatch(errors.join('\n'), /BLK101/);
    assert.match(readFileSync(join(dir, 'live-view.html'), 'utf8'), /class="body-placeholder"/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function runWriteMode(dir) {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  let exit;
  try {
    exit = main('register.md', 'live-view.html', { repoRoot: dir });
  } finally {
    console.error = original;
  }
  return { exit, message: errors.join('\n') };
}

function placeholderRun(extraMd, replaceHtml = (h) => h) {
  const dir = mkdtempSync(join(tmpdir(), 'register-build-'));
  try {
    writeFileSync(join(dir, 'register.md'), buildRegisterFixture() + extraMd);
    writeFileSync(join(dir, 'live-view.html'), replaceHtml(buildLiveViewFixture()));
    return runWriteMode(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const BLK_MD = `
## Blocked — hardware not available
<!-- next-id: BLK103 -->

### BLK101 · fixture blocked item
### BLK102 · A brand new blocked row
`;
test('a placeholder for a lettered-group row tells the author to bump the owed total as well as the glance count', () => {
  const { exit, message } = placeholderRun('\n### A141 · New lettered row\n');
  assert.equal(exit, 1);
  assert.match(message, /A141 has no live-view block yet/);
  assert.match(message, /glance-table count and "N owed" total/);
});

test('a placeholder for only a Blocked row names its glance cell and says the owed total does not change', () => {
  const { exit, message } = placeholderRun(BLK_MD);
  assert.equal(exit, 1);
  assert.match(message, /BLK102 has no live-view block yet/);
  assert.match(message, /Blocked glance-table count/);
  assert.doesNotMatch(message, /"N owed" total are/);
  assert.match(message, /owed total does not change/);
});

test('a placeholder for only an Unconfirmed row names the Unconfirmed cell and leaves the owed total alone', () => {
  const md = `
## Unconfirmed — not debts until substantiated
<!-- next-id: UNC103 -->

- **UNC101 · fixture unconfirmed item**
- **UNC102 · A brand new unconfirmed row**
`;
  const { exit, message } = placeholderRun(md);
  assert.equal(exit, 1);
  assert.match(message, /UNC102 has no live-view block yet/);
  assert.match(message, /Unconfirmed glance-table count/);
  assert.doesNotMatch(message, /"N owed" total are/);
  assert.match(message, /owed total does not change/);
});

test('a mixed set of placeholders uses plural wording and includes the owed-total clause', () => {
  const { exit, message } = placeholderRun(`${BLK_MD}\n## Group B — setup b\n\n### B1 · B title\n### B141 · New lettered row\n`);
  assert.equal(exit, 1);
  assert.match(message, /B141, BLK102 have no live-view block yet/);
  assert.match(message, /for the new rows/);
  assert.match(message, /"N owed" total/);
});

test('a hand-authored block pasted into the wrong section is refused with nothing written, naming the ID and the section', () => {
  const dir = mkdtempSync(join(tmpdir(), 'register-build-'));
  try {
    const md = `${buildRegisterFixture()}\n### A141 · Probe new lettered row\n\n## Group B — setup b\n\n### B1 · B title\n`;
    const misplaced = `    <details class="item">
      <summary><span class="num">A141</span><span class="iname">Probe new lettered row</span><span class="chev">›</span></summary>
      <div class="body"><p>HAND-AUTHORED-SENTINEL</p></div>
    </details>
`;
    const html = buildLiveViewFixture().replace(
      /(<section class="group" id="gb">\s*<header>[\s\S]*?<\/header>\n)/,
      (m) => `${m}${misplaced}`,
    );
    writeFileSync(join(dir, 'register.md'), md);
    writeFileSync(join(dir, 'live-view.html'), html);
    const { exit, message } = runWriteMode(dir);
    assert.equal(exit, 1);
    assert.match(message, /A141/);
    assert.match(message, /section#gb/);
    assert.doesNotMatch(message, /no live-view block yet/);
    assert.equal(readFileSync(join(dir, 'live-view.html'), 'utf8'), html);
    assert.match(readFileSync(join(dir, 'live-view.html'), 'utf8'), /HAND-AUTHORED-SENTINEL/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function shellFor(id, body, iname = 'Probe new lettered row') {
  return `    <details class="item">
      <summary><span class="num">${id}</span><span class="iname">${iname}</span><span class="chev">›</span></summary>
      <div class="body"><p>${body}</p></div>
    </details>
`;
}

// Runs write mode over a scratch dir and returns what it left on disk.
function writeModeRun(md, html) {
  const dir = mkdtempSync(join(tmpdir(), 'register-build-'));
  try {
    writeFileSync(join(dir, 'register.md'), md);
    writeFileSync(join(dir, 'live-view.html'), html);
    const result = runWriteMode(dir);
    return { ...result, onDisk: readFileSync(join(dir, 'live-view.html'), 'utf8'), html };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const ORIGINAL_A1_BODY = '<p>Fixture body.</p>';

test('a hand-authored block copied from a neighbour above it, ID unchanged, is refused as a duplicate with nothing written', () => {
  const md = `${buildRegisterFixture()}\n### A141 · Probe new lettered row\n`;
  const html = buildLiveViewFixture().replace(
    /(<section class="group" id="ga">\s*<header>[\s\S]*?<\/header>\n)/,
    (m) => `${m}${shellFor('A1', 'HAND-AUTHORED-SENTINEL')}`,
  );
  const { exit, message, onDisk } = writeModeRun(md, html);
  assert.equal(exit, 1);
  assert.match(message, /A1\b/);
  assert.match(message, /section#ga/);
  assert.match(message, /remove one/);
  assert.doesNotMatch(message, /no live-view block yet/);
  assert.equal(onDisk, html);
  assert.match(onDisk, /HAND-AUTHORED-SENTINEL/);
  assert.match(onDisk, new RegExp(ORIGINAL_A1_BODY));
});

test('a hand-authored block copied from a neighbour below it, ID unchanged, is refused as a duplicate with nothing written', () => {
  const md = `${buildRegisterFixture()}\n### A141 · Probe new lettered row\n`;
  const html = buildLiveViewFixture().replace(
    /(<section class="group" id="ga">[\s\S]*?<\/details>\n)/,
    (m) => `${m}${shellFor('A1', 'HAND-AUTHORED-SENTINEL')}`,
  );
  const { exit, message, onDisk } = writeModeRun(md, html);
  assert.equal(exit, 1);
  assert.match(message, /A1\b/);
  assert.match(message, /remove one/);
  assert.equal(onDisk, html);
  assert.match(onDisk, /HAND-AUTHORED-SENTINEL/);
  assert.match(onDisk, new RegExp(ORIGINAL_A1_BODY));
});

test('a misplaced block whose ID the owner section already holds says to remove one, not to move it', () => {
  const md = `${buildRegisterFixture()}\n## Group B — setup b\n\n### B1 · B title\n`;
  const html = buildLiveViewFixture().replace(
    /(<section class="group" id="gb">\s*<header>[\s\S]*?<\/header>\n)/,
    (m) => `${m}${shellFor('A1', 'STRAY-COPY')}`,
  );
  const { exit, message, onDisk } = writeModeRun(md, html);
  assert.equal(exit, 1);
  assert.match(message, /remove one/);
  assert.doesNotMatch(message, /move the block/);
  assert.equal(onDisk, html);
});

test('a lettered row heading with a separator other than a middle dot is refused, naming the ID and the separator, with no block', () => {
  const md = `${buildRegisterFixture()}\n### A141 - Probe new lettered row\n`;
  const html = buildLiveViewFixture();
  const { exit, message, onDisk } = writeModeRun(md, html);
  assert.equal(exit, 1);
  assert.match(message, /A141/);
  assert.match(message, /separator/);
  assert.match(message, /A141 · <title>/);
  assert.equal(onDisk, html);
});

test('a lettered row heading with the wrong separator is refused and its hand-authored block survives on disk', () => {
  const md = `${buildRegisterFixture()}\n### A141 - Probe new lettered row\n`;
  const html = buildLiveViewFixture().replace(
    /(<section class="group" id="ga">\s*<header>[\s\S]*?<\/header>\n)/,
    (m) => `${m}${shellFor('A141', 'HAND-AUTHORED-SENTINEL')}`,
  );
  const { exit, message, onDisk } = writeModeRun(md, html);
  assert.equal(exit, 1);
  assert.match(message, /A141/);
  assert.equal(onDisk, html);
  assert.match(onDisk, /HAND-AUTHORED-SENTINEL/);
});

test('a discharged lettered row (block in the live view, heading gone from the markdown) is dropped without error', () => {
  const md = buildRegisterFixture();
  const html = buildLiveViewFixture().replace(
    /(<section class="group" id="ga">[\s\S]*?<\/details>\n)/,
    (m) => `${m}${shellFor('A2', 'DISCHARGED-BODY')}`,
  );
  const { exit, onDisk } = writeModeRun(md, html);
  assert.equal(exit, 0);
  assert.doesNotMatch(onDisk, /DISCHARGED-BODY/);
  assert.doesNotMatch(onDisk, /<span class="num">A2<\/span>/);
});

for (const [name, mutate] of [
  ['<details class="item" open>', (b) => b.replace('<details class="item">', '<details class="item" open>')],
  ["single-quoted class", (b) => b.replace('<details class="item">', "<details class='item'>")],
  ['trailing-space num', (b) => b.replace('<span class="num">A141</span>', '<span class="num">A141 </span>')],
]) {
  test(`a new row's hand-authored block spelled with ${name} is refused, naming the section, with nothing written`, () => {
    const md = `${buildRegisterFixture()}\n### A141 · Probe new lettered row\n`;
    const html = buildLiveViewFixture().replace(
      /(<section class="group" id="ga">\s*<header>[\s\S]*?<\/header>\n)/,
      (m) => `${m}${mutate(shellFor('A141', 'HAND-AUTHORED-SENTINEL'))}`,
    );
    const { exit, message, onDisk } = writeModeRun(md, html);
    assert.equal(exit, 1);
    assert.match(message, /section#ga/);
    assert.equal(onDisk, html);
    assert.match(onDisk, /HAND-AUTHORED-SENTINEL/);
  });
}

for (const heading of ['### A141', '### A141 · ']) {
  test(`a lettered row heading "${heading}" with no title is refused, naming the ID`, () => {
    const md = `${buildRegisterFixture()}\n${heading}\n`;
    const html = buildLiveViewFixture();
    const { exit, message, onDisk } = writeModeRun(md, html);
    assert.equal(exit, 1);
    assert.match(message, /A141/);
    assert.match(message, /separator/);
    assert.equal(onDisk, html);
  });
}

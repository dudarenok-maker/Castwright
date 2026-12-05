// #3398: the register-vs-live-view row comparison (`--mirror-report`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareRegisterToLiveView,
  normaliseMirrorText,
  parseLiveViewRowMirrors,
  parseRegisterRowBodies,
} from '../check-onbox-register.mjs';
import {
  CLI_PATH,
  buildRowContentLiveView,
  buildSingleGroupRegister,
  item,
  withCliRepo,
  PROV_LIVE,
  PROV_REGISTER,
} from './check-onbox-register-test-support.mjs';

const mdRow = (id, body) => `## Group A — box\n\n### ${id} · Thing (#12)\n\n${body}\n\n---\n`;
const htmlRow = (id, body) =>
  `<details class="item"><summary><span class="num">${id}</span><span class="iname">Thing (#12)</span></summary><div class="body">${body}</div></details>`;

const MD_BODY = [
  'Seen on 2026-09-06 in [PR #34](https://example.test/pull/34).',
  '',
  '**Owed:**',
  '',
  '- The "Design & preview" run isn\'t done - check `qwen_*` and `<id>` stay.',
  '- **Second** item, see [the plan](../plan.md).',
  '',
  "**Proven so far:** _nothing_ yet.",
].join('\n');
const HTML_BODY = [
  '<p>Seen on 2026-09-06 in <a href="https://example.test/pull/34">PR #34</a>.</p>',
  '<p><strong>Owed:</strong></p>',
  '<ol>',
  '  <li>The &ldquo;Design &amp; preview&rdquo; run isn&#8217;t done &ndash; check <code>qwen_*</code> and <code>&lt;id&gt;</code> stay.</li>',
  '  <li><strong>Second</strong> item, see <a href="x.html">the plan</a>.</li>',
  '</ol>',
  '<p><strong>Proven so far:</strong> <em>nothing</em> yet.</p>',
].join('\n');

const compare = (md, html, id = 'A101') =>
  compareRegisterToLiveView(mdRow(id, md), htmlRow(id, html));
const owedMd = (...items) => `**Owed:**\n\n${items.map((i) => `- ${i}`).join('\n')}`;
const owedHtml = (...items) =>
  '<p><strong>Owed:</strong></p><ul>' + items.map((i) => '<li>' + i + '</li>').join('') + '</ul>';

test('mirror: identical rows give no findings across entities and list styles', () => {
  assert.deepEqual(compare(MD_BODY, HTML_BODY), []);
});

test('mirror: normaliser reduces both markups to the same text', () => {
  assert.equal(
    normaliseMirrorText('**A**  “b” – [c](d) `e_f`'),
    normaliseMirrorText('<strong>A</strong> &#8220;b&#8221; &#8212; <a href="d">c</a> <code>e_f</code>'),
  );
  assert.equal(normaliseMirrorText('&amp;lt;'), '&lt;');
});

test('mirror: the markdown parser stops a row at --- and Owed at the next bold label', () => {
  const rows = parseRegisterRowBodies(
    `${mdRow('A101', '**Owed:** Both of these.\n\n1. one\n   wrapped\n   - nested\n2. two\n\n**Setup:**\n\n- not owed')}\n- outside\n`,
  );
  const row = rows.get('A101');
  assert.equal(row.owed.lead, '**Owed:** Both of these.');
  assert.deepEqual(row.owed.items, ['one wrapped nested', 'two']);
  assert.ok(!row.text.includes('outside'));
});

test('mirror: the markdown parser reads Blocked headings and Unconfirmed bullets', () => {
  const rows = parseRegisterRowBodies(
    '## Blocked\n\n### BLK101 · gpu\n\ntext\n\n## Unconfirmed\n\n- **UNC101 · maybe** since 2026-01-02\n  and #5\n- **UNC102 · other**\n',
  );
  assert.deepEqual([...rows.keys()], ['BLK101', 'UNC101', 'UNC102']);
  assert.ok(rows.get('UNC101').text.includes('#5'));
  assert.equal(rows.get('BLK101').owed, null);
});

test('mirror: the HTML parser reads summary, body and top-level Owed items', () => {
  const rows = parseLiveViewRowMirrors(
    htmlRow(
      'A101',
      '<p><b>Owed (2 of 3):</b></p><ul><li>one<ul><li>nested</li></ul></li></ul><ol><li>two</li></ol><p><strong>Setup:</strong></p><ul><li>not owed</li></ul>',
    ),
  );
  const row = rows.get('A101');
  assert.deepEqual(row.owed.items.map(normaliseMirrorText), ['one nested', 'two']);
  assert.equal(normaliseMirrorText(row.owed.lead), 'owed (2 of 3):');
  assert.ok(row.text.includes('Thing (#12)'));
});

test('mirror: owed-count when the lists differ in length', () => {
  const found = compare(owedMd('one', 'two'), owedHtml('one'));
  assert.equal(found.length, 1);
  assert.equal(found[0].id, 'A101');
  assert.equal(found[0].kind, 'owed-count');
  assert.match(found[0].detail, /register has 2 .*live view has 1/);
});

test('mirror: owed-count when only one side has the label', () => {
  const found = compare(owedMd('one'), '<p>none</p>');
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'owed-count');
  assert.match(found[0].detail, /only in the register/);
  assert.match(compare('none', owedHtml('one'))[0].detail, /only in the live view/);
});

test('mirror: owed-item names the item number and the text around the first difference', () => {
  const long = 'x'.repeat(100);
  const found = compare(owedMd('same', `${long} register`), owedHtml('same', `${long.replace('x', 'y')} page`));
  assert.equal(found.length, 1);
  assert.equal(found[0].id, 'A101');
  assert.equal(found[0].kind, 'owed-item');
  // The window starts at the first differing character, so a change past
  // character 80 does not print two identical strings.
  assert.equal(
    found[0].detail,
    `item 2: register "${'x'.repeat(60)}..." / live view "y${'x'.repeat(59)}..."`,
  );
  const late = `${'x'.repeat(200)} register`;
  const lateFound = compare(owedMd(late), owedHtml(late.replace('register', 'page')));
  assert.equal(lateFound[0].detail, `item 1: register "...${'x'.repeat(29)} register" / live view "...${'x'.repeat(29)} page"`);
});

test('mirror: date-missing when the page lacks a register date', () => {
  const found = compare('Run 2026-09-06, again 2026-09-07, 2026-09-07.', '<p>Run 2026-09-06.</p>');
  assert.deepEqual(found, [{ id: 'A101', kind: 'date-missing', detail: '2026-09-07' }]);
});

test('mirror: ref-missing when the page lacks a register number, even as a prefix of another', () => {
  const found = compare('See #34 and #345.', '<p>See #345.</p>');
  assert.deepEqual(found, [{ id: 'A101', kind: 'ref-missing', detail: '#34' }]);
});

test('mirror: a date or number only on the page is not a finding', () => {
  assert.deepEqual(compare('Text.', '<p>Text. 2026-09-07 #99</p>'), []);
});

test('mirror: a row without Owed on both sides gives no Owed finding', () => {
  assert.deepEqual(compare('- a list', '<ul><li>another</li></ul>'), []);
});

test('mirror: a row on one side only is left to the presence check', () => {
  assert.deepEqual(compareRegisterToLiveView(mdRow('A101', 'x #7'), item('A102', 't')), []);
});

test('mirror: --mirror-report exits 0 and ends with a count line', () => {
  const run = spawnSync(process.execPath, [CLI_PATH, '--mirror-report'], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  assert.match(
    run.stdout.trim().split('\n').at(-1),
    /^mirror report: \d+ findings? in \d+ of \d+ rows compared \(owed-count \d+, owed-item \d+, date-missing \d+, ref-missing \d+\)\.$/,
  );
});

test('mirror: --mirror-report refuses to be combined with another flag', () => {
  const run = spawnSync(process.execPath, [CLI_PATH, '--mirror-report', '--stamped-since', 'HEAD'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--mirror-report takes no other arguments/);
});

// Shaped like row A30: a `> …` block quote directly after the last Owed bullet.
test('mirror: a block quote directly after the last Owed bullet is not part of it', () => {
  const md = [
    '**Owed:**',
    '',
    '- First.',
    '- If practical, force a swap-step failure',
    '  and read the log.',
    '> **Known limitation (#2583):** the swap step is not retried.',
    '> A second quoted line.',
    '',
    '**Setup:** a box.',
  ].join('\n');
  assert.deepEqual(parseRegisterRowBodies(mdRow('A101', md)).get('A101').owed.items, [
    'First.',
    'If practical, force a swap-step failure and read the log.',
  ]);
});

test('mirror: a heading, fence or thematic break at column 0 also ends an Owed item', () => {
  for (const ender of ['#### Notes', '***', '___', '<!-- note -->']) {
    const row = parseRegisterRowBodies(mdRow('A101', `**Owed:**\n\n- one\n${ender}\ntail`)).get('A101');
    assert.deepEqual(row.owed.items, ['one'], ender);
  }
});

// Shaped like row A127: literal markup and an entity inside register code spans.
test('mirror: register code spans keep literal tags and entities, the page side is decoded', () => {
  const md = owedMd(
    'What version 2 changes: `<div class="dropcap">T</div>he night was cold.` and `&amp;` stay.',
  );
  const html = owedHtml(
    'What version 2 changes: <code>&lt;div class=&quot;dropcap&quot;&gt;T&lt;/div&gt;he night was cold.</code> and <code>&amp;amp;</code> stay.',
  );
  assert.deepEqual(compare(md, html), []);
  // The code span's content still has to match.
  assert.equal(compare(owedMd('`&amp;`'), owedHtml('<code>&amp;</code>'))[0].kind, 'owed-item');
});

// Shaped like row E108: a placeholder that starts like a real tag name.
test('mirror: a register code-span placeholder that looks like an <a> tag survives', () => {
  const md = owedMd('Run `node vitest.mjs run <a test file whose test never resolves>`, or wait.');
  const html = owedHtml(
    'Run <code>node vitest.mjs run &lt;a test file whose test never resolves&gt;</code>, or wait.',
  );
  assert.deepEqual(compare(md, html), []);
});

test('mirror: code spans inside link text and emphasis still compare equal', () => {
  assert.deepEqual(
    compare(
      owedMd('See [the `a_b` flag](x.md) and **`c*d`** and `` e`f ``.'),
      owedHtml('See <a href="x">the <code>a_b</code> flag</a> and <strong><code>c*d</code></strong> and <code>e`f</code>.'),
    ),
    [],
  );
});

// The default (no-flag) run, spawned against a throwaway copy of the CLI.
function runDefault(registerBody, pageBody) {
  return withCliRepo((repo, cli) => {
    mkdirSync(join(repo, 'docs', 'testing'), { recursive: true });
    const register = buildSingleGroupRegister('B', [101], 102).replace('Body text.', registerBody);
    writeFileSync(join(repo, PROV_REGISTER), register);
    const view = buildRowContentLiveView([{ id: 'B101', body: pageBody, title: 'thing 101' }], 'B');
    writeFileSync(join(repo, PROV_LIVE), view);
    return cli([]);
  });
}

test('mirror: the default run passes a mirrored pair', () => {
  const run = runDefault('Seen on 2026-09-06.', 'Seen on 2026-09-06.');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /check:onbox-register: OK/);
});

test('mirror: the default run fails a date-missing drift and names the row', () => {
  const run = runDefault('Seen on 2026-09-06.', 'Seen.');
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /rows do not mirror/);
  assert.match(run.stderr, /B101: date-missing: 2026-09-06/);
  assert.doesNotMatch(run.stdout, /check:onbox-register: OK/);
});

test('mirror: the label line is compared, whichever side of the bold a parenthetical sits', () => {
  const md = (text) => `**Owed** (${text}):\n\n- one`;
  const html = (text) => `<p><strong>Owed (${text}):</strong></p><ul><li>one</li></ul>`;
  assert.deepEqual(compare(md('see Setup'), html('see Setup')), []);
  assert.deepEqual(compare(md('see Setup'), `<p><strong>Owed</strong> (see Setup):</p><ul><li>one</li></ul>`), []);
  const found = compare(md('see Setup'), html('see below'));
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'owed-item');
  assert.match(found[0].detail, /^label line: /);
  // Text after the label on the same line is part of it (shaped like row E107).
  const same = compare('**Owed:** never co-reside.\n\n- one', '<p><strong>Owed:</strong> always co-reside.</p><ul><li>one</li></ul>');
  assert.equal(same[0].kind, 'owed-item');
  assert.match(same[0].detail, /^label line: /);
});

test('mirror: a non-list Owed paragraph before the next bold label is compared', () => {
  const md = (text) => `**Owed:**\n\n- one\n\n${text}\n\n**Proven so far:** x.`;
  const html = (text) =>
    `<p><strong>Owed:</strong></p><ul><li>one</li></ul><p>${text}</p><p><strong>Proven so far:</strong> x.</p>`;
  assert.deepEqual(compare(md('Not a regression.'), html('Not a regression.')), []);
  const found = compare(md('Not a regression.'), html('A regression.'));
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'owed-item');
  assert.match(found[0].detail, /^item 2: /);
  // A paragraph on one side only changes the count.
  assert.equal(compare(md('Extra.'), owedHtml('one') + '<p><strong>Proven so far:</strong> x.</p>')[0].kind, 'owed-count');
});

test('mirror: unlabelled prose after the list, with no bold label after it, is not Owed text', () => {
  // Shaped like row C1: the older rows run Proven / Setup prose on unlabelled.
  const md = '**Owed:**\n\n- one\n\n**Setup:** a box.';
  const html = '<p><strong>Owed:</strong></p><ul><li>one</li></ul><p>Needs a box.</p><p class="src">src</p>';
  assert.deepEqual(compare(md, html), []);
  // Neither side labelled: the trailing prose is not Owed text, so rewording it on one side is not a finding.
  assert.deepEqual(compare('**Owed:**\n\n- one\n\nNeeds a box.', html.replace('a box', 'a GPU box')), []);
});

test('mirror: register prose with no bold label after it, which the page lacks, is not an owed-count finding', () => {
  const found = compare('**Owed:**\n\n- one\n\nNeeds a box.', owedHtml('one') + '<p class="src">src</p>');
  assert.deepEqual(found, []);
});

test("mirror: a labelled register against an unlabelled page counts the page's extra item", () => {
  const md = '**Owed:**\n\n- one\n\n**Setup:** a box.';
  const found = compare(md, '<p><strong>Owed:</strong></p><ul><li>one</li><li>two</li></ul><p class="src">src</p>');
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'owed-count');
});

test('mirror: a commented-out Owed bullet is not an item', () => {
  const md = '**Owed:**\n\n- one\n<!--\n- retired item\n-->\n- two';
  assert.deepEqual(parseRegisterRowBodies(mdRow('A101', md)).get('A101').owed.items, ['one', 'two']);
  assert.deepEqual(compare(md, owedHtml('one', 'two')), []);
});

test('mirror: an Unconfirmed bullet ends at the next bullet', () => {
  const rows = parseRegisterRowBodies(
    '## Unconfirmed\n\n- **UNC101 · maybe** since 2026-01-02\n- **UNC102 · other** see #77\n',
  );
  assert.ok(!rows.get('UNC101').text.includes('UNC102'));
  assert.ok(!rows.get('UNC101').text.includes('#77'));
  assert.ok(rows.get('UNC102').text.includes('#77'));
});

test('mirror: comparison ignores case only', () => {
  assert.equal(normaliseMirrorText('Run The CLI'), normaliseMirrorText('<em>run the cli</em>'));
  assert.deepEqual(compare(owedMd('Run The CLI'), owedHtml('run the cli')), []);
});

// The real files for the whole-file test; a snapshot of three rows (taken from
// them at #3398) for the hand-applied drifts, so discharging or rewording a
// real row cannot break this suite.
const REAL_REGISTER = readFileSync(
  fileURLToPath(new URL('../../docs/testing/onbox-acceptance-register.md', import.meta.url)),
  'utf8',
);
const REAL_PAGE = readFileSync(
  fileURLToPath(new URL('../../docs/testing/onbox-acceptance-register-live-view.html', import.meta.url)),
  'utf8',
);
const SNAP_REGISTER = readFileSync(
  fileURLToPath(new URL('./fixtures/onbox-mirror-register.md', import.meta.url)),
  'utf8',
);
const SNAP_PAGE = readFileSync(
  fileURLToPath(new URL('./fixtures/onbox-mirror-page.html', import.meta.url)),
  'utf8',
);

test('mirror: the real register and live view mirror each other', () => {
  assert.deepEqual(compareRegisterToLiveView(REAL_REGISTER, REAL_PAGE), []);
});

test('mirror: the snapshot rows mirror each other', () => {
  assert.deepEqual(compareRegisterToLiveView(SNAP_REGISTER, SNAP_PAGE), []);
});

for (const [name, id, from, to] of [
  ['A105 never -> always', 'A105', 'never co-reside', 'always co-reside'],
  ['E107 fix-agent -> implementer', 'E107', 'dispatch a real <code>fix-agent</code>', 'dispatch a real <code>implementer</code>'],
  ['A106 criteria 2 to 5 -> 2 to 4', 'A106', 'run sheet criteria 2 to 5', 'run sheet criteria 2 to 4'],
]) {
  test(`mirror: a real-page edit is caught (${name})`, () => {
    assert.ok(SNAP_PAGE.includes(from), from);
    const found = compareRegisterToLiveView(SNAP_REGISTER, SNAP_PAGE.replace(from, to));
    assert.deepEqual(found.map((f) => [f.id, f.kind]), [[id, 'owed-item']]);
  });
}

test('mirror: an edit to the register alone is caught (A105)', () => {
  const found = compareRegisterToLiveView(SNAP_REGISTER.replace('never co-reside', 'always co-reside'), SNAP_PAGE);
  assert.deepEqual(found.map((f) => [f.id, f.kind]), [['A105', 'owed-item']]);
});

test('mirror: the trailing E107 paragraph inverted is caught', () => {
  const from = 'is not a regression, because the guard fails open';
  assert.ok(SNAP_PAGE.includes(from) && SNAP_REGISTER.includes(from));
  const found = compareRegisterToLiveView(SNAP_REGISTER, SNAP_PAGE.replace(from, 'is a regression, because the guard fails open'));
  assert.deepEqual(found.map((f) => [f.id, f.kind]), [['E107', 'owed-item']]);
});

// A106's page has no bold label after its Owed list, so a paragraph added to
// both sides is read the same way on both and is not a count mismatch.
test('mirror: an Owed paragraph added to both sides of a row with no page label passes (A106)', () => {
  const para = "Record each criterion's result on #3058.";
  const marker = '**Proven so far:**';
  const at = SNAP_REGISTER.indexOf(marker, SNAP_REGISTER.indexOf('### A106'));
  assert.ok(at > 0);
  const register = SNAP_REGISTER.slice(0, at) + para + '\n\n' + SNAP_REGISTER.slice(at);
  const a106 = SNAP_PAGE.indexOf('A106');
  const close = SNAP_PAGE.indexOf('</ul>', a106) + '</ul>'.length;
  const page = SNAP_PAGE.slice(0, close) + '<p>Record each criterion&#39;s result on #3058.</p>' + SNAP_PAGE.slice(close);
  assert.deepEqual(compareRegisterToLiveView(register, page), []);
});

test('mirror: a page-only trailing paragraph on a page without a bold label passes', () => {
  const md = '**Owed:**\n\n- one\n\n**Setup:** a box.';
  const html = '<p><strong>Owed:</strong></p><ul><li>one</li></ul><p>Extra.</p><p class="src">src</p>';
  assert.deepEqual(compare(md, html), []);
});

test('mirror: a register Owed paragraph the page lacks is an owed-count (page without a bold label)', () => {
  const md = '**Owed:**\n\n- one\n\nNeeds a box.\n\n**Setup:** a box.';
  const html = '<p><strong>Owed:</strong></p><ul><li>one</li></ul><p class="src">src</p>';
  assert.deepEqual(compare(md, html).map((f) => f.kind), ['owed-count']);
});

test('mirror: a register Owed paragraph the page words differently is an owed-item (page without a bold label)', () => {
  const md = '**Owed:**\n\n- one\n\nNeeds a box.\n\n**Setup:** a box.';
  const html = '<p><strong>Owed:</strong></p><ul><li>one</li></ul><p>Extra.</p><p class="src">src</p>';
  assert.deepEqual(compare(md, html).map((f) => f.kind), ['owed-item']);
});

// A106's page has no bold label after its Owed list; its register row does.
const a106Register = (para) => {
  const at = SNAP_REGISTER.indexOf('**Proven so far:**', SNAP_REGISTER.indexOf('### A106'));
  assert.ok(at > 0);
  return SNAP_REGISTER.slice(0, at) + para + '\n\n' + SNAP_REGISTER.slice(at);
};
const a106Page = (para) => {
  const close = SNAP_PAGE.indexOf('</ul>', SNAP_PAGE.indexOf('A106')) + '</ul>'.length;
  return SNAP_PAGE.slice(0, close) + '<p>' + para + '</p>' + SNAP_PAGE.slice(close);
};

test('mirror: an Owed paragraph added to the register only, page without a bold label, is an owed-count (A106)', () => {
  const found = compareRegisterToLiveView(
    a106Register('Criterion 6 is also owed: repeat criterion 2 on a 3-card box.'),
    SNAP_PAGE,
  );
  assert.deepEqual(found.map((f) => [f.id, f.kind]), [['A106', 'owed-count']]);
});

test('mirror: opposite-meaning Owed paragraphs on both sides, page without a bold label, are an owed-item (A106)', () => {
  const found = compareRegisterToLiveView(
    a106Register('A negative criterion-5 result IS a regression.'),
    a106Page('A negative criterion-5 result is NOT a regression.'),
  );
  assert.deepEqual(found.map((f) => [f.id, f.kind]), [['A106', 'owed-item']]);
});

test('mirror: a wrapped Owed paragraph is one item', () => {
  const md = '**Owed:**\n\n- one\n\nA paragraph\nwrapped over lines.\n\n**Setup:** x.';
  const html =
    '<p><strong>Owed:</strong></p><ul><li>one</li></ul><p>A paragraph wrapped over lines.</p><p><strong>Setup:</strong> x.</p>';
  assert.deepEqual(compare(md, html), []);
});

test('mirror: a blank line separates two Owed paragraphs', () => {
  const md = '**Owed:**\n\n- one\n\nFirst.\n\nSecond.\n\n**Setup:** x.';
  const html =
    '<p><strong>Owed:</strong></p><ul><li>one</li></ul><p>First.</p><p>Second.</p><p><strong>Setup:</strong> x.</p>';
  assert.deepEqual(compare(md, html), []);
  assert.deepEqual(parseRegisterRowBodies(mdRow('A101', md)).get('A101').owed.items, ['one', 'First.', 'Second.']);
});

test('mirror: a parenthetical label compares equal with or without the page colon', () => {
  assert.deepEqual(
    compare('**Owed (2 of 3):**\n\n- one', '<p><strong>Owed (2 of 3)</strong></p><ul><li>one</li></ul>'),
    [],
  );
});

test('mirror: --mirror-report names the rows without an Owed label', () => {
  const run = spawnSync(process.execPath, [CLI_PATH, '--mirror-report'], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  const expected = [...parseRegisterRowBodies(REAL_REGISTER)]
    .filter(([, row]) => row.owed === null)
    .map(([id]) => id)
    .join(' ');
  const line = run.stdout.split('\n').find((l) => l.startsWith('rows with no Owed label'));
  assert.ok(line, run.stdout);
  assert.ok(line.endsWith(`: ${expected}`), line);
});

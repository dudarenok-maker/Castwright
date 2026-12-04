// #3398: the register-vs-live-view row comparison (`--mirror-report`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  `<p><strong>Owed:</strong></p><ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;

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
  assert.deepEqual(row.owed, ['one wrapped nested', 'two']);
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
  assert.deepEqual(row.owed.map(normaliseMirrorText), ['one nested', 'two']);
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

test('mirror: owed-item names the item number and the first 80 characters of each side', () => {
  const long = 'x'.repeat(100);
  const found = compare(owedMd('same', `${long} register`), owedHtml('same', `${long.replace('x', 'y')} page`));
  assert.equal(found.length, 1);
  assert.equal(found[0].id, 'A101');
  assert.equal(found[0].kind, 'owed-item');
  assert.equal(
    found[0].detail,
    `item 2: register "${'x'.repeat(80)}" / live view "y${'x'.repeat(79)}"`,
  );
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
  const run = spawnSync(process.execPath, [CLI_PATH, '--mirror-report'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(
    run.stdout.trim().split('\n').at(-1),
    /^mirror report: \d+ findings? in \d+ of \d+ rows compared \(owed-count \d+, owed-item \d+, date-missing \d+, ref-missing \d+\)\.$/,
  );
});

test('mirror: --mirror-report refuses to be combined with another flag', () => {
  const run = spawnSync(process.execPath, [CLI_PATH, '--mirror-report', '--stamped-since', 'HEAD'], {
    encoding: 'utf8',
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
  assert.deepEqual(parseRegisterRowBodies(mdRow('A101', md)).get('A101').owed, [
    'First.',
    'If practical, force a swap-step failure and read the log.',
  ]);
});

test('mirror: a heading, fence or thematic break at column 0 also ends an Owed item', () => {
  for (const ender of ['#### Notes', '***', '___', '<!-- note -->']) {
    const row = parseRegisterRowBodies(mdRow('A101', `**Owed:**\n\n- one\n${ender}\ntail`)).get('A101');
    assert.deepEqual(row.owed, ['one'], ender);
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

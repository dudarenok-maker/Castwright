// ops-55 (#2241): guard that the mandated PR-review-gate mechanism is
// actually model-reachable, not just documented. The failure mode this
// closes: CLAUDE.md/model-routing/SKILL.md describe a gate that a dispatched
// subagent cannot actually invoke (the built-in `code-review` skill is
// user-invocable only — `disable-model-invocation`), and nothing catches the
// wiring rotting apart from prose review.
//
// **Assertions are referred to elsewhere BY NAME, never by number.** This
// header used to enumerate "four assertions" in an order that did not match
// the order the test() calls appear in, so a plan saying "retarget assertion
// 3" was ambiguous between two different tests. Do not reintroduce a numbered
// list here — `git grep "^test(" scripts/tests/review-gate-mechanism.test.mjs`
// is the authoritative inventory and cannot drift.
//
// What this file locks, in themes rather than numbers:
//   - the gate skill stays model-invocable and resolvable (path exists, no
//     disable-model-invocation, frontmatter `name:` == directory basename);
//   - pr-review-gate/SKILL.md — not model-routing — carries the dispatch
//     mechanism and the review-depth ladder, and model-routing carries no second
//     copy of the sections that moved out of it on 2026-08-13;
//   - CLAUDE.md's before-shipping step 10 still names the skill;
//   - both references/*.md exist AND are named by SKILL.md, so the dispatch
//     prompt cannot point a reviewer at a file it never learns about;
//   - every intra-repo .md link in the governance docs and skills resolves.
//
// Run via `npm run test:hooks` (node --test). CLAUDE.md is an `extraFiles`
// entry on the `test:hooks` step in scripts/verify-cache.mjs, and
// `.claude/skills/**` is one of that step's globs (added 2026-08-13, replacing
// three hand-listed literals that could not see a file which did not exist
// yet). Without both, a diff touching only those paths would print
// test:hooks [cached] and skip the very guard that diff would break — the
// #1847 trap the comments there document at length.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { readNormalized } from '../lib/read-normalized.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const GATE_SKILL_PATH = join(REPO_ROOT, '.claude', 'skills', 'pr-review-gate', 'SKILL.md');
const ROUTING_SKILL_PATH = join(REPO_ROOT, '.claude', 'skills', 'model-routing', 'SKILL.md');
const CLAUDE_MD_PATH = join(REPO_ROOT, 'CLAUDE.md');
const AGENTS_DIR = join(REPO_ROOT, '.claude', 'agents');

/** Legal `effort:` values per the harness's own schema: five named levels OR
 *  an integer (`Cs([Nr(["low","medium","high","xhigh","max"]), at().int()])`).
 *  The int branch is admitted deliberately even though this repo uses no
 *  integer efforts today — a guard that rejects what the harness accepts is a
 *  guard that gets deleted the first time someone legitimately needs one. */
const NAMED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
function isLegalEffort(value) {
  return NAMED_EFFORTS.includes(value) || /^\d+$/.test(value);
}

/** Parses the role table out of model-routing/SKILL.md. Rows look like:
 *    | `pr-reviewer` | Premium | `opus` | `xhigh` | Dispatch for … |
 *  Derived, never hand-listed here: a literal roster in this file would be a
 *  third copy of the same six rows, which is the drift this guard exists to
 *  catch. */
function parseRoleTable() {
  const src = readNormalized(ROUTING_SKILL_PATH);
  const section = /\n## Named dispatch roles\n([\s\S]*?)(?=\n## )/.exec(src);
  assert.ok(section, 'model-routing/SKILL.md has no "## Named dispatch roles" section');
  const rows = [];
  for (const line of section[1].split('\n')) {
    const m = /^\|\s*\u0060([^\u0060]+)\u0060\s*\|\s*([^|]+?)\s*\|\s*\u0060([^\u0060]+)\u0060\s*\|\s*\u0060([^\u0060]+)\u0060\s*\|/.exec(line);
    if (m) rows.push({ name: m[1], tier: m[2], model: m[3], effort: m[4] });
  }
  return rows;
}

/** Reads an agent definition's YAML frontmatter into a flat key→string map.
 *  readNormalized, not readFileSync: the frontmatter regex needs a literal
 *  '\n---', which misses on a CRLF checkout (#2291). */
function readAgentFrontmatter(name) {
  const path = join(AGENTS_DIR, `${name}.md`);
  assert.ok(existsSync(path), `missing agent definition ${path}`);
  const fm = /^---\n([\s\S]*?)\n---/.exec(readNormalized(path));
  assert.ok(fm, `${name}.md has no --- frontmatter block`);
  return Object.fromEntries(
    fm[1]
      .split('\n')
      .map((l) => /^([a-z-]+):\s*(.*)$/.exec(l))
      .filter(Boolean)
      .map((m) => [m[1], m[2].trim()]),
  );
}

test('pr-review-gate/SKILL.md exists and does not disable model invocation', () => {
  assert.ok(existsSync(GATE_SKILL_PATH), `missing ${GATE_SKILL_PATH}`);
  // readNormalized, not a bare readFileSync: the frontmatter regex below
  // requires a literal '\n---', which misses on a CRLF checkout (#2291).
  const src = readNormalized(GATE_SKILL_PATH);
  const frontmatterMatch = /^---\n([\s\S]*?)\n---/.exec(src);
  assert.ok(frontmatterMatch, 'pr-review-gate/SKILL.md has no --- frontmatter block');
  const frontmatter = frontmatterMatch[1];
  assert.doesNotMatch(
    frontmatter,
    /disable-model-invocation:\s*true/,
    'pr-review-gate/SKILL.md sets disable-model-invocation: true — a dispatched ' +
      'subagent could no longer invoke it, defeating the whole point of ops-55',
  );
});

test("pr-review-gate/SKILL.md's frontmatter name: matches its directory", () => {
  // The path existing (assertion 1 above) is not sufficient on its own: the
  // convention is that the skill's directory basename IS its identifier, and
  // frontmatter `name:` must agree with it. A rename of `name:` to anything
  // else would leave the file at the same path, still without
  // disable-model-invocation, still readable by every other assertion here —
  // and still mismatched with the directory that names it. Assertion 1
  // covers the path half of that invariant; this assertion covers the
  // frontmatter half, deriving the expected value from the directory itself
  // rather than a hardcoded literal.
  const expectedName = basename(dirname(GATE_SKILL_PATH));
  // readNormalized: see the comment on the same read above.
  const src = readNormalized(GATE_SKILL_PATH);
  const frontmatterMatch = /^---\n([\s\S]*?)\n---/.exec(src);
  assert.ok(frontmatterMatch, 'pr-review-gate/SKILL.md has no --- frontmatter block');
  const frontmatter = frontmatterMatch[1];
  const nameRegex = new RegExp(`^name:\\s*${expectedName}\\s*$`, 'm');
  assert.match(
    frontmatter,
    nameRegex,
    `pr-review-gate/SKILL.md's frontmatter name: is not exactly ` +
      `"${expectedName}" (its own directory basename) — Skill(skill: ` +
      `"${expectedName}") would no longer resolve to this file`,
  );
});

test('pr-review-gate/SKILL.md carries the dispatch mechanism and the review-depth ladder', () => {
  // Retargeted 2026-08-13: this assertion used to read model-routing's
  // "## Mandatory independent review (PRs)" section, which has moved into this
  // skill. It must read the file that now OWNS the rule, or it certifies a
  // section that no longer exists.
  const src = readNormalized(GATE_SKILL_PATH);

  const dispatch = /\n## Dispatch\n([\s\S]*?)(?=\n## )/.exec(src);
  assert.ok(dispatch, 'pr-review-gate/SKILL.md has no "## Dispatch" section');
  assert.match(
    dispatch[1],
    /non-fork/,
    'the Dispatch section no longer requires a non-fork reviewer — a fork ' +
      'inherits the dispatching session, which is the opposite of independent review',
  );

  const ladder = /\n## Review depth\n([\s\S]*?)(?=\n## )/.exec(src);
  assert.ok(ladder, 'pr-review-gate/SKILL.md has no "## Review depth" section');
  for (const level of ['low', 'medium', 'high']) {
    assert.match(
      ladder[1],
      new RegExp('`' + level + '`'),
      `the review-depth ladder no longer names \`${level}\``,
    );
  }
});

test("CLAUDE.md's before-shipping step 10 references pr-review-gate", () => {
  const src = readFileSync(CLAUDE_MD_PATH, 'utf8');
  const stepMatch = /^10\. \*\*Independent PR review\.\*\*.*$/m.exec(src);
  assert.ok(
    stepMatch,
    'could not find before-shipping checklist step 10 ("Independent PR review") ' +
      'in CLAUDE.md — it may have been renumbered or reworded',
  );
  assert.match(
    stepMatch[0],
    /pr-review-gate/,
    'before-shipping step 10 no longer references pr-review-gate — the entry ' +
      'point maintainers actually follow must name the model-invocable skill',
  );
});

test('pr-review-gate/SKILL.md names both reference files, and they exist', () => {
  // The dispatch prompt points the reviewer at references/reviewer-brief.md BY
  // PATH. This layout's new failure mode is that path not resolving: the
  // reviewer is handed no rubric at all and reviews from generic instinct,
  // silently. Checking existence alone is not enough — a file nobody names is
  // just as unreachable as one that isn't there.
  const src = readNormalized(GATE_SKILL_PATH);
  const skillDir = dirname(GATE_SKILL_PATH);
  for (const rel of ['references/reviewer-brief.md', 'references/findings-triage.md']) {
    assert.ok(existsSync(join(skillDir, rel)), `missing ${rel} under ${skillDir}`);
    const literal = rel.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    assert.match(
      src,
      new RegExp(literal),
      `pr-review-gate/SKILL.md never names ${rel} — a reviewer would never be ` +
        `told to read it, so the rubric reaches it only as well as the ` +
        `dispatching session happens to retype it`,
    );
  }
});

// Markdown links of the form ](some/relative/path.md) or
// ](some/relative/path.md#anchor) — http(s) links are skipped, and so are
// bare #anchor links (no file part to resolve). The anchor group is optional:
// a plain .md link with no `#` still needs its target file checked for
// existence, it just skips the heading check.
const INTRA_REPO_MD_LINK = /\]\((?!https?:)([^)#\s]+\.md)(?:#([^)\s]+))?\)/g;

/**
 * GitHub's heading-anchor slug: lowercase, drop everything that is not a
 * letter, digit, underscore, hyphen, or space — keeping letters/digits from
 * ANY script, not just ASCII — then replace each REMAINING SPACE WITH ONE
 * HYPHEN. Nothing is trimmed.
 *
 * Two subtleties, both load-bearing:
 *
 * 1. The one-for-one space replacement, not a collapse. An earlier draft of
 *    this helper got it wrong with `.replace(/ +/g, '-')`. GitHub does not
 *    collapse runs of spaces: `### Scope discipline > merge magic` drops the
 *    `>` and leaves TWO spaces, which slug to the DOUBLE hyphen in
 *    CONTRIBUTING.md#scope-discipline--merge-magic. A collapsing version
 *    reports that correct, live link as broken — a guard that fails on valid
 *    input, which is worse than no guard: it trains its reader to "fix"
 *    correct documents.
 * 2. No trimming, and non-ASCII letters survive. A still-earlier draft used
 *    `\w` (ASCII-only) and trimmed the ends, which mishandles both a leading
 *    symbol (`✅ What is solid` should slug to `-what-is-solid` — the emoji
 *    drops out, but the space after it survives untrimmed and becomes a
 *    leading hyphen) and any non-ASCII letter (`Café & bar` should slug to
 *    `café--bar`, keeping the `é`, not `caf--bar`).
 *
 * The unit test below pins all of these cases GREEN.
 */
function githubAnchor(heading) {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ -]/gu, '')
    .replace(/ /g, '-');
}

/** Blank out fenced code blocks — a ```js sample containing a markdown-link
 *  literal is not a link. Measured: without this, scanning this repo's own
 *  plan docs reports their example snippets as dangling. */
function stripFencedBlocks(text) {
  const out = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^\s*\u0060\u0060\u0060/.test(line)) {
      inFence = !inFence;
      continue;
    }
    out.push(inFence ? '' : line);
  }
  return out.join('\n');
}

function headingAnchors(file) {
  const anchors = new Set();
  // stripFencedBlocks: a heading-shaped line inside a ```fence (e.g. the
  // PR-comment template in pr-review-gate/SKILL.md, which contains literal
  // "### Verdict" / "### Minor" lines as FORMAT to copy, not real headings)
  // is not a real anchor. Without this, the SOURCE side of a link (which
  // already strips fences before matching) and the TARGET side disagree, and
  // the guard accepts a link that resolves only to a fenced example.
  for (const line of stripFencedBlocks(readNormalized(file)).split('\n')) {
    // (?:\s+#+)? strips an optional closed-ATX closing sequence — GitHub
    // renders `## Foo ##` as heading text "Foo", not "Foo ##". The stripped
    // run must be whitespace-separated from the content: `## C#` keeps its
    // trailing `#` (no preceding whitespace before it), only a *space-then-
    // hashes* run at the line's end is a closing sequence. Latent today (zero
    // closed-ATX headings in the current scan set) but a plain
    // `(.+?)\s*$` would silently mis-anchor the first one that appears.
    const m = /^#{1,6} +(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (m) anchors.add(githubAnchor(m[1]));
  }
  return anchors;
}

/** The scan set is DERIVED, not hand-listed: the two root governance docs,
 *  every markdown file under .claude/skills/**, and every markdown file under
 *  docs/testing/**. A hand-list would reproduce the enumeration trap Task 4
 *  exists to close — the next skill doc (or testing doc) added would be
 *  unprotected for exactly the same reason the three extraFiles literals were.
 *  docs/testing/** joined 2026-08-14: this branch added two files there and
 *  nothing scanned the directory, so a dangling link inside it (one was found
 *  and fixed — ort-marker-onbox-acceptance.md's plan-of-record link) shipped
 *  invisibly. Historical plan docs under docs/ (outside docs/testing/) are
 *  deliberately OUT of scope: measured 2026-08-13, they carry 15 pre-existing
 *  dangling links (relative paths written as if from the repo root), none of
 *  which this work touches. */
function linkScanSet() {
  const skillsRoot = join(REPO_ROOT, '.claude', 'skills');
  const skillDocs = readdirSync(skillsRoot, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.md'))
    .map((d) => join(d.parentPath ?? d.path, d.name));
  const testingRoot = join(REPO_ROOT, 'docs', 'testing');
  const testingDocs = readdirSync(testingRoot, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.md'))
    .map((d) => join(d.parentPath ?? d.path, d.name));
  return [
    join(REPO_ROOT, 'CLAUDE.md'),
    join(REPO_ROOT, 'CONTRIBUTING.md'),
    ...skillDocs,
    ...testingDocs,
  ];
}

test('githubAnchor matches GitHub slugging, including runs of spaces and non-ASCII', () => {
  // The green-on-awkward-input case. Without it, the collapsing bug that this
  // helper shipped with in draft is invisible: every OTHER assertion here is a
  // true-positive check, and a helper that over-reports passes all of them.
  assert.equal(githubAnchor('Scope discipline > merge magic'), 'scope-discipline--merge-magic');
  assert.equal(githubAnchor('Mandatory independent review (PRs)'), 'mandatory-independent-review-prs');
  assert.equal(
    githubAnchor('Incidental findings: report, fix, record'),
    'incidental-findings-report-fix-record',
  );
  // Non-ASCII cases: a leading symbol drops but its trailing space survives
  // untrimmed (leading hyphen), and a non-ASCII letter is kept, not stripped.
  assert.equal(githubAnchor('✅ What is solid'), '-what-is-solid');
  assert.equal(githubAnchor('Café & bar'), 'café--bar');
});

test("model-routing/SKILL.md's frontmatter name: matches its directory", () => {
  // Mirrors "pr-review-gate/SKILL.md's frontmatter name: matches its
  // directory" above. model-routing is, like pr-review-gate, a name-resolved
  // skill (by Claude Code and by Cline), so a `name:` that disagrees with its
  // directory breaks that resolution silently.
  const expectedName = basename(dirname(ROUTING_SKILL_PATH));
  const src = readNormalized(ROUTING_SKILL_PATH);
  const frontmatterMatch = /^---\n([\s\S]*?)\n---/.exec(src);
  assert.ok(frontmatterMatch, 'model-routing/SKILL.md has no --- frontmatter block');
  const frontmatter = frontmatterMatch[1];
  const nameRegex = new RegExp(`^name:\\s*${expectedName}\\s*$`, 'm');
  assert.match(
    frontmatter,
    nameRegex,
    `model-routing/SKILL.md's frontmatter name: is not exactly ` +
      `"${expectedName}" (its own directory basename) — Skill(skill: ` +
      `"${expectedName}") would no longer resolve to this file`,
  );
});

test('model-routing/SKILL.md no longer carries the moved PR-review sections', () => {
  // The move exists to end a rule living in two places. Without this, a future
  // edit can paste either section back and both files drift apart silently —
  // the exact failure the move was meant to fix.
  const src = readNormalized(ROUTING_SKILL_PATH);
  assert.doesNotMatch(
    src,
    /^## Mandatory independent review \(PRs\)$/m,
    'model-routing/SKILL.md still carries "## Mandatory independent review (PRs)" — ' +
      'it moved to pr-review-gate/SKILL.md; two copies will drift',
  );
  assert.doesNotMatch(
    src,
    /^## PR-gate issue verification$/m,
    'model-routing/SKILL.md still carries "## PR-gate issue verification" — ' +
      'it moved to pr-review-gate/SKILL.md; two copies will drift',
  );
  assert.match(
    src,
    /pr-review-gate/,
    'model-routing/SKILL.md must keep a pointer to where the PR sections went',
  );
});

test('the role table is non-empty and parses', () => {
  // The green-on-awkward-input case, matching githubAnchor's above. Without
  // it, every assertion below is vacuously true the moment the table heading
  // is renamed or the row format drifts: an empty rows[] passes each of them
  // by iterating nothing. This is the assertion that makes the others able
  // to fail at all.
  const rows = parseRoleTable();
  // Exact count, not `>= 1`: that's what closes the vacuous-pass hole above —
  // an empty or partially-parsed rows[] would satisfy `>= 1` just as easily
  // as a correct 6-row parse. Adding a legitimate seventh role means bumping
  // this number in the same change.
  assert.equal(rows.length, 6, `expected 6 roles in the table, parsed ${rows.length}`);
});

/** Tier is the role table's link back to the model-tier table above it in
 *  model-routing/SKILL.md — the routing authority a role is supposed to
 *  inherit from. Nothing else in this file checked it: a row could read
 *  `| implementer | Cheap | sonnet | medium |` (Tier and model disagreeing)
 *  and every other assertion here would still pass. */
const TIER_MODEL = { Premium: 'opus', Default: 'sonnet', Cheap: 'haiku' };

test('every role-table row has a tracked definition file whose frontmatter matches', () => {
  const tracked = new Set(
    execFileSync('git', ['ls-files', '.claude/agents'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true })
      .split('\n')
      .filter(Boolean)
      .map((p) => basename(p, '.md')),
  );
  for (const row of parseRoleTable()) {
    assert.ok(
      tracked.has(row.name),
      `.claude/agents/${row.name}.md is not tracked by git — an untracked ` +
        'definition is invisible to CI, so the guard would certify a file no ' +
        'other machine has. Check .gitignore carries !.claude/agents/',
    );
    const fm = readAgentFrontmatter(row.name);
    assert.equal(fm.name, row.name, `${row.name}.md frontmatter name: disagrees with its filename`);
    assert.equal(fm.model, row.model, `${row.name}.md model: is ${fm.model}, table says ${row.model}`);
    assert.equal(fm.effort, row.effort, `${row.name}.md effort: is ${fm.effort}, table says ${row.effort}`);
    assert.ok(
      isLegalEffort(fm.effort),
      `${row.name}.md effort: "${fm.effort}" is not a named level or an integer`,
    );
    assert.equal(
      TIER_MODEL[row.tier],
      row.model,
      `${row.name} row: Tier "${row.tier}" implies model "${TIER_MODEL[row.tier]}", ` +
        `but the row's model column says "${row.model}"`,
    );
  }
});

test('every definition file has a role-table row — the registry is closed', () => {
  // The reverse direction, and the one with teeth: without it a definition
  // can be added with any model/effort it likes and nothing notices, which
  // makes the "table is the registry" claim in model-routing false.
  //
  // Recursive, mirroring linkScanSet()'s own .claude/skills/** walk below —
  // a bare readdirSync(AGENTS_DIR) only sees the top level, but the harness's
  // agent loader recurses into subdirectories. A definition committed one
  // directory down (e.g. .claude/agents/legacy/rogue.md) was loadable and
  // dispatchable while being invisible to this guard, leaving the "closed
  // registry" claim false for anything not directly under AGENTS_DIR.
  // Reported WITH its subpath, not a bare basename: "rogue" is ambiguous
  // between .claude/agents/rogue.md and .claude/agents/legacy/rogue.md.
  const named = new Set(parseRoleTable().map((r) => r.name));
  const onDisk = readdirSync(AGENTS_DIR, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.md'))
    .map((d) => {
      const parentPath = d.parentPath ?? d.path;
      const rel = join(relative(AGENTS_DIR, parentPath), d.name);
      return rel.slice(0, -'.md'.length).split(sep).join('/');
    });
  const orphans = onDisk.filter((n) => !named.has(n));
  assert.deepEqual(
    orphans,
    [],
    `agent definitions with no row in model-routing's role table: ${orphans.join(', ')}. ` +
      'Add a row (it becomes a governed role) or move the file out of .claude/agents/.',
  );
});

test('scout holds no write tool', () => {
  const fm = readAgentFrontmatter('scout');
  assert.ok(fm.tools, 'scout.md declares no tools: key — it is the one role that must');
  for (const writeTool of ['Edit', 'Write', 'NotebookEdit']) {
    assert.doesNotMatch(
      fm.tools,
      new RegExp(`\\b${writeTool}\\b`),
      `scout.md lists ${writeTool} — a search-and-report role must not hold it`,
    );
  }
});

test('headingAnchors ignores heading-shaped lines inside fenced code blocks', () => {
  // pr-review-gate/SKILL.md's PR-comment template (a ```fence around lines
  // like "### Verdict" / "### 🟡 Minor" / "### ✅ What is solid") is FORMAT to
  // copy, not a real heading — GitHub does not render it as one, so no real
  // link can legitimately target it. Without stripFencedBlocks on this
  // (target) side, those lines register as anchors anyway: the guard fails
  // open on the very file it ships, exactly as the source side already
  // strips fences before matching link text.
  const anchors = headingAnchors(GATE_SKILL_PATH);
  for (const fake of ['verdict', 'minor', '-what-is-solid', 'blocking-claim', 'significant-claim']) {
    assert.ok(
      !anchors.has(fake),
      `headingAnchors(pr-review-gate/SKILL.md) reports "${fake}" as a real anchor — ` +
        'it only exists inside the ```fenced PR-comment template',
    );
  }
});

test('headingAnchors strips a closed-ATX heading\'s trailing hashes', () => {
  // GitHub renders `## Foo ##` (closed-ATX form) as heading text "Foo" — the
  // trailing ` ##` is a closing sequence, not part of the text. Before the
  // fix, the capturing regex kept it verbatim ("Foo ##"), which githubAnchor
  // then slugs to "foo-" (trailing hyphen from the stripped-but-still-spaced
  // hashes) instead of "foo" — a link to `#foo` would report as dangling
  // against a heading that visibly renders as "Foo" on GitHub. Zero
  // occurrences in today's scan set (this is latent, not live), so this unit
  // assertion is the only thing pinning the regex.
  const tmpDir = mkdtempSync(join(tmpdir(), 'heading-anchors-closed-atx-'));
  try {
    const file = join(tmpDir, 'doc.md');
    writeFileSync(file, '## Foo ##\n', 'utf8');
    const anchors = headingAnchors(file);
    assert.ok(anchors.has('foo'), `expected anchors to contain "foo", got: ${JSON.stringify([...anchors])}`);
    assert.ok(
      !anchors.has('foo-'),
      'closed-ATX trailing hashes leaked into the anchor as "foo-" instead of being stripped to "foo"',
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('intra-repo .md links in the governance docs and skills resolve to real files and headings', () => {
  // CLAUDE.md:716 links model-routing/SKILL.md#mandatory-independent-review-prs.
  // Moving that section breaks the anchor while the existing string-match
  // assertion ("step 10 references pr-review-gate") stays GREEN — the guard
  // would certify the very line it broke. Presence of a word is not integrity
  // of a link. A plain .md link with no `#` gets the same file-existence
  // check, minus the heading lookup — CONTRIBUTING.md:414-415 link
  // `superpowers/specs/...` and `features/archive/...` with no `docs/`
  // prefix, which only a file-existence check (not the old anchor-only regex)
  // catches, since neither link carries a `#`.
  const broken = [];
  for (const source of linkScanSet()) {
    const text = stripFencedBlocks(readNormalized(source));
    for (const [, relPath, anchor] of text.matchAll(INTRA_REPO_MD_LINK)) {
      const target = resolve(dirname(source), relPath);
      if (!existsSync(target)) {
        broken.push(`${basename(source)} -> ${relPath}${anchor ? '#' + anchor : ''} (file does not exist)`);
        continue;
      }
      if (anchor && !headingAnchors(target).has(anchor.toLowerCase())) {
        broken.push(`${basename(source)} -> ${relPath}#${anchor} (no such heading)`);
      }
    }
  }
  assert.deepEqual(broken, [], `dangling intra-repo .md links:\n  ${broken.join('\n  ')}`);
});

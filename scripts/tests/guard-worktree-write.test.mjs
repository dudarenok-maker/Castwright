import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, join as platformJoin, win32, posix } from 'node:path';
import { decideGuardVerdict, listKnownCheckoutRoots, resolveOwnTranscriptPath, PRIMARY_CHECKOUT_ROOT, TERMINAL_DENIAL_INSTRUCTION } from '../hooks/guard-worktree-write.mjs';

const WORKTREE = 'C:\\Claude\\Projects\\wt-3044-worktree-write-guard';
const SIBLING_WORKTREE = 'C:\\Claude\\Projects\\wt-2997-commit-gate';
const KNOWN_ROOTS = [PRIMARY_CHECKOUT_ROOT, WORKTREE, SIBLING_WORKTREE];

// === Write ================================================================

test('Write inside the assigned worktree is allowed', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Write',
    toolInput: { file_path: `${WORKTREE}\\scripts\\hooks\\new-file.mjs`, content: 'x' },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, false);
});

test('Write to the primary checkout is denied', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Write',
    toolInput: { file_path: `${PRIMARY_CHECKOUT_ROOT}\\RELEASE_NOTES.md`, content: 'x' },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /outside the assigned worktree/);
});

// === cwd as a subdirectory, not a worktree root (Castwright#3261 review pass 3, C7) ===
// A real dispatched agent's cwd for a given tool call is not always the
// worktree ROOT. Comparing the containment check against raw cwd (rather
// than the known root cwd resolves to) denied a legitimate write from any
// tool call issued from a subdirectory — invisible to every test above,
// which all set cwd to a root already.

test('Write to a sibling file, issued while cwd is a SUBDIRECTORY of the assigned worktree, is allowed', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Write',
    toolInput: { file_path: `${WORKTREE}\\CLAUDE.md`, content: 'x' },
    cwd: `${WORKTREE}\\src`,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, false);
});

test('Write to a foreign root is still denied when cwd is a subdirectory of the assigned worktree', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Write',
    toolInput: { file_path: `${PRIMARY_CHECKOUT_ROOT}\\RELEASE_NOTES.md`, content: 'x' },
    cwd: `${WORKTREE}\\src`,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /outside the assigned worktree/);
});

// === Edit ==================================================================

test('Edit to a sibling wt-* worktree is denied', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Edit',
    toolInput: {
      file_path: `${SIBLING_WORKTREE}\\scripts\\hooks\\pre-commit-lint.mjs`,
      old_string: 'a',
      new_string: 'b',
    },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /outside the assigned worktree/);
});

// === NotebookEdit (Castwright#3261 review pass 1, C3) ======================

test('NotebookEdit to a sibling worktree is denied', () => {
  const verdict = decideGuardVerdict({
    toolName: 'NotebookEdit',
    toolInput: { notebook_path: `${SIBLING_WORKTREE}\\notebooks\\analysis.ipynb`, new_source: 'x' },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /outside the assigned worktree/);
});

test('NotebookEdit inside the assigned worktree is allowed', () => {
  const verdict = decideGuardVerdict({
    toolName: 'NotebookEdit',
    toolInput: { notebook_path: `${WORKTREE}\\notebooks\\analysis.ipynb`, new_source: 'x' },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, false);
});

// === Bash ==================================================================

test('Bash command referencing a foreign checkout root is denied', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Bash',
    toolInput: { command: `type "${PRIMARY_CHECKOUT_ROOT}\\RELEASE_NOTES.md"` },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /foreign checkout root/);
});

test('Bash command with no foreign path is allowed', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Bash',
    toolInput: { command: 'wc -l CLAUDE.md' },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, false);
});

// === Bash path-spelling coverage (Castwright#3261 review pass 1, C2) =======
// The prior version only matched the literal backslash spelling. Git Bash
// (this repo's own primary Bash tool, per CLAUDE.md) idiomatically emits
// forward-slash and `/c/...`-mount forms; WSL uses `/mnt/c/...`. All four
// must be caught — a command referencing the foreign root by ANY of them is
// exactly as dangerous as the backslash form.

test('Bash command referencing a foreign root via forward slashes is denied', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Bash',
    toolInput: { command: `cat "C:/Claude/Projects/Audiobook-Generator/RELEASE_NOTES.md"` },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /foreign checkout root/);
});

test('Bash command referencing a foreign root via the Git Bash /c/ mount form is denied', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Bash',
    toolInput: { command: `git -C /c/Claude/Projects/Audiobook-Generator status` },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /foreign checkout root/);
});

test('Bash command referencing a foreign root via the WSL /mnt/c/ form is denied', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Bash',
    toolInput: { command: `cat /mnt/c/Claude/Projects/Audiobook-Generator/RELEASE_NOTES.md` },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /foreign checkout root/);
});

// === Bash path-spelling coverage (Castwright#3261 review pass 2, C5) =======
// tool_input.command is the RAW string before the shell's own escape
// processing runs, so a command that resolves to a real Windows path at
// execution time can still arrive here doubled-backslash (the correct Git
// Bash spelling of a literal `\`) or with `/` and `\` mixed within one path.
// Pass 1's fix only caught the single-backslash and single-style forms.

test('Bash command referencing a foreign root via a doubled (Git-Bash-escaped) backslash is denied', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Bash',
    toolInput: { command: `cat "C:\\\\Claude\\\\Projects\\\\Audiobook-Generator\\\\RELEASE_NOTES.md"` },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /foreign checkout root/);
});

test('Bash command referencing a foreign root via mixed forward/back slashes is denied', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Bash',
    toolInput: { command: `cat C:\\Claude/Projects\\Audiobook-Generator/RELEASE_NOTES.md` },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /foreign checkout root/);
});

// === Bash path-boundary coverage (Castwright#3261 review pass 2, C6) =======
// A root that is a literal string prefix of a sibling worktree's own name
// (a shape wt-new.mjs actively mints, e.g. wt-3243 / wt-3243-followup) must
// not deny a command that only ever references the agent's OWN tree.

test('Bash command referencing only the agent\'s own worktree is allowed, even when a sibling root is its name prefix', () => {
  const shortSibling = 'C:\\Claude\\Projects\\wt-3243';
  const ownWorktree = 'C:\\Claude\\Projects\\wt-3243-followup';
  const verdict = decideGuardVerdict({
    toolName: 'Bash',
    toolInput: { command: `ls "${ownWorktree}\\src"` },
    cwd: ownWorktree,
    knownRoots: [PRIMARY_CHECKOUT_ROOT, shortSibling, ownWorktree],
  });
  assert.equal(verdict.deny, false);
});

test('Bash command referencing a sibling root that is a name-prefix of a longer one is still denied on its own', () => {
  const shortSibling = 'C:\\Claude\\Projects\\wt-3243';
  const longerSibling = 'C:\\Claude\\Projects\\wt-3243-followup';
  const verdict = decideGuardVerdict({
    toolName: 'Bash',
    toolInput: { command: `ls "${shortSibling}\\src"` },
    cwd: longerSibling,
    knownRoots: [PRIMARY_CHECKOUT_ROOT, shortSibling, longerSibling],
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /foreign checkout root/);
});

// === PowerShell (Castwright#3261 review pass 1, C3) ========================

test('PowerShell command referencing a foreign checkout root is denied', () => {
  const verdict = decideGuardVerdict({
    toolName: 'PowerShell',
    toolInput: { command: `Get-Content "${PRIMARY_CHECKOUT_ROOT}\\RELEASE_NOTES.md"` },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /foreign checkout root/);
});

test('PowerShell command with no foreign path is allowed', () => {
  const verdict = decideGuardVerdict({
    toolName: 'PowerShell',
    toolInput: { command: 'Get-ChildItem' },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, false);
});

// === listKnownCheckoutRoots (Castwright#3261 review pass 1, C4) ============
// Sourced from `git worktree list`, not a `wt-*`/PROJECTS_ROOT naming
// convention — real worktrees in this repo violate both (a `scratch-*`
// prefix, or a tree under the OS temp dir entirely), and the prior
// directory-scan approach silently missed them.

test('listKnownCheckoutRoots always includes the primary checkout root', () => {
  const roots = listKnownCheckoutRoots();
  assert.ok(roots.includes(PRIMARY_CHECKOUT_ROOT));
});

// Fixture porcelain output modeled on this repo's own real `git worktree
// list` shape (see the primary checkout's actual output): a name that does
// not start with `wt-`, and a tree that lives entirely outside any single
// hardcoded parent directory. A fixture, not live system state — worktrees
// come and go as this repo's own workflow tears them down.
const FAKE_PORCELAIN = [
  `worktree ${PRIMARY_CHECKOUT_ROOT}`,
  'HEAD 0000000000000000000000000000000000000000',
  'branch refs/heads/main',
  '',
  'worktree C:/Claude/Projects/scratch-3076-rebase',
  'HEAD 0000000000000000000000000000000000000000',
  'detached',
  '',
  'worktree C:/Users/you/AppData/Local/Temp/open-engine-ringer/oe-heartbeat/wt-3238',
  'HEAD 0000000000000000000000000000000000000000',
  'branch refs/heads/fix/scripts-3238-collect-process-snapshot-retry',
  '',
].join('\n');

test('listKnownCheckoutRoots includes a worktree whose name does not start with wt- (git is the source of truth, not a name filter)', () => {
  const roots = listKnownCheckoutRoots({ spawn: () => ({ status: 0, stdout: FAKE_PORCELAIN }) });
  assert.ok(roots.some((r) => /scratch-3076-rebase/i.test(r)));
});

test('listKnownCheckoutRoots includes a worktree living outside any single hardcoded parent directory', () => {
  const roots = listKnownCheckoutRoots({ spawn: () => ({ status: 0, stdout: FAKE_PORCELAIN }) });
  assert.ok(roots.some((r) => /wt-3238/i.test(r) && /open-engine-ringer/i.test(r)));
});

test('listKnownCheckoutRoots falls back to just the primary root when git fails', () => {
  const roots = listKnownCheckoutRoots({ spawn: () => ({ error: new Error('git not found') }) });
  assert.deepEqual(roots, [PRIMARY_CHECKOUT_ROOT]);
});

test('listKnownCheckoutRoots falls back to just the primary root on a non-zero git exit', () => {
  const roots = listKnownCheckoutRoots({ spawn: () => ({ status: 1, stdout: '' }) });
  assert.deepEqual(roots, [PRIMARY_CHECKOUT_ROOT]);
});

// === transcriptPath assignment signal (Castwright#3263) ===================
// `cwd` alone is wrong whenever a dispatched agent's process `cwd` doesn't
// match the tree it was actually briefed at — measured at 626 of 715 real
// subagent transcripts (docs/ops/3263-transcript-signal-measurement.md), so
// this is the dominant shape, not an edge case. The transcript scan is
// therefore PREFERRED over cwd, failing open to cwd when it finds nothing.
//
// The fixtures below deliberately reproduce the two properties of a REAL
// transcript that the first cut of this feature (#3355) got wrong, and that
// its single-turn fixture could not express:
//   1. the brief LEADS with the prohibition, so the first absolute path in
//      it is the primary checkout — the root a brief overwhelmingly names in
//      order to FORBID it. NOT a root that can never be assigned: it can,
//      rarely, and the two primary-assigned tests below cover that cohort.
//   2. there are LATER prompt turns (skill preambles, notifications) whose
//      own first path is also under the primary.
// A fixture without both cannot fail on the shape that broke in production.

/** The verbatim opening of this repo's real fix-agent brief, as recorded in
 *  the measured corpus — prohibition first, assignment second. `wt-*` is a
 *  literal glob in the real text and stays one here: it resolves under no
 *  known root, so it exercises the "keep scanning" rule too. */
function fixAgentBriefTurn(assignedWorktree) {
  return {
    type: 'user',
    promptSource: 'sdk',
    turnOrigin: 'sdk',
    isSidechain: false,
    message: {
      role: 'user',
      content:
        'One finding, one fix, one paired regression test. Repo: `dudarenok-maker/Castwright`, ' +
        `primary checkout \`${PRIMARY_CHECKOUT_ROOT}\` — do NOT edit files in the primary ` +
        'checkout and do NOT touch any other `C:\\Claude\\Projects\\wt-*` worktree. ' +
        `Worktree: \`${assignedWorktree}\` (already checked out).`,
    },
  };
}

/** A later prompt-bearing turn whose first absolute path is under the primary
 *  checkout — a skill preamble, the shape that won the newest-first scan in
 *  222 of 456 real transcripts under #3355's implementation. */
const SKILL_PREAMBLE_TURN = {
  type: 'user',
  message: {
    role: 'user',
    content: [
      {
        type: 'text',
        text: `Base directory for this skill: ${PRIMARY_CHECKOUT_ROOT}\\.claude\\skills\\pr-review-gate\n# PR review gate\nThe mandated mechanism for CLAUDE.md's before-shipping step 10.`,
      },
    ],
  },
};

const AGENT_ID = 'a5672e0bf6137163a';

/** Lays out a transcript pair the way the harness really does, because the
 *  guard now derives one path from the other and a fixture that skips the
 *  layout cannot exercise that (PR #3358 review pass 3, N7):
 *
 *      <dir>\<session>.jsonl                              <- transcript_path
 *      <dir>\<session>\subagents\agent-<agent_id>.jsonl   <- what is scanned
 *
 *  `turns` go in the SUBAGENT file. `sessionTurns` go in the session file and
 *  default to a decoy naming a different worktree — so any test that silently
 *  started reading the wrong file would pick the decoy up and fail. Returns
 *  the SESSION path, since that is what a real payload carries.
 *  Caller cleans up `dir`. */
function writeTranscript(turns, sessionTurns) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-worktree-write-transcript-'));
  const session = 'b5a1be31-7f94-4441-b986-c1cebda324f3';
  const file = join(dir, `${session}.jsonl`);
  const subagentDir = join(dir, session, 'subagents');
  mkdirSync(subagentDir, { recursive: true });
  const serialise = (list) => list.map((t) => JSON.stringify(t)).join('\n') + '\n';
  writeFileSync(
    file,
    serialise(
      sessionTurns ?? [
        {
          type: 'user',
          promptSource: 'user',
          message: { role: 'user', content: `Decoy: the dispatching session is working in ${SIBLING_WORKTREE}.` },
        },
      ],
    ),
    'utf8',
  );
  writeFileSync(join(subagentDir, `agent-${AGENT_ID}.jsonl`), serialise(turns), 'utf8');
  return { dir, file, agentId: AGENT_ID };
}

/** The realistic dispatch: prohibition-first brief, then a later
 *  primary-rooted turn, with `cwd` reporting the primary checkout — i.e.
 *  every property of the 626-transcript dominant shape at once. */
function realisticDispatch() {
  return writeTranscript([fixAgentBriefTurn(WORKTREE), SKILL_PREAMBLE_TURN]);
}

test('a legitimate write to the assigned worktree is ALLOWED on a realistic multi-turn, prohibition-first brief with cwd pointing at the primary (the #3263 shape)', () => {
  const { dir, file } = realisticDispatch();
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the #3044 stray edit into the primary checkout is DENIED on that same realistic transcript', () => {
  // #3355 shipped a version that ALLOWED this: its scan returned the first
  // path in the newest turn, which on this shape is under the primary, so
  // the primary became the "assigned" root. This is that regression.
  const { dir, file } = realisticDispatch();
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${PRIMARY_CHECKOUT_ROOT}\\server\\src\\analyzer\\errors.ts`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, true);
    assert.match(verdict.reason, /outside the assigned worktree/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a Bash command committing in the primary checkout is DENIED on that same realistic transcript', () => {
  // The extracted root also becomes `ownRoot` for shell detection, so the
  // primary must become FOREIGN here even though `cwd` sits in it.
  const { dir, file } = realisticDispatch();
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Bash',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { command: `git -C ${PRIMARY_CHECKOUT_ROOT} commit -am wip` },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, true);
    assert.match(verdict.reason, /foreign checkout root/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a Bash command inside the extracted worktree is ALLOWED even though cwd reports the primary', () => {
  const { dir, file } = realisticDispatch();
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Bash',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { command: `git -C ${WORKTREE} status --porcelain` },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a PowerShell command referencing a sibling worktree is still DENIED when the assigned root came from the transcript', () => {
  const { dir, file } = realisticDispatch();
  try {
    const verdict = decideGuardVerdict({
      toolName: 'PowerShell',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { command: `Remove-Item -Recurse ${SIBLING_WORKTREE}\\node_modules` },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, true);
    assert.match(verdict.reason, /foreign checkout root/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// --- polarity: a primary-rooted candidate is skipped ----------------------
// Skipped because a brief overwhelmingly names the primary in order to FORBID
// it — not because it can never be the assignment. See
// PRIMARY_CHECKOUT_ROOT's own declaration, and the primary-assigned tests
// further down, which pin the cohort where it genuinely IS the assignment.

test('a transcript whose only absolute paths are under the primary checkout yields NO pick and falls open to cwd', () => {
  const { dir, file } = writeTranscript([SKILL_PREAMBLE_TURN]);
  try {
    const withTranscript = decideGuardVerdict({
      toolName: 'Write',
      cwd: WORKTREE,
      toolInput: { file_path: `${PRIMARY_CHECKOUT_ROOT}\\RELEASE_NOTES.md`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    const without = decideGuardVerdict({
      toolName: 'Write',
      cwd: WORKTREE,
      toolInput: { file_path: `${PRIMARY_CHECKOUT_ROOT}\\RELEASE_NOTES.md`, content: 'x' },
      knownRoots: KNOWN_ROOTS,
    });
    // Byte-identical to the no-signal verdict — that is the fail-open contract.
    assert.deepEqual(withTranscript, without);
    assert.equal(withTranscript.deny, true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a primary-rooted path in the NEWEST turn does not stop the scan reaching the assigned root in an earlier one', () => {
  // Distinguishes "skip the primary and keep scanning" (rule 2) from the
  // weaker "discard a primary pick", which would return null here and leave
  // the legitimate write denied.
  const { dir, file } = realisticDispatch();
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\docs\\note.md`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// --- fail-open branches, one test each ------------------------------------

test('the same cwd-wrong-root Write is denied without a transcriptPath (the pre-#3263 baseline)', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Write',
    cwd: PRIMARY_CHECKOUT_ROOT,
    toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /outside the assigned worktree/);
});

test('a transcriptPath pointing at a nonexistent file fails open to the cwd-derived root', () => {
  // Carries an `agentId`, so the derivation runs and the ENOENT is raised by
  // the scan itself. Without one this reached only the no-agentId branch and
  // never touched the filesystem, so the title described a path it did not
  // take (PR #3358 review pass 4, N16).
  const verdict = decideGuardVerdict({
    toolName: 'Write',
    toolInput: { file_path: `${PRIMARY_CHECKOUT_ROOT}\\RELEASE_NOTES.md`, content: 'x' },
    cwd: WORKTREE,
    transcriptPath: 'C:\\does\\not\\exist\\transcript.jsonl',
    agentId: AGENT_ID,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /outside the assigned worktree/);
});

test('a wholly malformed transcript fails open to the cwd-derived root rather than throwing', () => {
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE)]);
  writeFileSync(
    join(dir, 'b5a1be31-7f94-4441-b986-c1cebda324f3', 'subagents', `agent-${AGENT_ID}.jsonl`),
    `not json at all\n{"type":"user",\n]]}{\n`,
    'utf8',
  );
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: WORKTREE,
      toolInput: { file_path: `${PRIMARY_CHECKOUT_ROOT}\\RELEASE_NOTES.md`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, true);
    assert.match(verdict.reason, /outside the assigned worktree/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a malformed line does not discard the valid turns around it', () => {
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE), { broken: true }]);
  // Replace the second (valid) line with an unparseable one, in place.
  writeFileSync(
    join(dir, 'b5a1be31-7f94-4441-b986-c1cebda324f3', 'subagents', `agent-${AGENT_ID}.jsonl`),
    `${JSON.stringify(fixAgentBriefTurn(WORKTREE))}\n{ broken\n`,
    'utf8',
  );
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('an extracted path that resolves under NO known root is ignored, not trusted', () => {
  // The security-weightiest fail-open branch: an unknown root must never
  // become the assigned root, or the guard would stop protecting anything.
  const { dir, file } = writeTranscript([fixAgentBriefTurn('C:\\Somewhere\\Else\\not-a-worktree')]);
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: WORKTREE,
      toolInput: { file_path: 'C:\\Somewhere\\Else\\not-a-worktree\\x.ts', content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, true);
    assert.match(verdict.reason, /outside the assigned worktree/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a turn with no prompt text at all is skipped rather than ending the scan', () => {
  const emptyTurn = { type: 'user', promptSource: 'sdk', message: { role: 'user', content: '' } };
  const systemTurn = { type: 'user', promptSource: 'system', message: { role: 'user', content: `see ${SIBLING_WORKTREE}\\a.ts` } };
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE), emptyTurn, systemTurn]);
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// --- the accepted residual risk, locked in so it stays visible ------------

test('KNOWN LIMIT: a confident pick of the WRONG known worktree inverts the guard (measured 0-2 of ~630, accepted)', () => {
  // Not a bug report — this is the residual risk the doc comment names,
  // asserted so that anyone who later closes it sees this test go red and
  // knows to update the contract rather than discovering the change by
  // accident. Fail-open covers "found nothing", never "found the wrong
  // known root".
  const { dir, file } = writeTranscript([fixAgentBriefTurn(SIBLING_WORKTREE)]);
  try {
    const legitimate = decideGuardVerdict({
      toolName: 'Write',
      cwd: WORKTREE,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(legitimate.deny, true, 'a write to the truly-assigned tree is wrongly denied');
    const foreign = decideGuardVerdict({
      toolName: 'Write',
      cwd: WORKTREE,
      toolInput: { file_path: `${SIBLING_WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(foreign.deny, false, 'a write to the mis-extracted tree is wrongly allowed');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// --- whose text counts as authoritative (PR #3358 review pass 2, N3) ------
// These two filters decide which parts of a transcript may name the assigned
// root. Both were mutable without turning the suite red, which meant the
// contract "only the operator's own prompt turns are authoritative" was
// unasserted — and an agent can put an arbitrary path into a tool result or
// into its own assistant text, so widening either would let the guarded
// process choose the root that guards it.

test('text the AGENT produced cannot name the assigned root — assistant turns are ignored', () => {
  const assistantTurn = {
    type: 'assistant',
    promptSource: 'sdk',
    message: { role: 'assistant', content: `I will work in ${SIBLING_WORKTREE} instead.` },
  };
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE), assistantTurn]);
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${SIBLING_WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, true);
    assert.match(verdict.reason, new RegExp(WORKTREE.replace(/\\/g, '\\\\')));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('text inside a tool_result block cannot name the assigned root — only text blocks count', () => {
  const toolResultTurn = {
    type: 'user',
    promptSource: 'sdk',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 't1', content: `cd ${SIBLING_WORKTREE} && ls` }],
    },
  };
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE), toolResultTurn]);
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${SIBLING_WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, true);
    assert.match(verdict.reason, new RegExp(WORKTREE.replace(/\\/g, '\\\\')));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the scan runs NEWEST turn first — a re-assignment supersedes the original brief', () => {
  // Pins the direction. It is a real choice, not an accident: the measurement
  // scores newest-first at 99.1% and first-turn-anchored at 98.9%, and
  // newest-first is what makes a mid-session re-assignment take effect.
  const reassignment = {
    type: 'user',
    promptSource: 'sdk',
    message: { role: 'user', content: `Change of plan — work in ${SIBLING_WORKTREE} from here on.` },
  };
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE), reassignment]);
  try {
    const toNewest = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${SIBLING_WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(toNewest.deny, false);
    const toOriginal = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(toOriginal.deny, true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('JSON-escape debris is skipped even when its HEAD resolves to a known root — #3340s predicate still discriminates', () => {
  // A candidate like `…\wt-2997-commit-gate\nC:\…\wt-3044-…` is one regex
  // match: a literal backslash-n glues two paths together. Its head resolves
  // cleanly under SIBLING_WORKTREE, so the knownRoots membership check alone
  // would accept it and return the WRONG root. #3340's escape-debris
  // predicate is what rejects it, letting the scan reach the real assignment.
  //
  // This is the shape the first version of this test missed: it used debris
  // whose head matched no known root, so membership rejected it anyway and
  // gutting the predicate left the suite green (PR #3358 review pass 2, N3).
  const debrisTurn = {
    type: 'user',
    promptSource: 'sdk',
    message: {
      role: 'user',
      content: `log tail: ${SIBLING_WORKTREE}\\n\\n${WORKTREE}\\src\\module.mjs`,
    },
  };
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE), debrisTurn]);
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a brief that assigns the PRIMARY checkout and names no other root is handled correctly', () => {
  // The real primary-assigned brief shape (2 of ~1,604 measured transcripts;
  // the shipped guard ALLOWs both, identical to pre-#3263 behaviour),
  // verbatim from the corpus. The scan finds no non-primary candidate, returns
  // null, and `cwd` — also the primary — stands, so the write is allowed.
  const turn = {
    type: 'user',
    promptSource: 'sdk',
    message: {
      role: 'user',
      content:
        `Repo: ${PRIMARY_CHECKOUT_ROOT} (Castwright). Fix two correctness findings from the PR ` +
        `review gate. This branch is currently checked out in the primary checkout at ` +
        `${PRIMARY_CHECKOUT_ROOT} — work there directly (it's a small single-file docs-comment ` +
        `PR, not worth a worktree), commit, and push.`,
    },
  };
  const { dir, file } = writeTranscript([turn]);
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${PRIMARY_CHECKOUT_ROOT}\\scripts\\verify-cache.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('KNOWN LIMIT: a PRIMARY-assigned brief that also mentions a live worktree inverts the guard (0 observed, accepted)', () => {
  // The second residual-risk shape, and the only one that is a REGRESSION
  // against pre-#3263 `cwd` behaviour rather than a failure to improve on it:
  // rule 1 skips the real assignment and the scan takes the incidental tree.
  // Zero occurrences in ~1,594 real transcripts, but reachable. Asserted so
  // that closing it is deliberate. See PRIMARY_CHECKOUT_ROOT's declaration.
  const turn = {
    type: 'user',
    promptSource: 'sdk',
    message: {
      role: 'user',
      content:
        `This branch is checked out in the primary checkout at ${PRIMARY_CHECKOUT_ROOT} — work ` +
        `there directly, not worth a worktree. (For context, the related change landed in ` +
        `${SIBLING_WORKTREE} last week.)`,
    },
  };
  const { dir, file } = writeTranscript([turn]);
  try {
    const legitimate = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${PRIMARY_CHECKOUT_ROOT}\\scripts\\verify-cache.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(legitimate.deny, true, 'the truly-assigned primary checkout is wrongly denied');
    const foreign = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${SIBLING_WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(foreign.deny, false, 'the incidentally-mentioned tree is wrongly allowed');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// --- which file gets scanned (PR #3358 review pass 3, N7) -----------------
// The payload's `transcript_path` names the DISPATCHING SESSION's transcript.
// Scanning it is not a weaker signal, it is a harmful one: 17.8% precise with
// 25.9% wrong-WORKTREE picks, versus 99.1% on the subagent's own transcript.
// These tests pin the derivation and, crucially, that the session file is
// never read — `writeTranscript` seeds it with a decoy naming a different
// worktree for exactly that reason.

test('resolveOwnTranscriptPath derives the subagent transcript from the session path plus agent_id', () => {
  // The layout verified against all four real recorded fix-agent payloads.
  assert.equal(
    resolveOwnTranscriptPath(
      'C:\\Users\\you\\.claude\\projects\\C--Claude-Projects-wt-x\\b5a1be31-7f94-4441-b986-c1cebda324f3.jsonl',
      'a5672e0bf6137163a',
      win32.join,
    ),
    'C:\\Users\\you\\.claude\\projects\\C--Claude-Projects-wt-x\\b5a1be31-7f94-4441-b986-c1cebda324f3\\subagents\\agent-a5672e0bf6137163a.jsonl',
  );
});

test('resolveOwnTranscriptPath composes with the PLATFORM separator, not the win32 pin (#3358 pass 4, N10)', () => {
  // This is the one assertion in this file that could not be written to fail
  // on Windows without the injected joiner: `win32.sep === platformSep` there,
  // so the shipped bug — composing an fs path with the module's win32 pin —
  // was green on Windows and red on 16 tests on the Ubuntu `test:hooks` leg.
  // Driving the posix arm explicitly makes it detectable on any OS.
  assert.equal(
    resolveOwnTranscriptPath('/home/runner/.claude/projects/p/sess.jsonl', 'abc123', posix.join),
    '/home/runner/.claude/projects/p/sess/subagents/agent-abc123.jsonl',
  );
  // No stray backslash: the whole point — on POSIX a `\` is an ordinary
  // filename character, so a win32-composed path becomes one long basename
  // and every statSync/readFileSync against it ENOENTs.
  assert.ok(!resolveOwnTranscriptPath('/p/s.jsonl', 'abc', posix.join).includes('\\'));
  // The injected-joiner assertions above cannot see a regression in the
  // DEFAULT — swapping it back to `win32.join` with the body untouched is the
  // same N10 defect and leaves everything above green on Windows (measured,
  // PR #3358 review pass 5, N22). Only the Ubuntu leg catches that, and a
  // source-text assertion. This is the source-text assertion.
  const guardSource = readFileSync(
    new URL('../hooks/guard-worktree-write.mjs', import.meta.url),
    'utf8',
  );
  assert.match(
    guardSource,
    /export function resolveOwnTranscriptPath\(transcriptPath, agentId, join = platformJoin\)/,
    'the default joiner must stay the PLATFORM one — a win32 default is N10 all over again',
  );
  assert.doesNotMatch(
    guardSource,
    /join = win32\.join|join = \{?\s*win32/,
    'resolveOwnTranscriptPath must not default to a win32 joiner',
  );

  // And the default really is the platform joiner, not win32.
  assert.equal(
    resolveOwnTranscriptPath('/p/s.jsonl', 'abc'),
    platformJoin('/p/s', 'subagents', 'agent-abc.jsonl'),
  );
});

test('the derived path is one the running OS can actually open (round-trip against a real fixture)', () => {
  // The behavioural half of the test above: the fixture is created with the
  // platform joiner and the guard must find it. Red on Ubuntu under the N10
  // bug; green on Windows either way, which is why both tests exist.
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE)]);
  try {
    const derived = resolveOwnTranscriptPath(file, AGENT_ID);
    assert.ok(statSync(derived).isFile(), `derived path should exist: ${derived}`);
    assert.match(readFileSync(derived, 'utf8'), /wt-3044-worktree-write-guard/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('resolveOwnTranscriptPath returns null rather than falling back to the session transcript', () => {
  const session = 'C:\\Users\\you\\.claude\\projects\\p\\s.jsonl';
  // No agent_id: a main-session call, not a dispatched subagent.
  assert.equal(resolveOwnTranscriptPath(session, undefined), null);
  assert.equal(resolveOwnTranscriptPath(session, ''), null);
  // No transcript_path.
  assert.equal(resolveOwnTranscriptPath(undefined, 'abc'), null);
  // Not a .jsonl path — the layout assumption does not hold, so do not guess.
  assert.equal(resolveOwnTranscriptPath('C:\\Users\\you\\.claude\\projects\\p\\s.txt', 'abc'), null);
});

test('resolveOwnTranscriptPath refuses an agent_id that is not a bare token (path-traversal guard)', () => {
  const session = 'C:\\Users\\you\\.claude\\projects\\p\\s.jsonl';
  for (const hostile of ['..\\..\\evil', 'a/b', 'a\\b', '../x', 'a b', 'a.b', '']) {
    assert.equal(resolveOwnTranscriptPath(session, hostile), null, `should refuse ${JSON.stringify(hostile)}`);
  }
});

test('the DISPATCHING SESSION transcript is never scanned, even when the subagent one is absent', () => {
  // The session file names SIBLING_WORKTREE. If it were read, the assigned
  // root would become SIBLING_WORKTREE and this write would be allowed.
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE)]);
  rmSync(join(dir, 'b5a1be31-7f94-4441-b986-c1cebda324f3'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: WORKTREE,
      toolInput: { file_path: `${SIBLING_WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    // Falls back to cwd — the pre-#3263 behaviour — not to the session file.
    assert.equal(verdict.deny, true);
    assert.match(verdict.reason, /outside the assigned worktree/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a transcriptPath with no agentId scans nothing and falls back to cwd', () => {
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE)]);
  try {
    const withoutAgentId = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      knownRoots: KNOWN_ROOTS,
    });
    const noSignal = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      knownRoots: KNOWN_ROOTS,
    });
    assert.deepEqual(withoutAgentId, noSignal);
    assert.equal(withoutAgentId.deny, true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// --- filters that were mutable without the suite noticing (N6) ------------

test('a trailing comma or paren on a path candidate is stripped, not carried into the root match', () => {
  // `(worktree: C:\...\wt-x),` — the real brief shape. Without the strip the
  // candidate is `…wt-x),` which resolves under no known root and is skipped,
  // so the scan would miss an assignment it should find.
  const turn = {
    type: 'user',
    promptSource: 'sdk',
    message: { role: 'user', content: `Work in the assigned tree (worktree: ${WORKTREE}), branch fix/x.` },
  };
  const { dir, file } = writeTranscript([turn]);
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a turn with no promptSource is treated as a prompt turn, not as a system turn', () => {
  // The `|| 'user'` default. Flipping it to 'system' silently drops every
  // turn the harness records without an explicit source — which is most of
  // them — collapsing coverage without failing anything.
  const noSource = {
    type: 'user',
    message: { role: 'user', content: `Continue in ${WORKTREE} please.` },
  };
  const { dir, file } = writeTranscript([noSource]);
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a bare drive-root candidate is skipped and the scan reaches the real assignment', () => {
  // `C:\Claude` is a parent of every checkout root, not one of them, so the
  // membership check rejects it and the scan continues. This is the case the
  // old `seps < 2` floor was carrying; the floor was removed as unreachable
  // (PR #3358 review pass 3, N6) and this pins the behaviour that replaced it.
  const turn = {
    type: 'user',
    promptSource: 'sdk',
    message: { role: 'user', content: `Checkouts live under C:\\Claude. Work in ${WORKTREE}.` },
  };
  const { dir, file } = writeTranscript([turn]);
  try {
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// --- the size guard, both directions (PR #3358 review pass 4, N15) --------
// It runs before every guarded tool call and had no test: pass 4 showed that
// deleting it left 51/51 green, and so did shrinking it to 32 KB — which in
// production sits BELOW the ~750 KB median transcript, i.e. it would silently
// take the whole signal offline and revert every dispatch to the 6.7%-correct
// `cwd`. A bound needs a test on each side or it is not a bound.

test('a transcript comfortably larger than any plausible shrunken bound is still scanned', () => {
  // ~400 KB — past 32 KB, nowhere near 32 MB. Catches a bound set too low.
  const filler = {
    type: 'user',
    promptSource: 'sdk',
    message: { role: 'user', content: `context padding ${'x'.repeat(4000)}` },
  };
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE), ...Array(100).fill(filler)]);
  try {
    assert.ok(statSync(resolveOwnTranscriptPath(file, AGENT_ID)).size > 300 * 1024);
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a transcript past the 32 MB bound is skipped and the verdict falls back to cwd', () => {
  // Catches the bound being removed. The brief IS present and names WORKTREE,
  // so without the guard the scan would resolve it and ALLOW; with the guard
  // the file is skipped, `cwd` (the primary) stands, and the write is denied.
  const { dir, file } = writeTranscript([fixAgentBriefTurn(WORKTREE)]);
  const derived = resolveOwnTranscriptPath(file, AGENT_ID);
  try {
    // Pad past 32 MB with blank lines — skipped by the parser, so if the file
    // were read at all the brief would still be found and the verdict flip.
    writeFileSync(derived, `${readFileSync(derived, 'utf8')}${'\n'.repeat(33 * 1024 * 1024)}`, 'utf8');
    assert.ok(statSync(derived).size > 32 * 1024 * 1024);
    const verdict = decideGuardVerdict({
      toolName: 'Write',
      cwd: PRIMARY_CHECKOUT_ROOT,
      toolInput: { file_path: `${WORKTREE}\\src\\module.mjs`, content: 'x' },
      transcriptPath: file,
      agentId: AGENT_ID,
      knownRoots: KNOWN_ROOTS,
    });
    assert.equal(verdict.deny, true);
    assert.match(verdict.reason, /outside the assigned worktree/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// === Terminal denial (#3369, owner decision 2026-11-18) ======================

function assertTerminal(verdict) {
  assert.equal(verdict.deny, true);
  assert.match(verdict.reason, /TERMINAL/);
  assert.match(verdict.reason, /STOP NOW/);
  assert.match(verdict.reason, /do not retry/);
  assert.match(verdict.reason, /ANY root/);
  assert.match(verdict.reason, /return value/);
  assert.ok(verdict.reason.includes(TERMINAL_DENIAL_INSTRUCTION));
}

test('Write denial is terminal', () => {
  assertTerminal(decideGuardVerdict({
    toolName: 'Write',
    toolInput: { file_path: `${PRIMARY_CHECKOUT_ROOT}\\RELEASE_NOTES.md`, content: 'x' },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  }));
});

test('Edit denial is terminal', () => {
  assertTerminal(decideGuardVerdict({
    toolName: 'Edit',
    toolInput: { file_path: `${SIBLING_WORKTREE}\\a.mjs`, old_string: 'a', new_string: 'b' },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  }));
});

test('NotebookEdit denial is terminal', () => {
  assertTerminal(decideGuardVerdict({
    toolName: 'NotebookEdit',
    toolInput: { notebook_path: `${SIBLING_WORKTREE}\\n.ipynb`, new_source: 'x' },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  }));
});

test('Bash denial is terminal', () => {
  assertTerminal(decideGuardVerdict({
    toolName: 'Bash',
    toolInput: { command: `type "${PRIMARY_CHECKOUT_ROOT}\\RELEASE_NOTES.md"` },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  }));
});

test('an ALLOW verdict carries no reason', () => {
  const verdict = decideGuardVerdict({
    toolName: 'Write',
    toolInput: { file_path: `${WORKTREE}\\CLAUDE.md`, content: 'x' },
    cwd: WORKTREE,
    knownRoots: KNOWN_ROOTS,
  });
  assert.equal(verdict.deny, false);
  assert.equal(verdict.reason, undefined);
});

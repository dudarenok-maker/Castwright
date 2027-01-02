/* #7044 -- every write of a book's `manuscript-edits.json` under `server/src` is
   listed here with the reason it is safe beside a pending chapter change.

   WHY: a chapter change that stops before the sentences leaves a journal whose
   replay needs the file byte for byte as the change read it. Any other write in
   between makes the replay drop the journal, and chapters keep each other's text.
   A new writer either calls `finishPendingRestructure` first or says why not.

   WHAT IT CHECKS: parses every non-test `.ts` file and counts the calls that
   write, append to, truncate, move, copy over or remove a file whose DESTINATION
   is the sentences file: `manuscriptEditsJsonPath(…)`, the literal name,
   `PORTABLE_EDITS_FILE`, or a variable declared from one of those in the same
   file (also by `join`, `path.join`, `+` or a template). Keyed on file and count,
   in both directions.

   BLIND SPOTS: a path handed to a helper or taken from a list is invisible (the
   bundle import's rename loop, which replaces the book), as are a variable
   assigned after its declaration, a path made by another call (`resolve`,
   `concat`) or from a constant that holds only part of the name, and writers
   behind another function name (a file handle's `truncate`, say). */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import { collectSourceFiles } from '../test-utils/guard-scan.js';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..'); // server/src

/** Writer name -> index of the destination argument. */
const WRITERS: Record<string, number> = {
  writeJsonAtomic: 0,
  writeJsonAtomicOrdered: 0,
  writeFile: 0,
  writeFileSync: 0,
  rm: 0,
  rmSync: 0,
  unlink: 0,
  unlinkSync: 0,
  rename: 1,
  renameSync: 1,
  renameWithRetry: 1,
  copyFile: 1,
  copyFileSync: 1,
  cp: 1,
  createWriteStream: 0,
  appendFile: 0,
  appendFileSync: 0,
  truncate: 0,
  truncateSync: 0,
};

const NAMES_THE_FILE = /manuscriptEditsJsonPath\(|manuscript-edits\.json|\bPORTABLE_EDITS_FILE\b/;

const ALLOWED: Record<string, { count: number; why: string }> = {
  'routes/book-state.ts': {
    count: 1,
    why: 'the manuscript save: finishes a pending journal first (finishPendingRestructure).',
  },
  'workspace/restructure-edits-journal.ts': { count: 1, why: 'is the replay.' },
  'routes/chapters-restructure.ts': {
    count: 1,
    why: 'is the chapter change; it consumes an earlier journal before it starts.',
  },
  'workspace/analysis-cast-io.ts': {
    count: 1,
    why: 'analysis persist: the journal is finished when the run is registered.',
  },
  'workspace/edits-roll.ts': {
    count: 2,
    why: 'analysis rolls: the journal is finished when the run is registered.',
  },
  'routes/analysis.ts': {
    count: 1,
    why: 'analysis removes the edits: the journal is finished when the run is registered.',
  },
  'import/scan-import-folder.ts': {
    count: 1,
    why: 'an overwriting import replaces the book, sentences as a whole.',
  },
  'routes/samples.ts': { count: 1, why: 'installs a sample as a new book; no journal can exist.' },
  'routes/cast-merge.ts': {
    count: 1,
    why: 'the merge of characters: both routes finish a pending journal first (finishChangeBeforeMerge).',
  },
};

/** The line of every write of the sentences file in `content`. */
function scanEditsWrites(content: string): number[] {
  const sf = ts.createSourceFile('scan.ts', content, ts.ScriptTarget.Latest, true);
  const bound = new Set<string>();
  const refers = (node: ts.Node): boolean => {
    if (NAMES_THE_FILE.test(node.getText(sf))) return true;
    if (ts.isIdentifier(node)) return bound.has(node.text);
    if (ts.isCallExpression(node) && node.expression.getText(sf) === 'join') {
      return node.arguments.some(refers);
    }
    return false;
  };
  const isPath = (e: ts.Expression): boolean =>
    ts.isStringLiteralLike(e) ||
    ts.isIdentifier(e) ||
    ts.isArrayLiteralExpression(e) ||
    ts.isTemplateExpression(e) ||
    ts.isBinaryExpression(e) ||
    (ts.isCallExpression(e) &&
      /^(join|path\.join|manuscriptEditsJsonPath)$/.test(e.expression.getText(sf)));

  /* Variables built from the name, until no new one turns up. */
  const bind = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (node.initializer && isPath(node.initializer) && refers(node.initializer)) {
        bound.add(node.name.text);
      }
    }
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const name = node.initializer.declarations[0]!.name;
      if (ts.isIdentifier(name) && refers(node.expression)) bound.add(name.text);
    }
    ts.forEachChild(node, bind);
  };
  let size = -1;
  while (size !== bound.size) {
    size = bound.size;
    bind(sf);
  }

  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      /* `writeFile(…)` and `fsp.writeFile(…)` alike. */
      const callee = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name
        : node.expression;
      const at =
        ts.isIdentifier(callee) && Object.hasOwn(WRITERS, callee.text)
          ? WRITERS[callee.text]
          : undefined;
      const target = at === undefined ? undefined : node.arguments[at];
      if (target && refers(target)) {
        lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return lines;
}

describe('every write of manuscript-edits.json is listed (#7044)', () => {
  it('matches the list by file and count', () => {
    const found = new Map<string, number[]>();
    for (const file of collectSourceFiles(SRC_ROOT)) {
      if (file.includes('__test-helpers__')) continue;
      const lines = scanEditsWrites(readFileSync(file, 'utf8'));
      if (lines.length) found.set(relative(SRC_ROOT, file).split(sep).join('/'), lines);
    }
    const problems: string[] = [];
    for (const [rel, lines] of found) {
      if (ALLOWED[rel]?.count !== lines.length) {
        problems.push(
          `${rel}: ${lines.length} write(s) at line(s) ${lines.join(', ')}, listed ` +
            `${ALLOWED[rel]?.count ?? 0} -- call finishPendingRestructure first, then list it`,
        );
      }
    }
    for (const rel of Object.keys(ALLOWED)) {
      if (!found.has(rel)) problems.push(`${rel}: listed but no write found -- remove the entry`);
    }
    expect(problems).toEqual([]);
  });

  it('self-test: finds direct, bound and copied writes, not reads', () => {
    const src = `
      async function a() { await writeJsonAtomic(manuscriptEditsJsonPath(d), x); }
      async function b() { const p = manuscriptEditsJsonPath(d); await rm(p); }
      async function c() { for (const f of ['manuscript-edits.json']) { const to = join(d, f); await copyFile(from, to); } }
      async function ok() { const e = await readJson(manuscriptEditsJsonPath(d)); await writeFile(other, e); }
    `;
    expect(scanEditsWrites(src)).toEqual([2, 3, 4]);
  });

  it('self-test: finds joined-up paths, appends and truncations', () => {
    const src = `
      async function a() { const p = dir + '/.audiobook/manuscript-edits.json'; await writeFile(p, x); }
      async function b() { const p = \`\${dir}/manuscript-edits.json\`; await writeFile(p, x); }
      async function c() { const p = path.join(dir, 'manuscript-edits.json'); await writeFile(p, x); }
      async function e() { await appendFile(manuscriptEditsJsonPath(d), x); }
      async function f() { await fsp.truncate(manuscriptEditsJsonPath(d)); }
    `;
    expect(scanEditsWrites(src)).toEqual([2, 3, 4, 5, 6]);
  });

  it('self-test: finds property-access calls and write streams', () => {
    const src = `
      async function a() { await fsp.writeFile(manuscriptEditsJsonPath(d), x); }
      async function b() { await fs.promises.rename(tmp, manuscriptEditsJsonPath(d)); }
      function c() { createWriteStream(manuscriptEditsJsonPath(d)); }
      function e() { fs.createWriteStream(join(d, 'manuscript-edits.json')); }
      async function ok() { await fsp.readFile(manuscriptEditsJsonPath(d)); }
    `;
    expect(scanEditsWrites(src)).toEqual([2, 3, 4, 5]);
  });
});

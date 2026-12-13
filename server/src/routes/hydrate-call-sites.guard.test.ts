/* #5811 — static guard: the three render routes that hydrate a cast's reused
   voices (generation, chapter-splice, chapter-qa-repair) must each call
   `hydrateCastReusedVoices(cast.characters)` exactly once, with NO loader
   argument (so they get the default workspace loader, which relabels linked
   clone copies on the source cast), and the very next statement must be
   `await markLinkedCloneSlots(...)` (#5766). Their route tests mock the
   hydrator away, so none of them would notice a call site passing its own
   loader or dropping the hydration.

   WHAT IT CANNOT SEE: a call hidden behind a helper or alias (e.g. a wrapper
   that calls hydrateCastReusedVoices for the route), a second hydration call
   added in a file this guard does not list, and the runtime behaviour of
   either call. It is a syntactic pin on three named files only. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import { parseGuardSource, resolvedCallName } from '../test-utils/guard-scan.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FILES = ['generation.ts', 'chapter-splice.ts', 'chapter-qa-repair.ts'];

function inspect(src: string) {
  const sf = parseGuardSource(src);
  const calls: ts.CallExpression[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && resolvedCallName(n) === 'hydrateCastReusedVoices') calls.push(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const info = calls.map((call) => {
    let stmt: ts.Node = call;
    while (stmt.parent && !ts.isExpressionStatement(stmt) && !ts.isVariableStatement(stmt)) {
      stmt = stmt.parent;
    }
    const siblings = (stmt.parent as ts.Block | ts.SourceFile).statements ?? [];
    const next = siblings[siblings.indexOf(stmt as ts.Statement) + 1];
    const nextIsRelabel =
      !!next &&
      ts.isExpressionStatement(next) &&
      ts.isAwaitExpression(next.expression) &&
      ts.isCallExpression(next.expression.expression) &&
      resolvedCallName(next.expression.expression) === 'markLinkedCloneSlots';
    return { args: call.arguments.map((a) => a.getText(sf)), nextIsRelabel };
  });
  return info;
}

describe('hydrateCastReusedVoices call sites (#5811)', () => {
  for (const file of FILES) {
    it(`${file}: one default-loader hydration followed by the linked-clone relabel`, () => {
      const info = inspect(readFileSync(join(__dirname, file), 'utf8'));
      expect(info).toHaveLength(1);
      expect(info[0].args).toEqual(['cast.characters']);
      expect(info[0].nextIsRelabel).toBe(true);
    });
  }

  it('the scanner itself flags a passed loader and a reordered relabel', () => {
    const bad = `async function f(cast: any) {
      cast.characters = await hydrateCastReusedVoices(cast.characters, async () => null);
      await markLinkedCloneSlots(cast.characters);
    }`;
    expect(inspect(bad)[0].args).toHaveLength(2);
    const reordered = `async function f(cast: any) {
      await markLinkedCloneSlots(cast.characters);
      cast.characters = await hydrateCastReusedVoices(cast.characters);
    }`;
    expect(inspect(reordered)[0].nextIsRelabel).toBe(false);
  });
});

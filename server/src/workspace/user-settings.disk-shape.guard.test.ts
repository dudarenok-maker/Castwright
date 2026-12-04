/* #2639 (plan 299) — one disk boundary for the settings writers. Every
   `writeJsonAtomic(USER_SETTINGS_PATH, …)` in user-settings.ts must write a
   `const` assigned from `toDiskShape(...)`, so a change to the on-disk shape is
   made in one place. The only exceptions are the two raw write-backs, which copy
   file content: the stranded-backup recovery (`raw`) and the read-time migration
   (`migrated`). */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(fileURLToPath(new URL('./user-settings.ts', import.meta.url)), 'utf8');

const RAW_WRITE_BACKS = ['migrated', 'raw'];

function isCallTo(node: ts.Node, name: string): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name
  );
}

/** True when the nearest enclosing declaration of `name` is a `const` assigned
    from `toDiskShape(...)`. */
function isDiskShaped(use: ts.Node, name: string): boolean {
  for (let scope: ts.Node | undefined = use.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const list = statement.declarationList;
      const declaration = list.declarations.find(
        (d) => ts.isIdentifier(d.name) && d.name.text === name,
      );
      if (!declaration) continue;
      const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
      return (
        isConst && !!declaration.initializer && isCallTo(declaration.initializer, 'toDiskShape')
      );
    }
  }
  return false;
}

function scanSettingsWrites(content: string) {
  const sf = ts.createSourceFile('user-settings.ts', content, ts.ScriptTarget.Latest, true);
  const shaped: string[] = [];
  const rawWriteBacks: string[] = [];
  const offenders: string[] = [];
  const visit = (node: ts.Node): void => {
    if (isCallTo(node, 'writeJsonAtomic')) {
      const [path, value] = node.arguments;
      if (path && ts.isIdentifier(path) && path.text === 'USER_SETTINGS_PATH') {
        const text = value?.getText(sf) ?? '';
        const at = `line ${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}: ${text}`;
        if (value && ts.isIdentifier(value) && RAW_WRITE_BACKS.includes(value.text))
          rawWriteBacks.push(value.text);
        else if (value && ts.isIdentifier(value) && isDiskShaped(node, value.text)) shaped.push(at);
        else offenders.push(at);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { shaped, rawWriteBacks: rawWriteBacks.sort(), offenders };
}

describe('user-settings.ts disk boundary', () => {
  const writes = scanSettingsWrites(SOURCE);

  it('writes only toDiskShape output to the settings file', () => {
    expect(writes.offenders).toEqual([]);
    expect(writes.shaped.length).toBeGreaterThan(0);
  });

  it('allows exactly the two raw write-backs', () => {
    expect(writes.rawWriteBacks).toEqual(RAW_WRITE_BACKS);
  });
});

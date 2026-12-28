// @vitest-environment node
/* #4958 — the class-level guard against undefined Tailwind classes in src/.
   Tailwind never errors on an unknown class: a name-scrub codemod rewrote
   `backdrop-blur-md` into an undefined lookalike and the profile drawer's blur
   silently vanished (#4949); #4951 then banned that one token in
   scrub-collateral.guard.test.ts. This guard covers the whole class of defect.
   (The banned token is assembled from parts in the fixtures below, so that
   guard's src-wide textual ban stays green.)

   A token is defined when any of these holds:
   - it is a marker class: `group`, `group/<name>`, `peer`, `peer/<name>`
     (variant targets that generate no CSS by design);
   - it is in TOKEN_ALLOWLIST below, each entry with its reason;
   - it is a class selector anywhere in src/styles.css (postcss-parsed, no hand list);
   - Tailwind generates CSS for it: src/styles.css is compiled with
     @tailwindcss/node and the token is built on its own. build() is cumulative
     and its output changes only when a new candidate generates CSS.

   What is scanned (the #4958 owner decision), parsed with the TypeScript compiler
   API from every non-test .tsx under src/:
   - the value of every JSX attribute named `className` or ending in `ClassName`:
     a string value whole; for an expression value, every string literal and every
     static template segment lexically inside it. A token touching a `${...}` hole
     with no whitespace between is a fragment of a dynamic class and is dropped;
   - every string literal passed to a call named `cn` or `clsx` (no call sites
     today; covered by a fixture).
   Skipped: a string literal that is a direct operand of `===`, `!==`, `==` or
   `!=` (`status === 'failed' ? ... : ...`) is a compared value, not a class.

   Blind spots, deliberately not scanned:
   - class strings held in named constants, e.g. `interactiveClass` in
     src/components/export-queue-row.tsx;
   - anything in .ts files.

   CI selection: on a diff touching only .tsx files, the `--changed`-scoped Ubuntu
   leg (verify.yml, frontend-tests) does not select this file, because it reads the
   sources with readFileSync and no import edge leads to it. The unscoped Windows
   `npm test` leg (windows-frontend) runs it. This is why no forceRerunTriggers entry
   was added to vitest.config.ts.

   Failure format, one line per finding: `<token> <- <file>:<line>`. */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import postcss from 'postcss';
import ts from 'typescript';
import { compile } from '@tailwindcss/node';

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(LIB_DIR, '..');
const ROOT_DIR = join(SRC_DIR, '..');
const STYLES_CSS = join(SRC_DIR, 'styles.css');

interface TokenUse {
  token: string;
  /** repo-relative posix path, e.g. src/modals/profile-drawer.tsx */
  file: string;
  /** 1-based line of the string (or start of the attribute) that carried it */
  line: number;
}

/** Whole class strings: tokenize on whitespace, empties dropped. */
function tokensFromWholeString(text: string): string[] {
  return text.split(/\s+/).filter((token) => token.length > 0);
}

/*
 * Tokens from ONE static segment of a template literal — the text before,
 * between or after the `${...}` holes. A segment that touches a hole with no
 * whitespace in between carries a fragment of a dynamic class: the token
 * adjacent to THAT hole is dropped; the rest of its tokens are real.
 */
function tokensFromTemplateSegment(
  text: string,
  gluedLeft: boolean,
  gluedRight: boolean,
): string[] {
  const tokens = tokensFromWholeString(text);
  if (gluedRight && tokens.length > 0) tokens.pop();
  if (gluedLeft && tokens.length > 0) tokens.shift();
  return tokens;
}

function isClassNameAttributeName(name: ts.JsxAttributeName): boolean {
  const text = name.getText();
  return text === 'className' || text.endsWith('ClassName');
}

function isCnOrClsxCall(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    (node.expression.text === 'cn' || node.expression.text === 'clsx')
  );
}

const COMPARISON_OPERATORS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

function isComparisonOperand(node: ts.Node): boolean {
  return (
    ts.isBinaryExpression(node.parent) && COMPARISON_OPERATORS.has(node.parent.operatorToken.kind)
  );
}

function isTestFileName(name: string): boolean {
  return name.endsWith('.test.tsx') || name.endsWith('.spec.tsx');
}

/** Every non-test .tsx under src/, in a deterministic order. */
function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) collectSourceFiles(full, out);
    else if (name.endsWith('.tsx') && !isTestFileName(name)) out.push(full);
  }
  return out;
}

/*
 * Parse one .tsx source and collect its statically reachable class tokens,
 * per the scan rules in the file header. (token, line) pairs are deduped so
 * a literal that is both a cn()/clsx() argument and lexically inside a
 * className expression is counted once.
 */
function collectTokensFromSourceText(sourceText: string, relPath: string): TokenUse[] {
  const source = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const uses: TokenUse[] = [];
  const seen = new Set<string>();
  const lineOf = (node: ts.Node) => {
    return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  };
  const add = (tokens: string[], line: number) => {
    for (const token of tokens) {
      const key = `${line}:${token}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uses.push({ token, file: relPath, line });
    }
  };

  // A template segment's tokens, each at its own line: the segment's start (past
  // its opening backtick or `}`) plus the newlines before the token in its text.
  const addSegment = (segment: ts.Node, text: string, gluedLeft: boolean, gluedRight: boolean) => {
    const startLine = source.getLineAndCharacterOfPosition(segment.getStart(source) + 1).line + 1;
    let cursor = 0;
    for (const token of tokensFromTemplateSegment(text, gluedLeft, gluedRight)) {
      const offset = text.indexOf(token, cursor);
      cursor = offset + token.length;
      add([token], startLine + (text.slice(0, offset).match(/\n/g)?.length ?? 0));
    }
  };

  // Everything lexically inside a className (or *ClassName) expression: nested
  // ternaries, && chains, and the holes of template literals.
  const visitClassExpression = (node: ts.Node): void => {
    if (ts.isTemplateExpression(node)) {
      const headText = node.head.text;
      addSegment(node.head, headText, false, headText.length > 0 && !/\s$/.test(headText));
      const lastSpan = node.templateSpans.length - 1;
      node.templateSpans.forEach((span, index) => {
        const text = span.literal.text;
        const gluedLeft = text.length > 0 && !/^\s/.test(text);
        const gluedRight = index < lastSpan && text.length > 0 && !/\s$/.test(text);
        addSegment(span.literal, text, gluedLeft, gluedRight);
        visitClassExpression(span.expression);
      });
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (!isComparisonOperand(node)) add(tokensFromWholeString(node.text), lineOf(node));
      return;
    }
    ts.forEachChild(node, visitClassExpression);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && isClassNameAttributeName(node.name)) {
      const initializer = node.initializer;
      if (initializer && ts.isStringLiteral(initializer)) {
        add(tokensFromWholeString(initializer.text), lineOf(initializer));
      } else if (initializer && ts.isJsxExpression(initializer) && initializer.expression) {
        visitClassExpression(initializer.expression);
      }
    }
    if (isCnOrClsxCall(node)) {
      for (const argument of node.arguments) {
        if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) {
          add(tokensFromWholeString(argument.text), lineOf(argument));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

/* src/styles.css's own classes: every class selector, parsed for real (postcss
   walkRules + per-selector matchAll), never from a hand list. Compound and
   descendant selectors all count (`scrollbar-thin` in `.scrollbar-thin::-webkit-
   scrollbar-thumb` is just as defined as a bare `.dot-grid`). */
function collectCssClassSelectors(css: string): Set<string> {
  const classes = new Set<string>();
  postcss.parse(css, { from: STYLES_CSS }).walkRules((rule) => {
    for (const selector of rule.selector.split(',')) {
      // Escape-aware: `.hover\:bg-white:hover` is the class `hover:bg-white`, not `hover`.
      for (const match of selector.matchAll(/\.((?:[A-Za-z_]|\\.)(?:[\w-]|\\.)*)/g)) {
        const name = match[1]?.replace(/\\(.)/g, '$1');
        if (name) classes.add(name);
      }
    }
  });
  return classes;
}

const MARKER_CLASSES = new Set(['group', 'peer']);
function isMarkerClass(token: string): boolean {
  return MARKER_CLASSES.has(token) || /^group\/.+/.test(token) || /^peer\/.+/.test(token);
}

/* Literals the scan collects that are not classes (#4958 owner ruling). */
const TOKEN_ALLOWLIST = new Map([
  ['a', "argument of isSidePlaying('a') in src/modals/drift-report.tsx, an A/B side id"],
  ['b', "argument of isSidePlaying('b') in src/modals/drift-report.tsx, an A/B side id"],
]);

let compiler: Awaited<ReturnType<typeof compile>>;
let lastBuild: string;
let cssOwnClasses: Set<string>;
const tailwindVerdicts = new Map<string, boolean>();

beforeAll(async () => {
  const css = readFileSync(STYLES_CSS, 'utf8');
  cssOwnClasses = collectCssClassSelectors(css);
  compiler = await compile(css, {
    // `base` is what resolves `@import 'tailwindcss'` from src/.
    base: SRC_DIR,
    onDependency: () => {},
  });
  lastBuild = compiler.build([]);
}, 60_000);

/* build() accumulates candidates, so each token is asked once and remembered:
   a second build of a valid token would leave the output unchanged. */
function tailwindGenerates(token: string): boolean {
  let verdict = tailwindVerdicts.get(token);
  if (verdict === undefined) {
    const next = compiler.build([token]);
    verdict = next !== lastBuild;
    lastBuild = next;
    tailwindVerdicts.set(token, verdict);
  }
  return verdict;
}

function isDefinedToken(token: string): boolean {
  return (
    isMarkerClass(token) ||
    TOKEN_ALLOWLIST.has(token) ||
    cssOwnClasses.has(token) ||
    tailwindGenerates(token)
  );
}

describe('tailwind-classes guard: real-tree scan', () => {
  it('finds no undefined class token in any non-test .tsx under src/', () => {
    const problems: string[] = [];
    for (const file of collectSourceFiles(SRC_DIR)) {
      const relPath = relative(ROOT_DIR, file)
        .split(/[/\\]+/)
        .join('/');
      for (const use of collectTokensFromSourceText(readFileSync(file, 'utf8'), relPath)) {
        if (!isDefinedToken(use.token)) problems.push(`${use.token} <- ${use.file}:${use.line}`);
      }
    }
    expect(problems, problems.join('\n')).toEqual([]);
  }, 120_000);
});

describe('tailwind-classes guard: fixture self-tests', () => {
  const scanFixture = (source: string): TokenUse[] => {
    return collectTokensFromSourceText(source, 'fixture.tsx');
  };
  const undefinedIn = (source: string): string[] => {
    return scanFixture(source)
      .filter((use) => !isDefinedToken(use.token))
      .map((use) => `${use.token} <- ${use.file}:${use.line}`);
  };

  it('flags the #4949 scrub output token, naming the file and line', () => {
    // Assembled from parts: scrub-collateral.guard.test.ts bans the literal text
    // of that token anywhere under src/, including in this file.
    const scrubToken = ['backdrop', 'haze'].join('-') + '-md';
    const fixture = [
      'function Demo() {',
      `  return <div className="${scrubToken} text-ink" />;`,
      '}',
    ].join('\n');
    expect(undefinedIn(fixture)).toEqual([`${scrubToken} <- fixture.tsx:2`]);
  });

  it('accepts backdrop-blur-md, the custom pointer variant, a styles.css class, and a themed color with opacity', () => {
    const fixture =
      'function Demo() { return <div className="backdrop-blur-md coarse-pointer:min-h-[44px] dot-grid bg-ink/5" />; }';
    const uses = scanFixture(fixture);
    expect(uses.map((use) => use.token).sort()).toEqual([
      'backdrop-blur-md',
      'bg-ink/5',
      'coarse-pointer:min-h-[44px]',
      'dot-grid',
    ]);
    expect(uses.every((use) => isDefinedToken(use.token))).toBe(true);
  });

  it('accepts the marker utilities group, group/<name> and peer, which never compile to CSS by design', () => {
    const fixture = 'function Demo() { return <div className="group group/char peer" />; }';
    expect(undefinedIn(fixture)).toEqual([]);
    expect(scanFixture(fixture).map((use) => use.token)).toEqual(['group', 'group/char', 'peer']);
  });

  it('reads a labelClassName attribute (the endsWith-ClassName rule)', () => {
    const fixture =
      'function Demo({ label }) { return <Badge labelClassName="text-ink font-semibold" />; }';
    expect(scanFixture(fixture).map((use) => use.token)).toEqual(['text-ink', 'font-semibold']);
    expect(undefinedIn(fixture)).toEqual([]);
  });

  it('reads both branches of a ternary inside className={...}', () => {
    const fixture =
      "function Demo(open) { return <div className={open ? 'bg-ink text-ink' : 'bg-ink-soft'} />; }";
    expect(scanFixture(fixture).map((use) => use.token)).toEqual([
      'bg-ink',
      'text-ink',
      'bg-ink-soft',
    ]);
    expect(undefinedIn(fixture)).toEqual([]);
  });

  it('reads string literals passed to cn()/clsx() — and skips the named constant beside them (a documented blind spot)', () => {
    const insideAttribute = [
      'function Demo() {',
      "  const ACTIVE = 'text-ink';",
      "  return <div className={cn('p-2', 'mt-1', ACTIVE)} />;",
      '}',
    ].join('\n');
    // The literals are both cn() arguments AND lexically inside the className
    // expression — collected once, never twice.
    expect(scanFixture(insideAttribute).map((use) => use.token)).toEqual(['p-2', 'mt-1']);
    // A cn()/clsx() call with no className around it proves the standalone rule.
    const standalone = [
      'function Demo() {',
      "  const cls = clsx('p-2', 'mt-1');",
      '  return <div className={cls} />;',
      '}',
    ].join('\n');
    expect(scanFixture(standalone).map((use) => use.token)).toEqual(['p-2', 'mt-1']);
    expect(undefinedIn(standalone)).toEqual([]);
  });

  it('skips a comparison operand but still collects the class literals beside it', () => {
    const fixture =
      "function Demo(s) { return <div className={s === 'failed' || s !== 'ok' || s == 'warn' || s != `card` ? 'bg-ink' : 'text-ink'} />; }";
    expect(scanFixture(fixture).map((use) => use.token)).toEqual(['bg-ink', 'text-ink']);
  });

  it('reads an escaped styles.css selector whole, and flags a bare `hover` token', () => {
    const classes = collectCssClassSelectors(
      '[data-theme="dark"] .hover\\:bg-white:hover { color: red }',
    );
    expect(classes.has('hover:bg-white')).toBe(true);
    expect(classes.has('hover')).toBe(false);
    const fixture = 'function Demo() { return <div className="p-2 hover" />; }';
    expect(undefinedIn(fixture)).toEqual(['hover <- fixture.tsx:1']);
  });

  it('collects class literals that are && / || / ?? operands (only comparison operands are skipped)', () => {
    const fixture =
      "function Demo(a, b, c) { return <div className={(a && 'p-2') + (b || 'mt-1') + (c ?? 'gap-1')} />; }";
    expect(scanFixture(fixture).map((use) => use.token)).toEqual(['p-2', 'mt-1', 'gap-1']);
    const undefinedOperand = "function Demo(a) { return <div className={a && 'text-inc'} />; }";
    expect(undefinedIn(undefinedOperand)).toEqual(['text-inc <- fixture.tsx:1']);
  });

  it('reads a standalone cn() call, as well as clsx()', () => {
    const fixture = [
      'function Demo() {',
      "  const cls = cn('p-2', 'mt-1');",
      '  return <div className={cls} />;',
      '}',
    ].join('\n');
    expect(scanFixture(fixture).map((use) => use.token)).toEqual(['p-2', 'mt-1']);
  });

  it('reports a template-literal token at its own line, not the template start', () => {
    const fixture = [
      'function Demo(open) {',
      '  return (',
      '    <div',
      '      className={`p-2',
      '        ${open ? "bg-ink" : "text-ink"}',
      '        text-inc`}',
      '    />',
      '  );',
      '}',
    ].join('\n');
    const uses = scanFixture(fixture);
    expect(uses.find((use) => use.token === 'p-2')?.line).toBe(4);
    expect(uses.find((use) => use.token === 'text-inc')?.line).toBe(6);
    expect(undefinedIn(fixture)).toEqual(['text-inc <- fixture.tsx:6']);
  });

  it('drops the fragment glued to a ${} hole but keeps the separated token', () => {
    const fragmentFixture =
      'function Demo(color) { return <div className={`bg-${color} text-ink`} />; }';
    expect(scanFixture(fragmentFixture).map((use) => use.token)).toEqual(['text-ink']);
    const gluedBothSides = 'function Demo(x) { return <div className={`text-${x}-ink`} />; }';
    expect(scanFixture(gluedBothSides).map((use) => use.token)).toEqual([]);
  });
});

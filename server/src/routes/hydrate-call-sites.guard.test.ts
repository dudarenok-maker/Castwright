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
   either call. It is a syntactic pin on the named files only.

   The relabel's ARGUMENT is pinned too: `await markLinkedCloneSlots([])` (or any
   other array) would satisfy "the next statement is the relabel" while
   relabelling nothing, so it must be the very array the hydration returned into.

   The SAVE paths are pinned separately (a bypass there is permanent, because the
   spread voice is written into cast.json): `book-state.ts` (the PUT denormalise) and
   `series-reuse-link.ts` (analysis-time link) must resolve through the workspace
   loader opted into `{ failClosed: true }`, and so must `cast-as-rendered.ts` (#6259),
   whose rows the client saves back. The render-time callers above and
   `voices.ts` (a listing) must NOT: they stay fail-open, as on main. */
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
    const relabelArgs =
      nextIsRelabel && ts.isExpressionStatement(next) && ts.isAwaitExpression(next.expression)
        ? (next.expression.expression as ts.CallExpression).arguments.map((a) => a.getText(sf))
        : [];
    return { args: call.arguments.map((a) => a.getText(sf)), nextIsRelabel, relabelArgs };
  });
  return info;
}

/** Every call to `name` in `src`, with its argument text. */
function callsTo(src: string, name: string): string[][] {
  const sf = parseGuardSource(src);
  const out: string[][] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && resolvedCallName(n) === name) out.push(n.arguments.map((a) => a.getText(sf)));
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe('hydrateCastReusedVoices call sites (#5811)', () => {
  for (const file of FILES) {
    it(`${file}: one default-loader hydration followed by the linked-clone relabel`, () => {
      const info = inspect(readFileSync(join(__dirname, file), 'utf8'));
      expect(info).toHaveLength(1);
      expect(info[0].args).toEqual(['cast.characters']);
      expect(info[0].nextIsRelabel).toBe(true);
      expect(info[0].relabelArgs).toEqual(['cast.characters']);
    });
  }

  it('book-state.ts (the save-time denormalise): one hydration through the FAIL-CLOSED loader', () => {
    const src = readFileSync(join(__dirname, 'book-state.ts'), 'utf8');
    expect(callsTo(src, 'hydrateCastReusedVoices')).toEqual([
      ['cast.characters', 'load', 'bookId'],
    ]);
    /* The save builds the loader once and passes it down. */
    expect(src).toContain('const load = createWorkspaceCastLoader({ failClosed: true });');
    expect(src).toContain('await denormaliseCastReusedVoices(own, book.state.bookId, load);');
  });

  it('cast-as-rendered.ts (rows the client saves back, #6259): one hydration through the FAIL-CLOSED loader', () => {
    const src = readFileSync(join(__dirname, '..', 'tts', 'cast-as-rendered.ts'), 'utf8');
    expect(callsTo(src, 'hydrateCastReusedVoices')).toEqual([
      ['await withoutDeadSlots(rows)', 'load'],
    ]);
    expect(src).toContain('load: CastLoader = createWorkspaceCastLoader({ failClosed: true }),');
  });

  /* The first call is `withLinkedVoice` (#6821), which saves nothing. */
  it('qwen-voice.ts: storing the linked voice (#6821), "Don\'t reuse" (#6391) and removing a borrowed variant (#6259) hydrate through the FAIL-CLOSED loader', () => {
    const src = readFileSync(join(__dirname, 'qwen-voice.ts'), 'utf8');
    expect(callsTo(src, 'hydrateCastReusedVoices')).toEqual([
      ['[c]'],
      ['[cast.characters[at]]', 'createWorkspaceCastLoader({ failClosed: true })'],
      /* #7011 -- keepLinkedVoices asks who is concerned, from the rows of its fail-closed scan; it
         writes through the call above. */
      ['[row]', 'load'],
      ['[row]', 'noting'],
      ['[cast.characters[at]]', 'createWorkspaceCastLoader({ failClosed: true })'],
    ]);
    /* `noting` only records which book gave no rows. */
    expect(src).toContain('const failClosed = createWorkspaceCastLoader({ failClosed: true });');
    expect(src).toContain('const rows = await failClosed(bookId);');
  });

  it('series-cast.ts: one FAIL-CLOSED loader for all the books, which mostly share a source (#6259)', () => {
    const src = readFileSync(join(__dirname, 'series-cast.ts'), 'utf8');
    expect(callsTo(src, 'createWorkspaceCastLoader')).toEqual([['{ failClosed: true }']]);
    expect(src).toContain('const load = createWorkspaceCastLoader({ failClosed: true });');
    expect(callsTo(src, 'castAsRendered').map((args) => args[1])).toEqual(['load']);
  });

  it('voices.ts: hydrates through the one workspace loader it creates, never one of its own', () => {
    const src = readFileSync(join(__dirname, 'voices.ts'), 'utf8');
    expect(callsTo(src, 'createWorkspaceCastLoader')).toEqual([[]]);
    expect(callsTo(src, 'hydrateCastReusedVoices')).toEqual([['cast.characters', 'reuseLoader']]);
    expect(src).toContain('const reuseLoader = createWorkspaceCastLoader();');
  });

  it('series-reuse-link.ts: the analysis-time link defaults to the FAIL-CLOSED workspace loader', () => {
    const src = readFileSync(join(__dirname, '..', 'workspace', 'series-reuse-link.ts'), 'utf8');
    expect(callsTo(src, 'createWorkspaceCastLoader')).toEqual([['{ failClosed: true }']]);
    expect(src).toContain(
      'const castLoader = options.castLoader ?? createWorkspaceCastLoader({ failClosed: true });',
    );
  });

  it('no render-time caller opts into fail-closed (a transient manifest read error must not cost a designed voice)', () => {
    for (const file of [...FILES, 'voices.ts']) {
      const src = readFileSync(join(__dirname, file), 'utf8');
      expect(src, file).not.toMatch(/failClosed/);
    }
  });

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
    const emptied = `async function f(cast: any) {
      cast.characters = await hydrateCastReusedVoices(cast.characters);
      await markLinkedCloneSlots([]);
    }`;
    expect(inspect(emptied)[0].nextIsRelabel).toBe(true);
    expect(inspect(emptied)[0].relabelArgs).toEqual(['[]']);
  });
});

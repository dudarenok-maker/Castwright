/* Where each server build's results, saved calls and cards are (plan 308,
   "Reusing saved replies"). Reachable from nothing in the app. */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SavedCall } from './reuse.js';
import { callsPath, readJsonl, resultsPath, type Engine, type ResultLine } from './runner.js';

/* The build of every result made before builds had folders of their own. */
export const FIRST_BUILD = '348808911e5ce52b';

const BUILD_NAME = /^[0-9a-f]{16}$/;

export const resultsDirOf = (corpus: string, build: string) =>
  build === FIRST_BUILD ? join(corpus, 'runs') : join(corpus, 'builds', build);

export const cardsDirOf = (corpus: string, build: string) =>
  build === FIRST_BUILD ? join(corpus, 'cards') : join(corpus, 'builds', build, 'cards');

function buildFolders(corpus: string): string[] {
  const root = join(corpus, 'builds');
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => BUILD_NAME.test(name))
    .sort();
}

/** Every build that has a results folder, the first one first. */
export function buildsIn(corpus: string): Array<{ build: string; dir: string }> {
  const builds = [
    ...(existsSync(join(corpus, 'runs')) ? [FIRST_BUILD] : []),
    ...buildFolders(corpus).filter((b) => b !== FIRST_BUILD),
  ];
  return builds.map((build) => ({ build, dir: resultsDirOf(corpus, build) }));
}

/** The saved calls of an engine, one list per file: the build's own first, then
    other builds', then the indexes of results that saved none. */
export function savedSources(corpus: string, engine: Engine, build: string): SavedCall[][] {
  const folders = buildFolders(corpus);
  const paths = [build, ...folders.filter((b) => b !== build)].map((b) =>
    callsPath(join(corpus, 'builds', b), engine),
  );
  const index = join(corpus, 'builds', 'index');
  if (existsSync(index)) {
    for (const name of readdirSync(index).sort()) {
      if (name.endsWith(`-${engine}.jsonl`)) paths.push(join(index, name));
    }
  }
  return paths.map((path) => readJsonl<SavedCall>(path)).filter((calls) => calls.length);
}

/** The arms any build but this one has a result of, as `<passage> <format> <pass>`. */
export function armsMade(corpus: string, engine: Engine, build: string): Set<string> {
  return new Set(
    buildsIn(corpus)
      .filter((b) => b.build !== build)
      .flatMap(({ dir }) => readJsonl<ResultLine>(resultsPath(dir, engine, 'all')))
      .map((l) => `${l.passageId} ${l.arm} ${l.pass}`),
  );
}

/** The context size the engine's newest saved result of this model was made with. */
export function savedContextSize(
  corpus: string,
  engine: Engine,
  model: string,
): number | undefined {
  return buildsIn(corpus)
    .flatMap(({ dir }) => readJsonl<ResultLine>(resultsPath(dir, engine, 'all')))
    .filter((l) => l.header.model === model)
    .sort((a, b) => (a.at < b.at ? -1 : 1))
    .at(-1)?.header.contextSize;
}

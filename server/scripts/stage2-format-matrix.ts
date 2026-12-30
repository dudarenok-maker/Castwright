/* The stage-2 format test runner (#6180, plan 308, "Running it").

     npx tsx server/scripts/stage2-format-matrix.ts run --engine <local|gemini>
         --group <pilot|en|other|library|all> --max-minutes <m> [--half first|rest]
     npx tsx server/scripts/stage2-format-matrix.ts reuse --engine <local|gemini>
         --group <pilot|en|other|library|all> [--half first|rest]
     npx tsx server/scripts/stage2-format-matrix.ts index --engine <local|gemini>
         --src <server/src of the build the old results were made on>
     npx tsx server/scripts/stage2-format-matrix.ts sample
     npx tsx server/scripts/stage2-format-matrix.ts sample-library
     npx tsx server/scripts/stage2-format-matrix.ts pilot
     npx tsx server/scripts/stage2-format-matrix.ts rosters [--group pilot|library]
         --max-minutes <m> [--half first|rest]
     npx tsx server/scripts/stage2-format-matrix.ts status
     npx tsx server/scripts/stage2-format-matrix.ts simulate
     npx tsx server/scripts/stage2-format-matrix.ts cards --engine <local|gemini>
         --lang <de|es|fr|zh|ja|ru|contemporary|library> [--half first|rest] [--dry-run]
     npx tsx server/scripts/stage2-format-matrix.ts cards --reader-test
     npx tsx server/scripts/stage2-format-matrix.ts score --answers <card set folder>
     npx tsx server/scripts/stage2-format-matrix.ts halfway
     npx tsx server/scripts/stage2-format-matrix.ts report

   `sample` builds the English and contemporary passages from the books under the
   corpus folder, and the other languages' from the `books` folder beside it,
   writes them under the corpus folder with the English labels and rosters,
   writes `manifest.json` and prints the tag and language tables. It calls no
   model.
   `sample-library` cuts the `library` group from the books listed in
   `<corpus>/library/books.json` (ids, files, hand-given tags; see
   `sample-library.ts`) and writes `library.json` beside the manifest, once. Those
   are private books: every command refuses them for Gemini.
   `simulate` prints how often the decision rule answers on, off and undecided
   on simulated data, on the whole sample and over the two halfway checks; it
   reads no file and calls no model.
   `cards`, `score`, `halfway` and `report` read the saved results and call no
   model.
   `cards --half` makes the set `<engine>-<lang>` from the first half, or
   `<engine>-<lang>-rest` from the rest. `halfway` applies the rule to each first
   half and writes the build's halfway file, once: `halfway.json` for the first
   build, `halfway.<build>.json` for a later one. Another build's is not used.
   An engine and language with no result at all is left out of the file.
   A card set drawn after another build's keeps that set's answers for the cards
   whose text and speakers are unchanged; `--dry-run` counts without writing.
   `cards` writes batches of 40 under `<corpus>/cards/<set>/` and their key under
   `<corpus>/cards/keys/`. A reader's answers go into the set folder as
   `reader<1|2|3>-batch-N.json`, mapping a card number to A, B, neither or
   unclear. `score` asks for a third reader by writing the split cards to
   `split-batch-N.md`. `report` prints markdown; the labels of an English passage
   are `<corpus>/labels/<id>.json`, a list of {speakerId, start, end}.
   Every server build has its own results, saved calls and cards, under
   `<corpus>/builds/<build>/`; the first results stay in `<corpus>/runs` and
   `<corpus>/cards`. A request that was made before, on any build, is answered
   from its saved reply when nothing about it differs; `run` makes only the
   others. `reuse` does the same without an engine: it writes the results that
   need no call and lists the calls that are missing. Results made before requests
   were saved need `index` once, with the source of the build they were made on.
   `--build` reads another build's results and cards with `cards`, `score`,
   `halfway` and `report`.
   `run` stops starting new arms at the time limit; running it again continues.
   `--half first` takes the first half of the sample, `--half rest` the rest of
   what the build's halfway file, beside the manifest, lists as undecided.
   Passage texts, rosters, raw replies and results stay under the corpus folder.
   The Gemini key is read from GEMINI_API_KEY only and is never printed. A local
   run needs its own Ollama already listening (OLLAMA_URL, default port 11435).
   `--corpus` and `--lists` move the corpus folder and the manifest folder. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const LOCAL_MODEL = 'qwen38-cw-iq3-80k';
const GPU_NAME = '5070 Ti';
const USAGE =
  'usage: stage2-format-matrix.ts run --engine <local|gemini> --group <pilot|en|other|library|all> --max-minutes <m> [--half first|rest]\n' +
  '       stage2-format-matrix.ts reuse --engine <local|gemini> --group <pilot|en|other|library|all> [--half first|rest]\n' +
  '       stage2-format-matrix.ts index --engine <local|gemini> --src <old server/src>\n' +
  '       stage2-format-matrix.ts sample\n' +
  '       stage2-format-matrix.ts sample-library\n' +
  '       stage2-format-matrix.ts pilot\n' +
  '       stage2-format-matrix.ts rosters [--group pilot|library] --max-minutes <m> [--half first|rest]\n' +
  '       stage2-format-matrix.ts status\n' +
  '       stage2-format-matrix.ts simulate\n' +
  '       stage2-format-matrix.ts cards --engine <local|gemini> --lang <language|contemporary|library> [--half first|rest] [--dry-run]\n' +
  '       stage2-format-matrix.ts cards --reader-test\n' +
  '       stage2-format-matrix.ts score --answers <card set folder>\n' +
  '       stage2-format-matrix.ts halfway\n' +
  '       stage2-format-matrix.ts report';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    engine: { type: 'string' },
    group: { type: 'string' },
    'max-minutes': { type: 'string' },
    half: { type: 'string' },
    lang: { type: 'string' },
    'reader-test': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    answers: { type: 'string' },
    src: { type: 'string' },
    build: { type: 'string' },
    corpus: { type: 'string', default: 'C:\\Claude\\castwright-corpus\\6180' },
    lists: { type: 'string', default: join(src, 'analyzer/attribution-eval/format-matrix') },
  },
});
const corpus = values.corpus;
const scratch = join(corpus, 'builds', 'scratch');

/* Nothing reads or writes the owner's workspace or settings, and the knobs the
   test fixes do not follow the shell. All of it before the server code loads,
   hence the dynamic imports. */
process.env.USER_SETTINGS_FILE = join(scratch, 'user-settings.json');
process.env.WORKSPACE_DIR = join(scratch, 'workspace');
process.env.ATTRIBUTION_ESCALATION = 'off';
process.env.STRUCTURE_ENGINE = 'true';
delete process.env.ANALYZER_OLLAMA_STRUCTURED_OUTPUT;
delete process.env.ANALYZER_GEMINI_STRUCTURED_OUTPUT;
process.env.OLLAMA_URL ||= 'http://127.0.0.1:11435';

const runner = await import('../src/analyzer/attribution-eval/format-matrix/runner.js');
const handoff = await import('../src/handoff/protocol.js');
const builds = await import('../src/analyzer/attribution-eval/format-matrix/builds.js');
const BUILD = runner.buildHash(src);
/* The build whose results and cards are read. */
const READ_BUILD = values.build ?? BUILD;
type Engine = import('../src/analyzer/attribution-eval/format-matrix/runner.js').Engine;
type Passage = import('../src/analyzer/attribution-eval/format-matrix/runner.js').Passage;

if (positionals[0] === 'simulate') {
  const { simulate } = await import('../src/analyzer/attribution-eval/format-matrix/decide.js');
  console.log(
    'sample | compact worse by | swap rate | whole sample: on | off | undecided | ' +
      'two checks: on | off | undecided | settled by the first',
  );
  for (const r of simulate()) {
    console.log(
      `${r.sample} | ${r.worse} | ${r.swapRate ? `1 in ${Math.round(1 / r.swapRate)}` : '0'} | ` +
        [
          r.on,
          r.off,
          r.undecided,
          r.halfway!.on,
          r.halfway!.off,
          r.halfway!.undecided,
          r.halfway!.first,
        ]
          .map((n) => `${n.toFixed(1)}%`)
          .join(' | '),
    );
  }
  process.exit(0);
}

function readList(name: string): Passage[] {
  const path = join(values.lists, name);
  if (!existsSync(path)) {
    console.log(`[format-matrix] no ${name} in ${values.lists} yet`);
    return [];
  }
  return runner.ManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).passages;
}

/* The library has a manifest of its own, with a stricter shape. */
async function readLibrary(): Promise<Passage[]> {
  const path = join(values.lists, 'library.json');
  if (!existsSync(path)) return [];
  const { LibraryManifestSchema } =
    await import('../src/analyzer/attribution-eval/format-matrix/sample-library.js');
  return LibraryManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).passages;
}

const lists = {
  manifest: [...readList('manifest.json'), ...(await readLibrary())],
  pilot: readList('pilot.json'),
};
/* A build's own outcomes; another build's are not used. */
const readHalfway = (build = BUILD) => {
  const found = runner.readHalfway(runner.halfwayPath(values.lists, build));
  if (found) runner.requireSameBuild(found, build);
  return found;
};
const HALF = values.half === 'first' || values.half === 'rest' ? values.half : undefined;
/* A `--half` that is not one of the two, or one asked of the pilot. */
const badHalf = values.half !== undefined && (!HALF || values.group === 'pilot');

function printStatus(engine: Engine, only?: string): void {
  const found = builds.buildsIn(corpus);
  const shown = only ? [{ build: only, dir: builds.resultsDirOf(corpus, only) }] : found;
  for (const { build, dir } of shown) {
    console.log(`build ${build}${build === BUILD ? ' (current)' : ''}`);
    for (const s of runner.statusOf(dir, engine, lists, readHalfway(build))) {
      console.log(
        `${engine} ${s.group}: ${s.passages} passages, ${s.arms} arms: ${s.ok} done, ` +
          `${s.failed} given up, ${s.left} left (${s.retrying} to retry)`,
      );
    }
  }
}

/* The missing calls by language and passage, for the arms an older build ran;
   the arms no build ran are only counted. Later calls of a listed arm may
   follow from the missing one. */
function printMissing(
  engine: Engine,
  missing: import('../src/analyzer/attribution-eval/format-matrix/reuse.js').MissingCall[],
): void {
  const language = new Map(
    [...lists.manifest, ...lists.pilot].map((p) => [p.id, p.language] as const),
  );
  const made = builds.armsMade(corpus, engine, BUILD);
  const isMade = (c: (typeof missing)[number]) => made.has(`${c.passageId} ${c.arm} ${c.pass}`);
  const unmade = new Map<string, number>();
  for (const call of missing.filter((c) => !isMade(c))) {
    const name = language.get(call.passageId)!;
    unmade.set(name, (unmade.get(name) ?? 0) + 1);
  }
  const owed = missing.filter(isMade);
  const byLanguage = new Map<string, Map<string, string[]>>();
  for (const call of owed) {
    const name = language.get(call.passageId)!;
    const passages = byLanguage.get(name) ?? new Map<string, string[]>();
    byLanguage.set(name, passages);
    const said = `${call.arm === 'units' ? 'compact' : 'full'} arm${call.pass === 2 ? ' pass 2' : ''}: ${call.shape === 'units' ? 'short' : 'full'} call`;
    passages.set(call.passageId, [...(passages.get(call.passageId) ?? []), said]);
  }
  console.log(`[format-matrix] ${engine}: ${owed.length} missing calls of arms an older build ran`);
  for (const [name, passages] of [...byLanguage].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const calls = [...passages.values()].reduce((n, c) => n + c.length, 0);
    console.log(`[format-matrix] ${engine} ${name}: ${calls} calls in ${passages.size} passages`);
    for (const [id, said] of [...passages].sort(([a], [b]) => (a < b ? -1 : 1))) {
      console.log(`[format-matrix]   ${id}: ${said.join(', ')}`);
    }
  }
  const rest = [...unmade].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, n]) => `${name} ${n}`);
  if (rest.length) {
    console.log(`[format-matrix] ${engine}: first calls of arms no build ran: ${rest.join(', ')}`);
  }
}

function gpuOk(): boolean {
  try {
    return execFileSync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    }).includes(GPU_NAME);
  } catch {
    return false;
  }
}

/* `offline` makes no call: it writes what saved replies give and lists the rest. */
async function run(offline = false): Promise<number> {
  const engine = values.engine;
  const group = runner.GROUPS.find((g) => g === values.group);
  const maxMinutes = offline ? Infinity : Number(values['max-minutes']);
  if ((engine !== 'local' && engine !== 'gemini') || !group || !(maxMinutes > 0) || badHalf) {
    console.error(USAGE);
    return 1;
  }
  if (group === 'library' && engine === 'gemini') {
    console.error('[format-matrix] the library books are not sent to a cloud engine');
    return 1;
  }
  /* Before the engine is looked at: the rest has nothing to do without it. */
  const halfway = HALF === 'rest' ? runner.requireHalfway(readHalfway()) : readHalfway();
  if (runner.selectPassages(lists, group).length === 0) {
    console.error(`[format-matrix] the ${group} group has no passages`);
    return 1;
  }

  const [{ configValue }, capacityModule, settings, reasoning, prompt, numCtx, reuse, capabilities] =
    await Promise.all([
      import('../src/config/resolver.js'),
      import('../src/analyzer/capacity.js'),
      import('../src/workspace/user-settings.js'),
      import('../src/analyzer/reasoning.js'),
      import('../src/analyzer/runner/prompt.js'),
      import('../src/analyzer/ollama-settings.js'),
      import('../src/analyzer/attribution-eval/format-matrix/reuse.js'),
      import('../src/analyzer/capabilities.js'),
    ]);

  let model: string;
  let analyzer: import('../src/analyzer/runner/transport-analyzer.js').TransportAnalyzer;
  if (engine === 'local') {
    model = LOCAL_MODEL;
    const url = process.env.OLLAMA_URL!.replace(/\/+$/, '');
    if (!offline && !gpuOk()) {
      console.error(`[format-matrix] stopped: gpu-lost (nvidia-smi does not list the ${GPU_NAME})`);
      return 2;
    }
    const answers =
      offline ||
      (await fetch(`${url}/api/tags`).then(
        (r) => r.ok,
        () => false,
      ));
    if (!answers) {
      console.error(`[format-matrix] stopped: engine-unreachable (no Ollama at ${url})`);
      return 1;
    }
    const { OllamaAnalyzer } = await import('../src/analyzer/ollama.js');
    analyzer = new OllamaAnalyzer({ url, model });
  } else {
    model = configValue<string>('analyzer.gemini.model');
    const apiKey = offline ? 'none' : process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error('[format-matrix] GEMINI_API_KEY is not set');
      return 1;
    }
    const { GeminiAnalyzer } = await import('../src/analyzer/gemini.js');
    analyzer = new GeminiAnalyzer({ apiKey, model });
  }

  if (!offline) await capacityModule.warmCapacityFor({ engine, model });
  const capacity = capacityModule.resolveCapacity({ engine, model });
  /* Gemini's context size comes from its model list, which is not asked offline. */
  const contextSize =
    engine === 'local'
      ? numCtx.resolveAnalyzerNumCtx(model)
      : offline
        ? builds.savedContextSize(corpus, engine, model)
        : capacity.contextTokens;
  if (contextSize === undefined) {
    console.error(`[format-matrix] no saved result of ${model} gives its context size`);
    return 1;
  }
  const level = reasoning.resolveReasoningSetting(settings.getCachedUserSettings(), { engine, model });
  const mode =
    engine === 'local'
      ? configValue<string>('analyzer.ollama.structuredOutput')
      : capabilities.geminiStructuredModes(model).mode;
  /* #6658 — the short arm of a Gemini run can go out in another mode than the full one. */
  const unitsMode =
    engine === 'gemini'
      ? capabilities.geminiShortReplyMode(settings.getCachedUserSettings(), model, level)
      : mode;
  const header = {
    build: BUILD,
    model,
    contextSize,
    reasoning: level,
    structuredOutput: unitsMode === mode ? mode : `${mode}, units ${unitsMode}`,
  };
  console.log(`[format-matrix] ${engine} ${group}: ${JSON.stringify(header)}`);

  const hashFor = async (
    skill: 'per_chapter_stage2' | 'per_chapter_stage2_units',
    language: string,
  ) => runner.sha256(prompt.buildSystemInstruction(await prompt.loadSkill(skill), language, skill));

  const calls = new reuse.CallSession({
    engine,
    model,
    contextSize,
    transport: reuse.transportHash(src, engine),
    outputCap: (req) =>
      engine === 'local'
        ? req.maxOutputTokens
        : configValue<number>('analyzer.gemini.maxOutputTokens'),
    build: BUILD,
    sources: builds.savedSources(corpus, engine, BUILD),
    offline,
  });

  const summary = await runner.runMatrix({
    engine,
    group,
    lists,
    half: HALF,
    halfway,
    resultsDir: builds.resultsDirOf(corpus, BUILD),
    maxMinutes,
    analyzer: reuse.wrapAnalyzer(analyzer, calls),
    calls,
    capacity,
    header,
    promptHashes: async (language) => ({
      full: await hashFor('per_chapter_stage2', language),
      units: await hashFor('per_chapter_stage2_units', language),
    }),
    readPassage,
    readRoster,
    ...(engine === 'local' && !offline ? { gpuOk } : {}),
  });
  const { missing, ...counts } = summary;
  console.log(`[format-matrix] ${JSON.stringify(counts)}`);
  if (offline) printMissing(engine, missing ?? []);
  printStatus(engine, BUILD);
  if (summary.stopped === 'gpu-lost') return 2;
  return ['done', 'time-limit', 'daily-quota'].includes(summary.stopped) ? 0 : 1;
}

/* The index of results that saved no requests (plan 308, "Reusing saved replies"). */
async function makeIndex(): Promise<number> {
  const engine = values.engine;
  const oldSrc = values.src;
  if ((engine !== 'local' && engine !== 'gemini') || !oldSrc) {
    console.error(USAGE);
    return 1;
  }
  const { indexBuild } =
    await import('../src/analyzer/attribution-eval/format-matrix/legacy-index.js');
  const { configValue } = await import('../src/config/resolver.js');
  /* The pilot is left out: its results come from another build, and nothing is
     scored from them. */
  const { build, records, arms, reproduced } = await indexBuild({
    srcDir: resolve(oldSrc),
    resultsDir: builds.resultsDirOf(corpus, builds.FIRST_BUILD),
    engine,
    group: 'all',
    passages: lists.manifest,
    readPassage,
    readRoster,
    ...(engine === 'gemini'
      ? { outputCap: () => configValue<number>('analyzer.gemini.maxOutputTokens') }
      : {}),
  });
  console.log(
    `[format-matrix] ${engine}: ${reproduced} of ${arms} finished arms reproduced, ` +
      `${records.length} requests`,
  );
  if (!build) return 1;
  const dir = join(corpus, 'builds', 'index');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${build}-${engine}.jsonl`);
  writeFileSync(path, records.map((r) => `${JSON.stringify(r)}\n`).join(''), { flag: 'wx' });
  console.log(`[format-matrix] wrote ${path}`);
  return 0;
}

const readPassage = (p: Passage) => readFileSync(join(corpus, 'passages', `${p.id}.txt`), 'utf8');
const readRoster = (p: Passage) =>
  readFileSync(join(corpus, 'rosters', `${p.roster}.json`), 'utf8');
const cardsDir = builds.cardsDirOf(corpus, READ_BUILD);
const ENGINES: Engine[] = ['local', 'gemini'];

/* What `cards`, `score` and `report` share. Loaded on demand, so that `run` and
   `status` do not wait for it. */
async function scoring() {
  const [cards, report, score] = await Promise.all([
    import('../src/analyzer/attribution-eval/format-matrix/cards.js'),
    import('../src/analyzer/attribution-eval/format-matrix/report.js'),
    import('../src/analyzer/attribution-eval/format-matrix/score.js'),
  ]);
  const resultsOf = (engine: Engine) =>
    runner.readJsonl<import('../src/analyzer/attribution-eval/format-matrix/runner.js').ResultLine>(
      runner.resultsPath(builds.resultsDirOf(corpus, READ_BUILD), engine, 'all'),
    );
  const labels = (p: Passage) =>
    JSON.parse(
      readFileSync(join(corpus, 'labels', `${p.id}.json`), 'utf8'),
    ) as import('../src/analyzer/attribution-eval/format-matrix/score.js').LabelledSpan[];
  /* A card set's verdicts, or null while cards or answers are missing. */
  const read = (set: string) => {
    let dir = cardsDir;
    /* The reader test measures the readers, not the code: a build without one of
       its own uses the first build's. */
    if (set === 'reader-test' && !existsSync(cards.keyPath(dir, set))) {
      dir = builds.cardsDirOf(corpus, builds.FIRST_BUILD);
    }
    if (!existsSync(cards.keyPath(dir, set))) return null;
    const folder = join(dir, set);
    const key = cards.readKey(folder);
    const answers = cards.readAnswers(folder);
    if (key.cards.some((c) => !answers.first.has(c.n) || !answers.second.has(c.n))) return null;
    const { verdicts, split } = cards.settle(
      key.cards.map((c) => c.n),
      answers,
    );
    return split.length ? null : { key, verdicts };
  };
  return { cards, report, score, resultsOf, labels, read };
}

/* The set of the same name that another build made last: what it drew from, and
   the answers it has. */
async function earlierSet(engine: Engine, lang: string, name: string) {
  const { cards, report } = await scoring();
  const found = builds.previousCards(corpus, READ_BUILD, name);
  if (!found) return null;
  const key = cards.readKey(found.folder);
  const rebuild = () => {
    const results = runner.readJsonl<
      import('../src/analyzer/attribution-eval/format-matrix/runner.js').ResultLine
    >(runner.resultsPath(builds.resultsDirOf(corpus, found.build), engine, 'all'));
    const source = { readPassage, readRoster };
    const groups = HALF
      ? [report.halfPassages(lists.manifest, lang, HALF)]
      : [
          report.passagesOf(lists.manifest, lang),
          report.halfPassages(lists.manifest, lang, 'first'),
        ];
    for (const planned of groups) {
      const collected = cards.collectDisagreements({ planned, results, ...source });
      const made = cards.buildCardSet(name, collected, planned, source).key;
      if (cards.sameDraw(key, made)) return made;
    }
    return null;
  };
  const prior = cards.priorFrom(key, rebuild);
  if (!prior) {
    console.log(
      `[format-matrix] ${name}: the set of build ${found.build} cannot be drawn again, ` +
        'so every card is read afresh',
    );
    return null;
  }
  return { prior, key: { ...key, drawn: prior.drawn }, answers: cards.readAnswers(found.folder) };
}

async function makeCards(): Promise<number> {
  const { cards, report, resultsOf, labels } = await scoring();
  const source = { readPassage, readRoster };
  if (values.half !== undefined && (!HALF || values['reader-test'])) {
    console.error(USAGE);
    return 1;
  }
  let set: import('../src/analyzer/attribution-eval/format-matrix/cards.js').CardSet;
  let before: Awaited<ReturnType<typeof earlierSet>> = null;
  if (values['reader-test']) {
    const english = report.passagesOf(lists.manifest, 'en');
    const { parseLabelledChapter } = await import('../src/analyzer/attribution-eval/schema.js');
    const fixtures = join(src, 'analyzer/attribution-eval/__fixtures__');
    const pools = ENGINES.map((engine) => ({
      collected: cards.collectDisagreements({
        planned: english,
        results: resultsOf(engine),
        labels,
        ...source,
      }),
      passages: english,
      source,
    }));
    set = cards.buildReaderTest(
      pools,
      parseLabelledChapter(
        JSON.parse(readFileSync(join(fixtures, 'coalfall-de-ch1.de.labelled.json'), 'utf8')),
      ),
      readFileSync(join(fixtures, 'coalfall-de.roster.json'), 'utf8'),
    );
    if (!set.key.total || set.cards.length < cards.READER_TEST_CARDS) {
      console.error(
        `[format-matrix] only ${set.cards.length} of ${cards.READER_TEST_CARDS} cards: ` +
          `the English results hold ${set.key.total} disagreements`,
      );
      return 1;
    }
  } else {
    const engine = ENGINES.find((e) => e === values.engine);
    const lang = values.lang;
    if (!engine || !lang || lang === 'en' || (engine === 'gemini' && lang === 'library')) {
      console.error(USAGE);
      return 1;
    }
    before = await earlierSet(
      engine,
      lang,
      HALF ? report.halfSetName(engine, lang, HALF) : report.setName(engine, lang),
    );
    if (HALF) {
      const { halfCards } =
        await import('../src/analyzer/attribution-eval/format-matrix/halfway.js');
      const made = halfCards(
        {
          manifest: lists.manifest,
          results: resultsOf(engine),
          prior: before?.prior,
          halfway: readHalfway(READ_BUILD),
          ...source,
        },
        engine,
        lang,
        HALF,
      );
      if (made.kind === 'off') {
        console.log(
          `[format-matrix] ${engine} ${lang}: off by row ${made.row} on the first half, no cards`,
        );
        return 0;
      }
      if (made.kind === 'unfinished') {
        console.error(
          `[format-matrix] no passage of ${lang}, ${HALF} half, is finished on ${engine}`,
        );
        return 1;
      }
      set = made.set;
    } else {
      const planned = report.passagesOf(lists.manifest, lang);
      const collected = cards.collectDisagreements({
        planned,
        results: resultsOf(engine),
        ...source,
      });
      if (!collected.speechWords) {
        console.error(`[format-matrix] no passage of ${lang} is finished on ${engine}`);
        return 1;
      }
      set = cards.buildCardSet(
        report.setName(engine, lang),
        collected,
        planned,
        source,
        undefined,
        before?.prior,
      );
    }
  }
  const carried = before ? cards.carriedAnswers(set.key, before.key, before.answers) : undefined;
  const kept = Object.keys(carried?.first ?? {}).length;
  const counted =
    `[format-matrix] ${set.key.set}: ${set.cards.length} cards, ${kept} answered before, ` +
    `${set.cards.length - kept} to read `;
  if (values['dry-run']) {
    console.log(`${counted}(of ${set.key.total} disagreements); nothing written`);
    return 0;
  }
  const batches = cards.writeCardSet(cardsDir, set, carried);
  console.log(
    counted +
      `(${set.key.total} ${values['reader-test'] ? 'English ' : ''}disagreements to draw from), ` +
      `${batches.length} batches in ${join(cardsDir, set.key.set)}`,
  );
  return 0;
}

async function scoreAnswers(): Promise<number> {
  const folder = values.answers;
  if (!folder) {
    console.error(USAGE);
    return 1;
  }
  const { cards } = await scoring();
  const key = cards.readKey(folder);
  const answers = cards.readAnswers(folder);
  const numbers = key.cards.map((c) => c.n);
  const { verdicts, split } = cards.settle(numbers, answers);
  console.log(
    `[format-matrix] ${key.set}: ${numbers.length} cards, answered by reader 1: ` +
      `${answers.first.size}, reader 2: ${answers.second.size}, reader 3: ${answers.third.size}`,
  );
  if (split.length) {
    const batches = cards.writeSplitBatches(folder, split);
    console.log(
      `[format-matrix] ${split.length} split cards need a third reader: ${batches.join(', ')}`,
    );
    return 1;
  }
  if (key.kind === 'reader-test') {
    console.log(JSON.stringify(cards.judgeReaderTest(key, verdicts), null, 2));
  } else {
    console.log(JSON.stringify(cards.scoreCards(key, verdicts), null, 2));
  }
  return 0;
}

async function printReport(): Promise<number> {
  const { cards, report, resultsOf, labels, read } = await scoring();
  const { simulate } = await import('../src/analyzer/attribution-eval/format-matrix/decide.js');
  const test = read('reader-test');
  process.stdout.write(
    report.buildReport({
      manifest: lists.manifest,
      engines: ENGINES.map((engine) => ({ engine, results: resultsOf(engine) })).filter(
        (e) => e.results.length,
      ),
      readPassage,
      readRoster,
      labels,
      cards: read,
      readerTest: test ? cards.judgeReaderTest(test.key, test.verdicts) : null,
      simulation: simulate(),
      halfway: readHalfway(READ_BUILD),
    }),
  );
  return 0;
}

async function checkAtHalfway(): Promise<number> {
  const { cards, resultsOf, labels, read } = await scoring();
  const { writeHalfway } =
    await import('../src/analyzer/attribution-eval/format-matrix/halfway.js');
  const path = runner.halfwayPath(values.lists, READ_BUILD);
  const lines = writeHalfway(path, () => {
    const test = read('reader-test');
    return {
      build: READ_BUILD,
      manifest: lists.manifest,
      results: { local: resultsOf('local'), gemini: resultsOf('gemini') },
      readPassage,
      readRoster,
      labels,
      cards: read,
      readerTest: test ? cards.judgeReaderTest(test.key, test.verdicts) : null,
    };
  });
  for (const line of lines) console.log(`[format-matrix] ${line}`);
  console.log(`[format-matrix] wrote ${path}`);
  return 0;
}

async function makeSample(): Promise<number> {
  const { buildSample, tagTable, writeSample } =
    await import('../src/analyzer/attribution-eval/format-matrix/sample.js');
  const { languageTable } =
    await import('../src/analyzer/attribution-eval/format-matrix/sample-other.js');
  const sample = buildSample(
    corpus,
    join(src, 'analyzer/attribution-eval/__fixtures__'),
    join(corpus, '..', 'books'),
  );
  const { words, labelled, parser, byStyle } = sample.speech;
  const gap = (100 * (parser - labelled)) / words;
  console.log(
    `[format-matrix] speech share over ${sample.labels.size} labelled passages: ` +
      `labels ${((100 * labelled) / words).toFixed(2)}%, parser ${((100 * parser) / words).toFixed(2)}%, ` +
      `parser less labels ${gap.toFixed(2)} points`,
  );
  for (const [style, [a, b]] of Object.entries(byStyle)) {
    console.log(
      `[format-matrix] ${style}: mean per passage labels ${a.toFixed(2)}%, parser ${b.toFixed(2)}%`,
    );
  }
  if (Math.abs(gap) > 5) {
    console.error('[format-matrix] the shares are more than 5 points apart: nothing written');
    return 1;
  }
  writeSample(sample, corpus, values.lists);
  console.log(`[format-matrix] wrote ${sample.passages.length} passages`);
  console.log(tagTable(sample.passages));
  console.log(languageTable(sample.passages));
  return 0;
}

async function makeLibrary(): Promise<number> {
  const library = await import('../src/analyzer/attribution-eval/format-matrix/sample-library.js');
  const { SAMPLE_SEED } = await import('../src/analyzer/attribution-eval/format-matrix/sample.js');
  const folder = join(corpus, 'library');
  const books = library.LibraryBookSchema.array().parse(
    JSON.parse(readFileSync(join(folder, 'books.json'), 'utf8')),
  );
  const sample = await library.buildLibrary(
    books,
    (book) => library.epubChapters(join(folder, book.file)),
    SAMPLE_SEED,
  );
  library.writeLibrary(sample, corpus, values.lists);
  const counts = new Map<string, number>();
  for (const p of sample.passages) {
    for (const [tag, value] of Object.entries({ ...p.tags, long: p.long ? 'yes' : 'no' })) {
      counts.set(`${tag} | ${value}`, (counts.get(`${tag} | ${value}`) ?? 0) + 1);
    }
  }
  console.log(`| tag | value | passages |\n|---|---|---|`);
  for (const key of [...counts.keys()].sort()) console.log(`| ${key} | ${counts.get(key)} |`);
  console.log(
    `[format-matrix] wrote ${sample.passages.length} library passages from ${books.length} books`,
  );
  return 0;
}

async function makePilot(): Promise<number> {
  const { writePilot } = await import('../src/analyzer/attribution-eval/format-matrix/pilot.js');
  const { SAMPLE_SEED } = await import('../src/analyzer/attribution-eval/format-matrix/sample.js');
  const books = join(corpus, '..', 'books');
  const pilot = writePilot(corpus, books, values.lists, lists.manifest, SAMPLE_SEED);
  console.log(
    `[format-matrix] wrote ${pilot.length} pilot passages: ${pilot.map((p) => p.id).join(' ')}`,
  );
  return 0;
}

/* Production's stage 1 on the local model, chapter by sampled passage. */
async function makeRosterFiles(): Promise<number> {
  const maxMinutes = Number(values['max-minutes']);
  if (!(maxMinutes > 0) || badHalf) {
    console.error(USAGE);
    return 1;
  }
  const passages = HALF
    ? runner.rosterPassages(lists.manifest, HALF, readHalfway())
    : values.group === 'pilot'
      ? lists.pilot
      : values.group === 'library'
        ? runner.selectPassages(lists, 'library')
        : [...lists.pilot, ...lists.manifest];
  if (!gpuOk()) {
    console.error(`[format-matrix] stopped: gpu-lost (nvidia-smi does not list the ${GPU_NAME})`);
    return 2;
  }
  const [{ makeRosters }, analysis, chunk, capacity, { OllamaAnalyzer }] = await Promise.all([
    import('../src/analyzer/attribution-eval/format-matrix/pilot.js'),
    import('../src/routes/analysis.js'),
    import('../src/analyzer/stage1-chunk.js'),
    import('../src/analyzer/capacity.js'),
    import('../src/analyzer/ollama.js'),
  ]);
  const url = process.env.OLLAMA_URL!.replace(/\/+$/, '');
  const analyzer = new OllamaAnalyzer({ url, model: LOCAL_MODEL });
  const target = { engine: 'local' as const, model: LOCAL_MODEL };
  await capacity.warmCapacityFor(target);
  const { made, left } = await makeRosters({
    dir: join(corpus, 'rosters'),
    passages,
    maxMinutes,
    detect: async (passages) => {
      const roster = new Map<string, import('../src/handoff/schemas.js').CharacterOutput>();
      for (const [i, p] of passages.entries()) {
        const chapter = { id: i + 1, title: `Chapter ${i + 1}`, body: readPassage(p) };
        const manuscriptId = `fmt6180-roster-${p.id}`;
        const call = async () => {
          const found = await chunk.runStage1ChapterChunked({
            body: chapter.body,
            charBudget: chunk.resolveStage1ChunkCharBudget(
              capacity.resolveCapacity(target),
              chapter.body,
              [...roster.values()],
              'stage-1',
            ),
            mergeRosters: analysis.mergeRosterChapter,
            callForBody: (body) =>
              analyzer.runStage1Chapter(
                manuscriptId,
                chapter.id,
                analysis.buildStage1ChapterInbox(manuscriptId, 'Untitled', { ...chapter, body }, [
                  ...roster.values(),
                ]),
                { language: p.language, inputBody: body },
              ),
          });
          return { characters: found.characters };
        };
        try {
          const result = await analysis.runStage1Guarded({
            body: chapter.body,
            runningRoster: [...roster.values()],
            chapterId: chapter.id,
            language: p.language,
            log: (_phase, message) => console.log(message),
            call,
          });
          analysis.mergeRosterChapter(roster, result.characters);
        } finally {
          removeStage1Files(manuscriptId);
        }
      }
      return [...roster.values()];
    },
  });
  console.log(`[format-matrix] rosters: ${made} made, ${left} left`);
  return 0;
}

/* The app's handoff files hold the passage, and they sit inside the checkout. */
function removeStage1Files(manuscriptId: string): void {
  for (const dir of [handoff.INBOX, handoff.OUTBOX]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(`${manuscriptId}-stage`)) rmSync(join(dir, name), { force: true });
    }
  }
}

const COMMANDS: Record<string, () => Promise<number>> = {
  sample: makeSample,
  'sample-library': makeLibrary,
  pilot: makePilot,
  rosters: makeRosterFiles,
  cards: makeCards,
  score: scoreAnswers,
  halfway: checkAtHalfway,
  report: printReport,
  reuse: () => run(true),
  index: makeIndex,
};

if (positionals[0] in COMMANDS) {
  process.exitCode = await COMMANDS[positionals[0]]().catch((err: Error) => {
    console.error(`[format-matrix] ${err.name}: ${err.message}`);
    return 1;
  });
} else if (positionals[0] === 'status') {
  printStatus('local', values.build);
  printStatus('gemini', values.build);
  process.exit(0);
} else if (positionals[0] === 'run') {
  process.exit(
    await run().catch((err: Error) => {
      console.error(`[format-matrix] ${err.name}: ${err.message}`);
      return 1;
    }),
  );
} else {
  console.error(USAGE);
  process.exit(1);
}

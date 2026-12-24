/* The stage-2 format test runner (#6180, plan 308, "Running it").

     npx tsx server/scripts/stage2-format-matrix.ts run --engine <local|gemini>
         --group <pilot|en|other|all> --max-minutes <m>
     npx tsx server/scripts/stage2-format-matrix.ts status
     npx tsx server/scripts/stage2-format-matrix.ts simulate

   `simulate` prints how often the decision rule answers on, off and undecided
   on simulated data; it reads no file and calls no model.
   `run` stops starting new arms at the time limit; running it again continues.
   Passage texts, rosters, raw replies and results stay under the corpus folder.
   The Gemini key is read from GEMINI_API_KEY only and is never printed. A local
   run needs its own Ollama already listening (OLLAMA_URL, default port 11435).
   `--corpus` and `--lists` move the corpus folder and the manifest folder. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const LOCAL_MODEL = 'qwen38-cw-iq3-80k';
const GPU_NAME = '5070 Ti';
const USAGE =
  'usage: stage2-format-matrix.ts run --engine <local|gemini> --group <pilot|en|other|all> --max-minutes <m>\n' +
  '       stage2-format-matrix.ts status\n' +
  '       stage2-format-matrix.ts simulate';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    engine: { type: 'string' },
    group: { type: 'string' },
    'max-minutes': { type: 'string' },
    corpus: { type: 'string', default: 'C:\\Claude\\castwright-corpus\\6180' },
    lists: { type: 'string', default: join(src, 'analyzer/attribution-eval/format-matrix') },
  },
});
const corpus = values.corpus;
const runs = join(corpus, 'runs');

/* Nothing reads or writes the owner's workspace or settings, and the knobs the
   test fixes do not follow the shell. All of it before the server code loads,
   hence the dynamic imports. */
process.env.USER_SETTINGS_FILE = join(runs, 'scratch', 'user-settings.json');
process.env.WORKSPACE_DIR = join(runs, 'scratch', 'workspace');
process.env.ATTRIBUTION_ESCALATION = 'off';
process.env.STRUCTURE_ENGINE = 'true';
delete process.env.ANALYZER_OLLAMA_STRUCTURED_OUTPUT;
delete process.env.ANALYZER_GEMINI_STRUCTURED_OUTPUT;
process.env.OLLAMA_URL ||= 'http://127.0.0.1:11435';

const runner = await import('../src/analyzer/attribution-eval/format-matrix/runner.js');
type Engine = import('../src/analyzer/attribution-eval/format-matrix/runner.js').Engine;
type Passage = import('../src/analyzer/attribution-eval/format-matrix/runner.js').Passage;

if (positionals[0] === 'simulate') {
  const { simulate } = await import('../src/analyzer/attribution-eval/format-matrix/decide.js');
  console.log('sample | compact worse by | swap rate | on | off | undecided');
  for (const r of simulate()) {
    console.log(
      `${r.sample} | ${r.worse} | ${r.swapRate ? `1 in ${Math.round(1 / r.swapRate)}` : '0'} | ` +
        `${r.on.toFixed(0)}% | ${r.off.toFixed(0)}% | ${r.undecided.toFixed(0)}%`,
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

const lists = { manifest: readList('manifest.json'), pilot: readList('pilot.json') };

function printStatus(engine: Engine): void {
  for (const s of runner.statusOf(runs, engine, lists)) {
    console.log(
      `${engine} ${s.group}: ${s.passages} passages, ${s.arms} arms: ${s.ok} done, ` +
        `${s.failed} given up, ${s.left} left (${s.retrying} to retry)`,
    );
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

async function run(): Promise<number> {
  const engine = values.engine;
  const group = runner.GROUPS.find((g) => g === values.group);
  const maxMinutes = Number(values['max-minutes']);
  if ((engine !== 'local' && engine !== 'gemini') || !group || !(maxMinutes > 0)) {
    console.error(USAGE);
    return 1;
  }
  if (runner.selectPassages(lists, group).length === 0) {
    console.error(`[format-matrix] the ${group} group has no passages`);
    return 1;
  }

  const [{ configValue }, capacityModule, settings, reasoning, prompt, numCtx] = await Promise.all([
    import('../src/config/resolver.js'),
    import('../src/analyzer/capacity.js'),
    import('../src/workspace/user-settings.js'),
    import('../src/analyzer/reasoning.js'),
    import('../src/analyzer/runner/prompt.js'),
    import('../src/analyzer/ollama-settings.js'),
  ]);

  let model: string;
  let analyzer: import('../src/analyzer/types.js').Analyzer;
  if (engine === 'local') {
    model = LOCAL_MODEL;
    const url = process.env.OLLAMA_URL!.replace(/\/+$/, '');
    if (!gpuOk()) {
      console.error(`[format-matrix] stopped: gpu-lost (nvidia-smi does not list the ${GPU_NAME})`);
      return 2;
    }
    const answers = await fetch(`${url}/api/tags`).then((r) => r.ok, () => false);
    if (!answers) {
      console.error(`[format-matrix] stopped: engine-unreachable (no Ollama at ${url})`);
      return 1;
    }
    const { OllamaAnalyzer } = await import('../src/analyzer/ollama.js');
    analyzer = new OllamaAnalyzer({ url, model });
  } else {
    model = configValue<string>('analyzer.gemini.model');
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error('[format-matrix] GEMINI_API_KEY is not set');
      return 1;
    }
    const { GeminiAnalyzer } = await import('../src/analyzer/gemini.js');
    analyzer = new GeminiAnalyzer({ apiKey, model });
  }

  await capacityModule.warmCapacityFor({ engine, model });
  const capacity = capacityModule.resolveCapacity({ engine, model });
  const header = {
    build: runner.buildHash(src),
    model,
    contextSize: engine === 'local' ? numCtx.resolveAnalyzerNumCtx(model) : capacity.contextTokens,
    reasoning: reasoning.resolveReasoningSetting(settings.getCachedUserSettings(), { engine, model }),
    structuredOutput: configValue<string>(
      engine === 'local' ? 'analyzer.ollama.structuredOutput' : 'analyzer.gemini.structuredOutput',
    ),
  };
  console.log(`[format-matrix] ${engine} ${group}: ${JSON.stringify(header)}`);

  const hashFor = async (skill: 'per_chapter_stage2' | 'per_chapter_stage2_units', language: string) =>
    runner.sha256(prompt.buildSystemInstruction(await prompt.loadSkill(skill), language, skill));

  const summary = await runner.runMatrix({
    engine,
    group,
    lists,
    resultsDir: runs,
    maxMinutes,
    analyzer,
    capacity,
    header,
    promptHashes: async (language) => ({
      full: await hashFor('per_chapter_stage2', language),
      units: await hashFor('per_chapter_stage2_units', language),
    }),
    readPassage: (p) => readFileSync(join(corpus, 'passages', `${p.id}.txt`), 'utf8'),
    readRoster: (p) => readFileSync(join(corpus, 'rosters', `${p.roster}.json`), 'utf8'),
    ...(engine === 'local' ? { gpuOk } : {}),
  });
  console.log(`[format-matrix] ${JSON.stringify(summary)}`);
  printStatus(engine);
  if (summary.stopped === 'gpu-lost') return 2;
  return ['done', 'time-limit', 'daily-quota'].includes(summary.stopped) ? 0 : 1;
}

if (positionals[0] === 'status') {
  printStatus('local');
  printStatus('gemini');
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

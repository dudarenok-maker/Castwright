/* Runs the passages of the stage-2 format test through production's own
   `attributeChapterStage2`, once per format (plan 308, "What is compared",
   "Running it" and task 5). Results and raw replies are appended to JSONL files
   outside the repo; a restart continues from them. Reachable from nothing in
   the app. */

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { INBOX, OUTBOX } from '../../../handoff/protocol.js';
import { attributeChapterStage2 } from '../../../routes/analysis.js';
import type { SentenceOutput, Stage2ChapterOutput, Stage2UnitsOutput } from '../../../handoff/schemas.js';
import type { EngineCapacity } from '../../capacity.js';
import { AnalysisAbortedError, AnalyzerUnreachableError } from '../../errors.js';
import { DailyQuotaExhaustedError } from '../../rate-limit.js';
import type { TransportUsage } from '../../runner/transport-usage.js';
import type { Analyzer, StageCall } from '../../types.js';
import { rosterToStage1 } from '../run-eval.js';
import { parseRosterSnapshot } from '../roster-schema.js';
import {
  callShape,
  sha256,
  type Arm,
  type CallSession,
  type Engine,
  type MissingCall,
  type RequestStat,
  type SavedCall,
} from './reuse.js';

export type Group = 'pilot' | 'en' | 'other' | 'library' | 'all';
export const GROUPS: readonly Group[] = ['pilot', 'en', 'other', 'library', 'all'];

/* How many English passages the local model runs a second time in both formats. */
const REPEATED_PASSAGES = 10;
/* A first try, and one more on a later start. */
export const MAX_TRIES = 2;

const safeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

/* The manifest is committed; it holds no book text. `group` is `en` for the
   labelled English passages, `contemporary`, `library` or `other` for the
   unlabelled ones.
   Other keys (offsets, tags, source) are kept for the scorer. */
export const ManifestSchema = z
  .object({
    passages: z.array(
      z.looseObject({
        id: safeId,
        group: z.enum(['en', 'contemporary', 'other', 'library']),
        language: z.string().min(2),
        bookId: z.string().min(1),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        roster: safeId,
      }),
    ),
  })
  .refine((m) => new Set(m.passages.map((p) => p.id)).size === m.passages.length, {
    message: 'two passages share an id',
  });

export type Passage = z.infer<typeof ManifestSchema>['passages'][number];

export interface Lists {
  /** The sample, `manifest.json`. */
  manifest: Passage[];
  /** `pilot.json`: never part of `all`, never scored. */
  pilot: Passage[];
}

/* The halves of the sample (plan 308, "Halfway check"). */
export type Half = 'first' | 'rest';
const HALF_SEED = 6180;

const Outcomes = z.record(z.string(), z.enum(['on', 'off', 'undecided']));
/* The build of every result made before builds had folders of their own, and of
   a `halfway.json` that names none. */
export const FIRST_BUILD = '348808911e5ce52b';

/** `halfway.json`: what the halfway check answered on one build, by engine and language. */
export const HalfwaySchema = z.strictObject({
  build: z.string().optional(),
  local: Outcomes.optional(),
  gemini: Outcomes.optional(),
});
export type Halfway = z.infer<typeof HalfwaySchema>;

export function readHalfway(path: string): Halfway | undefined {
  return existsSync(path) ? HalfwaySchema.parse(JSON.parse(readFileSync(path, 'utf8'))) : undefined;
}

/** Each build has its own file: an outcome holds only for the code it was measured on. */
export const halfwayPath = (listsDir: string, build: string) =>
  join(listsDir, build === FIRST_BUILD ? 'halfway.json' : `halfway.${build}.json`);

export function requireSameBuild(halfway: Halfway, build: string): void {
  const of = halfway.build ?? FIRST_BUILD;
  if (of !== build) {
    throw new SetupError(
      `the halfway outcomes are of build ${of}: they are not used for build ${build}`,
    );
  }
}

export function requireHalfway(halfway: Halfway | undefined): Halfway {
  if (halfway) return halfway;
  throw new SetupError(
    'halfway.json is missing beside the manifest: the rest is run only after the halfway check',
  );
}

const seededOrder = <T>(items: T[], name: (item: T) => string): T[] =>
  items
    .map((item) => ({ item, key: sha256(`${HALF_SEED} ${name(item)}`) }))
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map((x) => x.item);

/* The ids of the first half. In each group, one passage from each book in turn,
   the long or the standard one as the group's share of long passages asks. */
function firstHalf(manifest: Passage[]): Set<string> {
  const groups = new Map<string, Passage[]>();
  const first = new Set<string>();
  for (const p of manifest) {
    /* The contemporary and library passages are not halved: all of them. */
    if (p.group === 'contemporary' || p.group === 'library') {
      first.add(p.id);
      continue;
    }
    const name = p.group === 'en' ? 'en' : p.language;
    groups.set(name, [...(groups.get(name) ?? []), p]);
  }
  for (const [name, members] of groups) {
    const places = Math.ceil(members.length / 2);
    const long = members.filter((p) => p.long === true).length;
    const share = long / members.length;
    const books = seededOrder([...new Set(members.map((p) => p.bookId))], (id) => id).map((id) =>
      seededOrder(
        members.filter((p) => p.bookId === id),
        (p) => p.id,
      ),
    );
    let picked = 0;
    let pickedLong = 0;
    while (picked < places) {
      for (const open of books) {
        if (picked === places) break;
        if (!open.length) continue;
        const wantLong = pickedLong < Math.round(share * (picked + 1));
        const at = open.findIndex((p) => (p.long === true) === wantLong);
        const [choice] = open.splice(Math.max(at, 0), 1);
        first.add(choice.id);
        picked++;
        if (choice.long === true) pickedLong++;
      }
    }
    /* In whole numbers: exactly 10 points is within. */
    if (10 * Math.abs(pickedLong * members.length - long * places) > places * members.length) {
      throw new SetupError(
        `the first half of ${name} cannot be cut: ${books.length} books, ${pickedLong} long of ` +
          `${places} passages against ${long} of ${members.length} in the group`,
      );
    }
  }
  return first;
}

/** The half a passage of the manifest belongs to, from the manifest alone. */
export function halfOf(manifest: Passage[], passage: Passage): Half {
  return firstHalf(manifest).has(passage.id) ? 'first' : 'rest';
}

/** The languages of these passages the halfway check left out for the engine,
    having no result of them. Only `en` and the other languages are halved, and
    local English is not. */
export function notMeasured(passages: Passage[], engine: Engine, halfway: Halfway): string[] {
  const halved = passages.filter(
    (p) => p.group === 'other' || (p.group === 'en' && engine === 'gemini'),
  );
  return [...new Set(halved.map((p) => p.language))].filter((l) => !halfway[engine]?.[l]).sort();
}

/* Whether a passage is run for one half on one engine. The local model had run
   all of English before the halves, so that is not halved. With no `halfway`
   the rest is every language's, which only `status` asks for. */
function inHalf(manifest: Passage[], engine: Engine, half: Half, halfway?: Halfway) {
  const cut = firstHalf(manifest);
  return (p: Passage): boolean => {
    const first = (engine === 'local' && p.group === 'en') || cut.has(p.id);
    if (half === 'first') return first;
    return !first && (!halfway || halfway[engine]?.[p.language] === 'undecided');
  };
}

/** What `rosters --half` makes rosters from: for the rest, the languages either
    engine left undecided. */
export function rosterPassages(manifest: Passage[], half: Half, halfway?: Halfway): Passage[] {
  const cut = firstHalf(manifest);
  if (half === 'first') return manifest.filter((p) => cut.has(p.id));
  const outcomes = requireHalfway(halfway);
  return manifest.filter(
    (p) =>
      !cut.has(p.id) &&
      [outcomes.local, outcomes.gemini].some((o) => o?.[p.language] === 'undecided'),
  );
}

export function selectPassages(lists: Lists, group: Group): Passage[] {
  if (group === 'pilot') return lists.pilot;
  if (group === 'all') return lists.manifest;
  if (group === 'library') return lists.manifest.filter((p) => p.group === 'library');
  return lists.manifest.filter((p) => p.group !== 'library' && (p.group === 'en') === (group === 'en'));
}

export interface WorkItem {
  passage: Passage;
  arm: Arm;
  pass: 1 | 2;
}

/** The arms of a group in the order they run. Which format goes first alternates
    with the passage's place in its own list, so it is the same for every group
    and every restart and either half. The repeats, the local model's only, come
    last. */
export function workList(
  lists: Lists,
  group: Group,
  engine: Engine,
  half?: Half,
  halfway?: Halfway,
): WorkItem[] {
  const list = group === 'pilot' ? lists.pilot : lists.manifest;
  let selected = selectPassages(lists, group);
  /* The library is the owner's private books: never sent to a cloud engine. */
  if (engine === 'gemini') selected = selected.filter((p) => p.group !== 'library');
  if (half) {
    if (group === 'pilot') throw new SetupError('the pilot is not halved');
    selected = selected.filter(inHalf(lists.manifest, engine, half, halfway));
  }
  const arms = (passage: Passage, pass: 1 | 2): WorkItem[] => {
    const order: Arm[] = list.indexOf(passage) % 2 === 0 ? ['full', 'units'] : ['units', 'full'];
    return order.map((arm) => ({ passage, arm, pass }));
  };
  const english =
    group === 'pilot' || engine !== 'local' ? [] : lists.manifest.filter((p) => p.group === 'en');
  const count = Math.min(REPEATED_PASSAGES, english.length);
  const repeated = Array.from(
    { length: count },
    (_, i) => english[Math.floor((i * english.length) / count)],
  ).filter((p) => selected.includes(p));
  return [...selected.flatMap((p) => arms(p, 1)), ...repeated.flatMap((p) => arms(p, 2))];
}

/** What every result line must agree on before a run may add to the file. */
export interface RunHeader {
  build: string;
  model: string;
  contextSize: number;
  reasoning: string;
  structuredOutput: string;
}

export interface LineHeader extends RunHeader {
  /** Hashes of the two system instructions, which differ by language. */
  promptHashes: Record<Arm, string>;
}

export interface CallStat {
  shape: Arm;
  usage?: TransportUsage;
  evalCount?: number;
}

export interface ResultLine {
  passageId: string;
  arm: Arm;
  pass: 1 | 2;
  status: 'ok' | 'failed';
  language: string;
  header: LineHeader;
  textSha256: string;
  rosterSha256: string;
  at: string;
  wallMs: number;
  throttleMs: number;
  /** One per analyzer call, a validation retry's second request included. */
  calls: CallStat[];
  /** One per request sent or reused; results made before reuse have none. */
  requests?: RequestStat[];
  shortCalls: number;
  fallbacks: string[];
  reason?: string;
  message?: string;
  sentences?: SentenceOutput[];
  /** The model's own attribution, before the structure engine. */
  raw?: SentenceOutput[];
  coverageIssues?: string[];
}

export { sha256 };
export type { Arm, Engine };

const BUILD_PATHS = [
  'analyzer',
  'config',
  'handoff',
  'routes/analysis.ts',
  'parsers/audio-tags.ts',
];

/** A hash of the server code a stage-2 reply depends on. Tests and the eval
    harness, this runner included, are left out: a later ticket that changes them
    must not orphan the saved results. */
export function buildHash(srcDir: string): string {
  const files: string[] = [];
  const walk = (path: string) => {
    if (statSync(join(srcDir, path)).isDirectory()) {
      if (path === 'analyzer/attribution-eval') return;
      for (const name of readdirSync(join(srcDir, path))) walk(`${path}/${name}`);
    } else if (!path.endsWith('.test.ts')) {
      files.push(path);
    }
  };
  BUILD_PATHS.forEach(walk);
  const hash = createHash('sha256');
  for (const path of files.sort()) {
    const text = readFileSync(join(srcDir, path), 'utf8').replaceAll('\r\n', '\n');
    hash.update(`${path}\0${text}\0`);
  }
  return hash.digest('hex').slice(0, 16);
}

/** A run that cannot start or go on because the set-up is wrong. */
export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupError';
  }
}

export class HeaderMismatchError extends SetupError {
  constructor(message: string) {
    super(message);
    this.name = 'HeaderMismatchError';
  }
}

export function resultsPath(dir: string, engine: Engine, group: Group): string {
  return join(dir, engine, group === 'pilot' ? 'pilot.jsonl' : 'results.jsonl');
}

export function repliesPath(dir: string, engine: Engine, group: Group): string {
  return join(dir, engine, group === 'pilot' ? 'pilot-replies.jsonl' : 'replies.jsonl');
}

export function callsPath(dir: string, engine: Engine): string {
  return join(dir, engine, 'calls.jsonl');
}

/** A line cut short by a crash or a restart is not a result. */
export function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const out: T[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      console.warn(`[format-matrix] skipped an unreadable line in ${path}`);
    }
  }
  return out;
}

function appendJsonl(path: string, value: unknown): void {
  const old = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const lead = old && !old.endsWith('\n') ? '\n' : '';
  appendFileSync(path, `${lead}${JSON.stringify(value)}\n`, 'utf8');
}

/** The builds of the server code `lines` were made on. */
export function buildsOf(lines: Iterable<ResultLine>): string[] {
  const builds = new Set<string>();
  for (const line of lines) if (line.header?.build) builds.add(line.header.build);
  return [...builds].sort();
}

/** `buildsOf`, refusing more than one: results of two builds are never scored together. */
export function oneBuildOf(lines: Iterable<ResultLine>): string[] {
  const builds = buildsOf(lines);
  if (builds.length > 1) {
    throw new SetupError(`results of ${builds.length} builds are mixed: ${builds.join(', ')}`);
  }
  return builds;
}

const keyOf = (passageId: string, arm: Arm, pass: number) => `${passageId} ${arm} ${pass}`;

function tally(lines: ResultLine[]): Map<string, { ok: boolean; failed: number }> {
  const out = new Map<string, { ok: boolean; failed: number }>();
  for (const l of lines) {
    const key = keyOf(l.passageId, l.arm, l.pass);
    const t = out.get(key) ?? { ok: false, failed: 0 };
    if (l.status === 'ok') t.ok = true;
    else t.failed += 1;
    out.set(key, t);
  }
  return out;
}

export interface GroupStatus {
  group: Group | 'first half' | 'rest';
  passages: number;
  arms: number;
  ok: number;
  /** Given up: failed on both tries. */
  failed: number;
  left: number;
  /** Of `left`, those that failed once and will be tried again. */
  retrying: number;
}

/** A row for each group, then one for each half of the sample. Once the halfway
    check is in, the rest is only what it left undecided. */
export function statusOf(
  dir: string,
  engine: Engine,
  lists: Lists,
  halfway?: Halfway,
): GroupStatus[] {
  const rows = [
    ...GROUPS.map((group) => ({ name: group, group, work: workList(lists, group, engine) })),
    ...(['first', 'rest'] as const).map((half) => ({
      name: half === 'first' ? ('first half' as const) : half,
      group: 'all' as const,
      work: workList(lists, 'all', engine, half, halfway),
    })),
  ];
  return rows.filter((r) => r.name !== 'library' || r.work.length).map(({ name, group, work }) => {
    const done = tally(readJsonl<ResultLine>(resultsPath(dir, engine, group)));
    const status: GroupStatus = {
      group: name,
      passages: new Set(work.map((w) => w.passage.id)).size,
      arms: work.length,
      ok: 0,
      failed: 0,
      left: 0,
      retrying: 0,
    };
    for (const w of work) {
      const t = done.get(keyOf(w.passage.id, w.arm, w.pass));
      if (t?.ok) status.ok++;
      else if (t && t.failed >= MAX_TRIES) status.failed++;
      else {
        status.left++;
        if (t) status.retrying++;
      }
    }
    return status;
  });
}

export interface RunOptions {
  engine: Engine;
  group: Group;
  lists: Lists;
  /** Without it, the whole group. */
  half?: Half;
  halfway?: Halfway;
  resultsDir: string;
  maxMinutes: number;
  analyzer: Analyzer;
  /** The session `analyzer`'s transport is wrapped in: saved replies are reused
      through it and every request is saved. */
  calls?: CallSession;
  capacity: EngineCapacity;
  header: RunHeader;
  promptHashes: (language: string) => Promise<Record<Arm, string>>;
  readPassage: (passage: Passage) => string;
  readRoster: (passage: Passage) => string;
  /** Local runs: whether the graphics card still answers. */
  gpuOk?: () => boolean | Promise<boolean>;
  now?: () => number;
  log?: (line: string) => void;
}

export type StopReason =
  | 'done'
  | 'time-limit'
  | 'daily-quota'
  | 'gpu-lost'
  | 'engine-unreachable'
  | 'engine-rejected'
  | 'rate-limited'
  | 'aborted';

export interface RunSummary {
  stopped: StopReason;
  /** With `daily-quota`: when the quota resets. */
  resetAt?: string;
  ok: number;
  failed: number;
  /** Arms of the group still to run. */
  left: number;
  /** Offline: the requests that have no saved reply. */
  missing?: MissingCall[];
}

/* An error that says nothing about the passage: the run ends and the arm is not
   recorded. Anything else is that arm's failure. */
function stopFor(err: unknown): { stopped: StopReason; resetAt?: string } | null {
  if (err instanceof DailyQuotaExhaustedError) {
    return { stopped: 'daily-quota', resetAt: err.resetAt.toISOString() };
  }
  if (err instanceof AnalyzerUnreachableError) return { stopped: 'engine-unreachable' };
  if (err instanceof AnalysisAbortedError) return { stopped: 'aborted' };
  const e = err as { httpStatus?: number; status?: number } | null;
  const status = e?.httpStatus ?? e?.status;
  if (status === 401 || status === 403 || status === 404) return { stopped: 'engine-rejected' };
  if (status === 429) return { stopped: 'rate-limited' };
  return null;
}

interface Loaded {
  text: string;
  roster: string;
}

function load(passage: Passage, opts: RunOptions): Loaded {
  const text = opts.readPassage(passage);
  if (sha256(text) !== passage.sha256) {
    throw new SetupError(`the text of passage ${passage.id} does not match the manifest's hash`);
  }
  return { text, roster: opts.readRoster(passage) };
}

async function refuseMismatch(
  lines: ResultLine[],
  opts: RunOptions,
  loaded: Map<string, Loaded>,
  hashes: (language: string) => Promise<Record<Arm, string>>,
): Promise<void> {
  const refuse = (field: string, line: ResultLine): never => {
    throw new HeaderMismatchError(
      `${field} differs from the saved result of passage ${line.passageId}. ` +
        'Results of two set-ups are never mixed: move the old files away to start the sample again.',
    );
  };
  for (const line of lines) {
    for (const field of Object.keys(opts.header) as Array<keyof RunHeader>) {
      if (line.header[field] !== opts.header[field]) refuse(field, line);
    }
    const prompts = await hashes(line.language);
    for (const arm of ['full', 'units'] as const) {
      if (line.header.promptHashes[arm] !== prompts[arm]) refuse(`the ${arm} prompt`, line);
    }
    const files = loaded.get(line.passageId);
    if (!files) continue;
    if (line.textSha256 !== sha256(files.text)) refuse('the passage text', line);
    if (line.rosterSha256 !== sha256(files.roster)) refuse('the roster', line);
  }
}

/* Passes each call through, saving every reply as the transport hands it over,
   so a crash or a scoring bug never needs the model again. */
function recordingAnalyzer(
  inner: Analyzer,
  save: (reply: Record<string, unknown>) => void,
  calls: CallStat[],
): Analyzer {
  let seq = 0;
  async function record<T>(
    shape: Arm,
    prompt: string,
    call: StageCall,
    send: (call: StageCall) => Promise<T>,
  ): Promise<T> {
    const stat: CallStat = { shape };
    calls.push(stat);
    const callIndex = ++seq;
    let buffer = '';
    let saved = 0;
    const flush = (complete: boolean, usage?: TransportUsage, error?: string) => {
      save({ call: callIndex, shape, promptSha256: sha256(prompt), text: buffer, complete, usage, error });
      buffer = '';
      saved++;
    };
    try {
      return await callShape.run(shape, () => send({
        ...call,
        onChunk: (info) => {
          /* A retried request starts its buffer again. */
          if (buffer && !info.receivedText.startsWith(buffer)) flush(false);
          buffer = info.receivedText;
          call.onChunk?.(info);
        },
        onUsage: (report) => {
          if (report.usage) stat.usage = addUsage(stat.usage, report.usage);
          flush(true, report.usage);
          call.onUsage?.(report);
        },
        onEvalTiming: (timing) => {
          stat.evalCount = (stat.evalCount ?? 0) + timing.evalCount;
          call.onEvalTiming?.(timing);
        },
      }));
    } catch (err) {
      if (buffer || !saved) flush(false, undefined, (err as Error)?.name);
      throw err;
    }
  }
  return {
    runStage2Chapter: (m: string, c: number, prompt: string, call: StageCall): Promise<Stage2ChapterOutput> =>
      record('full', prompt, call, (augmented) => inner.runStage2Chapter(m, c, prompt, augmented)),
    runStage2ChapterUnits: (m: string, c: number, prompt: string, call: StageCall): Promise<Stage2UnitsOutput> =>
      record('units', prompt, call, (augmented) => inner.runStage2ChapterUnits!(m, c, prompt, augmented)),
    /* Escalation is off: it would hide what stage 2 did. */
    runAttributionEscalation: async () => null,
  } as Partial<Analyzer> as Analyzer;
}

function addUsage(a: TransportUsage | undefined, b: TransportUsage): TransportUsage {
  const sum = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return {
    inputTokens: sum(a?.inputTokens, b.inputTokens),
    outputTokens: sum(a?.outputTokens, b.outputTokens),
    reasoningTokens: sum(a?.reasoningTokens, b.reasoningTokens),
  };
}

/* The app's handoff files hold the passage, and they sit inside the checkout. */
function removeHandoffFiles(manuscriptId: string): void {
  for (const dir of [INBOX, OUTBOX]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(`${manuscriptId}-stage`)) rmSync(join(dir, name), { force: true });
    }
  }
}

/** Runs the group's unfinished arms until they are done or the time is up. */
export async function runMatrix(opts: RunOptions): Promise<RunSummary> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? console.log;
  const start = now();
  const path = resultsPath(opts.resultsDir, opts.engine, opts.group);
  mkdirSync(join(opts.resultsDir, opts.engine), { recursive: true });

  if (opts.half === 'rest') requireSameBuild(requireHalfway(opts.halfway), opts.header.build);
  const work = workList(opts.lists, opts.group, opts.engine, opts.half, opts.halfway);
  if (opts.half === 'rest') {
    const selected = selectPassages(opts.lists, opts.group);
    const left = notMeasured(selected, opts.engine, requireHalfway(opts.halfway));
    if (left.length) {
      const names = left.map((l) => `${opts.engine} ${l}`).join(', ');
      const said = `${names}: not measured at halfway, so there is no rest to run`;
      if (!work.length) throw new SetupError(said);
      log(`[format-matrix] ${said}`);
    }
  }
  const loaded = new Map<string, Loaded>();
  for (const { passage } of work) {
    if (!loaded.has(passage.id)) loaded.set(passage.id, load(passage, opts));
  }
  const prompts = new Map<string, Promise<Record<Arm, string>>>();
  const hashes = (language: string) => {
    const known = prompts.get(language) ?? opts.promptHashes(language);
    prompts.set(language, known);
    return known;
  };
  const lines = readJsonl<ResultLine>(path);
  await refuseMismatch(lines, opts, loaded, hashes);

  const done = tally(lines);
  const open = work.filter((w) => {
    const t = done.get(keyOf(w.passage.id, w.arm, w.pass));
    return !t?.ok && (t?.failed ?? 0) < MAX_TRIES;
  });
  const summary: RunSummary = { stopped: 'done', ok: 0, failed: 0, left: open.length };
  if (open.length === 0) return summary;
  const gpuLost = async () => !!opts.gpuOk && !(await opts.gpuOk());

  for (const item of open) {
    if (now() - start >= opts.maxMinutes * 60_000) return { ...summary, stopped: 'time-limit' };
    if (await gpuLost()) return { ...summary, stopped: 'gpu-lost' };

    const { passage, arm, pass } = item;
    const files = loaded.get(passage.id)!;
    const manuscriptId = `fmt6180-${passage.id}`;
    const tries = (done.get(keyOf(passage.id, arm, pass))?.failed ?? 0) + 1;
    const calls: CallStat[] = [];
    const fallbacks: string[] = [];
    let throttleMs = 0;
    let raw: SentenceOutput[] | undefined;
    const header: LineHeader = { ...opts.header, promptHashes: await hashes(passage.language) };
    const analyzer = recordingAnalyzer(
      opts.analyzer,
      (reply) =>
        appendJsonl(repliesPath(opts.resultsDir, opts.engine, opts.group), {
          passageId: passage.id,
          arm,
          pass,
          try: tries,
          header,
          ...reply,
        }),
      calls,
    );
    const started = now();
    const line = (status: ResultLine['status'], extra: Partial<ResultLine>): ResultLine => ({
      passageId: passage.id,
      arm,
      pass,
      status,
      language: passage.language,
      header,
      textSha256: sha256(files.text),
      rosterSha256: sha256(files.roster),
      at: new Date(now()).toISOString(),
      wallMs: now() - started,
      throttleMs,
      calls,
      shortCalls: calls.filter((c) => c.shape === 'units').length,
      fallbacks,
      ...extra,
    });

    opts.calls?.begin({ passageId: passage.id, arm, pass, try: tries });
    const keepCalls = () => {
      for (const call of opts.calls?.end().records ?? []) {
        appendJsonl(callsPath(opts.resultsDir, opts.engine), call satisfies SavedCall);
      }
    };
    let result: ResultLine;
    try {
      const out = await attributeChapterStage2({
        analyzer,
        manuscriptId,
        title: 'Untitled',
        stage1: rosterToStage1(parseRosterSnapshot(JSON.parse(files.roster)), 1),
        chapter: { id: 1, title: 'Chapter 1', body: files.text },
        stageCall: {
          language: passage.language,
          onThrottle: (waitMs) => {
            throttleMs += waitMs;
          },
        },
        capacity: opts.capacity,
        analyzerEngine: opts.engine,
        outputShapeOverride: arm,
        escalationAnalyzer: null,
        onUnitsFallback: (reason) => fallbacks.push(reason),
        onStages: (stages) => {
          raw = stages.raw;
        },
      });
      /* The gate answers full text without saying so to its caller. A short arm
         that never asked for units would compare full text with itself. */
      if (arm === 'units' && !calls.some((c) => c.shape === 'units')) {
        throw new SetupError(
          `passage ${passage.id}: the short arm made no short call (see the skip reason above)`,
        );
      }
      result = line('ok', { sentences: out.sentences, raw, coverageIssues: out.coverage.issues });
    } catch (err) {
      if (err instanceof SetupError) throw err;
      const stop = stopFor(err);
      if (stop) {
        keepCalls();
        return { ...summary, ...stop };
      }
      const name = (err as Error)?.name ?? 'Error';
      result = line('failed', { reason: name, message: String((err as Error)?.message ?? err) });
    } finally {
      removeHandoffFiles(manuscriptId);
    }
    /* A card that dropped out during the arm may have shaped its result. */
    if (await gpuLost()) return { ...summary, stopped: 'gpu-lost' };

    keepCalls();
    const used = opts.calls?.end();
    if (used) {
      /* A second opinion with no reply is swallowed by the app: the arm looks
         finished and is not. */
      if (used.missing.length) {
        (summary.missing ??= []).push(...used.missing);
        continue;
      }
      result.requests = used.requests;
      result.wallMs += used.reusedMs;
      result.throttleMs += used.reusedThrottleMs;
    }
    appendJsonl(path, result);
    if (result.status === 'ok') {
      summary.ok++;
      summary.left--;
    } else {
      summary.failed++;
      if (tries >= MAX_TRIES) summary.left--;
    }
    log(
      `[format-matrix] ${passage.id} ${arm === 'units' ? 'compact' : 'full'} pass ${pass}: ` +
        `${result.status}${result.reason ? ` (${result.reason})` : ''} in ${Math.round(result.wallMs / 1000)} s` +
        (fallbacks.length ? `, fell back: ${fallbacks.join(', ')}` : ''),
    );
  }
  return summary;
}

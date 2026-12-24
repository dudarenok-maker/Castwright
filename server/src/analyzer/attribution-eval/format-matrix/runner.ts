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

export type Engine = 'local' | 'gemini';
export type Group = 'pilot' | 'en' | 'other' | 'all';
export const GROUPS: readonly Group[] = ['pilot', 'en', 'other', 'all'];
export type Arm = 'full' | 'units';

/* How many English passages per engine are run a second time in both formats. */
const REPEATED_PASSAGES = 10;
/* A first try, and one more on a later start. */
export const MAX_TRIES = 2;

const safeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

/* The manifest is committed; it holds no book text. `group` is `en` for the
   labelled English passages, `contemporary` or `other` for the unlabelled ones.
   Other keys (offsets, tags, source) are kept for the scorer. */
export const ManifestSchema = z
  .object({
    passages: z.array(
      z.looseObject({
        id: safeId,
        group: z.enum(['en', 'contemporary', 'other']),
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

export function selectPassages(lists: Lists, group: Group): Passage[] {
  if (group === 'pilot') return lists.pilot;
  if (group === 'all') return lists.manifest;
  return lists.manifest.filter((p) => (p.group === 'en') === (group === 'en'));
}

export interface WorkItem {
  passage: Passage;
  arm: Arm;
  pass: 1 | 2;
}

/** The arms of a group in the order they run. Which format goes first alternates
    with the passage's place in its own list, so it is the same for every group
    and every restart. The repeats come last. */
export function workList(lists: Lists, group: Group): WorkItem[] {
  const list = group === 'pilot' ? lists.pilot : lists.manifest;
  const selected = selectPassages(lists, group);
  const arms = (passage: Passage, pass: 1 | 2): WorkItem[] => {
    const order: Arm[] = list.indexOf(passage) % 2 === 0 ? ['full', 'units'] : ['units', 'full'];
    return order.map((arm) => ({ passage, arm, pass }));
  };
  const english = group === 'pilot' ? [] : lists.manifest.filter((p) => p.group === 'en');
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
  shortCalls: number;
  fallbacks: string[];
  reason?: string;
  message?: string;
  sentences?: SentenceOutput[];
  /** The model's own attribution, before the structure engine. */
  raw?: SentenceOutput[];
  coverageIssues?: string[];
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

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
  group: Group;
  passages: number;
  arms: number;
  ok: number;
  /** Given up: failed on both tries. */
  failed: number;
  left: number;
  /** Of `left`, those that failed once and will be tried again. */
  retrying: number;
}

export function statusOf(dir: string, engine: Engine, lists: Lists): GroupStatus[] {
  return GROUPS.map((group) => {
    const done = tally(readJsonl<ResultLine>(resultsPath(dir, engine, group)));
    const work = workList(lists, group);
    const status: GroupStatus = {
      group,
      passages: selectPassages(lists, group).length,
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
  resultsDir: string;
  maxMinutes: number;
  analyzer: Analyzer;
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
      return await send({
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
      });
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

  const work = workList(opts.lists, opts.group);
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
      if (stop) return { ...summary, ...stop };
      const name = (err as Error)?.name ?? 'Error';
      result = line('failed', { reason: name, message: String((err as Error)?.message ?? err) });
    } finally {
      removeHandoffFiles(manuscriptId);
    }
    /* A card that dropped out during the arm may have shaped its result. */
    if (await gpuLost()) return { ...summary, stopped: 'gpu-lost' };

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

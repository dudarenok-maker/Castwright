/* Results made before requests were saved hold each reply with the hashes of its
   prompts only. This runs that build's own code over them, answering from the
   saved replies, and records each request it sends, so that a later build can
   match on the whole of it (plan 308, "Reusing saved replies"). An arm is
   indexed only when the old code gives its saved sentences again. No model is
   called. Reachable from nothing in the app. */

import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { ChatTransport, TransportRequest } from '../../runner/transport.js';
import type { TransportUsage } from '../../runner/transport-usage.js';
import { requestKey, transportHash, type SavedCall } from './reuse.js';
import {
  buildHash,
  readJsonl,
  repliesPath,
  resultsPath,
  SetupError,
  sha256,
  type Arm,
  type Engine,
  type Group,
  type LineHeader,
  type Passage,
  type ResultLine,
} from './runner.js';

interface LegacyReply {
  passageId: string;
  arm: Arm;
  pass: 1 | 2;
  try: number;
  call: number;
  shape: Arm;
  promptSha256: string;
  text: string;
  complete: boolean;
  usage?: TransportUsage;
}

export interface IndexOptions {
  /** `server/src` of the build the results were made on. */
  srcDir: string;
  resultsDir: string;
  engine: Engine;
  group: Group;
  passages: Passage[];
  readPassage: (passage: Passage) => string;
  readRoster: (passage: Passage) => string;
  /** The output cap as configured; without it, the request's own. */
  outputCap?: (req: TransportRequest) => number | undefined;
}

export interface LegacyIndex {
  build: string | undefined;
  records: SavedCall[];
  /** Finished arms of the results, and those the old code gave again. */
  arms: number;
  reproduced: number;
}

const keyOf = (l: { passageId: string; arm: Arm; pass: number }) =>
  `${l.passageId} ${l.arm} ${l.pass}`;

/* The replies of the arm's last run: its highest try, and within that the lines
   after the last time the call numbers started again. */
function lastRun(replies: LegacyReply[]): LegacyReply[] {
  const tries = Math.max(0, ...replies.map((r) => r.try));
  let run: LegacyReply[] = [];
  let previous = 0;
  for (const reply of replies) {
    if (reply.try !== tries) continue;
    if (reply.call < previous) run = [];
    previous = reply.call;
    run.push(reply);
  }
  return run;
}

export async function indexBuild(options: IndexOptions): Promise<LegacyIndex> {
  const { srcDir, resultsDir, engine, group } = options;
  const results = readJsonl<ResultLine>(resultsPath(resultsDir, engine, group)).filter(
    (l) => l.status === 'ok',
  );
  const out: LegacyIndex = { build: results[0]?.header.build, records: [], arms: 0, reproduced: 0 };
  if (!results.length) return out;
  const build = buildHash(srcDir);
  const other = results.find((l) => l.header.build !== build);
  if (other) {
    throw new SetupError(
      `the results were made on build ${other.header.build}, the source at ${srcDir} is ${build}`,
    );
  }
  const load = (path: string) => import(pathToFileURL(join(srcDir, path)).href);
  const [analysis, capacity, rosters, evalRun, parse, protocol, engineModule] = await Promise.all([
    load('routes/analysis.ts'),
    load('analyzer/capacity.ts'),
    load('analyzer/attribution-eval/roster-schema.ts'),
    load('analyzer/attribution-eval/run-eval.ts'),
    load('analyzer/runner/parse.ts'),
    load('handoff/protocol.ts'),
    load(`analyzer/${engine === 'local' ? 'ollama' : 'gemini'}.ts`),
  ]);
  const transport = transportHash(srcDir, engine);
  const replies = readJsonl<LegacyReply & { header: LineHeader }>(
    repliesPath(resultsDir, engine, group),
  );
  const byArm = new Map<string, LegacyReply[]>();
  for (const reply of replies) {
    const key = keyOf(reply);
    const list = byArm.get(key);
    if (list) list.push(reply);
    else byArm.set(key, [reply]);
  }
  const passages = new Map(options.passages.map((p) => [p.id, p]));
  const latest = new Map(results.map((l) => [keyOf(l), l]));

  for (const line of latest.values()) {
    const passage = passages.get(line.passageId);
    if (!passage) continue;
    out.arms++;
    const run = lastRun(byArm.get(keyOf(line)) ?? []).filter((r) => r.complete);
    const used = new Set<LegacyReply>();
    const records: SavedCall[] = [];
    const answer = async (req: TransportRequest) => {
      const system = sha256(req.system);
      const prompt = sha256(req.messages[0].content);
      const shape: Arm = system === line.header.promptHashes.units ? 'units' : 'full';
      const at = run.findIndex(
        (r) =>
          !used.has(r) &&
          r.shape === shape &&
          r.promptSha256 === prompt &&
          line.header.promptHashes[shape] === system,
      );
      if (at < 0) throw new Error('no saved reply');
      const reply = run[at];
      used.add(reply);
      /* The finish reason was not saved. A cut-off reply is not asked again, so
         one that is not JSON and is its call's only reply was cut off at the
         output limit. */
      const only = run[at - 1]?.call !== reply.call && run[at + 1]?.call !== reply.call;
      const broken = parse.parseAndValidate(reply.text, z.unknown()).kind === 'invalid-json';
      const result = {
        text: reply.text,
        reasoningSeen: false,
        ...(only && broken
          ? { finish: 'length' as const, finishReason: 'length' }
          : { finish: 'stop' as const }),
        ...(reply.usage ? { usage: reply.usage } : {}),
        receivedBytes: reply.text.length,
      };
      records.push({
        passageId: line.passageId,
        arm: line.arm,
        pass: line.pass,
        try: 1,
        key: requestKey(
          {
            engine,
            model: line.header.model,
            contextSize: line.header.contextSize,
            transport,
            outputCap: (options.outputCap ?? ((r) => r.maxOutputTokens))(req),
          },
          req,
        ),
        shape,
        build,
        result,
        wallMs: 0,
        throttleMs: 0,
        reused: false,
      });
      return result;
    };
    const model = line.header.model;
    const analyzer =
      engine === 'local'
        ? new engineModule.OllamaAnalyzer({ url: 'http://127.0.0.1:1', model })
        : new engineModule.GeminiAnalyzer({ apiKey: 'none', model });
    const offline: ChatTransport = { kind: analyzer.runner.transport.kind, model, send: answer };
    Object.assign(analyzer.runner, { transport: offline });
    /* The runner’s own id: the prompt names it. */
    const manuscriptId = `fmt6180-${line.passageId}`;
    let sentences: ResultLine['sentences'];
    try {
      sentences = (
        await analysis.attributeChapterStage2({
          analyzer,
          manuscriptId,
          title: 'Untitled',
          stage1: evalRun.rosterToStage1(
            rosters.parseRosterSnapshot(JSON.parse(options.readRoster(passage))),
            1,
          ),
          chapter: { id: 1, title: 'Chapter 1', body: options.readPassage(passage) },
          stageCall: { language: passage.language },
          capacity: capacity.resolveCapacity({ engine, model }),
          analyzerEngine: engine,
          outputShapeOverride: line.arm,
          escalationAnalyzer: null,
        })
      ).sentences;
    } catch {
      sentences = undefined;
    } finally {
      /* The handoff files hold the passage. */
      for (const dir of [protocol.INBOX, protocol.OUTBOX]) {
        if (!existsSync(dir)) continue;
        for (const name of readdirSync(dir)) {
          if (name.startsWith(`${manuscriptId}-stage`)) rmSync(join(dir, name), { force: true });
        }
      }
    }
    const spoken = (list: ResultLine['sentences']) =>
      JSON.stringify(list?.map((s) => [s.characterId, s.text]));
    if (!sentences || spoken(sentences) !== spoken(line.sentences)) continue;
    out.reproduced++;
    /* The time of each call was not saved: the arm's is shared out by the tokens
       each one wrote. */
    const tokens = records.map((r) => r.result.usage?.outputTokens ?? 0);
    const total = tokens.reduce((n, x) => n + x, 0);
    records.forEach((record, i) => {
      const share = total ? tokens[i] / total : 1 / records.length;
      record.wallMs = line.wallMs * share;
      record.throttleMs = line.throttleMs * share;
    });
    out.records.push(...records);
  }
  return out;
}

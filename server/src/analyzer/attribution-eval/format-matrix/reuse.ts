/* Reuse of saved model replies across server builds (plan 308, "Reusing saved
   replies"). The analyzer's transport is wrapped, so prompts, validation,
   retries and the parser all run on the current code, and only the request that
   would go on the wire is answered from a file. A reply is taken only when the
   engine, the model, every request setting and the whole prompt are the same,
   for the same passage, format, pass, try and occurrence. Reachable from
   nothing in the app. */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TransportAnalyzer } from '../../runner/transport-analyzer.js';
import type { ChatTransport, TransportRequest, TransportResult } from '../../runner/transport.js';

/* Here rather than in the runner, which imports this module. */
export type Engine = 'local' | 'gemini';
export type Arm = 'full' | 'units';
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface RequestContext {
  engine: Engine;
  model: string;
  contextSize: number;
  /** `transportHash` of the code that would send the request. */
  transport: string;
  /** The output cap as configured. */
  outputCap: number | undefined;
}

export function requestKey(context: RequestContext, req: TransportRequest): string {
  const so = req.structuredOutput;
  return sha256(
    JSON.stringify([
      context.engine,
      context.model,
      context.contextSize,
      context.transport,
      context.outputCap ?? null,
      req.system,
      req.messages.map((m) => [m.role, m.content]),
      /* The schema's name is the handoff file's, not part of the request. */
      so.mode === 'schema' ? [so.mode, so.schema] : [so.mode],
      req.temperature ?? null,
      req.reasoning ?? null,
      req.extraParams ?? null,
    ]),
  );
}

/** A hash of the code that turns a request into what an engine receives. A
    change there may change a reply without changing anything in the request. */
export function transportHash(srcDir: string, engine: Engine): string {
  const files = [
    `analyzer/transports/${engine === 'local' ? 'ollama' : 'gemini'}-transport.ts`,
    ...(engine === 'local' ? ['analyzer/ollama-settings.ts'] : []),
    'analyzer/reasoning.ts',
  ];
  return sha256(
    files
      .map(
        (path) => `${path}\0${readFileSync(join(srcDir, path), 'utf8').replaceAll('\r\n', '\n')}\0`,
      )
      .join(''),
  ).slice(0, 16);
}

export interface ArmRef {
  passageId: string;
  arm: Arm;
  pass: 1 | 2;
  try: number;
}

/** One request and its reply. Holds the model's text: kept outside the repo. */
export interface SavedCall extends ArmRef {
  key: string;
  shape: Arm;
  /** The server code the reply was first made on. */
  build: string;
  result: TransportResult;
  wallMs: number;
  throttleMs: number;
  /** A copy of a reply made earlier: never a source itself. */
  reused: boolean;
}

export interface MissingCall extends ArmRef {
  shape: Arm;
  key: string;
}

export interface RequestStat {
  shape: Arm;
  reused: boolean;
  /** A reused request keeps the time it took when it was made. */
  wallMs: number;
}

export interface ArmCalls {
  requests: RequestStat[];
  records: SavedCall[];
  missing: MissingCall[];
  reusedMs: number;
  reusedThrottleMs: number;
}

export class MissingCallError extends Error {
  constructor() {
    super('no saved reply for this request');
    this.name = 'MissingCallError';
  }
}

export interface SessionOptions {
  engine: Engine;
  model: string;
  contextSize: number;
  transport: string;
  outputCap: (req: TransportRequest) => number | undefined;
  /** The current build, stamped on new replies. */
  build: string;
  /** The saved replies, one list per file, the preferred file first. */
  sources: SavedCall[][];
  /** Offline, a request with no saved reply is listed and not made. */
  offline: boolean;
  now?: () => number;
}

const identity = (arm: ArmRef, key: string) =>
  `${arm.passageId} ${arm.arm} ${arm.pass} ${arm.try} ${key}`;

/** The format of the analyzer call a request belongs to, set by the runner. */
export const callShape = new AsyncLocalStorage<Arm>();

/** Puts the session between the analyzer's stage runner and its transport. */
export function wrapAnalyzer<T extends TransportAnalyzer>(analyzer: T, session: CallSession): T {
  const { runner } = analyzer;
  Object.assign(runner, { transport: session.wrap(runner.transport) });
  return analyzer;
}

export class CallSession {
  private readonly sources: Array<Map<string, SavedCall[]>>;
  private arm!: ArmRef;
  private seen = new Map<string, number>();
  private used!: ArmCalls;

  constructor(private readonly options: SessionOptions) {
    this.sources = options.sources.map((list) => {
      const byIdentity = new Map<string, SavedCall[]>();
      for (const call of list) {
        if (call.reused) continue;
        const id = identity(call, call.key);
        byIdentity.set(id, [...(byIdentity.get(id) ?? []), call]);
      }
      return byIdentity;
    });
  }

  begin(arm: ArmRef): void {
    this.arm = arm;
    this.seen = new Map();
    this.used = { requests: [], records: [], missing: [], reusedMs: 0, reusedThrottleMs: 0 };
  }

  end(): ArmCalls {
    return this.used;
  }

  wrap(inner: ChatTransport): ChatTransport {
    return {
      kind: inner.kind,
      model: inner.model,
      /* Offline, nothing may reach an engine, a warm-up included. */
      ...(this.options.offline || !inner.prepare ? {} : { prepare: inner.prepare.bind(inner) }),
      send: (req) => this.send(inner, req),
    };
  }

  private async send(inner: ChatTransport, req: TransportRequest): Promise<TransportResult> {
    const { engine, model, contextSize, transport, outputCap, build, offline } = this.options;
    const now = this.options.now ?? Date.now;
    const key = requestKey(
      { engine, model, contextSize, transport, outputCap: outputCap(req) },
      req,
    );
    const arm = this.arm;
    const used = this.used;
    const id = identity(arm, key);
    const at = this.seen.get(id) ?? 0;
    this.seen.set(id, at + 1);
    const shape = callShape.getStore() ?? 'full';

    const found = this.sources.map((source) => source.get(id)?.[at]).find((call) => call);
    if (found) {
      used.requests.push({ shape: found.shape, reused: true, wallMs: found.wallMs });
      used.records.push({ ...found, reused: true });
      used.reusedMs += found.wallMs;
      used.reusedThrottleMs += found.throttleMs;
      const { text } = found.result;
      req.call.onChunk?.({
        receivedBytes: text.length,
        receivedText: text,
        sinceLastChunkMs: 0,
        elapsedMs: 0,
      });
      return found.result;
    }
    if (offline) {
      used.missing.push({ ...arm, shape, key });
      throw new MissingCallError();
    }

    let throttleMs = 0;
    const started = now();
    const result = await inner.send({
      ...req,
      call: {
        ...req.call,
        onThrottle: (...notice) => {
          throttleMs += notice[0];
          req.call.onThrottle?.(...notice);
        },
      },
    });
    const wallMs = now() - started;
    used.requests.push({ shape, reused: false, wallMs });
    used.records.push({ ...arm, key, shape, build, result, wallMs, throttleMs, reused: false });
    return result;
  }
}

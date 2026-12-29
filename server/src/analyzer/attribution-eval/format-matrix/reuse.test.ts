import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ChatTransport, TransportRequest, TransportResult } from '../../runner/transport.js';
import {
  CallSession,
  callShape,
  MissingCallError,
  requestKey,
  transportHash,
  type ArmRef,
  type RequestContext,
  type SavedCall,
} from './reuse.js';

const CONTEXT: RequestContext = {
  engine: 'local',
  model: 'm',
  contextSize: 100,
  transport: 't1',
  outputCap: -1,
};
const REQUEST: TransportRequest = {
  system: 'full system',
  messages: [{ role: 'user', content: 'the prompt' }],
  structuredOutput: { mode: 'schema', name: 'n', schema: { type: 'object' } },
  temperature: 0.2,
  reasoning: 'off',
  estimatedInputTokens: 10,
  call: {},
};

describe('requestKey', () => {
  const key = requestKey(CONTEXT, REQUEST);

  it('is the same for the same request, whatever it is called by', () => {
    const renamed = { ...REQUEST, estimatedInputTokens: 99, call: { onThrottle: () => {} } };
    renamed.structuredOutput = { mode: 'schema', name: 'other', schema: { type: 'object' } };
    expect(requestKey(CONTEXT, renamed)).toBe(key);
  });

  it.each<[string, Partial<RequestContext>]>([
    ['engine', { engine: 'gemini' }],
    ['model', { model: 'other' }],
    ['context size', { contextSize: 101 }],
    ['transport code', { transport: 't2' }],
    ['output cap', { outputCap: 512 }],
  ])('differs by %s', (_, change) => {
    expect(requestKey({ ...CONTEXT, ...change }, REQUEST)).not.toBe(key);
  });

  it.each<[string, Partial<TransportRequest>]>([
    ['system instruction', { system: 'other system' }],
    ['prompt', { messages: [{ role: 'user', content: 'the prompt.' }] }],
    ['a retry turn', { messages: [...REQUEST.messages, { role: 'user', content: 'again' }] }],
    ['schema', { structuredOutput: { mode: 'schema', name: 'n', schema: { type: 'array' } } }],
    ['mode', { structuredOutput: { mode: 'json' } }],
    ['temperature', { temperature: 0.6 }],
    ['reasoning', { reasoning: 'low' }],
    ['extra parameters', { extraParams: { seed: 1 } }],
  ])('differs by %s', (_, change) => {
    expect(requestKey(CONTEXT, { ...REQUEST, ...change })).not.toBe(key);
  });
});

const dir = mkdtempSync(join(tmpdir(), 'format-matrix-reuse-'));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe('transportHash', () => {
  const put = (root: string, path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const tree = (name: string, changed?: string) => {
    const root = join(dir, name);
    for (const path of [
      'analyzer/transports/ollama-transport.ts',
      'analyzer/transports/gemini-transport.ts',
      'analyzer/ollama-settings.ts',
      'analyzer/reasoning.ts',
      'analyzer/stage2-units.ts',
    ]) {
      put(root, path, path === changed ? 'changed' : 'same');
    }
    return root;
  };

  it('follows the files that put a request on the wire, and no others', () => {
    const base = tree('a');
    expect(transportHash(tree('b', 'analyzer/stage2-units.ts'), 'local')).toBe(
      transportHash(base, 'local'),
    );
    expect(transportHash(tree('c', 'analyzer/transports/ollama-transport.ts'), 'local')).not.toBe(
      transportHash(base, 'local'),
    );
    expect(transportHash(tree('d', 'analyzer/transports/ollama-transport.ts'), 'gemini')).toBe(
      transportHash(base, 'gemini'),
    );
  });
});

const ARM: ArmRef = { passageId: 'a', arm: 'units', pass: 1, try: 1 };
const reply = (text: string): TransportResult => ({
  text,
  reasoningSeen: false,
  finish: 'stop',
  usage: { outputTokens: 7 },
  receivedBytes: text.length,
});
const saved = (text: string, over: Partial<SavedCall> = {}): SavedCall => ({
  ...ARM,
  key: requestKey(CONTEXT, REQUEST),
  shape: 'units',
  build: 'b0',
  result: reply(text),
  wallMs: 5000,
  throttleMs: 40,
  reused: false,
  ...over,
});

function session(sources: SavedCall[][], offline = false) {
  const sent: TransportRequest[] = [];
  let clock = 0;
  const inner: ChatTransport = {
    kind: 'ollama',
    model: 'm',
    send: async (req) => {
      sent.push(req);
      req.call.onThrottle?.(30, 'tpm');
      clock += 2000;
      return reply('new');
    },
  };
  const calls = new CallSession({
    engine: 'local',
    model: 'm',
    contextSize: 100,
    transport: 't1',
    outputCap: () => -1,
    build: 'b1',
    sources,
    offline,
    now: () => clock,
  });
  return { calls, sent, transport: calls.wrap(inner) };
}

describe('CallSession', () => {
  it('answers from a saved reply with its own usage and time, and calls nothing', async () => {
    const { calls, sent, transport } = session([[saved('old')]]);
    const chunks: string[] = [];
    calls.begin(ARM);

    const result = await transport.send({
      ...REQUEST,
      call: { onChunk: (c) => chunks.push(c.receivedText) },
    });
    const used = calls.end();

    expect(result).toEqual(reply('old'));
    expect(sent).toEqual([]);
    expect(chunks).toEqual(['old']);
    expect(used.requests).toEqual([{ shape: 'units', reused: true, wallMs: 5000 }]);
    expect([used.reusedMs, used.reusedThrottleMs, used.missing]).toEqual([5000, 40, []]);
    expect(used.records).toEqual([saved('old', { build: 'b0', reused: true })]);
  });

  it('gives each occurrence its own reply and makes a call for the one too many', async () => {
    const { calls, sent, transport } = session([[saved('first'), saved('second')]]);
    calls.begin(ARM);

    const texts = [];
    for (let i = 0; i < 3; i++) texts.push((await transport.send(REQUEST)).text);
    const used = calls.end();

    expect(texts).toEqual(['first', 'second', 'new']);
    expect(sent).toHaveLength(1);
    expect(used.requests.map((r) => r.reused)).toEqual([true, true, false]);
    expect(used.requests[2]).toMatchObject({ shape: 'full', wallMs: 2000 });
    expect(used.records[2]).toEqual(
      saved('new', { shape: 'full', build: 'b1', wallMs: 2000, throttleMs: 30 }),
    );
    expect(used.reusedMs).toBe(10_000);
  });

  it('passes a throttle notice on with its reason', async () => {
    const { calls, transport } = session([]);
    const notices: unknown[] = [];
    calls.begin(ARM);

    await transport.send({
      ...REQUEST,
      call: { onThrottle: (...notice) => notices.push(notice) },
    });

    expect(notices).toEqual([[30, 'tpm']]);
  });

  it('counts occurrences in one source, not across sources', async () => {
    const { calls, transport } = session([[saved('mine')], [saved('other'), saved('second')]]);
    calls.begin(ARM);

    expect((await transport.send(REQUEST)).text).toBe('mine');
    expect((await transport.send(REQUEST)).text).toBe('second');
  });

  it.each<[string, Partial<ArmRef>]>([
    ['passage', { passageId: 'b' }],
    ['format', { arm: 'full' }],
    ['pass', { pass: 2 }],
    ['try', { try: 2 }],
  ])('does not take the reply of another %s', async (_, other) => {
    const { calls, sent, transport } = session([[saved('old')]]);
    calls.begin({ ...ARM, ...other });

    expect((await transport.send(REQUEST)).text).toBe('new');
    expect(sent).toHaveLength(1);
  });

  it('never takes a reused record as a source', async () => {
    const { calls, transport } = session([[saved('copy', { reused: true })]]);
    calls.begin(ARM);

    expect((await transport.send(REQUEST)).text).toBe('new');
  });

  it('offline, lists the call it has no reply for and makes none', async () => {
    const { calls, sent, transport } = session([[]], true);
    calls.begin(ARM);

    await expect(callShape.run('units', () => transport.send(REQUEST))).rejects.toBeInstanceOf(
      MissingCallError,
    );
    const used = calls.end();

    expect(sent).toEqual([]);
    expect(used.missing).toEqual([{ ...ARM, shape: 'units', key: requestKey(CONTEXT, REQUEST) }]);
    expect(transport.prepare).toBeUndefined();
  });
});

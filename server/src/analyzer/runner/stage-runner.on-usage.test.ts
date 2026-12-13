import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { StageRunner } from './stage-runner.js';
import { OLLAMA_RETRY_POLICY } from './retry-policy.js';
import { AnalyzerTruncatedError } from '../errors.js';
import type { ChatTransport, TransportRequest, TransportResult } from './transport.js';

const hoisted = vi.hoisted(() => ({ dirName: `castwright-2366-onusage-${process.pid}-${Date.now()}` }));
vi.mock('../../handoff/protocol.js', async (orig) => {
  const actual = await orig<typeof import('../../handoff/protocol.js')>();
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const dir = join(tmpdir(), hoisted.dirName);
  await mkdir(dir, { recursive: true });
  return {
    ...actual,
    writeInbox: async (m: string, k: string, body: string) => { const p = join(dir, `${m}-${k}.inbox.md`); await writeFile(p, body); return p; },
    outboxPath: (m: string, k: string) => join(dir, `${m}-${k}.json`),
    errorPath: (m: string, k: string) => join(dir, `${m}-${k}.errors.json`),
    rawAttemptPath: (m: string, k: string, a: number) => join(dir, `${m}-${k}.attempt${a}.raw.txt`),
  };
});

class ScriptedTransport implements ChatTransport {
  readonly kind = 'ollama' as const;
  readonly model = 'q:4b';
  n = 0;
  constructor(private readonly results: Array<Partial<TransportResult>>) {}
  async send(_req: TransportRequest): Promise<TransportResult> {
    const r = this.results[this.n++] ?? {};
    return { text: '', reasoningSeen: false, finish: 'stop', receivedBytes: 0, ...r };
  }
}
const schema = z.object({ ok: z.literal(true) });
const runnerWith = (t: ScriptedTransport) =>
  new StageRunner({
    transport: t,
    policy: OLLAMA_RETRY_POLICY,
    settings: () => ({ structuredOutput: 'json', maxOutputTokens: undefined, reasoning: 'high' }),
    adaptSchema: (s) => ({ schema: s, dropped: [] }),
  });
const stageSpec = { manuscriptId: 'm1', key: '1-ch1' as const, skillName: 'whole_book_stage1' as const, promptMd: 'p', grammarSchema: schema, validationSchema: schema } as const;

describe('StageCall.onUsage (#2366)', () => {
  it('fires once per transport call: a failed validation then a pass fires twice, each with its own usage', async () => {
    const u1 = { inputTokens: 10, outputTokens: 3 };
    const u2 = { inputTokens: 12, outputTokens: 4 };
    const t = new ScriptedTransport([{ text: 'not json', usage: u1 }, { text: '{"ok":true}', usage: u2 }]);
    const onUsage = vi.fn();
    await runnerWith(t).runStage(stageSpec, { onUsage });
    expect(onUsage).toHaveBeenCalledTimes(2);
    expect(onUsage.mock.calls[0][0]).toEqual({ usage: u1, kind: 'ollama', model: 'q:4b', reasoningLevel: 'high' });
    expect(onUsage.mock.calls[1][0]).toEqual({ usage: u2, kind: 'ollama', model: 'q:4b', reasoningLevel: 'high' });
  });

  it('a result without usage reports usage undefined', async () => {
    const t = new ScriptedTransport([{ text: '{"ok":true}' }]);
    const onUsage = vi.fn();
    await runnerWith(t).runStage(stageSpec, { onUsage });
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0][0].usage).toBeUndefined();
  });

  it('a length result fires once, before mapFinish throws AnalyzerTruncatedError', async () => {
    const usage = { inputTokens: 5, outputTokens: 9 };
    const t = new ScriptedTransport([{ text: '{"ok', finish: 'length', finishReason: 'length', receivedBytes: 4, usage }]);
    const onUsage = vi.fn((_r: { usage: unknown }) => undefined);
    await expect(runnerWith(t).runStage(stageSpec, { onUsage })).rejects.toBeInstanceOf(AnalyzerTruncatedError);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0][0].usage).toEqual(usage);
  });

  it('a StageCall without onUsage behaves as before', async () => {
    const t = new ScriptedTransport([{ text: '{"ok":true}' }]);
    await expect(runnerWith(t).runStage(stageSpec, {})).resolves.toEqual({ ok: true });
  });
});

/* #2366 (plan 298 task 6) — what the units call hands the stage runner. */

import { describe, it, expect, vi } from 'vitest';
import { TransportAnalyzer } from './transport-analyzer.js';
import type { StageRunner } from './stage-runner.js';
import { stage2UnitsGrammarSchema, stage2UnitsSchema } from '../../handoff/schemas.js';
import type { StageCall } from '../types.js';

const REPLY = { u: [[1, 'Leave', 'oduvan']] };

async function unitsSpec(call: StageCall) {
  const runStage = vi.fn().mockResolvedValue(REPLY);
  const analyzer = new TransportAnalyzer({ runStage } as unknown as StageRunner);
  const out = await analyzer.runStage2ChapterUnits('m', 3, '# units', call);
  expect(out).toBe(REPLY);
  expect(runStage).toHaveBeenCalledTimes(1);
  expect(runStage.mock.calls[0][1]).toBe(call);
  return runStage.mock.calls[0][0];
}

describe('TransportAnalyzer.runStage2ChapterUnits', () => {
  it('sends the units skill, the loose grammar, the strict validation schema and the c2 key', async () => {
    const spec = await unitsSpec({});
    expect(spec.manuscriptId).toBe('m');
    expect(spec.promptMd).toBe('# units');
    expect(spec.skillName).toBe('per_chapter_stage2_units');
    expect(spec.grammarSchema).toBe(stage2UnitsGrammarSchema);
    expect(spec.validationSchema).toBe(stage2UnitsSchema);
    expect(spec.key).toBe('c2-ch3');
  });

  it('numbers the key from stage2CallSeq', async () => {
    expect((await unitsSpec({ stage2CallSeq: 2 })).key).toBe('c2-ch3-c2');
  });
});

/* #2366 (plan 298 task 11) - the shadow control call (fullB) keys under f2. */
describe('TransportAnalyzer.runStage2Chapter control key', () => {
  async function fullSpec(call: StageCall) {
    const runStage = vi.fn().mockResolvedValue({ sentences: [] });
    const analyzer = new TransportAnalyzer({ runStage } as unknown as StageRunner);
    await analyzer.runStage2Chapter('m', 3, '# full', call);
    expect(runStage).toHaveBeenCalledTimes(1);
    expect(runStage.mock.calls[0][1]).toBe(call);
    return runStage.mock.calls[0][0];
  }

  it('sends f2-ch{n}[-c{seq}] when stage2Control is set', async () => {
    expect((await fullSpec({ stage2Control: true })).key).toBe('f2-ch3');
    expect((await fullSpec({ stage2Control: true, stage2CallSeq: 2 })).key).toBe('f2-ch3-c2');
  });

  it('sends the existing full-text key without it', async () => {
    expect((await fullSpec({})).key).toBe('2-ch3');
    expect((await fullSpec({ stage2CallSeq: 2 })).key).toBe('2-ch3-c2');
  });
});

/* #5940 - an echoed /no_think or /think never leaves the analyzer layer. */
describe('TransportAnalyzer.runStage2Chapter reasoning-control tokens (#5940)', () => {
  const sent = (id: number, text: string) => ({ id, chapterId: 1, characterId: 'narrator', text });
  async function run(sentences: ReturnType<typeof sent>[], call: StageCall) {
    const reply = { sentences };
    const runStage = vi.fn().mockResolvedValue(reply);
    const analyzer = new TransportAnalyzer({ runStage } as unknown as StageRunner);
    const out = await analyzer.runStage2Chapter('m', 1, '# full', call);
    return { out, reply };
  }

  it('drops a trailing standalone /no_think sentence', async () => {
    const { out } = await run([sent(1, 'He left.'), sent(2, '/no_think')], { inputBody: 'He left.' });
    expect(out.sentences).toEqual([sent(1, 'He left.')]);
  });

  it('returns the same object for a clean reply', async () => {
    const { out, reply } = await run([sent(1, 'He left.')], { inputBody: 'He left.' });
    expect(out).toBe(reply);
  });

  it('keeps a standalone token that is in the source body', async () => {
    const { out } = await run([sent(1, 'He typed'), sent(2, '/no_think')], { inputBody: 'He typed /no_think' });
    expect(out.sentences).toHaveLength(2);
  });

  it('still strips when inputBody is undefined', async () => {
    const { out } = await run([sent(1, 'He left.'), sent(2, '/think')], {});
    expect(out.sentences).toEqual([sent(1, 'He left.')]);
  });

  it('drops a mid-list token and renumbers ids 1..N', async () => {
    const { out } = await run([sent(1, 'A.'), sent(2, '/no_think'), sent(3, 'B.')], { inputBody: 'A. B.' });
    expect(out.sentences.map((s) => [s.id, s.text])).toEqual([[1, 'A.'], [2, 'B.']]);
  });

  it('trims a glued trailing token from the last sentence', async () => {
    const { out } = await run([sent(1, 'He left. /no_think')], { inputBody: 'He left.' });
    expect(out.sentences).toEqual([sent(1, 'He left.')]);
  });
});

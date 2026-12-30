import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GROUPS, KNOBS, allKnobs, getKnob, knobByEnv, knobsInGroup } from './registry.js';
import { coerceAndValidate, configValue } from './resolver.js';
import { parseEndpointModelId } from '../analyzer/model-id.js';

describe('config registry', () => {
  it('declares the twelve groups', () => {
    expect(GROUPS.map((g) => g.id)).toEqual([
      'analyzer-sampling',
      'analyzer-chunking',
      'analyzer-prompts',
      'analyzer-models',
      'tts-engine',
      'tts-batching',
      'qa-gates',
      'audio-loudness',
      'gpu-lifecycle',
      'rate-limits',
      'lan-access',
      'analyzer-structure',
    ]);
  });

  it('the five Qwen batching knobs are live (read per render, #4238)', () => {
    for (const key of ['tts.batch.size', 'tts.batch.tokenBudget', 'tts.batch.size17b', 'tts.batch.tokenBudget17b', 'tts.batch.bucket']) {
      expect(getKnob(key)?.apply, key).toBe('live');
    }
  });

  it('every knob has a unique key and a registered group', () => {
    const keys = new Set<string>();
    const groupIds = new Set(GROUPS.map((g) => g.id));
    for (const k of allKnobs()) {
      expect(keys.has(k.key), `dup key ${k.key}`).toBe(false);
      keys.add(k.key);
      expect(groupIds.has(k.group), `knob ${k.key} → unknown group ${k.group}`).toBe(true);
    }
  });

  it('every non-prompt knob has a unique env name', () => {
    const envs = new Set<string>();
    for (const k of allKnobs()) {
      if (k.isPrompt) continue;
      expect(envs.has(k.env), `dup env ${k.env}`).toBe(false);
      envs.add(k.env);
    }
  });

  it('getKnob resolves by key', () => {
    expect(getKnob('analyzer.stage2.minCoverage')?.env).toBe('STAGE2_MIN_COVERAGE');
  });

  it('knobByEnv resolves by env name (and misses cleanly)', () => {
    expect(knobByEnv('STAGE2_MIN_COVERAGE')?.key).toBe('analyzer.stage2.minCoverage');
    expect(knobByEnv('NOT_A_REAL_ENV')).toBeUndefined();
  });

  it('ships the two structured-output enum knobs: Ollama defaults to schema, Gemini to auto (#3084 PR 3b, #6658)', () => {
    expect(knobByEnv('ANALYZER_OLLAMA_STRUCTURED_OUTPUT')).toMatchObject({
      key: 'analyzer.ollama.structuredOutput',
      group: 'analyzer-sampling',
      type: 'enum',
      options: ['schema', 'json', 'off'],
      default: 'schema',
      apply: 'live',
    });
    expect(knobByEnv('ANALYZER_GEMINI_STRUCTURED_OUTPUT')).toMatchObject({
      key: 'analyzer.gemini.structuredOutput',
      group: 'analyzer-sampling',
      type: 'enum',
      options: ['auto', 'schema', 'json', 'off'],
      default: 'auto',
      apply: 'live',
    });
  });

  it('registers the stage-2 output shape knob, offering full, shadow and compact, default compact (#2366)', () => {
    expect(getKnob('analyzer.stage2.outputShape')).toMatchObject({
      env: 'STAGE2_OUTPUT_SHAPE',
      group: 'analyzer-chunking',
      label: 'Stage-2 output shape',
      type: 'enum',
      options: ['full', 'shadow', 'compact'],
      default: 'compact',
      apply: 'live',
      risk: 'medium',
    });
  });

  it('analyzer.engine is not a registered knob (the engine is a saved account setting)', () => {
    expect(getKnob('analyzer.engine')).toBeUndefined();
    expect(knobByEnv('ANALYZER')).toBeUndefined();
  });

  it('the ACCELERATOR knob is a rebuild-on-change enum (auto/nvidia/amd/cpu)', () => {
    const k = knobByEnv('ACCELERATOR');
    expect(k?.key).toBe('tts.accelerator');
    expect(k?.apply).toBe('rebuild');
    expect(k?.type).toBe('enum');
    expect(k?.options).toEqual(['auto', 'nvidia', 'amd', 'cpu']);
    expect(k?.default).toBe('auto');
  });

  it('knobsInGroup returns a populated group and empty for unknown', () => {
    expect(knobsInGroup('qa-gates').length).toBeGreaterThan(0);
    expect(knobsInGroup('does-not-exist')).toEqual([]);
  });

  it('prompt knobs carry isPrompt and empty env; every non-prompt knob has a non-empty env', () => {
    for (const k of allKnobs()) {
      if (k.isPrompt) { expect(k.env).toBe(''); }
      else { expect(k.env.length).toBeGreaterThan(0); }
    }
  });

  it('registers the lan-access group', () => {
    const g = GROUPS.find((x) => x.id === 'lan-access');
    expect(g).toBeDefined();
    expect(g!.collapsedByDefault).toBe(false);
  });

  it('registers the device-token TTL knob with a 365-day default and a 400-day ceiling', () => {
    const k = KNOBS.find((x) => x.key === 'lan.deviceTokenTtlDays');
    expect(k).toMatchObject({
      env: 'LAN_DEVICE_TTL_DAYS',
      group: 'lan-access',
      type: 'integer',
      default: 365,
      min: 1,
      max: 400,
      apply: 'live',
    });
  });

  // The spec's Testing §Server item 2 requires the ceiling to REJECT, not just
  // to be present. `coerceAndValidate` is already imported at :3.
  it('rejects a TTL above the 400-day ceiling', () => {
    const k = KNOBS.find((x) => x.key === 'lan.deviceTokenTtlDays')!;
    expect(coerceAndValidate(k, '401').ok).toBe(false);
    expect(coerceAndValidate(k, '400').ok).toBe(true);
    expect(coerceAndValidate(k, '0').ok).toBe(false);
  });

  it('qa.speaker settings registers three qa-gates keys with correct apply modes', () => {
    const byKey = Object.fromEntries(KNOBS.map((e) => [e.key, e]));
    expect(byKey['qa.speaker.enabled']).toMatchObject({ group: 'qa-gates', apply: 'live', default: false });
    expect(byKey['qa.speaker.device']).toMatchObject({ apply: 'restart-sidecar', default: 'cpu' });
    expect(byKey['qa.speaker.autoRepair']).toMatchObject({ apply: 'live', default: false });
  });

  it('registers the three Qwen codec-placement knobs with cpu/300/25 defaults', () => {
    const device = getKnob('tts.qwen.codecDevice');
    const chunkSize = getKnob('tts.qwen.codecChunkSize');
    const leftContext = getKnob('tts.qwen.codecLeftContextSize');
    expect(device?.env).toBe('QWEN_CODEC_DEVICE');
    expect(device?.default).toBe('cpu');
    expect(chunkSize?.env).toBe('QWEN_CODEC_CHUNK_SIZE');
    expect(chunkSize?.default).toBe(300);
    expect(leftContext?.env).toBe('QWEN_CODEC_LEFT_CONTEXT_SIZE');
    expect(leftContext?.default).toBe(25);
    [device, chunkSize, leftContext].forEach((k) => {
      expect(k?.group).toBe('tts-engine');
      expect(k?.apply).toBe('restart-sidecar');
      expect(k?.risk).toBe('high');
    });
  });

  it('tts.qwen.degenGuard registers a default-on boolean guard toggle mapped to QWEN_DEGEN_GUARD', () => {
    const k = getKnob('tts.qwen.degenGuard');
    expect(k).toBeDefined();
    expect(k?.env).toBe('QWEN_DEGEN_GUARD');
    expect(k?.type).toBe('boolean');
    expect(k?.default).toBe(true);
    expect(k?.group).toBe('tts-engine');
    expect(k?.apply).toBe('restart-sidecar');
  });

  it('tts.coqui.degenGuard (#2026) registers a default-on boolean guard toggle mapped to COQUI_DEGEN_GUARD', () => {
    const k = getKnob('tts.coqui.degenGuard');
    expect(k).toBeDefined();
    expect(k?.env).toBe('COQUI_DEGEN_GUARD');
    expect(k?.type).toBe('boolean');
    expect(k?.default).toBe(true);
    expect(k?.group).toBe('tts-engine');
    expect(k?.apply).toBe('restart-sidecar');
    expect(k?.risk).toBe('medium');
  });

  it('tts.preload.kokoro defaults to false (fs-60 — non-English books are no longer forced onto a single engine, so an always-hot English-only engine is a less universally good default)', () => {
    const k = getKnob('tts.preload.kokoro');
    expect(k).toBeDefined();
    expect(k?.env).toBe('PRELOAD_KOKORO');
    expect(k?.default).toBe(false);
  });

  it('the retired GPU token-budget knobs are gone (replaced by gpu.reserveMb — capacity-aware placement retires the weighted GPU semaphore)', () => {
    const retiredKeys = [
      'gpu.concurrency',
      'gpu.vramBudget',
      'gpu.weight.kokoro',
      'gpu.weight.qwen',
      'gpu.weight.coqui',
      'gpu.weight.analyzer',
      'gpu.weight.asr',
      'gpu.weight.spk',
      'gpu.safeCoexistMb',
    ];
    const retiredEnvs = [
      'GPU_CONCURRENCY',
      'GPU_VRAM_BUDGET',
      'GPU_WEIGHT_KOKORO',
      'GPU_WEIGHT_QWEN',
      'GPU_WEIGHT_COQUI',
      'GPU_WEIGHT_ANALYZER',
      'GPU_WEIGHT_ASR',
      'GPU_WEIGHT_SPK',
      'GPU_SAFE_COEXIST_MB',
    ];
    for (const key of retiredKeys) {
      expect(getKnob(key), `${key} should have been removed from the registry`).toBeUndefined();
    }
    for (const env of retiredEnvs) {
      expect(knobByEnv(env), `${env} should have been removed from the registry`).toBeUndefined();
    }
  });

  /* Independent review of PR #2205, finding F6: coerceAndValidate's switch
     returns early for 'boolean' | 'integer' | 'number' | 'enum' — a knob of
     one of those types that also declared `pattern` would have it silently
     ignored (never reached, never enforced) rather than rejected as a
     registry-authoring mistake. `pattern` is only ever consulted in the
     'string'/'device' default case. */
  it('pattern is only declared on string/device/analyzer-engine knobs — coerceAndValidate never checks it for any other type', () => {
    for (const k of allKnobs()) {
      if (!k.pattern) continue;
      expect(
        ['string', 'device', 'analyzer-engine'],
        `knob ${k.key} declares a pattern but has type "${k.type}" — coerceAndValidate's ` +
          `${k.type} case returns before ever consulting knob.pattern, so it silently does nothing`,
      ).toContain(k.type);
    }
  });

  /* Same finding (F6) — a knob's own shipped `default` must itself satisfy
     the knob's own validation (pattern/options/min/max), or GET /api/config's
     resolveAll() would serve an "effective" value that PUT would refuse to
     accept back. */
  it("every knob's own default satisfies its own pattern/options/min/max", () => {
    for (const k of allKnobs()) {
      if (k.isPrompt) continue;
      const r = coerceAndValidate(k, k.default);
      expect(r.ok, `knob ${k.key}'s default ${JSON.stringify(k.default)} fails its own validation: ${r.error}`).toBe(true);
    }
  });

  it('registers gpu.reserveMb — the VRAM safety cushion replacing the deleted budget knobs', () => {
    const k = getKnob('gpu.reserveMb');
    expect(k).toBeDefined();
    expect(k?.env).toBe('GPU_RESERVE_MB');
    expect(k?.group).toBe('gpu-lifecycle');
    expect(k?.type).toBe('integer');
    expect(k?.default).toBe(500);
    // restart-sidecar, not live: the sidecar (its primary consumer) reads
    // GPU_RESERVE_MB from the environment at process start.
    expect(k?.apply).toBe('restart-sidecar');
  });
});

/* #3084 P30 — the analyzer fallback target, the first 'analyzer-engine' knob (P10). */
describe('analyzer.fallback.target', () => {
  const knob = () => getKnob('analyzer.fallback.target')!;

  it('is an analyzer-engine knob in analyzer-models offering off, local and gemini, default gemini, env ANALYZER_FALLBACK_TARGET', () => {
    expect(knob()).toMatchObject({
      type: 'analyzer-engine',
      group: 'analyzer-models',
      label: 'Analyzer fallback',
      options: ['off', 'local', 'gemini'],
      default: 'gemini',
      env: 'ANALYZER_FALLBACK_TARGET',
      apply: 'live',
    });
  });

  it.each(['off', 'local', 'gemini', ' gemini ', 'openai:lab::qwen3-30b', 'openai:my-box-2::meta-llama/llama-3.1-8b:free'])('accepts %j', (v) => {
    expect(coerceAndValidate(knob(), v)).toEqual({ ok: true, value: v.trim() });
  });

  it.each(['', 'Off', 'none', 'cloud', 'openai', 'openai:lab:qwen3', 'openai:lab::', 'openai:Lab::qwen3', 'openai:latest', 'qwen3.5:9b', 'gemini-3.5-flash-lite', `openai:${'a'.repeat(41)}::m`])(
    'rejects %j',
    (v) => {
      expect(coerceAndValidate(knob(), v).ok).toBe(false);
    },
  );

  it('accepts no endpoint-shaped id that parseEndpointModelId rejects', () => {
    for (const id of ['openai:latest', 'openai:Lab::qwen3', 'openai:lab_1::qwen3', 'openai:::qwen3', 'openai:lab:qwen3', 'openai']) {
      expect(parseEndpointModelId(id), id).toBeNull();
      expect(coerceAndValidate(knob(), id).ok, id).toBe(false);
    }
  });
});

/* #3084 W4 (spec §10) — persona generation's engine is a model-id-style selection. */
describe('analyzer.personaGeneration.engine', () => {
  const knob = () => getKnob('analyzer.personaGeneration.engine')!;
  const CASES = JSON.parse(
    readFileSync(fileURLToPath(new URL('../analyzer/__fixtures__/model-id-cases.json', import.meta.url)), 'utf8'),
  ) as Array<{ id: string; engine: string; endpointId?: string; model?: string }>;
  afterEach(() => {
    delete process.env.PERSONA_GEN_ENGINE;
  });

  it('is an analyzer-engine knob offering auto, local and gemini, default auto, env PERSONA_GEN_ENGINE', () => {
    expect(knob().type).toBe('analyzer-engine');
    expect(knob().options).toEqual(['auto', 'local', 'gemini']);
    expect(knob().default).toBe('auto');
    expect(knob().formerDefaults).toEqual(['gemini']);
    expect(knob().env).toBe('PERSONA_GEN_ENGINE');
    expect(knob().apply).toBe('live');
  });

  it.each(['auto', 'local', 'gemini', ' local ', 'openai:lab::qwen3-30b', 'openai:my-box-2::meta-llama/llama-3.1-8b:free'])(
    'accepts %j',
    (v) => {
      expect(coerceAndValidate(knob(), v)).toEqual({ ok: true, value: v.trim() });
    },
  );

  it.each([
    '',
    'Local',
    'GEMINI',
    'openai',
    'openai:lab:qwen3',
    'openai:lab::',
    'openai:Lab::qwen3',
    'openai:latest',
    'qwen3.5:9b',
    'gemini-3.1-flash-lite',
    `openai:${'a'.repeat(41)}::m`,
  ])('rejects %j', (v) => {
    expect(coerceAndValidate(knob(), v).ok).toBe(false);
  });

  it("accepts no id that parseEndpointModelId rejects, including the table's endpoint-shaped negatives", () => {
    const endpointShaped = CASES.filter((c) => c.id.startsWith('openai'));
    const negatives = endpointShaped.filter((c) => c.engine !== 'openai');
    expect(negatives.map((c) => c.id)).toEqual(
      expect.arrayContaining(['openai:latest', 'openai:Lab::qwen3', 'openai:lab_1::qwen3', 'openai:::qwen3', 'openai:lab:qwen3', 'openai']),
    );
    for (const c of negatives) {
      expect(parseEndpointModelId(c.id), c.id).toBeNull();
      expect(coerceAndValidate(knob(), c.id).ok, c.id).toBe(false);
    }
    /* The knob is deliberately STRICTER than the parser (non-empty model, endpoint id ≤ 40), never looser. */
    for (const c of endpointShaped) {
      if (coerceAndValidate(knob(), c.id).ok) expect(parseEndpointModelId(c.id), c.id).not.toBeNull();
    }
    for (const c of endpointShaped.filter((e) => e.engine === 'openai' && e.model !== '' && (e.endpointId ?? '').length <= 40)) {
      expect(coerceAndValidate(knob(), c.id).ok, c.id).toBe(true);
    }
  });

  it('PERSONA_GEN_ENGINE=local and =gemini still resolve (existing .env files keep working)', () => {
    for (const v of ['local', 'gemini']) {
      process.env.PERSONA_GEN_ENGINE = v;
      expect(configValue<string>('analyzer.personaGeneration.engine')).toBe(v);
    }
  });
});

/* #5127 (plan 301 Task 8) — the three analysis-model help texts state the precedence the resolvers apply. */
describe('analysis model precedence help text', () => {
  it('analyzer.ollama.model no longer calls itself a last resort and names the tagless-name rule', () => {
    const help = getKnob('analyzer.ollama.model')!.help;
    expect(help).not.toContain('last-resort');
    expect(help).toContain('llama2:latest');
  });

  it('analyzer.fallback.target no longer says the saved Ollama model always wins', () => {
    expect(getKnob('analyzer.fallback.target')!.help).not.toContain('the saved Ollama model;');
  });

  it('analyzer.gemini.model says a Gemini model chosen in the picker applies', () => {
    expect(getKnob('analyzer.gemini.model')!.help).toContain('chosen in the picker');
  });

  it('analyzer.ollama.numCtx help names the 32768 floor and the output-aware cap for a fallback target', () => {
    const help = getKnob('analyzer.ollama.numCtx')!.help;
    expect(help).toContain('below 32768');
    expect(help).toContain('(context - 4000) / 4 x 2');
    expect(help).toContain('6192 at 16384');
  });
});

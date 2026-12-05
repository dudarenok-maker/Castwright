import { describe, it, expect } from 'vitest';
import {
  engineForModelId,
  buildLocalModelOptions,
  buildModelOptionGroups,
  localRunModelIds,
  isOllamaModelResident,
  runModelsAllResident,
  MODEL_OPTION_GROUPS,
  MODEL_OPTIONS,
  effectiveAnalysisModel,
  displayRunModel,
  optionsIncludeModel,
  automaticOptionLabel,
} from './models';
import { FRONTEND_ACCOUNT_DEFAULTS, FALLBACK_ANALYSIS_MODEL } from './account-defaults';

describe('engineForModelId', () => {
  it('classifies a tag with a colon as local', () => {
    expect(engineForModelId('qwen3.5:4b')).toBe('local');
    expect(engineForModelId('gemma-4-E4B-it-GGUF:UD-Q4_K_XL')).toBe('local');
  });
  it('classifies a colonless id as gemini', () => {
    expect(engineForModelId('gemma-4-31b-it')).toBe('gemini');
  });
});

describe('Part 5 — fresh-user default coherence (Blocker-1 coupling)', () => {
  it('a fresh user has no chosen model, the local engine, and a local fallback id', () => {
    expect(FRONTEND_ACCOUNT_DEFAULTS.defaultAnalysisModel).toBeNull();
    expect(FRONTEND_ACCOUNT_DEFAULTS.analysisEngine).toBe('local');
    expect(FALLBACK_ANALYSIS_MODEL).toContain(':');
    expect(engineForModelId(FALLBACK_ANALYSIS_MODEL)).toBe('local');
  });
});

describe('curated Gemini catalog', () => {
  /* Ids derive to the gemini dispatch path from their (colonless) shape too —
     so a per-request override with either id routes to Gemini, not Ollama. */
  it.each(['gemini-3.5-flash-lite', 'gemini-3.6-flash'])(
    'offers %s as a selectable gemini option',
    (id) => {
      const opt = MODEL_OPTIONS.find((m) => m.id === id);
      expect(opt).toBeDefined();
      expect(opt?.engine).toBe('gemini');
      expect(engineForModelId(id)).toBe('gemini');
    },
  );
});

describe('buildLocalModelOptions', () => {
  const curated = MODEL_OPTIONS.filter((m) => m.engine === 'local');
  it('keeps the curated label/hint for a matching live tag', () => {
    const opts = buildLocalModelOptions([{ name: 'qwen3.5:4b' }], curated);
    const q = opts.find((o) => o.id === 'qwen3.5:4b');
    expect(q?.label).toBe('Qwen3.5 4B (local)');
  });
  it('appends an uncurated live tag as a bare option', () => {
    /* A genuinely-uncurated tag (a custom local model not in MODEL_OPTIONS). */
    const opts = buildLocalModelOptions([{ name: 'gemma4-e4b-8gb:latest' }], curated);
    const g = opts.find((o) => o.id === 'gemma4-e4b-8gb:latest');
    expect(g).toEqual({
      id: 'gemma4-e4b-8gb:latest',
      label: 'gemma4-e4b-8gb:latest',
      engine: 'local',
    });
  });
  it('is installed-only: omits curated entries that are not in the live list', () => {
    /* Offline / nothing pulled → empty local list (the Gemini group keeps the
       picker non-blank). Reversal of the old curated-always union (plan 221
       invariant 1) so the dropdown only lists runnable models. */
    expect(buildLocalModelOptions([], curated)).toEqual([]);
    /* Only the installed curated tag shows; the other curated locals are omitted. */
    const opts = buildLocalModelOptions([{ name: 'qwen3.5:4b' }], curated);
    expect(opts.map((o) => o.id)).toEqual(['qwen3.5:4b']);
  });
  it('does not duplicate a curated tag that is also live', () => {
    const opts = buildLocalModelOptions([{ name: 'qwen3.5:4b' }, { name: 'qwen3.5:4b' }], curated);
    expect(opts.filter((o) => o.id === 'qwen3.5:4b')).toHaveLength(1);
  });
});

describe('run-model residency helpers (analysing-view warm targets)', () => {
  it('localRunModelIds keeps only the local (colon-tagged) ids', () => {
    expect(localRunModelIds(['gemma4-e4b-8gb:latest', 'gemini-3.1-flash-lite'])).toEqual([
      'gemma4-e4b-8gb:latest',
    ]);
  });
  it('isOllamaModelResident matches exact tag and tolerates bare ⇄ :latest', () => {
    expect(isOllamaModelResident('gemma4-e4b-8gb:latest', ['gemma4-e4b-8gb:latest'])).toBe(true);
    expect(isOllamaModelResident('gemma4-e4b-8gb', ['gemma4-e4b-8gb:latest'])).toBe(true);
    expect(isOllamaModelResident('qwen3.5:4b', ['gemma4-e4b-8gb:latest'])).toBe(false);
  });
  /* #5127, plan 301 Task 5 — the form the server resolves a tagless Ollama name to. */
  it('reads a :latest name as a local model that is resident under that name', () => {
    expect(engineForModelId('llama2:latest')).toBe('local');
    expect(isOllamaModelResident('llama2:latest', ['llama2:latest'])).toBe(true);
  });
  it('runModelsAllResident keys off the RUN model, not the configured default', () => {
    /* Run executes on gemma; only gemma is resident (qwen default is NOT). The
       analysing view must read this as ready/warm — the #3/#4 fix. */
    expect(runModelsAllResident(['gemma4-e4b-8gb:latest'], ['gemma4-e4b-8gb:latest'])).toBe(true);
    /* Default qwen resident but the run is gemma → NOT ready (don't false-green). */
    expect(runModelsAllResident(['gemma4-e4b-8gb:latest'], ['qwen3.5:4b'])).toBe(false);
    /* Pure-cloud run → no local models → false here (engine check makes it ready). */
    expect(runModelsAllResident(['gemini-3.1-flash-lite'], [])).toBe(false);
  });
});

describe('buildModelOptionGroups', () => {
  it('returns a gemini group FIRST + a local group from the supplied local options', () => {
    const groups = buildModelOptionGroups([
      { id: 'qwen3.5:4b', label: 'Qwen3.5 4B (local)', engine: 'local' },
    ]);
    expect(groups[0].engine).toBe('gemini');
    expect(groups.find((g) => g.engine === 'gemini')?.models.length).toBeGreaterThan(0);
    expect(groups.find((g) => g.engine === 'local')?.models).toHaveLength(1);
  });
});

describe('MODEL_OPTION_GROUPS (back-compat const)', () => {
  it('still exports a static groups array built from the curated locals', () => {
    expect(MODEL_OPTION_GROUPS[0].engine).toBe('gemini');
    expect(MODEL_OPTION_GROUPS.find((g) => g.engine === 'local')?.models.length).toBeGreaterThan(0);
  });
});

describe('effectiveAnalysisModel — the saved default in effect (#5127)', () => {
  it('is the chosen model when there is one', () => {
    expect(
      effectiveAnalysisModel({ defaultAnalysisModel: 'chosen:tag', automaticAnalysisModel: 'auto:tag' }),
    ).toBe('chosen:tag');
  });
  it.each([null, ''])('is the automatic model when the chosen one is %j', (chosen) => {
    expect(
      effectiveAnalysisModel({ defaultAnalysisModel: chosen, automaticAnalysisModel: 'auto:tag' }),
    ).toBe('auto:tag');
  });
  it.each([undefined, ''])('is the fallback when nothing is chosen and the automatic model is %j', (auto) => {
    expect(effectiveAnalysisModel({ defaultAnalysisModel: null, automaticAnalysisModel: auto })).toBe(
      FALLBACK_ANALYSIS_MODEL,
    );
  });
});

describe('displayRunModel — the model a run will most likely use (#5127)', () => {
  const account = { defaultAnalysisModel: 'chosen:tag', automaticAnalysisModel: 'auto:tag' };
  it('is the selected model when there is one', () => {
    expect(displayRunModel('picked:tag', account)).toBe('picked:tag');
  });
  it.each([null, undefined, ''])('is the saved default in effect when the selection is %j', (selected) => {
    expect(displayRunModel(selected, account)).toBe('chosen:tag');
    expect(displayRunModel(selected, { ...account, defaultAnalysisModel: null })).toBe('auto:tag');
    expect(displayRunModel(selected, { defaultAnalysisModel: null })).toBe(FALLBACK_ANALYSIS_MODEL);
  });
});

describe('optionsIncludeModel (#5127)', () => {
  const groups = buildModelOptionGroups([{ id: 'live:tag', label: 'Live', hint: '', engine: 'local' }]);
  it('is true when any group lists the id', () => {
    expect(optionsIncludeModel(groups, 'live:tag')).toBe(true);
    expect(optionsIncludeModel(groups, groups[0].models[0].id)).toBe(true);
  });
  it('is false for an id no group lists', () => {
    expect(optionsIncludeModel(groups, 'other:tag')).toBe(false);
    expect(optionsIncludeModel([], 'live:tag')).toBe(false);
  });
});

describe('automaticOptionLabel (#5127)', () => {
  it('names the automatic model for local when the engine matches the saved one', () => {
    const account = { analysisEngine: 'local' as const, automaticAnalysisModel: 'some:tag' };
    expect(automaticOptionLabel('local', account, null)).toBe('Automatic (some:tag)');
  });

  it('uses the model label for gemini', () => {
    const account = {
      analysisEngine: 'gemini' as const,
      automaticAnalysisModel: 'gemini-3.5-flash-lite',
    };
    const label = MODEL_OPTIONS.filter((m) => m.id === 'gemini-3.5-flash-lite')[0].label;
    expect(automaticOptionLabel('gemini', account, null)).toBe(`Automatic (${label})`);
  });

  it('reads plain Automatic when the engine differs from the saved one', () => {
    const account = { analysisEngine: 'local' as const, automaticAnalysisModel: 'some:tag' };
    expect(automaticOptionLabel('gemini', account, null)).toBe('Automatic');
  });

  it('reads plain Automatic when the server reported no automatic model', () => {
    expect(automaticOptionLabel('local', { analysisEngine: 'local' }, null)).toBe('Automatic');
  });

  it('offers nothing for the openai engine', () => {
    const account = { analysisEngine: 'openai' as const, automaticAnalysisModel: 'some:tag' };
    expect(automaticOptionLabel('openai', account, null)).toBeNull();
  });
});

/* config-slice.test.ts — covers fetchConfig hydration, saveOverride
   round-trip, and the selectRestartPending selector. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import {
  configSlice,
  fetchConfig,
  saveOverride,
  resetKnob,
  resetGroup,
  resetAllConfig,
  selectRestartPending,
  selectRestartServerPending,
} from './config-slice';
import type { ConfigGroup, KnobDescriptor, ConfigValues } from '../lib/types';

vi.mock('../lib/api', () => ({
  api: {
    getConfig: vi.fn(),
    putConfig: vi.fn(),
    resetConfig: vi.fn(),
    putPrompt: vi.fn(),
    resetPrompt: vi.fn(),
    restartSidecar: vi.fn(),
    cleanupEnvKnobs: vi.fn(),
    getUserSettings: vi.fn(),
    getAnalyzerModels: vi.fn(),
  },
}));

import { api } from '../lib/api';
import { accountSlice } from './account-slice';
import { uiSlice } from './ui-slice';
import type { UserSettings } from '../lib/types';

/* #2270 — a real registry key standing in for the retired UI-only numeric
   fiction this fixture used to use (this fixture is otherwise
   self-contained and unconnected to the real registry — see
   api.config.test.ts for the tests that actually exercise mock/registry
   parity). Per advanced.test.tsx's stated policy for this same key: a real
   descriptor KEY carries its real per-key registry metadata (label/apply/
   risk/default), so a reader can't copy a wrong fact off it — only `group`
   below is fixture-local. */
const NUM_KEY = 'tts.qwen.codecChunkSize';

/* ── fixtures ───────────────────────────────────────────────────────────── */

const MOCK_GROUPS: ConfigGroup[] = [
  { id: 'tts', label: 'Text-to-speech', help: 'TTS settings.', risk: 'low', collapsedByDefault: false },
];

const MOCK_DESCRIPTORS: KnobDescriptor[] = [
  {
    key: NUM_KEY,
    group: 'tts',
    label: 'Qwen codec chunk size',
    help: 'Frames.',
    type: 'integer',
    min: 1,
    apply: 'restart-sidecar',
    risk: 'high',
    isPrompt: false,
    default: 300,
  },
  {
    key: 'SEG_ASR_ENABLED',
    group: 'tts',
    label: 'ASR QA',
    help: 'Enable ASR.',
    type: 'boolean',
    apply: 'live',
    risk: 'low',
    isPrompt: false,
    default: false,
  },
  {
    key: 'SERVER_PORT',
    group: 'server',
    label: 'Port',
    help: 'HTTP port.',
    type: 'integer',
    min: 1024,
    max: 65535,
    step: 1,
    apply: 'restart-server',
    risk: 'high',
    isPrompt: false,
    default: 8080,
  },
];

const MOCK_VALUES: ConfigValues = {
  [NUM_KEY]: { key: NUM_KEY, effective: 300, source: 'default', locked: false, overridden: false },
  SEG_ASR_ENABLED: { key: 'SEG_ASR_ENABLED', effective: false, source: 'default', locked: false, overridden: false },
  SERVER_PORT: { key: 'SERVER_PORT', effective: 8080, source: 'default', locked: false, overridden: false },
};

const MOCK_CONFIG_RESPONSE = {
  groups: MOCK_GROUPS,
  descriptors: MOCK_DESCRIPTORS,
  values: MOCK_VALUES,
  restartPending: false,
  cudaEnvShadow: false,
  envCleanupCandidates: [],
};

/* ── helpers ────────────────────────────────────────────────────────────── */

function makeStore() {
  return configureStore({ reducer: { config: configSlice.reducer } });
}

beforeEach(() => {
  vi.clearAllMocks();
});

/* ── fetchConfig ────────────────────────────────────────────────────────── */

describe('fetchConfig', () => {
  it('hydrates groups, descriptors, and values; sets hydrated:true', async () => {
    vi.mocked(api.getConfig).mockResolvedValue(MOCK_CONFIG_RESPONSE);
    const store = makeStore();

    const promise = store.dispatch(fetchConfig());
    expect(store.getState().config.status).toBe('loading');

    await promise;
    const s = store.getState().config;
    expect(s.status).toBe('idle');
    expect(s.hydrated).toBe(true);
    expect(s.groups).toEqual(MOCK_GROUPS);
    expect(s.descriptors).toEqual(MOCK_DESCRIPTORS);
    expect(s.values).toEqual(MOCK_VALUES);
    expect(s.error).toBeNull();
  });

  it('sets status:error and captures the message on rejection', async () => {
    vi.mocked(api.getConfig).mockRejectedValue(new Error('network error'));
    const store = makeStore();

    await store.dispatch(fetchConfig());
    const s = store.getState().config;
    expect(s.status).toBe('error');
    expect(s.error).toBe('network error');
    expect(s.hydrated).toBe(false);
  });
});

/* ── saveOverride ────────────────────────────────────────────────────────── */

describe('saveOverride', () => {
  it('calls api.putConfig with the key/value pair and re-hydrates values', async () => {
    const updatedValues: ConfigValues = {
      ...MOCK_VALUES,
      [NUM_KEY]: { key: NUM_KEY, effective: 16000, source: 'override', locked: false, overridden: true },
    };
    vi.mocked(api.putConfig).mockResolvedValue({ ok: true, applied: [NUM_KEY], values: updatedValues });

    const store = makeStore();
    const promise = store.dispatch(saveOverride({ key: NUM_KEY, value: 16000 }));
    expect(store.getState().config.status).toBe('saving');

    await promise;
    expect(api.putConfig).toHaveBeenCalledWith({ [NUM_KEY]: 16000 });
    const s = store.getState().config;
    expect(s.status).toBe('idle');
    expect(s.values[NUM_KEY].effective).toBe(16000);
    expect(s.values[NUM_KEY].overridden).toBe(true);
  });

  it('sets status:error on rejection', async () => {
    vi.mocked(api.putConfig).mockRejectedValue(new Error('save failed'));
    const store = makeStore();

    await store.dispatch(saveOverride({ key: NUM_KEY, value: 16000 }));
    expect(store.getState().config.status).toBe('error');
    expect(store.getState().config.error).toBe('save failed');
  });
});

/* ── resetKnob ──────────────────────────────────────────────────────────── */

describe('resetKnob', () => {
  it('calls api.resetConfig with the key and re-hydrates values', async () => {
    const resetValues: ConfigValues = {
      ...MOCK_VALUES,
      [NUM_KEY]: { key: NUM_KEY, effective: 300, source: 'default', locked: false, overridden: false },
    };
    vi.mocked(api.resetConfig).mockResolvedValue({ ok: true, values: resetValues });

    const store = makeStore();
    await store.dispatch(resetKnob(NUM_KEY));
    expect(api.resetConfig).toHaveBeenCalledWith({ keys: [NUM_KEY] });
    expect(store.getState().config.values[NUM_KEY].overridden).toBe(false);
  });
});

/* ── selectRestartPending ────────────────────────────────────────────────── */

describe('selectRestartPending', () => {
  it('returns false when no restart-sidecar knob is overridden', () => {
    const store = makeStore();
    store.dispatch(fetchConfig.fulfilled(MOCK_CONFIG_RESPONSE, '', undefined));
    expect(selectRestartPending(store.getState())).toBe(false);
  });

  it('returns true when a restart-sidecar knob is overridden', () => {
    const store = makeStore();
    const overriddenValues: ConfigValues = {
      ...MOCK_VALUES,
      [NUM_KEY]: { key: NUM_KEY, effective: 16000, source: 'override', locked: false, overridden: true },
    };
    store.dispatch(
      fetchConfig.fulfilled({ ...MOCK_CONFIG_RESPONSE, values: overriddenValues }, '', undefined),
    );
    expect(selectRestartPending(store.getState())).toBe(true);
  });

  it('returns false when a live knob is overridden (not restart-sidecar)', () => {
    const store = makeStore();
    const liveOverriddenValues: ConfigValues = {
      ...MOCK_VALUES,
      SEG_ASR_ENABLED: { key: 'SEG_ASR_ENABLED', effective: true, source: 'override', locked: false, overridden: true },
    };
    store.dispatch(
      fetchConfig.fulfilled({ ...MOCK_CONFIG_RESPONSE, values: liveOverriddenValues }, '', undefined),
    );
    expect(selectRestartPending(store.getState())).toBe(false);
  });

  it('returns false when a restart-sidecar knob is env-locked (not a user override)', () => {
    const store = makeStore();
    const envLockedValues: ConfigValues = {
      ...MOCK_VALUES,
      // restart-sidecar knob driven by an env var: source='env', overridden=false
      [NUM_KEY]: { key: NUM_KEY, effective: 16000, source: 'env', locked: true, overridden: false },
    };
    store.dispatch(
      fetchConfig.fulfilled({ ...MOCK_CONFIG_RESPONSE, values: envLockedValues }, '', undefined),
    );
    expect(selectRestartPending(store.getState())).toBe(false);
  });
});

/* ── selectRestartServerPending ─────────────────────────────────────────── */

describe('selectRestartServerPending', () => {
  it('returns false when no restart-server knob is overridden', () => {
    const store = makeStore();
    store.dispatch(fetchConfig.fulfilled(MOCK_CONFIG_RESPONSE, '', undefined));
    expect(selectRestartServerPending(store.getState())).toBe(false);
  });

  it('returns true when a restart-server knob is overridden', () => {
    const store = makeStore();
    const overriddenValues: ConfigValues = {
      ...MOCK_VALUES,
      SERVER_PORT: { key: 'SERVER_PORT', effective: 9090, source: 'override', locked: false, overridden: true },
    };
    store.dispatch(
      fetchConfig.fulfilled({ ...MOCK_CONFIG_RESPONSE, values: overriddenValues }, '', undefined),
    );
    expect(selectRestartServerPending(store.getState())).toBe(true);
  });
});

/* ── the quiet account refresh (#5127) ──────────────────────────────────── */

describe('config writes re-read the account settings (#5127)', () => {
  const settings = (automaticAnalysisModel: string) =>
    ({ defaultAnalysisModel: null, automaticAnalysisModel }) as unknown as UserSettings;

  type Store = ReturnType<typeof makeStore>;
  const writes = [
    ['saveOverride', async (s: Store) => void (await s.dispatch(saveOverride({ key: NUM_KEY, value: 16000 }))), 'putConfig'],
    ['resetKnob', async (s: Store) => void (await s.dispatch(resetKnob(NUM_KEY))), 'resetConfig'],
    ['resetGroup', async (s: Store) => void (await s.dispatch(resetGroup('tts'))), 'resetConfig'],
    ['resetAllConfig', async (s: Store) => void (await s.dispatch(resetAllConfig())), 'resetConfig'],
  ] as const;

  it.each(writes)('%s reads them once after it succeeds', async (_name, write, method) => {
    vi.mocked(api[method]).mockResolvedValue({ ok: true, applied: [], values: MOCK_VALUES });
    vi.mocked(api.getUserSettings).mockResolvedValue(settings('a:tag'));
    const store = makeStore();
    await write(store);
    expect(api.getUserSettings).toHaveBeenCalledTimes(1);
  });

  it.each(writes)('%s does not read them when the write is rejected', async (_name, write, method) => {
    vi.mocked(api[method]).mockRejectedValue(new Error('refused'));
    const store = makeStore();
    await write(store);
    expect(api.getUserSettings).not.toHaveBeenCalled();
  });

  function makeFullStore() {
    return configureStore({
      reducer: { config: configSlice.reducer, account: accountSlice.reducer, ui: uiSlice.reducer },
    });
  }

  it('(f) saveOverride brings the new automatic model into the account slice without touching status', async () => {
    vi.mocked(api.putConfig).mockResolvedValue({ ok: true, applied: [], values: MOCK_VALUES });
    vi.mocked(api.getUserSettings).mockResolvedValue(settings('other:tag'));
    const store = makeFullStore();
    const before = store.getState().account.status;
    await store.dispatch(saveOverride({ key: 'analyzer.ollama.model', value: 'other:tag' }));
    await vi.waitFor(() =>
      expect(store.getState().account.automaticAnalysisModel).toBe('other:tag'),
    );
    expect(store.getState().ui.selectedModel).toBeNull();
    expect(store.getState().account.status).toBe(before);
  });

  it('(f) a rejected re-read leaves account.status unchanged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(api.putConfig).mockResolvedValue({ ok: true, applied: [], values: MOCK_VALUES });
    vi.mocked(api.getUserSettings).mockRejectedValue(new Error('offline'));
    const store = makeFullStore();
    const before = store.getState().account.status;
    await store.dispatch(saveOverride({ key: 'analyzer.ollama.model', value: 'other:tag' }));
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getState().account.status).toBe(before);
    expect(store.getState().config.status).toBe('idle');
    warn.mockRestore();
  });
});

/* ── the model catalog re-read (#6658) ──────────────────────────────────── */

describe('config writes that change the structured-output mode reload the model catalog (#6658)', () => {
  beforeEach(() => {
    vi.mocked(api.getAnalyzerModels).mockReset().mockResolvedValue({ models: [] } as never);
    vi.mocked(api.putConfig).mockResolvedValue({ ok: true, applied: [], values: MOCK_VALUES });
    vi.mocked(api.resetConfig).mockResolvedValue({ ok: true, values: MOCK_VALUES });
  });

  const KNOBS = ['analyzer.gemini.structuredOutput', 'analyzer.ollama.structuredOutput'];

  it.each(KNOBS)('saving %s re-reads the catalog without re-listing models', async (key) => {
    await makeStore().dispatch(saveOverride({ key, value: 'json' }));
    expect(api.getAnalyzerModels).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each(KNOBS)('resetting %s re-reads the catalog', async (key) => {
    await makeStore().dispatch(resetKnob(key));
    expect(api.getAnalyzerModels).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each([
    ['resetGroup', (s: ReturnType<typeof makeStore>) => s.dispatch(resetGroup('analyzer-sampling'))],
    ['resetAllConfig', (s: ReturnType<typeof makeStore>) => s.dispatch(resetAllConfig())],
  ])('%s re-reads the catalog, since it can reset either knob', async (_name, write) => {
    await write(makeStore());
    expect(api.getAnalyzerModels).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('leaves the catalog alone for any other knob, and for a refused write', async () => {
    await makeStore().dispatch(saveOverride({ key: NUM_KEY, value: 1 }));
    await makeStore().dispatch(resetKnob(NUM_KEY));
    vi.mocked(api.putConfig).mockRejectedValue(new Error('refused'));
    await makeStore().dispatch(saveOverride({ key: KNOBS[0], value: 'json' }));
    expect(api.getAnalyzerModels).not.toHaveBeenCalled();
  });
});

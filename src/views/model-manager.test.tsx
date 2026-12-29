/* fs-23 — Model Manager view. Inventory rows, residency badges, the Load/Unload
   action wiring, and a smoke check that the moved settings form renders. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { accountSlice, type AccountState } from '../store/account-slice';
import { uiSlice } from '../store/ui-slice';
import { settingsSlice } from '../store/settings-slice';
import { upgradeSlice } from '../store/upgrade-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { ModelManagerView } from './model-manager';
import { api, type ModelControlResult, type ModelInventoryResponse, type ModelInventoryItem } from '../lib/api';
import type { AppInfo, UserSettings } from '../lib/types';

/* #2533 D — `ModelInventoryItem.installState` is a hand-mirrored copy of the
   server's `EngineHealthState` (the inventory endpoint is deliberately kept
   outside `openapi.yaml`, so codegen never covers it — see api.ts's own
   comment on the field). This exhaustiveness check is the only mechanical pin
   against drift: it fails `npm run typecheck` if a literal is ever added to
   (or removed from) `installState`'s union without a matching update here.
   Compile-time only — asserts nothing at runtime. */
type _InstallStateExhaustive = Record<NonNullable<ModelInventoryItem['installState']>, true>;
const _installStateExhaustive: _InstallStateExhaustive = {
  ready: true,
  'package-missing': true,
  'package-broken': true,
  'weights-missing': true,
  'not-installed': true,
  loaded: true,
};
void _installStateExhaustive;

/* Hoisted so individual tests can override just the engine states (spread
   MODELS_STATUS, replace .engines) — the toggle label now derives from this same
   models-status the card body reads (#1647). */
const { MODELS_STATUS } = vi.hoisted(() => ({
  MODELS_STATUS: {
    runtime: { installedOnDisk: true, pythonFound: true, process: 'ready', profile: 'nvidia', wantedProfile: 'nvidia', needsRebuild: null, fallback: null, job: null, kokoroCpuReason: null },
    engines: {
      kokoro: { state: 'ready', packageBroken: false, packageFault: 'ok' },
      qwen: { state: 'ready', packageBroken: false, packageFault: 'ok' },
      coqui: { state: 'not-installed', packageBroken: false, packageFault: 'ok' },
    },
    info: { gpu: 'CPU — no GPU detected', vramTotalMb: null },
    recommendation: {
      expressiveOrMultilingual: {
        engine: 'qwen',
        modelKey: 'qwen3-tts-0.6b',
        reason: 'Expressive and multilingual — the multi-cast default.',
        // keep in sync with server CAVEAT_VRAM (server/src/tts/engine-recommendation.ts)
        caveat:
          "May not fit this GPU's memory — you can run Qwen on CPU (slower) via the voice-engine device setting, or pick Kokoro below for fast English-only voices.",
        alternate: 'coqui',
      },
      simpleEnglish: {
        engine: 'kokoro',
        modelKey: 'kokoro-v1',
        reason: 'Fast and light — runs comfortably on low VRAM or CPU.',
        caveat: null,
        alternate: null,
      },
    },
  } as const,
}));

vi.mock('../lib/api', () => ({
  api: {
    getModelInventory: vi.fn(),
    removeModel: vi.fn(),
    loadSidecar: vi.fn(),
    unloadSidecar: vi.fn(),
    loadAnalyzer: vi.fn(),
    unloadAnalyzer: vi.fn(),
    getUserSettings: vi.fn(),
    putUserSettings: vi.fn(),
    putGeminiKey: vi.fn(),
    restartSidecar: vi.fn(),
    getAppInfo: vi.fn().mockResolvedValue({}),
    /* AnalyzerEndpointsSection (mounted by ModelSettingsForm) lists GPUs for its
       per-endpoint device picker. */
    getGpuDevices: vi.fn().mockResolvedValue({ devices: [], cpu: true }),
    getModelsStatus: vi.fn().mockResolvedValue(MODELS_STATUS),
    getOllamaHealth: vi.fn().mockResolvedValue({
      status: 'reachable',
      url: '(mock)',
      models: ['qwen3.5:4b'],
      pullable: ['qwen3.5:4b', 'gemma-4-E4B-it-GGUF:UD-Q4_K_XL'],
    }),
    /* #1641 — ModelSettingsForm's analyzer-readiness badge now polls this via
       useSetupDiagnosis; stub it so the embedded form mounts cleanly here. */
    getSetupReadiness: vi.fn().mockResolvedValue({
      ready: true,
      completedAt: null,
      blockers: {
        sidecar: { status: 'pass', cause: 'pass', message: '', remediation: '' },
        ffmpeg: { status: 'pass', cause: 'pass', message: '', remediation: '' },
        tts: { status: 'pass', cause: 'pass', message: '', remediation: '' },
        analyzer: { status: 'pass', cause: 'pass', message: '', remediation: '' },
      },
      info: { gpu: '' },
    }),
  },
}));

/* Mock the QwenInstall component so the installer renders a simple stub button
   that calls onInstalled() synchronously — avoids the real fetch polling loop
   that the global fetch stub (offline) would block. */
vi.mock('../components/qwen-install', () => ({
  QwenInstall: ({ onInstalled }: { onInstalled?: () => void }) => (
    <button type="button" data-testid="mock-qwen-install-btn" onClick={() => onInstalled?.()}>
      Install now
    </button>
  ),
}));

const mockInventory = vi.mocked(api.getModelInventory);
const mockLoad = vi.mocked(api.loadSidecar);
const mockUnload = vi.mocked(api.unloadSidecar);
const mockRemove = vi.mocked(api.removeModel);

const SETTINGS_FIXTURE: UserSettings = {
  displayName: 'Mike',
  defaultAnalysisModel: 'gemma-4-31b-it',
  defaultTtsEngine: 'local',
  defaultTtsModelKey: 'coqui-xtts-v2',
  sidecarUrl: 'http://localhost:9000',
  analysisEngine: 'local',
  allowCloudFallback: true,
  ollamaUrl: 'http://localhost:11434',
  workspaceDirOverride: null,
  minorCastMinLines: 3,
  analyzerPhase0Model: null,
  analyzerPhase1Model: null,
  analyzerPhase1MinLagChapters: 10,
  apiKeyStatus: 'unset',
  workspaceRoot: '/ws',
  workspaceSource: 'env',
  corruptSettingsFile: false,
};

const INVENTORY: ModelInventoryResponse = {
  ts: '2026-06-06T00:00:00.000Z',
  sidecarReachable: true,
  items: [
    {
      id: 'kokoro',
      kind: 'tts',
      label: 'Kokoro v1',
      present: true,
      sizeBytes: 346_030_080,
      diskPath: 'server/tts-sidecar/voices/kokoro',
      loaded: true,
      isDefaultEngine: true,
      isFallbackEngine: true,
      removable: true,
      updatable: true,
    },
    {
      id: 'qwen-base',
      kind: 'tts',
      label: 'Qwen3-TTS Base (0.6B)',
      present: true,
      sizeBytes: 1_283_457_024,
      diskPath: 'hub/models--Qwen--Qwen3-TTS-12Hz-0.6B-Base',
      loaded: false,
      isDefaultEngine: false,
      isFallbackEngine: false,
      removable: true,
      updatable: true,
    },
    {
      id: 'coqui',
      kind: 'tts',
      label: 'Coqui XTTS v2',
      present: false,
      sizeBytes: null,
      diskPath: 'voices/coqui',
      loaded: false,
      isDefaultEngine: false,
      isFallbackEngine: false,
      removable: false,
      updatable: true,
    },
  ],
};

function renderManager(initial: Partial<UserSettings> = {}) {
  const preloaded: AccountState = {
    ...SETTINGS_FIXTURE,
    ...initial,
    status: 'idle',
    error: null,
    hydrated: true,
    localAnalyzerModels: [],
    pullableModels: [],
    analyzerCatalog: null,
  };
  const store = configureStore({
    reducer: {
      account: accountSlice.reducer,
      ui: uiSlice.reducer,
      settings: settingsSlice.reducer,
      upgrade: upgradeSlice.reducer,
      notifications: notificationsSlice.reducer,
    },
    preloadedState: { account: preloaded },
  });
  return {
    store,
    ...render(
      <Provider store={store}>
        <ModelManagerView />
      </Provider>,
    ),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getModelsStatus).mockResolvedValue(MODELS_STATUS);
  mockInventory.mockResolvedValue(INVENTORY);
  mockLoad.mockResolvedValue({ status: 'ready' });
  mockUnload.mockResolvedValue({ status: 'idle' });
  mockRemove.mockResolvedValue({ ok: true, id: 'qwen-base', removed: true, freedBytes: 1_000 });
  /* The moved installers + ModelsCard fetch on mount; keep them quiet. */
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('offline'))),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ModelManagerView — inventory', () => {
  it('renders a row per model with size and disk path', async () => {
    renderManager();
    const board = await screen.findByTestId('model-inventory');
    expect(within(board).getByTestId('model-row-kokoro')).toBeInTheDocument();
    expect(within(board).getByTestId('model-row-qwen-base')).toBeInTheDocument();
    expect(within(board).getByText(/330 MB/)).toBeInTheDocument(); // 346030080 bytes
    expect(within(board).getByText(/models--Qwen--Qwen3-TTS/)).toBeInTheDocument();
  });

  it('shows the residency badge per model', async () => {
    renderManager();
    const kokoro = await screen.findByTestId('model-row-kokoro');
    expect(within(kokoro).getByText('Loaded')).toBeInTheDocument();
    expect(within(screen.getByTestId('model-row-qwen-base')).getByText('Installed')).toBeInTheDocument();
    expect(within(screen.getByTestId('model-row-coqui')).getByText('Not installed')).toBeInTheDocument();
  });

  it('flags the default and fallback engines', async () => {
    renderManager();
    const kokoro = await screen.findByTestId('model-row-kokoro');
    expect(within(kokoro).getByText('Default')).toBeInTheDocument();
    expect(within(kokoro).getByText('Fallback')).toBeInTheDocument();
  });

  it('loads an installed-but-unloaded engine via the control pill', async () => {
    renderManager();
    const qwen = await screen.findByTestId('model-row-qwen-base');
    within(qwen).getByRole('button', { name: /load model/i }).click();
    await waitFor(() => expect(mockLoad).toHaveBeenCalledWith({ engine: 'qwen' }));
  });

  it('unloads a resident engine via the control pill', async () => {
    renderManager();
    const kokoro = await screen.findByTestId('model-row-kokoro');
    within(kokoro).getByRole('button', { name: /stop/i }).click();
    await waitFor(() => expect(mockUnload).toHaveBeenCalledWith({ engine: 'kokoro' }));
  });

  it('shows a "Stopping…" state (not "Loading…") while a Stop is in flight, and still shows "Loading…" for a Load', async () => {
    /* F2 regression: this view has its OWN busy tracking independent of
       use-tts-lifecycle, and used to collapse load and stop into a single
       busyId — so pressing Stop rendered the pill as though it were loading.
       This PR takes the Stop window from ≤2s to ≤90s (F1921's own fix), which
       makes that mislabel far more visible to a tester exercising A20 (the
       #1894 row, since renumbered A13). */
    let resolveUnload!: (v: ModelControlResult) => void;
    mockUnload.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUnload = resolve;
        }),
    );
    renderManager();
    const kokoro = await screen.findByTestId('model-row-kokoro');
    within(kokoro).getByRole('button', { name: /stop/i }).click();

    await waitFor(() =>
      expect(within(kokoro).getByRole('button', { name: /stopping/i })).toBeDisabled(),
    );
    expect(within(kokoro).queryByText(/^loading kokoro/i)).not.toBeInTheDocument();
    expect(within(kokoro).getByText(/^stopping kokoro/i)).toBeInTheDocument();

    resolveUnload({ status: 'idle' });
    await waitFor(() => expect(mockUnload).toHaveBeenCalledWith({ engine: 'kokoro' }));

    /* A separate Load elsewhere still renders 'Loading…', not 'Stopping…'. */
    let resolveLoad!: (v: ModelControlResult) => void;
    mockLoad.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const qwen = await screen.findByTestId('model-row-qwen-base');
    within(qwen).getByRole('button', { name: /load model/i }).click();

    await waitFor(() =>
      expect(within(qwen).getByRole('button', { name: /^loading/i })).toBeDisabled(),
    );
    expect(within(qwen).getByText(/^loading qwen/i)).toBeInTheDocument();
    expect(within(qwen).queryByText(/^stopping qwen/i)).not.toBeInTheDocument();

    resolveLoad({ status: 'ready' });
    await waitFor(() => expect(mockLoad).toHaveBeenCalledWith({ engine: 'qwen' }));
  });

  it('offers no Load control for a not-installed model', async () => {
    renderManager();
    const coqui = await screen.findByTestId('model-row-coqui');
    expect(within(coqui).queryByRole('button', { name: /load model/i })).toBeNull();
  });

  it('shows a Load pill on a NON-default Ollama row and calls loadAnalyzer with that model', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        ...INVENTORY.items,
        {
          id: 'ollama:llama3.1:8b',
          kind: 'analyzer',
          label: 'llama3.1:8b',
          present: true,
          sizeBytes: 4_700_000_000,
          diskPath: null,
          loaded: false,
          isDefaultEngine: false, // NON-default — the whole point
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
      ],
    });
    vi.mocked(api.loadAnalyzer).mockResolvedValue({ status: 'ready' });

    renderManager();
    const row = await screen.findByTestId('model-row-ollama:llama3.1:8b');
    within(row).getByRole('button', { name: /load model/i }).click();
    await waitFor(() => expect(api.loadAnalyzer).toHaveBeenCalledWith({ model: 'llama3.1:8b' }));
  });
});

describe('ModelManagerView — qwen-base17 row', () => {
  const QWEN_BASE17_ITEM = {
    id: 'qwen-base17' as const,
    kind: 'tts' as const,
    label: 'Qwen3-TTS Base (1.7B)',
    present: true,
    sizeBytes: 2_000_000_000,
    diskPath: 'hub/models--Qwen--Qwen3-TTS-12Hz-1.7B-Base',
    loaded: false,
    installState: 'ready' as const,
    isDefaultEngine: false,
    isFallbackEngine: false,
    removable: true,
    updatable: true,
  };

  beforeEach(() => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [...INVENTORY.items, QWEN_BASE17_ITEM],
    });
  });

  it('renders a qwen-base17 row with label and disk path', async () => {
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base17');
    expect(within(row).getByText('Qwen3-TTS Base (1.7B)')).toBeInTheDocument();
    expect(within(row).getByText(/1.7B-Base/)).toBeInTheDocument();
  });

  it('Load calls api.loadSidecar with { engine: "qwen", model: "1.7b" }', async () => {
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base17');
    within(row).getByRole('button', { name: /load model/i }).click();
    await waitFor(() =>
      expect(mockLoad).toHaveBeenCalledWith({ engine: 'qwen', model: '1.7b' }),
    );
  });

  it('Unload calls api.unloadSidecar with { engine: "qwen", model: "1.7b" }', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [...INVENTORY.items, { ...QWEN_BASE17_ITEM, loaded: true }],
    });
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base17');
    within(row).getByRole('button', { name: /stop/i }).click();
    await waitFor(() =>
      expect(mockUnload).toHaveBeenCalledWith({ engine: 'qwen', model: '1.7b' }),
    );
  });

  it('Remove opens the confirm modal and calls api.removeModel("qwen-base17")', async () => {
    mockRemove.mockResolvedValue({ ok: true, id: 'qwen-base17', removed: true, freedBytes: 2_000_000_000 });
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base17');
    within(row).getByTestId('model-remove-qwen-base17').click();
    const modal = await screen.findByTestId('model-remove-confirm');
    within(modal).getByTestId('model-remove-confirm-button').click();
    await waitFor(() => expect(mockRemove).toHaveBeenCalledWith('qwen-base17'));
  });

  it('qwen-base Load still calls without model qualifier (not affected by 1.7b change)', async () => {
    renderManager();
    const qwen = await screen.findByTestId('model-row-qwen-base');
    within(qwen).getByRole('button', { name: /load model/i }).click();
    await waitFor(() => expect(mockLoad).toHaveBeenCalledWith({ engine: 'qwen' }));
  });
});

describe('ModelManagerView — load/stop failure surfacing (#2349)', () => {
  const QWEN_BASE17_ITEM = {
    id: 'qwen-base17' as const,
    kind: 'tts' as const,
    label: 'Qwen3-TTS Base (1.7B)',
    present: true,
    sizeBytes: 2_000_000_000,
    diskPath: 'hub/models--Qwen--Qwen3-TTS-12Hz-1.7B-Base',
    loaded: false,
    installState: 'ready' as const,
    isDefaultEngine: false,
    isFallbackEngine: false,
    removable: true,
    updatable: true,
  };

  beforeEach(() => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [...INVENTORY.items, QWEN_BASE17_ITEM],
    });
  });

  it('surfaces a status:"error" result from a Load as an error toast', async () => {
    vi.mocked(api.loadSidecar).mockResolvedValue({ status: 'error', error: 'OOM on GPU' });
    const { store } = renderManager();
    const row = await screen.findByTestId('model-row-qwen-base17');
    within(row).getByRole('button', { name: /load model/i }).click();

    await waitFor(() => expect(api.loadSidecar).toHaveBeenCalledWith({ engine: 'qwen', model: '1.7b' }));
    await waitFor(() =>
      expect(store.getState().notifications.toasts.some((t) => t.message.includes('OOM on GPU'))).toBe(true),
    );
  });

  it('surfaces a thrown (network) failure from a Stop as an error toast', async () => {
    vi.mocked(api.unloadSidecar).mockRejectedValue(new Error('sidecar went away'));
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [...INVENTORY.items, { ...QWEN_BASE17_ITEM, loaded: true }],
    });
    const { store } = renderManager();
    const row = await screen.findByTestId('model-row-qwen-base17');
    within(row).getByRole('button', { name: /stop/i }).click();

    await waitFor(() => expect(api.unloadSidecar).toHaveBeenCalledWith({ engine: 'qwen', model: '1.7b' }));
    await waitFor(() =>
      expect(
        store
          .getState()
          .notifications.toasts.some(
            (t) => t.message.includes('sidecar went away') && t.message.includes(`Stop ${QWEN_BASE17_ITEM.label} failed:`),
          ),
      ).toBe(true),
    );
  });

  it('a failed Load does not trigger a refetch (nothing changed on disk/VRAM)', async () => {
    vi.mocked(api.loadSidecar).mockResolvedValue({ status: 'error', error: 'OOM' });
    const callsBefore = vi.mocked(api.getModelInventory).mock.calls.length;
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base17');
    within(row).getByRole('button', { name: /load model/i }).click();

    await waitFor(() => expect(api.loadSidecar).toHaveBeenCalled());
    /* The initial-mount fetch already happened before the click; a failed action
       must NOT add another inventory poll. */
    expect(vi.mocked(api.getModelInventory).mock.calls.length).toBe(callsBefore + 1);
  });
});

describe('ModelManagerView — Kokoro GPU retry (#6170)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the repair card, and restarts nothing, when the status turns broken after a refused retry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const refusal = 'Cannot install while a chapter is being generated.';
    const failed = { id: '1', status: 'error', step: null, error: refusal };
    const job = { ...failed, gpuRetry: true, kokoroUsable: true };
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url === '/api/kokoro/install'
          ? Promise.resolve(new Response(JSON.stringify(job), { status: 202 }))
          : Promise.reject(new Error('offline')),
      ),
    );
    vi.mocked(api.getModelsStatus).mockResolvedValue({
      ...MODELS_STATUS,
      runtime: { ...MODELS_STATUS.runtime, kokoroCpuReason: 'not-installed' },
    });
    renderManager();
    const row = await screen.findByTestId('model-row-kokoro');
    fireEvent.click(within(row).getByTestId('model-install-toggle-kokoro'));
    fireEvent.click(await within(row).findByRole('button', { name: 'Try the GPU again' }));
    await within(row).findByText(refusal);

    /* The next 30s poll: the package no longer imports. */
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: INVENTORY.items.map((item) =>
        item.id === 'kokoro' ? { ...item, loaded: false, installState: 'package-missing' } : item,
      ),
    });
    vi.mocked(api.getModelsStatus).mockResolvedValue({
      ...MODELS_STATUS,
      engines: {
        ...MODELS_STATUS.engines,
        kokoro: { state: 'ready', packageBroken: true, packageFault: 'broken' },
      },
    });
    await act(() => vi.advanceTimersByTimeAsync(30_000));

    expect(await within(row).findByTestId('kokoro-install-repair')).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: 'Re-check' })).not.toBeInTheDocument();
    expect(api.restartSidecar).not.toHaveBeenCalled();
  });
});

describe('ModelManagerView — remove', () => {
  it('removes an idle, non-default, non-fallback model via the confirm modal', async () => {
    renderManager();
    const qwen = await screen.findByTestId('model-row-qwen-base');
    within(qwen).getByTestId('model-remove-qwen-base').click();
    const modal = await screen.findByTestId('model-remove-confirm');
    within(modal).getByTestId('model-remove-confirm-button').click();
    await waitFor(() => expect(mockRemove).toHaveBeenCalledWith('qwen-base'));
  });

  it('warns and disables Confirm for the loaded fallback engine', async () => {
    renderManager();
    const kokoro = await screen.findByTestId('model-row-kokoro');
    within(kokoro).getByTestId('model-remove-kokoro').click();
    const modal = await screen.findByTestId('model-remove-confirm');
    expect(within(modal).getByText(/loaded in GPU memory/i)).toBeInTheDocument();
    expect(within(modal).getByTestId('model-remove-confirm-button')).toBeDisabled();
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it('offers no Remove button for a not-installed model', async () => {
    renderManager();
    const coqui = await screen.findByTestId('model-row-coqui');
    expect(within(coqui).queryByTestId('model-remove-coqui')).toBeNull();
  });
});

describe('ModelManagerView — moved settings form', () => {
  it('renders the moved TTS-sidecar + analyzer-split + models cards', async () => {
    renderManager();
    expect(await screen.findByTestId('account-auto-start-sidecar')).toBeInTheDocument();
    expect(screen.getByTestId('analyzer-split-status')).toBeInTheDocument();
    expect(screen.getByTestId('account-models-card')).toBeInTheDocument();
    expect(screen.getByTestId('account-sidecar-url')).toBeInTheDocument();
  });

  it('flags an invalid (public-host) sidecar URL', async () => {
    renderManager();
    const input = (await screen.findByTestId('account-sidecar-url')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'http://evil.example.com:9000' } });
    expect(screen.getByTestId('sidecar-url-invalid')).toBeInTheDocument();
  });

  it('renders pull rows from fetched pullableModels (incl. the gemma-4 E4B tag)', async () => {
    renderManager();
    expect(await screen.findByText(/gemma-4-E4B-it-GGUF:UD-Q4_K_XL/)).toBeInTheDocument();
  });
});

/* ── Moved-from-Account coverage (fs-23) ──────────────────────────────────
   These behaviours used to live in account.test.tsx; they moved here with the
   ModelSettingsForm. The form Saves a PARTIAL patch via api.putUserSettings and
   the Gemini key via api.putGeminiKey. */

const putUserSettings = vi.mocked(api.putUserSettings);
const putGeminiKey = vi.mocked(api.putGeminiKey);

describe('ModelManagerView — Gemini API key field', () => {
  it('typing a key + Save key fires putGeminiKey with the trimmed value', async () => {
    putGeminiKey.mockResolvedValue({ ...SETTINGS_FIXTURE, apiKeyStatus: 'set' });
    const user = userEvent.setup();
    renderManager({ apiKeyStatus: 'unset' });
    await user.type(await screen.findByLabelText(/^gemini api key$/i), '  key-123  ');
    await user.click(screen.getByRole('button', { name: /save key/i }));
    await waitFor(() => expect(putGeminiKey).toHaveBeenCalledTimes(1));
    expect(putGeminiKey.mock.calls[0][0]).toBe('key-123');
  });

  it('Clear fires putGeminiKey(null) when a key is set', async () => {
    putGeminiKey.mockResolvedValue({ ...SETTINGS_FIXTURE, apiKeyStatus: 'unset' });
    const user = userEvent.setup();
    renderManager({ apiKeyStatus: 'set' });
    await user.click(await screen.findByRole('button', { name: /^clear$/i }));
    await waitFor(() => expect(putGeminiKey).toHaveBeenCalledTimes(1));
    expect(putGeminiKey.mock.calls[0][0]).toBeNull();
  });

  it('does NOT send the key through the general Save changes flow', async () => {
    putUserSettings.mockResolvedValue(SETTINGS_FIXTURE);
    const user = userEvent.setup();
    renderManager({ apiKeyStatus: 'unset' });
    await user.type(await screen.findByLabelText(/^gemini api key$/i), 'should-not-leak');
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(putUserSettings).toHaveBeenCalledTimes(1));
    expect((putUserSettings.mock.calls[0][0] as Record<string, unknown>).geminiApiKey).toBeUndefined();
    expect(putGeminiKey).not.toHaveBeenCalled();
  });
});

describe('ModelManagerView — voice engine preferences', () => {
  it('renders auto-start checked / unchecked from the preference', async () => {
    renderManager({ autoStartSidecar: false });
    const cb = (await screen.findByTestId('account-auto-start-sidecar')) as HTMLInputElement;
    expect(cb.checked).toBe(false);
  });

  it('defaults auto-start to true when the field is absent', async () => {
    renderManager({ autoStartSidecar: undefined });
    expect(((await screen.findByTestId('account-auto-start-sidecar')) as HTMLInputElement).checked).toBe(
      true,
    );
  });

  it('shows the restart-required pill when auto-start is flipped', async () => {
    const user = userEvent.setup();
    renderManager({ autoStartSidecar: true });
    expect(screen.queryByText(/restart the server to apply this change/i)).toBeNull();
    await user.click(await screen.findByTestId('account-auto-start-sidecar'));
    expect(screen.getByText(/restart the server to apply this change/i)).toBeInTheDocument();
  });

  it('round-trips autoStartSidecar=false + dualModelEnabled through the Save patch', async () => {
    putUserSettings.mockResolvedValue(SETTINGS_FIXTURE);
    const user = userEvent.setup();
    renderManager({ autoStartSidecar: true, dualModelEnabled: false });
    await user.click(await screen.findByTestId('account-auto-start-sidecar'));
    await user.click(screen.getByTestId('account-dual-model-enabled'));
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(putUserSettings).toHaveBeenCalledTimes(1));
    const patch = putUserSettings.mock.calls[0][0];
    expect(patch.autoStartSidecar).toBe(false);
    expect(patch.dualModelEnabled).toBe(true);
  });

  it('clamps generation workers to [1, 4] and round-trips the value', async () => {
    putUserSettings.mockResolvedValue(SETTINGS_FIXTURE);
    const user = userEvent.setup();
    renderManager({ generationWorkers: 2 });
    const input = (await screen.findByTestId('account-generation-workers')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '9' } });
    expect(input.value).toBe('4'); // clamped
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(putUserSettings).toHaveBeenCalledTimes(1));
    expect(putUserSettings.mock.calls[0][0].generationWorkers).toBe(4);
  });
});

describe('ModelManagerView — analyzer split (#3141 step 3 — read-only, edited in Advanced Settings)', () => {
  it('renders the resolved phase models + min-lag read-only, each linking to Advanced Settings', async () => {
    renderManager({
      analyzerPhase0Model: 'gemma-4-31b-it',
      analyzerPhase1Model: 'gemini-3.1-flash-lite',
      analyzerPhase1MinLagChapters: 5,
    });
    const phase0 = await screen.findByTestId('account-analyzer-phase0-model');
    expect(phase0.tagName).not.toBe('SELECT');
    expect(phase0).toHaveTextContent('Gemma 4 31B');
    expect(screen.getByTestId('account-analyzer-phase1-min-lag')).toHaveTextContent('5');
    const links = screen.getAllByRole('link', { name: /edit in advanced settings/i });
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link).toHaveAttribute('href', '#/advanced');
    }
  });

  it('shows "Not set" for a phase model with no override', async () => {
    renderManager({ analyzerPhase0Model: null, analyzerPhase1Model: null });
    expect(await screen.findByTestId('account-analyzer-phase0-model')).toHaveTextContent('Not set');
    expect(screen.getByTestId('account-analyzer-phase1-model')).toHaveTextContent('Not set');
  });

  it('never sends the four retired fields on save', async () => {
    putUserSettings.mockResolvedValue(SETTINGS_FIXTURE);
    const user = userEvent.setup();
    renderManager({
      analyzerPhase0Model: 'gemma-4-31b-it',
      analyzerPhase1Model: 'gemini-3.1-flash-lite',
      analyzerPhase1MinLagChapters: 5,
      ollamaUrl: 'http://localhost:11434',
    });
    await user.click(await screen.findByTestId('account-dual-model-enabled'));
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(putUserSettings).toHaveBeenCalledTimes(1));
    const patch = putUserSettings.mock.calls[0][0] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('analyzerPhase0Model');
    expect(patch).not.toHaveProperty('analyzerPhase1Model');
    expect(patch).not.toHaveProperty('analyzerPhase1MinLagChapters');
    expect(patch).not.toHaveProperty('ollamaUrl');
  });
});

describe('ModelManagerView — per-row install (fs-23 follow-up)', () => {
  it('shows an Install toggle on a not-installed row and reveals the installer inline', async () => {
    renderManager();
    const coqui = await screen.findByTestId('model-row-coqui');
    const toggle = within(coqui).getByTestId('model-install-toggle-coqui');
    expect(toggle).toHaveTextContent(/Install/);
    expect(within(coqui).queryByTestId('model-installer-coqui')).toBeNull();
    fireEvent.click(toggle);
    expect(within(coqui).getByTestId('model-installer-coqui')).toBeInTheDocument();
  });

  it('labels the toggle Update on an installed row', async () => {
    renderManager();
    const qwen = await screen.findByTestId('model-row-qwen-base');
    expect(within(qwen).getByTestId('model-install-toggle-qwen-base')).toHaveTextContent(/Update/);
  });

  it('renders the controlled voice cards from models-status when toggled open', async () => {
    renderManager();
    /* Kokoro card (real, controlled) reflects engines.kokoro='ready'. */
    const kokoro = await screen.findByTestId('model-row-kokoro');
    fireEvent.click(within(kokoro).getByTestId('model-install-toggle-kokoro'));
    expect(await within(kokoro).findByText(/Kokoro is installed/i)).toBeInTheDocument();
    /* Coqui card reflects engines.coqui='not-installed'. */
    const coqui = screen.getByTestId('model-row-coqui');
    fireEvent.click(within(coqui).getByTestId('model-install-toggle-coqui'));
    expect(await within(coqui).findByText(/Coqui XTTS v2 is not installed/i)).toBeInTheDocument();
    /* Qwen card is mocked to a stub button in this file. */
    const qwen = screen.getByTestId('model-row-qwen-base');
    fireEvent.click(within(qwen).getByTestId('model-install-toggle-qwen-base'));
    expect(await within(qwen).findByTestId('mock-qwen-install-btn')).toBeInTheDocument();
  });

  it('shows an Install toggle for kokoro (fs-21: weights fetched at install time, not bundled)', async () => {
    renderManager();
    const kokoro = await screen.findByTestId('model-row-kokoro');
    expect(within(kokoro).getByTestId('model-install-toggle-kokoro')).toBeInTheDocument();
  });

  it('reduces the bottom card to the Ollama analyzer only — no TTS/ASR installer headings', async () => {
    renderManager();
    const card = await screen.findByTestId('account-models-card');
    expect(
      within(card).getByRole('heading', { name: /Local analyzer \(Ollama\)/i, level: 3 }),
    ).toBeInTheDocument();
    expect(within(card).queryByRole('heading', { name: /Coqui XTTS v2/i, level: 3 })).toBeNull();
    expect(within(card).queryByRole('heading', { name: /Qwen3-TTS \(bespoke/i, level: 3 })).toBeNull();
    expect(within(card).queryByRole('heading', { name: /Whisper ASR/i, level: 3 })).toBeNull();
  });
});

const ANALYZER_ITEM_FIXTURE = {
  id: 'ollama:qwen36-castwright:latest' as const,
  kind: 'analyzer' as const,
  label: 'qwen36-castwright:latest',
  present: true,
  sizeBytes: 4_700_000_000,
  diskPath: null,
  loaded: false,
  isDefaultEngine: false,
  isFallbackEngine: false,
  removable: true,
  updatable: true,
};

describe('ModelManagerView — per-model keep-alive control', () => {
  it('renders the analyzer keep-alive and saves the full merged map on edit', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        ...INVENTORY.items,
        { ...ANALYZER_ITEM_FIXTURE, keepAliveSeconds: 0, keepAliveIsOverride: false },
      ],
    });
    putUserSettings.mockResolvedValue(SETTINGS_FIXTURE);

    renderManager({ analyzerKeepAliveByModel: { 'qwen3.5:4b': 120 } });

    const field = (await screen.findByTestId(
      'keepalive-ollama:qwen36-castwright:latest',
    )) as HTMLInputElement;
    expect(field).toHaveValue(0);
    fireEvent.change(field, { target: { value: '300' } });
    fireEvent.blur(field);

    await waitFor(() =>
      expect(putUserSettings).toHaveBeenCalledWith({
        analyzerKeepAliveByModel: { 'qwen3.5:4b': 120, 'qwen36-castwright:latest': 300 },
      }),
    );
  });

  it('shows no reset button when keepAliveIsOverride is false', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        ...INVENTORY.items,
        { ...ANALYZER_ITEM_FIXTURE, keepAliveSeconds: 300, keepAliveIsOverride: false },
      ],
    });
    renderManager();
    await screen.findByTestId('keepalive-ollama:qwen36-castwright:latest');
    expect(
      screen.queryByTestId('keepalive-reset-ollama:qwen36-castwright:latest'),
    ).toBeNull();
  });

  it('reset button deletes the model key from the map and saves', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        ...INVENTORY.items,
        { ...ANALYZER_ITEM_FIXTURE, keepAliveSeconds: 300, keepAliveIsOverride: true },
      ],
    });
    putUserSettings.mockResolvedValue(SETTINGS_FIXTURE);
    renderManager({
      analyzerKeepAliveByModel: { 'qwen36-castwright:latest': 300, 'qwen3.5:4b': 120 },
    });

    const resetBtn = await screen.findByTestId(
      'keepalive-reset-ollama:qwen36-castwright:latest',
    );
    fireEvent.click(resetBtn);

    await waitFor(() =>
      expect(putUserSettings).toHaveBeenCalledWith({
        analyzerKeepAliveByModel: { 'qwen3.5:4b': 120 },
      }),
    );
  });

  /* Regression: the field is a silent autosave with no Save button of its
     own. Pressing Enter — the natural "commit" gesture — must save without
     first tabbing/clicking away, or the typed value is lost on reload. */
  it('saves on Enter without an explicit blur', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        ...INVENTORY.items,
        { ...ANALYZER_ITEM_FIXTURE, keepAliveSeconds: 0, keepAliveIsOverride: false },
      ],
    });
    putUserSettings.mockResolvedValue(SETTINGS_FIXTURE);
    renderManager({ analyzerKeepAliveByModel: { 'qwen3.5:4b': 120 } });

    const field = (await screen.findByTestId(
      'keepalive-ollama:qwen36-castwright:latest',
    )) as HTMLInputElement;
    fireEvent.change(field, { target: { value: '90' } });
    fireEvent.keyDown(field, { key: 'Enter' });

    await waitFor(() =>
      expect(putUserSettings).toHaveBeenCalledWith({
        analyzerKeepAliveByModel: { 'qwen3.5:4b': 120, 'qwen36-castwright:latest': 90 },
      }),
    );
  });

  it('flashes a Saved confirmation after a keep-alive save', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        ...INVENTORY.items,
        { ...ANALYZER_ITEM_FIXTURE, keepAliveSeconds: 0, keepAliveIsOverride: false },
      ],
    });
    putUserSettings.mockResolvedValue(SETTINGS_FIXTURE);
    renderManager();

    const field = await screen.findByTestId('keepalive-ollama:qwen36-castwright:latest');
    fireEvent.change(field, { target: { value: '90' } });
    fireEvent.blur(field);

    expect(
      await screen.findByTestId('keepalive-saved-ollama:qwen36-castwright:latest'),
    ).toBeInTheDocument();
  });

  it('clears the keep-alive-saved confirmation timeout on unmount to prevent setState after unmount', async () => {
    /* Regression: the setTimeout flashing/clearing the keep-alive-saved
       confirmation was never cleared on unmount — the same unguarded-timer
       shape fixed elsewhere in this PR (AccountView, ModelSettingsForm,
       ShareLinkModal, WorkspacePathRow, PairDeviceModal's CopyRow,
       SettingsAccordionWithNav, and EditBookMetaModal's tag-suggestions
       close). This is the row vitest itself named when the original leak
       crashed the pre-fix CI run. Capture the exact setTimeout(..., 2000)
       call's id via a spy and assert clearTimeout is invoked with THAT id
       on unmount. */
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        ...INVENTORY.items,
        { ...ANALYZER_ITEM_FIXTURE, keepAliveSeconds: 0, keepAliveIsOverride: false },
      ],
    });
    putUserSettings.mockResolvedValue(SETTINGS_FIXTURE);
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const { unmount } = renderManager();

    const field = await screen.findByTestId('keepalive-ollama:qwen36-castwright:latest');
    fireEvent.change(field, { target: { value: '90' } });
    fireEvent.blur(field);
    await waitFor(() => expect(putUserSettings).toHaveBeenCalled());

    const savedCallIndex = setTimeoutSpy.mock.calls.findIndex((call) => call[1] === 2000);
    expect(savedCallIndex).toBeGreaterThanOrEqual(0);
    const savedTimeoutId = setTimeoutSpy.mock.results[savedCallIndex]?.value;

    unmount();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(savedTimeoutId);
  });
});

describe('ModelManagerView - unreadable settings file (#3625)', () => {
  const KEEPALIVE = 'keepalive-ollama:qwen36-castwright:latest';
  const withAnalyzerRow = () =>
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [...INVENTORY.items, { ...ANALYZER_ITEM_FIXTURE, keepAliveSeconds: 0, keepAliveIsOverride: true }],
    });

  it('keep-alive edits and the reset pill send no PUT while the file is unreadable', async () => {
    withAnalyzerRow();
    putUserSettings.mockClear();
    renderManager({ settingsFileUnreadable: true, analyzerKeepAliveByModel: { 'qwen36-castwright:latest': 60 } });
    const field = (await screen.findByTestId(KEEPALIVE)) as HTMLInputElement;
    expect(field).toBeDisabled();
    fireEvent.change(field, { target: { value: '90' } });
    fireEvent.blur(field);
    const reset = screen.getByTestId('keepalive-reset-ollama:qwen36-castwright:latest');
    expect(reset).toBeDisabled();
    fireEvent.click(reset);
    expect(putUserSettings).not.toHaveBeenCalled();
  });

  it('offers Retry, which re-fetches the settings and re-enables keep-alive once they read', async () => {
    withAnalyzerRow();
    vi.mocked(api.getUserSettings).mockResolvedValue({ ...SETTINGS_FIXTURE, settingsFileUnreadable: false });
    renderManager({ settingsFileUnreadable: true });
    const field = await screen.findByTestId(KEEPALIVE);
    expect(field).toBeDisabled();
    fireEvent.click(screen.getByTestId('model-manager-settings-retry'));
    await waitFor(() => expect(screen.getByTestId(KEEPALIVE)).toBeEnabled());
    expect(screen.queryByTestId('model-manager-settings-retry')).toBeNull();
  });
});

describe('ModelManagerView — back-to-Admin breadcrumb', () => {
  it('renders the back-to-Admin button', async () => {
    renderManager();
    const btn = screen.getByTestId('model-manager-back-to-admin');
    expect(btn).toBeInTheDocument();
    expect(btn).toHaveTextContent('← Admin');
  });

  it('dispatches openAdmin when the back button is clicked', async () => {
    const { store } = renderManager();
    const btn = screen.getByTestId('model-manager-back-to-admin');
    fireEvent.click(btn);
    expect(store.getState().ui.stage).toMatchObject({ kind: 'admin' });
  });
});

describe('ModelManagerView — health honesty + repair + tier grouping', () => {
  it('package-missing row shows "Needs repair" and disables Load', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'qwen-base',
          kind: 'tts',
          label: 'Qwen3-TTS Base (0.6B)',
          present: true,
          sizeBytes: 1_283_457_024,
          diskPath: 'hub/models--Qwen',
          loaded: false,
          installState: 'package-missing',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
      ],
    });
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base');
    expect(within(row).getByText(/needs repair/i)).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /load model/i })).toBeNull();
  });

  /* #2533 — whisper has no models-status entry (MODELS_STATUS_ENGINE_BY_ID
     excludes it), so it's the row where installState is the ONLY signal —
     the general-purpose consumer this 5th state exists for. Without this
     change's frontend half (ResidencyBadge/ModelRow not updated to handle the
     new server value), a 'package-broken' row (present:true, weights on disk)
     would fall through ResidencyBadge's checks to the plain "Installed"
     badge, silently reading as fine even though the package can't import. */
  it('package-broken row shows "Needs repair" and labels the installer "Repair", not "Installed"/"Update"', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'whisper',
          kind: 'asr',
          label: 'Whisper ASR (faster-whisper)',
          present: true,
          sizeBytes: 141_000_000,
          diskPath: 'models/whisper',
          loaded: false,
          installState: 'package-broken',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
      ],
    });
    renderManager();
    const row = await screen.findByTestId('model-row-whisper');
    expect(within(row).getByText(/needs repair/i)).toBeInTheDocument();
    expect(within(row).queryByText(/^installed$/i)).toBeNull();
    expect(within(row).getByTestId('model-install-toggle-whisper')).toHaveTextContent(/Repair/);
  });

  /* #2010 (m1) — the everyday "package uninstalled, weights still on disk"
     cell: inventory's disk-only installState still says 'package-missing',
     but the live probe has confirmed the fault is 'missing' (never
     installed), not 'broken'. Before this fix the badge read installState
     alone and said "Needs repair" right next to an "Install" toggle — badge
     and button disagreeing about which fault this row has. Assert BOTH the
     badge and the toggle here, not just one, so a fix that repoints only one
     of them can't pass. */
  it('a live-confirmed "missing" fault renders "Not installed" on the badge, agreeing with the Install toggle', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'qwen-base',
          kind: 'tts',
          label: 'Qwen3-TTS Base (0.6B)',
          present: true,
          sizeBytes: 1_283_457_024,
          diskPath: 'hub/models--Qwen',
          loaded: false,
          installState: 'package-missing',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
      ],
    });
    vi.mocked(api.getModelsStatus).mockResolvedValue({
      ...MODELS_STATUS,
      engines: {
        ...MODELS_STATUS.engines,
        qwen: { state: 'package-missing', packageBroken: true, packageFault: 'missing' },
      },
    });
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base');
    await waitFor(() =>
      expect(within(row).getByTestId('model-install-toggle-qwen-base')).toHaveTextContent(/Install/),
    );
    expect(within(row).getByTestId('model-install-toggle-qwen-base')).not.toHaveTextContent(/Repair/);
    expect(within(row).getByText(/not installed/i)).toBeInTheDocument();
    expect(within(row).queryByText(/needs repair/i)).toBeNull();
  });

  it('weights-missing row shows "Weights missing"', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'kokoro',
          kind: 'tts',
          label: 'Kokoro v1',
          present: true,
          sizeBytes: null,
          diskPath: 'server/tts-sidecar/voices/kokoro',
          loaded: false,
          installState: 'weights-missing',
          isDefaultEngine: true,
          isFallbackEngine: true,
          removable: false,
          updatable: true,
        },
      ],
    });
    renderManager();
    const row = await screen.findByTestId('model-row-kokoro');
    expect(within(row).getByText(/weights missing/i)).toBeInTheDocument();
  });

  it('package-missing row labels the installer action "Repair"', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'qwen-base',
          kind: 'tts',
          label: 'Qwen3-TTS Base (0.6B)',
          present: true,
          sizeBytes: 1_283_457_024,
          diskPath: 'hub/models--Qwen',
          loaded: false,
          installState: 'package-missing',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
      ],
    });
    /* The toggle label now derives from models-status (the same source the card
       body reads, #1647) — set qwen package-missing there too so it stays Repair. */
    vi.mocked(api.getModelsStatus).mockResolvedValue({
      ...MODELS_STATUS,
      engines: { ...MODELS_STATUS.engines, qwen: { state: 'package-missing', packageBroken: false, packageFault: 'ok' } },
    });
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base');
    expect(within(row).getByTestId('model-install-toggle-qwen-base')).toHaveTextContent(/Repair/);
  });

  /* #2010 (Major 2) — packageFault is now the single source of the
     install-vs-repair verb, so it must win over both packageBroken and the
     disk-only `state` when the sidecar has live-confirmed the package is
     genuinely missing. Before this fix, engineInstallLabel read packageBroken
     (which fires for state 'ready' whenever the live probe disagrees with
     disk at all, missing or broken alike) and labeled this row "Repair" while
     the Setup checker's matching copy already said "Install", contradicting
     the button — the exact regression independent review found. */
  it('a live-confirmed "missing" fault labels the installer action "Install", not "Repair", even when state is "ready"', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'qwen-base',
          kind: 'tts',
          label: 'Qwen3-TTS Base (0.6B)',
          present: true,
          sizeBytes: 1_283_457_024,
          diskPath: 'hub/models--Qwen',
          loaded: false,
          installState: 'ready',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
      ],
    });
    vi.mocked(api.getModelsStatus).mockResolvedValue({
      ...MODELS_STATUS,
      engines: { ...MODELS_STATUS.engines, qwen: { state: 'ready', packageBroken: true, packageFault: 'missing' } },
    });
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base');
    await waitFor(() =>
      expect(within(row).getByTestId('model-install-toggle-qwen-base')).toHaveTextContent(/Install/),
    );
    expect(within(row).getByTestId('model-install-toggle-qwen-base')).not.toHaveTextContent(/Repair/);
  });

  /* Regression (#1647): the toggle label and the installer card body must derive
     from ONE source (models-status) so the two 30s polls can't momentarily
     disagree on wording. Here the inventory poll says qwen is 'ready' (which the
     old inventory-sourced label rendered as "Update") while models-status reports
     'package-missing' — the label must follow models-status ("Repair"). */
  it('toggle label follows models-status, not a lagging inventory poll', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'qwen-base',
          kind: 'tts',
          label: 'Qwen3-TTS Base (0.6B)',
          present: true,
          sizeBytes: 1_283_457_024,
          diskPath: 'hub/models--Qwen',
          loaded: false,
          installState: 'ready',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
      ],
    });
    vi.mocked(api.getModelsStatus).mockResolvedValue({
      ...MODELS_STATUS,
      engines: { ...MODELS_STATUS.engines, qwen: { state: 'package-missing', packageBroken: false, packageFault: 'ok' } },
    });
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base');
    await waitFor(() =>
      expect(within(row).getByTestId('model-install-toggle-qwen-base')).toHaveTextContent(/Repair/),
    );
    expect(within(row).getByTestId('model-install-toggle-qwen-base')).not.toHaveTextContent(/Update/);
  });

  it('Repair→onInstalled triggers api.restartSidecar for a package-missing row', async () => {
    vi.mocked(api.restartSidecar).mockResolvedValue(undefined as never);
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'qwen-base',
          kind: 'tts',
          label: 'Qwen3-TTS Base (0.6B)',
          present: true,
          sizeBytes: 1_283_457_024,
          diskPath: 'hub/models--Qwen',
          loaded: false,
          installState: 'package-missing',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
      ],
    });
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base');

    /* Open the Repair installer panel. */
    fireEvent.click(within(row).getByTestId('model-install-toggle-qwen-base'));

    /* The mocked QwenInstall stub renders once models-status resolves; clicking
       it fires onInstalled(). */
    const installBtn = await within(row).findByTestId('mock-qwen-install-btn');
    fireEvent.click(installBtn);

    /* The onInstalled handler for a package-missing row calls api.restartSidecar. */
    await waitFor(() => expect(api.restartSidecar).toHaveBeenCalledTimes(1));
  });

  it('Update completion does NOT call api.restartSidecar for a normal installed row', async () => {
    /* qwen-base with installState "ready" (not package-missing) — Update path. */
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'qwen-base',
          kind: 'tts',
          label: 'Qwen3-TTS Base (0.6B)',
          present: true,
          sizeBytes: 1_283_457_024,
          diskPath: 'hub/models--Qwen',
          loaded: false,
          installState: 'ready',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
      ],
    });
    renderManager();
    const row = await screen.findByTestId('model-row-qwen-base');

    /* Open the Update panel and trigger onInstalled. */
    fireEvent.click(within(row).getByTestId('model-install-toggle-qwen-base'));
    fireEvent.click(await within(row).findByTestId('mock-qwen-install-btn'));

    /* restartSidecar must NOT be called on a normal update. */
    await waitFor(() => expect(api.getModelInventory).toHaveBeenCalledTimes(2)); // initial + onChanged refetch
    expect(api.restartSidecar).not.toHaveBeenCalled();
  });

  it('renders an integrity chip per state', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'kokoro',
          kind: 'tts',
          label: 'Kokoro v1',
          present: true,
          sizeBytes: 346_030_080,
          diskPath: 'server/tts-sidecar/voices/kokoro',
          loaded: true,
          installState: 'loaded',
          isDefaultEngine: true,
          isFallbackEngine: true,
          removable: true,
          updatable: true,
          integrity: 'unpinned',
        },
        {
          id: 'qwen-base',
          kind: 'tts',
          label: 'Qwen3-TTS Base (0.6B)',
          present: true,
          sizeBytes: 1_283_457_024,
          diskPath: 'hub/models--Qwen',
          loaded: false,
          installState: 'ready',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
          integrity: 'verified',
        },
      ],
    });
    renderManager();
    const kokoro = await screen.findByTestId('model-row-kokoro');
    expect(within(kokoro).getByText(/unpinned/i)).toBeInTheDocument();
    const qwen = screen.getByTestId('model-row-qwen-base');
    expect(within(qwen).getByText(/verified/i)).toBeInTheDocument();
  });

  it('groups TTS rows under Standard and Optional add-ons subheadings', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'kokoro',
          kind: 'tts',
          label: 'Kokoro v1',
          present: true,
          sizeBytes: 346_030_080,
          diskPath: 'server/tts-sidecar/voices/kokoro',
          loaded: true,
          installState: 'loaded',
          tier: 'standard',
          isDefaultEngine: true,
          isFallbackEngine: true,
          removable: true,
          updatable: true,
        },
        {
          id: 'coqui',
          kind: 'tts',
          label: 'Coqui XTTS v2',
          present: false,
          sizeBytes: null,
          diskPath: 'voices/coqui',
          loaded: false,
          installState: 'not-installed',
          tier: 'secondary',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: false,
          updatable: true,
        },
      ],
    });
    renderManager();
    const board = await screen.findByTestId('model-inventory');
    expect(within(board).getByText(/^Standard$/i)).toBeInTheDocument();
    expect(within(board).getByText(/optional add-ons/i)).toBeInTheDocument();
  });

  it('gives analyzer (Ollama) and ASR rows their own subheadings, not lumped under Optional add-ons', async () => {
    mockInventory.mockResolvedValue({
      ...INVENTORY,
      items: [
        {
          id: 'coqui',
          kind: 'tts',
          label: 'Coqui XTTS v2',
          present: true,
          sizeBytes: 1_800_000_000,
          diskPath: 'voices/coqui',
          loaded: false,
          installState: 'ready',
          tier: 'secondary',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
        {
          id: 'whisper',
          kind: 'asr',
          label: 'Whisper ASR (faster-whisper)',
          present: true,
          sizeBytes: 141_000_000,
          diskPath: 'models/whisper',
          loaded: false,
          installState: 'ready',
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
        {
          id: 'ollama:gemma4-e4b-8gb:latest',
          kind: 'analyzer',
          label: 'gemma4-e4b-8gb:latest',
          present: true,
          sizeBytes: 5_700_000_000,
          diskPath: null,
          loaded: false,
          isDefaultEngine: false,
          isFallbackEngine: false,
          removable: true,
          updatable: true,
        },
      ],
    });
    renderManager();
    const board = await screen.findByTestId('model-inventory');
    /* Analyzer (Ollama) rows live under their OWN heading. */
    const analyzerHeading = within(board).getByText(/analyzer models/i);
    expect(analyzerHeading).toBeInTheDocument();
    /* ASR rows get their own heading too. */
    expect(within(board).getByText(/speech recognition/i)).toBeInTheDocument();
    /* The Ollama row sits under the Analyzer heading, NOT the Optional add-ons
       (Coqui) group — assert it's the analyzer group that contains the row. */
    const analyzerGroup = analyzerHeading.closest('div');
    expect(
      within(analyzerGroup as HTMLElement).getByTestId('model-row-ollama:gemma4-e4b-8gb:latest'),
    ).toBeInTheDocument();
  });
});

describe('ModelManagerView — settings form accordion shell', () => {
  it('renders settings as named accordion sections and Save still dispatches the patch', async () => {
    putUserSettings.mockResolvedValue(SETTINGS_FIXTURE);
    const user = userEvent.setup();
    renderManager();

    /* All five accordion section headers are visible (defaultOpen=true). The nav
       rail also renders buttons with the same labels; use getAllByRole to allow
       multiple matches and confirm at least one is the aria-expanded section toggle. */
    const defaultsBtns = await screen.findAllByRole('button', { name: /defaults for new books/i });
    expect(defaultsBtns.length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /two-model analyzer split/i }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /voice engine/i }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /server configuration/i }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /install \/ update analyzer/i }).length).toBeGreaterThan(0);

    /* Controls inside the sections are accessible (sections start open). */
    expect(screen.getByTestId('account-auto-start-sidecar')).toBeInTheDocument();
    expect(screen.getByTestId('account-sidecar-url')).toBeInTheDocument();

    /* Save still dispatches the patch. */
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(putUserSettings).toHaveBeenCalledTimes(1));
  });

  it('renders exactly ONE side-nav rail covering both inventory and settings sections', async () => {
    /* Regression: the Model Manager wrapped ModelSettingsForm (which has its own
       SettingsAccordion) inside a second accordion, so two separate nav rails of
       different sizes rendered. The form is now embedded — one rail lists Device
       + Installed models + the form's sections together. */
    renderManager();
    await screen.findByTestId('model-inventory');

    /* One nav rail, one mobile jump-select — not two of each. */
    expect(screen.getAllByRole('navigation', { name: /settings sections/i })).toHaveLength(1);
    expect(screen.getAllByLabelText('Jump to section')).toHaveLength(1);

    /* That single rail spans inventory AND settings sections. */
    const jump = screen.getByLabelText('Jump to section');
    for (const label of ['Device', 'Installed models', 'Defaults for new books', 'Voice engine']) {
      expect(within(jump).getByRole('option', { name: label })).toBeInTheDocument();
    }
  });
});

describe('ModelManagerView — keep-alive selector is stable before the account fetch (#3722)', () => {
  it('does not trip react-redux\'s "returned a different result" check when analyzerKeepAliveByModel is absent', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { store } = renderManager();
      expect(store.getState().account.analyzerKeepAliveByModel).toBeUndefined();
      const unstable = warn.mock.calls.filter((c) => String(c[0]).includes('returned a different result'));
      expect(unstable).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('ModelManagerView voice engine runtime (#433)', () => {
  it('always offers Rebuild, naming the installed optional engines', async () => {
    /* Only CPU and Apple rebuilds lose Qwen. */
    const runtime: { wantedProfile: string } = MODELS_STATUS.runtime;
    runtime.wantedProfile = 'cpu';
    try {
      renderManager();
      fireEvent.click(await screen.findByRole('button', { name: /^rebuild/i }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Qwen must be installed again');
      expect(dialog).not.toHaveTextContent('Coqui');
    } finally {
      runtime.wantedProfile = 'nvidia';
    }
  });
});

/* #6170 — the Model Manager passes the reason to both cards. */
describe('ModelManagerView — Kokoro on the CPU', () => {
  it.each(['no-build', 'not-installed', null] as const)('tells both cards about %s', async (reason) => {
    vi.mocked(api.getModelsStatus).mockResolvedValue({
      ...MODELS_STATUS,
      runtime: { ...MODELS_STATUS.runtime, kokoroCpuReason: reason },
    });
    renderManager();
    const kokoro = await screen.findByTestId('model-row-kokoro');
    fireEvent.click(within(kokoro).getByTestId('model-install-toggle-kokoro'));
    await within(kokoro).findByText('Kokoro is installed');
    await screen.findByTestId('venv-bootstrap-ready');
    expect(screen.queryAllByText(/runs on the CPU/)).toHaveLength(reason ? 2 : 0);
    expect(screen.queryAllByRole('button', { name: 'Try the GPU again' })).toHaveLength(
      reason === 'not-installed' ? 1 : 0,
    );
  });
});

/* #6170 — the Model Manager's onInstalled restarts the voice engine on a row
   whose package is broken or missing, which would stop a rendering chapter. A
   refused job must not get there, whatever was pressed before it. */
describe('ModelManagerView — a refused Kokoro repair after a GPU retry', () => {
  afterEach(() => {
    vi.mocked(api.getModelsStatus).mockResolvedValue(MODELS_STATUS);
    vi.unstubAllGlobals();
  });

  it.each([
    ['broken', 'package-broken', 'ready', 'Repair Kokoro'],
    ['missing', 'package-missing', 'package-missing', 'Install Kokoro'],
  ] as const)('does not restart the voice engine on a package-%s row', async (fault, rowState, state, button) => {
    const rows = (installState: 'ready' | typeof rowState): ModelInventoryResponse => ({
      ...INVENTORY,
      items: INVENTORY.items.map((i) => (i.id === 'kokoro' ? { ...i, installState } : i)),
    });
    const onCpu = {
      ...MODELS_STATUS,
      runtime: { ...MODELS_STATUS.runtime, kokoroCpuReason: 'not-installed' as const },
    };
    mockInventory.mockResolvedValue(rows('ready'));
    vi.mocked(api.getModelsStatus).mockResolvedValue(onCpu);
    const job = { id: '1', step: null, error: null, ortOutcome: null, kokoroUsable: null };
    const answer = (extra: object) => async () => new Response(JSON.stringify({ ...job, ...extra }));
    const postJob = vi.fn(answer({ status: 'installing', gpuRetry: true }));
    const pollJob = answer({ status: 'installed', gpuRetry: true });
    const offline = global.fetch;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (url === '/api/kokoro/install') return postJob();
      return url === '/api/kokoro/install/1' ? pollJob() : offline(url, init);
    });
    renderManager();
    const row = await screen.findByTestId('model-row-kokoro');
    fireEvent.click(within(row).getByTestId('model-install-toggle-kokoro'));
    const retry = await within(row).findByRole('button', { name: 'Try the GPU again' });

    /* The retry itself succeeds; Kokoro then turns out not to load. */
    mockInventory.mockResolvedValue(rows(rowState));
    vi.mocked(api.getModelsStatus).mockResolvedValue({
      ...onCpu,
      engines: {
        ...MODELS_STATUS.engines,
        kokoro: { state, packageBroken: true, packageFault: fault },
      },
    });
    const refusal = 'Cannot install while a chapter is being generated.';
    postJob.mockImplementationOnce(answer({ status: 'installing', gpuRetry: true }));
    postJob.mockImplementation(answer({ status: 'error', gpuRetry: false, error: refusal }));
    fireEvent.click(retry);
    /* The poll that ends the retry comes 1.5 s later. */
    fireEvent.click(await within(row).findByRole('button', { name: button }, { timeout: 4000 }));
    expect(await within(row).findByText(refusal)).toBeInTheDocument();
    expect(api.restartSidecar).not.toHaveBeenCalled();
  });
});

/* #6605 — the Coqui card's "slow" note, from the sidecar's device prediction. */
describe('ModelManagerView — Coqui on the processor', () => {
  const openCoquiCard = async (info: Partial<AppInfo>) => {
    vi.mocked(api.getAppInfo).mockResolvedValue(info as AppInfo);
    renderManager();
    const row = await screen.findByTestId('model-row-coqui');
    fireEvent.click(within(row).getByTestId('model-install-toggle-coqui'));
    await within(row).findByTestId(/^coqui-install-/);
    await waitFor(() => expect(api.getAppInfo).toHaveBeenCalled());
    await act(async () => {});
    return row;
  };
  const devices = (coqui: 'cpu' | 'mps' | 'cuda' | 'rocm' | null) => ({
    kokoro: 'cpu' as const,
    qwen: 'cpu' as const,
    coqui,
  });

  it('says Coqui is slow when it will run on the processor', async () => {
    const row = await openCoquiCard({ devicesState: 'ready', devices: devices('cpu') });
    expect(within(row).getByTestId('coqui-cpu-slow')).toHaveTextContent(/processor.*slow/i);
  });

  it.each(['mps', 'cuda', 'rocm', null] as const)('says nothing on %s', async (family) => {
    const row = await openCoquiCard({ devicesState: 'ready', devices: devices(family) });
    expect(within(row).queryByTestId('coqui-cpu-slow')).not.toBeInTheDocument();
  });

  it.each(['pending', 'error', null] as const)(
    'says nothing while the device probe is %s',
    async (devicesState) => {
      const row = await openCoquiCard({ devicesState, devices: devices('cpu') });
      expect(within(row).queryByTestId('coqui-cpu-slow')).not.toBeInTheDocument();
    },
  );
});

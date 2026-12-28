/* #1641 — the admin Model settings form mirrors fe-49's analyzer-readiness
   tri-state badge (green = ready + backup / amber = ready, no backup / rose =
   needed), reading the SAME shared setup-readiness diagnosis the wizard uses. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import { accountSlice } from '../store/account-slice';
import { uiSlice } from '../store/ui-slice';
import { chaptersSlice } from '../store/chapters-slice';
import { librarySlice } from '../store/library-slice';
import { configSlice } from '../store/config-slice';
import { ModelSettingsForm } from './model-settings-form';
import { api, type SetupReadiness, type BlockerDiagnosis } from '../lib/api';

vi.mock('../lib/api', () => ({
  api: {
    getOllamaHealth: vi
      .fn()
      .mockResolvedValue({ status: 'reachable', url: '(mock)', models: [], pullable: [] }),
    getSetupReadiness: vi.fn(),
    putUserSettings: vi.fn(),
    putGeminiKey: vi.fn(),
    getGpuDevices: vi.fn().mockResolvedValue({ devices: [], cpu: true }),
    previewAnalyzerEndpointModels: vi.fn(),
    getAppInfo: vi.fn().mockResolvedValue({ container: false }),
  },
}));

/* Stub the raw-fetch installers so their mount-time /detect probes don't fire
   against an absent backend — this suite tests only the readiness badge. */
vi.mock('./ollama-install', () => ({
  OllamaInstall: ({ onChecked }: { onChecked?: () => void }) => (
    <div data-testid="mock-ollama-install">
      <button type="button" onClick={onChecked}>
        mock found
      </button>
    </div>
  ),
}));
vi.mock('./model-pull-status', () => ({
  ModelPullStatus: ({
    health,
    inContainer,
    onRefresh,
  }: {
    health?: { status: string } | null;
    inContainer?: boolean;
    onRefresh?: () => void;
  }) => (
    <div
      data-testid="mock-model-pull-status"
      data-health={health?.status}
      data-in-container={String(inContainer)}
    >
      <button type="button" onClick={onRefresh}>
        mock refresh
      </button>
    </div>
  ),
}));

const PASS: BlockerDiagnosis = { status: 'pass', cause: 'pass', message: '', remediation: '' };

function readinessWith(analyzer: BlockerDiagnosis): SetupReadiness {
  return {
    ready: analyzer.status !== 'fail',
    completedAt: null,
    blockers: { sidecar: PASS, ffmpeg: PASS, tts: PASS, analyzer },
    info: { gpu: '', vramTotalMb: null },
    speechCheck: { mode: 'off', library: 'not-needed' },
  };
}

function renderForm(account: Partial<ReturnType<typeof accountSlice.getInitialState>> = {}) {
  const store = configureStore({
    reducer: { account: accountSlice.reducer, ui: uiSlice.reducer, chapters: chaptersSlice.reducer, library: librarySlice.reducer, config: configSlice.reducer },
    preloadedState: { account: { ...accountSlice.getInitialState(), ...account } },
  });
  const view = render(
    <Provider store={store}>
      <ModelSettingsForm embedded />
    </Provider>,
  );
  return { ...view, store };
}

describe('ModelSettingsForm — unreadable settings file (#3625)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('disables Save and sends no PUT while settingsFileUnreadable', async () => {
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
    renderForm({ settingsFileUnreadable: true, hydrated: true });
    const save = await screen.findByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(api.putUserSettings).not.toHaveBeenCalled();
  });

  it('Save is enabled once the file reads again', async () => {
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
    renderForm({ settingsFileUnreadable: false, hydrated: true });
    expect(await screen.findByRole('button', { name: 'Save changes' })).toBeEnabled();
  });
});

describe('ModelSettingsForm — analyzer readiness badge (fe-49 mirror #1641)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows a green "Analyzer ready" chip when the analyzer passes', async () => {
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
    renderForm();
    const badge = await screen.findByTestId('admin-analyzer-readiness');
    expect(within(badge).getByText('Analyzer ready')).toBeInTheDocument();
    // pass carries no message line.
    expect(within(badge).queryByText(/no backup|needed/i)).toBeNull();
  });

  it('shows an amber "no backup" chip on warn, with the message', async () => {
    vi.mocked(api.getSetupReadiness).mockResolvedValue(
      readinessWith({
        status: 'warn',
        cause: 'pass',
        message: 'Analyzer ready — no backup analyzer configured.',
        remediation: '',
      }),
    );
    renderForm();
    const badge = await screen.findByTestId('admin-analyzer-readiness');
    expect(within(badge).getByText('Analyzer ready — no backup')).toBeInTheDocument();
    expect(within(badge).getByText(/no backup analyzer configured/i)).toBeInTheDocument();
    expect(badge.querySelector('[data-blocker-status="warn"]')).not.toBeNull();
  });

  it('shows a rose "Analyzer needed" chip + remediation message on fail', async () => {
    vi.mocked(api.getSetupReadiness).mockResolvedValue(
      readinessWith({
        status: 'fail',
        cause: 'no-gemini-key',
        message: 'No Gemini API key is configured.',
        remediation: 'Enter a Gemini API key in Advanced Settings.',
      }),
    );
    renderForm();
    const badge = await screen.findByTestId('admin-analyzer-readiness');
    expect(within(badge).getByText('Analyzer needed')).toBeInTheDocument();
    expect(within(badge).getByText('No Gemini API key is configured.')).toBeInTheDocument();
    expect(badge.querySelector('[data-blocker-status="fail"]')).not.toBeNull();
  });
});

describe('ModelSettingsForm — fallback lives in Advanced Settings (#3084 P30)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
  });

  it('has no Cloud fallback row, and the engine sublabel points to Advanced Settings → Analyzer fallback', async () => {
    renderForm();
    expect(await screen.findByText(/Advanced Settings → Analyzer fallback/)).toBeInTheDocument();
    expect(screen.queryByTestId('account-allow-cloud-fallback')).toBeNull();
    expect(screen.queryByText('Cloud fallback')).toBeNull();
    expect(screen.getByRole('option', { name: 'Local Ollama (default — on-device)' })).toBeInTheDocument();
  });

  it('saving never writes allowCloudFallback', async () => {
    vi.mocked(api.putUserSettings).mockImplementation(
      async (patch) =>
        ({ ...accountSlice.getInitialState(), ...(patch as object) }) as never,
    );
    renderForm();
    fireEvent.change(await screen.findByTestId('account-sidecar-url'), {
      target: { value: 'http://localhost:9001' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(vi.mocked(api.putUserSettings)).toHaveBeenCalled());
    expect(vi.mocked(api.putUserSettings).mock.calls[0][0]).not.toHaveProperty('allowCloudFallback');
  });

  it('clears the save-confirmation timeout on unmount to prevent setState after unmount', async () => {
    /* Regression: the setTimeout inside onSave was never cleared here (unlike
       the sibling AccountView, which already guards this) — the timeout kept
       running after the component unmounted and tried to call setShowSaved on
       jsdom's window after it had been torn down for a later test file.
       A timer-count assertion is too fragile here: sibling effects (readiness
       polling, etc.) own unrelated timers that come and go independently, so
       counting the total proves nothing about THIS timeout specifically.
       Instead, capture the exact setTimeout(..., 2400) call's id and assert
       clearTimeout is invoked with THAT id on unmount — precise regardless of
       how many other timers exist, and false before the fix (no cleanup
       effect existed, so this id is never passed to clearTimeout at all). */
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    vi.mocked(api.putUserSettings).mockImplementation(
      async (patch) => ({ ...accountSlice.getInitialState(), ...(patch as object) }) as never,
    );
    const { unmount } = renderForm();

    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(vi.mocked(api.putUserSettings)).toHaveBeenCalled();
    });

    const confirmCallIndex = setTimeoutSpy.mock.calls.findIndex((call) => call[1] === 2400);
    expect(confirmCallIndex).toBeGreaterThanOrEqual(0);
    const confirmTimeoutId = setTimeoutSpy.mock.results[confirmCallIndex]?.value;

    unmount();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(confirmTimeoutId);
  });
});

describe('ModelSettingsForm — analysis model and engine move together (#3710 F2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
    vi.mocked(api.putUserSettings).mockImplementation(
      async (patch) => ({ ...accountSlice.getInitialState(), ...(patch as object) }) as never,
    );
  });

  const LAB = {
    id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', concurrency: 1, requestCeilingMs: 1_800_000,
    structuredOutput: 'schema', reasoningStyle: 'not_controllable', reasoning: 'model-default', maxOutputTokens: 0, contextTokens: 32768,
  };

  it('picking an endpoint model saves analysisEngine: openai with it', async () => {
    renderForm({
      analyzerEndpoints: [LAB],
      analyzerCatalog: {
        groups: [{ kind: 'endpoint', id: 'lab', label: 'Lab', status: 'ok', models: [{ id: 'openai:lab::qwen3', label: 'qwen3', engine: 'openai', model: 'qwen3', structuredOutput: { mode: 'schema', dropped: [], label: 'schema' }, testPlan: { configured: 2, all: 3, attempts: 3 } }] }],
      },
    } as never);
    const select = await screen.findByTestId('account-default-analysis-model');
    fireEvent.change(select, { target: { value: 'openai:lab::qwen3' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(vi.mocked(api.putUserSettings)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.putUserSettings).mock.calls[0][0]).toMatchObject({
      defaultAnalysisModel: 'openai:lab::qwen3',
      analysisEngine: 'openai',
    });
  });
});

describe('ModelSettingsForm — analyzer picker group keys (#3710 M4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
  });

  it('an endpoint named "Ollama" does not collide with the built-in Ollama group', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderForm({
        analyzerEndpoints: [{ id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', concurrency: 1, requestCeilingMs: 1_800_000, structuredOutput: 'schema', reasoningStyle: 'not_controllable', reasoning: 'model-default', maxOutputTokens: 0, contextTokens: 32768 }],
        analyzerCatalog: {
          groups: [{ kind: 'endpoint', id: 'ollama', label: 'Ollama', status: 'ok', models: [{ id: 'openai:ollama::qwen3', label: 'qwen3', engine: 'openai', model: 'qwen3', structuredOutput: { mode: 'schema', dropped: [], label: 'schema' }, testPlan: { configured: 2, all: 3, attempts: 3 } }] }],
        },
      } as never);
      await screen.findByTestId('account-default-analysis-model');
      const duplicateKeyWarnings = errors.mock.calls.filter((c) => String(c[0]).includes('same key'));
      expect(duplicateKeyWarnings).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe('ModelSettingsForm — Analyzer engine sublabel (#6222)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
  });

  // Voice design can send text to Google while analysis stays local, so no text
  // on this form may promise that nothing leaves the computer. The first
  // assertion anchors the row, so a deleted sublabel cannot pass the second.
  it('renders the row text and nowhere says nothing leaves the computer', () => {
    const { container } = renderForm();
    expect(
      screen.getByText(/Local routes analysis through the Ollama daemon on this machine/),
    ).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/nothing leaves/i);
  });
});

describe('ModelSettingsForm — Voice engine URL sublabel (#2632 N22)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
  });

  it('tells the user to leave the field blank for the bundled voice engine (#2639)', async () => {
    renderForm();
    const input = await screen.findByTestId('account-sidecar-url');
    const fieldText = input.closest('label')?.textContent ?? '';
    expect(fieldText).toMatch(/Leave blank to use/);
  });

  // #2632 N43 — a negative-only assertion passes vacuously if the sublabel prop
  // is deleted outright, so the test above anchors the copy that must be present
  // and this one pins that the pre-#2639 "blank breaks the save" warning is gone.
  it('no longer tells the user not to leave the field blank (#2639)', async () => {
    renderForm();
    const input = await screen.findByTestId('account-sidecar-url');
    const fieldText = input.closest('label')?.textContent ?? '';
    expect(fieldText).toMatch(/Voice engine endpoint used to generate speech/);
    expect(fieldText).not.toMatch(/do not leave it blank/i);
  });

  // #2632 N37 — the sublabel used to claim the value shown below (the
  // input's placeholder) is "derived from LOCAL_TTS_PORT". The placeholder
  // is a hardcoded literal, never updated from LOCAL_TTS_PORT, and hidden
  // once the field is populated — the sentence was false, and falsest in
  // exactly the per-worktree scenario #2632 exists for. It's also shipped
  // copy: "LOCAL_TTS_PORT" / "this checkout" are repo jargon a packaged-app
  // end user has never seen.
  it('does not claim the value below is derived from LOCAL_TTS_PORT, and avoids repo jargon', async () => {
    renderForm();
    const input = await screen.findByTestId('account-sidecar-url');
    const fieldText = input.closest('label')?.textContent ?? '';
    expect(fieldText).not.toMatch(/shown below/i);
    expect(fieldText).not.toMatch(/LOCAL_TTS_PORT/);
    expect(fieldText).not.toMatch(/this checkout/i);
  });
});

describe('ModelSettingsForm — nullable sidecarUrl wire contract (#2639 task 2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    /* The Settings section renders the analyzer-readiness badge the moment it
       mounts, and the mount-time readiness poll must resolve. PASS comes from
       readinessWith above. */
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
    vi.mocked(api.putUserSettings).mockImplementation(
      async (patch) => ({ ...accountSlice.getInitialState(), ...(patch as object) }) as never,
    );
  });

  it('renders with sidecarUrl: null — the input value is the empty string', async () => {
    renderForm({ sidecarUrl: null, hydrated: true });
    const input = await screen.findByTestId('account-sidecar-url');
    expect(input).toHaveValue('');
  });

  it('saving an unrelated change with sidecarUrl: null also sends sidecarUrl: null', async () => {
    renderForm({ sidecarUrl: null, hydrated: true });
    const workers = await screen.findByTestId('account-generation-workers');
    fireEvent.change(workers, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(vi.mocked(api.putUserSettings)).toHaveBeenCalledTimes(1));
    const patch = vi.mocked(api.putUserSettings).mock.calls[0][0] as Record<string, unknown>;
    expect(patch.generationWorkers).toBe(3);
    expect(patch.sidecarUrl).toBeNull();
  });

  it('with sidecarUrl: null the field is blank and the hint names the resolved address', async () => {
    renderForm({ sidecarUrl: null, resolvedSidecarUrl: 'http://127.0.0.1:9010', hydrated: true });
    const input = await screen.findByTestId('account-sidecar-url');
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', 'Automatic (http://127.0.0.1:9010)');
  });

  it('saving an unrelated change never sends the resolved address as a choice', async () => {
    renderForm({ sidecarUrl: null, resolvedSidecarUrl: 'http://127.0.0.1:9010', hydrated: true });
    const workers = await screen.findByTestId('account-generation-workers');
    fireEvent.change(workers, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(vi.mocked(api.putUserSettings)).toHaveBeenCalledTimes(1));
    const patch = vi.mocked(api.putUserSettings).mock.calls[0][0] as Record<string, unknown>;
    expect(patch.generationWorkers).toBe(3);
    expect(patch.sidecarUrl).toBeNull();
  });

  it('with no resolvedSidecarUrl in the response the hint is empty', async () => {
    renderForm({ sidecarUrl: null, resolvedSidecarUrl: undefined, hydrated: true });
    const input = await screen.findByTestId('account-sidecar-url');
    expect(input).toHaveAttribute('placeholder', '');
  });

  it('clearing a stored URL makes the form dirty and saving sends sidecarUrl: null', async () => {
    renderForm({ sidecarUrl: 'http://localhost:9001', hydrated: true });
    const save = await screen.findByRole('button', { name: 'Save changes' });
    /* Clean render: not dirty — the PrimaryButton is the ghost variant. */
    expect(save.className).toMatch(/bg-transparent/);
    const input = screen.getByTestId('account-sidecar-url');
    expect(input).toHaveValue('http://localhost:9001');
    fireEvent.change(input, { target: { value: '' } });
    /* Dirty: the button flips to the dark variant the moment the cleared
       text no longer matches the stored choice. */
    expect(save.className).toMatch(/text-canvas/);
    fireEvent.click(save);
    await waitFor(() => expect(vi.mocked(api.putUserSettings)).toHaveBeenCalledTimes(1));
    const patch = vi.mocked(api.putUserSettings).mock.calls[0][0] as Record<string, unknown>;
    expect(patch.sidecarUrl).toBeNull();
  });

  it('typing a URL sends that string', async () => {
    renderForm({ sidecarUrl: null, hydrated: true });
    const input = await screen.findByTestId('account-sidecar-url');
    fireEvent.change(input, { target: { value: 'http://127.0.0.1:9101' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(vi.mocked(api.putUserSettings)).toHaveBeenCalledTimes(1));
    const patch = vi.mocked(api.putUserSettings).mock.calls[0][0] as Record<string, unknown>;
    expect(patch.sidecarUrl).toBe('http://127.0.0.1:9101');
  });

  it('with sidecarUrl: null and no other change the form is not dirty', async () => {
    renderForm({ sidecarUrl: null, hydrated: true });
    const save = await screen.findByRole('button', { name: 'Save changes' });
    /* The PrimaryButton's variant is dirty's only observable: dark (
       text-canvas) when dirty, ghost (bg-transparent) when clean. The raw
       text '' must compare equal to the stored null. */
    expect(save.className).toMatch(/bg-transparent/);
    expect(save.className).not.toMatch(/text-canvas/);
  });
});

describe('ModelSettingsForm — Automatic analysis model (#5127, plan 301 Task 3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
    vi.mocked(api.putUserSettings).mockImplementation(
      async (patch) => ({ ...accountSlice.getInitialState(), ...(patch as object) }) as never,
    );
  });

  const LAB_ENDPOINT = {
    id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', concurrency: 1, requestCeilingMs: 1_800_000,
    structuredOutput: 'schema', reasoningStyle: 'not_controllable', reasoning: 'model-default', maxOutputTokens: 0, contextTokens: 32768,
  };
  const LAB_CATALOG = {
    groups: [{ kind: 'endpoint', id: 'lab', label: 'Lab', status: 'ok', models: [{ id: 'openai:lab::qwen3', label: 'qwen3', engine: 'openai', model: 'qwen3', structuredOutput: { mode: 'schema', dropped: [], label: 'schema' }, testPlan: { configured: 2, all: 3, attempts: 3 } }] }],
  };

  function renderAutomatic(account: Record<string, unknown> = {}) {
    return renderForm({
      hydrated: true,
      defaultAnalysisModel: null,
      automaticAnalysisModel: 'some:tag',
      analysisEngine: 'local',
      localAnalyzerModels: [{ name: 'gemma3:12b' }, { name: 'qwen3.5:4b' }],
      analyzerEndpoints: [LAB_ENDPOINT],
      analyzerCatalog: LAB_CATALOG,
      ...account,
    } as never);
  }

  const modelSelect = () => screen.getByTestId('account-default-analysis-model') as HTMLSelectElement;
  const engineSelect = () =>
    screen.getByRole('option', { name: 'Gemini API (direct)' }).closest('select') as HTMLSelectElement;
  const saveButton = () => screen.getByRole('button', { name: /save changes/i });
  const pickModel = (value: string) => fireEvent.change(modelSelect(), { target: { value } });
  const pickEngine = (value: string) => fireEvent.change(engineSelect(), { target: { value } });
  const changeSidecarUrl = () =>
    fireEvent.change(screen.getByTestId('account-sidecar-url'), {
      target: { value: 'http://localhost:9001' },
    });
  async function savedPatch() {
    fireEvent.click(saveButton());
    await waitFor(() => expect(vi.mocked(api.putUserSettings)).toHaveBeenCalledTimes(1));
    return vi.mocked(api.putUserSettings).mock.calls[0][0];
  }

  it('with nothing chosen the select sits on a first option reading Automatic (<model>)', () => {
    renderAutomatic();
    expect(modelSelect().value).toBe('');
    expect(modelSelect().options[0].value).toBe('');
    expect(modelSelect().options[0].textContent).toBe('Automatic (some:tag)');
  });

  it('changing another field and saving sends no defaultAnalysisModel key and no analysisEngine key', async () => {
    renderAutomatic();
    changeSidecarUrl();
    const patch = await savedPatch();
    expect(patch).toHaveProperty('sidecarUrl', 'http://localhost:9001');
    expect(patch).not.toHaveProperty('defaultAnalysisModel');
    expect(patch).not.toHaveProperty('analysisEngine');
  });

  it('picking a model on the saved engine sends the model and no analysisEngine key', async () => {
    renderAutomatic();
    pickModel('gemma3:12b');
    const patch = await savedPatch();
    expect(patch).toHaveProperty('defaultAnalysisModel', 'gemma3:12b');
    expect(patch).not.toHaveProperty('analysisEngine');
  });

  it('picking a Gemini model under saved engine local sends the model and analysisEngine: gemini', async () => {
    renderAutomatic();
    pickModel('gemini-3.5-flash-lite');
    const patch = await savedPatch();
    expect(patch).toMatchObject({
      defaultAnalysisModel: 'gemini-3.5-flash-lite',
      analysisEngine: 'gemini',
    });
  });

  it('changing only the engine select sends analysisEngine and no defaultAnalysisModel key', async () => {
    renderAutomatic();
    pickEngine('gemini');
    const patch = await savedPatch();
    expect(patch).toHaveProperty('analysisEngine', 'gemini');
    expect(patch).not.toHaveProperty('defaultAnalysisModel');
  });

  it('picking Automatic over a stored model is dirty, relabels, and sends null with no analysisEngine key', async () => {
    renderAutomatic({ defaultAnalysisModel: 'gemma3:12b' });
    expect(saveButton().className).toMatch(/bg-transparent/);
    pickModel('');
    expect(saveButton().className).not.toMatch(/bg-transparent/);
    const labelBeforeSave = screen.getByTestId('analyzer-default-model-label').textContent;
    const patch = await savedPatch();
    expect(patch).toHaveProperty('defaultAnalysisModel', null);
    expect(patch).not.toHaveProperty('analysisEngine');
    expect(labelBeforeSave).toBe('Automatic (some:tag)');
  });

  it('picking Automatic under saved engine gemini leaves the engine alone', async () => {
    renderAutomatic({ analysisEngine: 'gemini', defaultAnalysisModel: 'gemini-3.5-flash-lite' });
    pickModel('');
    expect(engineSelect().value).toBe('gemini');
    const patch = await savedPatch();
    expect(patch).toHaveProperty('defaultAnalysisModel', null);
    expect(patch).not.toHaveProperty('analysisEngine');
  });

  it('with null and no other change the form is not dirty', () => {
    renderAutomatic();
    /* A clean form keeps Save in the ghost variant. */
    expect(saveButton().className).toMatch(/bg-transparent/);
  });

  it('an unsaved engine switch to gemini makes the option read plain Automatic', () => {
    renderAutomatic();
    pickEngine('gemini');
    expect(modelSelect().options[0].textContent).toBe('Automatic');
  });

  it('under openai there is no Automatic option, Save is blocked, and an endpoint pick clears it', async () => {
    renderAutomatic();
    expect(screen.queryByTestId('analysis-model-required')).toBeNull();
    pickEngine('openai');
    expect(within(modelSelect()).queryByRole('option', { name: /^Automatic/ })).toBeNull();
    expect(modelSelect().options[0].textContent).toBe('Choose an endpoint model');
    expect(modelSelect().options[0].disabled).toBe(true);
    expect(modelSelect().value).toBe('');
    expect(screen.getByTestId('analysis-model-required').textContent).toBe(
      'Pick an endpoint model, or change the Analyzer engine.',
    );
    expect(saveButton()).toBeDisabled();
    fireEvent.click(saveButton());
    expect(api.putUserSettings).not.toHaveBeenCalled();

    pickModel('openai:lab::qwen3');
    expect(screen.queryByTestId('analysis-model-required')).toBeNull();
    expect(screen.queryByRole('option', { name: 'Choose an endpoint model' })).toBeNull();
    expect(saveButton()).toBeEnabled();
    const patch = await savedPatch();
    expect(patch).toMatchObject({
      defaultAnalysisModel: 'openai:lab::qwen3',
      analysisEngine: 'openai',
    });
  });

  it('a chosen qwen3.5:4b under engine gemini is displayed as chosen (decision 10)', () => {
    renderAutomatic({ analysisEngine: 'gemini', defaultAnalysisModel: 'qwen3.5:4b' });
    expect(modelSelect().value).toBe('qwen3.5:4b');
    expect(engineSelect().value).toBe('gemini');
  });
});

/* Plan 307 (#433) — inside a container "Install Ollama" cannot work, in Model
   Manager just as in the setup wizard. */
describe('ModelSettingsForm and the container', () => {
  type Info = Awaited<ReturnType<typeof api.getAppInfo>>;
  const appInfo = (container: boolean) => ({ container }) as unknown as Info;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
    vi.mocked(api.getAppInfo).mockResolvedValue(appInfo(false));
  });

  it('outside a container offers Install Ollama and no compose instructions', async () => {
    renderForm();
    expect(await screen.findByTestId('mock-ollama-install')).toBeInTheDocument();
    expect(screen.queryByTestId('analysis-container-ollama')).not.toBeInTheDocument();
    expect(screen.getByTestId('mock-model-pull-status')).toHaveAttribute(
      'data-in-container',
      'false',
    );
  });

  it('in a container never offers Install Ollama and says how to get one', async () => {
    vi.mocked(api.getAppInfo).mockResolvedValue(appInfo(true));
    renderForm();
    const help = await screen.findByTestId('analysis-container-ollama');
    expect(help).toHaveTextContent('COMPOSE_PROFILES=ollama');
    expect(screen.queryByTestId('mock-ollama-install')).not.toBeInTheDocument();
    expect(screen.getByTestId('mock-model-pull-status')).toHaveAttribute('data-in-container', 'true');
  });

  it('refreshes the models panel once the Ollama card finds Ollama (#6138)', async () => {
    const health = (status: 'reachable' | 'unreachable') => ({
      status,
      url: '(mock)',
      models: [],
      pullable: [],
    });
    let running = false;
    vi.mocked(api.getOllamaHealth).mockImplementation(async () =>
      health(running ? 'reachable' : 'unreachable'),
    );
    renderForm();
    const found = await screen.findByRole('button', { name: 'mock found' });
    const panel = screen.getByTestId('mock-model-pull-status');
    await waitFor(() => expect(panel).toHaveAttribute('data-health', 'unreachable'));
    running = true;
    vi.mocked(api.getOllamaHealth).mockClear();
    fireEvent.click(found);
    await waitFor(() => expect(panel).toHaveAttribute('data-health', 'reachable'));
    /* One read for the panel, one for the model pickers. */
    expect(api.getOllamaHealth).toHaveBeenCalledTimes(2);
    vi.mocked(api.getOllamaHealth).mockImplementation(async () => health('reachable'));
  });

  it('a failed Ollama health read leaves no unhandled rejection (#6138)', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    vi.mocked(api.getOllamaHealth).mockImplementation(async () => {
      throw new Error('health down');
    });
    try {
      renderForm();
      fireEvent.click(await screen.findByRole('button', { name: 'mock found' }));
      /* Node reports an unhandled rejection after the microtask queue drains. */
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      vi.mocked(api.getOllamaHealth).mockImplementation(async () => ({
        status: 'reachable' as const,
        url: '(mock)',
        models: [],
        pullable: [],
      }));
    }
  });

  const LAST_SENTENCE =
    'The voice-engine / ASR models (Kokoro, Qwen, Coqui, Whisper) install from their rows in the inventory above.';

  it('outside a container says it installs the Ollama daemon', async () => {
    renderForm();
    await screen.findByTestId('mock-ollama-install');
    expect(
      screen.getByText(
        `Install the Ollama daemon and pull analyzer model weights. ${LAST_SENTENCE}`,
      ),
    ).toBeInTheDocument();
  });

  it('in a container says Ollama is set up in the .env file', async () => {
    vi.mocked(api.getAppInfo).mockResolvedValue(appInfo(true));
    renderForm();
    expect(
      await screen.findByText(
        `Pull analyzer model weights without dropping to a terminal. Ollama runs next to this container and is set up in the .env file. ${LAST_SENTENCE}`,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Install the Ollama daemon/)).not.toBeInTheDocument();
  });

  it('offers neither before /api/info answers', async () => {
    vi.mocked(api.getAppInfo).mockReturnValue(new Promise<Info>(() => {}));
    renderForm();
    /* Wait for the card's other async content, so the absence is not just "too early". */
    await screen.findByTestId('admin-analyzer-readiness');
    expect(screen.queryByTestId('mock-ollama-install')).not.toBeInTheDocument();
    expect(screen.queryByTestId('analysis-container-ollama')).not.toBeInTheDocument();
  });
});

/* #6222 — the note under the Gemini key field in Model Manager. */
describe('ModelSettingsForm — persona writer note', () => {
  const localWriter = {
    engine: 'local',
    label: 'Ollama, qwen3.5:4b',
    problem: null,
    choice: 'automatic' as const,
    lockedByEnv: false,
    sendsChapterTextOnFallback: false,
  };
  const installed = [{ name: 'qwen3.5:4b' }] as ReturnType<
    typeof accountSlice.getInitialState
  >['localAnalyzerModels'];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
    vi.mocked(api.getOllamaHealth).mockResolvedValue({
      status: 'reachable',
      url: '(mock)',
      models: [],
      pullable: [],
    } as never);
  });

  it('sits directly under the Gemini key field', () => {
    renderForm({ personaWriter: localWriter, localAnalyzerModels: installed });
    const note = screen.getByTestId('persona-writer-note');
    expect(note.previousElementSibling).toContainElement(screen.getByLabelText('Gemini API key'));
    expect(note).toHaveTextContent('Without a Gemini key, Ollama, qwen3.5:4b also writes');
  });

  it('on a fresh machine without Ollama says analysis is not set up yet', async () => {
    renderForm({ personaWriter: localWriter, localAnalyzerModels: [] });
    await screen.findByText(/Until one works/);
    const note = screen.getByTestId('persona-writer-note');
    expect(note).toHaveTextContent('Until one works, Castwright cannot write descriptions.');
    expect(note).not.toHaveTextContent('qwen3.5:4b');
  });

  it('claims nothing about installed models before Ollama has answered', () => {
    vi.mocked(api.getOllamaHealth).mockReturnValue(new Promise(() => {}));
    renderForm({ personaWriter: localWriter, localAnalyzerModels: [] });
    expect(screen.getByTestId('persona-writer-note')).not.toHaveTextContent('Until one works');
  });

  it('says a chosen Ollama writer has no model once Ollama has answered', async () => {
    renderForm({ personaWriter: { ...localWriter, choice: 'chosen' }, localAnalyzerModels: [] });
    await screen.findByText(/but Ollama has no model installed/);
  });

  const unreachable = { status: 'unreachable', url: '(mock)', pullable: [] } as never;
  const answered = (store: ReturnType<typeof renderForm>['store']) =>
    waitFor(() => expect(store.getState().account.localAnalyzerModelsKnown).toBe(true));

  it('does not say a chosen Ollama writer has no model while Ollama is unreachable', async () => {
    vi.mocked(api.getOllamaHealth).mockResolvedValue(unreachable);
    const { store } = renderForm({ personaWriter: { ...localWriter, choice: 'chosen' } });
    await answered(store);
    const note = screen.getByTestId('persona-writer-note');
    expect(note).toHaveTextContent(
      'Voice descriptions are written by Ollama, qwen3.5:4b, as set in Advanced settings.',
    );
    expect(note).not.toHaveTextContent('no model installed');
  });

  it('keeps "not set up yet" for an automatic writer while Ollama is unreachable', async () => {
    vi.mocked(api.getOllamaHealth).mockResolvedValue(unreachable);
    const { store } = renderForm({ personaWriter: localWriter });
    await answered(store);
    expect(screen.getByTestId('persona-writer-note')).toHaveTextContent(
      'Until one works, Castwright cannot write descriptions.',
    );
  });

  it('follows "Refresh available models" once Ollama is back', async () => {
    vi.mocked(api.getOllamaHealth).mockResolvedValue(unreachable);
    const { store } = renderForm({ personaWriter: localWriter });
    await answered(store);
    vi.mocked(api.getOllamaHealth).mockResolvedValue({
      status: 'reachable',
      url: '(mock)',
      models: ['qwen3.5:4b'],
      pullable: [],
    } as never);
    fireEvent.click(screen.getByRole('button', { name: 'mock refresh' }));
    await waitFor(() =>
      expect(screen.getByTestId('persona-writer-note')).toHaveTextContent(
        'Ollama, qwen3.5:4b also writes',
      ),
    );
  });

  it('an endpoint writer needs no installed Ollama model', () => {
    renderForm({
      personaWriter: { ...localWriter, engine: 'openai:lab::m0', label: 'Lab, m0' },
      localAnalyzerModels: [],
    });
    expect(screen.getByTestId('persona-writer-note')).toHaveTextContent(
      'Without a Gemini key, Lab, m0 also writes',
    );
  });

  it('changes the text when a key is saved, without a reload', async () => {
    vi.mocked(api.putGeminiKey).mockResolvedValue({
      apiKeyStatus: 'set',
      personaWriter: { ...localWriter, engine: 'gemini', label: 'Gemini' },
    } as never);
    renderForm({ personaWriter: localWriter, localAnalyzerModels: installed });
    fireEvent.change(screen.getByLabelText('Gemini API key'), { target: { value: 'test-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() =>
      expect(screen.getByTestId('persona-writer-note')).toHaveTextContent(
        'With this key, Gemini writes',
      ),
    );
  });
});

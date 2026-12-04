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
  },
}));

/* Stub the raw-fetch installers so their mount-time /detect probes don't fire
   against an absent backend — this suite tests only the readiness badge. */
vi.mock('./ollama-install', () => ({
  OllamaInstall: () => <div data-testid="mock-ollama-install" />,
}));
vi.mock('./model-pull-status', () => ({
  ModelPullStatus: () => <div data-testid="mock-model-pull-status" />,
}));

const PASS: BlockerDiagnosis = { status: 'pass', cause: 'pass', message: '', remediation: '' };

function readinessWith(analyzer: BlockerDiagnosis): SetupReadiness {
  return {
    ready: analyzer.status !== 'fail',
    completedAt: null,
    blockers: { sidecar: PASS, ffmpeg: PASS, tts: PASS, analyzer },
    info: { gpu: '', vramTotalMb: null },
  };
}

function renderForm(account: Partial<ReturnType<typeof accountSlice.getInitialState>> = {}) {
  const store = configureStore({
    reducer: { account: accountSlice.reducer, ui: uiSlice.reducer, chapters: chaptersSlice.reducer, library: librarySlice.reducer, config: configSlice.reducer },
    preloadedState: { account: { ...accountSlice.getInitialState(), ...account } },
  });
  return render(
    <Provider store={store}>
      <ModelSettingsForm embedded />
    </Provider>,
  );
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
    fireEvent.change(await screen.findByPlaceholderText('http://localhost:9000'), {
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

describe('ModelSettingsForm — Voice engine URL sublabel (#2632 N22)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getSetupReadiness).mockResolvedValue(readinessWith(PASS));
  });

  it('never instructs the user to leave the field blank — sidecarUrl is required by the schema and blank 400s the whole save', async () => {
    renderForm();
    const input = await screen.findByTestId('account-sidecar-url');
    const fieldText = input.closest('label')?.textContent ?? '';
    expect(fieldText.toLowerCase()).not.toMatch(/leave blank/);
  });

  // #2632 N43 — the test above (and the one below) are negative-only and pass
  // vacuously if the sublabel prop is deleted outright, which would ship the
  // field with NO guidance at all, including the "don't leave it blank" line
  // RELEASE_NOTES.md:186 advertises. Anchor the copy that must actually be
  // present, not just the jargon that must be absent.
  it('does instruct the user not to leave the field blank', async () => {
    renderForm();
    const input = await screen.findByTestId('account-sidecar-url');
    const fieldText = input.closest('label')?.textContent ?? '';
    expect(fieldText).toMatch(/do not leave it blank/i);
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

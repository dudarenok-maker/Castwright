/* StepDefaults spec — fs-21 wave 2.
   Verifies that the component renders 4 selects (engine, TTS model, analysis
   model, theme) pre-filled from the account slice, and that changing the theme
   select dispatches saveAccountSettings with the new defaultThemePreference. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { accountSlice } from '../../store/account-slice';
import type { SetupReadiness } from '../../lib/api';

// ── mock the API so saveAccountSettings thunk stays in-memory ─────────────

const putUserSettingsMock = vi.fn();

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api');
  return {
    ...actual,
    api: {
      ...actual.api,
      putUserSettings: (patch: unknown) => {
        putUserSettingsMock(patch);
        return Promise.resolve({
          ...accountSlice.getInitialState(),
          ...(patch as Record<string, unknown>),
        });
      },
    },
  };
});

import { StepDefaults } from './step-defaults';

// ── helpers ────────────────────────────────────────────────────────────────

function makeReadiness(overrides: Partial<SetupReadiness> = {}): SetupReadiness {
  return {
    ready: true,
    completedAt: null,
    blockers: {
      sidecar: { status: 'pass', cause: 'pass', message: '', remediation: '' },
      ffmpeg: { status: 'pass', cause: 'pass', message: '', remediation: '' },
      tts: { status: 'pass', cause: 'pass', message: '', remediation: '' },
      analyzer: { status: 'pass', cause: 'pass', message: '', remediation: '' },
    },
    info: { gpu: 'cuda · 1.2 / 8.0 GB', vramTotalMb: null },
    speechCheck: { mode: 'off', library: 'not-needed' },
    ...overrides,
  };
}

function makeStore(
  preloaded: Partial<ReturnType<typeof accountSlice.getInitialState>> = {},
) {
  return configureStore({
    reducer: { account: accountSlice.reducer },
    preloadedState: {
      account: {
        ...accountSlice.getInitialState(),
        ...preloaded,
      } as ReturnType<typeof accountSlice.getInitialState>,
    },
  });
}

function renderStep(overrides: Partial<ReturnType<typeof accountSlice.getInitialState>> = {}) {
  const store = makeStore(overrides);
  render(
    <Provider store={store}>
      <StepDefaults readiness={makeReadiness()} />
    </Provider>,
  );
  return { store };
}

// ── tests ──────────────────────────────────────────────────────────────────

beforeEach(() => {
  putUserSettingsMock.mockReset();
});

describe('StepDefaults', () => {
  it('renders a "Defaults" heading', () => {
    renderStep();
    expect(screen.getByRole('heading', { name: /defaults/i })).toBeInTheDocument();
  });

  it('renders 4 select controls (engine, TTS model, analysis model, theme)', () => {
    renderStep();
    const selects = screen.getAllByRole('combobox');
    expect(selects.length).toBeGreaterThanOrEqual(4);
  });

  it('pre-selects the engine from the account slice defaultTtsEngine', () => {
    renderStep({ defaultTtsEngine: 'gemini' });
    const select = screen.getByLabelText(/voice engine/i) as HTMLSelectElement;
    expect(select.value).toBe('gemini');
  });

  it('pre-selects the analysis model from the account slice', () => {
    renderStep({ defaultAnalysisModel: 'gemma-4-31b-it' });
    const select = screen.getByLabelText(/analysis model/i) as HTMLSelectElement;
    expect(select.value).toBe('gemma-4-31b-it');
  });

  /* #5127 — nothing chosen is shown as Automatic, and can be picked again. */
  it('shows Automatic selected under the frontend defaults', () => {
    renderStep();
    const select = screen.getByLabelText(/analysis model/i) as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(select.selectedOptions[0].textContent).toMatch(/^Automatic/);
  });

  it('picking Automatic dispatches a save with defaultAnalysisModel: null', async () => {
    renderStep();
    const select = screen.getByLabelText(/analysis model/i) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'gemini-3.1-flash-lite' } });
    await waitFor(() => {
      expect(putUserSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({ defaultAnalysisModel: 'gemini-3.1-flash-lite' }),
      );
    });
    await waitFor(() => expect(select.value).toBe('gemini-3.1-flash-lite'));
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => {
      /* Exact: Automatic names no model, so it leaves the engine alone. */
      expect(putUserSettingsMock).toHaveBeenLastCalledWith({ defaultAnalysisModel: null });
    });
    expect(select.value).toBe('');
  });

  it('offers no Automatic under a custom endpoint engine, only a disabled placeholder', () => {
    renderStep({ analysisEngine: 'openai', defaultAnalysisModel: null });
    const select = screen.getByLabelText(/analysis model/i) as HTMLSelectElement;
    expect(select.selectedOptions[0].textContent).toBe('Choose an endpoint model');
    expect(select.selectedOptions[0].disabled).toBe(true);
    expect(screen.queryByRole('option', { name: /^Automatic/ })).toBeNull();
  });

  it('pre-selects the theme from the account slice defaultThemePreference', () => {
    renderStep({ defaultThemePreference: 'dark' });
    const select = screen.getByLabelText(/theme/i) as HTMLSelectElement;
    expect(select.value).toBe('dark');
  });

  it('dispatches saveAccountSettings with defaultThemePreference when theme changes', async () => {
    renderStep({ defaultThemePreference: 'system' });
    const select = screen.getByLabelText(/theme/i) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'light' } });
    await waitFor(() => {
      expect(putUserSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({ defaultThemePreference: 'light' }),
      );
    });
  });

  it('dispatches saveAccountSettings with defaultTtsEngine when engine changes', async () => {
    renderStep({ defaultTtsEngine: 'local' });
    const select = screen.getByLabelText(/voice engine/i) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'gemini' } });
    await waitFor(() => {
      expect(putUserSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({ defaultTtsEngine: 'gemini' }),
      );
    });
  });

  it('dispatches saveAccountSettings with defaultTtsModelKeyExplicit:true when TTS model changes', async () => {
    renderStep({ defaultTtsModelKey: 'kokoro-v1', defaultTtsEngine: 'local' });
    const select = screen.getByLabelText(/voice model/i) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'qwen3-tts-0.6b' } });
    await waitFor(() => {
      expect(putUserSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultTtsModelKey: 'qwen3-tts-0.6b',
          defaultTtsModelKeyExplicit: true,
        }),
      );
    });
  });

  it('picking a local (":") tag saves analysisEngine=local', async () => {
    renderStep({ localAnalyzerModels: [{ name: 'qwen3.5:4b' }] });
    const select = screen.getByLabelText(/analysis model/i) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'qwen3.5:4b' } });
    await waitFor(() => {
      expect(putUserSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultAnalysisModel: 'qwen3.5:4b',
          analysisEngine: 'local',
        }),
      );
    });
  });

  it('picking a Gemini id saves analysisEngine=gemini', async () => {
    renderStep({ defaultAnalysisModel: 'gemma-4-31b-it' });
    const select = screen.getByLabelText(/analysis model/i) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'gemini-3.1-flash-lite' } });
    await waitFor(() => {
      expect(putUserSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultAnalysisModel: 'gemini-3.1-flash-lite',
          analysisEngine: 'gemini',
        }),
      );
    });
  });

  /* #3084 PR 3d — endpoint ids are now selectable (3d.4/3d.4a lift the P23
     refusals), so picking one saves analysisEngine=openai like any other id.
     The picker still can't render an endpoint option on its own (3c/3d add
     that elsewhere); this simulates one being present in the local list. */
  it('picking an endpoint id saves analysisEngine=openai', async () => {
    renderStep({
      defaultAnalysisModel: 'gemma-4-31b-it',
      localAnalyzerModels: [{ name: 'openai:lab::qwen3:30b' }],
    });
    const select = screen.getByLabelText(/analysis model/i) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'openai:lab::qwen3:30b' } });
    await waitFor(() => {
      expect(putUserSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultAnalysisModel: 'openai:lab::qwen3:30b',
          analysisEngine: 'openai',
        }),
      );
    });
  });
});

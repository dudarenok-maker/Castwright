// Pairs with docs/features/archive/95-analysing-multi-model-ui.md

import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { accountSlice } from '../../store/account-slice';
import { uiSlice, uiActions } from '../../store/ui-slice';
import { StickyAnalysisBar } from './sticky-analysis-bar';

function mount(
  props: React.ComponentProps<typeof StickyAnalysisBar>,
  accountOverrides?: Partial<ReturnType<typeof accountSlice.getInitialState>>,
) {
  const store = configureStore({
    reducer: { account: accountSlice.reducer },
    preloadedState: {
      account: { ...accountSlice.getInitialState(), ...accountOverrides },
    },
  });
  return render(
    <Provider store={store}>
      <StickyAnalysisBar {...props} />
    </Provider>,
  );
}

describe('StickyAnalysisBar', () => {
  it('renders the phase-0 chip + label + active-model chip + Pause button while streaming', () => {
    const onPauseOrResume = vi.fn();
    mount({
      activePhaseId: 0,
      conn: 'streaming',
      isRunning: true,
      hasStartedOnce: true,
      isAnalyzerReady: true,
      onPauseOrResume,
    });
    const phaseChip = screen.getByTestId('sticky-phase-chip');
    expect(phaseChip.textContent).toContain('Phase 0');
    expect(phaseChip.textContent).toContain('Detecting characters');

    /* The phase-0 model chip mounts inside the bar with the streaming state. */
    expect(screen.getByTestId('phase-model-chip-0').getAttribute('data-phase-state')).toBe(
      'streaming',
    );

    const button = screen.getByTestId('sticky-pause-button');
    expect(button.textContent).toBe('Pause analysis');
    fireEvent.click(button);
    expect(onPauseOrResume).toHaveBeenCalledOnce();
  });

  it('reads "Starting…" on the model chip until the server names the model (#5156)', () => {
    mount({
      activePhaseId: 0,
      conn: 'streaming',
      isRunning: true,
      hasStartedOnce: true,
      isAnalyzerReady: true,
      onPauseOrResume: vi.fn(),
    });
    expect(screen.getByTestId('phase-model-chip-0').textContent).toContain('Starting…');
  });

  it('switches the chip + button when Phase 1 is active', () => {
    mount({
      activePhaseId: 1,
      conn: 'streaming',
      isRunning: true,
      hasStartedOnce: true,
      isAnalyzerReady: true,
      onPauseOrResume: vi.fn(),
    });
    const phaseChip = screen.getByTestId('sticky-phase-chip');
    expect(phaseChip.textContent).toContain('Phase 1');
    expect(phaseChip.textContent).toContain('Parsing and attribution');
    expect(screen.getByTestId('phase-model-chip-1')).toBeTruthy();
    /* Phase-0 chip must no longer mount once the active phase advances. */
    expect(screen.queryByTestId('phase-model-chip-0')).toBeNull();
  });

  it('labels the button "Resume analysis" when started-once and currently idle', () => {
    mount({
      activePhaseId: 0,
      conn: 'idle',
      isRunning: false,
      hasStartedOnce: true,
      isAnalyzerReady: true,
      onPauseOrResume: vi.fn(),
    });
    expect(screen.getByTestId('sticky-pause-button').textContent).toBe('Resume analysis');
  });

  it('labels the button "Start analysis" before the first click and "Waiting…" when analyzer not ready', () => {
    const { rerender } = mount({
      activePhaseId: 0,
      conn: 'idle',
      isRunning: false,
      hasStartedOnce: false,
      isAnalyzerReady: true,
      onPauseOrResume: vi.fn(),
    });
    expect(screen.getByTestId('sticky-pause-button').textContent).toBe('Start analysis');

    rerender(
      <Provider store={configureStore({ reducer: { account: accountSlice.reducer } })}>
        <StickyAnalysisBar
          activePhaseId={0}
          conn="idle"
          isRunning={false}
          hasStartedOnce={false}
          isAnalyzerReady={false}
          onPauseOrResume={vi.fn()}
        />
      </Provider>,
    );
    const btn = screen.getByTestId('sticky-pause-button');
    expect(btn.textContent).toBe('Waiting for analyzer…');
    expect((btn as HTMLButtonElement).disabled).toBe(true);
  });

  it('uses `position: sticky` with top-16 so the browser handles the pin without JS', () => {
    mount({
      activePhaseId: 0,
      conn: 'streaming',
      isRunning: true,
      hasStartedOnce: true,
      isAnalyzerReady: true,
      onPauseOrResume: vi.fn(),
    });
    const bar = screen.getByTestId('sticky-analysis-bar');
    /* Class-list assertion: the implementation MUST stay CSS-only. If a
       future refactor swaps to an IntersectionObserver, this assertion
       fails fast and points the reviewer at the regression plan. */
    expect(bar.className).toContain('sticky');
    expect(bar.className).toContain('top-16');
  });

  it('shows the server-reported model on the chip when one has arrived (#4916)', () => {
    /* The store's default says qwen3.5:4b (local); the job really ran
       gemma-4-26b-a4b-it on Gemini. PhaseModelChip prefers serverModel
       over the Redux-derived selection — the same rule the phase cards
       rely on — so the bar's header chip must read the Gemma label, not
       the saved local default (the #4916 report: chip read
       "Qwen3.5 4B (local)" while the run used the Gemma model). */
    mount(
      {
        activePhaseId: 0,
        conn: 'streaming',
        isRunning: true,
        hasStartedOnce: true,
        isAnalyzerReady: true,
        onPauseOrResume: vi.fn(),
        serverModel: 'gemma-4-26b-a4b-it',
      },
      { defaultAnalysisModel: 'qwen3.5:4b' },
    );
    const chip = screen.getByTestId('phase-model-chip-0');
    expect(chip.textContent).toContain('Gemma 4 26B');
    expect(chip.textContent).not.toContain('Qwen3.5 4B');
  });

  it('does not name the per-run phase pick before the server reports a model (#5156)', () => {
    /* No serverModel yet (pre-first-event, or a Retry before its first
       event): the bar is live, so neither the manuscript's per-run pick nor
       the account default may be presented as the running model. */
    const store = configureStore({
      reducer: { account: accountSlice.reducer, ui: uiSlice.reducer },
      preloadedState: {
        account: { ...accountSlice.getInitialState(), defaultAnalysisModel: 'qwen3.5:4b' },
      },
    });
    store.dispatch(
      uiActions.setPhaseModelPick({ manuscriptId: 'm1', phaseId: 0, modelId: 'gemma-4-26b-a4b-it' }),
    );
    render(
      <Provider store={store}>
        <StickyAnalysisBar
          activePhaseId={0}
          conn="streaming"
          isRunning
          hasStartedOnce
          isAnalyzerReady
          onPauseOrResume={vi.fn()}
          manuscriptId="m1"
        />
      </Provider>,
    );
    const chip = screen.getByTestId('phase-model-chip-0');
    expect(chip.textContent).toContain('Starting…');
    expect(chip.textContent).not.toContain('Gemma 4 26B');
    expect(chip.textContent).not.toContain('Qwen3.5 4B');
  });
});

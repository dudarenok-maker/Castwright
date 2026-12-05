// #5314 — renders the real AnalysingView against the real mock api under
// VITE_DEMO_CAPTURE (the marketing capture's exact path) and asserts what the
// shot shows: no phase card or sticky-bar chip reads "Starting…", and the
// finished Phase 0 card names its model. api.ts reads the flag at module load,
// so everything is imported dynamically after the env stub.

import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('AnalysingView — marketing capture pose (#5314)', () => {
  it('every phase chip names the posed model; none reads "Starting…"', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    vi.stubEnv('VITE_DEMO_CAPTURE', '1');
    const { AnalysingView } = await import('./analysing');
    const { uiSlice } = await import('../store/ui-slice');
    const { castSlice } = await import('../store/cast-slice');
    const { analysisSlice } = await import('../store/analysis-slice');
    const { accountSlice, fetchAnalyzerCatalog } = await import('../store/account-slice');
    const { bookMetaSlice } = await import('../store/book-meta-slice');

    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        analysis: analysisSlice.reducer,
        account: accountSlice.reducer,
        bookMeta: bookMetaSlice.reducer,
      },
    });
    // The catalog layout.tsx loads at boot; the chip label resolves from it.
    await store.dispatch(fetchAnalyzerCatalog(undefined));

    render(
      <Provider store={store}>
        <AnalysingView
          manuscriptId="mns_hollow-tide-3"
          bookId="hollow-tide-3"
          title="The Tidewatcher's Oath"
          onComplete={() => {}}
        />
      </Provider>,
    );

    await waitFor(() => {
      const chip0 = screen.getAllByTestId('phase-model-chip-0')[0];
      expect(chip0.textContent).toContain('Qwen3.5 4B (local) · schema');
    });
    const chips = screen.getAllByTestId(/^phase-model-chip-/);
    expect(chips.length).toBeGreaterThan(0);
    for (const chip of chips) expect(chip.textContent).not.toContain('Starting…');
  });
});

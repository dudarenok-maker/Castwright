/* #4948 (plan 312) — the card's Assign button: it opens the picker, gives focus
   back when the dialog closes, and is locked with a hint for a voice that cannot
   be assigned. */

import { describe, it, expect, vi } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { fireEvent, render, screen } from '@testing-library/react';
import type { VoiceLibraryEntry } from '../../store/voice-library-slice';

const listVoiceLibrary = vi.fn();

vi.mock('../../lib/api', () => ({
  api: {
    listVoiceLibrary: () => listVoiceLibrary(),
    getLibrary: () => new Promise(() => {}),
  },
}));

import { MyVoicesSection } from './my-voices-section';
import { uiSlice } from '../../store/ui-slice';
import { librarySlice } from '../../store/library-slice';
import { voiceLibrarySlice } from '../../store/voice-library-slice';

const base = {
  name: 'Harbour',
  tags: [],
  pinned: false,
  engines: {},
  provenance: 'designed',
};
const consent = { personName: 'Mum', relationship: 'self' };

function renderWith(entry: Partial<VoiceLibraryEntry>) {
  const voice = { ...base, voiceUuid: 'v1', ...entry } as unknown as VoiceLibraryEntry;
  listVoiceLibrary.mockResolvedValue({ voices: [voice] });
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      library: librarySlice.reducer,
      voiceLibrary: voiceLibrarySlice.reducer,
    },
  });
  render(
    <Provider store={store}>
      <MyVoicesSection />
    </Provider>,
  );
  return screen.findByTestId('voice-library-assign-v1');
}

describe('Assign on a My voices card', () => {
  it.each([
    ['designed', {}],
    ['imported', { provenance: 'imported' }],
    ['cloned', { provenance: 'cloned', master: {}, consent }],
    ['linked copy', { provenance: 'cloned', clonedFrom: 'v0' }],
  ] as const)('opens the picker for a %s voice', async (_label, entry) => {
    const button = await renderWith(entry as Partial<VoiceLibraryEntry>);
    expect(button).not.toHaveAttribute('aria-disabled');
    fireEvent.click(button);
    expect(screen.getByRole('dialog', { name: 'Assign Harbour' })).toBeInTheDocument();
  });

  it('gives focus back to the card when the dialog closes', async () => {
    const button = await renderWith({});
    fireEvent.click(button);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(button);
  });

  it.each([
    [
      'revoked',
      { provenance: 'cloned', master: {}, consent: { ...consent, revokedAt: 'x' } },
      /consent/i,
    ],
    ['clone with no recording and no original', { provenance: 'cloned' }, /no recording/i],
  ] as const)('is disabled with a hint for a %s voice', async (_label, entry, words) => {
    const button = await renderWith(entry as unknown as Partial<VoiceLibraryEntry>);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(words);
    expect(screen.getByTestId('voice-library-assign-hint-v1')).toBeVisible();
    fireEvent.click(button);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

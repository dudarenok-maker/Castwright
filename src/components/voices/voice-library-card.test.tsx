/* fs-38 Wave 1, Task 15 — VoiceLibraryCard.
   Covers engine-readiness chips per `engines.qwen.status` fixture, the
   inline tag editor (add on Enter / remove on ×) and pin toggle dispatching
   the Task 13 `patchEntry` thunk (optimistic — asserted against the store,
   not just the api spy), the "My voice" provenance marker for a designed
   entry, the onAssign/onEdit callback props, and the preview-play button
   calling `api.sampleLibraryVoice`. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { voiceLibrarySlice, type VoiceLibraryEntry } from '../../store/voice-library-slice';
import { uiSlice } from '../../store/ui-slice';
import { VoiceLibraryCard } from './voice-library-card';
import type { TtsModelKey } from '../../lib/types';

const patchVoiceLibrary = vi.fn();
const sampleLibraryVoice = vi.fn();
const listVoiceLibrary = vi.fn(() => Promise.resolve({ voices: [] }));

vi.mock('../../lib/api', () => ({
  api: {
    patchVoiceLibrary: (...args: unknown[]) => patchVoiceLibrary(...args),
    sampleLibraryVoice: (...args: unknown[]) => sampleLibraryVoice(...args),
    listVoiceLibrary: () => listVoiceLibrary(),
  },
}));

function makeEntry(overrides: Partial<VoiceLibraryEntry> = {}): VoiceLibraryEntry {
  return {
    voiceUuid: 'lib-1',
    name: 'Captain Halloran',
    provenance: 'designed',
    tags: ['narrator'],
    pinned: false,
    engines: { qwen: { status: 'ready' } },
    createdAt: '2026-06-01T09:00:00.000Z',
    updatedAt: '2026-06-01T09:00:00.000Z',
    ...overrides,
  };
}

function renderCard(
  entry: VoiceLibraryEntry,
  props: {
    onAssign?: (e: VoiceLibraryEntry) => void;
    onEdit?: (e: VoiceLibraryEntry) => void;
  } = {},
  ttsModelKey?: TtsModelKey,
) {
  const store = configureStore({
    reducer: { voiceLibrary: voiceLibrarySlice.reducer, ui: uiSlice.reducer },
    preloadedState: {
      voiceLibrary: {
        entries: [entry],
        status: 'ready' as const,
        designPending: false,
        clonePending: false,
        lastFetchedAt: Date.now(),
      },
      ui: ttsModelKey ? { ...uiSlice.getInitialState(), ttsModelKey } : uiSlice.getInitialState(),
    },
  });
  render(
    <Provider store={store}>
      <VoiceLibraryCard entry={entry} {...props} />
    </Provider>,
  );
  return store;
}

beforeEach(() => {
  vi.clearAllMocks();
  listVoiceLibrary.mockResolvedValue({ voices: [] });
});

describe('VoiceLibraryCard', () => {
  it.each([
    ['ready', 'Qwen ✓'],
    ['stale', 'Qwen ⟳'],
    ['failed', 'Qwen ⚠'],
  ] as const)('renders the %s engine-readiness chip', (status, label) => {
    const entry = makeEntry({ engines: { qwen: { status } } });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-engine-qwen-${entry.voiceUuid}`)).toHaveTextContent(
      label,
    );
  });

  /* fs-38 Wave 3c, Task 28 — a second, independent engine chip for Coqui,
     sourced from `entry.engines.xtts` (the manifest slot; the label/testid
     say "coqui", never "xtts" — labels must say Coqui, not XTTS). */
  it('renders a Coqui chip from entry.engines.xtts, labelled "Coqui" not "XTTS"', () => {
    const entry = makeEntry({ engines: { qwen: { status: 'ready' }, xtts: { status: 'ready' } } });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-engine-coqui-${entry.voiceUuid}`)).toHaveTextContent(
      'Coqui ✓',
    );
  });

  /* One chip per POPULATED engine only — an entry with only qwen shows no
     coqui chip, and vice versa. This is the discriminating half of the
     "both chips render" test above: a component that always rendered a
     fixed pair of chips (or defaulted an absent engine to some status)
     would still pass that test but fail this one. */
  it('shows only the qwen chip when engines.xtts is absent', () => {
    const entry = makeEntry({ engines: { qwen: { status: 'ready' } } });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-engine-qwen-${entry.voiceUuid}`)).toBeInTheDocument();
    expect(
      screen.queryByTestId(`voice-library-engine-coqui-${entry.voiceUuid}`),
    ).not.toBeInTheDocument();
  });

  it('shows only the coqui chip when engines.qwen is absent', () => {
    const entry = makeEntry({ engines: { xtts: { status: 'ready' } } });
    renderCard(entry);
    expect(
      screen.queryByTestId(`voice-library-engine-qwen-${entry.voiceUuid}`),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId(`voice-library-engine-coqui-${entry.voiceUuid}`)).toBeInTheDocument();
  });

  /* [DELTA-I6] — designed entries can carry an xtts slot too (Wave 3c), but
     `deriveClonedVoiceState` is cloned-only (its `!entry.master` broken rule
     keys on a field designed entries never have). A designed card must show
     both engine chips with no broken/repairable verdict at all — the
     discriminating assertion is the ABSENCE of the clonestate testid, which
     a version of ProvenanceMarker that (wrongly) called
     deriveClonedVoiceState for designed entries would render anyway
     (master is undefined here, which that function reads as "broken"). */
  it('a designed card with an xtts slot shows both engine chips and no broken verdict', () => {
    const entry = makeEntry({
      provenance: 'designed',
      engines: { qwen: { status: 'ready' }, xtts: { status: 'ready' } },
    });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-engine-qwen-${entry.voiceUuid}`)).toHaveTextContent(
      'Qwen ✓',
    );
    expect(screen.getByTestId(`voice-library-engine-coqui-${entry.voiceUuid}`)).toHaveTextContent(
      'Coqui ✓',
    );
    expect(
      screen.queryByTestId(`voice-library-clonestate-${entry.voiceUuid}`),
    ).not.toBeInTheDocument();
  });

  it('shows the "My voice" provenance marker for a designed entry', () => {
    const entry = makeEntry({ provenance: 'designed' });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-provenance-${entry.voiceUuid}`)).toHaveTextContent(
      'My voice',
    );
  });

  it('renders the language chip when languageCode is set', () => {
    const entry = makeEntry({ languageCode: 'ru' });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-language-${entry.voiceUuid}`)).toHaveTextContent('ru');
  });

  it('adding a tag on Enter dispatches patchEntry (optimistic update lands immediately)', async () => {
    patchVoiceLibrary.mockResolvedValue(makeEntry({ tags: ['narrator', 'gruff'] }));
    const entry = makeEntry({ tags: ['narrator'] });
    const store = renderCard(entry);
    const input = screen.getByTestId(`voice-library-tag-input-${entry.voiceUuid}`);
    fireEvent.change(input, { target: { value: 'gruff' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(store.getState().voiceLibrary.entries[0].tags).toEqual(['narrator', 'gruff']);
    await waitFor(() =>
      expect(patchVoiceLibrary).toHaveBeenCalledWith(entry.voiceUuid, {
        tags: ['narrator', 'gruff'],
      }),
    );
  });

  it('removing a tag on × dispatches patchEntry (optimistic update lands immediately)', async () => {
    patchVoiceLibrary.mockResolvedValue(makeEntry({ tags: [] }));
    const entry = makeEntry({ tags: ['narrator'] });
    const store = renderCard(entry);
    fireEvent.click(screen.getByTestId(`voice-library-tag-remove-${entry.voiceUuid}-narrator`));
    expect(store.getState().voiceLibrary.entries[0].tags).toEqual([]);
    await waitFor(() =>
      expect(patchVoiceLibrary).toHaveBeenCalledWith(entry.voiceUuid, { tags: [] }),
    );
  });

  it('pin toggle dispatches patchEntry (optimistic update lands immediately)', async () => {
    patchVoiceLibrary.mockResolvedValue(makeEntry({ pinned: true }));
    const entry = makeEntry({ pinned: false });
    const store = renderCard(entry);
    fireEvent.click(screen.getByTestId(`voice-library-pin-${entry.voiceUuid}`));
    expect(store.getState().voiceLibrary.entries[0].pinned).toBe(true);
    await waitFor(() =>
      expect(patchVoiceLibrary).toHaveBeenCalledWith(entry.voiceUuid, { pinned: true }),
    );
  });

  it('fires onAssign / onEdit with the entry when their buttons are clicked', () => {
    const entry = makeEntry();
    const onAssign = vi.fn();
    const onEdit = vi.fn();
    renderCard(entry, { onAssign, onEdit });
    fireEvent.click(screen.getByTestId(`voice-library-assign-${entry.voiceUuid}`));
    fireEvent.click(screen.getByTestId(`voice-library-edit-${entry.voiceUuid}`));
    expect(onAssign).toHaveBeenCalledWith(entry);
    expect(onEdit).toHaveBeenCalledWith(entry);
  });

  it('does not render Assign/Edit buttons when the callbacks are omitted', () => {
    const entry = makeEntry();
    renderCard(entry);
    expect(screen.queryByTestId(`voice-library-assign-${entry.voiceUuid}`)).not.toBeInTheDocument();
    expect(screen.queryByTestId(`voice-library-edit-${entry.voiceUuid}`)).not.toBeInTheDocument();
  });

  it('preview-play calls api.sampleLibraryVoice with the entry uuid and the session Qwen tier', async () => {
    sampleLibraryVoice.mockResolvedValue({ url: '/preview.mp3' });
    const entry = makeEntry();
    renderCard(entry);
    fireEvent.click(screen.getByTestId(`voice-library-play-${entry.voiceUuid}`));
    await waitFor(() =>
      expect(sampleLibraryVoice).toHaveBeenCalledWith(entry.voiceUuid, {
        modelKey: 'qwen3-tts-0.6b',
      }),
    );
  });

  it('shows the sentence a failed preview rejects with (#5000)', async () => {
    const sentence = 'Not enough GPU memory for qwen (3072MB) — free VRAM or attach a second GPU.';
    sampleLibraryVoice.mockRejectedValue(new Error(sentence));
    renderCard(makeEntry());
    fireEvent.click(screen.getByTestId('voice-library-play-lib-1'));
    expect(await screen.findByText(`⚠ ${sentence}`)).toBeInTheDocument();
  });

  /* Finding 4 (#1842 review) — the default-session test above leaves
     ttsModelKey at DEFAULT_TTS_MODEL ('kokoro-v1'), for which
     modelKeyForEngineChoice('qwen', …) floors to 'qwen3-tts-0.6b' —
     numerically identical to a hardcoded literal. This variant proves the
     session tier actually reaches the call. */
  it('preview-play passes a 1.7B session tier through to api.sampleLibraryVoice', async () => {
    sampleLibraryVoice.mockResolvedValue({ url: '/preview.mp3' });
    const entry = makeEntry();
    renderCard(entry, {}, 'qwen3-tts-1.7b');
    fireEvent.click(screen.getByTestId(`voice-library-play-${entry.voiceUuid}`));
    await waitFor(() =>
      expect(sampleLibraryVoice).toHaveBeenCalledWith(entry.voiceUuid, {
        modelKey: 'qwen3-tts-1.7b',
      }),
    );
  });

  /* GATE 1 [F2] — Preview must sample on an engine that is actually READY.
     This is the exact state Task 28's chips describe as "repairable, not
     broken": Qwen stale/failed, Coqui ready. The button was hardcoded to
     Qwen, so it 409'd ("hasn't been prepared on Qwen yet") on a voice that
     was genuinely playable — the card advertising a Coqui path its own
     Preview couldn't take. */
  it('[F2] preview-play falls back to Coqui when the qwen artifact is stale but xtts is ready', async () => {
    sampleLibraryVoice.mockResolvedValue({ url: '/preview.mp3' });
    const entry = makeEntry({
      engines: { qwen: { status: 'stale' }, xtts: { status: 'ready' } },
    });
    /* A 1.7B session tier deliberately: a fix that merely dropped the
       hardcoded 'qwen' and passed the session key straight through would
       send 'qwen3-tts-1.7b' here and still 409. Only engine selection
       produces 'coqui-xtts-v2'. */
    renderCard(entry, {}, 'qwen3-tts-1.7b');
    fireEvent.click(screen.getByTestId(`voice-library-play-${entry.voiceUuid}`));
    await waitFor(() =>
      expect(sampleLibraryVoice).toHaveBeenCalledWith(entry.voiceUuid, {
        modelKey: 'coqui-xtts-v2',
      }),
    );
  });

  it('[F2] preview-play still prefers Qwen (with its session tier) when both engines are ready', async () => {
    sampleLibraryVoice.mockResolvedValue({ url: '/preview.mp3' });
    const entry = makeEntry({
      engines: { qwen: { status: 'ready' }, xtts: { status: 'ready' } },
    });
    renderCard(entry, {}, 'qwen3-tts-1.7b');
    fireEvent.click(screen.getByTestId(`voice-library-play-${entry.voiceUuid}`));
    await waitFor(() =>
      expect(sampleLibraryVoice).toHaveBeenCalledWith(entry.voiceUuid, {
        modelKey: 'qwen3-tts-1.7b',
      }),
    );
  });

  /* Neither engine ready → keep the pre-existing loud Qwen 409 rather than
     inventing a second failure mode. Pins that the fallback chain terminates
     on qwen, not on 'whichever slot exists'. */
  it('[F2] preview-play stays on Qwen when no engine is ready', async () => {
    sampleLibraryVoice.mockResolvedValue({ url: '/preview.mp3' });
    const entry = makeEntry({
      engines: { qwen: { status: 'failed' }, xtts: { status: 'deriving' } },
    });
    renderCard(entry);
    fireEvent.click(screen.getByTestId(`voice-library-play-${entry.voiceUuid}`));
    await waitFor(() =>
      expect(sampleLibraryVoice).toHaveBeenCalledWith(entry.voiceUuid, {
        modelKey: 'qwen3-tts-0.6b',
      }),
    );
  });
});

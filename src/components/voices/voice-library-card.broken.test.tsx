/* fs-38 Wave 3b2, Task 9 — Broken/Repairable state chip on cloned
   voice-library cards.

   The server (Task 1-8 of this wave) now resolves a cloned voice's Qwen
   model per-chapter and fails loud when it's Broken. This is the frontend
   early-warning: the My-voices library card surfaces the same Broken /
   Repairable state so the user isn't surprised at render time.

   Broken:     consent.revokedAt set, OR master absent, OR
               engines.qwen.status === 'failed'.
   Repairable: engines.qwen.status === 'stale' (self-heals next render).
   Neither:    a healthy cloned entry shows no extra chip. */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { voiceLibrarySlice, type VoiceLibraryEntry } from '../../store/voice-library-slice';
import { uiSlice } from '../../store/ui-slice';
import { VoiceLibraryCard, deriveClonedVoiceState } from './voice-library-card';

const MASTER = {
  clipFile: 'master.wav',
  sampleRate: 24_000,
  durationSeconds: 12,
  transcript: 'demo',
  transcriptSource: 'whisper' as const,
  captureMethod: 'record' as const,
};

const CONSENT = {
  personName: 'Mum',
  relationship: 'family-with-permission' as const,
  permittedUse: 'personal' as const,
  attestedAt: '2026-07-20T00:00:00Z',
  attestedBy: 'me',
};

function makeCloned(overrides: Partial<VoiceLibraryEntry> = {}): VoiceLibraryEntry {
  return {
    voiceUuid: 'c1',
    name: 'Mum',
    provenance: 'cloned',
    tags: [],
    pinned: false,
    engines: { qwen: { status: 'ready' } },
    consent: CONSENT,
    master: MASTER,
    createdAt: 'x',
    updatedAt: 'x',
    ...overrides,
  };
}

function renderCard(entry: VoiceLibraryEntry, others: VoiceLibraryEntry[] = []) {
  const store = configureStore({
    reducer: { voiceLibrary: voiceLibrarySlice.reducer, ui: uiSlice.reducer },
    preloadedState: {
      voiceLibrary: {
        entries: [entry, ...others],
        status: 'ready' as const,
        designPending: false,
        clonePending: false,
        lastFetchedAt: Date.now(),
      },
    },
  });
  render(
    <Provider store={store}>
      <VoiceLibraryCard entry={entry} />
    </Provider>,
  );
}

describe('linked copy (#4952)', () => {
  const COPY = { master: undefined, clonedFrom: 'orig', name: 'Mum (saved)' } as const;

  it('is not "broken" without a master of its own', () => {
    expect(deriveClonedVoiceState(makeCloned(COPY))).toBeNull();
  });

  it('is still "broken" when revoked', () => {
    expect(
      deriveClonedVoiceState(makeCloned({ ...COPY, consent: { ...CONSENT, revokedAt: '2026-07-25T00:00:00Z' } })),
    ).toBe('broken');
  });

  it('renders "Copy of <clone name>" and no Needs-attention chip', () => {
    const entry = makeCloned({ voiceUuid: 'k1', ...COPY });
    renderCard(entry, [makeCloned({ voiceUuid: 'orig', name: 'Mum' })]);
    expect(screen.getByTestId('voice-library-copyof-k1')).toHaveTextContent('Copy of Mum');
    expect(screen.queryByTestId('voice-library-clonestate-k1')).not.toBeInTheDocument();
  });

  it('falls back to "Copy of a cloned voice" when the clone is not in the library', () => {
    const entry = makeCloned({ voiceUuid: 'k1', ...COPY });
    renderCard(entry);
    expect(screen.getByTestId('voice-library-copyof-k1')).toHaveTextContent('Copy of a cloned voice');
  });

  it('a revoked copy still shows Needs attention', () => {
    const entry = makeCloned({ voiceUuid: 'k1', ...COPY, consent: { ...CONSENT, revokedAt: '2026-07-25T00:00:00Z' } });
    renderCard(entry);
    expect(screen.getByTestId('voice-library-clonestate-k1')).toHaveTextContent('Needs attention');
  });
});

describe('deriveClonedVoiceState', () => {
  it('is "broken" when consent.revokedAt is set', () => {
    expect(
      deriveClonedVoiceState(makeCloned({ consent: { ...CONSENT, revokedAt: '2026-07-25T00:00:00Z' } })),
    ).toBe('broken');
  });

  it('is "broken" when master is absent', () => {
    expect(deriveClonedVoiceState(makeCloned({ master: undefined }))).toBe('broken');
  });

  it('is "broken" when engines.qwen.status is "failed"', () => {
    expect(deriveClonedVoiceState(makeCloned({ engines: { qwen: { status: 'failed' } } }))).toBe(
      'broken',
    );
  });

  it('is "repairable" when engines.qwen.status is "stale"', () => {
    expect(deriveClonedVoiceState(makeCloned({ engines: { qwen: { status: 'stale' } } }))).toBe(
      'repairable',
    );
  });

  it('is null for a healthy cloned entry', () => {
    expect(deriveClonedVoiceState(makeCloned())).toBeNull();
  });

  it('is "broken" (not "repairable") when both revoked and stale apply', () => {
    expect(
      deriveClonedVoiceState(
        makeCloned({
          consent: { ...CONSENT, revokedAt: '2026-07-25T00:00:00Z' },
          engines: { qwen: { status: 'stale' } },
        }),
      ),
    ).toBe('broken');
  });

  /* fs-38 Wave 3c, Task 28 — worst-state-wins across engines. A cloned entry
     can now carry a Coqui artifact (`engines.xtts`) alongside Qwen. Coqui is
     the alternate engine, so a failed/stale xtts derive caps out at
     "repairable" — it must NOT brand the whole card broken the way a failed
     *qwen* derive does, since that would wrongly flag a card as permanently
     broken for a book that only uses Qwen. This is the discriminating case:
     engines.qwen stays healthy ('ready') while xtts is the one that failed,
     so a version of this function that (wrongly) treated any engine's
     'failed' status the same way would return 'broken' here instead. */
  it('is "repairable" (not "broken") when engines.xtts.status is "failed" but qwen is healthy', () => {
    expect(
      deriveClonedVoiceState(
        makeCloned({ engines: { qwen: { status: 'ready' }, xtts: { status: 'failed' } } }),
      ),
    ).toBe('repairable');
  });

  /* Residual (review, fs-38 Wave 3c, Task 28) — the two tests above pair a
     failed/stale xtts with a HEALTHY qwen slot. A coqui-only cloned entry
     (no qwen artifact at all — `entry.engines.qwen` absent, not merely
     healthy) exercises `qwenEngineState(undefined)`, which was covered by
     inspection but had no explicit fixture. */
  it('is "repairable" for a coqui-only cloned entry (no qwen artifact) with a failed coqui engine', () => {
    expect(deriveClonedVoiceState(makeCloned({ engines: { xtts: { status: 'failed' } } }))).toBe(
      'repairable',
    );
  });

  it('is "repairable" when engines.xtts.status is "stale" but qwen is healthy', () => {
    expect(
      deriveClonedVoiceState(
        makeCloned({ engines: { qwen: { status: 'ready' }, xtts: { status: 'stale' } } }),
      ),
    ).toBe('repairable');
  });

  it('is "broken" when engines.qwen.status is "failed" even if xtts is healthy (qwen dominates)', () => {
    expect(
      deriveClonedVoiceState(
        makeCloned({ engines: { qwen: { status: 'failed' }, xtts: { status: 'ready' } } }),
      ),
    ).toBe('broken');
  });

  it('is "broken" when consent is revoked even with a healthy xtts engine present', () => {
    expect(
      deriveClonedVoiceState(
        makeCloned({
          consent: { ...CONSENT, revokedAt: '2026-07-25T00:00:00Z' },
          engines: { qwen: { status: 'ready' }, xtts: { status: 'ready' } },
        }),
      ),
    ).toBe('broken');
  });
});

describe('VoiceLibraryCard — cloned Broken/Repairable chip', () => {
  it('shows the danger "Needs attention" chip when consent is revoked', () => {
    const entry = makeCloned({ consent: { ...CONSENT, revokedAt: '2026-07-25T00:00:00Z' } });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-clonestate-${entry.voiceUuid}`)).toHaveTextContent(
      'Needs attention',
    );
  });

  it('shows the danger "Needs attention" chip when engines.qwen.status is failed', () => {
    const entry = makeCloned({ engines: { qwen: { status: 'failed' } } });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-clonestate-${entry.voiceUuid}`)).toHaveTextContent(
      'Needs attention',
    );
  });

  it('shows the danger "Needs attention" chip when master is missing', () => {
    const entry = makeCloned({ master: undefined });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-clonestate-${entry.voiceUuid}`)).toHaveTextContent(
      'Needs attention',
    );
  });

  it('shows the warning "Will re-derive" chip for a stale cloned entry', () => {
    const entry = makeCloned({ engines: { qwen: { status: 'stale' } } });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-clonestate-${entry.voiceUuid}`)).toHaveTextContent(
      'Will re-derive',
    );
  });

  it('renders neither chip for a healthy cloned entry', () => {
    const entry = makeCloned();
    renderCard(entry);
    expect(
      screen.queryByTestId(`voice-library-clonestate-${entry.voiceUuid}`),
    ).not.toBeInTheDocument();
  });

  it('shows the danger "Needs attention" chip (not "Will re-derive") when both revoked and stale apply', () => {
    const entry = makeCloned({
      consent: { ...CONSENT, revokedAt: '2026-07-25T00:00:00Z' },
      engines: { qwen: { status: 'stale' } },
    });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-clonestate-${entry.voiceUuid}`)).toHaveTextContent(
      'Needs attention',
    );
  });

  /* fs-38 Wave 3c, Task 28 — at the rendered-card level: a failed Coqui
     derive on an otherwise-healthy qwen entry must show "Will re-derive"
     (repairable), never "Needs attention" (broken). This is the UI-level
     twin of the deriveClonedVoiceState unit test in the same scenario. */
  it('shows the warning "Will re-derive" chip (not "Needs attention") when only xtts has failed', () => {
    const entry = makeCloned({ engines: { qwen: { status: 'ready' }, xtts: { status: 'failed' } } });
    renderCard(entry);
    expect(screen.getByTestId(`voice-library-clonestate-${entry.voiceUuid}`)).toHaveTextContent(
      'Will re-derive',
    );
  });
});

/* CastView (ready-stage) — voice column presentation contract.

   Regression coverage for the inconsistency where a reused character's row
   dropped the prebuilt-voice profile line entirely, leaving the user with
   no visibility into which underlying TTS voice the character will speak
   with. After the fix, generated and reused rows share an identical
   "voice.character → TTS profile" header; the reused row only adds the
   match-source line stacked below. */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { configureStore, type Middleware } from '@reduxjs/toolkit';
import { Provider, useSelector } from 'react-redux';
import { act, render, renderHook, screen, within, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { uiSlice } from '../store/ui-slice';
import { castSlice } from '../store/cast-slice';
import { analysisSlice, analysisActions } from '../store/analysis-slice';
import type { OrphanedCharacterFallback } from '../store/cast-slice';
import { castDesignSlice, castDesignActions } from '../store/cast-design-slice';
import { accountSlice } from '../store/account-slice';
import { localWriter, noWriter } from '../test/persona-writers';
import { voicesSlice } from '../store/voices-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { CastView } from './cast';
import { useKeyBinding } from '../lib/keybindings';
import { playSampleWithAutoLoad } from '../lib/play-sample-with-auto-load';
import { api } from '../lib/api';
import type { Character, Voice, TtsModelKey, Sentence, DriftEvent, TtsEngine } from '../lib/types';
import { heldBook } from '../store/loaded-book-slice.test-helpers';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { resolveTtsVoiceForCharacter } from '../lib/tts-voice-mapping';
import { sampleScopeFor } from '../lib/sample-scope';

vi.mock('../lib/api', () => ({
  api: {
    /* fe-16 — the cast view auto-loads Qwen on entry for non-English books. */
    loadSidecar: vi.fn().mockResolvedValue({}),
    pauseCastDesign: vi.fn().mockResolvedValue(undefined),
    setCastTier: vi.fn().mockResolvedValue({ updated: 0 }),
    /* #2040 Task 17 — orphaned-character-fallback banner's "not the same
       character" action. #2092/#2089 — pair-scoped: the response now
       carries the server-recomputed resolution (null here — D2's ordinary
       "the pair-scoped block this call just wrote applies" outcome). */
    rejectOrphanMatch: vi.fn().mockResolvedValue({
      characterId: 'marrow',
      orphanedId: 'mayrin',
      alreadyPresent: false,
      resolution: null,
      resolvedCharacterId: undefined,
    }),
    /* #2092/#2089 D5 — undo. Kept in sync field-for-field with
       rejectOrphanMatch's mock above (trap: an omitted field here would let
       a test pass while asserting nothing). */
    undoRejectOrphanMatch: vi.fn().mockResolvedValue({
      characterId: 'marrow',
      orphanedId: 'mayrin',
      wasRejected: true,
      resolution: 'history',
      resolvedCharacterId: 'marrow',
      /* Review round 3 (I-B) — the field the client now keys its
         notLinkedTo redux mirror off, instead of `orphanedId` directly. */
      removedFrom: ['mayrin'],
    }),
    /* #2238 — the positive mirror of rejectOrphanMatch: "Link to this
       character". */
    linkOrphanMatch: vi.fn().mockResolvedValue({
      characterId: 'marrow',
      orphanedId: 'coalfall',
      resolution: 'history',
      resolvedCharacterId: 'marrow',
    }),
    /* Plan 291 — the merge-suggestion accept, and the re-read a failed one
       runs once busy is clear. */
    listMergeSuggestions: vi.fn().mockResolvedValue([]),
    acceptMergeSuggestion: vi.fn().mockResolvedValue(undefined),
    dismissMergeSuggestion: vi.fn().mockResolvedValue(undefined),
    getBookBusy: vi.fn().mockResolvedValue([]),
    getBookState: vi.fn().mockResolvedValue(null),
    putBookState: vi.fn().mockResolvedValue(undefined),
    /* #6243 — Assign on a Qwen character, and the card refresh after it. */
    copyVoice: vi.fn(),
    /* #6259 — Assign between preset voices pins the card's voice on the row. */
    setVoiceOverride: vi.fn().mockResolvedValue({}),
    getVoices: vi.fn().mockResolvedValue({ voices: [] }),
  },
}));

vi.mock('../lib/play-sample-with-auto-load', () => ({
  playSampleWithAutoLoad: vi.fn().mockResolvedValue({ analyzerEvicted: false }),
}));

const playing = vi.hoisted(() => ({ url: null as string | null }));
vi.mock('../lib/use-sample-playback', () => ({
  useSamplePlayback: () => ({
    isPlaying: !!playing.url,
    currentUrl: playing.url,
    play: vi.fn(),
    stop: vi.fn(),
    pause: vi.fn(),
  }),
}));

const narrator: Character = {
  id: 'narrator',
  name: 'Narrator',
  role: 'Third-person observer',
  color: 'narrator',
  lines: 5396,
  scenes: 30,
  attributes: ['descriptive', 'pacing-focused'],
  voiceId: 'v_narrator_lib',
  voiceState: 'reused',
  gender: 'male',
  ageRange: 'adult',
  matchedFrom: {
    bookTitle: 'the Coalfall Commission',
    bookId: 'b_prev',
    characterId: 'narrator_prev',
    confidence: 0.92,
  },
};

const marrow: Character = {
  id: 'marrow',
  name: 'Mr. Marrow',
  role: 'Teacher',
  color: 'mentor',
  lines: 5,
  scenes: 2,
  attributes: ['impatient'],
  voiceId: 'v_marrow',
  voiceState: 'generated',
  gender: 'male',
  ageRange: 'adult',
};

const library: Voice[] = [
  {
    id: 'v_narrator_lib',
    character: 'Narrator',
    bookId: 'b_prev',
    bookTitle: 'the Coalfall Commission',
    attributes: ['descriptive'],
    gradient: ['#E5B69C', '#C77B5C'],
    usedIn: 2,
    source: 'library',
    /* A sibling-series voice available to reuse — so the panel surfaces it on
       its default "Series" tab (the cast view's whole reuse affordance). */
    inCurrentSeries: true,
    ttsVoice: {
      provider: 'coqui',
      name: 'Aaron Dreschner',
      description: 'Mid-aged narrator voice with a wry edge',
    },
  },
  {
    id: 'v_marrow',
    character: 'Mr. Marrow',
    bookId: 'b_current',
    bookTitle: 'The Northern Star',
    attributes: ['impatient'],
    gradient: ['#A55A2A', '#3C194F'],
    usedIn: 1,
    source: 'current',
    ttsVoice: {
      provider: 'coqui',
      name: 'Viktor Menelaos',
      description: 'Mid-aged stern instructor',
    },
  },
];

function renderView(opts: { onOpenProfile?: (id: string | null) => void } = {}) {
  /* StaleAudioBanner (mounted inside CastView) reads s.cast.characters,
     so the test store needs the cast slice even though the cast list is
     passed as a prop. */
  const store = configureStore({
    reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, castDesign: castDesignSlice.reducer },
  });
  return render(
    <Provider store={store}>
      <CastView
        characters={[narrator, marrow]}
        setCharacters={() => {}}
        library={library}
        title="The Northern Star"
        onOpenProfile={opts.onOpenProfile ?? (() => {})}
        onShowMatchDetail={() => {}}
        driftEvents={[]}
        onShowDrift={() => {}}
        onContinueToManuscript={() => {}}
      />
    </Provider>,
  );
}

function rowFor(name: string): HTMLElement {
  /* The cast table renders one row per character with a grid-cols layout.
     The character's name shows up in the second column wrapped in a
     <span class="font-semibold ...">. Match on that to skip the page
     header (which may also mention the name). */
  const labels = screen.getAllByText(name);
  for (const el of labels) {
    const row = el.closest('div[class*="grid-cols-[40px"]');
    if (row) return row as HTMLElement;
  }
  throw new Error(`No row found for character ${name}`);
}
function checkboxIn(row: HTMLElement): HTMLElement {
  /* The row's first <span> is the click target for the checkbox cell
     (cast.tsx:194). We click it directly to toggle selection. */
  return row.querySelector('span') as HTMLElement;
}

describe('CastView compare-button visibility', () => {
  it('does not show the floating action bar until a row is selected', () => {
    renderView();
    expect(screen.queryByRole('button', { name: /^Compare$/ })).toBeNull();
  });

  it('shows Compare disabled when one row is selected', () => {
    renderView();
    fireEvent.click(checkboxIn(rowFor('Narrator')));
    const btn = screen.getByRole('button', { name: /^Compare$/ });
    expect(btn).toBeDisabled();
  });

  it('enables Compare when exactly two rows are selected', () => {
    renderView();
    fireEvent.click(checkboxIn(rowFor('Narrator')));
    fireEvent.click(checkboxIn(rowFor('Mr. Marrow')));
    const btn = screen.getByRole('button', { name: /^Compare$/ });
    expect(btn).not.toBeDisabled();
  });

  it('opens the compare modal when Compare is clicked with two rows selected', () => {
    renderView();
    fireEvent.click(checkboxIn(rowFor('Narrator')));
    fireEvent.click(checkboxIn(rowFor('Mr. Marrow')));
    fireEvent.click(screen.getByRole('button', { name: /^Compare$/ }));
    /* Modal heading mounts when the modal opens. */
    expect(screen.getByText('Compare cast members')).toBeInTheDocument();
  });
});

describe('CastView voice-column presentation', () => {
  /* Plan 81 wave 3 — the cast view renders BOTH the desktop 8-col grid
     AND the mobile card list (CSS hides whichever doesn't match the
     viewport). These tests scope themselves to the desktop grid via
     rowFor() so the assertions stay deterministic regardless of which
     surface jsdom is "showing." */
  it('shows the prebuilt voice profile line for a generated character', () => {
    renderView();
    /* The TtsVoiceLine renders the underlying actor/profile name + a
       hyphenated description: the row's own voice, not the card's (#6259). */
    const row = rowFor('Mr. Marrow');
    expect(row).toHaveTextContent(resolveTtsVoiceForCharacter(marrow, 'kokoro').name);
  });

  it('shows the prebuilt voice profile line for a reused character — the match info does not replace it', () => {
    renderView();
    /* Regression: prior to the fix, the matched branch returned the
       "From … · N%" link in place of TtsVoiceLine, so the underlying
       voice profile name was invisible on reused rows. Both must
       coexist now. */
    const row = rowFor('Narrator');
    expect(row).toHaveTextContent(resolveTtsVoiceForCharacter(narrator, 'kokoro').name);
    expect(within(row).getByText(/From the Coalfall Commission · 92%/)).toBeInTheDocument();
  });

  it('keeps the match-source line scoped to the reused row only', () => {
    renderView();
    const row = rowFor('Mr. Marrow');
    /* If the match-source line leaked into the generated row we'd see
       it inside the desktop row container here. */
    expect(within(row).queryByText(/From .* · \d+%/)).toBeNull();
  });
});

describe('CastView VoiceSwatch sample playback', () => {
  /* Regression: prior to the fix the gradient swatch on each cast row had
     no onSelect wired, so clicking it triggered no sample synth at all —
     only the "Play 12s" pill in the Sample column worked. The swatch's
     hover overlay implied a play affordance that did nothing. After the
     fix, clicking the swatch fires playSampleWithAutoLoad with the
     character's library voice and the row's click bubbles up to open
     the profile drawer in the same gesture (user-explicit double action). */

  it('routes a swatch click through the auto-load helper', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    renderView();
    const row = rowFor('Mr. Marrow');
    /* Swatch is the first <button> inside the row — the row's other
       buttons (match-source link, Play 12s pill) come after it. */
    const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
    expect(swatch).toBeTruthy();
    fireEvent.click(swatch);
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    expect(vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args.voiceId).toBe('v_marrow');
  });

  it('also opens the profile drawer on the same swatch click', async () => {
    const onOpenProfile = vi.fn();
    renderView({ onOpenProfile });
    const row = rowFor('Mr. Marrow');
    const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
    fireEvent.click(swatch, { detail: 1 }); // a mouse click; a key press is 0
    /* The row's onClick is the click target for opening the drawer;
       the swatch click bubbles up so a single click does both things. */
    expect(onOpenProfile).toHaveBeenCalledWith('marrow');
    /* Let the auto-load promise resolve so the row's loading→idle
       transition settles inside act, silencing the warning. */
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalled());
  });

  it('marks the swatch aria-busy while synth is in flight', async () => {
    /* Hold the helper in flight so the loading state is observable. */
    let resolveCall: ((v: { analyzerEvicted: boolean }) => void) | undefined;
    vi.mocked(playSampleWithAutoLoad).mockClear();
    vi.mocked(playSampleWithAutoLoad).mockImplementationOnce(
      () =>
        new Promise<{ analyzerEvicted: boolean }>((resolve) => {
          resolveCall = resolve;
        }),
    );
    renderView();
    const row = rowFor('Mr. Marrow');
    const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
    fireEvent.click(swatch);
    /* aria-busy / aria-label flip the moment rowState.loading is true. */
    await waitFor(() => {
      const busy = row.querySelector('button[aria-busy="true"]') as HTMLButtonElement | null;
      expect(busy).toBeTruthy();
      expect(busy?.getAttribute('aria-label')).toMatch(/^Generating sample/);
    });
    resolveCall?.({ analyzerEvicted: false });
    /* Wait for the row's loading state to clear so the post-resolution
       setState lands inside act. */
    await waitFor(() => {
      const idle = row.querySelector(
        'button[aria-label^="Play sample"]',
      ) as HTMLButtonElement | null;
      expect(idle).toBeTruthy();
    });
  });
});

describe('CastView Qwen bespoke sample playback (plan 108 fix)', () => {
  /* Regression: a Qwen-pinned row used to sample with the project model key +
     a subject carrying no qwen override, so the server resolved engine=qwen
     with an empty voice name and the sidecar 400'd ("`voice` is required.").
     The sample must route to the Qwen model key and carry the designed
     voiceId, and gate cleanly when no voice has been designed. */
  function renderChars(characters: Character[], libraryOverride: Voice[] = library) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    return {
      store,
      ...render(
        <Provider store={store}>
          <CastView
            characters={characters}
            setCharacters={() => {}}
            library={libraryOverride}
            title="The Northern Star"
            onOpenProfile={() => {}}
            onShowMatchDetail={() => {}}
            driftEvents={[]}
            onShowDrift={() => {}}
            onContinueToManuscript={() => {}}
          />
        </Provider>,
      ),
    };
  }

  const marrowQwen: Character = {
    ...marrow,
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-marrow' } },
  };

  it('routes a Qwen-pinned row through the Qwen model key + injects the designed voiceId', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    renderChars([marrowQwen]);
    const row = rowFor('Mr. Marrow');
    const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
    fireEvent.click(swatch);
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
    expect(args.modelKey).toBe('qwen3-tts-0.6b');
    expect(args.voice.overrideTtsVoices?.qwen?.name).toBe('qwen-marrow');
  });

  it('injects the character voiceUuid into the sample subject (srv-43 parity with the profile drawer) so the player resolves the uuid-keyed cache entry', async () => {
    /* Without the uuid the server's pickVoiceForEngine falls back to the
       legacy name-derived storage key, computing a different voice-sample
       cache hash than the design route wrote → a guaranteed cache miss that
       re-synthesises on every Play. The profile drawer already injects it
       (profile-drawer.tsx); the cast-review Play path must do the same. */
    vi.mocked(playSampleWithAutoLoad).mockClear();
    renderChars([{ ...marrowQwen, voiceUuid: 'uuid-marrow-123' }]);
    const row = rowFor('Mr. Marrow');
    const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
    fireEvent.click(swatch);
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
    expect(args.voice.voiceUuid).toBe('uuid-marrow-123');
  });

  it("prefers the character's own voiceUuid over a stale/foreign one on the matched library voice", async () => {
    /* Regression: the matched library voice can carry the WRONG voiceUuid —
       e.g. the server aggregation bleeding an unrelated book's identity onto
       a same-id character (voices.ts's cross-book dedup collision, fixed
       separately), or any other stale-cache case. The character's OWN
       voiceUuid (read straight from this book's cast.json) must win; the
       matched voice's uuid is only a fallback for a genuinely reused
       character that carries none of its own. */
    vi.mocked(playSampleWithAutoLoad).mockClear();
    const foreignUuidLibrary = library.map((v) =>
      v.id === 'v_marrow' ? { ...v, voiceUuid: 'foreign-uuid-from-other-book' } : v,
    );
    renderChars([{ ...marrowQwen, voiceUuid: 'own-uuid-correct' }], foreignUuidLibrary);
    const row = rowFor('Mr. Marrow');
    const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
    fireEvent.click(swatch);
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
    expect(args.voice.voiceUuid).toBe('own-uuid-correct');
  });

  it('falls back to the matched voice\'s voiceUuid for a reused character that carries none of its own', async () => {
    /* The other half of the precedence contract: a character matched/reused
       from a prior book (no bespoke voiceUuid of its own — the design lives
       on the matched Voice) must still resolve the uuid-keyed cache entry. */
    vi.mocked(playSampleWithAutoLoad).mockClear();
    const uuidLibrary = library.map((v) =>
      v.id === 'v_marrow' ? { ...v, voiceUuid: 'matched-voice-uuid' } : v,
    );
    renderChars([marrowQwen], uuidLibrary);
    const row = rowFor('Mr. Marrow');
    const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
    fireEvent.click(swatch);
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
    expect(args.voice.voiceUuid).toBe('matched-voice-uuid');
  });

  it('shows an inline error (no API call) for a Qwen-pinned row with no designed voice', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    renderChars([{ ...marrow, ttsEngine: 'qwen', overrideTtsVoices: undefined }]);
    const row = rowFor('Mr. Marrow');
    const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
    fireEvent.click(swatch);
    await waitFor(() => expect(within(row).getByText(/No Qwen voice designed yet/)).toBeTruthy());
    expect(playSampleWithAutoLoad).not.toHaveBeenCalled();
  });

  it('resolves a non-Qwen row to its own engine key and injects no qwen override', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    renderChars([marrow]);
    const row = rowFor('Mr. Marrow');
    const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
    fireEvent.click(swatch);
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
    expect(args.modelKey).toBe('kokoro-v1');
    expect(args.voice.overrideTtsVoices?.qwen).toBeUndefined();
  });

  it('surfaces the designed voiceId in the VOICE cell so the row is self-explanatory', () => {
    /* The id is what tells the user *which* designed voice is assigned —
       previously the row only read "Qwen · Designed voice", forcing a
       drawer open to find it. */
    renderChars([marrowQwen]);
    const row = rowFor('Mr. Marrow');
    expect(row.textContent).toContain('Qwen');
    expect(row.textContent).toContain('qwen-marrow');
    expect(row.textContent).toContain('Designed voice');
  });

  it('omits the voiceId segment for a Qwen row with no designed voice', () => {
    renderChars([{ ...marrow, ttsEngine: 'qwen', overrideTtsVoices: undefined }]);
    const row = rowFor('Mr. Marrow');
    expect(row.textContent).toContain('No voice designed yet');
    /* No designed id ⇒ no "qwen-…" segment (guards the `name &&` gate). */
    expect(row.textContent).not.toContain('qwen-');
  });

  describe('fs-38 Wave 3c Task 25 [EX-14][ADV-H1][M-3] — coqui clone counterpart', () => {
    /* Mirrors marrowQwen above, but for the coqui clone-capable engine
       (resolveTtsVoiceForCharacter / playSampleFor's second, coqui-specific
       branch of the same qwen-only gates this describe block already covers
       for qwen). */
    const marrowCoquiClone: Character = {
      ...marrow,
      ttsEngine: 'coqui',
      overrideTtsVoices: {
        coqui: { name: 'Aunt Marta', libraryUuid: 'lib-uuid-1', provenance: 'cloned' },
      },
    };

    it('routes a coqui-cloned row through the Coqui model key + injects the library override', async () => {
      vi.mocked(playSampleWithAutoLoad).mockClear();
      renderChars([marrowCoquiClone]);
      const row = rowFor('Mr. Marrow');
      const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
      fireEvent.click(swatch);
      await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
      const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
      expect(args.modelKey).toBe('coqui-xtts-v2');
      expect(args.voice.overrideTtsVoices?.coqui).toEqual({
        name: 'Aunt Marta',
        libraryUuid: 'lib-uuid-1',
        provenance: 'cloned',
      });
    });

    it('resolves a designed (not yet cloned) coqui library slot the same way', async () => {
      vi.mocked(playSampleWithAutoLoad).mockClear();
      renderChars([
        {
          ...marrow,
          ttsEngine: 'coqui',
          overrideTtsVoices: {
            coqui: { name: 'Designed Voice', libraryUuid: 'lib-uuid-2', provenance: 'designed' },
          },
        },
      ]);
      const row = rowFor('Mr. Marrow');
      const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
      fireEvent.click(swatch);
      await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
      const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
      expect(args.voice.overrideTtsVoices?.coqui?.libraryUuid).toBe('lib-uuid-2');
    });

    it('injects no coqui override for a coqui row with no library assignment (fallback catalog voice)', async () => {
      vi.mocked(playSampleWithAutoLoad).mockClear();
      renderChars([{ ...marrow, ttsEngine: 'coqui' }]);
      const row = rowFor('Mr. Marrow');
      const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
      fireEvent.click(swatch);
      await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
      const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
      expect(args.voice.overrideTtsVoices?.coqui).toBeUndefined();
    });

    it('shows "Cloned voice" instead of the raw storage key for a hydrated coqui library voice (M-3)', () => {
      /* Simulates the server's post-Task-16 GET /api/voices response for a
         row with a coqui library slot: ttsVoice.name is the raw xtts-<uuid> storage
         key (resolveVoiceAssignment), never a human name. */
      const clonedLibrary = library.map((v) =>
        v.id === 'v_marrow'
          ? {
              ...v,
              ttsVoice: { provider: 'coqui' as const, name: 'xtts-lib-uuid-1', description: 'Local voice' },
            }
          : v,
      );
      renderChars([marrowCoquiClone], clonedLibrary);
      const row = rowFor('Mr. Marrow');
      expect(row.textContent).toContain('Cloned voice');
      expect(row.textContent).not.toContain('xtts-lib-uuid-1');
    });
  });
});

describe('CastView Qwen status pill (plan 117)', () => {
  /* The Status column resolves engine-aware pills: a Qwen row follows the
     design → generate lifecycle (Needs voice / Designed / Generated), driven
     by its designed voiceId + the matched library voice's `generated` flag —
     NOT the provenance `voiceState` enum (whose 'generated' default would
     otherwise show a false green pill for an undesigned Qwen character).
     Preset rows keep their `voiceState` pills. */
  function renderWithLibrary(characters: Character[], lib: Voice[]) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    return render(
      <Provider store={store}>
        <CastView
          characters={characters}
          setCharacters={() => {}}
          library={lib}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
  }

  const marrowQwen: Character = {
    ...marrow,
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-marrow' } },
  };

  it('shows "Needs voice" — not a green "Generated" — for a Qwen row with no designed voice', () => {
    renderWithLibrary([{ ...marrow, ttsEngine: 'qwen', overrideTtsVoices: undefined }], library);
    const row = rowFor('Mr. Marrow');
    expect(within(row).getByText('Needs voice')).toBeInTheDocument();
    expect(within(row).queryByText('Generated')).toBeNull();
  });

  it('shows "Designed" for a designed Qwen voice that has not rendered audio', () => {
    /* The matched library voice (v_marrow) carries no `generated` flag. */
    renderWithLibrary([marrowQwen], library);
    const row = rowFor('Mr. Marrow');
    expect(within(row).getByText('Designed')).toBeInTheDocument();
    expect(within(row).queryByText('Generated')).toBeNull();
  });

  it('shows "Generated" once the matched library voice is flagged generated', () => {
    const generatedLib = library.map((v) => (v.id === 'v_marrow' ? { ...v, generated: true } : v));
    renderWithLibrary([marrowQwen], generatedLib);
    const row = rowFor('Mr. Marrow');
    expect(within(row).getByText('Generated')).toBeInTheDocument();
  });

  it('shows "Sampled" for a designed Qwen voice whose matched library voice has a cached audition', () => {
    const sampledLib = library.map((v) => (v.id === 'v_marrow' ? { ...v, sampled: true } : v));
    renderWithLibrary([marrowQwen], sampledLib);
    const row = rowFor('Mr. Marrow');
    expect(within(row).getByText('Sampled')).toBeInTheDocument();
    expect(within(row).queryByText('Designed')).toBeNull();
  });

  it('shows "Fallback (Kokoro)" when the character actually rendered in Kokoro (fe-16)', () => {
    /* A Qwen character with no designed voice that fell back to Kokoro at
       render time. The cast slice's renderedFallbackByCharacter map carries
       `'kokoro'` for its id; the Status pill reads it via the 4th arg. */
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
      preloadedState: {
        cast: {
          ...castSlice.getInitialState(),
          renderedFallbackByCharacter: { [marrow.id]: 'kokoro' },
        },
      },
    });
    render(
      <Provider store={store}>
        <CastView
          characters={[{ ...marrow, ttsEngine: 'qwen', overrideTtsVoices: undefined }]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    const row = rowFor('Mr. Marrow');
    expect(within(row).getByText('Fallback (Kokoro)')).toBeInTheDocument();
    /* The render-time fact outranks the design lifecycle — no "Needs voice". */
    expect(within(row).queryByText('Needs voice')).toBeNull();
  });

  it('shows the orphaned-characterId advisory banner when a line was substituted (#2023)', () => {
    /* An orphaned characterId (no cast entry at all — a cast/analysis id
       drift) rendered in the narrator's voice at render time. Unlike
       renderedFallbackByCharacter above, there is no cast row to attach a
       per-row pill to, so this surfaces as a book-level advisory banner. */
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
      preloadedState: {
        cast: {
          ...castSlice.getInitialState(),
          orphanedCharacterFallbacks: {
            mayrin: {
              characterId: 'narrator',
              voiceName: 'qwen-oduvan',
              resolution: 'unresolved' as const,
              segments: 1,
              // #2129 — not exercised by this test (Task 8 renders it); any
              // valid value satisfies the required field.
              audioCurrent: 'true' as const,
            },
          },
        },
      },
    });
    render(
      <Provider store={store}>
        <CastView
          characters={[marrow]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    const banner = screen.getByTestId('orphaned-character-fallback-banner');
    expect(within(banner).getByText(/mayrin/)).toBeInTheDocument();
  });

  it('omits the orphaned-characterId advisory banner when nothing has substituted', () => {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
      preloadedState: {
        cast: { ...castSlice.getInitialState(), orphanedCharacterFallbacks: {} },
      },
    });
    render(
      <Provider store={store}>
        <CastView
          characters={[marrow]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    expect(screen.queryByTestId('orphaned-character-fallback-banner')).toBeNull();
  });

  describe('orphaned-characterId banner split — auto-reconciled vs needs-your-decision (#2040 Task 17)', () => {
    function makeSplitStore() {
      return configureStore({
        reducer: {
          loadedBook: heldBook('b_current'),
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          castDesign: castDesignSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        preloadedState: {
          ui: {
            ...uiSlice.getInitialState(),
            stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
          },
          cast: {
            ...castSlice.getInitialState(),
            characters: [narrator, marrow],
            orphanedCharacterFallbacks: {
              mayrin: {
                resolution: 'alias' as const,
                resolvedCharacterId: 'marrow',
                segments: 6,
                // #2129 — not exercised by this describe block (Task 8 wires
                // this into the split); any valid value satisfies the field.
                audioCurrent: 'true' as const,
              },
              coalfall: {
                resolution: 'unresolved' as const,
                segments: 67,
                audioCurrent: 'false' as const,
              },
            },
          },
        },
      });
    }

    function renderSplitBanner(store: ReturnType<typeof makeSplitStore>) {
      return render(
        <Provider store={store}>
          <CastView
            characters={[narrator, marrow]}
            setCharacters={() => {}}
            library={library}
            title="The Northern Star"
            onOpenProfile={() => {}}
            onShowMatchDetail={() => {}}
            driftEvents={[]}
            onShowDrift={() => {}}
            onContinueToManuscript={() => {}}
          />
        </Provider>,
      );
    }

    it('needs-your-decision is visible immediately, showing the segment count', () => {
      const store = makeSplitStore();
      renderSplitBanner(store);
      const section = screen.getByTestId('orphaned-needs-decision');
      expect(within(section).getByText(/coalfall/)).toBeInTheDocument();
      expect(within(section).getByText(/67 segments/)).toBeInTheDocument();
    });

    it('auto-reconciled is collapsed by default, and expands on click to show the segment count + resolved name', () => {
      const store = makeSplitStore();
      renderSplitBanner(store);
      // #2129 — makeSplitStore's mayrin carries audioCurrent: 'true', so it
      // lands in the "current" bucket/section.
      expect(screen.queryByTestId('orphaned-auto-reconciled-current')).toBeNull();
      const toggle = screen.getByRole('button', { name: /1 character id auto-reconciled/i });
      // #2040 Task 17 fix round 2 finding 8 — no aria-controls while
      // collapsed (the <ul> it would reference doesn't exist in the DOM yet).
      expect(toggle).not.toHaveAttribute('aria-controls');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');

      fireEvent.click(toggle);

      const section = screen.getByTestId('orphaned-auto-reconciled-current');
      expect(within(section).getByText(/mayrin/)).toBeInTheDocument();
      expect(within(section).getByText(/6 segments/)).toBeInTheDocument();
      expect(within(section).getByText('Mr. Marrow')).toBeInTheDocument();
      // Now pointing at the expanded list's own id.
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(toggle).toHaveAttribute('aria-controls', section.id);
      expect(section.id).toBe('orphaned-auto-reconciled-current-list');
    });

    it("#2129, widened by I2 (fix round, #2163) — both an alias-resolved AND a normalised-id row are marked so the banner stops implying the audio is fine", () => {
      const store = configureStore({
        reducer: {
          loadedBook: heldBook('b_current'),
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          castDesign: castDesignSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        preloadedState: {
          ui: {
            ...uiSlice.getInitialState(),
            stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
          },
          cast: {
            ...castSlice.getInitialState(),
            characters: [narrator, marrow],
            orphanedCharacterFallbacks: {
              // 'alias' — resolved through the id-history side-table
              // (`'history'`/`'normalised-history'` server-side).
              // #2129 — `audioCurrent` is not yet consumed by this static
              // advisory note (Task 8 wires the real value in); any valid
              // value satisfies the now-required field.
              mayrin: {
                resolution: 'alias' as const,
                resolvedCharacterId: 'marrow',
                segments: 6,
                audioCurrent: 'unknown' as const,
              },
              // 'normalised' — a live id-shape match with no history entry
              // (`'normalised-id'` server-side). The repair pass can list
              // THIS exact shape as damage needing a re-render — register
              // row A22's own fixture (`docs/testing/onbox-acceptance-
              // register.md`) is a normalised-id match, not a history one
              // (67-segment `the-torment`, RC2's underscore-vs-hyphen
              // split) — so per #2107's ruling ("only 'exact' means the
              // rendered bytes are fine") this must ALSO carry the note,
              // not be excluded from it.
              Mayrin_: {
                resolution: 'normalised' as const,
                resolvedCharacterId: 'marrow',
                segments: 2,
                audioCurrent: 'unknown' as const,
              },
            },
          },
        },
      });
      renderSplitBanner(store);
      fireEvent.click(screen.getByRole('button', { name: /2 character ids auto-reconciled/i }));
      // #2129 — both rows here carry audioCurrent: 'unknown', which buckets
      // with "stale" (needs a re-render), never with "current".
      const section = screen.getByTestId('orphaned-auto-reconciled-stale');
      expect(within(section).getByTestId('orphaned-alias-audio-note-mayrin')).toHaveTextContent(
        /resolves now.*audio may still need a re-render/i,
      );
      expect(within(section).getByTestId('orphaned-alias-audio-note-Mayrin_')).toHaveTextContent(
        /resolves now.*audio may still need a re-render/i,
      );
    });

    it('F5 (#2163) — a resolution outside the stale-audio allowlist gets no note, even though it still counts as auto-reconciled', () => {
      const store = configureStore({
        reducer: {
          loadedBook: heldBook('b_current'),
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          castDesign: castDesignSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        preloadedState: {
          ui: {
            ...uiSlice.getInitialState(),
            stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
          },
          cast: {
            ...castSlice.getInitialState(),
            characters: [narrator, marrow],
            orphanedCharacterFallbacks: {
              // Not a value the map's real union carries today ('alias' |
              // 'normalised' | 'unresolved') — stands in for a FUTURE tier
              // this map might grow that means "the bytes are fine"
              // (mirroring 'exact' on the richer four-tier union
              // segments-io.ts/cast-reject-orphan.ts use). Still not
              // 'unresolved', so it still lands in the auto-reconciled
              // section (row still shown, still counted) — only the note
              // must not render for it. This is the exact mutation ("widen
              // the gate back to a catch-all, `{true && (`") the fix
              // guards: with the old denylist (`resolution !== 'unresolved'`)
              // this row got the note too; with the STALE_AUDIO_RESOLUTIONS
              // allowlist it must not.
              mayrin: {
                resolution: 'exact' as unknown as 'alias' | 'normalised' | 'unresolved',
                resolvedCharacterId: 'marrow',
                segments: 6,
                // #2129 — determines which section this row lands in
                // (stale); the note itself is driven by `resolution`, not
                // this field.
                audioCurrent: 'unknown' as const,
              },
            },
          },
        },
      });
      renderSplitBanner(store);
      fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled/i }));
      const section = screen.getByTestId('orphaned-auto-reconciled-stale');
      expect(within(section).getByText(/mayrin/)).toBeInTheDocument();
      expect(within(section).queryByTestId('orphaned-alias-audio-note-mayrin')).toBeNull();
    });

    it('F2 (PR #2244 review gate) — the "resolves now — audio may still need a re-render" note is absent in the CURRENT section and present in the STALE one, for the SAME stale-audio-allowlisted resolution', () => {
      // Both rows use the identical allowlisted resolution ('alias') — only
      // `audioCurrent` differs. Before the fix, STALE_AUDIO_RESOLUTIONS alone
      // gated the note, so it rendered unconditionally in BOTH sections
      // (every row landing in either section already has an allowlisted
      // resolution, by construction of the two filters) — contradicting the
      // "audio is current" headline directly above it.
      const store = configureStore({
        reducer: {
          loadedBook: heldBook('b_current'),
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          castDesign: castDesignSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        preloadedState: {
          ui: {
            ...uiSlice.getInitialState(),
            stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
          },
          cast: {
            ...castSlice.getInitialState(),
            characters: [narrator, marrow],
            orphanedCharacterFallbacks: {
              mayrin: {
                resolution: 'alias' as const,
                resolvedCharacterId: 'marrow',
                segments: 6,
                audioCurrent: 'true' as const,
              },
              coalfall: {
                resolution: 'alias' as const,
                resolvedCharacterId: 'marrow',
                segments: 4,
                audioCurrent: 'false' as const,
              },
            },
          },
        },
      });
      renderSplitBanner(store);
      fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled — audio is current/i }));
      fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled — audio needs a re-render/i }));

      const currentSection = screen.getByTestId('orphaned-auto-reconciled-current');
      expect(within(currentSection).getByText(/mayrin/)).toBeInTheDocument();
      expect(within(currentSection).queryByTestId('orphaned-alias-audio-note-mayrin')).toBeNull();

      const staleSection = screen.getByTestId('orphaned-auto-reconciled-stale');
      expect(within(staleSection).getByText(/coalfall/)).toBeInTheDocument();
      expect(within(staleSection).getByTestId('orphaned-alias-audio-note-coalfall')).toHaveTextContent(
        /resolves now.*audio may still need a re-render/i,
      );
    });

    it('rejecting an auto-reconciled match calls the API with the resolved character, then moves the row to needs-your-decision', async () => {
      const store = makeSplitStore();
      renderSplitBanner(store);
      fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled/i }));
      const row = within(screen.getByTestId('orphaned-auto-reconciled-current')).getByText(/mayrin/).closest('li')!;
      fireEvent.click(within(row).getByRole('button', { name: /not the same character/i }));

      await waitFor(() => {
        expect(api.rejectOrphanMatch).toHaveBeenCalledWith({
          bookId: 'b_current',
          characterId: 'marrow',
          orphanedId: 'mayrin',
        });
      });
      await waitFor(() => {
        expect(store.getState().cast.orphanedCharacterFallbacks?.mayrin).toEqual({
          resolution: 'unresolved',
          resolvedCharacterId: undefined,
          segments: 6,
          // #2129 — applyOrphanRejection always sets 'unknown' (it has no
          // history/segments to compute a real verdict).
          audioCurrent: 'unknown',
          rejectedAgainst: ['marrow'],
        });
      });
      // Mirrored onto the live character's own notLinkedTo array.
      await waitFor(() => {
        const marrowState = store.getState().cast.characters.find((c) => c.id === 'marrow');
        expect(marrowState?.notLinkedTo).toEqual([{ bookId: 'b_current', characterId: 'mayrin' }]);
      });
      // #2092/#2089 D4 — the row (now in needs-your-decision, since it
      // flipped unresolved) shows the "Not <Name> · Undo" chip.
      const movedRow = within(screen.getByTestId('orphaned-needs-decision'))
        .getByText(/mayrin/)
        .closest('li')!;
      expect(within(movedRow).getByText('Not Mr. Marrow')).toBeInTheDocument();
      expect(within(movedRow).getByRole('button', { name: /undo "not mr\. marrow"/i })).toBeInTheDocument();
    });

    it('#2092/#2089 D5 — clicking Undo on a rejected row removes the chip, calls the API, and restores the resolution', async () => {
      const store = makeSplitStore();
      renderSplitBanner(store);
      fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled/i }));
      const row = within(screen.getByTestId('orphaned-auto-reconciled-current')).getByText(/mayrin/).closest('li')!;
      fireEvent.click(within(row).getByRole('button', { name: /not the same character/i }));

      const movedRow = await waitFor(() =>
        within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/mayrin/)
          .closest('li'),
      );
      const undoButton = within(movedRow!).getByRole('button', { name: /undo "not mr\. marrow"/i });
      fireEvent.click(undoButton);

      await waitFor(() => {
        expect(api.undoRejectOrphanMatch).toHaveBeenCalledWith({
          bookId: 'b_current',
          characterId: 'marrow',
          orphanedId: 'mayrin',
        });
      });
      // Server's mocked undo response restores 'history' (→ 'alias') /
      // 'marrow' — the row moves back to auto-reconciled and the chip is gone.
      await waitFor(() => {
        expect(store.getState().cast.orphanedCharacterFallbacks?.mayrin).toEqual({
          resolution: 'alias',
          resolvedCharacterId: 'marrow',
          segments: 6,
          // #2129 — undoOrphanRejection always sets 'unknown' too (same
          // reasoning as applyOrphanRejection above).
          audioCurrent: 'unknown',
          rejectedAgainst: undefined,
        });
      });
      // The notLinkedTo mirror is removed too.
      await waitFor(() => {
        const marrowState = store.getState().cast.characters.find((c) => c.id === 'marrow');
        expect(marrowState?.notLinkedTo ?? []).toEqual([]);
      });
    });

    it('review round 2 "Also fix" — supersededByOther names the superseding character in the Undo toast, instead of the same unqualified "Undid…" message', async () => {
      // C1 (fix round 1) shipped the server half: a since-superseded alias
      // is left alone rather than overwritten, and the response says so via
      // supersededByOther. This pins the OTHER half — the toast actually
      // reading it, rather than firing the same message whether the alias
      // was restored or (correctly) skipped.
      vi.mocked(api.undoRejectOrphanMatch).mockResolvedValueOnce({
        characterId: 'marrow',
        orphanedId: 'mayrin',
        wasRejected: true,
        resolution: null,
        resolvedCharacterId: undefined,
        removedFrom: ['mayrin'],
        // Round 3 — supersededByOther is now an array (M-7).
        supersededByOther: ['narrator'],
      });
      const store = makeSplitStore();
      renderSplitBanner(store);
      fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled/i }));
      const row = within(screen.getByTestId('orphaned-auto-reconciled-current')).getByText(/mayrin/).closest('li')!;
      fireEvent.click(within(row).getByRole('button', { name: /not the same character/i }));

      const movedRow = await waitFor(() =>
        within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/mayrin/)
          .closest('li'),
      );
      const undoButton = within(movedRow!).getByRole('button', { name: /undo "not mr\. marrow"/i });
      fireEvent.click(undoButton);

      await waitFor(() => {
        expect(store.getState().notifications.toasts.length).toBeGreaterThanOrEqual(2);
      });
      // Toast [0] is the initial reject's own toast; the Undo toast is the
      // last one pushed.
      const toasts = store.getState().notifications.toasts;
      const undoToast = toasts[toasts.length - 1];
      // Names the LIVE character's display name ("Narrator"), not the raw id.
      expect(undoToast).toMatchObject({
        kind: 'info',
        message: expect.stringMatching(/Narrator/),
      });
      expect(undoToast.message).not.toMatch(/^Undid "not the same character" for "mayrin"\.$/);
    });

    it('#2161 — targetNotLive names the dead alias target in the Undo toast, instead of reading identically to a full success', async () => {
      // The sibling of the supersededByOther case above, for the OTHER
      // reason a forgotten alias can fail to come back: its own target
      // quietly stopped being live (rather than a newer alias occupying the
      // slot). Without this, the toast would read exactly like a lossless
      // undo even though the alias did not come back.
      vi.mocked(api.undoRejectOrphanMatch).mockResolvedValueOnce({
        characterId: 'marrow',
        orphanedId: 'mayrin',
        wasRejected: true,
        resolution: null,
        resolvedCharacterId: undefined,
        removedFrom: ['mayrin'],
        targetNotLive: ['wren'],
      });
      const store = makeSplitStore();
      renderSplitBanner(store);
      fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled/i }));
      const row = within(screen.getByTestId('orphaned-auto-reconciled-current')).getByText(/mayrin/).closest('li')!;
      fireEvent.click(within(row).getByRole('button', { name: /not the same character/i }));

      const movedRow = await waitFor(() =>
        within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/mayrin/)
          .closest('li'),
      );
      const undoButton = within(movedRow!).getByRole('button', { name: /undo "not mr\. marrow"/i });
      fireEvent.click(undoButton);

      await waitFor(() => {
        expect(store.getState().notifications.toasts.length).toBeGreaterThanOrEqual(2);
      });
      const toasts = store.getState().notifications.toasts;
      const undoToast = toasts[toasts.length - 1];
      // Names the dead target and says it was not restored — distinguishable
      // from the unqualified success message.
      expect(undoToast).toMatchObject({
        kind: 'info',
        message: expect.stringMatching(/"wren".*no longer exists.*not restored/),
      });
      expect(undoToast.message).not.toMatch(/^Undid "not the same character" for "mayrin"\.$/);
    });

    it('#2161 — the ordinary Undo toast carries no "no longer exists" note when targetNotLive is absent (the negative direction)', async () => {
      vi.mocked(api.undoRejectOrphanMatch).mockResolvedValueOnce({
        characterId: 'marrow',
        orphanedId: 'mayrin',
        wasRejected: true,
        resolution: 'history',
        resolvedCharacterId: 'marrow',
        removedFrom: ['mayrin'],
      });
      const store = makeSplitStore();
      renderSplitBanner(store);
      fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled/i }));
      const row = within(screen.getByTestId('orphaned-auto-reconciled-current')).getByText(/mayrin/).closest('li')!;
      fireEvent.click(within(row).getByRole('button', { name: /not the same character/i }));

      const movedRow = await waitFor(() =>
        within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/mayrin/)
          .closest('li'),
      );
      const undoButton = within(movedRow!).getByRole('button', { name: /undo "not mr\. marrow"/i });
      fireEvent.click(undoButton);

      await waitFor(() => {
        expect(store.getState().notifications.toasts.length).toBeGreaterThanOrEqual(2);
      });
      const toasts = store.getState().notifications.toasts;
      const undoToast = toasts[toasts.length - 1];
      expect(undoToast.message).not.toMatch(/no longer exists/);
      expect(undoToast.message).toBe('Undid "not the same character" for "mayrin".');
    });

    it('#2161 (J1, round 2) — both supersededByOther and targetNotLive present: both notes APPEND in the toast, neither replaces the other', async () => {
      // A row governing more than one pair (M-6/M-7) can have one restore
      // skip for a DIFFERENT reason than the other — one pair's stashed
      // alias was superseded by something newer, another pair's was for a
      // now-dead target. Pin the ACTUAL joined string, not two isolated
      // substring checks: a composition bug that lets one note silently
      // replace the other (e.g. `notes[notes.length - 1]` instead of
      // `notes.join(...)`) would still satisfy two independent
      // `toMatch` assertions run against the same string.
      vi.mocked(api.undoRejectOrphanMatch).mockResolvedValueOnce({
        characterId: 'marrow',
        orphanedId: 'mayrin',
        wasRejected: true,
        resolution: null,
        resolvedCharacterId: undefined,
        removedFrom: ['mayrin'],
        supersededByOther: ['narrator'],
        targetNotLive: ['wren'],
      });
      const store = makeSplitStore();
      renderSplitBanner(store);
      fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled/i }));
      const row = within(screen.getByTestId('orphaned-auto-reconciled-current')).getByText(/mayrin/).closest('li')!;
      fireEvent.click(within(row).getByRole('button', { name: /not the same character/i }));

      const movedRow = await waitFor(() =>
        within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/mayrin/)
          .closest('li'),
      );
      const undoButton = within(movedRow!).getByRole('button', { name: /undo "not mr\. marrow"/i });
      fireEvent.click(undoButton);

      await waitFor(() => {
        expect(store.getState().notifications.toasts.length).toBeGreaterThanOrEqual(2);
      });
      const toasts = store.getState().notifications.toasts;
      const undoToast = toasts[toasts.length - 1];
      // THE ASSERTION THIS TEST EXISTS FOR: the exact joined message, both
      // notes present, in order, separated by the real join text — not
      // "contains X" and "contains Y" as two separate checks.
      expect(undoToast.message).toBe(
        'Undid "not the same character" for "mayrin"' +
          ' — its previous alias now points to "Narrator", so that was left as-is' +
          '; and its previous alias ("wren") no longer exists, so it was not restored.',
      );
    });

    it("review round 3 (I-B) — the notLinkedTo redux mirror is removed by the server's removedFrom, not by orphanedId, when the two differ", async () => {
      // Simulates the resolver's normalised-tier collision shape
      // (`the_torment`/`The-Torment`, cast-resolve.ts's
      // `rejectedPairsGoverning`): the governing pair the server actually
      // removed carries a DIFFERENT raw `from` ('The-Torment') than this
      // row's own id ('mayrin'). Pre-seed marrow's notLinkedTo with edges
      // for BOTH ids, as if written by two independent rejects, so the
      // assertion below can tell "removed the one the server named" apart
      // from "removed the one matching orphanedId" — before this fix, the
      // client always mirrored off `orphanedId` and would have left
      // 'The-Torment' stale forever (cast-slice.ts's merge prefers a
      // truthy EXISTING notLinkedTo over the server's own value on a later
      // hydrate).
      const marrowWithBothEdges: Character = {
        ...marrow,
        notLinkedTo: [
          { bookId: 'b_current', characterId: 'mayrin' },
          { bookId: 'b_current', characterId: 'The-Torment' },
        ],
      };
      const store = configureStore({
        reducer: {
          loadedBook: heldBook('b_current'),
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          castDesign: castDesignSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        preloadedState: {
          ui: {
            ...uiSlice.getInitialState(),
            stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
          },
          cast: {
            ...castSlice.getInitialState(),
            characters: [narrator, marrowWithBothEdges],
            orphanedCharacterFallbacks: {
              mayrin: {
                resolution: 'unresolved' as const,
                segments: 6,
                rejectedAgainst: ['marrow'],
                // #2129 — not exercised here; any valid value satisfies the
                // now-required field.
                audioCurrent: 'false' as const,
              },
            },
          },
        },
      });
      vi.mocked(api.undoRejectOrphanMatch).mockResolvedValueOnce({
        characterId: 'marrow',
        orphanedId: 'mayrin',
        wasRejected: true,
        resolution: null,
        resolvedCharacterId: undefined,
        removedFrom: ['The-Torment'],
      });
      render(
        <Provider store={store}>
          <CastView
            characters={[narrator, marrowWithBothEdges]}
            setCharacters={() => {}}
            library={library}
            title="The Northern Star"
            onOpenProfile={() => {}}
            onShowMatchDetail={() => {}}
            driftEvents={[]}
            onShowDrift={() => {}}
            onContinueToManuscript={() => {}}
          />
        </Provider>,
      );

      const row = within(screen.getByTestId('orphaned-needs-decision'))
        .getByText(/mayrin/)
        .closest('li')!;
      const undoButton = within(row).getByRole('button', { name: /undo "not mr\. marrow"/i });
      fireEvent.click(undoButton);

      await waitFor(() => {
        expect(api.undoRejectOrphanMatch).toHaveBeenCalledWith({
          bookId: 'b_current',
          characterId: 'marrow',
          orphanedId: 'mayrin',
        });
      });
      await waitFor(() => {
        const marrowState = store.getState().cast.characters.find((c) => c.id === 'marrow');
        // Only 'The-Torment' — what the server's removedFrom actually named
        // — is gone; 'mayrin' (matching orphanedId, but NOT named by
        // removedFrom in this contrived cross-spelling scenario) survives.
        expect(marrowState?.notLinkedTo).toEqual([{ bookId: 'b_current', characterId: 'mayrin' }]);
      });
    });

    it('review round 4 (M-7 frontend half) — the toast names BOTH removed spellings and BOTH superseded aliases when a single Undo removes more than one pair', async () => {
      // The mock in this suite's top-level vi.mock always resolves a
      // single-element removedFrom, so `multiNote` and the ' / '-joined
      // multi-alias clause in handleUndoOrphanRejection (cast.tsx) had no
      // coverage — only the server-side M-7 fix (cast-reject-orphan.test.ts)
      // pinned the array semantics; this pins the client reading it.
      const timkin: Character = { ...marrow, id: 'timkin', name: 'Timkin' };
      vi.mocked(api.undoRejectOrphanMatch).mockResolvedValueOnce({
        characterId: 'marrow',
        orphanedId: 'mayrin',
        wasRejected: true,
        resolution: null,
        resolvedCharacterId: undefined,
        removedFrom: ['mayrin', 'The-Torment'],
        supersededByOther: ['narrator', 'timkin'],
      });
      const store = configureStore({
        reducer: {
          loadedBook: heldBook('b_current'),
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          castDesign: castDesignSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        preloadedState: {
          ui: {
            ...uiSlice.getInitialState(),
            stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
          },
          cast: {
            ...castSlice.getInitialState(),
            characters: [narrator, marrow, timkin],
            orphanedCharacterFallbacks: {
              mayrin: {
                resolution: 'unresolved' as const,
                segments: 6,
                rejectedAgainst: ['marrow'],
                // #2129 — not exercised here; any valid value satisfies the
                // now-required field.
                audioCurrent: 'false' as const,
              },
            },
          },
        },
      });
      render(
        <Provider store={store}>
          <CastView
            characters={[narrator, marrow, timkin]}
            setCharacters={() => {}}
            library={library}
            title="The Northern Star"
            onOpenProfile={() => {}}
            onShowMatchDetail={() => {}}
            driftEvents={[]}
            onShowDrift={() => {}}
            onContinueToManuscript={() => {}}
          />
        </Provider>,
      );

      const row = within(screen.getByTestId('orphaned-needs-decision'))
        .getByText(/mayrin/)
        .closest('li')!;
      const undoButton = within(row).getByRole('button', { name: /undo "not mr\. marrow"/i });
      fireEvent.click(undoButton);

      await waitFor(() => {
        const toasts = store.getState().notifications.toasts;
        expect(toasts.length).toBeGreaterThanOrEqual(1);
      });
      const toasts = store.getState().notifications.toasts;
      const undoToast = toasts[toasts.length - 1];
      // Both removed spellings counted (not just orphanedId's own "1").
      expect(undoToast.message).toMatch(/undid 2 rejected spellings/);
      // Both superseding characters' DISPLAY names, joined — not just the
      // last one a last-wins server bug (or a naive client) would report.
      expect(undoToast.message).toMatch(/"Narrator" \/ "Timkin"/);
    });

    it('F5 (fix round 5) — Undo clicked on ONE row clears the stale chip on a SIBLING row the server also named in removedFrom', async () => {
      // The normalised-tier collision shape (rejectedPairsGoverning's own
      // doc comment, server/src/store/cast-resolve.ts): 'the_torment' and
      // 'The-Torment' are TWO SEPARATE rows in orphanedCharacterFallbacks,
      // each carrying its own chip for the same rejected target, because
      // two distinct rejectedPairs entries (one per spelling) both govern
      // both rows. The server's DELETE removes both pairs in one call and
      // names both spellings in `removedFrom` — but
      // `handleUndoOrphanRejection` only dispatched `undoOrphanRejection`
      // for the CLICKED row's own `orphanedId` (cast.tsx), leaving the
      // sibling row's chip stale in redux until the next hydrate. This
      // clicks Undo on 'the_torment' and asserts BOTH rows' chips clear.
      vi.mocked(api.undoRejectOrphanMatch).mockResolvedValueOnce({
        characterId: 'marrow',
        orphanedId: 'the_torment',
        wasRejected: true,
        resolution: null,
        resolvedCharacterId: undefined,
        removedFrom: ['the_torment', 'The-Torment'],
      });
      const store = configureStore({
        reducer: {
          loadedBook: heldBook('b_current'),
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          castDesign: castDesignSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        preloadedState: {
          ui: {
            ...uiSlice.getInitialState(),
            stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
          },
          cast: {
            ...castSlice.getInitialState(),
            characters: [narrator, marrow],
            orphanedCharacterFallbacks: {
              the_torment: {
                resolution: 'unresolved' as const,
                segments: 4,
                rejectedAgainst: ['marrow'],
                // #2129 — not exercised here; any valid value satisfies the
                // now-required field.
                audioCurrent: 'false' as const,
              },
              'The-Torment': {
                resolution: 'unresolved' as const,
                segments: 2,
                rejectedAgainst: ['marrow'],
                audioCurrent: 'false' as const,
              },
            },
          },
        },
      });
      render(
        <Provider store={store}>
          <CastView
            characters={[narrator, marrow]}
            setCharacters={() => {}}
            library={library}
            title="The Northern Star"
            onOpenProfile={() => {}}
            onShowMatchDetail={() => {}}
            driftEvents={[]}
            onShowDrift={() => {}}
            onContinueToManuscript={() => {}}
          />
        </Provider>,
      );

      const clickedRow = screen.getByTestId('orphaned-row-the_torment');
      const undoButton = within(clickedRow).getByRole('button', { name: /undo "not mr\. marrow"/i });
      fireEvent.click(undoButton);

      await waitFor(() => {
        expect(store.getState().cast.orphanedCharacterFallbacks?.the_torment?.rejectedAgainst).toBeUndefined();
      });
      // THE ASSERTION THIS TEST EXISTS FOR: the SIBLING row's chip — never
      // clicked, only named in the server's removedFrom — also clears.
      expect(
        store.getState().cast.orphanedCharacterFallbacks?.['The-Torment']?.rejectedAgainst,
      ).toBeUndefined();
      expect(screen.queryByTestId('orphaned-rejected-chip-The-Torment-marrow')).not.toBeInTheDocument();
    });

    it('finding B (#2133) — a rejectedAgainst target absent from the live cast renders no chip', () => {
      // rejectedPairsGoverning's rule 1 has no liveness check on `to`
      // (cast-resolve.ts:282), so a pair can name an id no longer in the
      // live cast (e.g. folded away by an unrelated merge since the
      // reject). The pair is already inert for resolution either way, and
      // Undo for a dead target would 404 forever — the chip must not
      // render at all, rather than falling back to the raw id as a label.
      // 'marrow' (live) sits alongside 'ghost-target' (not in `characters`)
      // to prove the hide is scoped to the dead entry, not the whole row.
      const store = configureStore({
        reducer: {
          loadedBook: heldBook('b_current'),
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          castDesign: castDesignSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        preloadedState: {
          ui: {
            ...uiSlice.getInitialState(),
            stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
          },
          cast: {
            ...castSlice.getInitialState(),
            characters: [narrator, marrow],
            orphanedCharacterFallbacks: {
              coalfall: {
                resolution: 'unresolved' as const,
                segments: 67,
                rejectedAgainst: ['marrow', 'ghost-target'],
                // #2129 — not exercised here; any valid value satisfies the
                // now-required field.
                audioCurrent: 'false' as const,
              },
            },
          },
        },
      });
      render(
        <Provider store={store}>
          <CastView
            characters={[narrator, marrow]}
            setCharacters={() => {}}
            library={library}
            title="The Northern Star"
            onOpenProfile={() => {}}
            onShowMatchDetail={() => {}}
            driftEvents={[]}
            onShowDrift={() => {}}
            onContinueToManuscript={() => {}}
          />
        </Provider>,
      );

      // The row itself still renders (segment count intact).
      const section = screen.getByTestId('orphaned-needs-decision');
      expect(within(section).getByText(/67 segments/)).toBeInTheDocument();
      // The live target's chip renders as usual.
      expect(screen.getByTestId('orphaned-rejected-chip-coalfall-marrow')).toBeInTheDocument();
      // The dead target's chip does not — neither under its own id nor any
      // fallback label.
      expect(screen.queryByTestId('orphaned-rejected-chip-coalfall-ghost-target')).not.toBeInTheDocument();
      expect(screen.queryByText(/Not ghost-target/i)).not.toBeInTheDocument();
    });

    it('needs-your-decision: the reject button is disabled until a candidate is picked, then rejects against it', async () => {
      const store = makeSplitStore();
      renderSplitBanner(store);
      const section = screen.getByTestId('orphaned-needs-decision');
      const row = within(section).getByText(/coalfall/).closest('li')!;
      const rejectButton = within(row).getByRole('button', { name: /not the same character/i });
      const select = within(row).getByRole('combobox') as HTMLSelectElement;
      expect(rejectButton).toBeDisabled();

      fireEvent.change(select, { target: { value: 'narrator' } });
      expect(rejectButton).not.toBeDisabled();

      fireEvent.click(rejectButton);
      await waitFor(() => {
        expect(api.rejectOrphanMatch).toHaveBeenCalledWith({
          bookId: 'b_current',
          characterId: 'narrator',
          orphanedId: 'coalfall',
        });
      });
      // #2092/#2089 D4/T7 — the row (still needs-your-decision, since D2
      // leaves an unresolved id unresolved) shows the chip…
      await waitFor(() => {
        expect(within(row).getByText('Not Narrator')).toBeInTheDocument();
      });
      // …and the <select> resets so a second, different rejection isn't
      // pre-filled with the last pick.
      expect(select.value).toBe('');
    });

    it('needs-your-decision: the reject button is disabled once the selected candidate is already in rejectedAgainst', () => {
      const store = configureStore({
        reducer: {
          loadedBook: heldBook('b_current'),
          ui: uiSlice.reducer,
          cast: castSlice.reducer,
          castDesign: castDesignSlice.reducer,
          notifications: notificationsSlice.reducer,
        },
        preloadedState: {
          ui: {
            ...uiSlice.getInitialState(),
            stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
          },
          cast: {
            ...castSlice.getInitialState(),
            characters: [narrator, marrow],
            orphanedCharacterFallbacks: {
              coalfall: {
                resolution: 'unresolved' as const,
                segments: 67,
                rejectedAgainst: ['narrator'],
                // #2129 — not exercised here; any valid value satisfies the
                // now-required field.
                audioCurrent: 'false' as const,
              },
            },
          },
        },
      });
      renderSplitBanner(store);
      const row = within(screen.getByTestId('orphaned-needs-decision'))
        .getByText(/coalfall/)
        .closest('li')!;
      const rejectButton = within(row).getByRole('button', { name: /not the same character/i });

      fireEvent.change(within(row).getByRole('combobox'), { target: { value: 'narrator' } });
      expect(rejectButton).toBeDisabled();

      fireEvent.change(within(row).getByRole('combobox'), { target: { value: 'marrow' } });
      expect(rejectButton).not.toBeDisabled();
    });

    describe('#2238 — "Link to this character"', () => {
      it('needs-your-decision: the link button is disabled until a candidate is picked, then links against it', async () => {
        const store = makeSplitStore();
        renderSplitBanner(store);
        const section = screen.getByTestId('orphaned-needs-decision');
        const row = within(section).getByText(/coalfall/).closest('li')!;
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });
        const select = within(row).getByRole('combobox') as HTMLSelectElement;
        expect(linkButton).toBeDisabled();

        fireEvent.change(select, { target: { value: 'marrow' } });
        expect(linkButton).not.toBeDisabled();

        fireEvent.click(linkButton);
        await waitFor(() => {
          expect(api.linkOrphanMatch).toHaveBeenCalledWith({
            bookId: 'b_current',
            characterId: 'marrow',
            orphanedId: 'coalfall',
          });
        });
        // The server-recomputed resolution moves the row out of
        // needs-your-decision entirely (mirrors applyOrphanRejection's own
        // resolution-driven move, applied here via applyOrphanLink).
        await waitFor(() => {
          expect(store.getState().cast.orphanedCharacterFallbacks?.coalfall).toMatchObject({
            resolution: 'alias',
            resolvedCharacterId: 'marrow',
          });
        });
        expect(screen.queryByTestId('orphaned-needs-decision')).not.toBeInTheDocument();
      });

      /* Shared preloaded state for the decision-1 / F2 / F5 tests below — a
         needs-decision row whose picked candidate ('marrow') is already in
         rejectedAgainst, so the link action must reuse the existing undo
         path first. */
      function makeRejectedAgainstStore() {
        return configureStore({
          reducer: {
            loadedBook: heldBook('b_current'),
            ui: uiSlice.reducer,
            cast: castSlice.reducer,
            castDesign: castDesignSlice.reducer,
            notifications: notificationsSlice.reducer,
          },
          preloadedState: {
            ui: {
              ...uiSlice.getInitialState(),
              stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
            },
            cast: {
              ...castSlice.getInitialState(),
              characters: [narrator, marrow],
              orphanedCharacterFallbacks: {
                coalfall: {
                  resolution: 'unresolved' as const,
                  segments: 67,
                  rejectedAgainst: ['marrow'],
                  audioCurrent: 'false' as const,
                },
              },
            },
          },
        });
      }

      it('decision 1 — linking a candidate already in rejectedAgainst reuses the EXISTING undo path first, then links', async () => {
        const store = makeRejectedAgainstStore();
        renderSplitBanner(store);
        const row = within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/coalfall/)
          .closest('li')!;
        fireEvent.change(within(row).getByRole('combobox'), { target: { value: 'marrow' } });
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });
        // Not blocked by the reject-button's own "already rejected" guard —
        // that disables ONLY the reject button, never the link button.
        expect(linkButton).not.toBeDisabled();

        fireEvent.click(linkButton);

        await waitFor(() => {
          expect(api.linkOrphanMatch).toHaveBeenCalledWith({
            bookId: 'b_current',
            characterId: 'marrow',
            orphanedId: 'coalfall',
          });
        });
        expect(api.undoRejectOrphanMatch).toHaveBeenCalledWith({
          bookId: 'b_current',
          characterId: 'marrow',
          orphanedId: 'coalfall',
        });
      });

      /* F7 — the prior version of this test asserted only
         `invocationCallOrder`, which proves nothing about the undo's PROMISE
         actually settling before the link fires: removing the `await` at the
         reused-undo call site still calls the undo mock first (the async
         function runs synchronously up to its own first `await`), so
         `invocationCallOrder` stays green either way. This version defers
         the undo's OWN resolution and asserts the link mock has NOT been
         called until it settles — the actual design-1 guarantee.
         Mutation-verified: deleting the `await` at the reused-undo call site
         in handleLinkOrphanMatch turns this red (the link fires immediately,
         before `resolveUndo()`), and restoring it turns it green again. */
      it('F7 — the reused undo path genuinely blocks the link until the undo PROMISE settles, not merely until it is called', async () => {
        // The shared module-level mock isn't reset between tests in this
        // file (see the comment on the earlier "disables the reject button"
        // test) — clear it so `.not.toHaveBeenCalled()` below reflects only
        // this test's own action, not calls left over from earlier tests.
        vi.mocked(api.linkOrphanMatch).mockClear();
        let resolveUndo: (() => void) | undefined;
        vi.mocked(api.undoRejectOrphanMatch).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveUndo = () =>
                resolve({
                  characterId: 'marrow',
                  orphanedId: 'coalfall',
                  wasRejected: true,
                  resolution: 'history',
                  resolvedCharacterId: 'marrow',
                  removedFrom: ['coalfall'],
                });
            }),
        );
        const store = makeRejectedAgainstStore();
        renderSplitBanner(store);
        const row = within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/coalfall/)
          .closest('li')!;
        fireEvent.change(within(row).getByRole('combobox'), { target: { value: 'marrow' } });
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });

        fireEvent.click(linkButton);

        await waitFor(() => {
          expect(api.undoRejectOrphanMatch).toHaveBeenCalled();
        });
        // The undo hasn't resolved yet — the link must not have fired.
        expect(api.linkOrphanMatch).not.toHaveBeenCalled();

        resolveUndo?.();

        await waitFor(() => {
          expect(api.linkOrphanMatch).toHaveBeenCalledWith({
            bookId: 'b_current',
            characterId: 'marrow',
            orphanedId: 'coalfall',
          });
        });
      });

      /* F2 — a failed reused undo must abort the link outright, not merely
         `await` a promise that swallows its own error. Mutation-verified:
         removing the `if (!undone) return;` guard in handleLinkOrphanMatch
         turns this red (the link call fires anyway, and a second "Linked…"
         toast appears alongside the undo's error toast). */
      it('F2 — when the reused undo call fails, the link is aborted: only the undo error toast renders, and linkOrphanMatch is never called', async () => {
        // See F7's comment above — the shared mock accumulates calls across
        // tests in this file, so clear it before a `.not.toHaveBeenCalled()`
        // assertion.
        vi.mocked(api.linkOrphanMatch).mockClear();
        vi.mocked(api.undoRejectOrphanMatch).mockRejectedValueOnce(new Error('Undo failed (500).'));
        const store = makeRejectedAgainstStore();
        renderSplitBanner(store);
        const row = within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/coalfall/)
          .closest('li')!;
        fireEvent.change(within(row).getByRole('combobox'), { target: { value: 'marrow' } });
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });

        fireEvent.click(linkButton);

        await waitFor(() => {
          expect(store.getState().notifications.toasts).toHaveLength(1);
        });
        expect(store.getState().notifications.toasts[0]).toMatchObject({
          kind: 'error',
          message: 'Undo failed (500).',
        });
        expect(api.linkOrphanMatch).not.toHaveBeenCalled();
        // Busy state resets so the row isn't stuck disabled.
        await waitFor(() => {
          expect(linkButton).not.toBeDisabled();
        });
      });

      /* F5 — the busy flag must stay set across the WHOLE reused-undo +
         link span, not drop to null the moment the nested undo settles
         (which used to re-enable "Not the same character" mid-flight,
         letting a second click race a reject against the in-flight link).
         Mutation-verified: reverting handleUndoOrphanRejection to own the
         busy flag internally (its own setOrphanRejectBusyId/finally around
         the undo call, called from handleLinkOrphanMatch instead of
         performUndoOrphanRejection) turns this red — the reject button
         becomes enabled right after `resolveUndo()`, before the link call
         even starts. */
      it('F5 — the busy flag stays set across the reused undo AND the link call, with no re-enabled window in between', async () => {
        let resolveUndo: (() => void) | undefined;
        vi.mocked(api.undoRejectOrphanMatch).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveUndo = () =>
                /* Deliberately resolution: null (unlike the other
                   undoRejectOrphanMatch mocks in this describe block) — this
                   row was never previously linked, so undoing ITS rejection
                   alone restores nothing yet; only the link POST below
                   actually resolves it. Keeping the row unresolved through
                   the undo step is what keeps it (and its buttons) mounted
                   in needs-your-decision for the whole test, so the
                   mid-flight busy-flag check below observes the SAME live
                   button rather than one already detached by an earlier,
                   unrelated section move. */
                resolve({
                  characterId: 'marrow',
                  orphanedId: 'coalfall',
                  wasRejected: true,
                  resolution: null,
                  resolvedCharacterId: undefined,
                  removedFrom: ['coalfall'],
                });
            }),
        );
        let resolveLink: (() => void) | undefined;
        vi.mocked(api.linkOrphanMatch).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveLink = () =>
                resolve({
                  characterId: 'marrow',
                  orphanedId: 'coalfall',
                  resolution: 'history',
                  resolvedCharacterId: 'marrow',
                });
            }),
        );
        const store = makeRejectedAgainstStore();
        renderSplitBanner(store);
        const row = within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/coalfall/)
          .closest('li')!;
        fireEvent.change(within(row).getByRole('combobox'), { target: { value: 'marrow' } });
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });
        const rejectButton = within(row).getByRole('button', { name: /not the same character/i });

        fireEvent.click(linkButton);

        await waitFor(() => expect(api.undoRejectOrphanMatch).toHaveBeenCalled());
        expect(rejectButton).toBeDisabled();

        resolveUndo?.();
        await waitFor(() => expect(api.linkOrphanMatch).toHaveBeenCalled());
        // The undo has now resolved but the link hasn't finished — the row
        // must STILL be busy, not re-enabled in the gap between the two.
        expect(rejectButton).toBeDisabled();

        resolveLink?.();
        // The link's own success resolution ('history' -> 'alias') moves the
        // row out of needs-your-decision entirely, so the settled state to
        // assert is the section closing — not this now-detached button node
        // becoming enabled, which it never will since it unmounts instead.
        await waitFor(() => {
          expect(screen.queryByTestId('orphaned-needs-decision')).not.toBeInTheDocument();
        });
      });

      it('decision 4 — the link button is disabled for a reserved fold-bucket candidate, with a visible reason', () => {
        const unknownMale: Character = {
          id: 'unknown-male',
          name: 'Unknown (Male)',
          role: 'character',
          color: 'unset',
        };
        const store = configureStore({
          reducer: {
            loadedBook: heldBook('b_current'),
            ui: uiSlice.reducer,
            cast: castSlice.reducer,
            castDesign: castDesignSlice.reducer,
            notifications: notificationsSlice.reducer,
          },
          preloadedState: {
            ui: {
              ...uiSlice.getInitialState(),
              stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
            },
            cast: {
              ...castSlice.getInitialState(),
              characters: [narrator, marrow, unknownMale],
              orphanedCharacterFallbacks: {
                coalfall: { resolution: 'unresolved' as const, segments: 67, audioCurrent: 'false' as const },
              },
            },
          },
        });
        render(
          <Provider store={store}>
            <CastView
              characters={[narrator, marrow, unknownMale]}
              setCharacters={() => {}}
              library={library}
              title="The Northern Star"
              onOpenProfile={() => {}}
              onShowMatchDetail={() => {}}
              driftEvents={[]}
              onShowDrift={() => {}}
              onContinueToManuscript={() => {}}
            />
          </Provider>,
        );
        const row = within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/coalfall/)
          .closest('li')!;
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });
        const select = within(row).getByRole('combobox') as HTMLSelectElement;

        fireEvent.change(select, { target: { value: 'marrow' } });
        expect(linkButton).not.toBeDisabled();

        fireEvent.change(select, { target: { value: 'unknown-male' } });
        expect(linkButton).toBeDisabled();
        expect(linkButton).toHaveAttribute('title', expect.stringMatching(/shared fallback voice/i));
      });

      /* F1 (CRITICAL) — the row's OWN id (the alias SOURCE) is the
         actually-dangerous direction: linking a shared fold-bucket/narrator
         id as SOURCE would route every speaker who ever fell back to it onto
         one voice, book-wide. Disabled unconditionally for the row,
         regardless of which (non-reserved) candidate is picked — unlike
         decision 4 above, which only disables for a reserved TARGET.
         Mutation-verified: removing `sourceIsReserved` from the button's
         `disabled`/`title` expressions in cast.tsx turns this red (the
         button becomes enabled once a normal candidate like 'marrow' is
         picked). */
      it('F1 (CRITICAL) — a needs-decision row whose OWN id is a reserved fold-bucket id keeps the link action disabled regardless of candidate', () => {
        const store = configureStore({
          reducer: {
            loadedBook: heldBook('b_current'),
            ui: uiSlice.reducer,
            cast: castSlice.reducer,
            castDesign: castDesignSlice.reducer,
            notifications: notificationsSlice.reducer,
          },
          preloadedState: {
            ui: {
              ...uiSlice.getInitialState(),
              stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
            },
            cast: {
              ...castSlice.getInitialState(),
              characters: [narrator, marrow],
              orphanedCharacterFallbacks: {
                'unknown-male': { resolution: 'unresolved' as const, segments: 34, audioCurrent: 'false' as const },
              },
            },
          },
        });
        renderSplitBanner(store);
        const row = screen.getByTestId('orphaned-row-unknown-male');
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });
        const select = within(row).getByRole('combobox') as HTMLSelectElement;

        // A perfectly ordinary, non-reserved candidate — the hazard is the
        // row's own id, not the candidate.
        fireEvent.change(select, { target: { value: 'marrow' } });
        expect(linkButton).toBeDisabled();
        expect(linkButton).toHaveAttribute('title', expect.stringMatching(/shared fallback id/i));
      });

      /* F1/N2 decision — narrator carries the same source-side hazard as the
         fold buckets when the candidate is an ORDINARY character (see
         cast-link-orphan.ts's own doc comment for the reasoning), asserted
         here purely at the disable-button layer. The narrator<->char-narrator
         carve-out is covered by the enabled-case test below. */
      it('F1/N2 decision — a needs-decision row named "narrator" keeps the link action disabled against an ordinary candidate', () => {
        const store = configureStore({
          reducer: {
            loadedBook: heldBook('b_current'),
            ui: uiSlice.reducer,
            cast: castSlice.reducer,
            castDesign: castDesignSlice.reducer,
            notifications: notificationsSlice.reducer,
          },
          preloadedState: {
            ui: {
              ...uiSlice.getInitialState(),
              stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
            },
            cast: {
              ...castSlice.getInitialState(),
              characters: [narrator, marrow],
              orphanedCharacterFallbacks: {
                narrator: { resolution: 'unresolved' as const, segments: 12, audioCurrent: 'false' as const },
              },
            },
          },
        });
        renderSplitBanner(store);
        const row = screen.getByTestId('orphaned-row-narrator');
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });
        fireEvent.change(within(row).getByRole('combobox'), { target: { value: 'marrow' } });
        expect(linkButton).toBeDisabled();
      });

      /* N2 (review round) — the carve-out: narrator IS allowed as the alias
         SOURCE when the picked candidate is itself a narrator id
         (char-narrator here) — narrator<->char-narrator name ONE character
         (see cast-link-orphan.ts's `NORMALISED_NARRATOR_IDS` doc comment),
         a legitimate one-to-one reconciliation, unlike the ordinary-candidate
         case above which must stay disabled. Mutation check: this must fail
         red if the `candidateIsNarrator` carve-out is removed from
         cast.tsx's `sourceIsReserved` expression (i.e. narrator refused as
         SOURCE unconditionally again) — the button would stay disabled here.
         Confirmed red by temporarily reverting the carve-out and re-running
         this file; see PR/report for the observed failure. */
      it('N2 — a needs-decision row named "narrator" enables the link action once the candidate is itself a narrator id (char-narrator)', () => {
        const charNarrator: Character = {
          id: 'char-narrator',
          name: 'The Narrator',
          role: 'narrator',
          color: 'unset',
        };
        const store = configureStore({
          reducer: {
            loadedBook: heldBook('b_current'),
            ui: uiSlice.reducer,
            cast: castSlice.reducer,
            castDesign: castDesignSlice.reducer,
            notifications: notificationsSlice.reducer,
          },
          preloadedState: {
            ui: {
              ...uiSlice.getInitialState(),
              stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
            },
            cast: {
              ...castSlice.getInitialState(),
              characters: [narrator, marrow, charNarrator],
              orphanedCharacterFallbacks: {
                narrator: { resolution: 'unresolved' as const, segments: 12, audioCurrent: 'false' as const },
              },
            },
          },
        });
        render(
          <Provider store={store}>
            <CastView
              characters={[narrator, marrow, charNarrator]}
              setCharacters={() => {}}
              library={library}
              title="The Northern Star"
              onOpenProfile={() => {}}
              onShowMatchDetail={() => {}}
              driftEvents={[]}
              onShowDrift={() => {}}
              onContinueToManuscript={() => {}}
            />
          </Provider>,
        );
        const row = screen.getByTestId('orphaned-row-narrator');
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });
        const select = within(row).getByRole('combobox') as HTMLSelectElement;

        // The ordinary candidate still disables it (same case as the test above).
        fireEvent.change(select, { target: { value: 'marrow' } });
        expect(linkButton).toBeDisabled();

        // Switching to the narrator-id candidate enables it.
        fireEvent.change(select, { target: { value: 'char-narrator' } });
        expect(linkButton).not.toBeDisabled();
      });

      /* F4 — the client-side source check is normalisation-safe too: a
         case/separator-drifted spelling of a reserved id (`Unknown_Male`)
         must still disable the row, mirroring the server's own
         `normaliseIdKey` check. Mutation-verified: swapping
         NORMALISED_RESERVED_LINK_SOURCE_IDS.has(normaliseIdKey(orphanedId))
         for a raw UNKNOWN_BUCKET_IDS.has(orphanedId) turns this red. */
      it('F4 — the source-side reserved check is normalisation-safe: a case/separator-drifted id still disables the link action', () => {
        const store = configureStore({
          reducer: {
            loadedBook: heldBook('b_current'),
            ui: uiSlice.reducer,
            cast: castSlice.reducer,
            castDesign: castDesignSlice.reducer,
            notifications: notificationsSlice.reducer,
          },
          preloadedState: {
            ui: {
              ...uiSlice.getInitialState(),
              stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
            },
            cast: {
              ...castSlice.getInitialState(),
              characters: [narrator, marrow],
              orphanedCharacterFallbacks: {
                Unknown_Male: { resolution: 'unresolved' as const, segments: 9, audioCurrent: 'false' as const },
              },
            },
          },
        });
        renderSplitBanner(store);
        const row = screen.getByTestId('orphaned-row-Unknown_Male');
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });
        fireEvent.change(within(row).getByRole('combobox'), { target: { value: 'marrow' } });
        expect(linkButton).toBeDisabled();
      });

      /* F4 — the TARGET side is also normalisation-safe: a live cast row
         whose own id drifted to a case/separator variant of a reserved
         bucket id (the #2040 `the_torment`/`the-torment` shape, applied to a
         bucket id) must still disable the link action when picked as the
         candidate. Mutation-verified: swapping
         UNKNOWN_BUCKET_IDS.has(normaliseIdKey(candidateId)) for a raw
         UNKNOWN_BUCKET_IDS.has(candidateId) turns this red. */
      it('F4 — the TARGET-side reserved check is normalisation-safe: a case/separator-drifted candidate id still disables the link action', () => {
        const driftedBucket: Character = {
          id: 'Unknown_Male',
          name: 'Unknown (Male)',
          role: 'character',
          color: 'unset',
        };
        const store = configureStore({
          reducer: {
            loadedBook: heldBook('b_current'),
            ui: uiSlice.reducer,
            cast: castSlice.reducer,
            castDesign: castDesignSlice.reducer,
            notifications: notificationsSlice.reducer,
          },
          preloadedState: {
            ui: {
              ...uiSlice.getInitialState(),
              stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
            },
            cast: {
              ...castSlice.getInitialState(),
              characters: [narrator, marrow, driftedBucket],
              orphanedCharacterFallbacks: {
                coalfall: { resolution: 'unresolved' as const, segments: 67, audioCurrent: 'false' as const },
              },
            },
          },
        });
        render(
          <Provider store={store}>
            <CastView
              characters={[narrator, marrow, driftedBucket]}
              setCharacters={() => {}}
              library={library}
              title="The Northern Star"
              onOpenProfile={() => {}}
              onShowMatchDetail={() => {}}
              driftEvents={[]}
              onShowDrift={() => {}}
              onContinueToManuscript={() => {}}
            />
          </Provider>,
        );
        const row = screen.getByTestId('orphaned-row-coalfall');
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });
        const select = within(row).getByRole('combobox') as HTMLSelectElement;

        fireEvent.change(select, { target: { value: 'Unknown_Male' } });
        expect(linkButton).toBeDisabled();
      });

      /* F3 — `resolution: null` means the write landed but is still blocked
         by a live rejection; the toast must say so instead of claiming a
         clean success. Mutation-verified: reverting the toast message/kind
         to the old unconditional "Linked…"/'info' turns this red (the
         message no longer matches /still blocking/i). */
      it('F3 — toasts a "still blocked" message (not a plain success) when the link response resolution is null', async () => {
        vi.mocked(api.linkOrphanMatch).mockResolvedValueOnce({
          characterId: 'marrow',
          orphanedId: 'coalfall',
          resolution: null,
          resolvedCharacterId: undefined,
        });
        const store = makeSplitStore();
        renderSplitBanner(store);
        const row = within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/coalfall/)
          .closest('li')!;
        fireEvent.change(within(row).getByRole('combobox'), { target: { value: 'marrow' } });
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });

        fireEvent.click(linkButton);

        await waitFor(() => {
          expect(store.getState().notifications.toasts).toHaveLength(1);
        });
        expect(store.getState().notifications.toasts[0]).toMatchObject({
          kind: 'warn',
          message: expect.stringMatching(/still blocking/i),
        });
      });

      it('shows an error toast and resets the busy state when the link call fails', async () => {
        vi.mocked(api.linkOrphanMatch).mockRejectedValueOnce(new Error('Link match failed (500).'));
        const store = makeSplitStore();
        renderSplitBanner(store);
        const row = within(screen.getByTestId('orphaned-needs-decision'))
          .getByText(/coalfall/)
          .closest('li')!;
        fireEvent.change(within(row).getByRole('combobox'), { target: { value: 'marrow' } });
        const linkButton = within(row).getByRole('button', { name: /link to this character/i });

        fireEvent.click(linkButton);

        await waitFor(() => {
          expect(store.getState().notifications.toasts).toHaveLength(1);
        });
        expect(store.getState().notifications.toasts[0]).toMatchObject({
          kind: 'error',
          message: 'Link match failed (500).',
        });
        // The failed call never landed locally — the row stays put.
        expect(store.getState().cast.orphanedCharacterFallbacks?.coalfall).toEqual({
          resolution: 'unresolved',
          segments: 67,
          // #2129 x #2238 (merge-reconciliation fix) — makeSplitStore seeds
          // this row's audioCurrent as 'false'; a failed link call never
          // dispatches applyOrphanLink, so the field is untouched, not
          // dropped.
          audioCurrent: 'false',
        });
        expect(linkButton).not.toBeDisabled();
      });
    });

    it('#2040 Task 17 fix round 2 — shows an error toast and resets the busy state when the reject call fails', async () => {
      vi.mocked(api.rejectOrphanMatch).mockRejectedValueOnce(new Error('Reject match failed (500).'));
      const store = makeSplitStore();
      renderSplitBanner(store);
      fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled/i }));
      const row = within(screen.getByTestId('orphaned-auto-reconciled-current')).getByText(/mayrin/).closest('li')!;
      const rejectButton = within(row).getByRole('button', { name: /not the same character/i });

      fireEvent.click(rejectButton);

      await waitFor(() => {
        expect(store.getState().notifications.toasts).toHaveLength(1);
      });
      expect(store.getState().notifications.toasts[0]).toMatchObject({
        kind: 'error',
        message: 'Reject match failed (500).',
      });
      // The failed call never landed locally — the entry is untouched,
      // including 'audioCurrent' (makeSplitStore's initial 'true' — the
      // reducer never ran, so it did not get forced to 'unknown').
      expect(store.getState().cast.orphanedCharacterFallbacks?.mayrin).toEqual({
        resolution: 'alias',
        resolvedCharacterId: 'marrow',
        segments: 6,
        audioCurrent: 'true',
      });
      // Busy state resets after the failure — the button isn't stuck disabled.
      await waitFor(() => {
        expect(rejectButton).not.toBeDisabled();
      });
    });

    it('#2040 Task 17 fix round 2 — disables the reject button while the request is in flight', async () => {
      // The shared module-level mock isn't reset between tests in this file
      // (no global afterEach clears it) — clear it here so the call-count
      // assertion below reflects only this test's own action.
      vi.mocked(api.rejectOrphanMatch).mockClear();
      let resolveReject: (() => void) | undefined;
      vi.mocked(api.rejectOrphanMatch).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveReject = () =>
              resolve({
                characterId: 'marrow',
                orphanedId: 'mayrin',
                alreadyPresent: false,
                resolution: null,
                resolvedCharacterId: undefined,
              });
          }),
      );
      const store = makeSplitStore();
      renderSplitBanner(store);
      fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled/i }));
      const row = within(screen.getByTestId('orphaned-auto-reconciled-current')).getByText(/mayrin/).closest('li')!;
      const rejectButton = within(row).getByRole('button', { name: /not the same character/i });
      expect(rejectButton).not.toBeDisabled();

      fireEvent.click(rejectButton);
      // Still awaiting the mocked promise — busy, so disabled.
      await waitFor(() => {
        expect(rejectButton).toBeDisabled();
      });

      await act(async () => {
        resolveReject?.();
        await Promise.resolve();
      });
      // Resolved — the row moved out of auto-reconciled (unresolved now), so
      // the button no longer exists to assert on; confirm the call landed
      // exactly once instead (no duplicate dispatch from a stuck busy state).
      expect(api.rejectOrphanMatch).toHaveBeenCalledTimes(1);
    });

    describe('#2129 — the auto-reconciled disclosure splits by audio currency', () => {
      const orphan = (over: Partial<OrphanedCharacterFallback>): OrphanedCharacterFallback => ({
        resolution: 'alias',
        resolvedCharacterId: 'marrow',
        segments: 3,
        audioCurrent: 'true',
        ...over,
      });

      function renderWithOrphans(orphanedCharacterFallbacks: Record<string, OrphanedCharacterFallback>) {
        const store = configureStore({
          reducer: {
            loadedBook: heldBook('b_current'),
            ui: uiSlice.reducer,
            cast: castSlice.reducer,
            castDesign: castDesignSlice.reducer,
            notifications: notificationsSlice.reducer,
          },
          preloadedState: {
            ui: {
              ...uiSlice.getInitialState(),
              stage: { kind: 'ready', bookId: 'b_current', view: 'cast' } as never,
            },
            cast: {
              ...castSlice.getInitialState(),
              characters: [narrator, marrow],
              orphanedCharacterFallbacks,
            },
          },
        });
        render(
          <Provider store={store}>
            <CastView
              characters={[narrator, marrow]}
              setCharacters={() => {}}
              library={library}
              title="The Northern Star"
              onOpenProfile={() => {}}
              onShowMatchDetail={() => {}}
              driftEvents={[]}
              onShowDrift={() => {}}
              onContinueToManuscript={() => {}}
            />
          </Provider>,
        );
        return store;
      }

      it('splits the auto-reconciled disclosure by audio currency (#2129)', () => {
        renderWithOrphans({
          fine: orphan({ audioCurrent: 'true' }),
          stale: orphan({ audioCurrent: 'false', segments: 67 }),
          dunno: orphan({ audioCurrent: 'unknown', segments: 1 }),
          missing: orphan({ resolution: 'unresolved', resolvedCharacterId: undefined, audioCurrent: 'false' }),
        });

        // Both auto-reconciled sections are COLLAPSED and both counts are readable.
        expect(screen.getByText(/1 character id auto-reconciled — audio is current/i)).toBeInTheDocument();
        expect(
          screen.getByText(/2 character ids auto-reconciled — audio needs a re-render/i),
        ).toBeInTheDocument();
        // The needs-decision section is untouched by this change.
        expect(screen.getByText(/1 character id needs your decision/i)).toBeInTheDocument();
      });

      it('keeps the actionable count visible without expanding anything (#2129)', () => {
        renderWithOrphans({ stale: orphan({ audioCurrent: 'false', segments: 67 }) });
        // No click. The number an operator acts on must be in the collapsed header.
        expect(
          screen.getByText(/1 character id auto-reconciled — audio needs a re-render/i),
        ).toBeInTheDocument();
        expect(screen.queryByText(/67 segments/i)).not.toBeInTheDocument(); // detail stays inside
      });

      it('buckets unknown with needs-a-re-render, never with current (#2129)', () => {
        renderWithOrphans({ dunno: orphan({ audioCurrent: 'unknown' }) });
        expect(screen.queryByText(/audio is current/i)).not.toBeInTheDocument();
        expect(screen.getByText(/audio needs a re-render/i)).toBeInTheDocument();
      });
    });
  });

  it('clears the fallback pill once a voice is designed + regenerated (no fallback in the map)', () => {
    /* After designing the voice + regenerating, generation writes snapshots
       with no renderedFallbackEngine → the map no longer carries the id, so
       the design lifecycle pill ("Designed") shows again. */
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
      preloadedState: {
        cast: { ...castSlice.getInitialState(), renderedFallbackByCharacter: {} },
      },
    });
    render(
      <Provider store={store}>
        <CastView
          characters={[marrowQwen]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    const row = rowFor('Mr. Marrow');
    expect(within(row).getByText('Designed')).toBeInTheDocument();
    expect(within(row).queryByText('Fallback (Kokoro)')).toBeNull();
  });

  it('optimistically marks the matched voice sampled after a successful Qwen audition', async () => {
    /* The library only re-hydrates on book/stage/engine/genProgress change, so
       the cast view dispatches voicesActions.markSampled on a successful sample
       synth to flip the pill live. Assert the store mutation (the rendered pill
       reads the static `library` prop in this harness). */
    vi.mocked(playSampleWithAutoLoad).mockClear();
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        voices: voicesSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
      preloadedState: {
        voices: { ...voicesSlice.getInitialState(), loaded: true, voices: library },
      },
    });
    render(
      <Provider store={store}>
        <CastView
          characters={[marrowQwen]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    const row = rowFor('Mr. Marrow');
    const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
    fireEvent.click(swatch);
    await waitFor(() =>
      expect(store.getState().voices.voices.find((v) => v.id === 'v_marrow')?.sampled).toBe(true),
    );
  });

  it('renders the lifecycle pill and the Carried badge as separate, coexisting markers', () => {
    renderView();
    /* marrow: coqui, voiceState 'generated', no match → "Matched" pill only.
       narrator: coqui voice, voiceState 'reused' + matchedFrom → "Matched"
       lifecycle pill AND a Carried provenance badge (they no longer collapse
       into a single "Carried" pill). */
    const marrowRow = rowFor('Mr. Marrow');
    expect(within(marrowRow).getByText('Matched')).toBeInTheDocument();
    expect(within(marrowRow).queryByTestId('reused-badge')).toBeNull();

    const narratorRow = rowFor('Narrator');
    expect(within(narratorRow).getByText('Matched')).toBeInTheDocument();
    expect(within(narratorRow).getByTestId('reused-badge')).toBeInTheDocument();
    expect(within(narratorRow).getByText('Carried')).toBeInTheDocument();
  });

  it('shows "Generated · Carried" together for a reused Qwen voice', () => {
    /* The real-world case the badge split fixes: a character reused from a
       prior book whose matched library voice is a bespoke Qwen voice. The
       provenance lives on `matchedFrom`; the Qwen lifecycle on the matched
       voice (its `generated` flag) — both must render, where the old single
       pill showed only "Carried". */
    const reusedQwen: Character = { ...narrator, voiceId: 'v_qwen_narrator' };
    const qwenLib: Voice[] = [
      {
        id: 'v_qwen_narrator',
        character: 'Narrator',
        bookId: 'b_prev',
        bookTitle: 'the Coalfall Commission',
        attributes: ['descriptive'],
        gradient: ['#E5B69C', '#C77B5C'],
        usedIn: 2,
        source: 'library',
        generated: true,
        ttsVoice: { provider: 'qwen', name: 'qwen-narrator-abc', description: 'Designed voice' },
        overrideTtsVoices: { qwen: { name: 'qwen-narrator-abc' } },
      },
    ];
    renderWithLibrary([reusedQwen], qwenLib);
    const row = rowFor('Narrator');
    expect(within(row).getByText('Generated')).toBeInTheDocument();
    expect(within(row).getByTestId('reused-badge')).toBeInTheDocument();
    expect(within(row).getByText('Carried')).toBeInTheDocument();
  });

  it('renders a Qwen row without throwing when the library is empty (defensive)', () => {
    renderWithLibrary([marrowQwen], []);
    const row = rowFor('Mr. Marrow');
    /* No matched voice ⇒ generated unknown ⇒ conservative "Designed". */
    expect(within(row).getByText('Designed')).toBeInTheDocument();
  });

  it('shows "Needs voice" for a DEFAULT-engine character on a Qwen project (not a stale "Matched")', () => {
    /* The Lady Thorne bug: a character with no per-character `ttsEngine`
       still synthesises via the project default (Qwen), so an undesigned one
       must read "Needs voice" — not the preset "Matched" pill its voiceState
       would otherwise produce. The Status column resolves the effective engine
       (c.ttsEngine ?? project engine), so flipping the project to Qwen flips
       the pill. */
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    store.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-0.6b'));
    /* marrow: voiceState 'generated', no ttsEngine, no qwen override; empty
       library ⇒ no matched voice. */
    render(
      <Provider store={store}>
        <CastView
          characters={[marrow]}
          setCharacters={() => {}}
          library={[]}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    const row = rowFor('Mr. Marrow');
    expect(within(row).getByText('Needs voice')).toBeInTheDocument();
    expect(within(row).queryByText('Matched')).toBeNull();
  });
});

/* Plan 81 wave 3 — responsive layout coverage.

   The cast view collapses to a single-column card list under `md:` and
   tucks the voice library aside behind a bottom-sheet under `lg:`. The
   tests below pin the smallest viewport (phone, 375×667) so the
   following invariants survive future refactors:

   1. View renders without throwing at phone viewport.
   2. The "Library" pill is reachable + opens the bottom-sheet on tap.
   3. The card list (md:hidden block) is mounted alongside the desktop
      grid — both DOM trees coexist so tests + CSS media queries can
      pick the right one based on viewport. */

function setViewport(width: number, height: number) {
  /* jsdom's window dimensions are writable but matchMedia is a stub
     that always returns matches=false. We can't make CSS media queries
     resolve, but we CAN control the lazy initialiser inside CastView
     (showLibrary default reads window.innerWidth). Wrapping both
     in helpers so the dependency is explicit at the call sites. */
  Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', {
    writable: true,
    configurable: true,
    value: height,
  });
}

describe('CastView responsive (phone 375x667)', () => {
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;
  beforeEach(() => {
    setViewport(375, 667);
  });
  afterEach(() => {
    setViewport(originalInnerWidth, originalInnerHeight);
  });

  it('renders without throwing at phone viewport', () => {
    expect(() => renderView()).not.toThrow();
    /* Heading still mounts even though half the layout is hidden by
       Tailwind's md:hidden / hidden md:block; both DOM trees are in
       the document, only one visible per breakpoint. */
    expect(screen.getByText(/Voices generated from/)).toBeInTheDocument();
  });

  it('defaults the voice-library sheet to closed under lg', () => {
    renderView();
    /* The sheet wraps the panel in a role=dialog when open. At phone
       width with the default-closed behaviour, no dialog is mounted. */
    expect(screen.queryByRole('dialog', { name: /Voice library/ })).toBeNull();
  });

  it('opens the voice-library bottom-sheet when the Library pill is tapped', () => {
    renderView();
    /* The pill is labelled "Show voice library" when closed; the
     * visible text collapses to "Library" under sm. */
    const pill = screen.getByRole('button', { name: /voice library/i });
    fireEvent.click(pill);
    expect(screen.getByRole('dialog', { name: /Voice library/ })).toBeInTheDocument();
  });

  it('renders character entries in both the desktop grid AND the mobile card list', () => {
    renderView();
    /* Both subtrees mount — Tailwind's hidden/visible switch is purely
       CSS, so the React DOM has 2x rows for each character. The test
       asserts the multiplicity directly. */
    const marrowHits = screen.getAllByText('Mr. Marrow');
    expect(marrowHits.length).toBeGreaterThanOrEqual(2);
  });
});

describe('CastView responsive touch-target sizing', () => {
  it('floating selection pill buttons each meet the 44px touch target', () => {
    renderView();
    /* Open the floating pill by toggling one selection. */
    fireEvent.click(checkboxIn(rowFor('Narrator')));
    /* Compare + Clear are the two action buttons inside the floating pill —
       each carries min-h-[44px] so a thumb tap on a phone clears the WCAG
       2.5.5 target-size threshold. */
    const compare = screen.getByRole('button', { name: /^Compare$/ });
    expect(compare.className).toMatch(/min-h-\[44px\]/);
    const clear = screen.getByRole('button', { name: /Clear selection/ });
    expect(clear.className).toMatch(/min-h-\[44px\]/);
  });

  it('floating selection pill rides above the mini-player via --mini-player-h (#5804)', () => {
    renderView();
    fireEvent.click(checkboxIn(rowFor('Narrator')));
    const pill = screen.getByRole('button', { name: /^Compare$/ }).closest('.fixed')!;
    /* Unset variable falls back to the old bottom-4 / sm:bottom-6 offsets. */
    expect(pill.className).toContain(
      'bottom-[max(1rem,calc(var(--mini-player-h,0px)_+_1rem))]',
    );
    expect(pill.className).toContain(
      'sm:bottom-[max(1.5rem,calc(var(--mini-player-h,0px)_+_1.5rem))]',
    );
  });

  it('no longer offers a batch Regenerate button in the selection pill (plan 114)', () => {
    renderView();
    fireEvent.click(checkboxIn(rowFor('Narrator')));
    /* Per-character / batch regen was removed — the pill only compares now.
       Regeneration happens per-chapter (drawer "Regenerate this character"
       → CharacterRegenerateModal). */
    expect(screen.queryByRole('button', { name: /Regenerate/ })).toBeNull();
  });
});

/* #6259 — Assign writes through the route, so its store needs an open book and the rows. */
function openBookStore(characters: Character[]) {
  return configureStore({
    reducer: {
      ui: uiSlice.reducer,
      cast: castSlice.reducer,
      castDesign: castDesignSlice.reducer,
      loadedBook: heldBook('b_current'),
    },
    preloadedState: {
      ui: {
        ...uiSlice.getInitialState(),
        stage: {
          kind: 'ready' as const,
          bookId: 'b_current',
          view: 'cast' as const,
          currentChapterId: 1,
          openProfileId: null,
        },
      },
      cast: { ...castSlice.getInitialState(), characters },
    },
  });
}

describe('CastView desktop drag-drop is intact', () => {
  /* Plan 81 wave 3 invariant: the cast.tsx onDragOver/onDragLeave/onDrop
     handlers on the desktop grid rows remain functional. Wave 4 will add
     tap-to-assign as a parallel path — this test pins that the drag-drop
     path was not removed in the responsive refactor. */

  it('a voice drag-and-drop onto a character row still writes the voice', async () => {
    vi.mocked(api.setVoiceOverride).mockClear();
    const store = openBookStore([narrator, marrow]);
    render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    /* Start a drag from the library voice card so the cast view's
       draggingVoiceId state is populated, then fire drop on the row.
       The library card displays the voice.character name (Narrator)
       inside a draggable div. */
    const libraryCard = screen
      .getAllByText('Narrator')
      .map((el) => el.closest('div[draggable]'))
      .find((n): n is HTMLElement => !!n);
    expect(libraryCard).toBeTruthy();
    act(() => {
      fireEvent.dragStart(libraryCard!, {
        dataTransfer: { effectAllowed: 'copy', setData: () => {} },
      });
    });
    const marrowRow = rowFor('Mr. Marrow');
    await act(async () => {
      fireEvent.dragOver(marrowRow);
      fireEvent.drop(marrowRow);
    });
    expect(api.setVoiceOverride).toHaveBeenCalledWith(
      'marrow',
      { engine: 'coqui', name: 'Aaron Dreschner' },
      { scope: 'book', bookId: 'b_current' },
    );
  });

  it("resolves a drag-and-drop to this book's own voice, not an unrelated book's same-id voice", async () => {
    /* Regression: two unrelated books' voiceId-less characters (e.g. both
       named-generically 'narrator') can share a bare Voice.id in the
       aggregated library array now that the server no longer merges them
       cross-book without an explicit voiceId. `draggingVoiceId` only ever
       carries the bare id, so `findVoice` must prefer this book's own
       `source: 'current'` entry — otherwise a same-id foreign-book entry
       (listed first here, to prove order independence) silently wins. */
    const ownNarratorVoice: Voice = {
      id: 'narrator',
      character: 'Narrator',
      bookTitle: 'The Northern Star',
      bookId: 'b_current',
      attributes: [],
      gradient: ['#000', '#fff'],
      usedIn: 1,
      source: 'current',
      ttsVoice: { provider: 'coqui', name: 'Aaron Dreschner', description: 'Mid' },
    };
    const foreignNarratorVoice: Voice = {
      ...ownNarratorVoice,
      bookId: 'b_other',
      bookTitle: 'Some Other Book',
      source: 'library',
      ttsVoice: { provider: 'coqui', name: 'Viktor Menelaos', description: 'Other' },
    };
    vi.mocked(api.setVoiceOverride).mockClear();
    const store = openBookStore([marrow]);
    render(
      <Provider store={store}>
        <CastView
          characters={[marrow]}
          setCharacters={() => {}}
          library={[foreignNarratorVoice, ownNarratorVoice]}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    /* Default tab is 'current' (no series voices), so only the own-book
       card renders — exactly the "user only ever touched their own card"
       scenario the bug still breaks, since findVoice re-searches the WHOLE
       library array by bare id regardless of which card was dragged. */
    const libraryCard = screen
      .getAllByText('Narrator')
      .map((el) => el.closest('div[draggable]'))
      .find((n): n is HTMLElement => !!n);
    expect(libraryCard).toBeTruthy();
    act(() => {
      fireEvent.dragStart(libraryCard!, {
        dataTransfer: { effectAllowed: 'copy', setData: () => {} },
      });
    });
    const marrowRow = rowFor('Mr. Marrow');
    await act(async () => {
      fireEvent.dragOver(marrowRow);
      fireEvent.drop(marrowRow);
    });
    /* The voice name proves which of the two same-id cards was applied. */
    expect(api.setVoiceOverride).toHaveBeenCalledWith(
      'marrow',
      { engine: 'coqui', name: 'Aaron Dreschner' },
      { scope: 'book', bookId: 'b_current' },
    );
  });
});

/* Plan 81 wave 4 — tap-to-assign is the touch-friendly parallel path
   to drag-and-drop. Tapping the "Assign" pill on a voice card captures
   that voice; tapping any character row applies it via the same
   `assignVoice` path (#6243; between presets, `assignPresetFlow`). Sticky banner at the top surfaces
   the in-flight state; Cancel button + "Assign" pill tap toggles
   exit the mode. Desktop drag-drop stays intact (tested above). */
describe('CastView wave-4 tap-to-assign', () => {
  it('starts in the no-assignment state (no banner visible)', () => {
    renderView();
    expect(screen.queryByTestId('tap-assign-banner')).toBeNull();
  });

  it('tapping a voice card "Assign" pill surfaces the sticky banner', () => {
    renderView();
    /* The library renders one Assign pill per voice card. Pick the
       Narrator voice card's pill. */
    const assignPills = screen.getAllByRole('button', {
      name: /^Assign Narrator to a character$/,
    });
    expect(assignPills.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(assignPills[0]);
    const banner = screen.getByTestId('tap-assign-banner');
    expect(banner.textContent).toMatch(/Assigning/);
    expect(banner.textContent).toContain('Narrator');
  });

  it('tapping a character row in assignment mode applies the voice', async () => {
    vi.mocked(api.setVoiceOverride).mockClear();
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        loadedBook: heldBook('b_current'),
      },
      preloadedState: {
        ui: {
          ...uiSlice.getInitialState(),
          ttsModelKey: 'coqui-xtts-v2' as TtsModelKey,
          stage: {
            kind: 'ready' as const,
            bookId: 'b_current',
            view: 'cast' as const,
            currentChapterId: 1,
            openProfileId: null,
          },
        },
        cast: { ...castSlice.getInitialState(), characters: [narrator, marrow] },
      },
    });
    const setCharacters = vi.fn();
    render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow]}
          setCharacters={setCharacters}
          /* A voice Marrow does not already speak. */
          library={library.map((v) => ({
            ...v,
            ttsVoice: { ...v.ttsVoice!, name: 'Damien Black' },
          }))}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    /* Enter assignment mode for the Narrator voice card. */
    const assignPills = screen.getAllByRole('button', {
      name: /^Assign Narrator to a character$/,
    });
    fireEvent.click(assignPills[0]);
    /* Tap Marrow's row — the same code path as handleDrop. */
    await act(async () => {
      fireEvent.click(rowFor('Mr. Marrow'));
    });
    expect(api.setVoiceOverride).toHaveBeenCalledWith(
      'marrow',
      { engine: 'coqui', name: 'Damien Black' },
      { scope: 'book', bookId: 'b_current' },
    );
    expect(setCharacters).not.toHaveBeenCalled();
    /* Banner clears after assignment. */
    expect(screen.queryByTestId('tap-assign-banner')).toBeNull();
  });

  it('Cancel button on the banner exits assignment mode without applying', () => {
    const setCharacters = vi.fn();
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow]}
          setCharacters={setCharacters}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    const assignPills = screen.getAllByRole('button', {
      name: /^Assign Narrator to a character$/,
    });
    fireEvent.click(assignPills[0]);
    expect(screen.getByTestId('tap-assign-banner')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }));
    expect(screen.queryByTestId('tap-assign-banner')).toBeNull();
    expect(setCharacters).not.toHaveBeenCalled();
  });

  it('the Assign pill has a ≥44px touch target', () => {
    renderView();
    const assignPills = screen.getAllByRole('button', {
      name: /^Assign Narrator to a character$/,
    });
    expect(assignPills[0].className).toMatch(/min-h-\[44px\]/);
    expect(assignPills[0].className).toMatch(/min-w-\[44px\]/);
  });
});

describe('CastView drift pill — per-character entry to the Voice Drift Detector', () => {
  /* The per-row drift pill (amber badge next to the character name)
     must call onShowDrift WITH the character id, so the modal opens
     scoped to that one character. The top-banner button still calls
     onShowDrift with no argument — that one stays unscoped. */
  it('per-row drift pill click dispatches onShowDrift(characterId)', () => {
    const onShowDrift = vi.fn();
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    const driftedNarrator: Character = {
      ...narrator,
      id: 'narrator',
    };
    render(
      <Provider store={store}>
        <CastView
          characters={[driftedNarrator, marrow]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[
            {
              id: 'd1',
              bookId: 'b1',
              characterId: 'narrator',
              chapterId: 2,
              chapterTitle: 'Chapter 2',
              severity: 'severe',
              factor: 'voice',
              factorLabel: 'Voice',
              description: 'Voice changed.',
              autoQueueable: true,
              detected: '2026-01-01T00:00:00Z',
              suggestedAction: 'regenerate_chapter',
            } as unknown as never,
          ]}
          onShowDrift={onShowDrift}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    /* Pill is rendered twice in the DOM — once in the desktop table
       layout and once in the mobile card layout. Either click should
       fire the same handler with the same characterId. */
    const pills = screen.getAllByTitle(/1 chapter with voice drift/);
    expect(pills.length).toBeGreaterThan(0);
    fireEvent.click(pills[0]);
    expect(onShowDrift).toHaveBeenCalledTimes(1);
    expect(onShowDrift).toHaveBeenCalledWith('narrator');
  });

  it('banner counts DISTINCT chapters, not raw drift events', () => {
    /* The Everblaze bug: two characters drift in the SAME chapter. Raw event
       count = 2, but regenerating the chapter clears both, so the banner —
       and each character's row pill — must report 1 chapter, not 2. */
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    const mkDrift = (characterId: string, factor: string): DriftEvent =>
      ({
        id: `d:${characterId}:${factor}`,
        bookId: 'b1',
        characterId,
        chapterId: 2,
        chapterTitle: 'Chapter 2',
        severity: 'severe',
        factor,
        factorLabel: factor,
        description: 'drift',
        autoQueueable: true,
        detected: '2026-01-01T00:00:00Z',
        suggestedAction: 'regenerate_chapter',
      }) as unknown as DriftEvent;
    render(
      <Provider store={store}>
        <CastView
          characters={[{ ...narrator, id: 'narrator' }, marrow]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[
            mkDrift('narrator', 'voice'),
            mkDrift('narrator', 'pace'),
            mkDrift('marrow', 'voice'),
          ]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    /* Banner: 3 events across 2 characters + 2 factors, all in chapter 2 → 1. */
    expect(screen.getByText(/Voice drift detected in 1 chapter\b/)).toBeInTheDocument();
    /* narrator's row pill: 2 factor-events, 1 chapter. */
    expect(screen.getAllByTitle(/1 chapter with voice drift/).length).toBeGreaterThan(0);
  });
});

describe('CastView row ordering — wired into render', () => {
  function renderCast(chars: Character[]) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    return render(
      <Provider store={store}>
        <CastView
          characters={chars}
          setCharacters={() => {}}
          library={[]}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
  }
  const mk = (id: string, name: string, lines: number): Character =>
    ({ id, name, role: 'r', color: 'narrator', lines }) as Character;

  it('renders desktop rows by line count desc with the unknown bucket last', () => {
    /* Input order deliberately != sorted order so the assertion proves the sort. */
    const { container } = renderCast([
      mk('zeta', 'Zeta', 5),
      mk('unknown-male', 'Unknown male', 9999),
      mk('alpha', 'Alpha', 500),
    ]);
    const rows = Array.from(
      container.querySelectorAll('div[class*="grid-cols-[40px"]'),
    ) as HTMLElement[];
    const order = rows
      .map((row) => {
        if (within(row).queryByText('Alpha')) return 'Alpha';
        if (within(row).queryByText('Zeta')) return 'Zeta';
        if (within(row).queryByText('Unknown male')) return 'Unknown male';
        return null; // header row shares the grid-cols class — ignore it
      })
      .filter((n): n is NonNullable<typeof n> => n !== null);
    expect(order).toEqual(['Alpha', 'Zeta', 'Unknown male']);
  });
});

describe('CastView status filter', () => {
  /* The chip row under the search box lets the user isolate cast members by
     voice-matching status (multi-select, OR) so a growing cast doesn't hide
     characters still on a default voice. Statuses are resolved the same way
     the row pills are (statusFilterKeys → resolveVoiceStatus), so a chip's
     count always equals its filtered row count. */

  /* Default project engine is kokoro (preset), so narrator + marrow both
     resolve to "Matched"; narrator additionally carries the Reused badge. */
  const ghost: Character = {
    id: 'ghost',
    name: 'Ghost',
    role: 'Apparition',
    color: 'mentor',
    lines: 3,
    scenes: 1,
    attributes: [],
    ttsEngine: 'qwen', // Qwen with no designed voice ⇒ "Needs voice"
  };
  const blank: Character = {
    id: 'blank',
    name: 'Blank',
    role: 'Extra',
    color: 'mentor',
    lines: 1,
    scenes: 1,
    attributes: [], // no voiceState, no voiceId ⇒ "Unset"
  };

  function renderFilterView() {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    return render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow, ghost, blank]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
  }

  const filterGroup = () => screen.getByRole('group', { name: 'Filter by voice status' });
  const chip = (label: RegExp) => within(filterGroup()).getByRole('button', { name: label });
  const isPresent = (name: string) => {
    try {
      rowFor(name);
      return true;
    } catch {
      return false;
    }
  };

  it('renders one chip per present status with its live count', () => {
    renderFilterView();
    expect(chip(/^Needs voice/).textContent).toContain('1');
    expect(chip(/^Matched/).textContent).toContain('2'); // narrator + marrow
    expect(chip(/^Unset/).textContent).toContain('1');
    expect(chip(/^Carried/).textContent).toContain('1'); // narrator only
  });

  it('filters to a single status when one chip is active', () => {
    renderFilterView();
    fireEvent.click(chip(/^Needs voice/));
    expect(isPresent('Ghost')).toBe(true);
    expect(isPresent('Narrator')).toBe(false);
    expect(isPresent('Mr. Marrow')).toBe(false);
    expect(isPresent('Blank')).toBe(false);
  });

  it('unions rows across statuses when multiple chips are active (OR)', () => {
    renderFilterView();
    fireEvent.click(chip(/^Needs voice/));
    fireEvent.click(chip(/^Matched/));
    expect(isPresent('Ghost')).toBe(true); // Needs voice
    expect(isPresent('Narrator')).toBe(true); // Matched
    expect(isPresent('Mr. Marrow')).toBe(true); // Matched
    expect(isPresent('Blank')).toBe(false); // Unset — excluded
  });

  it('isolates reused characters via the Carried chip', () => {
    renderFilterView();
    fireEvent.click(chip(/^Carried/));
    expect(isPresent('Narrator')).toBe(true);
    expect(isPresent('Ghost')).toBe(false);
    expect(isPresent('Mr. Marrow')).toBe(false);
    expect(isPresent('Blank')).toBe(false);
  });

  it('Clear resets to showing every character', () => {
    renderFilterView();
    fireEvent.click(chip(/^Needs voice/));
    expect(isPresent('Narrator')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(isPresent('Ghost')).toBe(true);
    expect(isPresent('Narrator')).toBe(true);
    expect(isPresent('Mr. Marrow')).toBe(true);
    expect(isPresent('Blank')).toBe(true);
    /* Clear disappears once no filter is active. */
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
  });

  // Designed Qwen voice, speaks an "angry" quote, but has NO angry variant ⇒ "Needs variants".
  const fury: Character = {
    id: 'fury',
    name: 'Fury',
    role: 'Rival',
    color: 'mentor',
    lines: 4,
    scenes: 1,
    attributes: [],
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-fury', variants: {} } },
  };
  // Designed Qwen voice WITH the matching variant ⇒ "Has variants", not "Needs variants".
  const calm: Character = {
    id: 'calm',
    name: 'Calm',
    role: 'Sage',
    color: 'mentor',
    lines: 4,
    scenes: 1,
    attributes: [],
    ttsEngine: 'qwen',
    overrideTtsVoices: {
      qwen: { name: 'qwen-calm', variants: { angry: { name: 'qwen-calm-angry' } } },
    },
  };
  const variantSentences: Sentence[] = [
    { id: 1, chapterId: 1, text: 'No!', characterId: 'fury', emotion: 'angry' },
    { id: 2, chapterId: 1, text: 'Peace.', characterId: 'calm', emotion: 'angry' },
  ];

  function renderVariantView() {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    return render(
      <Provider store={store}>
        <CastView
          characters={[fury, calm]}
          setCharacters={() => {}}
          library={library}
          sentences={variantSentences}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
  }

  it('renders the resurrected "Has variants" chip with its count', () => {
    renderVariantView();
    expect(chip(/^Has variants/).textContent).toContain('1'); // calm only
  });

  it('filters to has-variants rows when the "Has variants" chip is active', () => {
    renderVariantView();
    fireEvent.click(chip(/^Has variants/));
    expect(isPresent('Calm')).toBe(true);
    expect(isPresent('Fury')).toBe(false);
  });

  it('renders the "Needs variants" chip and filters to unmet-variant rows', () => {
    renderVariantView();
    expect(chip(/^Needs variants/).textContent).toContain('1'); // fury only
    fireEvent.click(chip(/^Needs variants/));
    expect(isPresent('Fury')).toBe(true);
    expect(isPresent('Calm')).toBe(false);
  });
});

describe('CastView — non-English Qwen banner + auto-load (fe-16)', () => {
  function renderWithLanguage(bookLanguage: string, eligibleTtsEngines?: TtsEngine[]) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    return render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow]}
          setCharacters={() => {}}
          library={library}
          title="Северный путь"
          bookLanguage={bookLanguage}
          eligibleTtsEngines={eligibleTtsEngines}
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(api.loadSidecar).mockClear();
  });

  it('hides the banner and never auto-loads Qwen for an English book', async () => {
    /* QwenStatusNotice (mounted in the cast view) independently probes
       /api/qwen/detect for its install nudge, so we don't assert on fetch
       itself — the auto-load is distinguished by api.loadSidecar NOT firing. */
    const fetchSpy = vi
      .fn()
      .mockResolvedValue({ ok: true, json: async () => ({ installed: true }) });
    vi.stubGlobal('fetch', fetchSpy);
    renderWithLanguage('en');
    expect(screen.queryByTestId('cast-qwen-language-banner')).toBeNull();
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled()); // QwenStatusNotice probe settled
    expect(api.loadSidecar).not.toHaveBeenCalled();
  });

  it('shows the banner and auto-loads Qwen when installed for a non-English book', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ installed: true }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    renderWithLanguage('ru');
    expect(screen.getByTestId('cast-qwen-language-banner')).toBeInTheDocument();
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/qwen/detect'));
    await waitFor(() => expect(api.loadSidecar).toHaveBeenCalledWith({ engine: 'qwen' }));
  });

  it('shows the banner but does NOT load Qwen when it is not installed', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ installed: false }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    renderWithLanguage('ru');
    expect(screen.getByTestId('cast-qwen-language-banner')).toBeInTheDocument();
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(api.loadSidecar).not.toHaveBeenCalled();
  });

  /* fs-41 — the voice-library panel's own language filter (seam 4a) is
     unit-tested in isolation, but `bookLanguage` never reached it from
     CastView: neither of the two <VoiceLibraryPanel> render sites (desktop
     aside + mobile sheet) passed the prop through, so a Russian book's
     library still showed English-only voices unfiltered. */
  it('filters the voice library panel to the book language for a non-English book', () => {
    renderWithLanguage('ru');
    // Neither fixture voice carries a `languageCode`, so it's ineligible
    // once the filter is actually wired up — the panel's own "N hidden"
    // toggle button appears (its accessible name spans several text nodes).
    // Both the desktop aside AND the mobile sheet render the panel in jsdom
    // (Tailwind's responsive `hidden`/`lg:block` classes don't hide anything
    // here), so there are two matching buttons, not one.
    expect(
      screen.getAllByRole('button', { name: /hidden.*can.t read russian/i }),
    ).toHaveLength(2);
  });

  it('does not filter the voice library panel for an English book', () => {
    renderWithLanguage('en');
    expect(screen.queryByRole('button', { name: /hidden/i })).not.toBeInTheDocument();
  });

  /* fs-60 addendum — the banner's second sentence is eligibility-aware:
     Coqui-eligible languages (ru/es/fr/de/zh/ja) get a Coqui-fallback tail
     instead of the old "can't be generated" claim, which is now false for
     them. */
  it('shows the Coqui-fallback tail for a Coqui-eligible non-English book', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ installed: false }) }),
    );
    renderWithLanguage('ru', ['qwen', 'coqui']);
    const banner = screen.getByTestId('cast-qwen-language-banner');
    expect(banner.textContent).toMatch(/fall back to a generic Coqui voice/);
    expect(banner.textContent).not.toMatch(/can't be generated/);
  });

  /* fs-60 addendum — a book whose only installed eligible engine is Qwen (here
     zh with Coqui not installed) keeps the original "can't be generated"
     wording. */
  it('shows the original "can\'t be generated" tail for a Qwen-only non-English book', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ installed: false }) }),
    );
    renderWithLanguage('zh', ['qwen']);
    const banner = screen.getByTestId('cast-qwen-language-banner');
    expect(banner.textContent).toMatch(/can't be generated/);
    expect(banner.textContent).not.toMatch(/fall back to a generic Coqui voice/);
  });
});

describe('CastView — Design full cast button', () => {
  const qwenNeedsVoice: Character = {
    ...marrow,
    ttsEngine: 'qwen',
    overrideTtsVoices: undefined,
  };
  const qwenDesigned: Character = {
    ...marrow,
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-v_marrow' } },
  };

  type DesignActive = {
    kind: 'bulk' | 'single';
    bookId: string | null;
    total: number;
    done: number;
    skipped: number;
    currentName: string | null;
    state: 'running' | 'done' | 'halted';
    lastTickAt: number;
    failures: Array<{ characterId: string; name: string; error: string }>;
    fallbacks: Array<{ characterId: string; emotion: string }>;
  };

  function setup(
    opts: {
      chars?: Character[];
      modelKey?: TtsModelKey;
      ready?: boolean;
      designActive?: DesignActive;
      personaWriter?: typeof localWriter;
    } = {},
  ) {
    const actions: Array<{ type: string; payload?: unknown }> = [];
    const recorder = () => (next: (a: unknown) => unknown) => (action: unknown) => {
      actions.push(action as { type: string; payload?: unknown });
      return next(action);
    };
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        account: accountSlice.reducer,
      },
      preloadedState: opts.designActive ? { castDesign: { active: opts.designActive } } : undefined,
      middleware: (g) => g().concat(recorder),
    });
    if (opts.modelKey) store.dispatch(uiSlice.actions.setTtsModelKey(opts.modelKey));
    if (opts.personaWriter) {
      store.dispatch({
        type: 'account/fetch/fulfilled',
        payload: { personaWriter: opts.personaWriter },
      });
    }
    if (opts.ready) store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'complete' }));
    render(
      <Provider store={store}>
        <CastView
          characters={opts.chars ?? [qwenNeedsVoice]}
          setCharacters={() => {}}
          library={library}
          title="X"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    return { store, actions };
  }

  it('shows on a Qwen project with ≥1 needs-voice character', () => {
    setup({ modelKey: 'qwen3-tts-0.6b' });
    expect(screen.getByTestId('design-full-cast')).toBeInTheDocument();
  });

  it('shows for a Qwen cast even when the global model is Kokoro (book engine, not global, drives visibility)', () => {
    /* fe-38 final acceptance: a book with a Qwen-designed cast (Kokoro backup)
       is a Qwen book regardless of the user's global `ttsModelKey`. The button
       used to be gated on the global engine, so a fully-Qwen sample on a default
       Kokoro install hid it — the tour then had nothing to spotlight. */
    setup({ chars: [qwenNeedsVoice] }); // no modelKey ⇒ default Kokoro global
    expect(screen.getByTestId('design-full-cast')).toBeInTheDocument();
  });

  it('is hidden for a genuinely non-Qwen cast', () => {
    /* Base Marrow: no per-character engine + a Coqui library voice ⇒ not a
       Qwen book on the default Kokoro global, so the button stays hidden. */
    setup({ chars: [{ ...marrow, ttsEngine: undefined, overrideTtsVoices: undefined }] });
    expect(screen.queryByTestId('design-full-cast')).toBeNull();
  });

  it('stays visible-but-disabled (with the tour anchor) when every character already has a voice', () => {
    /* fe-38 final acceptance: the button used to vanish once the roster was
       fully designed, leaving the guided tour's "Design the whole cast" step
       with nothing to spotlight. It now stays rendered, disabled, and carries
       the tour anchor — and, like visibility, this no longer depends on the
       global model being Qwen. */
    setup({ chars: [qwenDesigned] }); // default Kokoro global; cast is Qwen
    const btn = screen.getByTestId('design-full-cast');
    expect(btn).toBeDisabled();
    expect(btn.getAttribute('data-tour-id')).toBe('design-full-cast-btn');
  });

  it.each([
    ['a writer', localWriter, 'Voice descriptions: Ollama, qwen3.5:4b'],
    ['no writer', noWriter, noWriter.problem!],
  ])('passes the reported writer to the scope picker: %s (#6222)', (_name, personaWriter, text) => {
    setup({ modelKey: 'qwen3-tts-0.6b', ready: true, personaWriter });
    fireEvent.click(screen.getByTestId('design-full-cast'));
    expect(screen.getByTestId('persona-writer-line')).toHaveTextContent(text);
  });

  it('click opens the scope picker (no immediate dispatch)', () => {
    const { actions } = setup({ modelKey: 'qwen3-tts-0.6b', ready: true });
    fireEvent.click(screen.getByTestId('design-full-cast'));
    /* Picker must be visible now */
    expect(screen.getByTestId('design-scope-picker')).toBeInTheDocument();
    /* No designAllRequested dispatched yet */
    expect(
      actions.find((x) => x.type === castDesignActions.designAllRequested.type),
    ).toBeUndefined();
  });

  it('picking "bases" from the scope picker dispatches designAllRequested with scope:bases', () => {
    const { actions } = setup({ modelKey: 'qwen3-tts-0.6b', ready: true });
    fireEvent.click(screen.getByTestId('design-full-cast'));
    fireEvent.click(screen.getByTestId('scope-bases'));
    const a = actions.find((x) => x.type === castDesignActions.designAllRequested.type) as
      | { payload: { bookId: string; characterIds: string[]; modelKey: string; scope: string } }
      | undefined;
    expect(a?.payload.bookId).toBe('b1');
    expect(a?.payload.characterIds).toEqual(['marrow']);
    expect(a?.payload.modelKey).toMatch(/qwen/);
    expect(a?.payload.scope).toBe('bases');
    /* Picker closes after picking */
    expect(screen.queryByTestId('design-scope-picker')).toBeNull();
  });

  it('opens the scope picker and dispatches a variants-scope design', () => {
    /* wren: has a base voice + an in-use emotion missing a variant */
    const wren: Character = {
      id: 'wren',
      name: 'Wren',
      role: 'Hero',
      color: 'mentor',
      lines: 20,
      scenes: 5,
      attributes: [],
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-wren', variants: {} } },
    };
    const variantSents: Sentence[] = [
      { id: 10, chapterId: 1, text: 'No!', characterId: 'wren', emotion: 'angry' },
    ];
    const actions2: Array<{ type: string; payload?: unknown }> = [];
    const recorder2 = () => (next: (a: unknown) => unknown) => (action: unknown) => {
      actions2.push(action as { type: string; payload?: unknown });
      return next(action);
    };
    const store2 = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
      middleware: (g) => g().concat(recorder2),
    });
    store2.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-0.6b'));
    store2.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));
    render(
      <Provider store={store2}>
        <CastView
          characters={[wren]}
          setCharacters={() => {}}
          library={library}
          sentences={variantSents}
          title="X"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('design-full-cast'));
    expect(screen.getByTestId('design-scope-picker')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('scope-variants'));
    const a = actions2.find((x) => x.type === castDesignActions.designAllRequested.type) as
      | {
          payload: {
            bookId: string;
            characterIds: string[];
            modelKey: string;
            scope: string;
            variantTasks: Array<{ characterId: string; emotions: string[] }>;
          };
        }
      | undefined;
    expect(a?.payload.bookId).toBe('b2');
    expect(a?.payload.scope).toBe('variants');
    expect(a?.payload.characterIds).toEqual([]);
    expect(a?.payload.variantTasks).toEqual([{ characterId: 'wren', emotions: ['angry'] }]);
  });

  it('shows a Cancel control while a run for this book is active', () => {
    setup({
      modelKey: 'qwen3-tts-0.6b',
      ready: true,
      designActive: {
        kind: 'bulk',
        bookId: 'b1',
        total: 3,
        done: 1,
        skipped: 0,
        currentName: 'Mr. Marrow',
        state: 'running',
        lastTickAt: 1,
        failures: [],
        fallbacks: [],
      },
    });
    expect(screen.getByTestId('design-full-cast')).toHaveTextContent('Cancel design · 1/3');
  });

  it('fs-38 Wave 1 — a book-less (bookId: null) library design reads as "running elsewhere" for every book, disabling the button', () => {
    /* A "My voices" library design (create-library-voice.tsx) opens a
       cast-design snapshot with bookId: null so it never collides with any
       real book's own run. Every book's Cast view must therefore see it as
       designRunningElsewhere (cast.tsx:355-356's `!== bookId` guard treats
       null as "not this book" for any real book id), not designRunningHere. */
    setup({
      modelKey: 'qwen3-tts-0.6b',
      ready: true,
      designActive: {
        kind: 'bulk',
        bookId: null,
        total: 1,
        done: 0,
        skipped: 0,
        currentName: 'A library voice',
        state: 'running',
        lastTickAt: 1,
        failures: [],
        fallbacks: [],
      },
    });
    const btn = screen.getByTestId('design-full-cast');
    expect(btn).toBeDisabled();
    expect(btn.getAttribute('title')).toBe(
      'A design run is already in progress for another book.',
    );
    expect(btn).not.toHaveTextContent('Cancel design');
  });

  it('picking "both" from the scope picker dispatches designAllRequested with scope:both, non-empty characterIds AND variantTasks', () => {
    /* needsVoice: Qwen character with no designed voice → lands in needsVoiceIds.
       withBase: Qwen character with a base voice + an in-use emotion without a
       variant → lands in variantTasks. Both lists are non-empty so the "both"
       scope path is fully exercised. */
    const needsVoice: Character = {
      id: 'needs-voice',
      name: 'Needs Voice',
      role: 'Extra',
      color: 'mentor',
      lines: 3,
      scenes: 1,
      attributes: [],
      ttsEngine: 'qwen',
      overrideTtsVoices: undefined,
    };
    const withBase: Character = {
      id: 'with-base',
      name: 'With Base',
      role: 'Hero',
      color: 'mentor',
      lines: 10,
      scenes: 3,
      attributes: [],
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-with-base', variants: {} } },
    };
    const bothSents: Sentence[] = [
      { id: 20, chapterId: 1, text: 'I am furious!', characterId: 'with-base', emotion: 'angry' },
    ];
    const actionsBoth: Array<{ type: string; payload?: unknown }> = [];
    const recorderBoth = () => (next: (a: unknown) => unknown) => (action: unknown) => {
      actionsBoth.push(action as { type: string; payload?: unknown });
      return next(action);
    };
    const storeBoth = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
      middleware: (g) => g().concat(recorderBoth),
    });
    storeBoth.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-0.6b'));
    storeBoth.dispatch(uiSlice.actions.openBook({ id: 'b3', status: 'complete' }));
    render(
      <Provider store={storeBoth}>
        <CastView
          characters={[needsVoice, withBase]}
          setCharacters={() => {}}
          library={library}
          sentences={bothSents}
          title="X"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('design-full-cast'));
    expect(screen.getByTestId('design-scope-picker')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('scope-both'));
    const a = actionsBoth.find((x) => x.type === castDesignActions.designAllRequested.type) as
      | {
          payload: {
            bookId: string;
            characterIds: string[];
            modelKey: string;
            scope: string;
            variantTasks: Array<{ characterId: string; emotions: string[] }>;
          };
        }
      | undefined;
    expect(a?.payload.bookId).toBe('b3');
    expect(a?.payload.scope).toBe('both');
    /* Both lists non-empty: needsVoice in characterIds, withBase in variantTasks */
    expect(a?.payload.characterIds).toEqual(['needs-voice']);
    expect(a?.payload.variantTasks).toEqual([{ characterId: 'with-base', emotions: ['angry'] }]);
    /* Picker closes after picking */
    expect(screen.queryByTestId('design-scope-picker')).toBeNull();
  });

  it('counts a baseless emotion character in the picker total but EXCLUDES it from the variants-only dispatch', () => {
    /* withBase: qwen + base + 1 missing variant → "ready now".
       baseless: qwen + NO base + 2 in-use emotions → counted as demand (the
       picker total reflects the cast rows), but the variants-only scope can't
       act on it (no base) so it must be dropped from the dispatch and a loud
       warning shown — the user designs its base via "Both" first. */
    const withBase: Character = {
      id: 'with-base',
      name: 'With Base',
      role: 'Hero',
      color: 'mentor',
      lines: 10,
      scenes: 3,
      attributes: [],
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-with-base', variants: {} } },
    };
    const baseless: Character = {
      id: 'baseless',
      name: 'Baseless',
      role: 'Extra',
      color: 'mentor',
      lines: 4,
      scenes: 1,
      attributes: [],
      ttsEngine: 'qwen',
      overrideTtsVoices: undefined,
    };
    const sents: Sentence[] = [
      { id: 30, chapterId: 1, text: 'Rage!', characterId: 'with-base', emotion: 'angry' },
      { id: 31, chapterId: 1, text: 'Hush', characterId: 'baseless', emotion: 'whisper' },
      { id: 32, chapterId: 1, text: 'Yay!', characterId: 'baseless', emotion: 'excited' },
    ];
    const actions: Array<{ type: string; payload?: unknown }> = [];
    const recorder = () => (next: (a: unknown) => unknown) => (action: unknown) => {
      actions.push(action as { type: string; payload?: unknown });
      return next(action);
    };
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
      middleware: (g) => g().concat(recorder),
    });
    store.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-0.6b'));
    store.dispatch(uiSlice.actions.openBook({ id: 'b4', status: 'complete' }));
    render(
      <Provider store={store}>
        <CastView
          characters={[withBase, baseless]}
          setCharacters={() => {}}
          library={library}
          sentences={sents}
          title="X"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('design-full-cast'));
    /* Picker total = 3 (1 ready + 2 blocked); Both = 1 base + 3 variants = 4. */
    expect(screen.getByTestId('scope-variants')).toHaveTextContent('3');
    expect(screen.getByTestId('variants-split')).toHaveTextContent('1 ready');
    expect(screen.getByTestId('variants-split')).toHaveTextContent('2 need a base');
    expect(screen.getByTestId('variants-base-warning')).toBeInTheDocument();
    expect(screen.getByTestId('scope-both')).toHaveTextContent('4 tasks');
    /* Variants-only dispatch carries ONLY the ready (has-base) task. */
    fireEvent.click(screen.getByTestId('scope-variants'));
    const a = actions.find((x) => x.type === castDesignActions.designAllRequested.type) as
      | {
          payload: {
            scope: string;
            characterIds: string[];
            variantTasks: Array<{ characterId: string; emotions: string[] }>;
          };
        }
      | undefined;
    expect(a?.payload.scope).toBe('variants');
    expect(a?.payload.characterIds).toEqual([]);
    expect(a?.payload.variantTasks).toEqual([{ characterId: 'with-base', emotions: ['angry'] }]);
  });
});

describe('CastView — audition/design modelKey uniformity (#1839)', () => {
  /* voice-sample-cache.ts:1-9 — the sample player and the Qwen design route
     cache under the SAME deterministic filename: designing produces exactly
     the file "Play 12s" later reads. One synthesis, not two. If these two
     expressions ever diverge, design writes <scope>-A.mp3 and Play looks for
     <scope>-B.mp3: a silent second synthesis, and the row's "is this playing"
     prefix check stops matching. */
  it('resolves the same modelKey for a row sample and for bulk design, so both hit one cache file', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    const designedRow: Character = {
      ...marrow,
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-marrow' } },
    };
    const needsVoiceRow: Character = {
      id: 'wren-needs-voice',
      name: 'Wren',
      role: 'Hero',
      color: 'mentor',
      lines: 1,
      scenes: 1,
      attributes: [],
      ttsEngine: 'qwen',
      overrideTtsVoices: undefined,
    };
    const actions: Array<{ type: string; payload?: unknown }> = [];
    const recorder = () => (next: (a: unknown) => unknown) => (action: unknown) => {
      actions.push(action as { type: string; payload?: unknown });
      return next(action);
    };
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
      middleware: (g) => g().concat(recorder),
    });
    store.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-1.7b'));
    store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'complete' }));
    render(
      <Provider store={store}>
        <CastView
          characters={[designedRow, needsVoiceRow]}
          setCharacters={() => {}}
          library={library}
          title="X"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );

    const row = rowFor('Mr. Marrow');
    const swatch = row.querySelector('button[aria-label^="Play sample"]') as HTMLButtonElement;
    fireEvent.click(swatch);
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalled());
    const playKey = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args.modelKey;

    fireEvent.click(screen.getByRole('button', { name: /Design full cast/i }));
    fireEvent.click(screen.getByTestId('scope-bases'));
    const designAction = actions.find((a) => a?.type === castDesignActions.designAllRequested.type) as
      | { payload: { modelKey: string } }
      | undefined;

    expect(designAction?.payload.modelKey).toBe(playKey);
    expect(playKey).toBe('qwen3-tts-1.7b');
  });
});

describe('CastView — variant glyph strip in the Status column', () => {
  /* fs-34 / Task 9 — the Status column shows a per-emotion glyph strip for
     Qwen rows instead of the legacy count badge + "N tags need a variant"
     text hint.  The strip renders inline below the lifecycle pill; the old
     VariantsBadge count and missing-variants-hint span must not appear. */

  const wren: Character = {
    id: 'wren',
    name: 'Wren',
    role: 'Hero',
    color: 'mentor',
    lines: 20,
    scenes: 5,
    attributes: [],
    ttsEngine: 'qwen',
    overrideTtsVoices: {
      qwen: { name: 'qwen-wren', variants: { angry: { name: 'qwen-wren-angry' } } },
    },
  };
  const wrenSentences: Sentence[] = [
    { id: 1, chapterId: 1, text: 'No!', characterId: 'wren', emotion: 'angry' },
    { id: 2, chapterId: 1, text: 'Amazing!', characterId: 'wren', emotion: 'excited' },
  ];

  function renderGlyphTest() {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    return render(
      <Provider store={store}>
        <CastView
          characters={[wren]}
          setCharacters={() => {}}
          library={library}
          sentences={wrenSentences}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
  }

  it('cast row shows the variant glyph strip and not the legacy count badge', () => {
    renderGlyphTest();
    /* The view renders both a desktop grid row and a mobile card row — scope
       to the desktop grid row (same strategy used by other CastView tests). */
    const row = rowFor('Wren');
    /* angry is designed → state=designed; excited is in-use but not in variants → state=needed */
    expect(within(row).getByTestId('variant-glyph-angry')).toHaveAttribute(
      'data-state',
      'designed',
    );
    expect(within(row).getByTestId('variant-glyph-excited')).toHaveAttribute(
      'data-state',
      'needed',
    );
    expect(within(row).queryByTestId('variants-badge')).not.toBeInTheDocument();
    expect(within(row).queryByTestId('missing-variants-hint')).not.toBeInTheDocument();
  });
});

describe('CastView — a linked row pinned to a preset on a Qwen project (#6243)', () => {
  it('is not in the "Needs variants" count and shows no variant strip', () => {
    const pinned: Character = {
      ...marrow,
      ttsEngine: 'kokoro',
      matchedFrom: { bookId: 'b_prev', characterId: 'marrow_prev', bookTitle: 'Prior Book' },
    };
    const linkedLib: Voice[] = library.map((v) =>
      v.id === 'v_marrow'
        ? {
            ...v,
            ttsVoice: { provider: 'qwen', name: 'qwen-source', description: 'Designed voice' },
            overrideTtsVoices: { qwen: { name: 'qwen-source' } },
          }
        : v,
    );
    const store = configureStore({
      reducer: { ui: uiSlice.reducer, cast: castSlice.reducer, castDesign: castDesignSlice.reducer },
    });
    store.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-0.6b'));
    render(
      <Provider store={store}>
        <CastView
          characters={[pinned]}
          setCharacters={() => {}}
          library={linkedLib}
          sentences={[
            { id: 1, chapterId: 1, text: 'No!', characterId: 'marrow', emotion: 'angry' },
          ]}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    expect(screen.queryByRole('button', { name: /^Needs variants/ })).toBeNull();
    expect(within(rowFor('Mr. Marrow')).queryByTestId('variant-glyph-angry')).toBeNull();
  });
});

describe('CastView — bulk 1.7B tier pin + reset', () => {
  /* PR4 Task 8 — "Pin higher quality to all cast" button writes ttsModelKey
     onto every Qwen member via api.setCastTier (durable cross-book) and
     dispatches castActions.updateCharacter (local redux reflection).
     "Reset tier" reverses it with null.
     A per-row "1.7B" badge appears when ttsModelKey === 'qwen3-tts-1.7b'. */

  const qwenA: Character = {
    id: 'qwenA',
    name: 'Wren',
    role: 'Hero',
    color: 'mentor',
    lines: 20,
    scenes: 5,
    attributes: [],
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
    voiceId: 'vid-wren',
  };
  const qwenB: Character = {
    id: 'qwenB',
    name: 'Fen',
    role: 'Villain',
    color: 'rival',
    lines: 10,
    scenes: 3,
    attributes: [],
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-fen' } },
    voiceId: 'vid-fen',
  };
  const kokoroC: Character = {
    id: 'kokoroC',
    name: 'Ash',
    role: 'Guide',
    color: 'neutral',
    lines: 5,
    scenes: 1,
    attributes: [],
    ttsEngine: 'kokoro',
  };

  function setupTierTest(chars: Character[] = [qwenA, qwenB, kokoroC]) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        loadedBook: heldBook('bTier'),
      },
    });
    store.dispatch(uiSlice.actions.openBook({ id: 'bTier', status: 'complete' }));
    store.dispatch(castSlice.actions.setCharacters(chars));
    render(
      <Provider store={store}>
        <CastView
          characters={chars}
          setCharacters={() => {}}
          library={[]}
          title="Tier Test"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    return store;
  }

  beforeEach(() => {
    vi.mocked(api.setCastTier).mockClear();
    vi.mocked(api.setCastTier).mockResolvedValue({ updated: 1 });
  });

  it('shows the "Pin higher quality" button when ≥1 Qwen member is in the roster', () => {
    setupTierTest();
    expect(screen.getByTestId('pin-higher-quality')).toBeInTheDocument();
  });

  it('does not show "Pin higher quality" for a non-Qwen roster', () => {
    setupTierTest([kokoroC]);
    expect(screen.queryByTestId('pin-higher-quality')).toBeNull();
  });

  it('pins ttsModelKey on every Qwen cast member when "Pin higher quality" is confirmed', async () => {
    const store = setupTierTest();
    fireEvent.click(screen.getByTestId('pin-higher-quality'));
    /* click the confirm button (label "Pin to all cast") */
    fireEvent.click(screen.getByRole('button', { name: /Pin to all cast/i }));
    /* api called once per distinct voiceId on Qwen members (2 Qwen, 1 Kokoro) */
    await waitFor(() => expect(vi.mocked(api.setCastTier)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.setCastTier)).toHaveBeenCalledWith('bTier', 'vid-wren', 'qwen3-tts-1.7b');
    expect(vi.mocked(api.setCastTier)).toHaveBeenCalledWith('bTier', 'vid-fen', 'qwen3-tts-1.7b');
    /* local redux reflects the pin */
    await waitFor(() =>
      expect(store.getState().cast.characters.find((c) => c.id === 'qwenA')?.ttsModelKey).toBe(
        'qwen3-tts-1.7b',
      ),
    );
    expect(
      store.getState().cast.characters.find((c) => c.id === 'kokoroC')?.ttsModelKey,
    ).toBeUndefined();
  });

  it.each([
    ['pin', 'pin-higher-quality', /Pin to all cast/i, 'qwen3-tts-1.7b'],
    ['reset', 'reset-tier', /Reset to 0\.6B/i, null],
  ])(
    'a row that only borrowed its voiceId is written by its own id, in this book (%s, #6243)',
    async (_label, button, confirm, tier) => {
      const source = { ...qwenA, ttsModelKey: 'qwen3-tts-1.7b' as const, overrideTtsVoices: { qwen: { name: 'qwen-a' } } };
      const borrower: Character = { ...qwenB, id: 'bob', voiceId: qwenA.voiceId, overrideTtsVoices: undefined };
      const store = setupTierTest([source, borrower]);
      fireEvent.click(screen.getByTestId(button));
      fireEvent.click(screen.getByRole('button', { name: confirm }));
      await waitFor(() => expect(vi.mocked(api.setCastTier)).toHaveBeenCalledTimes(2));
      expect(vi.mocked(api.setCastTier).mock.calls).toEqual([
        ['bTier', 'vid-wren', tier],
        ['bTier', 'bob', tier, 'book'],
      ]);
      await waitFor(() =>
        expect(store.getState().cast.characters.map((c) => c.ttsModelKey)).toEqual([tier, tier]),
      );
    },
  );

  it('shows the 1.7B badge on pinned Qwen rows and hides it on non-pinned / kokoro rows', async () => {
    const store = setupTierTest();
    /* no badge before pin */
    expect(screen.queryByTestId('tier-badge-qwenA')).toBeNull();
    /* pin */
    fireEvent.click(screen.getByTestId('pin-higher-quality'));
    fireEvent.click(screen.getByRole('button', { name: /Pin to all cast/i }));
    await waitFor(() =>
      expect(store.getState().cast.characters.find((c) => c.id === 'qwenA')?.ttsModelKey).toBe(
        'qwen3-tts-1.7b',
      ),
    );
    /* Badge visible on pinned Qwen rows; kokoro row never gets one */
    expect(screen.queryByTestId('tier-badge-qwenA')).not.toBeNull();
    expect(screen.queryByTestId('tier-badge-kokoroC')).toBeNull();
  });

  it('resets ttsModelKey to null via the Reset tier confirm dialog', async () => {
    /* Start with characters pre-pinned so reset makes sense */
    const pinned = [
      { ...qwenA, ttsModelKey: 'qwen3-tts-1.7b' as const },
      { ...qwenB, ttsModelKey: 'qwen3-tts-1.7b' as const },
      kokoroC,
    ];
    const store = setupTierTest(pinned);
    fireEvent.click(screen.getByTestId('reset-tier'));
    fireEvent.click(screen.getByRole('button', { name: /Reset to 0\.6B/i }));
    await waitFor(() => expect(vi.mocked(api.setCastTier)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.setCastTier)).toHaveBeenCalledWith('bTier', 'vid-wren', null);
    expect(vi.mocked(api.setCastTier)).toHaveBeenCalledWith('bTier', 'vid-fen', null);
    await waitFor(() =>
      expect(
        store.getState().cast.characters.find((c) => c.id === 'qwenA')?.ttsModelKey,
      ).toBeNull(),
    );
    /* badge gone after reset */
    expect(screen.queryByTestId('tier-badge-qwenA')).toBeNull();
  });
});

describe('CastView — a refused merge-suggestion dismissal (#6862)', () => {
  it('shows the reason and keeps the suggestion, and a second click dismisses it', async () => {
    vi.mocked(api.listMergeSuggestions).mockResolvedValueOnce([
      { sourceId: 'marrow', targetId: 'narrator', reason: 'alias' } as never,
    ]);
    vi.mocked(api.dismissMergeSuggestion).mockRejectedValueOnce(new Error('Nothing was changed. Try again.'));
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        notifications: notificationsSlice.reducer,
      },
    });
    store.dispatch(uiSlice.actions.openBook({ id: 'b_current', status: 'voices_pending' }));
    store.dispatch(castSlice.actions.hydrateCharacters([narrator, marrow]));
    render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    fireEvent.click(await screen.findByTestId('merge-suggestion-dismiss'));
    await waitFor(() =>
      expect(store.getState().notifications.toasts).toEqual([
        expect.objectContaining({ kind: 'error', message: 'Nothing was changed. Try again.' }),
      ]),
    );
    expect(screen.getByTestId('merge-suggestion-card')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('merge-suggestion-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('merge-suggestion-card')).toBeNull());
  });
});

/* #7033 — a card that names an entry which is gone can only give an error. */
describe('CastView — suggestions that name an entry which is gone (#7033)', () => {
  const sable = { ...marrow, id: 'sable', name: 'Sable' };
  const card = (sourceId: string, targetId: string) => ({ sourceId, targetId, reason: 'Same name' }) as never;
  const cards = () => screen.queryAllByTestId('merge-suggestion-card').map((c) => c.textContent);
  const Connected = () => {
    const characters = useSelector((s: { cast: { characters: Character[] } }) => s.cast.characters);
    return (
      <CastView
        characters={characters}
        setCharacters={() => {}}
        library={library}
        title="The Northern Star"
        onOpenProfile={() => {}}
        onShowMatchDetail={() => {}}
        driftEvents={[]}
        onShowDrift={() => {}}
        onContinueToManuscript={() => {}}
      />
    );
  };
  const mount = async () => {
    vi.mocked(api.listMergeSuggestions).mockResolvedValueOnce([
      card('marrow', 'sable'),
      card('wren', 'marrow'),
      card('wren', 'sable'),
    ]);
    const { manuscriptSlice } = await import('../store/manuscript-slice');
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        notifications: notificationsSlice.reducer,
      },
    });
    store.dispatch(uiSlice.actions.openBook({ id: 'b_current', status: 'voices_pending' }));
    store.dispatch(manuscriptSlice.actions.resetForBook('b_current'));
    store.dispatch(
      castSlice.actions.hydrateCharacters([narrator, marrow, sable, { ...marrow, id: 'wren', name: 'Wren' }]),
    );
    render(
      <Provider store={store}>
        <Connected />
      </Provider>,
    );
    await waitFor(() => expect(cards()).toHaveLength(3));
    return store;
  };

  it('accepting one removes every card of the merged entry at once, and keeps the other pair', async () => {
    const store = await mount();
    const rows = store.getState().cast.characters.filter((c) => c.id !== 'marrow');
    vi.mocked(api.acceptMergeSuggestion).mockResolvedValueOnce({ characters: rows } as never);
    vi.mocked(api.listMergeSuggestions).mockClear();
    fireEvent.click(screen.getAllByTestId('merge-suggestion-merge')[0]);
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(cards()[0]).toContain('Wren');
    expect(cards()[0]).toContain('Sable');
    expect(api.listMergeSuggestions).not.toHaveBeenCalled();
  });

  it.each([
    [{ books: 1 }, 'No other character uses this voice. This changes 1 book. Change it anyway?'],
    [{ books: 3 }, 'No other character uses this voice. This changes 3 books. Change it anyway?'],
    [
      { books: 2, unreadable: true },
      'Castwright could not read every book, so another character may use this voice. This changes 2 books. Change it anyway?',
    ],
  ])('an accept that takes a last voice asks once with %o, and "Merge" repeats it (#6391)', async (lastVoice, text) => {
    const store = await mount();
    const rows = store.getState().cast.characters.filter((c) => c.id !== 'marrow');
    vi.mocked(api.acceptMergeSuggestion).mockClear();
    vi.mocked(api.acceptMergeSuggestion)
      .mockResolvedValueOnce({ lastVoice } as never)
      .mockResolvedValueOnce({ characters: rows } as never);
    fireEvent.click(screen.getAllByTestId('merge-suggestion-merge')[0]);
    const dialog = await screen.findByRole('dialog', { name: /Merge these/ });
    expect(within(dialog).getByText(text)).toBeInTheDocument();
    expect(screen.getAllByRole('dialog', { name: /these characters/ })).toHaveLength(1);
    expect(cards()).toHaveLength(3);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(cards()).toHaveLength(1));
    const [first, second] = vi.mocked(api.acceptMergeSuggestion).mock.calls;
    expect(first).toEqual(['b_current', 'marrow', 'sable']);
    expect(second).toEqual(['b_current', 'marrow', 'sable', { confirmLastVoice: true }]);
    expect(screen.queryByRole('dialog', { name: /Merge these/ })).toBeNull();
  });

  it('a cancelled last-voice question sends nothing more and keeps the cast and the cards (#6391)', async () => {
    const store = await mount();
    const before = store.getState().cast.characters;
    vi.mocked(api.acceptMergeSuggestion).mockClear();
    vi.mocked(api.acceptMergeSuggestion).mockResolvedValueOnce({ lastVoice: { books: 1 } } as never);
    fireEvent.click(screen.getAllByTestId('merge-suggestion-merge')[0]);
    const dialog = await screen.findByRole('dialog', { name: /Merge these/ });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Merge these/ })).toBeNull());
    expect(api.acceptMergeSuggestion).toHaveBeenCalledTimes(1);
    expect(store.getState().cast.characters).toBe(before);
    expect(cards()).toHaveLength(3);
  });

  it('a manual merge removes the cards of the merged entry too', async () => {
    const store = await mount();
    const rows = store.getState().cast.characters.filter((c) => c.id !== 'marrow');
    act(() => {
      store.dispatch(castSlice.actions.applyMerge({ characters: rows, sourceId: 'marrow', targetId: 'sable' }));
    });
    expect(cards()).toHaveLength(1);
  });

  it('a dismissal removes its own card only', async () => {
    await mount();
    fireEvent.click(screen.getAllByTestId('merge-suggestion-dismiss')[0]);
    await waitFor(() => expect(cards()).toHaveLength(2));
    expect(cards().every((c) => c?.includes('Wren'))).toBe(true);
  });
});

describe('CastView — a rejected merge-suggestion accept re-reads the cast (plan 291, #4031)', () => {
  it('a rejected merge or accept re-hydrates the cast', async () => {
    const { manuscriptSlice } = await import('../store/manuscript-slice');
    const { loadedBookSlice } = await import('../store/loaded-book-slice');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.listMergeSuggestions).mockResolvedValueOnce([
      { sourceId: 'marrow', targetId: 'narrator', reason: 'alias' } as never,
    ]);
    vi.mocked(api.acceptMergeSuggestion).mockRejectedValueOnce(new Error('retirement failed'));
    const onDisk: Character[] = [narrator];
    vi.mocked(api.getBookState).mockResolvedValueOnce({ state: {}, cast: { characters: onDisk } } as never);
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        notifications: notificationsSlice.reducer,
      },
    });
    store.dispatch(uiSlice.actions.openBook({ id: 'b_current', status: 'voices_pending' }));
    store.dispatch(manuscriptSlice.actions.resetForBook('b_current'));
    store.dispatch(castSlice.actions.hydrateCharacters([narrator, marrow]));
    render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    fireEvent.click(await screen.findByTestId('merge-suggestion-merge'));
    await waitFor(() => expect(store.getState().cast.characters).toEqual(onDisk));
    expect(api.getBookState).toHaveBeenCalledWith('b_current');
    /* Round 1 Minor 6 — the failure is not silent. */
    expect(store.getState().notifications.toasts).toEqual([
      expect.objectContaining({ kind: 'error', message: expect.stringMatching(/couldn.t merge/i) }),
    ]);
    err.mockRestore();
  });

  it.each(['succeeds', 'fails'])(
    'sends one accept for two clicks, and offers Merge again when it %s',
    async (outcome) => {
    const { manuscriptSlice } = await import('../store/manuscript-slice');
    const { loadedBookSlice } = await import('../store/loaded-book-slice');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.listMergeSuggestions).mockResolvedValueOnce([
      { sourceId: 'marrow', targetId: 'narrator', reason: 'alias' } as never,
    ]);
    vi.mocked(api.acceptMergeSuggestion).mockClear();
    vi.mocked(api.getBookState).mockClear();
    let finish!: () => void;
    vi.mocked(api.acceptMergeSuggestion).mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = () =>
            outcome === 'succeeds'
              ? resolve({ characters: [narrator] } as never)
              : reject(new Error('retirement failed'));
        }),
    );
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        notifications: notificationsSlice.reducer,
      },
    });
    store.dispatch(uiSlice.actions.openBook({ id: 'b_current', status: 'voices_pending' }));
    store.dispatch(manuscriptSlice.actions.resetForBook('b_current'));
    store.dispatch(castSlice.actions.hydrateCharacters([narrator, marrow]));
    render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    const merge = await screen.findByTestId('merge-suggestion-merge');
    fireEvent.click(merge);
    fireEvent.click(merge);
    expect(api.acceptMergeSuggestion).toHaveBeenCalledTimes(1);
    expect(merge).toBeDisabled();
    /* #6866 — the page is blocked while the accept runs. */
    const page = merge.closest('body > *')!;
    expect(page).toHaveAttribute('inert');
    expect(store.getState().ui.mergingBookId).toBe('b_current');
    expect(store.getState().notifications.toasts).toEqual([]);

    await act(async () => {
      finish();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(page).not.toHaveAttribute('inert');
    expect(store.getState().ui.mergingBookId).toBeNull();
    if (outcome === 'succeeds') {
      expect(screen.queryByTestId('merge-suggestion-merge')).toBeNull();
      expect(store.getState().notifications.toasts).toEqual([]);
    } else {
      expect(screen.getByTestId('merge-suggestion-merge')).toBeEnabled();
    }
    err.mockRestore();
    },
  );

  it('sends no accept while a queued save cannot be sent (#5609)', async () => {
    const { manuscriptSlice } = await import('../store/manuscript-slice');
    const { loadedBookSlice } = await import('../store/loaded-book-slice');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.listMergeSuggestions).mockResolvedValueOnce([
      { sourceId: 'marrow', targetId: 'narrator', reason: 'alias' } as never,
    ]);
    vi.mocked(api.acceptMergeSuggestion).mockClear();
    vi.mocked(api.getBookState).mockClear();
    const unsent: Middleware = () => (next) => (action) =>
      (action as { type?: string }).type === 'persistence/flushBook'
        ? Promise.resolve({ failedSlices: ['cast'] })
        : next(action);
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        notifications: notificationsSlice.reducer,
      },
      middleware: (gDM) => gDM().concat(unsent),
    });
    store.dispatch(uiSlice.actions.openBook({ id: 'b_current', status: 'voices_pending' }));
    store.dispatch(manuscriptSlice.actions.resetForBook('b_current'));
    store.dispatch(castSlice.actions.hydrateCharacters([narrator, marrow]));
    render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    fireEvent.click(await screen.findByTestId('merge-suggestion-merge'));
    await waitFor(() =>
      expect(store.getState().notifications.toasts.map((t) => t.message)).toEqual([
        expect.stringMatching(/weren.t merged/),
      ]),
    );
    expect(api.acceptMergeSuggestion).not.toHaveBeenCalled();
    expect(api.getBookState).not.toHaveBeenCalled();
    /* The card stays, so the accept can be tried again. */
    expect(screen.getByTestId('merge-suggestion-merge')).toBeInTheDocument();
    err.mockRestore();
  });
});

/* Plan 291 (#4031), Task 12 — while the book's cast is read-only (an analysis
   era is latched) Cast shows the paused-edits banner and disables the controls
   that write the cast slice; the controls that save through their own routes
   stay live. UX only: the persistence middleware's catch-all is the guard. */
describe('the banner shows on the four surfaces while read-only and not otherwise', () => {
  const qwenWren: Character = {
    id: 'wren',
    name: 'Wren',
    role: 'Scout',
    color: 'rival',
    lines: 4,
    scenes: 1,
    attributes: [],
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
    voiceId: 'vid-wren',
  };

  function renderPaused(readOnly: boolean, setCharacters = vi.fn()) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        analysis: analysisSlice.reducer,
        loadedBook: heldBook('bPaused'),
      },
    });
    vi.mocked(api.setVoiceOverride).mockClear();
    store.dispatch(uiSlice.actions.openBook({ id: 'bPaused', status: 'complete' }));
    store.dispatch(castSlice.actions.hydrateCharacters([narrator, marrow, qwenWren]));
    if (readOnly) {
      store.dispatch(castSlice.actions.latchAnalysisEra({ bookId: 'bPaused' }));
      /* a run is live: the banner shows */
      store.dispatch(analysisActions.applyExternalAnalysisSnapshot({ bookId: 'bPaused', manuscriptId: 'm', phaseId: 0, phaseLabel: 'x', phaseProgress: 0, remainingMs: null, lastTickAt: 0, state: 'running' } as never));
    }
    render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow, qwenWren]}
          setCharacters={setCharacters}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    return { store, setCharacters };
  }

  it('Cast: the banner is a status region while read-only and absent otherwise', () => {
    renderPaused(true);
    const banner = screen.getByTestId('cast-edits-paused-banner');
    /* announced by the one app-level region in Layout, not by a surface */
    expect(screen.queryByRole('status')).toBeNull();
    expect(banner).toHaveTextContent('Re-analysis running — cast edits are paused');
  });

  it('Cast: no banner when the cast is editable', () => {
    renderPaused(false);
    expect(screen.queryByTestId('cast-edits-paused-banner')).toBeNull();
  });

  it('every listed client-slice control is disabled; every listed route control stays enabled', () => {
    const { setCharacters } = renderPaused(true);
    /* voice assign: the Assign pill is aria-disabled with a tooltip and starts no assignment */
    const pill = screen.getAllByRole('button', { name: /^Assign Narrator to a character$/ })[0];
    expect(pill).toHaveAttribute('aria-disabled', 'true');
    expect(pill).toHaveAttribute('title', expect.stringMatching(/paused/i));
    fireEvent.click(pill);
    expect(screen.queryByTestId('tap-assign-banner')).toBeNull();
    /* drag-assign: the card is not draggable and a drop writes nothing */
    const libraryCard = screen
      .getAllByText('Narrator')
      .map((el) => el.closest('div[draggable]'))
      .find((n): n is HTMLElement => !!n)!;
    expect(libraryCard).toHaveAttribute('draggable', 'false');
    const marrowRow = rowFor('Mr. Marrow');
    act(() => {
      fireEvent.dragStart(libraryCard, { dataTransfer: { effectAllowed: 'copy', setData: () => {} } });
      fireEvent.dragOver(marrowRow);
      fireEvent.drop(marrowRow);
    });
    expect(setCharacters).not.toHaveBeenCalled();
    expect(api.setVoiceOverride).not.toHaveBeenCalled();
    /* the compare modal: Compare is aria-disabled with a tooltip and opens nothing */
    fireEvent.click(checkboxIn(rowFor('Narrator')));
    fireEvent.click(checkboxIn(rowFor('Mr. Marrow')));
    const compare = screen.getByRole('button', { name: /^Compare$/ });
    expect(compare).toHaveAttribute('aria-disabled', 'true');
    expect(compare).toHaveAttribute('title', expect.stringMatching(/paused/i));
    fireEvent.click(compare);
    expect(screen.queryByText('Compare cast members')).toBeNull();
    /* route-backed: the tier pin saves through setCastTier and stays live */
    for (const id of ['pin-higher-quality', 'reset-tier']) {
      expect(screen.getByTestId(id)).not.toHaveAttribute('aria-disabled');
      expect(screen.getByTestId(id)).not.toBeDisabled();
    }
  });

  const dragCard = () =>
    screen
      .getAllByText('Narrator')
      .map((el) => el.closest('div[draggable]'))
      .find((n): n is HTMLElement => !!n)!;
  const drag = { dataTransfer: { effectAllowed: 'copy', setData: () => {} } };

  it('M4 control: a drop on an editable cast reaches handleDrop and writes', async () => {
    renderPaused(false);
    act(() => {
      fireEvent.dragStart(dragCard(), drag);
    });
    const row = rowFor('Mr. Marrow');
    await act(async () => {
      fireEvent.dragOver(row);
      fireEvent.drop(row);
    });
    expect(api.setVoiceOverride).toHaveBeenCalledTimes(1);
  });

  it("M4: a drag started while editable and dropped after the gate rose writes nothing (handleDrop's own guard)", async () => {
    const { setCharacters, store } = renderPaused(false);
    act(() => {
      fireEvent.dragStart(dragCard(), drag);
    });
    act(() => {
      store.dispatch(castSlice.actions.latchAnalysisEra({ bookId: 'bPaused' }));
    });
    const row = rowFor('Mr. Marrow');
    await act(async () => {
      fireEvent.dragOver(row);
      fireEvent.drop(row);
    });
    expect(setCharacters).not.toHaveBeenCalled();
    expect(api.setVoiceOverride).not.toHaveBeenCalled();
  });

  it('the same controls are live when the cast is editable', () => {
    renderPaused(false);
    const pill = screen.getAllByRole('button', { name: /^Assign Narrator to a character$/ })[0];
    expect(pill).not.toHaveAttribute('aria-disabled');
    fireEvent.click(pill);
    expect(screen.getByTestId('tap-assign-banner')).toBeInTheDocument();
  });
});

/* Plan 291 (#4031), Task 12 fix round 1, I1 - the controls that save through
   their own route mirror the route's result into the cast slice. While the cast
   is read-only that mirror must raise no "that change wasn't saved" toast (the
   route did save), and the slice must still reflect the route's result. The
   real persistence and gate middleware are in the store; the gate is held up by
   a busy reply that lists the analysis. */
describe('route-backed mirrors raise no read-only toast (plan 291, I1)', () => {
  const READ_ONLY_TOAST = /Re-analysis running/;
  const qwenWren: Character = {
    id: 'wren',
    name: 'Wren',
    role: 'Scout',
    color: 'rival',
    lines: 4,
    scenes: 1,
    attributes: [],
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
    voiceId: 'vid-wren',
  };

  async function readOnlyStore(chars: Character[]) {
    const { manuscriptSlice } = await import('../store/manuscript-slice');
    const { bookBusySlice } = await import('../store/book-busy-slice');
    const { analysisSlice } = await import('../store/analysis-slice');
    const { persistenceMiddleware } = await import('../store/persistence-middleware');
    const { castGateMiddleware } = await import('../store/cast-gate');
    vi.mocked(api.getBookBusy).mockResolvedValue(['analysis']);
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        notifications: notificationsSlice.reducer,
        bookBusy: bookBusySlice.reducer,
        analysis: analysisSlice.reducer,
      },
      middleware: (gDM) => gDM().concat(persistenceMiddleware, castGateMiddleware),
    });
    store.dispatch(uiSlice.actions.openBook({ id: 'bRo', status: 'complete' }));
    store.dispatch(manuscriptSlice.actions.resetForBook('bRo'));
    store.dispatch(castSlice.actions.hydrateCharacters(chars));
    store.dispatch(castSlice.actions.latchAnalysisEra({ bookId: 'bRo' }));
    return store;
  }
  function mount(store: Awaited<ReturnType<typeof readOnlyStore>>, chars: Character[]) {
    render(
      <Provider store={store}>
        <CastView
          characters={chars}
          setCharacters={(next) => {
            /* the parent's setter (routes/index.tsx), which dispatches the slice action */
            const value = typeof next === 'function' ? next(store.getState().cast.characters) : next;
            store.dispatch(castSlice.actions.setCharacters(value));
          }}
          library={[]}
          title="Tier Test"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
  }
  const toasts = (store: Awaited<ReturnType<typeof readOnlyStore>>) =>
    store.getState().notifications.toasts.map((t) => t.message);
  afterEach(() => {
    vi.mocked(api.getBookBusy).mockResolvedValue([]);
  });

  it('the tier pin mirrors the route result without a toast', async () => {
    vi.mocked(api.setCastTier).mockResolvedValue({ updated: 1 });
    const store = await readOnlyStore([qwenWren]);
    mount(store, [qwenWren]);
    fireEvent.click(screen.getByTestId('pin-higher-quality'));
    fireEvent.click(screen.getByRole('button', { name: /Pin to all cast/i }));
    await waitFor(() =>
      expect(store.getState().cast.characters[0].ttsModelKey).toBe('qwen3-tts-1.7b'),
    );
    expect(toasts(store).filter((m) => READ_ONLY_TOAST.test(m))).toEqual([]);
  });

  it('the tier reset mirrors the route result without a toast', async () => {
    vi.mocked(api.setCastTier).mockResolvedValue({ updated: 1 });
    const pinned = { ...qwenWren, ttsModelKey: 'qwen3-tts-1.7b' as const };
    const store = await readOnlyStore([pinned]);
    mount(store, [pinned]);
    fireEvent.click(screen.getByTestId('reset-tier'));
    fireEvent.click(screen.getByRole('button', { name: /Reset to 0\.6B/i }));
    await waitFor(() => expect(store.getState().cast.characters[0].ttsModelKey).toBeNull());
    expect(toasts(store).filter((m) => READ_ONLY_TOAST.test(m))).toEqual([]);
  });

  /* R57 (PR #4103 pass 5b) — the accept is no route-backed mirror mid-run any more: the
     server refuses it (R55), so the card's Merge is disabled and a click sends nothing. */
  it('a merge-suggestion accept is disabled and sends nothing while read-only', async () => {
    vi.mocked(api.acceptMergeSuggestion).mockClear();
    vi.mocked(api.listMergeSuggestions).mockResolvedValueOnce([
      { sourceId: 'marrow', targetId: 'narrator', reason: 'alias' } as never,
    ]);
    const store = await readOnlyStore([narrator, marrow]);
    mount(store, [narrator, marrow]);
    const accept = await screen.findByTestId('merge-suggestion-merge');
    expect(accept).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(accept);
    await Promise.resolve();
    expect(api.acceptMergeSuggestion).not.toHaveBeenCalled();
    expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['narrator', 'marrow']);
    expect(toasts(store).filter((m) => READ_ONLY_TOAST.test(m))).toEqual([]);
  });

  /* #4031 M7 — outside a run the accept used to dispatch a persisted `setCharacters` built
     from the PRE-request roster: a whole-slice cast PUT that lacked the merge's aliases
     and `notLinkedTo` union (plan 289 refused it as stale). The slice now mirrors the
     route's merged cast and nothing is saved. */
  it('outside a run, an accept saves no cast slice and holds the merged target from the route', async () => {
    vi.mocked(api.getBookBusy).mockResolvedValue([]);
    vi.mocked(api.listMergeSuggestions).mockResolvedValueOnce([
      { sourceId: 'marrow', targetId: 'narrator', reason: 'alias' } as never,
    ]);
    const before = { ...narrator, notLinkedTo: [{ bookId: 'b0', characterId: 'x' }] };
    const merged = {
      ...narrator,
      aliases: ['Marrow'],
      notLinkedTo: [
        { bookId: 'b0', characterId: 'x' },
        { bookId: 'b0', characterId: 'y' },
      ],
    };
    vi.mocked(api.acceptMergeSuggestion).mockResolvedValueOnce({ characters: [merged] } as never);
    const seen: string[] = [];
    const { manuscriptSlice } = await import('../store/manuscript-slice');
    const { bookBusySlice } = await import('../store/book-busy-slice');
    const { analysisSlice } = await import('../store/analysis-slice');
    const { persistenceMiddleware } = await import('../store/persistence-middleware');
    const { castGateMiddleware } = await import('../store/cast-gate');
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        notifications: notificationsSlice.reducer,
        bookBusy: bookBusySlice.reducer,
        analysis: analysisSlice.reducer,
      },
      middleware: (gDM) =>
        gDM()
          .prepend(() => (next: (a: unknown) => unknown) => (action: unknown) => {
            seen.push((action as { type: string }).type);
            return next(action);
          })
          .concat(persistenceMiddleware, castGateMiddleware),
    });
    store.dispatch(uiSlice.actions.openBook({ id: 'bRo', status: 'complete' }));
    store.dispatch(manuscriptSlice.actions.resetForBook('bRo'));
    store.dispatch(castSlice.actions.hydrateCharacters([before, marrow]));
    mount(store as never, [before, marrow]);
    fireEvent.click(await screen.findByTestId('merge-suggestion-merge'));
    await waitFor(() =>
      expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['narrator']),
    );
    const target = store.getState().cast.characters[0];
    expect(target.notLinkedTo).toEqual(merged.notLinkedTo);
    expect(target.aliases).toEqual(['Marrow']);
    expect(seen).not.toContain('cast/setCharacters');
    expect(api.putBookState).not.toHaveBeenCalled();
  });
});

/* R57 (PR #4103 pass 5b) — the server refuses every cast-identity route while an analysis
   runs (R55). While the cast is read-only the Cast view disables the merge-suggestion accept
   and the orphan link / reject / undo, with the paused tooltip, and a click calls nothing;
   dismiss stays live. A 409 `book_busy` from one of those routes (a stale tab, a second
   device) takes the read-only path, not the generic error toast. */
describe('R57: the cast-identity controls of the Cast view while read-only', () => {
  const BOOK = 'b_r57';
  function renderIdentity(readOnly: boolean) {
    for (const fn of [api.acceptMergeSuggestion, api.rejectOrphanMatch, api.linkOrphanMatch, api.undoRejectOrphanMatch])
      vi.mocked(fn).mockClear();
    vi.mocked(api.listMergeSuggestions).mockResolvedValueOnce([
      { sourceId: 'marrow', targetId: 'narrator', reason: 'alias' } as never,
    ]);
    const store = configureStore({
      reducer: {
        loadedBook: heldBook(BOOK),
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        analysis: analysisSlice.reducer,
        notifications: notificationsSlice.reducer,
      },
      preloadedState: {
        ui: { ...uiSlice.getInitialState(), stage: { kind: 'ready', bookId: BOOK, view: 'cast' } as never },
        cast: {
          ...castSlice.getInitialState(),
          characters: [narrator, marrow],
          orphanedCharacterFallbacks: {
            mayrin: {
              resolution: 'alias' as const,
              resolvedCharacterId: 'marrow',
              segments: 6,
              rejectedAgainst: ['narrator'],
              audioCurrent: 'true' as const,
            },
            coalfall: { resolution: 'unresolved' as const, segments: 67, audioCurrent: 'false' as const },
          },
        },
      },
    });
    if (readOnly) store.dispatch(castSlice.actions.latchAnalysisEra({ bookId: BOOK }));
    render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow]}
          setCharacters={() => {}}
          library={library}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    return store;
  }
  /** The needs-decision row (coalfall, Marrow picked) and the auto-reconciled row
      (mayrin, expanded), with each identity control. */
  function controls() {
    const decision = within(screen.getByTestId('orphaned-needs-decision')).getByText(/coalfall/).closest('li')!;
    fireEvent.change(within(decision).getByRole('combobox'), { target: { value: 'marrow' } });
    fireEvent.click(screen.getByRole('button', { name: /1 character id auto-reconciled/i }));
    const reconciled = within(screen.getByTestId('orphaned-auto-reconciled-current')).getByText(/mayrin/).closest('li')!;
    return {
      reject: within(decision).getByRole('button', { name: 'Not the same character' }),
      link: within(decision).getByRole('button', { name: /link to this character/i }),
      rejectReconciled: within(reconciled).getByRole('button', { name: 'Not the same character' }),
      undo: within(reconciled).getByRole('button', { name: /^Undo "not Narrator"/ }),
    };
  }
  const paused = (el: HTMLElement) => {
    expect(el).toHaveAttribute('aria-disabled', 'true');
    expect(el).toHaveAttribute('title', expect.stringMatching(/paused/i));
  };

  it('read-only: accept, link, reject and undo are disabled and call nothing; dismiss stays live', async () => {
    renderIdentity(true);
    const accept = await screen.findByTestId('merge-suggestion-merge');
    paused(accept);
    fireEvent.click(accept);
    expect(screen.getByTestId('merge-suggestion-dismiss')).not.toHaveAttribute('aria-disabled');
    const c = controls();
    for (const el of [c.reject, c.link, c.rejectReconciled, c.undo]) {
      paused(el);
      fireEvent.click(el);
    }
    await Promise.resolve();
    expect(api.acceptMergeSuggestion).not.toHaveBeenCalled();
    expect(api.rejectOrphanMatch).not.toHaveBeenCalled();
    expect(api.linkOrphanMatch).not.toHaveBeenCalled();
    expect(api.undoRejectOrphanMatch).not.toHaveBeenCalled();
  });

  it('editable: the same controls are enabled', async () => {
    renderIdentity(false);
    expect(await screen.findByTestId('merge-suggestion-merge')).not.toHaveAttribute('aria-disabled');
    const c = controls();
    for (const el of [c.reject, c.link, c.rejectReconciled, c.undo]) {
      expect(el).not.toHaveAttribute('aria-disabled');
      expect(el).not.toBeDisabled();
    }
    fireEvent.click(c.link);
    await waitFor(() => expect(api.linkOrphanMatch).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['link', 'linkOrphanMatch'],
    ['reject', 'rejectOrphanMatch'],
    ['undo', 'undoRejectOrphanMatch'],
  ] as const)('a %s answered 409 book_busy takes the read-only path', async (control, fn) => {
    vi.mocked(api.getBookBusy).mockResolvedValue(['analysis']);
    try {
      const store = renderIdentity(false);
      await screen.findByTestId('merge-suggestion-merge');
      vi.mocked(api[fn]).mockRejectedValueOnce(
        Object.assign(new Error('This book is busy (analysing).'), { code: 'book_busy' }),
      );
      fireEvent.click(controls()[control]);
      await waitFor(() =>
        expect(store.getState().notifications.toasts.map((t) => t.dedupeKey)).toContain('cast-read-only'),
      );
      expect(store.getState().notifications.toasts.filter((t) => t.kind === 'error' && t.dedupeKey !== 'cast-read-only')).toEqual([]);
      expect(store.getState().cast.analysisEra?.[BOOK]).toBeDefined();
    } finally {
      vi.mocked(api.getBookBusy).mockResolvedValue([]);
    }
  });
});

describe('CastView — Assign copies the voice (#6243)', () => {
  const owner = { bookId: 'b_prev', characterId: 'eliza', character: 'Eliza Gray' };
  const card = (extra: Partial<Voice> = {}) =>
    ({
    id: 'v_eliza',
    character: 'Eliza Gray',
    bookId: 'b_prev',
    bookTitle: 'the Coalfall Commission',
    attributes: ['warm'],
    gradient: ['#000', '#fff'],
    usedIn: 1,
    source: 'library',
    inCurrentSeries: true,
    voiceOwner: owner,
    ...extra,
  }) as Voice;
  const clonedCard = card({
    overrideTtsVoices: { qwen: { name: 'qwen-clone', provenance: 'cloned' } },
  });
  const copiedRow: Character = { ...marrow, voiceUuid: 'uuid-copy', ttsEngine: 'qwen' };

  beforeEach(() => {
    vi.mocked(api.copyVoice).mockReset().mockResolvedValue({ copied: true, character: copiedRow });
    vi.mocked(api.setVoiceOverride).mockReset().mockResolvedValue({});
  });

  function renderAssign(
    voice: Voice = card(),
    modelKey: TtsModelKey = 'qwen3-tts-0.6b',
    target: Character = marrow,
    onOpenProfile: (id: string | null) => void = () => {},
  ) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        loadedBook: heldBook('b_current'),
        voices: voicesSlice.reducer,
        notifications: notificationsSlice.reducer,
      },
      preloadedState: {
        ui: {
          ...uiSlice.getInitialState(),
          ttsModelKey: modelKey,
          stage: {
            kind: 'ready' as const,
            bookId: 'b_current',
            view: 'cast' as const,
            currentChapterId: 1,
            openProfileId: null,
          },
        },
        cast: { ...castSlice.getInitialState(), characters: [narrator, target] },
      },
    });
    const setCharacters = vi.fn();
    render(
      <Provider store={store}>
        <CastView
          characters={[narrator, target]}
          setCharacters={setCharacters}
          library={[voice]}
          title="The Northern Star"
          onOpenProfile={onOpenProfile}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    const toasts = () => store.getState().notifications.toasts.map((x) => x.message);
    return { store, setCharacters, toasts };
  }

  async function tapAssign(target = 'Mr. Marrow') {
    fireEvent.click(screen.getAllByRole('button', { name: /^Assign Eliza Gray to a character$/ })[0]);
    await act(async () => {
      fireEvent.click(rowFor(target));
    });
  }

  async function dragAssign() {
    const libraryCard = screen
      .getAllByText('Eliza Gray')
      .map((el) => el.closest('div[draggable]'))
      .find((n): n is HTMLElement => !!n)!;
    act(() => {
      fireEvent.dragStart(libraryCard, {
        dataTransfer: { effectAllowed: 'copy', setData: () => {} },
      });
    });
    await act(async () => {
      fireEvent.drop(rowFor('Mr. Marrow'));
    });
  }

  const ownersIds = {
    bookId: 'b_current',
    characterId: 'marrow',
    sourceBookId: 'b_prev',
    sourceCharacterId: 'eliza',
    replace: false,
  };

  it('tap calls copyVoice with the owner ids and never writes the cast itself', async () => {
    const { setCharacters } = renderAssign();
    await tapAssign();
    expect(api.copyVoice).toHaveBeenCalledWith(ownersIds);
    expect(setCharacters).not.toHaveBeenCalled();
    expect(screen.queryByTestId('tap-assign-banner')).toBeNull();
  });

  it('drag calls copyVoice with the owner ids and never writes the cast itself', async () => {
    const { setCharacters } = renderAssign();
    await dragAssign();
    expect(api.copyVoice).toHaveBeenCalledWith(ownersIds);
    expect(setCharacters).not.toHaveBeenCalled();
  });

  it('voice_exists opens the dialog, and confirming sends replace: true', async () => {
    vi.mocked(api.copyVoice).mockRejectedValueOnce(
      Object.assign(new Error('exists'), { code: 'voice_exists' }),
    );
    const { toasts } = renderAssign();
    await tapAssign();
    const dialog = screen.getByRole('dialog', { name: "Replace Mr. Marrow's voice?" });
    expect(dialog).toHaveTextContent(
      "Mr. Marrow already has a designed voice. Assigning will replace it with a copy of Eliza Gray's voice, including any emotion variants. This can't be undone.",
    );
    expect(toasts()).toEqual([]);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Replace voice' }));
    });
    expect(api.copyVoice).toHaveBeenCalledTimes(2);
    expect(api.copyVoice).toHaveBeenLastCalledWith({ ...ownersIds, replace: true });
    expect(screen.queryByRole('dialog', { name: /^Replace/ })).toBeNull();
  });

  it('Keep current voice closes the dialog and sends nothing', async () => {
    vi.mocked(api.copyVoice).mockRejectedValueOnce(
      Object.assign(new Error('exists'), { code: 'voice_exists' }),
    );
    renderAssign();
    await tapAssign();
    fireEvent.click(screen.getByRole('button', { name: 'Keep current voice' }));
    expect(screen.queryByRole('dialog', { name: /^Replace/ })).toBeNull();
    expect(api.copyVoice).toHaveBeenCalledTimes(1);
  });

  /* Plan 317 part 5 — the three forms of the sentence. */
  const LAST_VOICE = [
    ['1 book', { books: 1 }, 'No other character uses this voice. This changes 1 book. Change it anyway?'],
    ['3 books', { books: 3 }, 'No other character uses this voice. This changes 3 books. Change it anyway?'],
    [
      'an unreadable book',
      { books: 3, unreadable: true },
      'Castwright could not read every book, so another character may use this voice. This changes 3 books. Change it anyway?',
    ],
  ] as const;

  it.each(LAST_VOICE)(
    'the replace question names a last voice (%s), and its yes sends replace: true',
    async (_label, lastVoice, sentence) => {
      vi.mocked(api.copyVoice).mockRejectedValueOnce(
        Object.assign(new Error('exists'), { code: 'voice_exists', lastVoice }),
      );
      renderAssign();
      await tapAssign();
      const dialog = screen.getByRole('dialog', { name: "Replace Mr. Marrow's voice?" });
      expect(dialog).toHaveTextContent(sentence);
      expect(screen.getAllByRole('dialog', { name: /^Replace/ })).toHaveLength(1);
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Replace voice' }));
      });
      expect(api.copyVoice).toHaveBeenLastCalledWith({ ...ownersIds, replace: true });
      expect(screen.queryByRole('dialog', { name: /^Replace/ })).toBeNull();
    },
  );

  it('cancel on the replace question with a last voice sends nothing more', async () => {
    vi.mocked(api.copyVoice).mockRejectedValueOnce(
      Object.assign(new Error('exists'), { code: 'voice_exists', lastVoice: { books: 1 } }),
    );
    renderAssign();
    await tapAssign();
    fireEvent.click(screen.getByRole('button', { name: 'Keep current voice' }));
    expect(screen.queryByRole('dialog', { name: /^Replace/ })).toBeNull();
    expect(api.copyVoice).toHaveBeenCalledTimes(1);
  });

  /* #6860 — the same assign, started from the character's name button (wide table). */
  async function nameAssign(user: ReturnType<typeof userEvent.setup>) {
    vi.mocked(api.copyVoice).mockRejectedValueOnce(
      Object.assign(new Error('exists'), { code: 'voice_exists' }),
    );
    fireEvent.click(screen.getAllByRole('button', { name: /^Assign Eliza Gray to a character$/ })[0]);
    const name = within(rowFor('Mr. Marrow')).getByRole('button', {
      name: 'Assign Eliza Gray to Mr. Marrow',
    });
    name.focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('dialog', { name: /^Replace/ });
    return name;
  }

  it('a second Enter on the name does not open the profile over the replace question', async () => {
    const onOpenProfile = vi.fn();
    const user = userEvent.setup();
    renderAssign(card(), 'qwen3-tts-0.6b', marrow, onOpenProfile);
    const name = await nameAssign(user);
    expect(name).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onOpenProfile).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Keep current voice' }));
    name.focus();
    await user.keyboard('{Enter}');
    expect(onOpenProfile).toHaveBeenCalledWith('marrow');
  });

  it('Replace voice puts the focus back on the name', async () => {
    const user = userEvent.setup();
    renderAssign();
    const name = await nameAssign(user);
    await user.click(screen.getByRole('button', { name: 'Replace voice' }));
    expect(name).toHaveFocus();
  });

  it.each([
    ['wide table', true],
    ['card list', false],
  ])('%s: an assign clicked with the mouse gets no focus back from the replace question', async (_, inTable) => {
    const user = userEvent.setup();
    vi.mocked(api.copyVoice).mockRejectedValueOnce(
      Object.assign(new Error('exists'), { code: 'voice_exists' }),
    );
    renderAssign();
    fireEvent.click(screen.getAllByRole('button', { name: /^Assign Eliza Gray to a character$/ })[0]);
    const name = screen
      .getAllByRole('button', { name: 'Assign Eliza Gray to Mr. Marrow' })
      .find((b) => !!b.closest('[data-testid^="cast-row-"]') === inTable)!;
    await user.click(name);
    await user.click(await screen.findByRole('button', { name: 'Replace voice' }));
    expect(name).not.toHaveFocus();
  });

  it('a drop after an assign from the name leaves the focus alone', async () => {
    const user = userEvent.setup();
    renderAssign();
    const name = await nameAssign(user);
    await user.click(screen.getByRole('button', { name: 'Keep current voice' }));
    name.blur();
    vi.mocked(api.copyVoice).mockRejectedValueOnce(
      Object.assign(new Error('exists'), { code: 'voice_exists' }),
    );
    await dragAssign();
    await user.click(screen.getByRole('button', { name: 'Keep current voice' }));
    expect(name).not.toHaveFocus();
  });

  it('the replace question is dropped once the page shows another book', async () => {
    vi.mocked(api.copyVoice).mockRejectedValueOnce(
      Object.assign(new Error('exists'), { code: 'voice_exists' }),
    );
    const { store } = renderAssign();
    await tapAssign();
    expect(screen.getByRole('dialog', { name: /^Replace/ })).toBeInTheDocument();
    act(() => {
      store.dispatch(
        uiSlice.actions.hydrateFromUrl({
          kind: 'ready',
          bookId: 'b_other',
          view: 'cast',
          currentChapterId: 1,
          openProfileId: null,
        }),
      );
    });
    expect(screen.queryByRole('dialog', { name: /^Replace/ })).toBeNull();
  });

  it('a cloned card toasts and sends nothing', async () => {
    const { setCharacters, toasts } = renderAssign(clonedCard);
    await tapAssign();
    expect(toasts()).toEqual([
      'This is a cloned voice, or a copy of one. Assign it from My voices instead.',
    ]);
    expect(api.copyVoice).not.toHaveBeenCalled();
    expect(setCharacters).not.toHaveBeenCalled();
  });

  it('a card with no owner toasts and sends nothing', async () => {
    const { setCharacters, toasts } = renderAssign(card({ voiceOwner: undefined }));
    await tapAssign();
    expect(toasts()).toEqual([
      'Eliza Gray has no designed voice yet. Design one first, then assign it.',
    ]);
    expect(api.copyVoice).not.toHaveBeenCalled();
    expect(setCharacters).not.toHaveBeenCalled();
  });

  it('a second Assign during the first shows the info toast and sends nothing', async () => {
    let answer!: (v: { copied: boolean; character: Character }) => void;
    vi.mocked(api.copyVoice).mockImplementationOnce(
      () =>
        new Promise((r) => {
          answer = r;
        }),
    );
    const { store, toasts } = renderAssign();
    await tapAssign();
    await tapAssign('Narrator');
    expect(toasts()).toEqual(['Still assigning the last voice. Try again in a moment.']);
    expect(store.getState().notifications.toasts[0].kind).toBe('info');
    expect(api.copyVoice).toHaveBeenCalledTimes(1);

    /* Once the first has answered, the next one is sent. */
    await act(async () => {
      answer({ copied: true, character: copiedRow });
    });
    await tapAssign('Narrator');
    expect(api.copyVoice).toHaveBeenCalledTimes(2);
  });

  const kokoroCard = card({
    ttsVoice: { provider: 'kokoro', name: 'af_heart', description: 'Warm' },
  });
  const pinned = [
    'marrow',
    { engine: 'kokoro', name: 'af_heart' },
    { scope: 'book', bookId: 'b_current' },
  ];
  const marrowRow = (store: ReturnType<typeof renderAssign>['store']) =>
    store.getState().cast.characters.find((c) => c.id === 'marrow')!;

  it.each([
    ['tap', () => tapAssign()],
    ['drag', () => dragAssign()],
  ])('#6259: on Kokoro, %s pins the voice on the card and nothing else', async (_how, assign) => {
    const saved = { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_heart' } } } as const;
    vi.mocked(api.setVoiceOverride).mockResolvedValue({ castVoices: [{ id: 'marrow', ...saved }] });
    const { store, setCharacters } = renderAssign(kokoroCard, 'kokoro-v1');
    await assign();
    expect(api.setVoiceOverride).toHaveBeenCalledWith(...pinned);
    expect(api.copyVoice).not.toHaveBeenCalled();
    expect(setCharacters).not.toHaveBeenCalled();
    expect(marrowRow(store)).toEqual({ ...marrow, ...saved });
  });

  const qwenOwnerless = (overrides?: Voice['overrideTtsVoices']) =>
    card({
      voiceOwner: undefined,
      ttsVoice: { provider: 'qwen', name: 'qwen-eliza', description: 'Designed voice' },
      overrideTtsVoices: overrides,
    });

  it('#6259: a Kokoro-pinned row on a Qwen project takes the card Kokoro slot', async () => {
    renderAssign(qwenOwnerless({ kokoro: { name: 'af_heart' } }), 'qwen3-tts-0.6b', {
      ...marrow,
      ttsEngine: 'kokoro',
    });
    await tapAssign();
    expect(api.setVoiceOverride).toHaveBeenCalledWith(...pinned);
  });

  it('#6259: the same row toasts when the card has no Kokoro slot', async () => {
    const { toasts } = renderAssign(qwenOwnerless(), 'qwen3-tts-0.6b', {
      ...marrow,
      ttsEngine: 'kokoro',
    });
    await tapAssign();
    expect(toasts()).toEqual([
      'Eliza Gray has no designed voice yet. Design one first, then assign it.',
    ]);
    expect(api.setVoiceOverride).not.toHaveBeenCalled();
  });

  /* A Qwen project's cloned or My voices card: say what it is, not "no designed voice yet". */
  const cloneMessage = 'This is a cloned voice, or a copy of one. Assign it from My voices instead.';
  it.each([
    ['cloned, Kokoro row', { coqui: { name: 'c', provenance: 'cloned' } }, 'kokoro', cloneMessage],
    ['cloned, Qwen row', { coqui: { name: 'c', provenance: 'cloned' } }, 'qwen', cloneMessage],
    [
      'My voices, Kokoro row',
      { coqui: { name: 'm', libraryUuid: 'u', provenance: 'imported' } },
      'kokoro',
      'This voice comes from My voices. Assign it from there instead.',
    ],
    [
      'My voices, Qwen row',
      { coqui: { name: 'm', libraryUuid: 'u', provenance: 'imported' } },
      'qwen',
      'This voice comes from My voices. Assign it from there instead.',
    ],
  ] as const)('#6259: a Qwen project card, %s, is named as such', async (_, slots, engine, message) => {
    const { toasts, setCharacters } = renderAssign(qwenOwnerless(slots), 'qwen3-tts-0.6b', {
      ...marrow,
      ttsEngine: engine,
    });
    await tapAssign();
    expect(toasts()).toEqual([message]);
    expect(api.setVoiceOverride).not.toHaveBeenCalled();
    expect(setCharacters).not.toHaveBeenCalled();
  });

  /* #6391 */
  const pickQuestion = {
    message: 'Choose.',
    seriesDigest: 'd1',
    seriesBooks: [
      {
        bookId: 'b_prev',
        title: 'Book One',
        state: 'differs' as const,
        replaces: null,
        switchEngine: false,
        borrows: false,
      },
    ],
  };

  it('#6391: a preset Assign on a linked character shows the question and sends the choice', async () => {
    const saved = { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_heart' } } } as const;
    vi.mocked(api.setVoiceOverride)
      .mockResolvedValueOnce({ question: pickQuestion })
      .mockResolvedValueOnce({ castVoices: [{ id: 'marrow', ...saved }] });
    const { store } = renderAssign(kokoroCard, 'kokoro-v1');
    await tapAssign();
    expect(screen.getByRole('dialog', { name: 'Use af_heart for Mr. Marrow' })).toBeTruthy();
    expect(marrowRow(store)).toEqual(marrow);
    fireEvent.click(screen.getByTestId('assign-series-all'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pick-question-confirm'));
    });
    expect(vi.mocked(api.setVoiceOverride).mock.calls[1]).toEqual([
      'marrow',
      pinned[1],
      { scope: 'book', bookId: 'b_current', series: 'all', seriesDigest: 'd1' },
    ]);
    expect(screen.queryByTestId('pick-question-dialog')).toBeNull();
    expect(marrowRow(store)).toEqual({ ...marrow, ...saved });
  });

  it('#6391: cancelling that question sends nothing more', async () => {
    vi.mocked(api.setVoiceOverride).mockResolvedValueOnce({ question: pickQuestion });
    const { store } = renderAssign(kokoroCard, 'kokoro-v1');
    await tapAssign();
    fireEvent.click(
      within(screen.getByTestId('pick-question-dialog')).getByRole('button', { name: 'Cancel' }),
    );
    expect(screen.queryByTestId('pick-question-dialog')).toBeNull();
    expect(api.setVoiceOverride).toHaveBeenCalledTimes(1);
    expect(marrowRow(store)).toEqual(marrow);
  });

  it('#6259: a second preset Assign during the first shows the info toast', async () => {
    let answer!: () => void;
    vi.mocked(api.setVoiceOverride).mockImplementationOnce(
      () =>
        new Promise((r) => {
          answer = () => r({});
        }),
    );
    const { toasts } = renderAssign(kokoroCard, 'kokoro-v1');
    await tapAssign();
    await tapAssign('Narrator');
    expect(toasts()).toEqual(['Still assigning the last voice. Try again in a moment.']);
    expect(api.setVoiceOverride).toHaveBeenCalledTimes(1);
    await act(async () => {
      answer();
    });
  });
});

/* #6259 — a row's label, its Play and its render name one voice, also when its card was built
   from another row that shares its voiceId. */
describe('CastView — preset rows that share a voiceId (#6259)', () => {
  const eliza: Character = {
    id: 'eliza',
    name: 'Eliza',
    role: 'Lead',
    color: 'mentor',
    lines: 3,
    scenes: 1,
    attributes: ['dry'],
    voiceId: 'v_shared',
    gender: 'female',
  };
  const marcus: Character = {
    ...eliza,
    id: 'marcus',
    name: 'Marcus',
    attributes: ['gruff'],
    gender: 'male',
  };
  const pin = (c: Character, name: string): Character => ({
    ...c,
    ttsEngine: 'kokoro',
    overrideTtsVoices: { kokoro: { name } },
  });
  const auto = (c: Character) => resolveTtsVoiceForCharacter(c, 'kokoro').name;
  const sharedCard = (name: string, extra: Partial<Voice> = {}): Voice => ({
    id: 'v_shared',
    character: 'Shared card',
    bookId: 'b_other',
    bookTitle: 'Another book',
    attributes: ['from another row'],
    gradient: ['#000', '#fff'],
    usedIn: 2,
    source: 'current',
    inCurrentSeries: true,
    ttsVoice: { provider: 'kokoro', name, description: 'card line' },
    ...extra,
  });
  const cardWithPin = (name: string) =>
    sharedCard(name, { overrideTtsVoices: { kokoro: { name } } });

  function renderRows(
    characters: Character[],
    voice: Voice,
    opts: { modelKey?: TtsModelKey; eligibleTtsEngines?: TtsEngine[] } = {},
  ) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        loadedBook: heldBook('b_current'),
        voices: voicesSlice.reducer,
        notifications: notificationsSlice.reducer,
      },
      preloadedState: {
        ui: {
          ...uiSlice.getInitialState(),
          ttsModelKey: opts.modelKey ?? 'kokoro-v1',
          stage: {
            kind: 'ready' as const,
            bookId: 'b_current',
            view: 'cast' as const,
            currentChapterId: 1,
            openProfileId: null,
          },
        },
        cast: { ...castSlice.getInitialState(), characters },
      },
    });
    render(
      <Provider store={store}>
        <CastView
          characters={characters}
          setCharacters={() => {}}
          library={[voice]}
          title="The Northern Star"
          onOpenProfile={() => {}}
          onShowMatchDetail={() => {}}
          driftEvents={[]}
          onShowDrift={() => {}}
          onContinueToManuscript={() => {}}
          eligibleTtsEngines={opts.eligibleTtsEngines}
        />
      </Provider>,
    );
    return { toasts: () => store.getState().notifications.toasts.map((x) => x.message) };
  }

  async function play(button: Element) {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    await act(async () => {
      fireEvent.click(button);
    });
    return vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
  }
  const playRow = (name: string) =>
    play(rowFor(name).querySelector('button[aria-label^="Play sample"]')!);
  const playCard = () =>
    play(
      screen
        .getAllByText('Shared card')
        .map((el) => el.closest('div[draggable]'))
        .find((n) => !!n)!
        .querySelector('button[aria-label^="Play sample"]')!,
    );

  /* The engine of the row, not the project's: a row can take it from a linked book. */
  it('a row on another engine than the project shows Stop while its sample plays', () => {
    const row: Character = {
      ...eliza,
      ttsEngine: 'coqui',
      overrideTtsVoices: { coqui: { name: 'Ana Florence' } },
    };
    playing.url = `/audio/voices/${encodeURIComponent(sampleScopeFor(row, 'b_current'))}-coqui-xtts-v2-x.mp3`;
    try {
      renderRows([row], cardWithPin('am_onyx'));
      expect(rowFor('Eliza')).toHaveTextContent('Stop');
    } finally {
      playing.url = null;
    }
  });

  async function expectRowSpeaks(row: Character, name: string, pinned: boolean) {
    expect(rowFor(row.name)).toHaveTextContent(name);
    const args = await playRow(row.name);
    expect(args.voice).toMatchObject({
      id: 'v_shared',
      character: row.name,
      attributes: row.attributes,
      ttsVoice: { provider: 'kokoro', name },
    });
    expect(args.voice.overrideTtsVoices).toEqual(pinned ? { kokoro: { name } } : null);
  }

  it('linked series rows: the untouched row reads and plays its own automatic voice', async () => {
    renderRows([eliza], sharedCard(auto(eliza)));
    await expectRowSpeaks(eliza, auto(eliza), false);
  });

  it('the assigned book sorts first: the card pin does not reach this book', async () => {
    renderRows([eliza], cardWithPin('am_onyx'));
    expect(rowFor('Eliza')).not.toHaveTextContent('am_onyx');
    await expectRowSpeaks(eliza, auto(eliza), false);
  });

  it.each([
    ['Eliza first', [eliza, pin(marcus, 'am_onyx')], sharedCard(auto(eliza))],
    ['Marcus first', [pin(marcus, 'am_onyx'), eliza], cardWithPin('am_onyx')],
  ])('Marcus on the borrowed voiceId, %s: each row speaks its own', async (_, rows, voice) => {
    renderRows(rows, voice);
    await expectRowSpeaks(eliza, auto(eliza), false);
    await expectRowSpeaks(pin(marcus, 'am_onyx'), 'am_onyx', true);
  });

  it('Eliza with her own pin: Marcus still plays his', async () => {
    renderRows([pin(eliza, 'bf_emma'), pin(marcus, 'am_onyx')], cardWithPin('bf_emma'));
    await expectRowSpeaks(pin(eliza, 'bf_emma'), 'bf_emma', true);
    await expectRowSpeaks(pin(marcus, 'am_onyx'), 'am_onyx', true);
  });

  it('the card reads and plays the same voice, whatever its character is pinned to', async () => {
    renderRows([pin(eliza, 'am_onyx')], sharedCard('af_heart'));
    const args = await playCard();
    expect(args.voice.ttsVoice).toMatchObject({ provider: 'kokoro', name: 'af_heart' });
    expect(args.voice.overrideTtsVoices).toEqual({ kokoro: { name: 'af_heart' } });
    expect(args.modelKey).toBe('kokoro-v1');
  });

  async function tapAssign(target: string) {
    fireEvent.click(screen.getAllByRole('button', { name: 'Assign Shared card to a character' })[0]);
    await act(async () => {
      fireEvent.click(rowFor(target));
    });
  }

  it('a row with no pin that already speaks the card voice makes no call', async () => {
    vi.mocked(api.setVoiceOverride).mockClear();
    const { toasts } = renderRows([eliza], sharedCard(auto(eliza)));
    await tapAssign('Eliza');
    expect(api.setVoiceOverride).not.toHaveBeenCalled();
    expect(toasts()).toEqual([]);
  });

  it('refuses a card whose engine the book language cannot use', async () => {
    vi.mocked(api.setVoiceOverride).mockClear();
    const { toasts } = renderRows([eliza], sharedCard('am_onyx'), {
      eligibleTtsEngines: ['qwen', 'coqui'],
    });
    await tapAssign('Eliza');
    expect(toasts()).toEqual([
      "This book's language can't use Kokoro voices. Pick a voice from another engine.",
    ]);
    expect(api.setVoiceOverride).not.toHaveBeenCalled();
  });
});

/* #6840 — the desktop select box was a span with no tab stop. */
describe('CastView desktop select box (#6840)', () => {
  const boxInRow = () =>
    within(screen.getByTestId('cast-row-narrator')).getByRole('button', {
      name: /^(Select|Deselect) Narrator$/,
    });

  it.each([
    ['Enter', '{Enter}'],
    ['Space', ' '],
  ])('toggles once on %s without opening the row', async (_, key) => {
    const onOpenProfile = vi.fn();
    renderView({ onOpenProfile });
    const box = boxInRow();
    expect(box).toHaveAttribute('aria-pressed', 'false');
    box.focus();
    await userEvent.keyboard(key);
    expect(box).toHaveAttribute('aria-pressed', 'true');
    expect(box).toHaveAccessibleName('Deselect Narrator');
    await userEvent.keyboard(key);
    expect(box).toHaveAttribute('aria-pressed', 'false');
    expect(onOpenProfile).not.toHaveBeenCalled();
  });

  it('has a 44px target on touch devices', () => {
    renderView();
    expect(boxInRow().className).toContain('coarse-pointer:w-11');
    expect(boxInRow().className).toContain('coarse-pointer:h-11');
  });
});

/* #6860 — the name and the drift badge are native buttons in both lists. jsdom renders the
   wide table and the phone cards together; only a table row carries `cast-row-<id>`. */
describe('CastView keyboard open and assign', () => {
  const lists = [
    ['wide table', true],
    ['card list', false],
  ] as const;

  function buttonIn(inTable: boolean, name: string): HTMLElement {
    const found = screen
      .queryAllByRole('button', { name })
      .filter((b) => !!b.closest('[data-testid^="cast-row-"]') === inTable);
    expect(found).toHaveLength(1);
    return found[0];
  }

  function renderKeyboard() {
    const onOpenProfile = vi.fn();
    const onShowDrift = vi.fn();
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        loadedBook: heldBook('b_current'),
      },
      preloadedState: {
        ui: {
          ...uiSlice.getInitialState(),
          ttsModelKey: 'coqui-xtts-v2' as TtsModelKey,
          stage: {
            kind: 'ready' as const,
            bookId: 'b_current',
            view: 'cast' as const,
            currentChapterId: 1,
            openProfileId: null,
          },
        },
        cast: { ...castSlice.getInitialState(), characters: [narrator, marrow] },
      },
    });
    render(
      <Provider store={store}>
        <CastView
          characters={[narrator, marrow]}
          setCharacters={() => {}}
          library={library.map((v) => ({
            ...v,
            ttsVoice: { ...v.ttsVoice!, name: 'Damien Black' },
          }))}
          title="The Northern Star"
          onOpenProfile={onOpenProfile}
          onShowMatchDetail={() => {}}
          driftEvents={[{ id: 'd1', characterId: 'marrow', chapterId: 2 } as DriftEvent]}
          onShowDrift={onShowDrift}
          onContinueToManuscript={() => {}}
        />
      </Provider>,
    );
    return { onOpenProfile, onShowDrift, user: userEvent.setup() };
  }

  const startAssign = () =>
    fireEvent.click(screen.getAllByRole('button', { name: 'Assign Narrator to a character' })[0]);

  it.each(lists)('%s: the name is a button that opens the profile once', async (_, inTable) => {
    const { onOpenProfile, user } = renderKeyboard();
    const name = buttonIn(inTable, 'Mr. Marrow');
    name.focus();
    await user.keyboard('{Enter}');
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
    expect(onOpenProfile).toHaveBeenCalledWith('marrow');
  });

  it.each(lists)('%s: with a voice waiting, the name assigns and keeps focus', async (_, inTable) => {
    vi.mocked(api.setVoiceOverride).mockClear();
    const { onOpenProfile, user } = renderKeyboard();
    startAssign();
    const name = buttonIn(inTable, 'Assign Narrator to Mr. Marrow');
    name.focus();
    await user.keyboard('{Enter}');
    expect(api.setVoiceOverride).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.setVoiceOverride).mock.calls[0][0]).toBe('marrow');
    expect(onOpenProfile).not.toHaveBeenCalled();
    expect(screen.queryByTestId('tap-assign-banner')).toBeNull();
    expect(name).toHaveFocus();
    expect(name).not.toHaveAttribute('aria-label');
  });

  it.each(lists)('%s: Space on the name opens, not the play/pause shortcut', async (_, inTable) => {
    const playPause = vi.fn();
    renderHook(() => useKeyBinding('Space', playPause));
    const { onOpenProfile, user } = renderKeyboard();
    buttonIn(inTable, 'Mr. Marrow').focus();
    await user.keyboard(' ');
    expect(playPause).not.toHaveBeenCalled();
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
  });

  it.each(lists)('%s: Space on the name assigns the waiting voice', async (_, inTable) => {
    vi.mocked(api.setVoiceOverride).mockClear();
    const playPause = vi.fn();
    renderHook(() => useKeyBinding('Space', playPause));
    const { user } = renderKeyboard();
    startAssign();
    buttonIn(inTable, 'Assign Narrator to Mr. Marrow').focus();
    await user.keyboard(' ');
    expect(playPause).not.toHaveBeenCalled();
    expect(api.setVoiceOverride).toHaveBeenCalledTimes(1);
  });

  it.each(lists)('%s: the drift badge is a button that only shows drift', async (_, inTable) => {
    const { onOpenProfile, onShowDrift, user } = renderKeyboard();
    const badge = buttonIn(inTable, '1 chapter with voice drift');
    badge.focus();
    await user.keyboard('{Enter}');
    expect(onShowDrift).toHaveBeenCalledTimes(1);
    expect(onShowDrift).toHaveBeenCalledWith('marrow');
    expect(onOpenProfile).not.toHaveBeenCalled();
  });

  it.each(lists)('%s: Space on the drift badge shows drift, not play/pause', async (_, inTable) => {
    const playPause = vi.fn();
    renderHook(() => useKeyBinding('Space', playPause));
    const { onShowDrift, user } = renderKeyboard();
    buttonIn(inTable, '1 chapter with voice drift').focus();
    await user.keyboard(' ');
    expect(playPause).not.toHaveBeenCalled();
    expect(onShowDrift).toHaveBeenCalledTimes(1);
  });

  /* A click leaves focus on a button; Space is the player's all the same. */
  it.each(lists)('%s: after a mouse click, Space plays/pauses', async (_, inTable) => {
    const playPause = vi.fn();
    renderHook(() => useKeyBinding('Space', playPause));
    const { onOpenProfile, onShowDrift, user } = renderKeyboard();
    await user.click(buttonIn(inTable, 'Mr. Marrow'));
    await user.keyboard(' ');
    expect(playPause).toHaveBeenCalledTimes(1);
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
    await user.click(buttonIn(inTable, '1 chapter with voice drift'));
    await user.keyboard(' ');
    expect(playPause).toHaveBeenCalledTimes(2);
    expect(onShowDrift).toHaveBeenCalledTimes(1);
  });

  it('Enter on the row swatch only plays; a mouse click still opens the profile too', async () => {
    const { onOpenProfile, user } = renderKeyboard();
    const swatch = within(rowFor('Narrator')).getByRole('button', {
      name: 'Play sample for Narrator',
    });
    vi.mocked(playSampleWithAutoLoad).mockClear();
    swatch.focus();
    await user.keyboard('{Enter}');
    expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1);
    expect(onOpenProfile).not.toHaveBeenCalled();
    await user.click(swatch);
    expect(onOpenProfile).toHaveBeenCalledWith('narrator');
  });
});

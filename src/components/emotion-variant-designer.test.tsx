import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { castSlice } from '../store/cast-slice';
import { EmotionVariantDesigner } from './emotion-variant-designer';
import { heldBook } from '../store/loaded-book-slice.test-helpers';

const designQwenVoice = vi.fn();
const removeQwenVariant = vi.fn();
vi.mock('../lib/api', () => ({
  api: {
    designQwenVoice: (...a: unknown[]) => designQwenVoice(...a),
    removeQwenVariant: (...a: unknown[]) => removeQwenVariant(...a),
  },
}));

function makeStore(characters: any[]) {
  return configureStore({
    reducer: { loadedBook: heldBook('b1'), cast: castSlice.reducer },
    preloadedState: { cast: { ...castSlice.getInitialState(), characters } },
  });
}

beforeEach(() => {
  designQwenVoice.mockReset();
  designQwenVoice.mockResolvedValue({
    voiceId: 'qwen-wren__angry',
    previewUrl: '/audio/voices/wren__angry.mp3',
  });
  removeQwenVariant.mockReset();
  removeQwenVariant.mockResolvedValue({});
});

describe('fs-25 — EmotionVariantDesigner', () => {
  const baseChar = { id: 'wren', name: 'Wren', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };

  it('is gated: with no base voice it shows the "design the main voice first" hint', () => {
    const store = makeStore([{ id: 'wren', name: 'Wren' }]);
    render(
      <Provider store={store}>
        <EmotionVariantDesigner
          bookId="b1"
          character={{ id: 'wren', name: 'Wren', attributes: [] } as never}
          sampleVoiceId="v1"
          modelKey="qwen3-tts-0.6b"
          baseDesigned={false}
          variants={undefined}
        />
      </Provider>,
    );
    expect(screen.getByTestId('variant-gate-hint')).toBeTruthy();
    expect(screen.queryByTestId('variant-designer')).toBeNull();
  });

  it('designs a variant and records it in redux so the badge can update live', async () => {
    const store = makeStore([baseChar]);
    render(
      <Provider store={store}>
        <EmotionVariantDesigner
          bookId="b1"
          character={{ id: 'wren', name: 'Wren', attributes: [] } as never}
          sampleVoiceId="v1"
          modelKey="qwen3-tts-0.6b"
          baseDesigned
          variants={undefined}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByLabelText('Design the Angry variant'));
    await waitFor(() =>
      expect(
        (store.getState().cast.characters[0] as unknown as typeof baseChar).overrideTtsVoices.qwen,
      ).toMatchObject({ variants: { angry: { name: 'qwen-wren__angry' } } }),
    );
    // the api was called with the emotion + a variant-scoped sample id.
    expect(designQwenVoice).toHaveBeenCalledWith('b1', 'wren', {
      sampleVoiceId: 'v1__angry',
      modelKey: 'qwen3-tts-0.6b',
      emotion: 'angry',
    });
    // a Play button for the just-designed variant's audition appears (preview
    // without a full generation run).
    await waitFor(() => expect(screen.getByTestId('variant-play-angry')).toBeTruthy());
  });

  /* #1954 — a cloned voice cannot carry emotion variants: the server refuses
     with 409 `clone_protected`, so the UI must never offer the action. Derived
     from the character itself (not a prop) so no render site can forget it —
     the whole defect was a gate present on one branch and absent on another. */
  describe('#1954 — cloned voices', () => {
    const clonedOnQwen = {
      id: 'lyra',
      name: 'Lyra',
      attributes: [],
      overrideTtsVoices: {
        qwen: { name: 'qwen-lyra-lib-uuid', libraryUuid: 'lyra-lib-uuid', provenance: 'cloned' },
      },
    };

    it('replaces the designer with an actionable hint for a qwen-cloned character', () => {
      const store = makeStore([clonedOnQwen]);
      render(
        <Provider store={store}>
          <EmotionVariantDesigner
            bookId="b1"
            character={clonedOnQwen as never}
            sampleVoiceId="v1"
            modelKey="qwen3-tts-0.6b"
            baseDesigned
            variants={undefined}
          />
        </Provider>,
      );

      const hint = screen.getByTestId('variant-cloned-hint');
      expect(hint.textContent).toMatch(/cloned voice/i);
      expect(hint.textContent).toMatch(/designed voice/i);
      /* No controls at all — not merely disabled ones. `baseDesigned` is true
         here (a cloned slot carries a name), which is exactly why the old
         `!baseDesigned`-only gate let this through. */
      expect(screen.queryByTestId('variant-designer')).toBeNull();
      expect(screen.queryByLabelText('Design the Angry variant')).toBeNull();
    });

    it('also gates a character cloned on COQUI (matches the server-side whole-character test)', () => {
      const clonedOnCoqui = {
        id: 'zara',
        name: 'Zara',
        attributes: [],
        overrideTtsVoices: {
          qwen: { name: 'qwen-v_zara' },
          coqui: { name: 'xtts-zara-uuid', libraryUuid: 'zara-uuid', provenance: 'cloned' },
        },
      };
      const store = makeStore([clonedOnCoqui]);
      render(
        <Provider store={store}>
          <EmotionVariantDesigner
            bookId="b1"
            character={clonedOnCoqui as never}
            sampleVoiceId="v1"
            modelKey="qwen3-tts-0.6b"
            baseDesigned
            variants={undefined}
          />
        </Provider>,
      );
      expect(screen.getByTestId('variant-cloned-hint')).toBeTruthy();
      expect(screen.queryByTestId('variant-designer')).toBeNull();
    });

    it('says why a DESIGNED voice from My voices has no variants, also when a link gave it to her (#6867)', () => {
      /* `provenance: 'designed'` is not a clone, so it does not get the clone's hint. */
      const designedFromLibrary = {
        id: 'wren',
        name: 'Wren',
        attributes: [],
        matchedFrom: { bookId: 'b0', characterId: 'wren' },
        overrideTtsVoices: {
          qwen: { name: 'qwen-wren', libraryUuid: 'wren-lib', provenance: 'designed' },
        },
      };
      const store = makeStore([designedFromLibrary]);
      render(
        <Provider store={store}>
          <EmotionVariantDesigner
            bookId="b1"
            character={designedFromLibrary as never}
            sampleVoiceId="v1"
            modelKey="qwen3-tts-0.6b"
            baseDesigned
            variants={undefined}
          />
        </Provider>,
      );
      expect(screen.queryByTestId('variant-cloned-hint')).toBeNull();
      expect(screen.getByTestId('variant-my-voice-hint')).toBeTruthy();
      expect(screen.queryByTestId('variant-designer')).toBeNull();
    });

    it('for an emotion saved earlier on a voice from My voices: the reason and a way to remove it, but no design (#6867)', () => {
      const variants = { sad: { name: 'qwen-k__sad' } };
      const wren = {
        id: 'wren',
        name: 'Wren',
        attributes: [],
        overrideTtsVoices: { qwen: { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed', variants } },
      };
      render(
        <Provider store={makeStore([wren])}>
          <EmotionVariantDesigner
            bookId="b1"
            character={wren as never}
            sampleVoiceId="v1"
            modelKey="qwen3-tts-0.6b"
            baseDesigned
            variants={variants}
          />
        </Provider>,
      );
      expect(screen.getByTestId('variant-my-voice-hint')).toBeTruthy();
      expect(screen.getByTestId('variant-remove-sad')).toBeTruthy();
      expect(screen.queryByText('Design all remaining')).toBeNull();
      expect(screen.queryByRole('button', { name: /^Design/ })).toBeNull();
      expect(screen.queryByText('Angry')).toBeNull();
    });

    it('replaces the designer with an actionable hint when clonedElsewhereInSeries is true, even with no book-local clone', () => {
      const clonedElsewhere = { id: 'lyra', name: 'Lyra', attributes: [], clonedElsewhereInSeries: true };
      const store = makeStore([clonedElsewhere]);
      render(
        <Provider store={store}>
          <EmotionVariantDesigner
            bookId="b1"
            character={clonedElsewhere as never}
            sampleVoiceId="v1"
            modelKey="qwen3-tts-0.6b"
            baseDesigned
            variants={undefined}
          />
        </Provider>,
      );
      const hint = screen.getByTestId('variant-cloned-hint');
      expect(hint.textContent).toMatch(/cloned voice/i);
      expect(screen.queryByTestId('variant-designer')).toBeNull();
    });
  });

  it('shows "Designed" (not a Design button) for an already-designed variant', () => {
    const store = makeStore([baseChar]);
    render(
      <Provider store={store}>
        <EmotionVariantDesigner
          bookId="b1"
          character={{ id: 'wren', name: 'Wren', attributes: [] } as never}
          sampleVoiceId="v1"
          modelKey="qwen3-tts-0.6b"
          baseDesigned
          variants={{ whisper: { name: 'qwen-wren__whisper' } }}
        />
      </Provider>,
    );
    expect(screen.getByTestId('variant-done-whisper')).toBeTruthy();
    expect(screen.queryByLabelText('Design the Whisper variant')).toBeNull();
  });

  it('takes the rows from the answer when the variant was a linked book\'s (#6259)', async () => {
    const lent = {
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-src', variants: { whisper: { name: 'qwen-src__whisper' } } } },
    };
    const store = makeStore([{ ...baseChar, ...lent, borrowedVoice: lent }]);
    const own = { id: 'wren', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-src' } } };
    removeQwenVariant.mockResolvedValueOnce({ castVoices: [own] });
    render(
      <Provider store={store}>
        <EmotionVariantDesigner
          bookId="b1"
          character={{ id: 'wren', name: 'Wren', attributes: [] } as never}
          sampleVoiceId="v1"
          modelKey="qwen3-tts-0.6b"
          baseDesigned
          variants={{ whisper: { name: 'qwen-src__whisper' } }}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByLabelText('Remove the Whisper variant'));
    /* Without the mark: the row now holds its own copy. */
    await waitFor(() => expect(store.getState().cast.characters[0]).toEqual({ ...baseChar, ...own }));
  });

  it('takes the rows from the answer of a design over a borrowed voice (#6259)', async () => {
    const lent = { ttsEngine: 'coqui', overrideTtsVoices: { qwen: { name: 'qwen-src' }, coqui: { name: 'xtts-src' } } };
    const store = makeStore([{ ...baseChar, ...lent, borrowedVoice: lent }]);
    const own = {
      id: 'wren',
      overrideTtsVoices: { qwen: { name: 'qwen-src', variants: { angry: { name: 'qwen-src__angry' } } } },
    };
    designQwenVoice.mockResolvedValueOnce({ voiceId: 'qwen-src__angry', previewUrl: '/a.mp3', castVoices: [own] });
    render(
      <Provider store={store}>
        <EmotionVariantDesigner
          bookId="b1"
          character={{ id: 'wren', name: 'Wren', attributes: [] } as never}
          sampleVoiceId="v1"
          modelKey="qwen3-tts-0.6b"
          baseDesigned
          variants={undefined}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByLabelText('Design the Angry variant'));
    await waitFor(() => expect(store.getState().cast.characters[0]).toEqual({ ...baseChar, ...own }));
  });

  it('fs-34 — removing a designed variant calls the API and drops it from redux', async () => {
    const store = makeStore([
      {
        ...baseChar,
        overrideTtsVoices: { qwen: { name: 'qwen-wren', variants: { whisper: { name: 'qwen-wren__whisper' } } } },
      },
    ]);
    render(
      <Provider store={store}>
        <EmotionVariantDesigner
          bookId="b1"
          character={{ id: 'wren', name: 'Wren', attributes: [] } as never}
          sampleVoiceId="v1"
          modelKey="qwen3-tts-0.6b"
          baseDesigned
          variants={{ whisper: { name: 'qwen-wren__whisper' } }}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByLabelText('Remove the Whisper variant'));
    expect(removeQwenVariant).toHaveBeenCalledWith('b1', 'wren', 'whisper');
    await waitFor(() => {
      const qwen = (store.getState().cast.characters[0] as unknown as typeof baseChar)
        .overrideTtsVoices.qwen as { variants?: unknown };
      expect(qwen.variants).toBeUndefined();
    });
  });
});

describe('#4948 — a voice from My voices offers no variants', () => {
  it('shows why instead of the Design buttons', () => {
    const character = {
      id: 'wren',
      name: 'Wren',
      attributes: [],
      overrideTtsVoices: { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1' } },
    };
    render(
      <Provider store={makeStore([character])}>
        <EmotionVariantDesigner
          bookId="b1"
          character={character as never}
          sampleVoiceId="v1"
          modelKey="qwen3-tts-0.6b"
          baseDesigned
          variants={undefined}
        />
      </Provider>,
    );
    expect(screen.getByTestId('variant-my-voice-hint')).toBeTruthy();
    expect(screen.queryByLabelText('Design the Angry variant')).toBeNull();
  });
});

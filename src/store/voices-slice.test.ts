// Pairs with docs/features/archive/22-voice-library.md

import { describe, expect, it } from 'vitest';
import { voicesSlice, voicesActions } from './voices-slice';
import { nextVoicesStamp } from './voices-stamp';
import type { Voice } from '../lib/types';

const voice = (id: string, overrides: Partial<Voice> = {}): Voice => ({
  id,
  character: id,
  bookTitle: '',
  bookId: '',
  attributes: [],
  gradient: ['#000', '#fff'],
  usedIn: 1,
  source: 'library',
  ttsVoice: { provider: 'coqui', name: id, description: '' },
  ...overrides,
});

describe('voicesSlice — initial state', () => {
  it('starts empty and not loaded', () => {
    expect(voicesSlice.getInitialState()).toEqual({
      loaded: false,
      voices: [],
      baseVoices: [],
      baseVoicesLoaded: false,
      pendingPins: {},
    });
  });
});

describe('voicesSlice — hydrate', () => {
  it('replaces voices and marks loaded', () => {
    const next = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate(
        {
          voices: [voice('v1'), voice('v2')],
        },
        nextVoicesStamp(),
      ),
    );
    expect(next.loaded).toBe(true);
    expect(next.voices.map((v) => v.id)).toEqual(['v1', 'v2']);
  });

  it('replaces prior voices on rehydrate', () => {
    let s = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate({ voices: [voice('old')] }, nextVoicesStamp()),
    );
    s = voicesSlice.reducer(
      s,
      voicesActions.hydrate({ voices: [voice('new')] }, nextVoicesStamp()),
    );
    expect(s.voices.map((v) => v.id)).toEqual(['new']);
  });
});

describe('voicesActions.hydrate stamp (#5269)', () => {
  it('requires the issue stamp at the type level', () => {
    // @ts-expect-error -- an unstamped hydrate must not typecheck
    const action = voicesActions.hydrate({ voices: [] });
    expect(action.type).toBe('voices/hydrate');
  });
});

describe('nextVoicesStamp (#5269)', () => {
  it('returns a strictly increasing stamp on every call', () => {
    const first = nextVoicesStamp();
    expect(nextVoicesStamp()).toBeGreaterThan(first);
  });
});

describe('voicesSlice — pending pins (#5269)', () => {
  type State = ReturnType<typeof voicesSlice.getInitialState>;
  type Action = Parameters<typeof voicesSlice.reducer>[1];
  const run = (state: State, ...actions: Action[]): State =>
    actions.reduce<State>((s, a) => voicesSlice.reducer(s, a), state);
  const loaded = (...voices: Voice[]) =>
    run(voicesSlice.getInitialState(), voicesActions.hydrate({ voices }, nextVoicesStamp()));

  /* v1 pinned by the user: request seq 2, PUT settled at stamp 3. */
  const settledPin = () =>
    run(
      loaded(voice('v1')),
      voicesActions.setPinned({ voiceId: 'v1', pinned: true }),
      voicesActions.pinPending({ voiceId: 'v1', pinned: true, seq: 2 }),
      voicesActions.pinSettled({ voiceId: 'v1', seq: 2, stamp: 3 }),
    );

  it('(a) keeps an unsettled pin over a stale hydrate', () => {
    const s = run(
      loaded(voice('v1')),
      voicesActions.setPinned({ voiceId: 'v1', pinned: true }),
      voicesActions.pinPending({ voiceId: 'v1', pinned: true, seq: 1 }),
      voicesActions.hydrate({ voices: [voice('v1')] }, 5),
    );
    expect(s.voices[0].pinned).toBe(true);
    expect(s.pendingPins.v1).toEqual({ pinned: true, seq: 1 });
  });

  it('(b) keeps an unsettled unpin, stored as undefined', () => {
    const s = run(
      loaded(voice('v1', { pinned: true })),
      voicesActions.setPinned({ voiceId: 'v1', pinned: false }),
      voicesActions.pinPending({ voiceId: 'v1', pinned: false, seq: 1 }),
      voicesActions.hydrate({ voices: [voice('v1', { pinned: true })] }, 5),
    );
    expect(s.voices[0].pinned).toBeUndefined();
  });

  it('(c) keeps a settled pin over a hydrate whose GET was issued before the settle', () => {
    const early = run(settledPin(), voicesActions.hydrate({ voices: [voice('v1')] }, 1));
    expect(early.voices[0].pinned).toBe(true);
    expect(early.pendingPins.v1).toEqual({ pinned: true, seq: 2, settledAt: 3 });

    const equal = run(settledPin(), voicesActions.hydrate({ voices: [voice('v1')] }, 3));
    expect(equal.voices[0].pinned).toBe(true);
    expect(equal.pendingPins.v1).toEqual({ pinned: true, seq: 2, settledAt: 3 });
  });

  it('(d) lets a hydrate whose GET was issued after the settle win and clear the entry', () => {
    const s = run(
      settledPin(),
      voicesActions.hydrate({ voices: [voice('v1')] }, 1),
      voicesActions.hydrate({ voices: [voice('v1')] }, 4),
    );
    expect(s.voices[0].pinned).toBeUndefined();
    expect(s.pendingPins).toEqual({});
  });

  it('(e) a hydrate stamped after every settle clears settled entries', () => {
    const s = run(
      settledPin(),
      voicesActions.pinPending({ voiceId: 'v2', pinned: true, seq: 4 }),
      voicesActions.hydrate({ voices: [voice('v1'), voice('v2')] }, 10),
    );
    expect(s.voices[0].pinned).toBeUndefined();
    expect(s.voices[1].pinned).toBe(true);
    expect(s.pendingPins).toEqual({ v2: { pinned: true, seq: 4 } });
  });

  it('(f) ignores an older request settling after a newer one replaced it', () => {
    const replaced = run(
      loaded(voice('v1')),
      voicesActions.pinPending({ voiceId: 'v1', pinned: true, seq: 1 }),
      voicesActions.pinPending({ voiceId: 'v1', pinned: false, seq: 2 }),
      voicesActions.pinSettled({ voiceId: 'v1', seq: 1, stamp: 3 }),
    );
    expect(replaced.pendingPins.v1).toStrictEqual({ pinned: false, seq: 2 });

    const settled = run(replaced, voicesActions.pinSettled({ voiceId: 'v1', seq: 2, stamp: 4 }));
    expect(settled.pendingPins.v1).toEqual({ pinned: false, seq: 2, settledAt: 4 });
  });

  it('(g) drops an entry only on a matching seq, after which the payload wins', () => {
    const pending = run(
      loaded(voice('v1')),
      voicesActions.pinPending({ voiceId: 'v1', pinned: true, seq: 2 }),
    );
    const stale = run(
      pending,
      voicesActions.pinRestored({ voiceId: 'v1', seq: 1, entry: undefined }),
    );
    expect(stale.pendingPins.v1).toEqual({ pinned: true, seq: 2 });

    const dropped = run(
      pending,
      voicesActions.pinRestored({ voiceId: 'v1', seq: 2, entry: undefined }),
      voicesActions.hydrate({ voices: [voice('v1')] }, 5),
    );
    expect(dropped.pendingPins).toEqual({});
    expect(dropped.voices[0].pinned).toBeUndefined();
  });

  it('(h) matches a voice by familyKey, falling back to id', () => {
    const family = () => voice('v1', { familyKey: 'fam-1' });
    const byFamily = run(
      loaded(family()),
      voicesActions.pinPending({ voiceId: 'fam-1', pinned: true, seq: 1 }),
      voicesActions.hydrate({ voices: [family()] }, 5),
    );
    expect(byFamily.voices[0].pinned).toBe(true);

    const byBareId = run(
      loaded(family()),
      voicesActions.pinPending({ voiceId: 'v1', pinned: true, seq: 1 }),
      voicesActions.hydrate({ voices: [family()] }, 5),
    );
    expect(byBareId.voices[0].pinned).toBeUndefined();

    const noFamily = run(
      loaded(voice('v2')),
      voicesActions.pinPending({ voiceId: 'v2', pinned: true, seq: 1 }),
      voicesActions.hydrate({ voices: [voice('v2')] }, 5),
    );
    expect(noFamily.voices[0].pinned).toBe(true);
  });

  it('(i) keeps an entry for an absent voice until it returns, and still clears a confirmed one', () => {
    const absent = run(
      loaded(voice('v1')),
      voicesActions.pinPending({ voiceId: 'v1', pinned: true, seq: 1 }),
      voicesActions.hydrate({ voices: [voice('other')] }, 5),
    );
    expect(absent.voices[0].pinned).toBeUndefined();
    expect(absent.pendingPins.v1).toEqual({ pinned: true, seq: 1 });

    const returned = run(absent, voicesActions.hydrate({ voices: [voice('v1')] }, 6));
    expect(returned.voices[0].pinned).toBe(true);

    const cleared = run(settledPin(), voicesActions.hydrate({ voices: [voice('other')] }, 4));
    expect(cleared.pendingPins).toEqual({});
  });

  it("(j) touches only the entry's voice", () => {
    const s = run(
      loaded(voice('v1'), voice('v2', { pinned: true })),
      voicesActions.pinPending({ voiceId: 'v1', pinned: true, seq: 1 }),
      voicesActions.hydrate({ voices: [voice('v1'), voice('v2', { pinned: true })] }, 5),
    );
    expect(s.voices[0].pinned).toBe(true);
    expect(s.voices[1].pinned).toBe(true);
  });
});

describe('voicesSlice — setPinned', () => {
  it('flips pinned to true on the matching voice', () => {
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate({ voices: [voice('v1'), voice('v2')] }, nextVoicesStamp()),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.setPinned({ voiceId: 'v1', pinned: true }),
    );
    expect(next.voices.find((v) => v.id === 'v1')!.pinned).toBe(true);
    // unrelated voice untouched
    expect(next.voices.find((v) => v.id === 'v2')!.pinned).toBeUndefined();
  });

  it('clears the pinned flag (stores undefined, not false) when pinned=false', () => {
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate({ voices: [voice('v1', { pinned: true })] }, nextVoicesStamp()),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.setPinned({ voiceId: 'v1', pinned: false }),
    );
    // The reducer assigns `pinned || undefined` so false becomes undefined.
    expect(next.voices[0].pinned).toBeUndefined();
  });

  it('is a no-op for an unknown voiceId', () => {
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate({ voices: [voice('v1')] }, nextVoicesStamp()),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.setPinned({ voiceId: 'missing', pinned: true }),
    );
    expect(next.voices).toEqual(start.voices);
  });

  it("matches by familyKey, not the bare id, so pinning one book's voice never bleeds onto an unrelated book's same-id voice", () => {
    /* Two unrelated books' voiceId-less narrators share bare id 'narrator'
       but get distinct familyKey values from the server (book-scoped). */
    const alpha = voice('narrator', { familyKey: 'book-alpha::narrator', bookId: 'book-alpha' });
    const beta = voice('narrator', { familyKey: 'book-beta::narrator', bookId: 'book-beta' });
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate({ voices: [alpha, beta] }, nextVoicesStamp()),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.setPinned({ voiceId: 'book-alpha::narrator', pinned: true }),
    );
    const alphaAfter = next.voices.find((v) => v.bookId === 'book-alpha')!;
    const betaAfter = next.voices.find((v) => v.bookId === 'book-beta')!;
    expect(alphaAfter.pinned).toBe(true);
    expect(betaAfter.pinned).toBeUndefined();
  });
});

describe('voicesSlice — markSampled', () => {
  it('sets sampled=true on the matching voice and leaves others untouched', () => {
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate({ voices: [voice('v1'), voice('v2')] }, nextVoicesStamp()),
    );
    const next = voicesSlice.reducer(start, voicesActions.markSampled({ voiceId: 'v1' }));
    expect(next.voices.find((v) => v.id === 'v1')!.sampled).toBe(true);
    expect(next.voices.find((v) => v.id === 'v2')!.sampled).toBeUndefined();
  });

  it('is a no-op for an unknown voiceId', () => {
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate({ voices: [voice('v1')] }, nextVoicesStamp()),
    );
    const next = voicesSlice.reducer(start, voicesActions.markSampled({ voiceId: 'missing' }));
    expect(next.voices).toEqual(start.voices);
  });
});

describe('voicesSlice — setOverride', () => {
  it('writes the override into overrideTtsVoices[engine] and projects it onto the legacy field', () => {
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate({ voices: [voice('v_brann'), voice('v_other')] }, nextVoicesStamp()),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.setOverride({
        voiceId: 'v_brann',
        override: { engine: 'coqui', name: 'Asya Anara' },
      }),
    );
    const brann = next.voices.find((v) => v.id === 'v_brann')!;
    expect(brann.overrideTtsVoices).toEqual({ coqui: { name: 'Asya Anara' } });
    /* Legacy field still reflects the active engine's slot for callers
       that haven't migrated yet. */
    expect(brann.overrideTtsVoice).toEqual({ engine: 'coqui', name: 'Asya Anara' });
    /* Unrelated voice is untouched. */
    expect(next.voices.find((v) => v.id === 'v_other')!.overrideTtsVoices).toBeUndefined();
  });

  it('preserves an existing engine slot when setting a different engine', () => {
    /* The whole point of pluralization — Coqui and Kokoro slots must
       coexist so engine switches don't force a re-cast. */
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate(
        {
          voices: [voice('v_brann', { overrideTtsVoices: { kokoro: { name: 'am_onyx' } } })],
        },
        nextVoicesStamp(),
      ),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.setOverride({
        voiceId: 'v_brann',
        override: { engine: 'coqui', name: 'Asya Anara' },
      }),
    );
    expect(next.voices[0].overrideTtsVoices).toEqual({
      coqui: { name: 'Asya Anara' },
      kokoro: { name: 'am_onyx' },
    });
  });

  it('clears EVERY engine slot when given null', () => {
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate(
        {
          voices: [
            voice('v_brann', {
              overrideTtsVoices: { coqui: { name: 'Asya Anara' }, kokoro: { name: 'am_onyx' } },
            }),
          ],
        },
        nextVoicesStamp(),
      ),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.setOverride({ voiceId: 'v_brann', override: null }),
    );
    expect(next.voices[0].overrideTtsVoices).toBeNull();
    expect(next.voices[0].overrideTtsVoice).toBeNull();
  });

  it('is a no-op for an unknown voiceId', () => {
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate({ voices: [voice('v1')] }, nextVoicesStamp()),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.setOverride({
        voiceId: 'missing',
        override: { engine: 'coqui', name: 'X' },
      }),
    );
    expect(next.voices).toEqual(start.voices);
  });

  it('preserves libraryUuid/provenance on the touched slot when the existing slot is CLONED (fs-38 Wave 3c Task 4)', () => {
    /* Mirrors the server-side spread at voices.ts:857-874 — setting a new
       name for an engine must not drop the slot's other fields when the
       existing slot is a consented clone, or the marker gets erased out
       from under the resolver. */
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate(
        {
          voices: [
            voice('v_brann', {
              overrideTtsVoices: {
                qwen: { name: 'brann-old', libraryUuid: 'lib-1', provenance: 'cloned' },
              },
            }),
          ],
        },
        nextVoicesStamp(),
      ),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.setOverride({
        voiceId: 'v_brann',
        override: { engine: 'qwen', name: 'brann-new' },
      }),
    );
    expect(next.voices[0].overrideTtsVoices).toEqual({
      qwen: { name: 'brann-new', libraryUuid: 'lib-1', provenance: 'cloned' },
    });
  });

  it('drops libraryUuid/provenance on the touched slot when the existing slot is DESIGNED, not cloned (fs-38 Wave 3c Gate 2 C-1 fix)', () => {
    /* The server's applyOverrideToCastFiles only preserves libraryUuid/
       provenance when the existing slot's provenance is already 'cloned'
       (hasClonedProvenance) — a designed (or otherwise non-cloned) slot has
       both deleted so an explicit catalogue pick doesn't keep resolving to
       the stale library voice. A client mirror that always preserved these
       fields would resolve/sample the OLD library voice (xtts-lib-1)
       immediately after the pick while the server renders the user's new
       choice. */
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate(
        {
          voices: [
            voice('v_brann', {
              overrideTtsVoices: {
                qwen: { name: 'brann-old', libraryUuid: 'lib-1', provenance: 'designed' },
              },
            }),
          ],
        },
        nextVoicesStamp(),
      ),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.setOverride({
        voiceId: 'v_brann',
        override: { engine: 'qwen', name: 'brann-new' },
      }),
    );
    expect(next.voices[0].overrideTtsVoices).toEqual({ qwen: { name: 'brann-new' } });
  });
});

describe('voicesSlice — restoreOverride', () => {
  it('writes the given slot verbatim, including libraryUuid/provenance (fs-38 Wave 3c Task 26 carry-forward)', () => {
    /* Simulates the profile drawer's 409 revert after an optimistic full
       clear (setOverride(null)): the prior slot must come back exactly as
       it was, not reconstructed from just its name. */
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate(
        {
          voices: [voice('v_brann', { overrideTtsVoices: null })],
        },
        nextVoicesStamp(),
      ),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.restoreOverride({
        voiceId: 'v_brann',
        engine: 'coqui',
        slot: { name: 'Asya Anara', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
      }),
    );
    expect(next.voices[0].overrideTtsVoices).toEqual({
      coqui: { name: 'Asya Anara', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
    });
  });

  it('preserves an untouched engine slot when restoring a different engine', () => {
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate(
        {
          voices: [voice('v_brann', { overrideTtsVoices: { kokoro: { name: 'am_onyx' } } })],
        },
        nextVoicesStamp(),
      ),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.restoreOverride({
        voiceId: 'v_brann',
        engine: 'coqui',
        slot: { name: 'Asya Anara', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
      }),
    );
    expect(next.voices[0].overrideTtsVoices).toEqual({
      kokoro: { name: 'am_onyx' },
      coqui: { name: 'Asya Anara', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
    });
  });

  it('is a no-op for an unknown voiceId', () => {
    const start = voicesSlice.reducer(
      undefined,
      voicesActions.hydrate({ voices: [voice('v1')] }, nextVoicesStamp()),
    );
    const next = voicesSlice.reducer(
      start,
      voicesActions.restoreOverride({
        voiceId: 'missing',
        engine: 'coqui',
        slot: { name: 'X' },
      }),
    );
    expect(next.voices).toEqual(start.voices);
  });
});

describe('voicesSlice — hydrateBaseVoices', () => {
  it('replaces baseVoices and marks the catalog loaded', () => {
    const next = voicesSlice.reducer(
      undefined,
      voicesActions.hydrateBaseVoices([
        { engine: 'coqui', name: 'Asya Anara' },
        { engine: 'gemini', name: 'Charon' },
      ]),
    );
    expect(next.baseVoicesLoaded).toBe(true);
    expect(next.baseVoices.map((v) => v.name)).toEqual(['Asya Anara', 'Charon']);
  });

  it('a subsequent re-hydrate replaces the catalog', () => {
    let s = voicesSlice.reducer(
      undefined,
      voicesActions.hydrateBaseVoices([{ engine: 'coqui', name: 'A' }]),
    );
    s = voicesSlice.reducer(s, voicesActions.hydrateBaseVoices([{ engine: 'gemini', name: 'B' }]));
    expect(s.baseVoices.map((v) => v.name)).toEqual(['B']);
  });
});

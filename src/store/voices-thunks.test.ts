// Pairs with docs/features/archive/22-voice-library.md

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';

const { apiMock } = vi.hoisted(() => ({ apiMock: { setVoicePin: vi.fn() } }));
vi.mock('../lib/api', () => ({ api: apiMock }));

import { voicesSlice, voicesActions } from './voices-slice';
import { nextVoicesStamp } from './voices-stamp';
import { setVoicePinned } from './voices-thunks';
import type { Voice } from '../lib/types';

const voice = (overrides: Partial<Voice> = {}): Voice => ({
  id: 'v1',
  character: 'v1',
  bookTitle: '',
  bookId: '',
  attributes: [],
  gradient: ['#000', '#fff'],
  usedIn: 1,
  source: 'library',
  ttsVoice: { provider: 'coqui', name: 'v1', description: '' },
  ...overrides,
});

interface Deferred {
  resolve: () => void;
  reject: (err: Error) => void;
}
/* One deferred per `setVoicePin` call, in call order. */
let puts: Deferred[] = [];

beforeEach(() => {
  puts = [];
  apiMock.setVoicePin.mockReset();
  apiMock.setVoicePin.mockImplementation(
    () =>
      new Promise<void>((resolve, reject) => {
        puts.push({ resolve: () => resolve(), reject });
      }),
  );
});
afterEach(() => vi.restoreAllMocks());

type TestDispatch = (action: unknown) => Promise<void>;
function makeStore(initial: Voice) {
  const store = configureStore({ reducer: { voices: voicesSlice.reducer } });
  store.dispatch(voicesActions.hydrate({ voices: [initial] }, nextVoicesStamp()));
  return store as unknown as { getState: typeof store.getState; dispatch: TestDispatch };
}
type Store = ReturnType<typeof makeStore>;
const pinned = (s: Store) => s.getState().voices.voices.find((v) => v.id === 'v1')?.pinned;
const pending = (s: Store) => s.getState().voices.pendingPins;
const hydrate = (s: Store, payload: Voice, issuedAt: number) =>
  void s.dispatch(voicesActions.hydrate({ voices: [{ ...payload }] }, issuedAt));

describe('setVoicePinned (#5269)', () => {
  it('keeps a pin through late hydrates until one issued after the PUT settled', async () => {
    const stale = voice();
    const store = makeStore(stale);
    const issuedBefore = nextVoicesStamp(); // the stale GET is issued
    const done = store.dispatch(setVoicePinned('v1', true)); // PUT held

    expect(apiMock.setVoicePin).toHaveBeenCalledWith('v1', true);
    expect(pinned(store)).toBe(true);
    expect(pending(store).v1).toBeDefined();
    // (a) the GET is answered while the PUT is unacknowledged
    hydrate(store, stale, issuedBefore);
    expect(pinned(store)).toBe(true);

    puts[0].resolve();
    await done;

    // (b) the closed window: answered after the settle
    expect(pending(store).v1.settledAt).toEqual(expect.any(Number));
    hydrate(store, stale, issuedBefore);
    expect(pinned(store)).toBe(true);

    const issuedAfter = nextVoicesStamp();
    hydrate(store, stale, issuedAfter);
    expect(pinned(store)).toBeUndefined();
    expect(pending(store)).toEqual({});
  });

  it('keeps an unpin through late hydrates the same way', async () => {
    const stale = voice({ pinned: true });
    const store = makeStore(stale);
    const issuedBefore = nextVoicesStamp();
    const done = store.dispatch(setVoicePinned('v1', false));

    expect(pinned(store)).toBeUndefined();
    hydrate(store, stale, issuedBefore);
    expect(pinned(store)).toBeUndefined();

    puts[0].resolve();
    await done;
    hydrate(store, stale, issuedBefore);
    expect(pinned(store)).toBeUndefined();

    hydrate(store, stale, nextVoicesStamp());
    expect(pinned(store)).toBe(true);
    expect(pending(store)).toEqual({});
  });

  it('overlays a GET issued while the PUT was in flight and answered after it settled', async () => {
    const stale = voice();
    const store = makeStore(stale);
    const done = store.dispatch(setVoicePinned('v1', true));
    const issuedInFlight = nextVoicesStamp();

    puts[0].resolve();
    await done;

    expect(pending(store).v1.settledAt).toBeGreaterThan(issuedInFlight);
    hydrate(store, stale, issuedInFlight);
    expect(pinned(store)).toBe(true);
  });

  it('reverts and releases on a failed PUT without rejecting', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = makeStore(voice());
    const done = store.dispatch(setVoicePinned('v1', true));
    expect(pinned(store)).toBe(true);

    puts[0].reject(new Error('nope'));
    await expect(done).resolves.toBeUndefined();

    expect(pinned(store)).toBeUndefined();
    expect(pending(store)).toEqual({});
    expect(errorSpy).toHaveBeenCalledWith('[voices] pin failed', expect.any(Error));
  });

  it('does not let a stale failure undo a newer pin request', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stale = voice({ pinned: true });
    const store = makeStore(voice());
    const issuedBefore = nextVoicesStamp();
    const first = store.dispatch(setVoicePinned('v1', true)); // PUT 1 held
    const second = store.dispatch(setVoicePinned('v1', false)); // PUT 2 held
    const secondSeq = pending(store).v1.seq;

    puts[0].reject(new Error('nope'));
    await first;
    expect(pinned(store)).toBeUndefined();
    expect(pending(store).v1.seq).toBe(secondSeq);

    puts[1].resolve();
    await second;
    expect(pending(store).v1.settledAt).toEqual(expect.any(Number));
    hydrate(store, stale, issuedBefore);
    expect(pinned(store)).toBeUndefined();
  });

  /* With only two opposite requests the older one's revert value equals the
     newer one's target, so this needs a third: reverting request 1 would
     unpin while request 3 wants the voice pinned. */
  it('does not revert a stale failure over a newer request for the same value', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = makeStore(voice());
    const first = store.dispatch(setVoicePinned('v1', true));
    void store.dispatch(setVoicePinned('v1', false));
    void store.dispatch(setVoicePinned('v1', true));

    puts[0].reject(new Error('nope'));
    await first;

    expect(pinned(store)).toBe(true);
    expect(pending(store).v1.pinned).toBe(true);
  });

  it('keeps the older request pin when the newer request fails while the older PUT is unacknowledged', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stale = voice();
    const store = makeStore(stale);
    const issuedBefore = nextVoicesStamp();
    const first = store.dispatch(setVoicePinned('v1', true)); // PUT 1 held
    const second = store.dispatch(setVoicePinned('v1', false)); // PUT 2 held

    puts[1].reject(new Error('nope'));
    await second;
    expect(pinned(store)).toBe(true);
    hydrate(store, stale, issuedBefore);
    expect(pinned(store)).toBe(true);

    puts[0].resolve();
    await first;
    expect(pending(store).v1.settledAt).toEqual(expect.any(Number));
    hydrate(store, stale, issuedBefore);
    expect(pinned(store)).toBe(true);
    hydrate(store, stale, nextVoicesStamp());
    expect(pinned(store)).toBeUndefined();
    expect(pending(store)).toEqual({});
  });

  it('keeps the settled older pin when the newer request fails afterwards', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stale = voice();
    const store = makeStore(stale);
    const issuedBefore = nextVoicesStamp();
    const first = store.dispatch(setVoicePinned('v1', true));
    puts[0].resolve();
    await first;
    const second = store.dispatch(setVoicePinned('v1', false));
    puts[1].reject(new Error('nope'));
    await second;

    expect(pinned(store)).toBe(true);
    hydrate(store, stale, issuedBefore);
    expect(pinned(store)).toBe(true);
    hydrate(store, stale, nextVoicesStamp());
    expect(pinned(store)).toBeUndefined();
    expect(pending(store)).toEqual({});
  });

  it('lets a hydrate issued after everything settled clear an entry restored after the older settle was ignored', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const serverPinned = voice({ pinned: true });
    const store = makeStore(serverPinned);
    const a = store.dispatch(setVoicePinned('v1', false)); // A held
    const b = store.dispatch(setVoicePinned('v1', true)); // B held, owns the entry
    puts[0].resolve(); // A settles while B owns the entry: pinSettled ignores it
    await a;
    puts[1].reject(new Error('nope'));
    await b;

    expect(pinned(store)).toBeUndefined();
    hydrate(store, serverPinned, nextVoicesStamp());
    expect(pinned(store)).toBe(true);
    expect(pending(store)).toEqual({});
  });

  it('walks past a failed middle request to the settled entry when the newest also fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = makeStore(voice());
    const a = store.dispatch(setVoicePinned('v1', true));
    puts[0].resolve(); // server now holds the pin
    await a;
    const b = store.dispatch(setVoicePinned('v1', false)); // B held
    const c = store.dispatch(setVoicePinned('v1', true)); // C held
    puts[1].reject(new Error('nope')); // B is not the latest
    await b;
    puts[2].reject(new Error('nope'));
    await c;

    expect(pinned(store)).toBe(true);
    hydrate(store, voice(), nextVoicesStamp());
    expect(pinned(store)).toBeUndefined();
    expect(pending(store)).toEqual({});
  });

  it('drops the entry when both the older and the newer request fail', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = makeStore(voice());
    const first = store.dispatch(setVoicePinned('v1', true));
    const second = store.dispatch(setVoicePinned('v1', false));
    puts[0].reject(new Error('nope'));
    await first;
    puts[1].reject(new Error('nope'));
    await second;

    expect(pending(store)).toEqual({});
  });

  it('does not let a stale success release a newer pin request', async () => {
    const store = makeStore(voice());
    const first = store.dispatch(setVoicePinned('v1', true));
    void store.dispatch(setVoicePinned('v1', false));
    const secondSeq = pending(store).v1.seq;

    puts[0].resolve();
    await first;

    expect(pending(store).v1.seq).toBe(secondSeq);
    expect(pending(store).v1.settledAt).toBeUndefined();
  });
});

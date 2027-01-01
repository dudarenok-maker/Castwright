/* #7025: a closed profile stays closed, and the address and the stage keep
   following each other. The app's own hash router, Layout (stage -> address)
   and routes (address -> stage), with the two cast views stood in. */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, cleanup } from '@testing-library/react';
import { Provider } from 'react-redux';

/* One-shot action, run in the gap between the next commit of an open profile
   and that commit's passive effects: where a click can land. */
const gap = vi.hoisted(() => ({
  fire: null as null | (() => void),
  held: null as null | Promise<void>,
  /* Which addresses `held` holds back. */
  holds: (address: string) => address.includes('profile='),
  suspended: 0,
  /* One-shot, run half-way through a slow render of an open profile. */
  midRender: null as null | (() => void),
}));

vi.mock('../lib/api', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../lib/api')>();
  const bookState = (bookId: string) => ({
    state: {
      bookId,
      manuscriptId: `mns_${bookId}`,
      title: `Book ${bookId}`,
      author: 'Della Renwick',
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#3C194F', '#0F0E0D'],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    cast: { characters: [{ id: 'eliza', name: 'Eliza', role: '', color: 'narrator' }] },
    manuscript: { wordCount: 0, format: 'plaintext' },
    manuscriptEdits: null,
    revisions: null,
    completedSlugs: [],
    chapterCharacters: {},
    changeLog: null,
  });
  const answers: Record<string, (arg: string) => unknown> = {
    getBookState: bookState,
    getLibrary: () => ({ authors: [] }),
    getVoices: () => ({ voices: [], dropped: [] }),
    getBaseVoices: () => ({ voices: [] }),
    getSetupReadiness: () => ({
      ready: true,
      completedAt: '2026-01-01T00:00:00Z',
      blockers: Object.fromEntries(
        ['sidecar', 'ffmpeg', 'tts', 'analyzer'].map((k) => [
          k,
          { status: 'pass', cause: 'pass', message: '', remediation: '' },
        ]),
      ),
      info: { gpu: '' },
    }),
  };
  /* Every other call never answers: nothing here depends on one. */
  const api = new Proxy(
    {},
    {
      get: (_t, name: string) => (arg: string) =>
        name in answers ? Promise.resolve(answers[name](arg)) : new Promise(() => {}),
    },
  );
  return { ...mod, api };
});
vi.mock('./prefetch', () => ({
  importGenerationView: () => Promise.resolve({}),
  importUploadView: () => Promise.resolve({}),
}));
vi.mock('../modals/profile-drawer', () => ({ ProfileDrawer: () => null }));

async function standIn(testId: string) {
  const { useLocation } = await import('react-router');
  const { useLayoutEffect, useRef } = await import('react');
  /* Slow enough, as 12 parts, for React to yield between them. */
  function Part({ i }: { i: number }) {
    const end = performance.now() + 8;
    while (performance.now() < end);
    if (i === 6 && gap.midRender) {
      const fire = gap.midRender;
      gap.midRender = null;
      setTimeout(fire, 0);
    }
    return null;
  }
  return function StandIn() {
    const { pathname, search } = useLocation();
    if (gap.held && gap.holds(pathname + search)) {
      gap.suspended += 1;
      throw gap.held;
    }
    useLayoutEffect(() => {
      if (gap.fire && search.includes('profile=')) {
        const fire = gap.fire;
        gap.fire = null;
        queueMicrotask(fire);
      }
    }, [search]);
    const slow = useRef(false);
    slow.current ||= gap.midRender !== null && search.includes('profile=');
    return (
      <div data-testid={testId}>
        {slow.current && Array.from({ length: 12 }, (_, i) => <Part key={i} i={i} />)}
      </div>
    );
  };
}
vi.mock('../views/cast', async () => ({ CastView: await standIn('cast-view') }));
vi.mock('../views/confirm-cast', async () => ({
  ConfirmCastView: await standIn('confirm-view'),
}));
vi.mock('../views/manuscript', async () => ({ ManuscriptView: await standIn('manuscript-view') }));
vi.mock('../views/listen', async () => ({ ListenView: await standIn('listen-view') }));
vi.mock('../views/voices', async () => ({ LibraryView: await standIn('voices-view') }));
vi.mock('../views/help', async () => ({ HelpView: await standIn('help-view') }));
vi.mock('../views/book-library', async () => ({
  BookLibraryView: await standIn('library-view'),
}));

import { store } from '../store';
import { uiActions } from '../store/ui-slice';
import { voicesActions } from '../store/voices-slice';

const stage = () =>
  store.getState().ui.stage as {
    kind: string;
    view?: string;
    currentChapterId?: number | null;
    openProfileId?: string | null;
  };
const actEnv = globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean };
/* A plain link: like a typed address it has no key of its own, which
   `router.navigate()` would give it. */
function follow(hash: string) {
  const link = document.createElement('a');
  link.href = hash;
  document.body.append(link);
  link.click();
  link.remove();
}
const settle = () => new Promise((r) => setTimeout(r, 300));

/* The router reads the address when './index' is first imported. */
window.location.hash = '#/books/b1/cast?profile=eliza';

async function mount(testId: string) {
  const { router } = await import('./index');
  const { RouterProvider } = await import('react-router/dom');
  render(
    <Provider store={store}>
      <RouterProvider router={router} />
    </Provider>,
  );
  await screen.findByTestId(testId, undefined, { timeout: 30_000 });
  return router;
}

async function go(to: string | number) {
  const { router } = await import('./index');
  await act(async () => {
    /* One branch per overload of navigate. */
    await (typeof to === 'number' ? router.navigate(to) : router.navigate(to));
  });
}

async function expectAt(hash: string, part: Partial<ReturnType<typeof stage>>) {
  await waitFor(() => {
    expect(stage()).toMatchObject(part);
    expect(window.location.hash).toBe(hash);
  });
}

/* Holds back any render of an address with `?profile=`, as a view whose code
   is still loading does. The release lets React retry on its own scheduler. */
function holdView() {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  gap.held = held;
  return () => {
    actEnv.IS_REACT_ACT_ENVIRONMENT = false;
    gap.held = null;
    release();
    return held;
  };
}

/* A reload: a fresh tree whose very first render of the view is held back. */
async function reloadHeld() {
  cleanup();
  const release = holdView();
  const { router } = await import('./index');
  const { RouterProvider } = await import('react-router/dom');
  /* A real reload makes a new router. This one keeps its location, which the
     hook has already handled, so give it a new one for the same address. */
  await router.navigate(window.location.hash.slice(1), { replace: true });
  render(
    <Provider store={store}>
      <RouterProvider router={router} />
    </Provider>,
  );
  await waitFor(() => expect(gap.suspended).toBeGreaterThan(0));
  return release;
}

describe('the address and the stage (#7025)', () => {
  const holdsProfiles = gap.holds;
  beforeEach(() => {
    gap.holds = holdsProfiles;
    gap.fire = null;
    gap.held = null;
    gap.suspended = 0;
    gap.midRender = null;
  });
  afterEach(() => {
    actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  });

  /* First: this one is the cold load of the address set above. */
  it('opens the profile named by the address on first load, not the library', async () => {
    await mount('cast-view');
    await expectAt('#/books/b1/cast?profile=eliza', {
      kind: 'ready',
      view: 'cast',
      openProfileId: 'eliza',
    });
  }, 120_000);

  describe.each([
    { page: 'ready', path: '/books/b1/cast', testId: 'cast-view' },
    { page: 'confirm', path: '/books/b1/confirm', testId: 'confirm-view' },
  ])('on the $page page', ({ page, path, testId }) => {
    async function start(query = '') {
      await go(path + query);
      await mount(testId);
      await expectAt(`#${path}${query}`, { kind: page });
    }
    const open = () => store.dispatch(uiActions.setOpenProfileId('eliza'));
    const close = () => store.dispatch(uiActions.setOpenProfileId(null));

    it('opens the profile named by a link', async () => {
      await start('?profile=eliza');
      await expectAt(`#${path}?profile=eliza`, { openProfileId: 'eliza' });
    });

    it('keeps a profile closed that was closed right after its opening rendered', async () => {
      await start();
      /* React's own scheduler: `act` would run the effects before the close. */
      actEnv.IS_REACT_ACT_ENVIRONMENT = false;
      let closed = false;
      gap.fire = () => {
        close();
        closed = true;
      };
      open();
      await settle();
      expect(closed).toBe(true);
      expect(stage().openProfileId).toBeNull();
      expect(window.location.hash).toBe(`#${path}`);
    });

    it('keeps a profile closed that was closed while its opening was still rendering', async () => {
      await start();
      let release = () => {};
      gap.held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await act(async () => {
        open();
      });
      await waitFor(() => expect(gap.suspended).toBeGreaterThan(0));
      await act(async () => {
        close();
      });
      const held = gap.held;
      gap.held = null;
      await act(async () => {
        release();
        await held;
      });
      await expectAt(`#${path}`, { openProfileId: null });
    });

    it('ends open after a close and an immediate reopen', async () => {
      await start('?profile=eliza');
      actEnv.IS_REACT_ACT_ENVIRONMENT = false;
      close();
      open();
      await settle();
      expect(stage().openProfileId).toBe('eliza');
      expect(window.location.hash).toBe(`#${path}?profile=eliza`);
    });

    it('keeps a profile closed whose close also rendered the page again', async () => {
      await start('?profile=eliza');
      await expectAt(`#${path}?profile=eliza`, { openProfileId: 'eliza' });
      actEnv.IS_REACT_ACT_ENVIRONMENT = false;
      close();
      /* The confirm route reads the voices, so this renders it again with the old address. */
      store.dispatch(voicesActions.hydrate({ voices: [] }, 0));
      await settle();
      expect(stage().openProfileId).toBeNull();
      expect(window.location.hash).toBe(`#${path}`);
    });

    it('opens again when the same link is followed after a close', async () => {
      await start('?profile=eliza');
      await act(async () => {
        close();
      });
      await expectAt(`#${path}`, { openProfileId: null });
      await go(`${path}?profile=eliza`);
      await expectAt(`#${path}?profile=eliza`, { openProfileId: 'eliza' });
    });

    it('opens again when the same link is followed before the close has rendered', async () => {
      await start('?profile=eliza');
      const { router } = await import('./index');
      actEnv.IS_REACT_ACT_ENVIRONMENT = false;
      close();
      await Promise.resolve();
      await router.navigate(`${path}?profile=eliza`);
      await settle();
      expect(stage().openProfileId).toBe('eliza');
      expect(window.location.hash).toBe(`#${path}?profile=eliza`);
    });

    it('follows Back, Forward and a typed address', async () => {
      await start();
      await go(`${path}?profile=eliza`);
      await expectAt(`#${path}?profile=eliza`, { openProfileId: 'eliza' });
      await go(path);
      await expectAt(`#${path}`, { openProfileId: null });
      await go(-1);
      await expectAt(`#${path}?profile=eliza`, { openProfileId: 'eliza' });
      await go(1);
      await expectAt(`#${path}`, { openProfileId: null });
      await act(async () => {
        window.location.hash = `#${path}?profile=eliza`;
      });
      await expectAt(`#${path}?profile=eliza`, { openProfileId: 'eliza' });
    });
  });

  it('ends on the last of two quick view changes', async () => {
    await go('/books/b1/cast');
    await mount('cast-view');
    await expectAt('#/books/b1/cast', { kind: 'ready', view: 'cast' });
    actEnv.IS_REACT_ACT_ENVIRONMENT = false;
    store.dispatch(uiActions.changeView('manuscript'));
    store.dispatch(uiActions.changeView('listen'));
    await settle();
    expect(stage().view).toBe('listen');
    expect(window.location.hash).toBe('#/books/b1/listen');
  });

  it('ends on the last of two quick chapter changes', async () => {
    await go('/books/b1/cast');
    await mount('cast-view');
    await expectAt('#/books/b1/cast', { kind: 'ready', view: 'cast' });
    actEnv.IS_REACT_ACT_ENVIRONMENT = false;
    store.dispatch(uiActions.setCurrentChapterId(2));
    store.dispatch(uiActions.setCurrentChapterId(3));
    await settle();
    expect(stage().currentChapterId).toBe(3);
    expect(window.location.hash).toBe('#/books/b1/cast?chapter=3');
  });

  it.each([
    { what: 'its profile was closed', act: () => uiActions.setOpenProfileId(null), hash: '#/books/b2/cast' },
    {
      what: 'another view was picked',
      act: () => uiActions.changeView('listen'),
      hash: '#/books/b2/listen?profile=eliza',
    },
  ])('leaves the stage alone when the page code arrives after $what', async ({ act: pick, hash }) => {
    await go('/books/b1/cast');
    await mount('cast-view');
    const release = holdView();
    await go('/books/b2/cast?profile=eliza'); // not the loaded book: its view loads after the first commit
    await waitFor(() => expect(gap.suspended).toBeGreaterThan(0));
    await waitFor(() => expect(stage().openProfileId).toBe('eliza'));
    await release();
    store.dispatch(pick());
    await settle();
    expect(window.location.hash).toBe(hash);
    expect(stage()).toMatchObject(
      hash.includes('listen') ? { view: 'listen' } : { view: 'cast', openProfileId: null },
    );
  }, 60_000);

  it('keeps a profile closed that was closed while a reload was still loading the view', async () => {
    await go('/books/b1/cast?profile=eliza');
    await mount('cast-view');
    await expectAt('#/books/b1/cast?profile=eliza', { openProfileId: 'eliza' });
    const release = await reloadHeld();
    await release();
    store.dispatch(uiActions.setOpenProfileId(null));
    await settle();
    expect(stage().openProfileId).toBeNull();
    expect(window.location.hash).toBe('#/books/b1/cast');
  }, 60_000);

  it('follows an address that arrives while the one before it is still rendering', async () => {
    await go('/books/b1/cast');
    await mount('cast-view');
    await expectAt('#/books/b1/cast', { kind: 'ready', view: 'cast', openProfileId: null });
    const { router } = await import('./index');
    actEnv.IS_REACT_ACT_ENVIRONMENT = false;
    gap.midRender = () => void router.navigate('/books/b1/listen');
    await router.navigate('/books/b1/cast?profile=eliza');
    await settle();
    await settle();
    expect(gap.midRender).toBeNull();
    expect(stage()).toMatchObject({ view: 'listen', openProfileId: null });
    expect(window.location.hash).toBe('#/books/b1/listen');
  }, 60_000);

  it('keeps a click on a page that a link has just shown', async () => {
    await go('/books/b1/cast');
    await mount('cast-view');
    await go('/voices');
    await expectAt('#/voices', { kind: 'voices' });
    actEnv.IS_REACT_ACT_ENVIRONMENT = false;
    gap.fire = () => store.dispatch(uiActions.changeView('manuscript'));
    const { router } = await import('./index');
    await router.navigate('/books/b1/cast?profile=eliza');
    await settle();
    expect(gap.fire).toBeNull();
    expect(stage()).toMatchObject({ kind: 'ready', view: 'manuscript' });
  }, 60_000);

  /* #7074: the page left is still on screen when its address returns. */
  it.each([
    {
      what: 'Help, the library, Help again',
      hash: '#/help',
      away: [() => store.dispatch(uiActions.goHome())],
      back: () => follow('#/help'),
      at: { kind: 'help' },
    },
    {
      what: 'a typed Cast address, a slow link, the Listen tab, Back',
      hash: '#/books/b1/cast',
      away: [
        () => follow('#/books/b1/manuscript'),
        () => store.dispatch(uiActions.changeView('listen')),
      ],
      back: () => window.history.back(),
      at: { kind: 'ready', view: 'cast' },
    },
    {
      what: 'a profile link, a close, the same link',
      hash: '#/books/b1/cast?profile=eliza',
      away: [() => store.dispatch(uiActions.setOpenProfileId(null))],
      back: () => follow('#/books/b1/cast?profile=eliza'),
      at: { kind: 'ready', view: 'cast', openProfileId: 'eliza' },
    },
  ])('follows an address that returns before its page was left: $what', async ({ hash, away, back, at }) => {
    await go('/voices');
    await mount('voices-view');
    await expectAt('#/voices', { kind: 'voices' });
    await act(async () => {
      window.location.hash = hash;
    });
    await expectAt(hash, at);
    const release = holdView();
    gap.holds = (address) => `#${address}` !== hash;
    actEnv.IS_REACT_ACT_ENVIRONMENT = false;
    for (const step of away) {
      step();
      await settle();
    }
    expect(gap.suspended).toBeGreaterThan(0);
    expect(stage()).not.toMatchObject(at);
    back();
    await settle();
    await release();
    await settle();
    expect(window.location.hash).toBe(hash);
    expect(stage()).toMatchObject(at);
  }, 60_000);
});

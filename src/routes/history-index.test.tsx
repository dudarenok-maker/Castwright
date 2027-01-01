import { expect, it } from 'vitest';
import { router } from './index';

/* #7083 — the app's router is wired to lib/history-index.ts. */
it('counts a typed address on from an entry the router pushed', async () => {
  const before = window.history.state.idx;
  await router.navigate('/about');
  await router.navigate('/stats');
  expect(window.history.state.idx).toBe(before + 2);

  window.history.pushState(null, '', '#/help');
  window.dispatchEvent(new PopStateEvent('popstate'));
  expect(window.history.state.idx).toBe(before + 3);
});

/* #433 — the setup page bounds each readiness read, so the real path must hand
   the signal to fetch. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api.getSetupReadiness — abort signal (#433)', () => {
  it('passes the signal through to fetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const ctrl = new AbortController();

    await api.getSetupReadiness(ctrl.signal);

    expect(fetchMock).toHaveBeenCalledWith('/api/setup/readiness', { signal: ctrl.signal });
  });
});

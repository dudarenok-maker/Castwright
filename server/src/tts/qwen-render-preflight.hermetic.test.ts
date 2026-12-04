import { describe, it, expect, vi, afterEach } from 'vitest';

/* #4995 hermeticity guard. The Qwen render pre-flight reads the live sidecar's /health from the render
   seam, so any route test that renders with Qwen would reach 127.0.0.1:9000 unless the pre-flight is
   stubbed. test-setup.ts stubs it for the whole server suite; these tests fail if that stub is lost
   (and the control proves the guard can fail). */

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the default server test setup keeps the pre-flight off the network', () => {
  it('the pre-flight the route seam imports is a resolved no-op: no request leaves the process', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('real network reached'));
    const { preflightQwenLoad } = await import('./qwen-render-preflight.js');
    await expect(preflightQwenLoad('1.7b')).resolves.toBeUndefined();
    await expect(preflightQwenLoad('0.6b')).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('control: the REAL module does reach for /health on the sidecar url, so the test above can fail', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('refused'));
    const real = await vi.importActual<typeof import('./qwen-render-preflight.js')>(
      './qwen-render-preflight.js',
    );
    await real.preflightQwenLoad('1.7b', undefined, { warn: () => {} });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toMatch(/\/health$/);
  });
});

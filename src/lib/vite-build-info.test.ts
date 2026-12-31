import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ConfigEnv, UserConfig, UserConfigFnObject } from 'vite';
import config, { PINNED_BUILD_INFO, selectBuildInfo } from '../../vite.config';

/* #5968 — the mock-cover middleware must only exist in mock modes: a real
   `npm run dev` (VITE_USE_MOCKS=false) must never grow a /api/books/:id/cover
   handler that shadows the proxied server. */
describe('vite.config.ts plugin gating (#5968)', () => {
  const pluginNames = (mode: string): string[] => {
    const cfg = (config as UserConfigFnObject)({
      mode,
      command: 'serve',
      isSsrBuild: false,
      isPreview: false,
    } as ConfigEnv) as UserConfig;
    return (cfg.plugins ?? []).flat(Infinity as 1).map((p) => (p as { name?: string })?.name ?? '');
  };

  it('omits castwright-mock-cover in the real dev mode', () => {
    expect(pluginNames('development')).not.toContain('castwright-mock-cover');
  });

  it.each(['mock', 'e2e'])('includes castwright-mock-cover in %s mode', (mode) => {
    expect(pluginNames(mode)).toContain('castwright-mock-cover');
  });
});

/* #4566 — every Playwright run pins the stamp, and Vitest has no `define`, so
   this is the only test that the real build path (package.json →
   buildInfoRaw().version → __APP_VERSION__) carries package.json's version. */
describe('selectBuildInfo (vite.config.ts)', () => {
  const pkgVersion = (
    JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf8')) as {
      version: string;
    }
  ).version;

  it('unset knob: a real build carries package.json version', () => {
    expect(selectBuildInfo({}).version).toBe(pkgVersion);
  });

  it('VITE_PIN_BUILD_STAMP=1 returns the pinned stamp', () => {
    expect(selectBuildInfo({ VITE_PIN_BUILD_STAMP: '1' })).toEqual(PINNED_BUILD_INFO);
  });

  it('any other knob value is not a pin', () => {
    expect(selectBuildInfo({ VITE_PIN_BUILD_STAMP: '0' }).version).toBe(pkgVersion);
  });
});

/* #6565 — index.html preloads the `vendor` chunk, so a library the app only
   `await import()`s must not be swept into it by the node_modules catch-all. */
describe('vite.config.ts chunk groups (#6565)', () => {
  const chunkFor = (id: string): string | undefined => {
    const cfg = (config as UserConfigFnObject)({
      mode: 'production',
      command: 'build',
      isSsrBuild: false,
      isPreview: false,
    } as ConfigEnv) as UserConfig;
    const output = cfg.build?.rollupOptions?.output as {
      codeSplitting: { groups: { name: string; test: RegExp }[] };
    };
    return output.codeSplitting.groups.find((g) => g.test.test(id))?.name;
  };

  it('leaves html-to-image out of every group, so it stays behind its dynamic import', () => {
    expect(chunkFor('/repo/node_modules/html-to-image/es/index.js')).toBeUndefined();
  });

  it('still sends other packages to vendor', () => {
    expect(chunkFor('/repo/node_modules/qrcode/lib/browser.js')).toBe('vendor');
  });
});

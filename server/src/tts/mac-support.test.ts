/* #6562 — the Mac check. Every case passes its host values in, so the answers do
   not depend on the machine the suite runs on. */

import { describe, it, expect } from 'vitest';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { macRefusal, assertMacSupported } from '../../tts-sidecar/scripts/mac-support.mjs';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { planTorchPreinstall } from '../../tts-sidecar/scripts/install-torch.mjs';

const OLD_MACOS =
  "This Mac's macOS is older than version 14, which this release needs. " +
  'Update macOS, then try again. The voice engine was not changed.';
const INTEL_MAC =
  'This is an Intel Mac. This release needs a Mac with Apple Silicon (M1 or newer). ' +
  'The voice engine was not changed.';

const apple = (release: string) => ({
  platform: 'darwin',
  release,
  arch: 'arm64',
  cpu: 'Apple M2',
});
const intel = (release: string) => ({
  platform: 'darwin',
  release,
  arch: 'x64',
  cpu: 'Intel(R) Core(TM) i7-9750H CPU @ 2.60GHz',
});

describe('macRefusal', () => {
  it('refuses macOS 13 (Darwin 22.6.0) with the macOS sentence', () => {
    expect(macRefusal(apple('22.6.0'))).toBe(OLD_MACOS);
  });

  it.each(['23.0.0', '27.0.0'])('passes Darwin %s', (release) => {
    expect(macRefusal(apple(release))).toBeNull();
  });

  it('refuses an Intel Mac with the Intel sentence', () => {
    expect(macRefusal(intel('23.0.0'))).toBe(INTEL_MAC);
  });

  it('an Intel Mac on an old macOS gets the Intel sentence', () => {
    expect(macRefusal(intel('22.6.0'))).toBe(INTEL_MAC);
  });

  it('passes an x64 Node on Apple Silicon', () => {
    const host = { ...intel('23.0.0'), cpu: 'VirtualApple @ 2.50GHz processor' };
    expect(macRefusal(host)).toBeNull();
  });

  it.each(['', 'unknown'])('passes a release without a number (%j)', (release) => {
    expect(macRefusal(apple(release))).toBeNull();
  });

  it.each([
    ['win32', '10.0.26300'],
    ['linux', '6.8.0'],
  ])('passes %s', (platform, release) => {
    expect(macRefusal({ ...intel(release), platform })).toBeNull();
  });

  it('counts the real host as supported under vitest', () => {
    expect(macRefusal({ platform: 'darwin' })).toBeNull();
    expect(macRefusal()).toBeNull();
  });
});

describe('assertMacSupported', () => {
  it('throws the sentence', () => {
    expect(() => assertMacSupported(apple('22.6.0'))).toThrow(OLD_MACOS);
  });

  it('passes a supported Mac', () => {
    expect(() => assertMacSupported(apple('23.0.0'))).not.toThrow();
  });
});

describe('planTorchPreinstall on an unsupported Mac', () => {
  it.each(['apple', 'cpu', 'nvidia'])('refuses the %s profile', (profile) => {
    const probe = () => '621.47';
    expect(() =>
      planTorchPreinstall(profile, 'darwin', { probe, mac: apple('22.6.0') }),
    ).toThrow(OLD_MACOS);
  });
});

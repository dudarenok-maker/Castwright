/* #6703 — a knob may ship a different default on one platform. Qwen's batch width
   is 4 on macOS (its codec runs on the CPU there, and PyTorch's NNPACK conv1d path,
   chosen from 16 batch items up, is far slower) and 32 everywhere else. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../workspace/user-settings.js', () => ({
  readConfigOverrides: vi.fn(() => ({})),
  resolveUserSettingsPath: () => '/tmp/test-user-settings.json',
  USER_SETTINGS_PATH: '/tmp/test-user-settings.json',
  LEGACY_USER_SETTINGS_PATH: '/tmp/legacy-user-settings.json',
}));

import {
  configValue,
  resolveKnob,
  resolveKnobIgnoringOverride,
  envCleanupCandidateKeysFromFileContent,
} from './resolver.js';
import { getKnob } from './registry.js';
import { toKnobDescriptor } from './descriptors.js';
import { renderManagedBlock } from './env-example.js';
import * as us from '../workspace/user-settings.js';

const overrides = us.readConfigOverrides as ReturnType<typeof vi.fn>;

const KNOBS = [
  ['tts.batch.size', 'QWEN_BATCH_SIZE'],
  ['tts.batch.size17b', 'QWEN_BATCH_SIZE_17B'],
] as const;

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const setPlatform = (value: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { ...realPlatform, value });

beforeEach(() => {
  for (const [, env] of KNOBS) vi.stubEnv(env, '');
  overrides.mockReturnValue({});
});
afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  vi.unstubAllEnvs();
});

describe.each(KNOBS)('platform default of %s', (key, env) => {
  const knob = () => getKnob(key)!;

  it.each([
    ['darwin', 4],
    ['win32', 32],
    ['linux', 32],
  ] as const)('on %s resolves %i', (platform, expected) => {
    setPlatform(platform);
    expect(configValue<number>(key)).toBe(expected);
    expect(resolveKnob(knob()).source).toBe('default');
    expect(resolveKnobIgnoringOverride(knob())).toBe(expected);
    expect(toKnobDescriptor(knob()).default).toBe(expected);
  });

  it('an env value wins on darwin', () => {
    setPlatform('darwin');
    vi.stubEnv(env, '32');
    expect(configValue<number>(key)).toBe(32);
  });

  it('a Settings override wins on darwin', () => {
    setPlatform('darwin');
    overrides.mockReturnValue({ [key]: 16 });
    expect(configValue<number>(key)).toBe(16);
  });

  it('"Clean up" offers the platform default, and on a Mac the shipped 32 too', () => {
    const offered = (value: number) =>
      envCleanupCandidateKeysFromFileContent(`${env}=${value}\n`).includes(key);
    setPlatform('darwin');
    // v1.7.0-v1.14.0 shipped an active 32 in .env.example: a leftover, not a choice.
    expect(offered(32)).toBe(true);
    expect(offered(4)).toBe(true);
    expect(offered(8)).toBe(false);
    setPlatform('linux');
    expect(offered(32)).toBe(true);
    expect(offered(4)).toBe(false);
  });
});

describe('.env.example generation', () => {
  it('is the same on every platform', () => {
    setPlatform('linux');
    const onLinux = renderManagedBlock();
    setPlatform('darwin');
    expect(renderManagedBlock()).toBe(onLinux);
    expect(onLinux).toContain('# QWEN_BATCH_SIZE=32');
    expect(onLinux).toContain('# QWEN_BATCH_SIZE_17B=32');
  });
});

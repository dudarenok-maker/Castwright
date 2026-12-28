/* readKokoroCpuReason (#6170): why Kokoro has no GPU support, read from the runtime's files. */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readKokoroCpuReason, readShownKokoroCpuReason } from './kokoro-cpu-reason.js';
import { fakeOrtVenv } from './test-support/fake-ort-venv.js';

const venvs: string[] = [];
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const realArch = Object.getOwnPropertyDescriptor(process, 'arch')!;

function host(platform: string, arch: string): void {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
  Object.defineProperty(process, 'arch', { ...realArch, value: arch });
}

/** A fake runtime the reader sees through SIDECAR_VENV_DIR, with Kokoro's voice
 *  files installed. `stamp: null` = cut off part-way. */
function runtime(
  opts: Parameters<typeof fakeOrtVenv>[0] = { owner: 'plain' },
  stamp: string | null = 'nvidia',
): string {
  const dir = fakeOrtVenv(opts);
  venvs.push(dir);
  if (stamp !== null) {
    writeFileSync(join(dir, '.venv-stamp.json'), JSON.stringify({ profile: stamp }));
  }
  vi.stubEnv('SIDECAR_VENV_DIR', dir);
  // Any non-empty file counts as installed voice weights.
  writeFileSync(join(dir, 'kokoro.onnx'), 'x');
  vi.stubEnv('KOKORO_MODEL_PATH', join(dir, 'kokoro.onnx'));
  return dir;
}

beforeEach(() => {
  vi.stubEnv('ACCELERATOR', undefined);
  vi.stubEnv('KOKORO_DEVICE', undefined);
  vi.stubEnv('KOKORO_VOICES_PATH', join(tmpdir(), 'no-such-kokoro-voices.bin'));
  host('linux', 'x64');
});

afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  Object.defineProperty(process, 'arch', realArch);
  vi.unstubAllEnvs();
  for (const d of venvs.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('readKokoroCpuReason', () => {
  it("says 'not-installed' on x64 when the GPU support is missing", () => {
    runtime();
    expect(readKokoroCpuReason('/repo')).toBe('not-installed');
  });

  it("says 'no-build' on a platform with no GPU wheel", () => {
    runtime();
    host('win32', 'arm64');
    expect(readKokoroCpuReason('/repo')).toBe('no-build');
  });

  it("says 'not-installed' on Linux on ARM, which has a wheel (#6319)", () => {
    runtime();
    host('linux', 'arm64');
    expect(readKokoroCpuReason('/repo')).toBe('not-installed');
  });

  it('is null when the GPU support is complete', () => {
    runtime({ owner: 'gpu' });
    expect(readKokoroCpuReason('/repo')).toBeNull();
  });

  it("is null when Kokoro's voice files are not installed", () => {
    const dir = runtime();
    vi.stubEnv('KOKORO_MODEL_PATH', join(dir, 'no-such-kokoro.onnx'));
    expect(readKokoroCpuReason('/repo')).toBeNull();
  });

  it('is null when the runtime is unfinished', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', undefined);
    // Without a stamp the profile resolves to 'cpu', which is null by itself.
    vi.stubEnv('ACCELERATOR', 'nvidia');
    runtime({ owner: 'plain' }, null);
    expect(readKokoroCpuReason('/repo')).toBeNull();
  });

  it('is null when there is no runtime', () => {
    vi.stubEnv('SIDECAR_VENV_DIR', join(runtime(), 'nowhere'));
    expect(readKokoroCpuReason('/repo')).toBeNull();
  });

  it('is null when the person set Kokoro to the CPU', () => {
    runtime();
    vi.stubEnv('KOKORO_DEVICE', 'cpu');
    expect(readKokoroCpuReason('/repo')).toBeNull();
  });

  /* Nothing loads Kokoro then, so it does not "run on the CPU". */
  it.each([
    ['the package is missing', { packageInstalled: false }, null],
    ['the import failed', { importOk: false, packageInstalled: true }, null],
    ['the import worked, whatever the probe says', { importOk: true, packageInstalled: false }, 'not-installed'],
    ['nothing is known', {}, 'not-installed'],
    ['nothing tried the import yet', { importOk: null, packageInstalled: true }, 'not-installed'],
  ])('when %s', (_name, live, expected) => {
    runtime();
    expect(readKokoroCpuReason('/repo', live)).toBe(expected);
  });

  it('is null on macOS', () => {
    runtime();
    host('darwin', 'arm64');
    expect(readKokoroCpuReason('/repo')).toBeNull();
  });

  it('follows ACCELERATOR over the stamp', () => {
    runtime({ owner: 'plain' }, 'nvidia');
    vi.stubEnv('ACCELERATOR', 'cpu');
    expect(readKokoroCpuReason('/repo')).toBeNull();

    runtime({ owner: 'plain' }, 'cpu');
    vi.stubEnv('ACCELERATOR', 'nvidia');
    expect(readKokoroCpuReason('/repo')).toBe('not-installed');
  });
});

describe("readShownKokoroCpuReason — 'not-working' (#6319)", () => {
  const failed = { cudaVerified: false, jobRunning: false };

  it("says 'not-working' when the GPU support is complete and CUDA did not verify", () => {
    runtime({ owner: 'gpu' });
    expect(readShownKokoroCpuReason('/repo', failed)).toBe('not-working');
  });

  it("keeps the reader's reason when it has one", () => {
    runtime();
    expect(readShownKokoroCpuReason('/repo', failed)).toBe('not-installed');
  });

  it.each([true, null, undefined])('is null when cudaVerified is %s', (cudaVerified) => {
    runtime({ owner: 'gpu' });
    expect(readShownKokoroCpuReason('/repo', { ...failed, cudaVerified })).toBeNull();
  });

  it('is null while a runtime job runs', () => {
    runtime({ owner: 'gpu' });
    expect(readShownKokoroCpuReason('/repo', { ...failed, jobRunning: true })).toBeNull();
  });

  it("is null when Kokoro's voice files are not installed", () => {
    const dir = runtime({ owner: 'gpu' });
    vi.stubEnv('KOKORO_MODEL_PATH', join(dir, 'no-such-kokoro.onnx'));
    expect(readShownKokoroCpuReason('/repo', failed)).toBeNull();
  });

  it.each([{ packageInstalled: false }, { importOk: false }])(
    'is null when the package is broken: %j',
    (live) => {
      runtime({ owner: 'gpu' });
      expect(readShownKokoroCpuReason('/repo', { ...failed, live })).toBeNull();
    },
  );

  it('is null when the person set Kokoro to the CPU', () => {
    runtime({ owner: 'gpu' });
    vi.stubEnv('KOKORO_DEVICE', 'cpu');
    expect(readShownKokoroCpuReason('/repo', failed)).toBeNull();
  });

  it.each(['cpu', 'amd'])('is null for the %s profile', (profile) => {
    runtime({ owner: 'gpu' }, profile);
    expect(readShownKokoroCpuReason('/repo', failed)).toBeNull();
  });
});

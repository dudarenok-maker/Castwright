/* #6319 — whether this machine has the CUDA 12 library Whisper needs on the
   graphics card. Files only, against a temp runtime. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WHISPER_GPU_LIBRARY_PIP,
  whisperGpuLibrary,
  whisperWantsGpu,
} from './whisper-gpu-library.js';

const WIN = { platform: 'win32', arch: 'x64' } as const;
const LINUX = { platform: 'linux', arch: 'x64' } as const;

let repoRoot: string;
let venv: string;

beforeEach(() => {
  vi.stubEnv('ACCELERATOR', undefined);
  vi.stubEnv('SIDECAR_VENV_DIR', undefined);
  vi.stubEnv('CASTWRIGHT_CONTAINER', undefined);
  repoRoot = mkdtempSync(join(tmpdir(), 'whisper-gpu-lib-'));
  venv = join(repoRoot, 'server', 'tts-sidecar', '.venv');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(repoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function stamp(profile: string): void {
  mkdirSync(venv, { recursive: true });
  writeFileSync(join(venv, '.venv-stamp.json'), JSON.stringify({ profile }));
}

function sitePackages(platform: 'win32' | 'linux'): string {
  return platform === 'win32'
    ? join(venv, 'Lib', 'site-packages')
    : join(venv, 'lib', 'python3.12', 'site-packages');
}

const NAMES = {
  win32: ['bin', 'cublasLt64_12.dll', 'cublas64_12.dll'],
  linux: ['lib', 'libcublasLt.so.12', 'libcublas.so.12'],
} as const;

function addFiles(platform: 'win32' | 'linux', names: readonly string[]): void {
  const dir = join(sitePackages(platform), 'nvidia', 'cublas', NAMES[platform][0]);
  mkdirSync(dir, { recursive: true });
  for (const n of names) writeFileSync(join(dir, n), '');
}

function addRecord(platform: 'win32' | 'linux'): void {
  const info = join(sitePackages(platform), 'nvidia_cublas_cu12-12.8.4.1.dist-info');
  mkdirSync(info, { recursive: true });
  writeFileSync(join(info, 'RECORD'), 'x\n');
}

function addLibrary(platform: 'win32' | 'linux'): void {
  addFiles(platform, NAMES[platform].slice(1));
  addRecord(platform);
}

describe.each(['cpu', 'cuda'])('whisperGpuLibrary with ASR_DEVICE=%s', (device) => {
  beforeEach(() => {
    vi.stubEnv('ASR_DEVICE', device);
  });

  it("'not-needed' without a complete NVIDIA runtime", () => {
    expect(whisperGpuLibrary(repoRoot, WIN)).toBe('not-needed'); // no runtime
    mkdirSync(venv, { recursive: true });
    expect(whisperGpuLibrary(repoRoot, WIN)).toBe('not-needed'); // unfinished
    stamp('cpu');
    expect(whisperGpuLibrary(repoRoot, WIN)).toBe('not-needed');
  });

  it("'unsupported' on an NVIDIA machine that is not x64", () => {
    stamp('nvidia');
    expect(whisperGpuLibrary(repoRoot, { platform: 'linux', arch: 'arm64' })).toBe('unsupported');
  });

  it.each([
    ['win32', WIN],
    ['linux', LINUX],
  ] as const)("'missing' and then 'present' on %s", (platform, deps) => {
    stamp('nvidia');
    expect(whisperGpuLibrary(repoRoot, deps)).toBe('missing');
    addLibrary(platform);
    expect(whisperGpuLibrary(repoRoot, deps)).toBe('present');
  });

  it.each(['win32', 'linux'] as const)('a half-written package is missing on %s', (platform) => {
    const deps = platform === 'win32' ? WIN : LINUX;
    stamp('nvidia');
    addFiles(platform, NAMES[platform].slice(1)); // no RECORD
    expect(whisperGpuLibrary(repoRoot, deps)).toBe('missing');
    mkdirSync(join(sitePackages(platform), 'nvidia_cublas_cu12-12.8.4.1.dist-info'));
    expect(whisperGpuLibrary(repoRoot, deps)).toBe('missing'); // folder without RECORD
    rmSync(join(sitePackages(platform), 'nvidia'), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
    addRecord(platform);
    addFiles(platform, [NAMES[platform][1]]); // one of the two files
    expect(whisperGpuLibrary(repoRoot, deps)).toBe('missing');
  });
});

describe('whisperWantsGpu', () => {
  it.each([
    ['cpu', false],
    ['auto', false],
    ['cuda', true],
    ['CUDA:1', true],
  ])('ASR_DEVICE=%s → %s', (device, wanted) => {
    vi.stubEnv('ASR_DEVICE', device);
    expect(whisperWantsGpu()).toBe(wanted);
  });
});

it('the pip step is the one library, without dependencies', () => {
  expect(WHISPER_GPU_LIBRARY_PIP).toEqual([
    'install',
    '--no-deps',
    '--ignore-installed',
    'nvidia-cublas-cu12~=12.8.0',
  ]);
});

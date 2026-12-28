/* #6319 — CTranslate2 is built for CUDA 12, so Whisper on the graphics card
   needs cuBLAS 12 beside the CUDA 13 libraries. It is not part of the runtime:
   the Whisper install job adds it. These checks read files and config only. */

import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readStamp } from '../../tts-sidecar/scripts/venv-migration.mjs';
import { configValue } from '../config/resolver.js';
import { resolveSidecarVenvDir, runtimeState } from '../diagnostics/venv.js';
import { resolveVenvRuntimeProfile } from './spawn-sidecar.js';

export type WhisperGpuLibrary = 'not-needed' | 'present' | 'missing' | 'unsupported';

/** The pip arguments that install the library, and nothing else with it.
    `--ignore-installed` writes over the files: a reinstall would uninstall
    first, which pip refuses for a package a killed pip left without `RECORD`. */
export const WHISPER_GPU_LIBRARY_PIP: readonly string[] = [
  'install',
  '--no-deps',
  '--ignore-installed',
  'nvidia-cublas-cu12~=12.8.0',
];

function sitePackagesDirs(venvDir: string, platform: NodeJS.Platform): string[] {
  if (platform === 'win32') return [join(venvDir, 'Lib', 'site-packages')];
  const libDir = join(venvDir, 'lib');
  try {
    return readdirSync(libDir).map((py) => join(libDir, py, 'site-packages'));
  } catch {
    return [];
  }
}

const isLibraryDistInfo = (entry: string): boolean =>
  entry.startsWith('nvidia_cublas_cu12-') && entry.endsWith('.dist-info');

/** pip writes `RECORD` last, so a half-written package does not count. The
    voice engine reads the same files (`_cublas_package_files`, main.py). */
function libraryIn(sitePackages: string, platform: NodeJS.Platform): boolean {
  const [sub, ...names] =
    platform === 'win32'
      ? ['bin', 'cublasLt64_12.dll', 'cublas64_12.dll']
      : ['lib', 'libcublasLt.so.12', 'libcublas.so.12'];
  if (!names.every((n) => existsSync(join(sitePackages, 'nvidia', 'cublas', sub, n)))) return false;
  return readdirSync(sitePackages).some(
    (entry) => isLibraryDistInfo(entry) && existsSync(join(sitePackages, entry, 'RECORD')),
  );
}

/** Run before the pip step: an old `RECORD` left in place would vouch for a
    step that stopped with the files half written. */
export function forgetWhisperGpuLibraryRecord(repoRoot: string): void {
  for (const dir of sitePackagesDirs(resolveSidecarVenvDir(repoRoot), process.platform)) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir).filter(isLibraryDistInfo)) {
      rmSync(join(dir, entry, 'RECORD'), { force: true });
    }
  }
}

/** What this machine and its files say, whatever the Whisper device setting is. */
export function whisperGpuLibrary(
  repoRoot: string,
  deps: { platform?: NodeJS.Platform; arch?: string } = {},
): WhisperGpuLibrary {
  const platform = deps.platform ?? process.platform;
  const venvDir = resolveSidecarVenvDir(repoRoot);
  if (runtimeState(repoRoot) !== 'complete' || resolveVenvRuntimeProfile(venvDir) !== 'nvidia') {
    return 'not-needed';
  }
  // CTranslate2 has no GPU build for other processors.
  if ((deps.arch ?? process.arch) !== 'x64') return 'unsupported';
  return sitePackagesDirs(venvDir, platform).some((dir) => libraryIn(dir, platform))
    ? 'present'
    : 'missing';
}

/** True when this runtime cannot run Whisper on the card, whatever the setting
    says. `library` is `whisperGpuLibrary`'s answer. A runtime without a stamp was
    built by hand and may have its own CUDA 12 libraries, so it is not one. */
export function whisperRunsOnCpuOnly(repoRoot: string, library: WhisperGpuLibrary): boolean {
  if (library !== 'not-needed') return library === 'unsupported';
  const profile = readStamp(resolveSidecarVenvDir(repoRoot))?.profile;
  return profile != null && profile !== 'nvidia';
}

/** True when the setting (or `ASR_DEVICE`) asks for Whisper on the graphics card. */
export function whisperWantsGpu(): boolean {
  return configValue<string>('qa.asr.device').trim().toLowerCase().startsWith('cuda');
}

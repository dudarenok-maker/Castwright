// nvidia-driver.mjs — CUDA 13 needs NVIDIA driver 580 or newer (#6319). Reads the
// version with nvidia-smi and refuses an older one before anything is changed.
// A driver that cannot be read never stops an install.
//
// Imported by install-torch.mjs, which older updaters load from this release:
// `node:` builtins only, no module-relative read, no lazy import().

import { execFileSync } from 'node:child_process';

export const MIN_NVIDIA_DRIVER = 580;

/** The first answer of the real probe; `undefined` until it is asked. An updater
 *  asks up to three times, the last time after it deleted the ORT marker, and the
 *  answers must not differ. */
let kept;

function nvidiaSmi() {
  // No test may start the real nvidia-smi: under vitest the answer is "not readable".
  if (process.env.VITEST) return '';
  return execFileSync('nvidia-smi', ['--query-gpu=driver_version', '--format=csv,noheader'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function versionFrom(probe) {
  try {
    // One line per card; trim() also takes the CR of Windows line ends.
    const lines = String(probe()).split('\n').map((l) => l.trim());
    return lines.find((l) => /^\d+(\.\d+)*$/.test(l)) ?? null;
  } catch {
    return null;
  }
}

/**
 * '621.47', or null when it cannot be read. Never throws.
 * @param {() => string} [probe] the output of nvidia-smi. An injected probe is never kept.
 * @returns {string|null}
 */
export function readNvidiaDriver(probe) {
  if (probe) return versionFrom(probe);
  if (kept === undefined) kept = versionFrom(nvidiaSmi);
  return kept;
}

/**
 * Throw when the driver's major version is below {@link MIN_NVIDIA_DRIVER}. The
 * message is shown to the person as it is.
 * @param {{ probe?: () => string, log?: (message: string) => void }} [options]
 */
export function assertNvidiaDriver({
  probe,
  log = (message) => console.warn(`[nvidia-driver] ${message}`),
} = {}) {
  const version = readNvidiaDriver(probe);
  if (version === null) {
    log('The NVIDIA driver version could not be read. Going on without the driver check.');
    return;
  }
  if (Number.parseInt(version, 10) >= MIN_NVIDIA_DRIVER) return;
  throw new Error(
    `Your NVIDIA driver is version ${version}. This release needs version ${MIN_NVIDIA_DRIVER} or newer. ` +
      'Update the driver, then try again. The voice engine was not changed.',
  );
}

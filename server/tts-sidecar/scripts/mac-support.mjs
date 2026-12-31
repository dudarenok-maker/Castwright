// mac-support.mjs — torch 2.12 and newer need macOS 14 on a Mac, and no torch we
// can use has an Intel Mac build (#6562). Refuses such a Mac before anything is
// changed. A host that cannot be read is never refused.
//
// Imported by install-torch.mjs, which older updaters load from this release:
// `node:` builtins only, no module-relative read, no lazy import().

import os from 'node:os';

/** Darwin 23 is macOS 14. */
const MIN_DARWIN = 23;

// Under vitest the real host counts as supported, so the suite also passes on an
// older Mac: its release and CPU name are left unread. Values passed in are used.
const hostRelease = () => (process.env.VITEST ? '' : os.release());
const hostCpu = () => (process.env.VITEST ? '' : (os.cpus()[0]?.model ?? ''));

/**
 * The sentence to show the person when this Mac cannot run the release, or null.
 * @param {{ platform?: string, release?: string, arch?: string, cpu?: string }} [host]
 * @returns {string|null}
 */
export function macRefusal({
  platform = process.platform,
  release = hostRelease(),
  arch = process.arch,
  cpu = hostCpu(),
} = {}) {
  if (platform !== 'darwin') return null;
  // First: a macOS update would not help an Intel Mac. The CPU name is what tells
  // it from an x64 Node on Apple Silicon.
  if (arch === 'x64' && cpu.includes('Intel')) {
    return (
      'This is an Intel Mac. This release needs a Mac with Apple Silicon (M1 or newer). ' +
      'The voice engine was not changed.'
    );
  }
  const major = /\d+/.exec(release);
  if (major && Number(major[0]) < MIN_DARWIN) {
    return (
      "This Mac's macOS is older than version 14, which this release needs. " +
      'Update macOS, then try again. The voice engine was not changed.'
    );
  }
  return null;
}

/**
 * Throw {@link macRefusal}'s sentence when there is one.
 * @param {Parameters<typeof macRefusal>[0]} [host]
 */
export function assertMacSupported(host) {
  const refusal = macRefusal(host);
  if (refusal) throw new Error(refusal);
}

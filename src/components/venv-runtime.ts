/* #433 — what the pages say about the voice engine runtime: the card it is built
   for, its size on disk, and what a Rebuild costs. */

import { useEffect } from 'react';
import type { ModelsStatus } from '../lib/api';

export type RuntimeProfile = ModelsStatus['runtime']['wantedProfile'];

export const RUNTIME_NAME: Record<RuntimeProfile, string> = {
  nvidia: 'NVIDIA',
  amd: 'AMD',
  apple: 'Apple',
  cpu: 'CPU',
};

const RUNTIME_SIZE: Record<RuntimeProfile, string> = {
  nvidia: 'about 8 GB',
  amd: 'up to about 19 GB',
  apple: 'about 2 GB',
  cpu: 'about 2 GB',
};

export const DETECTED_CARD: Record<RuntimeProfile, string> = {
  nvidia: 'NVIDIA graphics card',
  amd: 'AMD graphics card',
  apple: 'Apple Silicon',
  cpu: 'No supported graphics card (CPU)',
};

export const CARD_UNKNOWN_TEXT = 'Your graphics card could not be checked yet.';

const CARD_REREAD_MS = 10_000;

/** Reads again while the card could not be checked, for a page that does not
    poll on its own. The server asks the card again by itself. */
export function useRereadWhileCardUnknown(unknown: boolean | undefined, reread: () => void) {
  useEffect(() => {
    if (!unknown) return;
    const timer = setInterval(reread, CARD_REREAD_MS);
    return () => clearInterval(timer);
  }, [unknown, reread]);
}

/** Every size when the card is unknown. */
export function runtimeSizeSentence(profile: RuntimeProfile | undefined): string {
  if (profile && profile in RUNTIME_SIZE) {
    return `The ${RUNTIME_NAME[profile]} runtime takes ${RUNTIME_SIZE[profile]} of disk space.`;
  }
  return 'The runtime takes about 8 GB of disk space for NVIDIA, up to 19 GB for AMD and 2 GB for CPU.';
}

/** The optional engines whose package sits inside the runtime folder, so a
    Rebuild removes it. */
export function installedOptionalEngines(engines: ModelsStatus['engines']): string[] {
  return (
    [
      ['qwen', 'Qwen'],
      ['coqui', 'Coqui'],
    ] as const
  )
    .filter(([id]) => {
      const e = engines[id];
      return (
        e.packageFault !== 'missing' &&
        (e.state === 'ready' || e.state === 'loaded' || e.state === 'weights-missing')
      );
    })
    .map(([, name]) => name);
}

/** `installed` is null when the install states are unknown. `profile` is what
    Rebuild will install: the NVIDIA and AMD runtimes bring Qwen with them. */
export function reinstallSentence(
  installed: string[] | null,
  profile: RuntimeProfile | undefined,
): string | null {
  const bringsQwen = profile === 'nvidia' || profile === 'amd';
  if (installed === null) {
    return bringsQwen
      ? 'Coqui, if installed now, must be installed again afterwards, which is quick because its model files stay.'
      : 'Qwen and Coqui, if installed now, must be installed again afterwards, which is quick because their model files stay.';
  }
  const lost = bringsQwen ? installed.filter((name) => name !== 'Qwen') : installed;
  if (lost.length === 0) return null;
  const their = lost.length > 1 ? 'their model files stay' : 'its model files stay';
  return `${lost.join(' and ')} must be installed again afterwards, which is quick because ${their}.`;
}

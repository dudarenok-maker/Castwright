/* #433 — what the pages say about the voice engine runtime: the card it is built
   for, its size on disk, and what a Rebuild costs. */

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
  amd: 'about 16 GB',
  apple: 'about 2 GB',
  cpu: 'about 2 GB',
};

export const DETECTED_CARD: Record<RuntimeProfile, string> = {
  nvidia: 'NVIDIA graphics card',
  amd: 'AMD graphics card',
  apple: 'Apple Silicon',
  cpu: 'No supported graphics card (CPU)',
};

/** Every size when the card is unknown. */
export function runtimeSizeSentence(profile: RuntimeProfile | undefined): string {
  if (profile && profile in RUNTIME_SIZE) {
    return `The ${RUNTIME_NAME[profile]} runtime takes ${RUNTIME_SIZE[profile]} of disk space.`;
  }
  return 'The runtime takes about 8 GB of disk space for NVIDIA, 16 GB for AMD and 2 GB for CPU.';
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

/** `installed` is null when the install states are unknown. */
export function reinstallSentence(installed: string[] | null): string | null {
  if (installed === null) {
    return 'Qwen and Coqui, if installed now, must be installed again afterwards, which is quick because their model files stay.';
  }
  if (installed.length === 0) return null;
  const their = installed.length > 1 ? 'their model files stay' : 'its model files stay';
  return `${installed.join(' and ')} must be installed again afterwards, which is quick because ${their}.`;
}

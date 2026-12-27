/* #6170 — what the app says when Kokoro is on the CPU. The banner and the
   runtime card use the same sentence. */

import type { AppInfo } from '../lib/types';

export type KokoroCpuReason = NonNullable<AppInfo['kokoroCpuReason']>;

export const KOKORO_CPU_SENTENCE: Record<KokoroCpuReason, string> = {
  'no-build':
    'Kokoro runs on the CPU on this machine, which is slower. Its GPU support is not available for this type of processor. Your other voice engines still use the graphics card.',
  'not-installed':
    'Kokoro runs on the CPU for now, which is slower, because its GPU support is not installed. Your other voice engines still use the graphics card.',
  'not-working':
    'Kokoro runs on the CPU, which is slower, because it could not use the graphics card. The server log has the details.',
};

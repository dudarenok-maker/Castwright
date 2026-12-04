/* Which Qwen tier the render pre-flight (qwen-render-preflight.ts) asks about. Kept apart from that
   module because it is pure and the test setup stubs the pre-flight itself (see test-setup.ts) —
   the seam in routes/generation.ts still needs the real tier choice. */

import type { TtsModelKey } from './model-keys.js';

export type QwenPreflightModel = '0.6b' | '1.7b';

/** The tier a render needs: the single needed one, else (both) the run default.
    `null` = this render uses no Qwen tier, so nothing to pre-flight. */
export function qwenPreflightModel(
  tiers: { keep06: boolean; keep17: boolean },
  runDefaultModelKey: TtsModelKey,
): QwenPreflightModel | null {
  if (tiers.keep17 && !tiers.keep06) return '1.7b';
  if (tiers.keep06 && !tiers.keep17) return '0.6b';
  if (!tiers.keep06 && !tiers.keep17) return null;
  return runDefaultModelKey === 'qwen3-tts-1.7b' ? '1.7b' : '0.6b';
}

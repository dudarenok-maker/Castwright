/* Stage-2 output-shape gate (plan 298, "Language gate").

   Decides per call whether stage 2 may use server-numbered units. The knob value
   and the structure-engine flag are parameters: this module reads no config. */

import { readPrompt } from '../config/prompts.js';
import { conventionsFor } from './dialogue-structure/lang/index.js';
import type { AnalysisEngine } from './model-id.js';
import { UNIT_LANGUAGES } from './stage2-units.js';

declare const latchBrand: unique symbol;

/** One per analysis run: remembers which skip reasons were logged and whether
    the attribution prompt is forked. Opaque to callers. */
export interface Stage2ShapeLatch {
  readonly [latchBrand]: true;
}

interface LatchState {
  logged: Set<string>;
  /** The promise, not the value, so overlapping chapters share one read. */
  forked?: Promise<boolean>;
}

export function createStage2ShapeLatch(): Stage2ShapeLatch {
  const state: LatchState = { logged: new Set() };
  return state as unknown as Stage2ShapeLatch;
}

/** `engine` picks the language list; with none named the answer is full text.
    `override: 'units'` is for measurement only: it skips the knob and the
    language list, never the quote-rules, structure-engine or forked-prompt
    conditions. */
export async function resolveStage2Shape(
  knob: string,
  language: string | undefined,
  engine: AnalysisEngine | undefined,
  structureEnabled: boolean,
  latch: Stage2ShapeLatch,
  override?: 'units',
): Promise<'full' | 'units' | 'shadow'> {
  if (!override && knob !== 'compact' && knob !== 'shadow') return 'full';

  const state = latch as unknown as LatchState;
  const skip = (reason: string): 'full' => {
    if (!state.logged.has(reason)) {
      state.logged.add(reason);
      console.log(`[analysis:stage2-units] skipped: ${reason}`);
    }
    return 'full';
  };

  const base = language?.toLowerCase().split(/[-_]/u)[0];
  const listed = (name: string) => !!engine && UNIT_LANGUAGES[engine].includes(name);
  if (!conventionsFor(language) || !base || !(override || listed(base))) {
    return skip(`language=${language ?? 'unknown'} engine=${engine ?? 'none'}`);
  }
  if (!structureEnabled) return skip('analyzer.structure.enabled is off');

  state.forked ??= readPrompt('prompt.sentenceAttribution').then((prompt) => prompt.isForked);
  if (await state.forked) return skip('prompt.sentenceAttribution is forked');

  return override ?? (knob === 'compact' ? 'units' : 'shadow');
}

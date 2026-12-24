/* Stage-2 output-shape gate (plan 298, "Language gate").

   Decides per call whether stage 2 may use server-numbered units. The knob value
   and the structure-engine flag are parameters: this module reads no config. */

import { readPrompt } from '../config/prompts.js';
import { AUDIO_TAGS } from '../parsers/audio-tags.js';
import { conventionsFor } from './dialogue-structure/lang/index.js';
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

const TAG_RE = new RegExp(`\\[(?:${AUDIO_TAGS.join('|')})\\]\\s*`, 'gi');
/* A line whose last mark ends a sentence or a quotation. */
const ENDED_RE = /[.!?…"”'’»)\]][*_]*$/u;
/* A line whose first letter, behind any marks, is lowercase. */
const CARRIES_ON_RE = /^[\s\p{Ps}\p{Pi}\p{Pd}"'*_….]*\p{Ll}/u;

/** Whether a chapter body has line breaks inside its paragraphs (PDF,
    hard-wrapped text, verse). A unit would end at each, so such a chapter runs
    full text. Two signs, either is enough, both only after an unended line: the
    next one starts lowercase, or (with no blank line between) most lines do
    this whatever follows. Calibrated in plan 298, "Wrapped text". */
export function hasWrappedLines(body: string): boolean {
  let pairs = 0;
  let lowercase = 0;
  let adjacent = 0;
  let previous = '';
  let blank = false;
  for (const raw of body.split('\n')) {
    const line = raw.replace(TAG_RE, '').trim();
    if (!line) {
      blank = true;
      continue;
    }
    if (previous) {
      pairs++;
      if (!ENDED_RE.test(previous)) {
        if (CARRIES_ON_RE.test(line)) lowercase++;
        if (!blank) adjacent++;
      }
    }
    previous = line;
    blank = false;
  }
  return (
    (lowercase >= 3 && lowercase >= 0.02 * pairs) || (adjacent >= 8 && adjacent >= 0.2 * pairs)
  );
}

export async function resolveStage2Shape(
  knob: string,
  language: string | undefined,
  structureEnabled: boolean,
  latch: Stage2ShapeLatch,
): Promise<'full' | 'units' | 'shadow'> {
  if (knob !== 'compact' && knob !== 'shadow') return 'full';

  const state = latch as unknown as LatchState;
  const skip = (reason: string): 'full' => {
    if (!state.logged.has(reason)) {
      state.logged.add(reason);
      console.log(`[analysis:stage2-units] skipped: ${reason}`);
    }
    return 'full';
  };

  const base = language?.toLowerCase().split(/[-_]/u)[0];
  if (!conventionsFor(language) || !base || !UNIT_LANGUAGES.includes(base)) {
    return skip(`language=${language ?? 'unknown'}`);
  }
  if (!structureEnabled) return skip('analyzer.structure.enabled is off');

  state.forked ??= readPrompt('prompt.sentenceAttribution').then((prompt) => prompt.isForked);
  if (await state.forked) return skip('prompt.sentenceAttribution is forked');

  return knob === 'compact' ? 'units' : 'shadow';
}

/* Error types owned by the TTS provider layer. Split out from sidecar.ts so
   callers that only need to `instanceof` check don't have to import the
   whole sidecar module. */

import type { TtsEngine } from './model-keys.js';
import type { VramBlocker } from '../gpu/describe-vram-blockers.js';

/* Thrown by SidecarTtsProvider (vram-aware placement, Task 8b) when a synth
   op still can't fit on any compute device, or a pinned engine can't fit on its
   pinned card (#4997, `pinBlocked`), after the eviction nudge + a bounded poll
   window. Deliberately does NOT carry `{ transient: true }` —
   `withTtsRetry` (./retry.ts) treats an error as retryable ONLY via that
   flag, so this terminates the op and surfaces the message to the caller
   (chapter failure / user toast) instead of replaying the same doomed
   synth call. */
export class NoCapacityError extends Error {
  readonly engine: TtsEngine;
  readonly neededMb: number;
  readonly deviceKey: string;
  readonly blockers: VramBlocker[];
  /* #4997 — the engine's device pin is what blocks: the message names the pinned
     card, and the failure classifier shows it to the user as written. */
  readonly pinBlocked: boolean;

  constructor(
    engine: TtsEngine,
    neededMb: number,
    deviceKey: string,
    blockers: VramBlocker[] = [],
    notes: string[] = [],
    { genericAdvice = true, pinBlocked = false }: { genericAdvice?: boolean; pinBlocked?: boolean } = {},
  ) {
    /* Name what is actually holding the memory (#1839). The generic "free VRAM"
       line is the fallback for when nothing user-controlled is resident — in
       that case the GPU is genuinely busy and there is no button to press.
       #3084: notes name analyzer endpoints Castwright could not unload.
       #4997: `genericAdvice: false` drops that fallback where a note gives the
       real remedy (a device pin blocks, so a second GPU would not help). */
    const base = `Not enough GPU memory for ${engine} (${neededMb}MB)`;
    const main = blockers.length
      ? `${base}. ${blockers.map((b) => `${b.model} is loaded — ${b.remedy}`).join(' ')}`
      : genericAdvice
        ? `${base} — free VRAM or attach a second GPU.`
        : `${base}.`;
    super(notes.length ? `${main} ${notes.join(' ')}` : main);
    this.name = 'NoCapacityError';
    this.engine = engine;
    this.neededMb = neededMb;
    this.deviceKey = deviceKey;
    this.blockers = blockers;
    this.pinBlocked = pinBlocked;
  }
}

/* #6423 — the sidecar's `voice_load_failed` 409: the voice's cached file is there
   but cannot be loaded. Not transient: the same file fails the same way again. */
export class VoiceLoadFailedError extends Error {
  readonly voiceName: string;
  /* Empty at the throw site, which knows only the voice id. */
  readonly characterNames: string[] = [];
  readonly status = 409;
  readonly transient = false;

  constructor(voiceName: string) {
    super(`Voice '${voiceName}' could not be loaded.`);
    this.name = 'VoiceLoadFailedError';
    this.voiceName = voiceName;
  }
}

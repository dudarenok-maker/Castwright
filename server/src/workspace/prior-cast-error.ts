/* The run-start refusal for a cast.json that cannot serve as the prior cast
   (#4031). A leaf module on purpose: both `analysis-cast-io.ts` (which throws it)
   and `routes/failure-taxonomy.ts` (which classifies it) import it, and neither
   may import the other.

   Two reasons, because the user's way out differs:
   - `unreadable`: the file could not be read right now (EBUSY/EPERM, an AV scan,
     a sync client) - transient, so a retry is the honest advice. The file is cast.json,
     or the merge history at planning (#6862), so the copy names neither.
   - `corrupt`: it was read but is truncated, is not JSON, or has the wrong shape
     (no `characters` array) - a retry can never fix it, so the copy promises none.
   `savedVoices` (#6862): the file was not cast.json but the one the voices wait in after a
   Re-parse, so the copy names the voices. A damaged one (#6868), or one missing although the book
   notes voices waiting (#7007), has a failure code of its own:
   it is the only one the analysis screen offers "Analyse without the saved voices" for.
   All messages are fixed and path-free: they reach a client over SSE. None says "before
   changing anything" (#6862): a Start fresh has already cleared the old analysis when the cast
   is read the second time, and `unreadable` is also found mid-run. What always holds is that
   the file itself was left alone. */

import { IMPORT_FULL_BACKUP } from '../routes/failure-remediations.js';

export type PriorCastUnreadableReason = 'unreadable' | 'corrupt';

export const PRIOR_CAST_UNREADABLE_MESSAGE =
  "One of this book's files could not be read right now, so the analysis stopped and left that file as it was. Try again.";
export const PRIOR_CAST_CORRUPT_MESSAGE =
  "This book's cast file is damaged, so the analysis stopped and left that file as it was. Re-parse the book and analyse again, or import a full backup (.zip) of it.";

export const PRIOR_CAST_UNREADABLE_REMEDIATION =
  "Wait a few seconds (something else may have the book's files open), then run the analysis again.";
export const PRIOR_CAST_CORRUPT_REMEDIATION =
  `Re-parse the book, then run the analysis again. ${IMPORT_FULL_BACKUP}`;

export const PRIOR_VOICES_UNREADABLE_MESSAGE =
  "This book's saved voices could not be read right now, so the analysis was stopped. The voices are still saved. Try again.";
export const PRIOR_VOICES_UNREADABLE_REMEDIATION =
  "Wait a few seconds (something else may have the file with the book's saved voices open), then run the analysis again. No voice was changed.";

export const PRIOR_VOICES_DAMAGED_MESSAGE =
  "This book's saved voices are damaged, so the analysis stopped and left the damaged file as it was.";

/* #4031 R2-M2 — the same refusal found MID-RUN (a plan snapshot or the terminal
   persist re-read a damaged file). "Before changing anything" would be untrue there:
   an earlier snapshot may have written cast.json, and the persist's state.json write
   still lands. Only the damaged file itself is guaranteed untouched. */
export const PRIOR_CAST_CORRUPT_MID_RUN_MESSAGE =
  "This book's cast file was damaged while the analysis ran, so the analysis stopped and left that file as it was. Re-parse the book and analyse again, or import a full backup (.zip) of it.";
export const PRIOR_CAST_CORRUPT_MID_RUN_REMEDIATION = PRIOR_CAST_CORRUPT_REMEDIATION;

export class PriorCastUnreadableError extends Error {
  readonly reason: PriorCastUnreadableReason;
  /** Found by a mid-run re-read (only ever with `corrupt`), not at the run start. */
  readonly midRun: boolean;
  /** The file was the one with the voices a Re-parse left waiting, not cast.json. */
  readonly savedVoices: boolean;
  constructor(reason: PriorCastUnreadableReason, opts: { midRun?: boolean; savedVoices?: boolean } = {}) {
    const midRun = opts.midRun === true && reason === 'corrupt';
    const savedVoices = opts.savedVoices === true;
    super(
      midRun
        ? PRIOR_CAST_CORRUPT_MID_RUN_MESSAGE
        : reason === 'corrupt'
          ? savedVoices
            ? PRIOR_VOICES_DAMAGED_MESSAGE
            : PRIOR_CAST_CORRUPT_MESSAGE
          : savedVoices
            ? PRIOR_VOICES_UNREADABLE_MESSAGE
            : PRIOR_CAST_UNREADABLE_MESSAGE,
    );
    this.name = 'PriorCastUnreadableError';
    this.reason = reason;
    this.midRun = midRun;
    this.savedVoices = savedVoices;
  }
}

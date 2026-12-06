/* Voice-library thunks.
 *
 * #5269, owner decision (a): a hydrate never reverts a pin whose `PUT` is
 * unacknowledged. Operator clarification of the same decision: the pin never
 * flickers off, which includes a `GET` issued before the click and answered
 * after the `PUT` settled. So a settle does not drop the pending entry: it is
 * kept, stamped, until a hydrate whose `GET` was issued after that settle is
 * applied (see `hydrate` in voices-slice.ts). */

import type { AppDispatch, RootState } from './index';
import { voicesActions } from './voices-slice';
import { nextVoicesStamp } from './voices-stamp';
import { api } from '../lib/api';

/* Seqs whose PUT failed: an entry for one of them must not be restored. */
const failedSeqs = new Set<number>();

type PinEntry = RootState['voices']['pendingPins'][string];
/* Per request: the entry it replaced, and the stamp of its settle (kept even
   when `pinSettled` ignored it because a newer request owned the entry). A
   restore reads these as of the failure, not as of the click. */
const records = new Map<number, { prior: PinEntry | undefined; settledAt?: number }>();

/* The newest request failed: the nearest earlier entry whose request did not
   fail, stamped with its own settle if that landed after it was captured. */
function restorableEntry(prior: PinEntry | undefined): PinEntry | undefined {
  let entry = prior;
  while (entry && failedSeqs.has(entry.seq)) entry = records.get(entry.seq)?.prior;
  if (!entry) return undefined;
  const settledAt = records.get(entry.seq)?.settledAt ?? entry.settledAt;
  return settledAt === undefined ? entry : { ...entry, settledAt };
}

/* `key` is the voice's `familyKey ?? id`. Never rejects. */
export function setVoicePinned(key: string, next: boolean) {
  return async (dispatch: AppDispatch, getState: () => RootState): Promise<void> => {
    const seq = nextVoicesStamp();
    /* The entry this request replaces, restored if this one fails while it is
       still the latest, so the older request's pin stays protected. */
    const prior = getState().voices.pendingPins[key];
    records.set(seq, { prior });
    dispatch(voicesActions.setPinned({ voiceId: key, pinned: next }));
    dispatch(voicesActions.pinPending({ voiceId: key, pinned: next, seq }));
    try {
      await api.setVoicePin(key, next);
      /* Stamped after the await, so it orders after every GET issued before
         the PUT was acknowledged. */
      const stamp = nextVoicesStamp();
      const record = records.get(seq);
      if (record) record.settledAt = stamp;
      dispatch(voicesActions.pinSettled({ voiceId: key, seq, stamp }));
    } catch (err) {
      console.error('[voices] pin failed', err);
      /* A failed older request must not undo a newer request's flip. */
      failedSeqs.add(seq);
      const latest = getState().voices.pendingPins[key]?.seq === seq;
      if (!latest) return;
      const restore = restorableEntry(prior);
      dispatch(voicesActions.pinRestored({ voiceId: key, seq, entry: restore }));
      dispatch(voicesActions.setPinned({ voiceId: key, pinned: restore ? restore.pinned : !next }));
    }
  };
}

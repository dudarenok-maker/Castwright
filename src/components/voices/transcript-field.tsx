/* #1836 / plan 276 — the editable clone-transcript textarea, extracted out of
   `clone-capture-panel.tsx` (the clone wizard) so plan 276's
   `clone-readiness-gate.tsx` "Add transcript" CTA (Decision 1/6) can reuse the
   exact same cap-enforcement UI instead of a second copy. See
   `clone-capture-panel.tsx`'s own doc comment for why this is deliberately
   NOT a native `maxLength` attribute: the browser would silently drop the
   tail of a long paste, which is the exact silent-discard bug #1836 fixed.
   The route (and the mock) still enforce the same cap for non-UI callers. */

import { useId } from 'react';
import { MAX_CLONE_TRANSCRIPT_CHARS } from '../../lib/clone-transcript-limit';

export function TranscriptField({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const tooLong = value.length > MAX_CLONE_TRANSCRIPT_CHARS;
  /* The readiness gate renders one of these per row, so the id is per instance. */
  const id = useId();
  /* #4874 — label above field, input classes and small error text copied from
     clone-voice-wizard.tsx. */
  return (
    <div>
      <label
        htmlFor={id}
        className="block text-[11px] font-semibold uppercase tracking-widest text-ink/55 mb-1"
      >
        Transcript
      </label>
      <textarea
        id={id}
        aria-label="transcript"
        rows={3}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30 min-h-[44px] fine-pointer:min-h-0"
      />
      {tooLong && (
        <p className="mt-1 text-[11px] text-magenta font-medium">
          That transcript is too long — {value.length.toLocaleString()} characters, and the limit
          is {MAX_CLONE_TRANSCRIPT_CHARS.toLocaleString()}. Trim it to continue.
        </p>
      )}
    </div>
  );
}

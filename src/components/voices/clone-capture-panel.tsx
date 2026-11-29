import { useId, useRef, useState } from 'react';
import { useAppDispatch } from '../../store';
import { cloneSample } from '../../store/voice-library-slice';
import { MAX_CLONE_TRANSCRIPT_CHARS } from '../../lib/clone-transcript-limit';
import { IconSpinner } from '../../lib/icons';
import { VoiceRecorder } from './voice-recorder';
import { TranscriptField } from './transcript-field';

type Relationship = 'self' | 'family-with-permission' | 'guardian-of-minor';
export interface ConsentDraft { personName: string; relationship: Relationship; permittedUse: 'personal'; attestedBy?: string; }

/* #1943 — the attestation sentence's fixed "relaying permission" phrasing is
   wrong for guardian-of-minor: a guardian isn't relaying the child's
   permission, they're consenting on the child's behalf. */
/* #4874 (owner decision, 2026-11-28) — one sentence per relationship. self is
   an identity claim plus explicit consent; family-with-permission is a
   relative, not the subject, attesting that they have permission. */
const ATTEST_SENTENCE: Record<Relationship, string> = {
  self: 'I attest this is my own voice and I consent to cloning it.',
  'family-with-permission': 'I attest I have this person’s permission to clone their voice.',
  'guardian-of-minor': 'I attest, as this child’s guardian, that I consent to cloning their voice.',
};

/* #4874 — the app's existing patterns, copied rather than invented.
   Label above field, and the text input: clone-voice-wizard.tsx's Name field.
   The same input classes go on the <select>, as in profile-drawer.tsx. */
const FIELD_LABEL = 'block text-[11px] font-semibold uppercase tracking-widest text-ink/55 mb-1';
const FIELD_INPUT =
  'w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30 min-h-[44px] fine-pointer:min-h-0';

export function CloneCapturePanel({ onReady }: { onReady: (r: { candidateId: string; transcript: string; consent: ConsentDraft }) => void }) {
  const dispatch = useAppDispatch();
  const [tab, setTab] = useState<'record' | 'upload'>('upload');
  const [candidateId, setCandidateId] = useState<string | null>(null);
  const [transcript, setTranscript] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [personName, setPersonName] = useState('');
  const [relationship, setRelationship] = useState<Relationship>('self');
  const [attestedBy, setAttestedBy] = useState('');
  const [attested, setAttested] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /* #4874 review — ingests can overlap if an event slips past the disabled
     controls; only the latest one's result applies, and busy lasts until the
     last outstanding one settles. */
  const ingestSeq = useRef(0);
  const pending = useRef(0);
  const fieldId = useId();

  async function ingest(blobOrFile: Blob, captureMethod: 'record' | 'upload') {
    const seq = ++ingestSeq.current;
    pending.current += 1;
    setBusy(true); setError(null);
    try {
      const form = new FormData();
      form.append('audio', blobOrFile, captureMethod === 'record' ? 'recording.webm' : 'sample');
      form.append('captureMethod', captureMethod);
      const res = await dispatch(cloneSample(form)).unwrap();
      if (seq === ingestSeq.current) { setCandidateId(res.candidateId); setTranscript(res.transcript); setWarnings(res.qualityWarnings); }
    } catch (e) { if (seq === ingestSeq.current) setError((e as Error).message || 'Could not use that audio.'); }
    finally { pending.current -= 1; if (pending.current === 0) setBusy(false); }
  }

  /* #1836 — deliberately NOT a textarea `maxLength`: the browser would
     silently drop the tail of a long paste, and half a correction is exactly
     the silent discard this fixes. Caught here instead, while the field is
     still on screen and editable — after Continue the panel unmounts, so a
     server 400 would leave nowhere to fix it. The route (and the mock) still
     enforce the same cap for non-UI callers. */
  const transcriptTooLong = transcript.length > MAX_CLONE_TRANSCRIPT_CHARS;
  /* #1943 — the attester is who is ACTUALLY attesting, distinct from the
     person being cloned for the two non-self relationships. Required there
     (asking someone to name themselves twice for 'self' is noise, so the
     field is omitted entirely and the server falls back to personName). */
  const attesterRequired = relationship !== 'self';
  const consentComplete =
    personName.trim().length > 0 && attested && (!attesterRequired || attestedBy.trim().length > 0);
  const canContinue = !!candidateId && consentComplete && !busy && !transcriptTooLong;

  return (
    <div className="flex flex-col gap-4">
      {/* Segmented tabs: profile-drawer.tsx's override-engine tabs. */}
      <div
        role="tablist"
        aria-label="Sample source"
        className="inline-flex self-start rounded-xl border border-ink/10 bg-canvas p-0.5"
      >
        {(['record', 'upload'] as const).map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            disabled={busy}
            onClick={() => setTab(key)}
            className={`px-3 py-1.5 text-[11px] font-medium rounded-lg transition-colors min-h-[44px] fine-pointer:min-h-0 disabled:opacity-50 ${
              tab === key ? 'bg-white text-ink shadow-xs' : 'text-ink/60 hover:text-ink hover:bg-white/60'
            }`}
          >
            {key === 'record' ? 'Record' : 'Upload'}
          </button>
        ))}
      </div>
      {tab === 'record' ? (
        <VoiceRecorder disabled={busy} onRecorded={(blob) => void ingest(blob, 'record')} />
      ) : (
        <div>
          <label htmlFor={`${fieldId}-upload`} className={FIELD_LABEL}>Upload a clip</label>
          {/* File picker: cover-picker.tsx's styled button over a hidden input. */}
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={busy}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-full border border-ink/20 bg-white text-sm font-semibold text-ink hover:bg-ink/4 disabled:opacity-50 min-h-[44px] fine-pointer:min-h-0"
          >
            Choose file
          </button>
          <input
            ref={fileInputRef}
            id={`${fieldId}-upload`}
            aria-label="Upload audio"
            type="file"
            disabled={busy}
            accept="audio/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void ingest(f, 'upload');
              /* Reset so the same file can be re-picked after an error. */
              e.target.value = '';
            }}
          />
        </div>
      )}

      {/* Spinner row and small error / warning text: clone-voice-wizard.tsx. */}
      {busy && (
        <p className="inline-flex items-center gap-2 text-sm text-magenta">
          <IconSpinner className="w-4 h-4" /> Processing sample…
        </p>
      )}
      {error && <p className="text-[11px] text-magenta font-medium">{error}</p>}
      {warnings.map((w) => <p key={w} className="text-[11px] text-amber-600 font-medium">{w}</p>)}
      {candidateId && <TranscriptField value={transcript} onChange={setTranscript} />}

      <fieldset className="flex flex-col gap-3">
        <legend className={FIELD_LABEL}>Consent</legend>
        <div>
          <label htmlFor={`${fieldId}-person`} className={FIELD_LABEL}>Person’s name</label>
          <input
            id={`${fieldId}-person`}
            type="text"
            aria-label="person name"
            value={personName}
            onChange={(e) => setPersonName(e.target.value)}
            className={FIELD_INPUT}
          />
        </div>
        <div>
          <label htmlFor={`${fieldId}-relationship`} className={FIELD_LABEL}>Relationship</label>
          <select
            id={`${fieldId}-relationship`}
            aria-label="relationship"
            value={relationship}
            onChange={(e) => setRelationship(e.target.value as Relationship)}
            className={FIELD_INPUT}
          >
            <option value="self">This is my own voice</option>
            <option value="family-with-permission">A family member, with their permission</option>
            <option value="guardian-of-minor">My child (I’m their guardian)</option>
          </select>
        </div>
        {attesterRequired && (
          <div>
            <label htmlFor={`${fieldId}-attester`} className={FIELD_LABEL}>Your name (the attester)</label>
            <input
              id={`${fieldId}-attester`}
              type="text"
              aria-label="attester name"
              value={attestedBy}
              onChange={(e) => setAttestedBy(e.target.value)}
              className={FIELD_INPUT}
            />
          </div>
        )}
        {/* Checkbox row: reassign-lines.tsx. The row is a <label>, so all of it,
            sentence included, is the checkbox's hit area. */}
        <label className="flex items-start gap-3 py-2.5 cursor-pointer min-h-[44px] fine-pointer:min-h-0">
          <input
            type="checkbox"
            aria-label="I attest"
            aria-describedby="clone-attest-sentence"
            checked={attested}
            onChange={(e) => setAttested(e.target.checked)}
            className="mt-1 w-4 h-4 shrink-0"
          />
          <span id="clone-attest-sentence" className="flex-1 text-sm text-ink/80 leading-relaxed">
            {ATTEST_SENTENCE[relationship]}
          </span>
        </label>
      </fieldset>

      {/* Primary button: clone-voice-wizard.tsx's Save. */}
      <button
        type="button"
        className="self-end inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-ink text-canvas text-sm font-semibold hover:bg-ink-soft disabled:opacity-50 disabled:cursor-not-allowed min-h-[44px] fine-pointer:min-h-0"
        disabled={!canContinue}
        onClick={() =>
          candidateId &&
          onReady({
            candidateId,
            transcript,
            consent: {
              personName: personName.trim(),
              relationship,
              permittedUse: 'personal',
              ...(attesterRequired ? { attestedBy: attestedBy.trim() } : {}),
            },
          })
        }
      >Continue</button>
    </div>
  );
}

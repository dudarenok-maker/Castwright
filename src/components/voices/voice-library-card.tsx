/* fs-38 Wave 1, Task 15 — VoiceLibraryCard.

   Presents one "My voices" library entry: name, inline tag editor (add on
   Enter / remove on ×), pin toggle, language chip, per-engine readiness
   chips (one per populated engine in `entry.engines` — Qwen and/or Coqui,
   fs-38 Wave 3c Task 28), a preview-play button (calls
   `api.sampleLibraryVoice`), and a quiet provenance marker. Tag/pin edits
   dispatch the Task 13 `patchEntry` thunk directly — it's optimistic, so the
   slice applies the patch to the matching entry immediately. Assign/Edit are
   left to the parent via callback props: `MyVoicesSection` wires `onAssign`
   to the assign-to-character picker (#4948); `MyVoicesSection` wires `onEdit` to open
   `RedesignLibraryVoiceModal`, and `onDelete` to the Delete window (#6857). */

import { useState } from 'react';
import { useAppDispatch, useAppSelector } from '../../store';
import { patchEntry, revokeVoice, type VoiceLibraryEntry } from '../../store/voice-library-slice';
import { Pill } from '../primitives';
import { IconStar, IconPlay, IconPause, IconSpinner, IconClose, IconWarning } from '../../lib/icons';
import { useSamplePlayback } from '../../lib/use-sample-playback';
import { api } from '../../lib/api';
import { modelKeyForEngineChoice } from '../../lib/tts-models';
import { VoiceProvenanceBadge } from './voice-provenance-badge';
import { ConfirmDialog } from '../../modals/confirm-dialog';

interface Props {
  entry: VoiceLibraryEntry;
  onAssign?: (entry: VoiceLibraryEntry) => void;
  onEdit?: (entry: VoiceLibraryEntry) => void;
  onDelete?: (entry: VoiceLibraryEntry) => void;
}

type EngineStatus = 'ready' | 'deriving' | 'stale' | 'failed';

/* fs-38 Wave 3c, Task 28 — a cloned/designed entry can now carry artifacts on
   TWO engines (`entry.engines.qwen` and `entry.engines.xtts`), so the label/
   color lookups must be keyed per engine, not a single flat `Record<Status,
   …>` — an earlier draft shipped a literal 'Qwen ✓' that a coqui chip would
   have reused verbatim. Note the asymmetry: the manifest slot is `xtts`, but
   the engine itself is `'coqui'` and user-facing copy always says "Coqui",
   never "XTTS". */
type EngineKey = 'qwen' | 'coqui';

const ENGINE_STATUS_LABEL: Record<EngineKey, Record<EngineStatus, string>> = {
  qwen: {
    ready: 'Qwen ✓',
    deriving: 'Qwen …',
    stale: 'Qwen ⟳',
    failed: 'Qwen ⚠',
  },
  coqui: {
    ready: 'Coqui ✓',
    deriving: 'Coqui …',
    stale: 'Coqui ⟳',
    failed: 'Coqui ⚠',
  },
};

const ENGINE_STATUS_COLOR: Record<EngineKey, Record<EngineStatus, 'success' | 'neutral' | 'warning' | 'danger'>> = {
  qwen: {
    ready: 'success',
    deriving: 'neutral',
    stale: 'warning',
    failed: 'danger',
  },
  coqui: {
    ready: 'success',
    deriving: 'neutral',
    stale: 'warning',
    failed: 'danger',
  },
};

/* fs-38 Wave 3b2, Task 9 — the server now resolves a cloned voice's Qwen
   model per-chapter and fails loud when it's Broken (see task-9-brief.md).
   Derive the same state here so the My-voices card can warn the user before
   they hit it at render time. Repairable self-heals at next render (a fresh
   derive request), so it's a softer signal than Broken.

   fs-38 Wave 3c, Task 28 — cloned entries can now also carry a Coqui
   (`entry.engines.xtts`) artifact alongside Qwen, so this worst-state-wins
   across BOTH engines rather than reading `engines.qwen` alone. The two
   engines are NOT symmetric, though: Qwen is the primary/default engine, so
   `engines.qwen.status === 'failed'` still means the voice is genuinely
   broken. Coqui is the alternate engine — a transient Coqui derive failure
   (`engines.xtts.status === 'failed'`) caps out at "repairable" (soft,
   self-heals at the next derive) rather than branding the whole card
   permanently broken on what may be a Qwen-only book.

   Only called for `provenance === 'cloned'` cards. Designed entries never
   carry `entry.master` (their clip lives at a file path keyed by voiceUuid,
   not a master record), so this must NOT be reused for them — every
   designed card would read broken. Designed cards get engine chips only,
   no broken/repairable verdict. */
type ClonedVoiceState = 'broken' | 'repairable' | null;

function qwenEngineState(status: EngineStatus | undefined): ClonedVoiceState {
  if (status === 'failed') return 'broken';
  if (status === 'stale') return 'repairable';
  return null;
}

function coquiEngineState(status: EngineStatus | undefined): ClonedVoiceState {
  if (status === 'failed' || status === 'stale') return 'repairable';
  return null;
}

function rank(state: ClonedVoiceState): number {
  if (state === 'broken') return 2;
  if (state === 'repairable') return 1;
  return 0;
}

export function deriveClonedVoiceState(entry: VoiceLibraryEntry): ClonedVoiceState {
  /* #4952 — a linked copy (`clonedFrom`) has no `master` of its own: it borrows the
     original clone's recording, so a missing master is not "broken" for it. Revoked
     still is. */
  if (entry.consent?.revokedAt || (!entry.master && !entry.clonedFrom)) {
    return 'broken';
  }
  const qwenState = qwenEngineState(entry.engines.qwen?.status);
  const coquiState = coquiEngineState(entry.engines.xtts?.status);
  return rank(qwenState) >= rank(coquiState) ? qwenState : coquiState;
}

const CLONED_EDIT_HINT = "A cloned voice can't be redesigned. To use a different recording, clone a new voice.";

/* #4948 — why Assign is locked, or null. A linked copy borrows its original's
   recording, so it has none of its own and can still be assigned. */
function assignLockedHint(entry: VoiceLibraryEntry): string | null {
  if (entry.consent?.revokedAt) {
    return "Consent for this voice has been withdrawn, so it can't be assigned.";
  }
  if (entry.provenance === 'cloned' && !entry.master && !entry.clonedFrom) {
    return "This cloned voice has no recording, so it can't be assigned. Clone the voice again to use it.";
  }
  return null;
}

export function VoiceLibraryCard({ entry, onAssign, onEdit, onDelete }: Props) {
  const dispatch = useAppDispatch();
  const ttsModelKey = useAppSelector((s) => s.ui.ttsModelKey);
  const playback = useSamplePlayback();
  const [tagDraft, setTagDraft] = useState('');
  const [sampleLoading, setSampleLoading] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);
  const [sampleUrl, setSampleUrl] = useState<string | null>(null);
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false);

  const engineChips: { key: EngineKey; status: EngineStatus }[] = [];
  if (entry.engines.qwen?.status) engineChips.push({ key: 'qwen', status: entry.engines.qwen.status });
  if (entry.engines.xtts?.status) engineChips.push({ key: 'coqui', status: entry.engines.xtts.status });
  /* #4957 — the server always refuses a redesign of a clone (and of a linked copy,
     which is cloned-provenance too), so Edit stays in place but is aria-disabled
     (still focusable) and the reason is a visible line, not a hover tooltip. */
  const editLocked = entry.provenance === 'cloned';
  const editHintId = `voice-library-edit-hint-${entry.voiceUuid}`;
  const assignHint = assignLockedHint(entry);
  const assignHintId = `voice-library-assign-hint-${entry.voiceUuid}`;
  const playing = playback.isPlaying && !!sampleUrl && playback.currentUrl === sampleUrl;

  function addTag() {
    const tag = tagDraft.trim();
    if (!tag || entry.tags.includes(tag)) {
      setTagDraft('');
      return;
    }
    void dispatch(
      patchEntry({ voiceUuid: entry.voiceUuid, patch: { tags: [...entry.tags, tag] } }),
    );
    setTagDraft('');
  }

  function removeTag(tag: string) {
    void dispatch(
      patchEntry({
        voiceUuid: entry.voiceUuid,
        patch: { tags: entry.tags.filter((t) => t !== tag) },
      }),
    );
  }

  function togglePin() {
    void dispatch(patchEntry({ voiceUuid: entry.voiceUuid, patch: { pinned: !entry.pinned } }));
  }

  function confirmRevoke() {
    setConfirmRevokeOpen(false);
    void dispatch(revokeVoice(entry.voiceUuid));
  }

  /* GATE 1 [F2] — preview on an engine whose artifact is actually READY.
     This was hardcoded to `'qwen'`, so an entry in precisely the state the
     chips above exist to describe — Qwen stale or failed, Coqui ready, i.e.
     the "repairable, not broken" case `coquiEngineState` encodes — 409'd on
     every Preview ("hasn't been prepared on Qwen yet") even though the voice
     was genuinely playable. The sample route selects the ENGINE off `modelKey`
     as of Task 27, so no server change is needed; only this caller was still
     Qwen-only.

     Qwen first because it is the primary engine and carries the session's
     tier pin (`modelKeyForEngineChoice('qwen', …)` preserves a 1.7B choice;
     'coqui' has a single model key). Neither ready → fall back to qwen, which
     keeps the pre-existing loud 409 rather than inventing a second failure
     mode for a voice that genuinely has nothing to play. */
  const previewEngine: EngineKey =
    entry.engines.qwen?.status === 'ready'
      ? 'qwen'
      : entry.engines.xtts?.status === 'ready'
        ? 'coqui'
        : 'qwen';

  async function playSample() {
    if (playing) {
      playback.stop();
      return;
    }
    setSampleError(null);
    setSampleLoading(true);
    try {
      const { url } = await api.sampleLibraryVoice(entry.voiceUuid, {
        modelKey: modelKeyForEngineChoice(previewEngine, ttsModelKey),
      });
      setSampleUrl(url);
      await playback.play(url);
    } catch (e) {
      setSampleError((e as Error).message || 'Preview failed.');
    } finally {
      setSampleLoading(false);
    }
  }

  return (
    <div
      data-testid={`voice-library-card-${entry.voiceUuid}`}
      className="rounded-2xl border border-ink/10 bg-white p-4 space-y-3"
    >
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-ink truncate">{entry.name}</p>
          <ProvenanceMarker entry={entry} />
        </div>
        <button
          type="button"
          onClick={togglePin}
          aria-label={entry.pinned ? 'Unpin voice' : 'Pin voice'}
          aria-pressed={entry.pinned}
          data-testid={`voice-library-pin-${entry.voiceUuid}`}
          className={`w-8 h-8 grid place-items-center rounded-full transition-colors shrink-0 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 ${entry.pinned ? 'bg-peach text-on-peach' : 'text-ink/30 hover:text-ink hover:bg-ink/6'}`}
        >
          <IconStar className="w-4 h-4" />
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {entry.languageCode && (
          <Pill color="neutral">
            <span data-testid={`voice-library-language-${entry.voiceUuid}`}>
              {entry.languageCode}
            </span>
          </Pill>
        )}
        {engineChips.map(({ key, status }) => (
          <Pill key={key} color={ENGINE_STATUS_COLOR[key][status]}>
            <span data-testid={`voice-library-engine-${key}-${entry.voiceUuid}`}>
              {ENGINE_STATUS_LABEL[key][status]}
            </span>
          </Pill>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {entry.tags.map((tag) => (
          <span
            key={tag}
            data-testid={`voice-library-tag-${entry.voiceUuid}-${tag}`}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-ink/4 text-ink/70 border border-ink/10"
          >
            {tag}
            <button
              type="button"
              onClick={() => removeTag(tag)}
              aria-label={`Remove tag ${tag}`}
              data-testid={`voice-library-tag-remove-${entry.voiceUuid}-${tag}`}
              className="text-ink/40 hover:text-ink"
            >
              <IconClose className="w-2.5 h-2.5" />
            </button>
          </span>
        ))}
        <input
          type="text"
          value={tagDraft}
          onChange={(e) => setTagDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addTag();
            }
          }}
          placeholder="Add tag…"
          aria-label={`Add a tag to ${entry.name}`}
          data-testid={`voice-library-tag-input-${entry.voiceUuid}`}
          className="min-w-[80px] flex-1 px-2 py-0.5 rounded-full text-[11px] bg-canvas border border-dashed border-ink/15 focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          onClick={() => void playSample()}
          disabled={sampleLoading}
          aria-label={playing ? 'Stop preview' : 'Play preview'}
          data-testid={`voice-library-play-${entry.voiceUuid}`}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-ink/6 text-ink/80 hover:bg-magenta/15 hover:text-magenta disabled:opacity-50 disabled:cursor-wait transition-colors min-h-[44px] fine-pointer:min-h-0"
        >
          {sampleLoading ? (
            <IconSpinner className="w-3 h-3" />
          ) : playing ? (
            <IconPause className="w-3 h-3" />
          ) : (
            <IconPlay className="w-3 h-3" />
          )}
          <span>{sampleLoading ? 'Loading…' : playing ? 'Stop' : 'Preview'}</span>
        </button>
        {onEdit && (
          <button
            type="button"
            onClick={editLocked ? undefined : () => onEdit(entry)}
            aria-disabled={editLocked || undefined}
            aria-describedby={editLocked ? editHintId : undefined}
            data-testid={`voice-library-edit-${entry.voiceUuid}`}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-colors min-h-[44px] fine-pointer:min-h-0 ${editLocked ? 'text-ink/30 cursor-not-allowed' : 'text-ink/70 hover:text-ink hover:bg-ink/6'}`}
          >
            Edit
          </button>
        )}
        {onAssign && (
          <button
            type="button"
            onClick={assignHint ? undefined : () => onAssign(entry)}
            aria-disabled={assignHint ? true : undefined}
            aria-describedby={assignHint ? assignHintId : undefined}
            data-testid={`voice-library-assign-${entry.voiceUuid}`}
            className={`ml-auto px-3 py-1.5 rounded-full text-xs font-semibold transition-colors min-h-[44px] fine-pointer:min-h-0 ${assignHint ? 'text-ink/30 cursor-not-allowed' : 'text-ink/70 hover:text-ink hover:bg-ink/6'}`}
          >
            Assign
          </button>
        )}
        {entry.provenance === 'cloned' && (
          <button
            type="button"
            onClick={() => setConfirmRevokeOpen(true)}
            data-testid={`voice-library-revoke-${entry.voiceUuid}`}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold text-red-600/90 hover:bg-red-600/10 transition-colors min-h-[44px] fine-pointer:min-h-0 ${onAssign ? '' : 'ml-auto'}`}
          >
            Revoke
          </button>
        )}
        {onDelete && (
          <button
            type="button"
            onClick={() => onDelete(entry)}
            aria-label={`Delete ${entry.name}`}
            data-testid={`voice-library-delete-${entry.voiceUuid}`}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold text-red-600/90 hover:bg-red-600/10 transition-colors min-h-[44px] fine-pointer:min-h-0 ${onAssign || entry.provenance === 'cloned' ? '' : 'ml-auto'}`}
          >
            Delete
          </button>
        )}
      </div>
      {onEdit && editLocked && (
        <p
          id={editHintId}
          data-testid={`voice-library-edit-hint-${entry.voiceUuid}`}
          className="text-[11px] text-ink/60"
        >
          {CLONED_EDIT_HINT}
        </p>
      )}
      {onAssign && assignHint && (
        <p id={assignHintId} data-testid={assignHintId} className="text-[11px] text-ink/60">
          {assignHint}
        </p>
      )}
      {sampleError && (
        <p
          className="text-[11px] text-red-600/90 font-medium"
          data-testid={`voice-library-play-error-${entry.voiceUuid}`}
        >
          ⚠ {sampleError}
        </p>
      )}
      {/* User-directed fix (fs-38 Wave 3b2) — revoke now also erases the
          person's original recording, an irreversible action, so it gets a
          real two-step confirm (matching the app's other destructive-action
          dialogs, e.g. library-grid's book delete) instead of the previous
          window.confirm. The copy states every consequence up front: the
          voice stops working, the recording + everything derived from it is
          gone for good, it can't be undone, and any character currently cast
          to it will fail to render until reassigned. */}
      <ConfirmDialog
        open={confirmRevokeOpen}
        eyebrow="Revoke"
        title={`Revoke "${entry.name}"?`}
        icon={<IconWarning className="w-4 h-4" />}
        variant="danger"
        body={
          <div className="space-y-2">
            <p>
              &ldquo;{entry.name}&rdquo; will stop working immediately — it can no longer be used
              or played.
            </p>
            <p>
              The original recording and the voice built from it are permanently deleted.
              Chapters you&rsquo;ve already generated keep the voice until you re-cast that
              character and regenerate them. Audiobooks you&rsquo;ve already exported or
              synced, share clips and phone downloads keep the voice too.
            </p>
            <p>
              Any character currently cast to &ldquo;{entry.name}&rdquo; will fail to render
              until reassigned to another voice.
            </p>
            <p className="text-red-700/80 font-medium">This can&rsquo;t be undone.</p>
          </div>
        }
        confirmLabel="Revoke & delete recording"
        onConfirm={confirmRevoke}
        onClose={() => setConfirmRevokeOpen(false)}
      />
    </div>
  );
}

/* #4874 — short labels for the consent line; the stored values are not
   reader-facing. */
const RELATIONSHIP_LABEL: Record<
  NonNullable<VoiceLibraryEntry['consent']>['relationship'],
  string
> = {
  self: 'Own voice',
  'family-with-permission': 'Family member',
  'guardian-of-minor': 'Child, as guardian',
};

/* Quiet provenance marker — all three branches land now (task-15 brief),
   though only `designed` was exercised in Wave 1. `cloned` lands with
   Task 13 (badge + consent summary); `imported` still arrives with
   import. */
function ProvenanceMarker({ entry }: { entry: VoiceLibraryEntry }) {
  const cloneName = useAppSelector((s) =>
    entry.clonedFrom
      ? s.voiceLibrary.entries.find((e) => e.voiceUuid === entry.clonedFrom)?.name
      : undefined,
  );
  switch (entry.provenance) {
    case 'designed':
      return (
        <p
          data-testid={`voice-library-provenance-${entry.voiceUuid}`}
          className="text-[10px] uppercase tracking-wide text-ink/60 font-semibold"
        >
          My voice
        </p>
      );
    case 'cloned': {
      const clonedState = deriveClonedVoiceState(entry);
      return (
        <span
          data-testid={`voice-library-provenance-${entry.voiceUuid}`}
          className="inline-flex items-center gap-2 text-xs text-ink/70"
        >
          <VoiceProvenanceBadge slot={{ name: '', provenance: 'cloned' }} />
          {entry.clonedFrom ? (
            <span data-testid={`voice-library-copyof-${entry.voiceUuid}`}>
              {cloneName ? `Copy of ${cloneName}` : 'Copy of a cloned voice'}
            </span>
          ) : (
            entry.consent && (
              <span>
                {entry.consent.personName} · {RELATIONSHIP_LABEL[entry.consent.relationship]}
              </span>
            )
          )}
          {clonedState && (
            <Pill color={clonedState === 'broken' ? 'danger' : 'warning'}>
              <span data-testid={`voice-library-clonestate-${entry.voiceUuid}`}>
                {clonedState === 'broken' ? 'Needs attention' : 'Will re-derive'}
              </span>
            </Pill>
          )}
        </span>
      );
    }
    case 'imported':
      // Wave 3 — imported-voice provenance treatment lands with import.
      return null;
  }
}

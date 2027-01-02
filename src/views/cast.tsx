import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  IconLink,
  IconAlertTri,
  IconChevR,
  IconSearch,
  IconCheck,
  IconPlay,
  IconPause,
  IconSpinner,
  IconClose,
} from '../lib/icons';
import {
  SectionLabel,
  MixedHeading,
  Avatar,
  Pill,
  VoiceSwatch,
  CarriedBadge,
  PrimaryButton,
} from '../components/primitives';
import { VariantGlyphStrip } from '../components/variant-glyph-strip';
import {
  resolveVoiceStatus,
  statusFilterKeys,
  rendersInQwen,
  usedEmotionsByCharacter,
  countMissingVariants,
  type StatusPillColor,
} from '../lib/voice-status';
import { setTierForCast } from '../lib/cast-tier';
import { VoiceLibraryPanel } from '../components/voice-library-panel';
import type {
  Character,
  Voice,
  DriftEvent,
  CharColor,
  TtsModelKey,
  TtsEngine,
  Sentence,
} from '../lib/types';
import { useStore } from 'react-redux';
import { useAppSelector, useAppDispatch, type RootState } from '../store';
import { selectHoldsBook } from '../store/open-book';
import { useLocalAnalyzerGuard } from '../hooks/use-local-analyzer-guard';
import { designWillGeneratePersona } from '../lib/design-persona';
import { voicesActions } from '../store/voices-slice';
import { castActions, selectCastTierByCharacterId } from '../store/cast-slice';
import type { OrphanedCharacterFallback } from '../store/cast-slice';
import { castDesignActions } from '../store/cast-design-slice';
import { notificationsActions } from '../store/notifications-slice';
import { bookMetaActions, selectProsodyEnabled } from '../store/book-meta-slice';
import { distinctDriftChapterCount } from '../store/revisions-slice';
import {
  handleCastIdentityBusy,
  rehydrateCastAfterAnalysis,
  mergeKeepingSaves,
  SAVE_FAILED_BEFORE_MERGE,
} from '../store/cast-gate';
import { copyVoiceFlow } from '../store/copy-voice-flow';
import { lastVoiceQuestion, type LastVoice } from '../lib/last-voice-text';
import { useLastVoiceAsk } from '../components/use-last-voice-ask';
import { assignPresetFlow, cardRefusal, type PresetQuestion } from '../store/assign-preset-flow';
import { PickQuestionDialog } from '../components/pick-question-dialog';
import type { Series } from '../components/series-choice';
import { useSamplePlayback } from '../lib/use-sample-playback';
import { playSampleWithAutoLoad } from '../lib/play-sample-with-auto-load';
import { sampleScopeFor } from '../lib/sample-scope';
import {
  resolveDisplayTtsVoice,
  rowSampleSubject,
  resolveTtsVoiceForCharacter,
} from '../lib/tts-voice-mapping';
import { gradientForTtsVoice } from '../lib/voice-palette';
import {
  ALL_TTS_ENGINES,
  TTS_MODEL_OPTIONS,
  engineForModelKey,
  modelKeyForEngineChoice,
} from '../lib/tts-models';
import { findVoiceForCharacter } from '../lib/voice-character-link';
import { buildCharacterHint } from '../lib/build-character-hint';
import { CompareCastModal } from '../modals/compare-cast-modal';
import { ConfirmDialog } from '../modals/confirm-dialog';
import { StaleAudioBanner } from '../components/stale-audio-banner';
import {
  CastEditsPausedBanner,
  pausedControlProps,
  useCastReadOnly,
} from '../components/cast-edits-paused-banner';
import { QwenStatusNotice } from '../components/qwen-status-notice';
import { DesignScopePicker } from '../components/design-scope-picker';
import { MergeSuggestionCard } from '../components/merge-suggestion-card';
import { api } from '../lib/api';
import type { MergeSuggestion } from '../lib/api';
import type { CastDesignScope } from '../store/cast-design-slice';
import { buildVariantTasks, variantWorkCounts } from '../lib/variant-tasks';
import { compareCastRows, UNKNOWN_BUCKET_IDS, normaliseIdKey } from '../lib/cast-sort';
import { NARRATOR_CHARACTER_IDS } from '../lib/narrator-ids';

interface Props {
  characters: Character[];
  setCharacters: (next: Character[] | ((prev: Character[]) => Character[])) => void;
  library: Voice[];
  /** fs-34 — the book's attributed sentences, used to count, per character, how
      many distinct per-quote emotions still lack a designed Qwen variant
      ("N tags need a variant"). Optional; absent → no count shown. */
  sentences?: Sentence[];
  title?: string | null;
  /** fe-16 — BCP-47 language of the open book (default 'en'). When it isn't
      English the cast view shows the Qwen design banner and auto-loads Qwen,
      since non-English books are Qwen-locked and every speaking character
      needs a designed voice before it can be generated. */
  bookLanguage?: string;
  /** fs-60 — TTS engines eligible for this book's language, from the API.
      Drives whether the non-English banner's second sentence says
      "undesigned characters can't be generated" (Qwen is the only eligible
      engine) or "fall back to a generic Coqui voice" (Coqui-eligible
      languages, e.g. ru/es/fr/de/zh/ja) — see `qwenOnly` below. */
  eligibleTtsEngines?: readonly TtsEngine[];
  onOpenProfile: (id: string | null) => void;
  onShowMatchDetail: (id: string) => void;
  driftEvents: DriftEvent[];
  /* When called with no argument, opens the modal on the full list
     (top-banner entry). When called with a characterId, scopes the
     modal to that character — pill click on a cast row. */
  onShowDrift: (characterId?: string) => void;
  /** fe-46 — advances the flow to the manuscript view. Always visible, never
      disabled — the voice-readiness gate lives at generation start, not at
      this navigation step. */
  onContinueToManuscript: () => void;
}

/* fe-16 — module-level stable empty map so the fallback selector returns the
   SAME reference across renders when the slice field is absent (pre-fe-16
   preloaded test stores), keeping the selector cheap. */
const EMPTY_FALLBACK_MAP: Record<string, string> = {};

/* Same stable-reference trick as EMPTY_FALLBACK_MAP above, for the
   orphaned-characterId fallback map. Value type imported from cast-slice.ts
   (fix round 2 review finding 6) rather than re-declared here — a local
   re-declaration is exactly the drift Task 16 left (a stale, unexported
   two-field shape) that Task 17 had to repair once this view started
   reading values instead of just keys. */
const EMPTY_ORPHANED_FALLBACK_MAP: Record<string, OrphanedCharacterFallback> = {};

/* F5 (fix round 2, #2163) — an ALLOWLIST of the resolution tiers that mean
   "the rendered bytes may be stale," per #2107's ruling (same register,
   the A22 row) that only the `'exact'` tier means the audio is fine. The
   render-time gate below used to be the denylist `resolution !==
   'unresolved'` — a tautology against THIS map's own 3-value union (only
   `'alias' | 'normalised' | 'unresolved'` ever reach it, so "not
   unresolved" and "alias or normalised" coincide today), which is exactly
   why measuring it against the real defect (widening the gate to a
   catch-all, `{true && (`) left both the unit test and the 7-test
   Playwright spec green — nothing in either asserted the note was ever
   CONDITIONAL, only that it appeared for the two tiers that already do. An
   allowlist keyed on the tiers that actually mean "may be stale" doesn't
   silently inherit a future tier this map might carry that means "the
   bytes are fine" (mirroring `'exact'` on the richer four-tier union
   `segments-io.ts`/`cast-reject-orphan.ts` use) the way the denylist would. */
const STALE_AUDIO_RESOLUTIONS: ReadonlySet<OrphanedCharacterFallback['resolution']> = new Set([
  'alias',
  'normalised',
]);

/* #2092/#2089 D4 — one "Not <Name> · Undo" chip per rejectedAgainst target,
   shared by BOTH banner sections (needs-decision and auto-reconciled): the
   field lives on the orphan-map entry, not the section, so one component
   serves both `<li>`s rather than duplicating this JSX. Not role="status" —
   trap 6 (fix round 3's finding on the sibling toggle button, restated in
   this issue's own brief): a live-region role on a button's only text
   excludes that content from the button's accessible-name computation,
   leaving the button with NO accessible name at all. The Undo button's name
   comes from its own text content instead. */
/* Owns the design-start guard for the Design full cast block, so its pending prompt lives and dies
   with that block: if the block unmounts mid-prompt (any route but Wait) the prompt goes with it
   instead of resurfacing, with a stale start callback, when the block returns. */
function DesignGuardHost({ children }: { children: (guard: (proceed: () => void) => void) => ReactNode }) {
  const { guard, modal } = useLocalAnalyzerGuard({ purpose: 'design' });
  return (
    <>
      {children(guard)}
      {modal}
    </>
  );
}

function OrphanRejectedChips({
  orphanedId,
  targets,
  characters,
  busyId,
  readOnly,
  onUndo,
}: {
  orphanedId: string;
  targets: string[] | undefined;
  characters: Character[];
  busyId: string | null;
  /** R57 — the cast is read-only: the undo (DELETE reject-orphan-match) is refused (R55). */
  readOnly: boolean;
  onUndo: (orphanedId: string, characterId: string) => void;
}) {
  /* Finding B (#2133 comment) — `rejectedPairsGoverning`'s rule 1 has no
     liveness check on `to` (`cast-resolve.ts:282`), so a target can name an
     id that's no longer in the live cast (e.g. folded into another
     character since the reject). The pair is already inert for resolution
     either way, and Undo for a dead target 404s forever (there's no live
     character for the DELETE route to find) — hide the chip client-side
     rather than render a permanently-broken button. */
  const liveTargets = targets?.filter((targetId) => characters.some((c) => c.id === targetId));
  if (!liveTargets?.length) return null;
  return (
    <>
      {liveTargets.map((targetId) => {
        const name = characters.find((c) => c.id === targetId)?.name ?? targetId;
        return (
          <span
            key={targetId}
            data-testid={`orphaned-rejected-chip-${orphanedId}-${targetId}`}
            className="inline-flex items-center gap-1 rounded-full bg-ink/10 px-2 py-1 text-xs text-ink/70"
          >
            Not {name}
            <button
              type="button"
              disabled={busyId === orphanedId}
              onClick={() => onUndo(orphanedId, targetId)}
              aria-label={`Undo "not ${name}" for "${orphanedId}"`}
              {...pausedControlProps(readOnly)}
              className={`min-h-[44px] fine-pointer:min-h-0 min-w-[44px] fine-pointer:min-w-0 underline decoration-dotted disabled:opacity-40 disabled:cursor-not-allowed ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}
            >
              Undo
            </button>
          </span>
        );
      })}
    </>
  );
}

/* #2129 — ONE component, rendered twice (auto-reconciled/current and
   auto-reconciled/stale). The body (per-row markup, the reject chips, the
   resolved-name lookup) is identical between the two sections; only the
   entry list, the headline and the disclosure ids differ. A hand-copied
   second block is what lets the two drift, which is the same defect shape
   one level up from the one this whole lane closes.

   Declared at MODULE scope (like `OrphanRejectedChips` above), not nested
   inside `CastView`'s render body — a component function re-declared on
   every parent render gets a NEW identity each time, and React remounts
   (not reconciles) a subtree whose element `type` changed between renders.
   A nested version breaks the very interaction this component exists for:
   clicking the disclosure toggle (or the reject/undo buttons inside it)
   triggers a `CastView` re-render, which would swap in a fresh
   `AutoReconciledSection` identity and force-unmount the old DOM node
   out from under the click — observed directly as a toggle whose
   `aria-expanded` never flips and a reject button whose disabled state
   never sticks. Takes `characters`/`busyId`/the two handlers as props
   instead of closing over them. */
function AutoReconciledSection({
  entries,
  open,
  onToggle,
  headline,
  slug,
  showTopBorder,
  characters,
  busyId,
  readOnly,
  onReject,
  onUndo,
}: {
  entries: Array<[string, OrphanedCharacterFallback]>;
  open: boolean;
  onToggle: () => void;
  headline: string;
  slug: string; // 'current' | 'stale' — makes every id unique
  showTopBorder: boolean;
  characters: Character[];
  busyId: string | null;
  /** R57 — the cast is read-only: reject and undo are refused by the server (R55). */
  readOnly: boolean;
  onReject: (orphanedId: string, targetCharacterId: string) => void;
  onUndo: (orphanedId: string, characterId: string) => void;
}) {
  if (!entries.length) return null;
  const listId = `orphaned-auto-reconciled-${slug}-list`;
  return (
    <div className={showTopBorder ? 'border-t border-amber-200/60' : ''}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        /* Only set while expanded: the <ul> doesn't exist in the DOM at
           all while collapsed (conditionally mounted, not just hidden), so
           an unconditional aria-controls would reference a
           currently-absent id in the common (collapsed) state. */
        aria-controls={open ? listId : undefined}
        className="w-full min-h-[44px] fine-pointer:min-h-0 flex items-center justify-between gap-2 p-4 text-left"
      >
        {/* NOT role="status" — fix round 3: a live-region role on the
            button's only text leaves the button with no accessible name at
            all. Carried over verbatim from the block being replaced.

            The COUNT lives in the collapsed header: an operator must be
            able to read how much work is outstanding without expanding
            anything. */}
        <span className="text-sm font-semibold text-ink/80">
          {entries.length} character id{entries.length === 1 ? '' : 's'} {headline}
        </span>
        <IconChevR
          className={`w-3.5 h-3.5 text-ink/50 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
        />
      </button>
      {open && (
        <ul id={listId} data-testid={`orphaned-auto-reconciled-${slug}`} className="flex flex-col gap-2 px-4 pb-4">
          {entries.map(([orphanedId, info]) => {
            const resolvedName =
              characters.find((c) => c.id === info.resolvedCharacterId)?.name ?? info.resolvedCharacterId;
            return (
              <li
                key={orphanedId}
                data-testid={`orphaned-row-${orphanedId}`}
                className="flex flex-wrap items-center gap-2 rounded-2xl bg-white/60 px-3 py-2"
              >
                <span className="font-mono text-xs text-ink/80">&quot;{orphanedId}&quot;</span>
                <IconChevR className="w-3 h-3 text-ink/40" />
                <span className="text-xs text-ink/80">{resolvedName}</span>
                <span className="text-xs text-ink/60">
                  {info.segments} segment{info.segments === 1 ? '' : 's'}
                </span>
                {/* #2129, widened by I2 (fix round, #2163) — any non-exact
                    resolution answers "does this id resolve today?", not
                    "was the rendered audio ever produced under the resolved
                    voice?" — `repair-cast-id-drift.mjs` can (and does) list
                    these same rows as damage needing a re-render. Gated on
                    the STALE_AUDIO_RESOLUTIONS allowlist AND `audioCurrent`
                    (F2, PR #2244 review gate) — the allowlist alone is
                    unconditionally true for every row in BOTH sections
                    (`autoReconciledCurrent`/`autoReconciledStale` both
                    already filter to `resolution !== 'unresolved'`, and
                    `'unresolved'` is the only tier STALE_AUDIO_RESOLUTIONS
                    excludes), so the note used to render under the "audio is
                    current" headline too, contradicting it outright. A row
                    only reaches the "current" section when its OWN
                    `audioCurrent` is `'true'`, so gating on that directly —
                    rather than on which section/slug rendered it — keeps
                    this one component correct regardless of which caller
                    passes it entries. */}
                {STALE_AUDIO_RESOLUTIONS.has(info.resolution) && info.audioCurrent !== 'true' && (
                  <span
                    data-testid={`orphaned-alias-audio-note-${orphanedId}`}
                    className="text-xs text-amber-700"
                  >
                    resolves now — existing audio may still need a re-render
                  </span>
                )}
                <button
                  type="button"
                  disabled={busyId === orphanedId || !info.resolvedCharacterId}
                  onClick={() => info.resolvedCharacterId && onReject(orphanedId, info.resolvedCharacterId)}
                  {...pausedControlProps(readOnly)}
                  className={`min-h-[44px] fine-pointer:min-h-0 px-3 py-1.5 rounded-full bg-amber-100 hover:bg-amber-200 disabled:opacity-40 disabled:cursor-not-allowed text-amber-900 text-xs font-semibold ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}
                >
                  Not the same character
                </button>
                <OrphanRejectedChips
                  orphanedId={orphanedId}
                  targets={info.rejectedAgainst}
                  characters={characters}
                  busyId={busyId}
                  readOnly={readOnly}
                  onUndo={onUndo}
                />
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/* F1 (fix round, CRITICAL) — mirrors the server's own reserved-bucket
   alias-SOURCE set (`NORMALISED_RESERVED_SOURCE_BUCKET_IDS`,
   `server/src/routes/cast-link-orphan.ts`) for the client-side disable: a
   needs-decision row's own id (`orphanedId`) is a shared minor-cast fold
   bucket, never one addressable character, so "Link to this character" is
   disabled outright for that ROW regardless of which candidate is picked —
   see the server route's doc comment for the full hazard writeup. F4 —
   compared through `normaliseIdKey`, not raw `Set.has()`, so a
   case/separator-drifted spelling (`Unknown_Male`) is still caught. */
const NORMALISED_RESERVED_SOURCE_BUCKET_IDS = new Set([...UNKNOWN_BUCKET_IDS].map(normaliseIdKey));

/** N2 (review round) — mirrors the server's own `NORMALISED_NARRATOR_IDS`
    rule: a narrator-id row (`orphanedId` is `narrator`/`char-narrator`) is
    disabled as the alias SOURCE only when the picked candidate is NOT
    itself a narrator id — `narrator` <-> `char-narrator` names one
    character (a documented promotion, see the server route's doc comment),
    a legitimate one-to-one reconciliation, whereas `narrator` -> an ordinary
    character would hand ALL narration to that person. See the server
    route's `NORMALISED_NARRATOR_IDS` doc comment for the full reasoning. */
const NORMALISED_NARRATOR_IDS = new Set([...NARRATOR_CHARACTER_IDS].map(normaliseIdKey));

/* Canonical order for the status-filter chips — lifecycle labels (engine
   order: Qwen design → preset states), then 'Unset', then the 'Reused'
   provenance chip last. Absent statuses are skipped, so a given cast only
   shows chips for the statuses it actually contains. */
const CHIP_ORDER = [
  'Needs voice',
  'Designed',
  'Sampled',
  'Generated',
  'Matched',
  'Tuned',
  'Locked',
  'Unset',
  'Reused',
  /* fs-25 / fs-34 — variant capability chips, last. */
  'Variants',
  'Needs variants',
];

/* Display labels for chips whose internal key differs from the chip text.
   The key stays stable (it flows through statusFilters + statusFilterKeys);
   only the displayed text changes. */
const CHIP_LABELS: Record<string, string> = {
  Variants: 'Has variants',
  Reused: 'Carried',
};

export function CastView({
  characters,
  setCharacters,
  library,
  sentences,
  title,
  bookLanguage = 'en',
  eligibleTtsEngines = ALL_TTS_ENGINES,
  onOpenProfile,
  onShowMatchDetail,
  driftEvents,
  onShowDrift,
  onContinueToManuscript,
}: Props) {
  /* fs-34 — index used emotions per character ONCE (not per row) for the
     "N tags need a variant" cast-row count. */
  const usedEmotions = useMemo(() => usedEmotionsByCharacter(sentences ?? []), [sentences]);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [query, setQuery] = useState('');
  /* fe-16 — non-English books are Qwen-locked. On entry, eagerly load Qwen so
     the user isn't blocked on a manual ModelControlPill load before designing
     voices. One-shot (guarded ref), gated on the install probe so we never try
     to load an uninstalled engine, and fully non-blocking — failures stay
     silent (the banner already tells the user what to do). */
  const isNonEnglish = bookLanguage !== 'en';
  /* fs-60 — mirrors profile-drawer.tsx's `lockedToQwen`: true only when Qwen
     is the SOLE eligible engine for this book's language (no Coqui/Kokoro
     fallback installed for it). For Coqui-eligible languages (ru/es/fr/de/zh/ja)
     this is false — undesigned characters fall back to Coqui instead of
     failing. */
  const qwenOnly = eligibleTtsEngines.length === 1 && eligibleTtsEngines[0] === 'qwen';
  const qwenAutoLoadFired = useRef(false);
  useEffect(() => {
    if (!isNonEnglish || qwenAutoLoadFired.current) return;
    qwenAutoLoadFired.current = true;
    let alive = true;
    void (async () => {
      try {
        const res = await fetch('/api/qwen/detect');
        if (!res.ok) return;
        const body = (await res.json()) as { installed: boolean };
        if (alive && body.installed) await api.loadSidecar({ engine: 'qwen' });
      } catch {
        /* Probe/load unreachable → stay silent; the banner already guides. */
      }
    })();
    return () => {
      alive = false;
    };
  }, [isNonEnglish]);
  /* Voice-matching status filter (multi-select, OR). Each entry is a key
     emitted by `statusFilterKeys` — a lifecycle label ('Needs voice',
     'Generated', …), 'Unset', or 'Reused'. Empty = show all. */
  const [statusFilters, setStatusFilters] = useState<string[]>([]);
  /* Plan 81 wave 3 — the same showLibrary state drives the desktop
     aside (default visible) AND the mobile/tablet bottom-sheet
     (default hidden — opens on Library-pill tap). Lazy init on
     window.innerWidth so the sheet doesn't pop open on phone load.
     SSR-safe: jsdom + tests always hit the desktop default since
     they don't define matchMedia at this code path. */
  const [showLibrary, setShowLibrary] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    return window.innerWidth >= 1024;
  });
  const [draggingVoiceId, setDraggingVoiceId] = useState<string | null>(null);
  const [dropTargetCharId, setDropTargetCharId] = useState<string | null>(null);
  /* Plan 81 wave 4 — touch-friendly assignment mode (additive to drag-drop).
     When a user taps "Assign" on a voice card, assigningVoice holds the
     captured voice; tapping any character row applies it via the same
     handleDrop code path. Cancelled via the sticky banner's Cancel button,
     by tapping the same Assign pill again, or by completing the assignment. */
  const [assigningVoice, setAssigningVoice] = useState<Voice | null>(null);
  /* #6243 — the Assign waiting on "replace this voice?", and the one-copy-at-a-time guard. */
  /* #6391 — an Assign of a preset voice that the server asks about first. */
  const [pickAsk, setPickAsk] = useState<
    (PresetQuestion & { bookId: string; charId: string; voice: Voice }) | null
  >(null);
  const [pickBusy, setPickBusy] = useState(false);
  const [replaceAsk, setReplaceAsk] = useState<{
    bookId: string;
    charId: string;
    voice: Voice;
    lastVoice?: LastVoice;
  } | null>(null);
  const copyingVoice = useRef(false);
  const [selectedCharIds, setSelectedCharIds] = useState<string[]>([]);
  const [compareIds, setCompareIds] = useState<[string, string] | null>(null);
  /* PR4 — bulk tier pin/reset dialog state */
  const [pinDialogOpen, setPinDialogOpen] = useState(false);
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const ttsModelKey = useAppSelector((s) => s.ui.ttsModelKey);
  const personaWriter = useAppSelector((s) => s.account?.personaWriter);
  const ttsEngine = engineForModelKey(ttsModelKey);
  /* "Design full cast" — the open book + the in-flight bulk-design snapshot. */
  const bookId = useAppSelector((s) => (s.ui.stage.kind === 'ready' ? s.ui.stage.bookId : null));
  const designActive = useAppSelector((s) => s.castDesign.active);
  /* #3084 W4 — a persona engine on the Voice engine's card pauses a running render first. */
  /* fe-16 — per-character render-time fallback engine (Qwen → Kokoro), hydrated
     from book-state. Threaded into resolveVoiceStatus so a character that
     actually rendered in Kokoro shows "Fallback (Kokoro)" instead of its
     design-lifecycle pill. */
  const renderedFallbackByCharacter = useAppSelector(
    (s) => s.cast.renderedFallbackByCharacter ?? EMPTY_FALLBACK_MAP,
  );
  /* #2023 — orphaned characterId → who actually rendered it, hydrated from
     book-state alongside renderedFallbackByCharacter above. Surfaced as an
     advisory banner below (never a per-row pill: an orphaned id has no cast
     row of its own to attach one to). */
  const orphanedCharacterFallbacks = useAppSelector(
    (s) => s.cast.orphanedCharacterFallbacks ?? EMPTY_ORPHANED_FALLBACK_MAP,
  );
  /* #2040 Task 17 — split the orphan map into the banner's two sections.
     Auto-reconciled (resolution 'alias' | 'normalised') already carries a
     resolvedCharacterId; needs-decision ('unresolved') has none — the user
     picks a live candidate to compare against instead (spec §4.6's "closest
     candidate" is deliberately NOT computed here, see Task 17's report —
     Task 18 owns candidate ranking for the repair script, and a second
     ranker here would duplicate logic that must agree with it). */
  const orphanedEntries = useMemo(
    () =>
      Object.entries(orphanedCharacterFallbacks).sort(([a], [b]) => a.localeCompare(b)),
    [orphanedCharacterFallbacks],
  );
  /* #2129 — the auto-reconciled bucket splits by AUDIO CURRENCY, a different
     question from `resolution`. Before this split, an id that resolves through
     the id-history side-table was filed as "auto-reconciled, nothing to do"
     while `repair-cast-id-drift.mjs` listed every one of its rendered segments
     as damage — two surfaces, two answers, same id. Both now read
     `audioCurrent`, which the server computes with the SAME predicate the
     repair pass calls (plan 278 invariant 7, extended from ranking to
     currency).

     `'unknown'` buckets with `'false'`: the operator's action is identical
     (re-render the chapter), so a third top-level section would encode a
     distinction they cannot act on differently. The per-row detail still says
     which it is. */
  const autoReconciledCurrent = useMemo(
    () => orphanedEntries.filter(([, v]) => v.resolution !== 'unresolved' && v.audioCurrent === 'true'),
    [orphanedEntries],
  );
  const autoReconciledStale = useMemo(
    () => orphanedEntries.filter(([, v]) => v.resolution !== 'unresolved' && v.audioCurrent !== 'true'),
    [orphanedEntries],
  );
  const needsDecisionOrphans = useMemo(
    () => orphanedEntries.filter(([, v]) => v.resolution === 'unresolved'),
    [orphanedEntries],
  );
  const [autoReconciledCurrentOpen, setAutoReconciledCurrentOpen] = useState(false);
  const [autoReconciledStaleOpen, setAutoReconciledStaleOpen] = useState(false);
  /* Per-row candidate picked from the live cast, for a needs-decision row's
     "Not the same character" action — keyed by orphaned id. Controlled
     useState toggle for the auto-reconciled disclosure rather than native
     <details>/<summary>, matching settings-accordion.tsx's precedent: a
     <summary> click is unreliable to stopPropagation against for the
     buttons nested inside it. */
  const [orphanRejectCandidate, setOrphanRejectCandidate] = useState<Record<string, string>>({});
  const [orphanRejectBusyId, setOrphanRejectBusyId] = useState<string | null>(null);
  /* PR4 — read pinned tiers from the store so the roster badge updates live
     after dispatch(castActions.updateCharacter). The store is the single
     source of truth for ttsModelKey after a bulk pin or reset. */
  const storedTiers = useAppSelector(selectCastTierByCharacterId);
  const dispatch = useAppDispatch();
  const store = useStore<RootState>();
  /* Plan 291 (#4031) — the cast is read-only while a re-analysis runs: what
     writes the cast slice (voice assign, compare) is disabled; the route-backed
     controls stay live, except the cast-identity ones the server refuses mid-run
     (R55): the merge-suggestion accept and the orphan link / reject / undo (R57). */
  const readOnly = useCastReadOnly();
  /* #2040 Task 17 — "not the same character" for either banner section.
     targetCharacterId is the resolvedCharacterId for an auto-reconciled row,
     or the user-picked live candidate for a needs-decision row. Writes the
     rejection to the server (durable, pair-scoped: cast-id-history.json's
     `rejectedPairs` + a one-sided notLinkedTo edge — #2092/#2089 D1), then
     mirrors it into redux via TWO dispatches: applyOrphanRejection (applies
     the server's own post-write resolution and pushes targetCharacterId
     onto rejectedAgainst, for the "Not <Name> · Undo" chip) and
     applyNotLinked (the notLinkedTo mirror onto the live character — reused
     as-is; the matcher it feeds ignores bookId, so a same-book edge binds
     correctly even though the action was designed for cross-book pairs). */
  async function handleRejectOrphanMatch(orphanedId: string, targetCharacterId: string) {
    if (!bookId || !targetCharacterId || readOnly) return;
    setOrphanRejectBusyId(orphanedId);
    try {
      const res = await api.rejectOrphanMatch({ bookId, characterId: targetCharacterId, orphanedId });
      if (!selectHoldsBook(store.getState(), bookId)) return; // #3519
      dispatch(
        castActions.applyOrphanRejection({
          orphanedId,
          characterId: targetCharacterId,
          resolution: res.resolution,
          resolvedCharacterId: res.resolvedCharacterId,
        }),
      );
      dispatch(
        castActions.applyNotLinked({
          characterId: targetCharacterId,
          otherBookId: bookId,
          otherCharacterId: orphanedId,
        }),
      );
      /* Reset the needs-decision row's candidate select — a no-op for the
         auto-reconciled section, which has no select. */
      setOrphanRejectCandidate((prev) => ({ ...prev, [orphanedId]: '' }));
      dispatch(
        notificationsActions.pushToast({
          dedupeKey: `orphan-reject-${orphanedId}`,
          kind: 'info',
          message: `Marked "${orphanedId}" as a different character.`,
        }),
      );
    } catch (err) {
      /* R57 — refused while an analysis runs (R55): the read-only path. */
      if (dispatch(handleCastIdentityBusy(bookId, err))) return;
      const msg = err instanceof Error ? err.message : String(err);
      dispatch(
        notificationsActions.pushToast({
          dedupeKey: `orphan-reject-error-${orphanedId}`,
          kind: 'error',
          message: msg,
        }),
      );
    } finally {
      setOrphanRejectBusyId(null);
    }
  }

  /* F2/F5 (fix round) — split out of handleUndoOrphanRejection below. The
     busy-flag set/clear used to live INSIDE that function, so the nested
     reuse from handleLinkOrphanMatch (decision 1, below) cleared
     `orphanRejectBusyId` the moment the undo settled — re-enabling every
     control on the row (F5: including "Not the same character", whose own
     disable condition the undo had just cleared) for the whole window
     before the link POST even started, letting a second click race a
     reject against the in-flight link. This core function owns none of
     that state — only the wrapper below (the chip's own standalone caller)
     does — and its OWN error handling is unchanged from before the split:
     still caught and toasted here, never rethrown. What's new is the
     return value (F2): true on success, false on failure, so a caller that
     needs to know whether it's safe to proceed (handleLinkOrphanMatch) can
     ask, instead of the old `await`-that-proves-nothing shape where the
     error was swallowed internally and the caller's `await` completed
     either way. */
  async function performUndoOrphanRejection(
    orphanedId: string,
    targetCharacterId: string,
  ): Promise<boolean> {
    if (!bookId) return false;
    try {
      const res = await api.undoRejectOrphanMatch({
        bookId,
        characterId: targetCharacterId,
        orphanedId,
      });
      if (!selectHoldsBook(store.getState(), bookId)) return true; // #3519 — saved; not on screen
      dispatch(
        castActions.undoOrphanRejection({
          orphanedId,
          characterId: targetCharacterId,
          resolution: res.resolution,
          resolvedCharacterId: res.resolvedCharacterId,
        }),
      );
      /* Round 4 review, cheap 5 — `?? []` defends a response missing the
         (contractually required) field: without it, a malformed/legacy
         response would throw HERE, after `undoOrphanRejection` above has
         already dispatched — the row would read as undone while the
         notLinkedTo mirror silently never ran, surfaced only as an error
         toast rather than a clean all-or-nothing failure. */
      for (const removed of res.removedFrom ?? []) {
        dispatch(
          castActions.removeNotLinked({
            characterId: targetCharacterId,
            otherBookId: bookId,
            otherCharacterId: removed,
          }),
        );
        /* F5 (fix round 5) — `removed` can name a DIFFERENT row than the one
           clicked (the normalised-tier collision shape: one governing pair
           surfaces a chip on both 'the_torment' and 'The-Torment'). The
           clicked row is already handled above by the real
           `undoOrphanRejection` dispatch; this clears the SAME stale chip
           off every OTHER row `removedFrom` names, using the data already on
           the wire instead of waiting for the next hydrate. */
        if (removed !== orphanedId) {
          dispatch(
            castActions.clearOrphanRejectedAgainst({
              orphanedId: removed,
              characterId: targetCharacterId,
            }),
          );
        }
      }
      /* C1 (fix round 1) shipped the server half of supersededByOther;
         review round 2's "Also fix" is this half — the toast fired the same
         unqualified "Undid…" message whether the forgotten alias was
         actually restored or (C1) correctly skipped because a newer,
         unrelated re-analysis has since recorded a different one. Name
         that alias's target so the user understands why the row didn't
         visibly change, instead of Undo reading as a silent no-op. Round 3
         (M-6/M-7) — `supersededByOther` is now an array (more than one
         removed pair can each skip independently) and the message also
         says so when more than one pair was removed by this single click,
         rather than reading as though only `orphanedId` itself moved. */
      const otherNames = (res.supersededByOther ?? []).map(
        (id) => characters.find((c) => c.id === id)?.name ?? id,
      );
      /* #2161 — the sibling of the C1 note just above, for the other reason
         a forgotten alias can fail to come back: its own target quietly
         stopped being a live cast id (rather than being superseded by a
         DIFFERENT newer one). Without this, the toast read identically to a
         fully successful undo, silently implying the alias came back when
         it did not. */
      const deadTargetIds = res.targetNotLive ?? [];
      const removedFrom = res.removedFrom ?? [];
      const multiNote =
        removedFrom.length > 1 ? ` (undid ${removedFrom.length} rejected spellings of this id)` : '';
      const notes: string[] = [];
      if (otherNames.length) {
        notes.push(
          `its previous alias now points to ${otherNames.map((n) => `"${n}"`).join(' / ')}, so that was left as-is`,
        );
      }
      if (deadTargetIds.length) {
        notes.push(
          `its previous alias (${deadTargetIds.map((id) => `"${id}"`).join(' / ')}) no longer exists, so it was not restored`,
        );
      }
      const aliasNote = notes.length ? ` — ${notes.join('; and ')}.` : '.';
      const message = `Undid "not the same character" for "${orphanedId}"${multiNote}${aliasNote}`;
      dispatch(
        notificationsActions.pushToast({
          dedupeKey: `orphan-undo-${orphanedId}-${targetCharacterId}`,
          kind: 'info',
          message,
        }),
      );
      return true;
    } catch (err) {
      /* R57 — refused while an analysis runs (R55): the read-only path. */
      if (dispatch(handleCastIdentityBusy(bookId, err))) return false;
      const msg = err instanceof Error ? err.message : String(err);
      dispatch(
        notificationsActions.pushToast({
          dedupeKey: `orphan-undo-error-${orphanedId}`,
          kind: 'error',
          message: msg,
        }),
      );
      return false;
    }
  }

  /* #2092/#2089 D5 — undo a prior reject via the chip's Undo control. Same
     shape as handleRejectOrphanMatch above: writes the undo to the server
     (removes the rejectedPairs entry + the same-book notLinkedTo edge,
     restores a forgotten supersededBy alias when present — lossless), then
     mirrors it via dispatches — see performUndoOrphanRejection above for
     the write/dispatch detail. This wrapper owns the busy flag for its OWN,
     standalone call (the chip's Undo button); the nested reuse from
     handleLinkOrphanMatch (decision 1, below) calls
     performUndoOrphanRejection directly instead, so THAT caller's own
     busy-flag span covers the whole undo+link sequence (F5) rather than
     dropping to `null` in between. */
  async function handleUndoOrphanRejection(orphanedId: string, targetCharacterId: string) {
    if (!bookId || readOnly) return;
    setOrphanRejectBusyId(orphanedId);
    try {
      await performUndoOrphanRejection(orphanedId, targetCharacterId);
    } finally {
      setOrphanRejectBusyId(null);
    }
  }

  /* #2238 — the needs-decision row's positive action: link `orphanedId` to
     the live candidate picked in the SAME <select> the reject button reads
     (`orphanRejectCandidate`, despite the name — it's just "the currently
     picked comparison target" for this row, shared by both actions). Server
     call is api.linkOrphanMatch (POST .../link-orphan-match), which durably
     aliases characterId as orphanedId's live target (retireCharacterId) and
     returns the resolution recomputed after that write; mirrored via
     castActions.applyOrphanLink alone — a link never writes a notLinkedTo
     edge, so unlike handleRejectOrphanMatch there's no second dispatch.

     Design decision (issue #2238, "must NOT guess" #1) — accepting a pair
     this row previously rejected must clear BOTH halves of that rejection
     (rejectedPairs + the one-sided notLinkedTo edge) before the alias can
     take, or rejectedPairsGoverning (server/src/store/cast-resolve.ts)
     blocks it right back. Reuses the EXISTING undo path —
     performUndoOrphanRejection, the same core the chip's own Undo button
     calls via its handleUndoOrphanRejection wrapper — rather than a second
     removal: when `targetCharacterId` is already in `info.rejectedAgainst`,
     undo runs to completion FIRST (server-side DELETE
     .../reject-orphan-match) and only then does the link POST fire, so the
     alias never has to fight a rejection still on disk. F2/F5 (fix round)
     — called directly (not via the wrapper) so this function owns the busy
     flag for the WHOLE undo+link span itself, and aborts outright if the
     undo failed (see performUndoOrphanRejection's own doc comment). */
  async function handleLinkOrphanMatch(orphanedId: string, targetCharacterId: string) {
    if (!bookId || !targetCharacterId || readOnly) return;
    setOrphanRejectBusyId(orphanedId);
    try {
      const info = orphanedCharacterFallbacks[orphanedId];
      if (info?.rejectedAgainst?.includes(targetCharacterId)) {
        /* F2 — abort the link outright when the reused undo fails, instead
           of proceeding into a link POST that would fight a rejection still
           on disk. performUndoOrphanRejection has already toasted its own
           error on failure, so no second toast is needed here. */
        const undone = await performUndoOrphanRejection(orphanedId, targetCharacterId);
        if (!undone) return;
      }
      const res = await api.linkOrphanMatch({
        bookId,
        characterId: targetCharacterId,
        orphanedId,
      });
      if (!selectHoldsBook(store.getState(), bookId)) return; // #3519
      dispatch(
        castActions.applyOrphanLink({
          orphanedId,
          characterId: targetCharacterId,
          resolution: res.resolution,
          resolvedCharacterId: res.resolvedCharacterId,
        }),
      );
      setOrphanRejectCandidate((prev) => ({ ...prev, [orphanedId]: '' }));
      const targetName = characters.find((c) => c.id === targetCharacterId)?.name ?? targetCharacterId;
      /* F3 — `resolution: null` means the alias write landed but is still
         blocked by a live rejection (cast-link-orphan.ts's own doc comment,
         decision 1) — a genuinely different outcome from a clean link, not
         just cosmetic. The toast used to claim success either way; branch
         on it instead. */
      const message =
        res.resolution === null
          ? `Linked "${orphanedId}" to ${targetName} — but a rejection is still blocking it from resolving. Undo the rejection to finish linking.`
          : `Linked "${orphanedId}" to ${targetName}.`;
      dispatch(
        notificationsActions.pushToast({
          dedupeKey: `orphan-link-${orphanedId}`,
          kind: res.resolution === null ? 'warn' : 'info',
          message,
        }),
      );
    } catch (err) {
      /* R57 — refused while an analysis runs (R55): the read-only path. */
      if (dispatch(handleCastIdentityBusy(bookId, err))) return;
      const msg = err instanceof Error ? err.message : String(err);
      dispatch(
        notificationsActions.pushToast({
          dedupeKey: `orphan-link-error-${orphanedId}`,
          kind: 'error',
          message: msg,
        }),
      );
    } finally {
      setOrphanRejectBusyId(null);
    }
  }
  const playback = useSamplePlayback();
  /* Tier-2b diminutive merge-suggestions — fetched once when the book is ready,
     maintained in local state so accept/dismiss updates remove the card immediately
     without a round-trip. */
  const [mergeSuggestions, setMergeSuggestions] = useState<MergeSuggestion[]>([]);
  /* #7033 — a card that names an entry which is gone (merged here or by hand) is not shown: its
     Merge could only fail. The list route leaves such pairs out too. */
  const openSuggestions = mergeSuggestions.filter((s) =>
    [s.sourceId, s.targetId].every((id) => characters.some((c) => c.id === id)),
  );
  /* One accept at a time: a second click would be refused and read as a failed merge. */
  const [mergeBusy, setMergeBusy] = useState(false);
  useEffect(() => {
    if (!bookId) return;
    let alive = true;
    void (async () => {
      try {
        const suggestions = await api.listMergeSuggestions(bookId);
        if (alive) setMergeSuggestions(suggestions);
      } catch {
        /* Non-fatal: the cast view is fully functional without suggestions. */
      }
    })();
    return () => {
      alive = false;
    };
  }, [bookId]);
  /* Per-row sample state: { [characterId]: 'loading' | 'error: msg' }. The
     "playing" indicator is derived from the singleton playback hook by
     comparing currentUrl, so multiple rows can't show as "playing" at once. */
  const [rowState, setRowState] = useState<Record<string, { loading?: boolean; error?: string }>>(
    {},
  );
  /* Inline auto-evict banner. Surfaces above the cast table the first
     time a Play click triggers the JIT TTS load and actually unloads the
     analyzer. One-shot per view mount — the user reads it once and the
     pill on the Generation view takes over as the authoritative state. */
  const [evictionBanner, setEvictionBanner] = useState<string | null>(null);
  /* fs-65 Task 13b — prosody opt-out hint. Dismissible (local state only —
     dismissing does NOT flip the prosodyEnabled flag). */
  const [prosodyHintDismissed, setProsodyHintDismissed] = useState(false);
  const prosodyEnabled = useAppSelector(selectProsodyEnabled(bookId));
  /* True when at least one cast member is pinned to the 1.7B tier. Reads the
     store's live ttsModelKey values (via storedTiers, already in scope) so the
     hint reacts immediately to a bulk pin or reset without a prop cycle. */
  const has1_7bMember = useMemo(
    () => [...storedTiers.values()].some((mk) => mk === 'qwen3-tts-1.7b'),
    [storedTiers],
  );
  const showProsodyHint =
    !prosodyHintDismissed && prosodyEnabled === false && has1_7bMember;
  const setRow = (id: string, patch: { loading?: boolean; error?: string } | null) =>
    setRowState((prev) => {
      const next = { ...prev };
      if (patch === null) delete next[id];
      else next[id] = { ...next[id], ...patch };
      return next;
    });

  const toggleSelect = (id: string) =>
    setSelectedCharIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  const driftByChar = (id: string) => driftEvents.filter((d) => d.characterId === id);
  /* Headline + per-row counts are DISTINCT chapters, not raw events: a chapter
     can drift for several cast members (or several factors), but regenerating
     it clears all of them, so the actionable unit is the chapter. */
  const driftChapterCountFor = (id: string) => distinctDriftChapterCount(driftByChar(id));
  const totalDriftChapters = distinctDriftChapterCount(driftEvents);
  /* Same bare-id collision voice-character-link.ts's findVoiceForCharacter
     guards against: two unrelated books' voiceId-less characters (narrator,
     unknown-male/female) can share a bare id, so the aggregated `library`
     array can legitimately carry two entries with the same `id`. `id` here
     is actually `familyKey ?? id` (voice-library-panel.tsx sets
     draggingVoiceId from that pair, and it's globally unique), so this
     already disambiguates in the common case; the `source: 'current'`
     preference is a second layer for a fixture/edge-case with no
     familyKey, where a dropped voice always belongs to (or was dragged
     from) this book's own panel. */
  const findVoice = (id?: string) =>
    library.find((v) => (v.familyKey ?? v.id) === id && v.source === 'current') ??
    library.find((v) => (v.familyKey ?? v.id) === id);
  /* A character's effective engine = its per-character override, else the
     project default. Qwen is the only override that diverges from the project
     model key, so the sample/Stop-detection prefix must use the Qwen key for
     a Qwen-pinned character. */
  const effectiveEngineFor = (c: Character): TtsEngine => c.ttsEngine ?? ttsEngine;

  /* fe-32 — demand-driven variant work-list for the scope picker, scoped the
     SAME way the cast rows' "Needs variants" chip is (`rendersInQwen`) so the
     picker count can't disagree with the rows. Counts every emotion character's missing variants; `hasBase`
     splits the actionable-now total (`readyTasks`) from the work blocked behind
     a missing base voice (`blockedTasks`/`blockedChars`). */
  /* Every findVoiceForCharacter call in this view passes preferCurrentBook:
     true — `c` always comes from `characters`, this view's own open book's
     roster, so preferring a same-id `source: 'current'` match is safe (see
     the function's doc comment for why that's NOT true everywhere). */
  const isQwenForVariants = (c: Character): boolean =>
    rendersInQwen(c, findVoiceForCharacter(c, library, true), effectiveEngineFor(c));
  const variantTasks = useMemo(
    () => buildVariantTasks(characters, usedEmotions, isQwenForVariants),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [characters, usedEmotions, library, ttsEngine],
  );
  const variantWork = useMemo(() => variantWorkCounts(variantTasks), [variantTasks]);

  /* Status-filter keys for a character, resolved the SAME way the row's
     StatusPill resolves its labels (matched library voice + effective engine)
     so the chips and the rows can't disagree. */
  const statusKeysFor = (c: Character): string[] =>
    statusFilterKeys(c, findVoiceForCharacter(c, library, true), effectiveEngineFor(c), usedEmotions.get(c.id));

  /* "Design full cast" — every character whose lifecycle is "Needs voice" (a
     Qwen-effective character with no designed voice), most-spoken first. Built
     off the WHOLE cast (not the filtered copy) so the bulk run covers everyone
     regardless of the active status filter. */
  const needsVoiceIds = useMemo(
    () =>
      characters
        .filter(
          (c) =>
            resolveVoiceStatus(c, findVoiceForCharacter(c, library, true), effectiveEngineFor(c))
              .lifecycle?.label === 'Needs voice',
        )
        .slice()
        .sort(compareCastRows)
        .map((c) => c.id),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [characters, library, ttsEngine],
  );
  const designRunningHere = designActive?.state === 'running' && designActive.bookId === bookId;
  const designRunningElsewhere =
    designActive?.state === 'running' && designActive.bookId !== bookId;
  /* A "Qwen book" = any character that renders in Qwen (`rendersInQwen`) —
     independent of the global `ttsModelKey`. Design full cast designs Qwen voices, so its visibility tracks
     the CAST, not the global playback engine: a book with a Qwen cast (Kokoro as
     per-character backup) still surfaces the control even when the user's global
     model is Kokoro. This is why a fully-Qwen-designed sample shows it in the tour. */
  const isQwenBook = characters.some(isQwenForVariants);
  /* Show the button on a Qwen book with ≥1 undesigned character OR ≥1 variant
     to design, OR while a run for this book is active (so the Cancel control stays
     reachable even after the last row flips and the counts hit 0). */
  const showDesignFullCast =
    (isQwenBook && (needsVoiceIds.length > 0 || variantWork.totalTasks > 0)) ||
    designRunningHere;
  /* A Qwen book whose roster is already fully designed: keep the button visible
     but disabled, so users (and the guided tour) can still see the feature exists
     rather than have it vanish entirely. */
  const fullyDesignedNothingToDo =
    isQwenBook &&
    needsVoiceIds.length === 0 &&
    variantWork.totalTasks === 0 &&
    !designRunningHere &&
    !designRunningElsewhere;
  useEffect(() => {
    if (designRunningHere || designRunningElsewhere) setScopeOpen(false);
  }, [designRunningHere, designRunningElsewhere]);

  const onDesignFullCast = () => {
    if (designRunningHere) {
      if (bookId) void api.pauseCastDesign(bookId);
      return;
    }
    if (!bookId || designRunningElsewhere) return;
    setScopeOpen((v) => !v);
  };

  /* PR4 — bulk 1.7B tier pin: sets ttsModelKey on every Qwen cast member
     durable cross-book (setCastTier endpoint) + local redux reflection. */
  const qwenMembers = characters.filter(isQwenForVariants);

  async function onConfirmPin() {
    if (!bookId) return;
    try {
      await setTierForCast(bookId, qwenMembers, characters, 'qwen3-tts-1.7b');
      setPinDialogOpen(false);
      if (!selectHoldsBook(store.getState(), bookId)) return; // #3519
      qwenMembers.forEach((c) =>
        dispatch(castActions.updateCharacter({ ...c, ttsModelKey: 'qwen3-tts-1.7b' }, { routeBacked: true })),
      );
    } catch {
      dispatch(notificationsActions.pushToast({ kind: 'error', message: "Couldn't pin quality tier. Please try again." }));
    }
  }

  async function onConfirmReset() {
    if (!bookId) return;
    try {
      await setTierForCast(bookId, qwenMembers, characters, null);
      setResetDialogOpen(false);
      if (!selectHoldsBook(store.getState(), bookId)) return; // #3519
      qwenMembers.forEach((c) =>
        dispatch(castActions.updateCharacter({ ...c, ttsModelKey: null }, { routeBacked: true })),
      );
    } catch {
      dispatch(notificationsActions.pushToast({ kind: 'error', message: "Couldn't reset quality tier. Please try again." }));
    }
  }

  /* Mirrors the server's persona pre-pass (cast-design.ts runPersonaPrePass): only a BASE task
     generates a persona, and only for a character with an empty `voiceStyle`. A 'variants' run
     builds no base task, and a base run over characters that all have a persona makes no persona
     call, so neither has anything to pause the render for. */
  const designWillGeneratePersonaFor = (scope: CastDesignScope) =>
    scope !== 'variants' && designWillGeneratePersona(characters, needsVoiceIds);

  const startDesign = (scope: CastDesignScope) => {
    setScopeOpen(false);
    if (!bookId) return;
    const modelKey = modelKeyForEngineChoice('qwen', ttsModelKey);
    /* 'variants' alone can only synthesise on top of an existing base, so it
       ships ONLY the ready (has-base) tasks — the server would silently skip
       the rest. 'both' designs the bases first, so it ships every task. Strip
       the UI-only `hasBase` flag before it crosses the API boundary. */
    const scopedVariantTasks =
      scope === 'bases'
        ? []
        : (scope === 'variants' ? variantTasks.filter((t) => t.hasBase) : variantTasks).map(
            ({ characterId, emotions }) => ({ characterId, emotions }),
          );
    dispatch(
      castDesignActions.designAllRequested({
        bookId,
        characterIds: scope === 'variants' ? [] : needsVoiceIds,
        modelKey,
        scope,
        variantTasks: scopedVariantTasks,
      }),
    );
  };

  /* Chip buckets: one per status actually present in the cast, with its live
     count and pill color, ordered canonically. Built off the same resolver as
     the rows so a chip's count always equals its filtered row count. */
  const statusBuckets = useMemo(() => {
    const tally = new Map<string, { color: StatusPillColor; count: number }>();
    for (const c of characters) {
      const effectiveEngine = c.ttsEngine ?? ttsEngine;
      const voice = findVoiceForCharacter(c, library, true);
      const { lifecycle, reused, hasEmotionVariants } = resolveVoiceStatus(c, voice, effectiveEngine);
      const lifecycleKey = lifecycle?.label ?? 'Unset';
      const lifecycleColor: StatusPillColor = lifecycle?.color ?? 'neutral';
      tally.set(lifecycleKey, {
        color: lifecycleColor,
        count: (tally.get(lifecycleKey)?.count ?? 0) + 1,
      });
      if (reused) {
        tally.set('Reused', { color: 'library', count: (tally.get('Reused')?.count ?? 0) + 1 });
      }
      if (hasEmotionVariants) {
        tally.set('Variants', { color: 'library', count: (tally.get('Variants')?.count ?? 0) + 1 });
      }
      const isQwen = rendersInQwen(c, voice, effectiveEngine);
      if (isQwen && countMissingVariants(c, usedEmotions.get(c.id)) > 0) {
        tally.set('Needs variants', {
          color: 'warning',
          count: (tally.get('Needs variants')?.count ?? 0) + 1,
        });
      }
    }
    return CHIP_ORDER.filter((key) => tally.has(key)).map((key) => ({
      key,
      color: tally.get(key)!.color,
      count: tally.get(key)!.count,
    }));
  }, [characters, library, ttsEngine, usedEmotions]);

  const toggleStatusFilter = (key: string) =>
    setStatusFilters((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );

  const filtered = characters
    .filter((c) => c.name.toLowerCase().includes(query.toLowerCase()))
    .filter(
      (c) => statusFilters.length === 0 || statusKeysFor(c).some((k) => statusFilters.includes(k)),
    )
    .sort(compareCastRows);

  /* `fromCard`: the card's own Play, which speaks the voice the card names (#6259). A row's
     Play speaks what the row renders with. */
  async function playSampleFor(c: Character, voice: Voice | undefined, fromCard = false) {
    const sampleVoiceId = sampleScopeFor(c, bookId ?? undefined);
    const card = fromCard && voice?.ttsVoice?.name ? voice : undefined;
    const effectiveEngine = (card?.ttsVoice?.provider as TtsEngine) ?? effectiveEngineFor(c);
    const effectiveModelKey = modelKeyForEngineChoice(effectiveEngine, ttsModelKey);
    /* Server appends a hash of (text, voiceName) to the cached filename so
       attribute edits don't return stale audio. Match by prefix (keyed on the
       *effective* model key so a Qwen-pinned row still detects its own
       playback) so we still detect "this character's sample is what's playing". */
    const samplePrefix = `/audio/voices/${encodeURIComponent(sampleVoiceId)}-${effectiveModelKey}`;
    if (playback.isPlaying && playback.currentUrl?.startsWith(samplePrefix)) {
      playback.stop();
      return;
    }
    /* Qwen is bespoke — a sample can only synth once a voice has been designed
       (its voiceId pinned in overrideTtsVoices.qwen). The cast row has no
       in-place design affordance, so point the user at the profile. */
    const designedQwenVoiceId =
      card?.overrideTtsVoices?.qwen?.name ?? c.overrideTtsVoices?.qwen?.name;
    if (effectiveEngine === 'qwen' && !designedQwenVoiceId) {
      setRow(c.id, {
        loading: false,
        error: 'No Qwen voice designed yet — open the profile to design one.',
      });
      return;
    }
    const stubTtsVoice = resolveTtsVoiceForCharacter(c, effectiveEngine);
    const subject: Voice = voice ?? {
      id: sampleVoiceId,
      character: c.name,
      bookTitle: '',
      bookId: '',
      attributes: c.attributes ?? [],
      gradient: gradientForTtsVoice(stubTtsVoice.name, sampleVoiceId),
      usedIn: 0,
      source: 'current',
      ttsVoice: stubTtsVoice,
    };
    /* Inject the designed Qwen voiceId so the server resolves it; preserve
       any other-engine override slots already on the matched voice.
       srv-43: also inject voiceUuid (parity with profile-drawer.tsx) so the
       server's qwenStorageKey resolves the uuid-keyed cache entry the design
       route wrote, instead of the legacy name-derived key — otherwise the
       voice-sample cache hash differs and every Play misses and re-synthesises.
       The character's OWN voiceUuid (read straight from this book's
       cast.json) wins over the matched library voice's — that field is the
       unambiguous ground truth, whereas the matched voice is a derived,
       cross-book lookup that can (and did — a real cross-book identity
       collision in the aggregator) carry a stale/foreign uuid. The matched
       voice's uuid only fills in for a reused character that carries none
       of its own (the bespoke design lives on the matched Voice instead). */
    const requestSubject: Voice =
      effectiveEngine === 'qwen' && designedQwenVoiceId
        ? {
            ...subject,
            voiceUuid: card?.voiceUuid ?? c.voiceUuid ?? voice?.voiceUuid,
            overrideTtsVoices: {
              ...(subject.overrideTtsVoices ?? {}),
              qwen: { name: designedQwenVoiceId },
            },
          }
        : effectiveEngine === 'qwen'
          ? subject
          : card
            ? cardSampleSubject(card, effectiveEngine)
            : /* fs-38 Wave 3c Task 25 [EX-14][ADV-H1] — a cloned/designed coqui slot travels
                 on the row's own slot, so Play samples the clone the chapter renders. */
              rowSampleSubject(subject, c, effectiveEngine);
    const characterHint = buildCharacterHint(c);
    setRow(c.id, { loading: true, error: undefined });
    try {
      await playSampleWithAutoLoad({
        args: {
          voiceId: sampleVoiceId,
          voice: requestSubject,
          modelKey: effectiveModelKey,
          characterHint,
        },
        playback,
        /* The row's spinner already signals "something's happening"; the
           per-row label is too cramped for the full status word. So we
           only surface the eviction banner globally — and only when the
           helper confirms the analyzer was actually unloaded. */
        onStatus: (_status, { analyzerEvicted }) => {
          if (analyzerEvicted && !evictionBanner) {
            setEvictionBanner('Analyzer unloaded to free VRAM for the voice engine.');
          }
        },
      });
      setRow(c.id, { loading: false, error: undefined });
      /* Optimistically advance the Qwen Status pill Designed → Sampled the
         moment the audition synthesises. Only meaningful when a matched
         library voice exists (its id is the store key); the next /api/voices
         hydrate confirms it from the on-disk sample cache. */
      if (effectiveEngine === 'qwen' && voice) {
        dispatch(voicesActions.markSampled({ voiceId: voice.id }));
      }
    } catch (err) {
      setRow(c.id, { loading: false, error: (err as Error).message });
    }
  }

  /* One Assign at a time, whichever flow it takes. */
  async function oneAssignAtATime(run: () => Promise<void>) {
    if (copyingVoice.current) {
      dispatch(
        notificationsActions.pushToast({
          kind: 'info',
          message: 'Still assigning the last voice. Try again in a moment.',
        }),
      );
      return;
    }
    copyingVoice.current = true;
    try {
      await run();
    } finally {
      copyingVoice.current = false;
    }
  }

  /* #6259 — between two presets, Assign pins the voice named on the card. A linked character
     can come back as a question (#6391); `answer` is the reply to it. */
  async function assignPreset(
    charId: string,
    voice: Voice,
    answer?: { series: Series; seriesDigest: string },
  ) {
    if (!bookId) return;
    await oneAssignAtATime(async () => {
      const asked = await dispatch(
        assignPresetFlow({
          bookId,
          characterId: charId,
          card: voice,
          projectEngine: ttsEngine,
          eligibleTtsEngines,
          answer,
        }),
      );
      setPickAsk(asked ? { ...asked, bookId, charId, voice } : null);
    });
  }

  /* #6243 — when either engine is Qwen, Assign copies the voice on the server. */
  async function assignVoice(charId: string, voice: Voice, replace = false) {
    const target = characters.find((c) => c.id === charId);
    if (!target) return;
    const toast = (message: string) => {
      dispatch(notificationsActions.pushToast({ kind: 'error', message }));
    };
    const effective = effectiveEngineFor(target);
    if (effective !== 'qwen' && ttsEngine !== 'qwen') return assignPreset(charId, voice);
    const cloned = [effective, ttsEngine].some(
      (e) => voice.overrideTtsVoices?.[e]?.provenance === 'cloned',
    );
    if (cloned) {
      return toast('This is a cloned voice, or a copy of one. Assign it from My voices instead.');
    }
    const owner = voice.voiceOwner;
    if (!owner) {
      if (effective === 'qwen') {
        return toast(
          cardRefusal(voice) ??
            `${voice.character} has no designed voice yet. Design one first, then assign it.`,
        );
      }
      return assignPreset(charId, voice);
    }
    if (!bookId || (owner.bookId === bookId && owner.characterId === charId)) return;
    await oneAssignAtATime(async () => {
      const outcome = await dispatch(
        copyVoiceFlow({ bookId, characterId: charId, owner, engine: ttsEngine, replace }),
      );
      if (outcome === 'voice_exists') setReplaceAsk({ bookId, charId, voice });
      else if (typeof outcome === 'object')
        setReplaceAsk({ bookId, charId, voice, lastVoice: outcome.lastVoice });
    });
  }

  /* Tier-2b merge-suggestion handlers. Accept folds the source character
     into the target via the accept route (merge + dismiss in one call),
     then removes the card and mirrors the route's merged cast. Dismiss drops
     the card without merging. */
  const { askingLastVoice, lastVoiceDialog } = useLastVoiceAsk();
  async function handleMergeSuggestion(sourceId: string, targetId: string) {
    /* R57 — the server refuses an accept while an analysis runs (R55). */
    if (!bookId || readOnly || mergeBusy) return;
    setMergeBusy(true);
    try {
      /* The accept route already saved the fold: mirror its merged cast with the
         unpersisted `applyMerge`, as the manual merge does (#4031 M7). A persisted
         `setCharacters` from the pre-request roster sent a stale whole-slice PUT that
         lacked the merge's aliases and `notLinkedTo` union. Mock mode has no cast to
         return, so it falls back to dropping the source locally (still unpersisted). */
      const accepted = await askingLastVoice(
        { title: 'Merge these characters?', confirmLabel: 'Merge' },
        async (confirmLastVoice) => {
          let lastVoice: LastVoice | undefined;
          await dispatch(
            mergeKeepingSaves(
              bookId,
              () =>
                api.acceptMergeSuggestion(
                  bookId,
                  sourceId,
                  targetId,
                  ...(confirmLastVoice ? ([{ confirmLastVoice }] as const) : ([] as const)),
                ),
              (res) => {
                if (res && 'lastVoice' in res) {
                  lastVoice = res.lastVoice;
                  return;
                }
                dispatch(
                  castActions.applyMerge({
                    characters: res?.characters ?? characters.filter((c) => c.id !== sourceId),
                    sourceId,
                    targetId,
                  }),
                );
              },
            ),
          );
          return lastVoice;
        },
      );
      /* #6391 — "Cancel" to the question: nothing was merged, and the card stays. */
      if (!accepted) return;
    } catch (err) {
      /* R55 — refused while an analysis runs: the read-only path, and keep the card. */
      if (dispatch(handleCastIdentityBusy(bookId, err))) return;
      /* Plan 291 (C3) — a failed accept may have finished its other writes:
         re-read the cast, and keep the card. */
      console.error('[cast] merge-suggestion accept failed', err);
      /* #5609 — a queued save that cannot be sent stops the accept before the request. */
      const unsent = (err as Error).message === SAVE_FAILED_BEFORE_MERGE;
      dispatch(
        notificationsActions.pushToast({
          kind: 'error',
          message: unsent
            ? SAVE_FAILED_BEFORE_MERGE
            : 'Couldn’t merge those characters. Try again.',
          dedupeKey: `merge-suggestion-error:${bookId}:${sourceId}:${targetId}`,
        }),
      );
      if (!unsent) void dispatch(rehydrateCastAfterAnalysis(bookId));
      return;
    } finally {
      setMergeBusy(false);
    }
    setMergeSuggestions((prev) =>
      prev.filter((s) => !(s.sourceId === sourceId && s.targetId === targetId)),
    );
  }

  async function handleDismissSuggestion(sourceId: string, targetId: string) {
    if (!bookId) return;
    try {
      await api.dismissMergeSuggestion(bookId, sourceId, targetId);
    } catch (err) {
      /* #6862 — the server refuses while the merge history is busy: say so, and keep the card. */
      dispatch(
        notificationsActions.pushToast({
          kind: 'error',
          message: err instanceof Error ? err.message : String(err),
          dedupeKey: `merge-suggestion-dismiss-error:${bookId}:${sourceId}:${targetId}`,
        }),
      );
      return;
    }
    setMergeSuggestions((prev) =>
      prev.filter((s) => !(s.sourceId === sourceId && s.targetId === targetId)),
    );
  }

  /* fs-65 Task 13b — [Turn on] in the prosody opt-out hint. Flips the flag
     in Redux and issues the durable PUT so the toggle stays off on reload. */
  function handleTurnOnProsody() {
    if (!bookId) return;
    dispatch(bookMetaActions.setProsodyEnabled({ bookId, value: true }));
    void api.putBookState(bookId, { slice: 'state', patch: { prosodyEnabled: true } });
  }

  function handleDrop(charId: string) {
    if (!draggingVoiceId) return;
    if (readOnly) {
      setDraggingVoiceId(null);
      setDropTargetCharId(null);
      return;
    }
    const voice = findVoice(draggingVoiceId);
    if (!voice) return;
    assignOpener.current = null;
    void assignVoice(charId, voice);
    setDraggingVoiceId(null);
    setDropTargetCharId(null);
  }

  /* Plan 81 wave 4 — touch-friendly handler. Fires when the user taps a
     character row while assignment mode is active. Same write semantics
     as handleDrop, then clears assignment mode. */
  function handleTapAssignTarget(charId: string) {
    if (!assigningVoice) return;
    if (readOnly) {
      setAssigningVoice(null);
      return;
    }
    void assignVoice(charId, assigningVoice);
    setAssigningVoice(null);
  }

  const replaceOpen = replaceAsk !== null && replaceAsk.bookId === bookId;

  /* One choice for the row and the name button. `opener` is the button that asked, so the
     replace dialog can give it the focus back; a row click has none. */
  const assignOpener = useRef<HTMLButtonElement | null>(null);
  function assignOrOpen(charId: string, opener: HTMLButtonElement | null = null) {
    if (!assigningVoice) {
      /* The replace question keeps no focus: a second Enter must not open the profile over it. */
      if (!replaceOpen) onOpenProfile(charId);
      return;
    }
    assignOpener.current = opener;
    handleTapAssignTarget(charId);
  }
  const assignLabel = (name: string) =>
    assigningVoice
      ? `Assign ${assigningVoice.character || 'this voice'} to ${name}`
      : undefined;

  /* Toggle handler from voice-library-panel's "Assign" pill. Tapping the
     pill on the active voice cancels (sets back to null); tapping it on
     a different voice swaps to that voice. */
  function handleTapAssignToggle(voice: Voice) {
    if (readOnly) return;
    setAssigningVoice((prev) =>
      (prev?.familyKey ?? prev?.id) === (voice.familyKey ?? voice.id) ? null : voice,
    );
  }

  const replaceName = characters.find((c) => c.id === replaceAsk?.charId)?.name;

  /* Plan 81 wave 3 — responsive layout split:
     - `<lg:` (mobile + tablet): single-column. The voice library opens
       as a bottom-sheet triggered by the "Library" pill at the top of
       the cast view (full-width on phone, half-height on tablet).
     - `lg:+`: legacy two-pane grid with the right-aside library.
     `showLibrary` controls aside visibility on desktop AND sheet
     visibility on mobile — same state, two surfaces. */
  return (
    <div
      className={`max-w-[1500px] mx-auto px-4 md:px-6 py-6 md:py-10 lg:grid ${showLibrary ? 'lg:grid-cols-[1fr_360px]' : 'lg:grid-cols-1'} gap-6 relative ${draggingVoiceId ? 'dragging-voice' : ''}`}
    >
      <div className="lg:col-span-full -mb-2 space-y-2">
        <QwenStatusNotice />
        <CastEditsPausedBanner />
        <StaleAudioBanner />
      </div>
      {/* Plan 81 wave 4 — sticky assignment-mode banner. Visible whenever
          the user has tapped "Assign" on a voice card. Tapping any
          character row applies the voice; the banner clears on success
          or via the explicit Cancel button. */}
      {assigningVoice && (
        <div
          data-testid="tap-assign-banner"
          className="lg:col-span-full sticky top-16 z-30 mx-auto w-full max-w-[1500px] -mb-2"
        >
          <div className="m-2 sm:m-4 rounded-2xl bg-magenta text-canvas shadow-float px-4 py-3 flex items-center gap-3">
            <span className="text-sm font-semibold flex-1 min-w-0 truncate">
              Assigning{' '}
              <span className="underline decoration-white/40 underline-offset-2">
                {assigningVoice.character}
              </span>
              {' — '}tap a character row to apply.
            </span>
            <button
              type="button"
              onClick={() => setAssigningVoice(null)}
              className="shrink-0 min-h-[44px] px-3 rounded-full bg-ink/15 hover:bg-ink/25 text-canvas text-xs font-semibold"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      <div data-tour-id="cast-roster">
        <div className="mb-6 md:mb-8 flex items-end justify-between gap-4 md:gap-6 flex-wrap">
          <div className="min-w-0">
            <SectionLabel>Your cast</SectionLabel>
            <div className="mt-4">
              <MixedHeading
                regular="Voices generated from"
                bold={title || 'your manuscript'}
                level="h1"
              />
            </div>
            <p className="mt-3 text-ink/60 max-w-xl">
              Each voice is synthesised from how the character actually speaks in the book. Tune the
              profile, regenerate, or drop in a voice from your library to keep continuity across a
              series.
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {(showDesignFullCast || designRunningElsewhere || fullyDesignedNothingToDo) && (
              <div className="relative">
                <DesignGuardHost>
                  {(designGuard) => (
                    <>
                    <button
                      onClick={onDesignFullCast}
                      disabled={designRunningElsewhere || fullyDesignedNothingToDo}
                      data-testid="design-full-cast"
                      data-tour-id="design-full-cast-btn"
                      aria-haspopup="menu"
                      aria-expanded={scopeOpen}
                      className={`min-h-[44px] px-4 py-2.5 rounded-full text-sm font-semibold inline-flex items-center gap-2 transition-colors ${
                        designRunningElsewhere || fullyDesignedNothingToDo
                          ? 'bg-ink/5 text-ink/40 cursor-not-allowed'
                          : designRunningHere
                            ? 'bg-ink/6 text-ink/70 hover:bg-ink/10'
                            : 'bg-magenta text-canvas hover:bg-magenta/90'
                      }`}
                      title={
                        designRunningElsewhere
                          ? 'A design run is already in progress for another book.'
                          : fullyDesignedNothingToDo
                            ? 'Every character already has a voice.'
                            : undefined
                      }
                    >
                      {designRunningHere ? (
                        <>
                          <IconClose className="w-4 h-4" />
                          <span>
                            Cancel design · {designActive?.done ?? 0}/{designActive?.total ?? 0}
                          </span>
                    </>
                  ) : (
                    <>
                      <IconSpinner className="w-4 h-4" />
                      <span>
                        Design full cast{needsVoiceIds.length > 0 ? ` (${needsVoiceIds.length})` : ''}
                      </span>
                    </>
                  )}
                </button>
                {scopeOpen && !designRunningHere && !designRunningElsewhere && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setScopeOpen(false)} aria-hidden />
                    <DesignScopePicker
                      baseCount={needsVoiceIds.length}
                      variantTotal={variantWork.totalTasks}
                      variantReady={variantWork.readyTasks}
                      variantBlocked={variantWork.blockedTasks}
                      variantBlockedChars={variantWork.blockedChars}
                      onPick={(scope) => {
                        setScopeOpen(false);
                        if (designWillGeneratePersonaFor(scope)) designGuard(() => startDesign(scope));
                        else startDesign(scope);
                      }}
                      onClose={() => setScopeOpen(false)}
                      personaWriter={personaWriter}
                    />
                  </>
                )}
                    </>
                  )}
                </DesignGuardHost>
              </div>
            )}
            {/* PR4 — bulk 1.7B tier pin/reset buttons; visible only for Qwen books */}
            {qwenMembers.length > 0 && (
              <>
                <button
                  data-testid="pin-higher-quality"
                  onClick={() => setPinDialogOpen(true)}
                  className="min-h-[44px] fine-pointer:min-h-0 px-4 py-2.5 rounded-full border border-ink/10 bg-white text-sm font-medium text-ink/70 hover:text-ink inline-flex items-center gap-2"
                  title="Render all Qwen cast members at the 1.7B quality tier (expressive prosody)"
                >
                  Pin higher quality
                </button>
                <button
                  data-testid="reset-tier"
                  onClick={() => setResetDialogOpen(true)}
                  className="min-h-[44px] fine-pointer:min-h-0 px-4 py-2.5 rounded-full border border-ink/10 bg-white text-sm font-medium text-ink/70 hover:text-ink inline-flex items-center gap-2"
                  title="Reset all Qwen cast members to the 0.6B default tier"
                >
                  Reset tier
                </button>
              </>
            )}
            <button
              onClick={() => setShowLibrary(!showLibrary)}
              className="min-h-[44px] px-4 py-2.5 rounded-full border border-ink/10 bg-white text-sm font-medium text-ink/70 hover:text-ink inline-flex items-center gap-2"
              aria-label={showLibrary ? 'Hide voice library' : 'Show voice library'}
              aria-expanded={showLibrary}
            >
              <IconLink className="w-4 h-4" />
              <span className="hidden sm:inline">{showLibrary ? 'Hide' : 'Show'} library</span>
              <span className="sm:hidden">Library</span>
            </button>
            {/* fe-46 — always visible, never disabled; the voice-readiness
                gate lives at generation start, not at this navigation step. */}
            <PrimaryButton variant="dark" icon={false} onClick={onContinueToManuscript}>
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                Continue to manuscript
                <IconChevR className="w-4 h-4" />
              </span>
            </PrimaryButton>
          </div>
        </div>

        {evictionBanner && (
          <div
            role="status"
            className="w-full mb-4 px-4 py-2.5 rounded-2xl border border-emerald-200 bg-emerald-50/70 inline-flex items-center gap-2 text-xs text-emerald-700"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
            <span>{evictionBanner}</span>
            <button
              onClick={() => setEvictionBanner(null)}
              className="ml-auto text-[11px] text-emerald-700/60 hover:text-emerald-700 font-medium"
              aria-label="Dismiss notice"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* fs-65 Task 13b — prosody opt-out render-time hint. Surfaces when
            the book has prosodyEnabled===false AND at least one cast member is
            pinned to the 1.7B tier, so the silent "basic emotion phrases only"
            fallback isn't invisible. [Turn on] flips the flag durably. */}
        {showProsodyHint && (
          <div
            role="status"
            data-testid="prosody-off-hint"
            className="w-full mb-4 px-4 py-2.5 rounded-2xl border border-amber-200 bg-amber-50/70 flex items-center gap-3 text-xs text-amber-800"
          >
            <span className="flex-1 min-w-0">
              Expressive directions are off for this book — using basic emotion phrases.
            </span>
            <button
              type="button"
              onClick={handleTurnOnProsody}
              className="shrink-0 min-h-[44px] fine-pointer:min-h-0 px-3 py-1.5 rounded-full bg-amber-100 hover:bg-amber-200 text-amber-900 text-xs font-semibold"
            >
              Turn on
            </button>
            <button
              type="button"
              onClick={() => setProsodyHintDismissed(true)}
              className="shrink-0 text-[11px] text-amber-700/60 hover:text-amber-800 font-medium"
              aria-label="Dismiss"
            >
              Dismiss
            </button>
          </div>
        )}

        {totalDriftChapters > 0 && (
          <button
            onClick={() => onShowDrift()}
            className="w-full mb-4 p-4 rounded-3xl border border-amber-200 bg-amber-50/60 hover:bg-amber-50 transition-colors flex items-center gap-4 text-left"
          >
            <span className="w-10 h-10 rounded-full bg-amber-100 grid place-items-center text-amber-700 shrink-0">
              <IconAlertTri className="w-5 h-5" />
            </span>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-bold text-ink">
                Voice drift detected in {totalDriftChapters} chapter
                {totalDriftChapters === 1 ? '' : 's'}
              </p>
              <p className="text-xs text-ink/65 mt-0.5">
                Some chapters have voices that don't match their established profiles. Click to
                review and decide what to regenerate.
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700 shrink-0">
              See report <IconChevR className="w-3.5 h-3.5" />
            </span>
          </button>
        )}

        {/* #2023, split #2040 Task 17 — orphaned-characterId advisory. A
            rendered chapter attributed one or more lines to an id with no
            entry in this book's cast at all (a cast/analysis id drift); the
            render silently fell back to the narrator for those lines rather
            than failing. Two sub-sections: NEEDS YOUR DECISION (a genuine
            miss — actionable, always expanded) and AUTO-RECONCILED (resolved
            through an alias or normalised key — informational, collapsed by
            default). Neither blocks anything; this just makes the
            substitution visible and lets the user correct a wrong
            reconciliation (previously logged once per orphan id per render
            and surfaced nowhere else). */}
        {orphanedEntries.length > 0 && (
          <div
            data-testid="orphaned-character-fallback-banner"
            className="w-full mb-4 rounded-3xl border border-amber-200 bg-amber-50/60 text-left overflow-hidden"
          >
            {needsDecisionOrphans.length > 0 && (
              <div data-testid="orphaned-needs-decision" className="p-4">
                <div className="flex items-start gap-4">
                  <span className="w-10 h-10 rounded-full bg-amber-100 grid place-items-center text-amber-700 shrink-0">
                    <IconAlertTri className="w-5 h-5" />
                  </span>
                  <div className="flex-1 min-w-0">
                    {/* Fix round 2 review finding 8 — `role="status"` scoped to
                        just this advisory summary text, not the whole
                        interactive container (select + buttons + disclosure)
                        it used to wrap: a select change or a row's reject
                        action would otherwise re-announce the entire region
                        on every mutation. */}
                    <p className="text-sm font-bold text-ink" role="status">
                      {needsDecisionOrphans.length === 1
                        ? '1 character id needs your decision'
                        : `${needsDecisionOrphans.length} character ids need your decision`}
                    </p>
                    <p className="text-xs text-ink/65 mt-0.5">
                      Not found in this book's cast — rendered in the narrator's voice instead.
                      Compare against a cast member below, or leave it if the substitution is fine.
                    </p>
                  </div>
                </div>
                <ul className="flex flex-col gap-2 mt-3">
                  {needsDecisionOrphans.map(([orphanedId, info]) => {
                    const candidateId = orphanRejectCandidate[orphanedId] ?? '';
                    /* F1 (CRITICAL) — the row's OWN id is the alias SOURCE;
                       see NORMALISED_RESERVED_SOURCE_BUCKET_IDS's doc
                       comment above for the hazard this refuses.
                       Unconditional on this row, regardless of which
                       candidate is picked. */
                    const sourceIsReservedBucket = NORMALISED_RESERVED_SOURCE_BUCKET_IDS.has(
                      normaliseIdKey(orphanedId),
                    );
                    /* N2 — narrator is only reserved as SOURCE when the
                       picked candidate is NOT itself a narrator id; see
                       NORMALISED_NARRATOR_IDS's doc comment above. Guarded
                       on `Boolean(candidateId)` like `targetIsReservedBucket`
                       below, so "no candidate picked yet" doesn't read as
                       "candidate is an ordinary character" and disable the
                       button (and its title) for the wrong reason. */
                    const sourceIsNarrator = NORMALISED_NARRATOR_IDS.has(normaliseIdKey(orphanedId));
                    const candidateIsNarrator =
                      Boolean(candidateId) && NORMALISED_NARRATOR_IDS.has(normaliseIdKey(candidateId));
                    const sourceIsReserved =
                      sourceIsReservedBucket || (sourceIsNarrator && !candidateIsNarrator);
                    /* Decision 4 (issue #2238) — the picked candidate is the
                       alias TARGET; a reserved minor-cast fold bucket stands
                       in for MULTIPLE background characters, so aliasing a
                       real id onto it would be a lossy merge, not a
                       reconciliation. F4 — normalisation-safe, matching the
                       server's own check. */
                    const targetIsReservedBucket =
                      Boolean(candidateId) && UNKNOWN_BUCKET_IDS.has(normaliseIdKey(candidateId));
                    const linkDisabledReason = sourceIsReservedBucket
                      ? "Can't link this — it's a shared fallback id (a minor-cast fold bucket), not one addressable character."
                      : sourceIsReserved
                        ? "Can't link the narrator's catch-all id to a specific character — that would hand it all narration. Compare against the narrator cast row instead."
                        : targetIsReservedBucket
                          ? "Can't link to a shared fallback voice for minor characters — pick a specific cast member instead."
                          : undefined;
                    return (
                      <li
                        key={orphanedId}
                        data-testid={`orphaned-row-${orphanedId}`}
                        className="flex flex-wrap items-center gap-2 rounded-2xl bg-white/60 px-3 py-2"
                      >
                        <span className="font-mono text-xs text-ink/80">&quot;{orphanedId}&quot;</span>
                        <span className="text-xs text-ink/60">
                          {info.segments} segment{info.segments === 1 ? '' : 's'}
                        </span>
                        <select
                          aria-label={`Compare "${orphanedId}" against`}
                          className="min-h-[44px] fine-pointer:min-h-0 text-xs rounded-full border border-amber-200 bg-white px-2 py-1"
                          value={candidateId}
                          onChange={(e) =>
                            setOrphanRejectCandidate((prev) => ({
                              ...prev,
                              [orphanedId]: e.target.value,
                            }))
                          }
                        >
                          <option value="">Compare against…</option>
                          {characters.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={
                            !candidateId ||
                            orphanRejectBusyId === orphanedId ||
                            (info.rejectedAgainst?.includes(candidateId) ?? false)
                          }
                          onClick={() => handleRejectOrphanMatch(orphanedId, candidateId)}
                          {...pausedControlProps(readOnly)}
                          className={`min-h-[44px] fine-pointer:min-h-0 px-3 py-1.5 rounded-full bg-amber-100 hover:bg-amber-200 disabled:opacity-40 disabled:cursor-not-allowed text-amber-900 text-xs font-semibold ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}
                        >
                          Not the same character
                        </button>
                        {/* #2238 — the positive mirror of "Not the same
                            character": link this orphaned id to the picked
                            candidate. Disabled on the same "no candidate
                            picked yet" / busy conditions as the reject
                            button, plus decision 4 (target-side reserved
                            bucket) and F1 (source-side reserved id — the
                            row's own id, unconditional on candidate choice).
                            Refused here with a visible reason (title) rather
                            than failing silently server-side. */}
                        <button
                          type="button"
                          disabled={
                            !candidateId ||
                            orphanRejectBusyId === orphanedId ||
                            targetIsReservedBucket ||
                            sourceIsReserved
                          }
                          title={linkDisabledReason}
                          onClick={() => handleLinkOrphanMatch(orphanedId, candidateId)}
                          {...pausedControlProps(readOnly)}
                          className={`min-h-[44px] fine-pointer:min-h-0 px-3 py-1.5 rounded-full bg-emerald-100 hover:bg-emerald-200 disabled:opacity-40 disabled:cursor-not-allowed text-emerald-900 text-xs font-semibold ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}
                        >
                          Link to this character
                        </button>
                        <OrphanRejectedChips
                          orphanedId={orphanedId}
                          targets={info.rejectedAgainst}
                          characters={characters}
                          busyId={orphanRejectBusyId}
                          readOnly={readOnly}
                          onUndo={handleUndoOrphanRejection}
                        />
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            <AutoReconciledSection
              entries={autoReconciledCurrent}
              open={autoReconciledCurrentOpen}
              onToggle={() => setAutoReconciledCurrentOpen((o) => !o)}
              headline="auto-reconciled — audio is current"
              slug="current"
              showTopBorder={needsDecisionOrphans.length > 0}
              characters={characters}
              busyId={orphanRejectBusyId}
              readOnly={readOnly}
              onReject={handleRejectOrphanMatch}
              onUndo={handleUndoOrphanRejection}
            />
            <AutoReconciledSection
              entries={autoReconciledStale}
              open={autoReconciledStaleOpen}
              onToggle={() => setAutoReconciledStaleOpen((o) => !o)}
              headline="auto-reconciled — audio needs a re-render"
              slug="stale"
              showTopBorder={needsDecisionOrphans.length > 0 || autoReconciledCurrent.length > 0}
              characters={characters}
              busyId={orphanRejectBusyId}
              readOnly={readOnly}
              onReject={handleRejectOrphanMatch}
              onUndo={handleUndoOrphanRejection}
            />
          </div>
        )}

        {/* fe-16 — non-English on-ramp. Russian (and any future non-English
            book) benefits from a designed Qwen voice per speaking character
            for best quality; Qwen is being loaded in the background (see the
            entry effect above). fs-60 — the second sentence is eligibility-
            aware: when Qwen is the only eligible engine, undesigned characters
            still can't be generated, but Coqui-eligible languages (ru/es/fr/de/
            zh/ja) fall back to a generic Coqui voice instead. */}
        {isNonEnglish && (
          <div
            role="status"
            data-testid="cast-qwen-language-banner"
            className="w-full mb-4 p-4 rounded-3xl border border-purple-deep/20 bg-purple-deep/5 flex items-center gap-4 text-left"
          >
            <span className="w-10 h-10 rounded-full bg-purple-deep/10 grid place-items-center text-purple-deep shrink-0">
              <IconAlertTri className="w-5 h-5" />
            </span>
            <p className="flex-1 text-sm text-ink/80 leading-relaxed">
              <span className="font-bold text-ink">Design a Qwen voice for the narrator and every
              speaking character for best quality.</span>{' '}
              {qwenOnly
                ? "This book isn't in English, so it renders through Qwen — undesigned characters can't be generated."
                : 'Undesigned characters fall back to a generic Coqui voice.'}
            </p>
          </div>
        )}

        {/* Merge-suggestion cards from the dedup pass — Tier-2b diminutives
            (e.g. "Оля" vs "Ольга") AND Tier-3 distinctive alias overlaps
            (#1662, e.g. a role word shared by two rows). Rendered generically
            off any MergeSuggestion; accept folds the source character into the
            target, dismiss hides the card without merging. */}
        {openSuggestions.length > 0 && (
          <div data-testid="merge-suggestions-list" className="mb-4 space-y-0">
            {openSuggestions.map((s) => {
              const sourceName = characters.find((c) => c.id === s.sourceId)?.name ?? s.sourceId;
              const targetName = characters.find((c) => c.id === s.targetId)?.name ?? s.targetId;
              return (
                <MergeSuggestionCard
                  key={`${s.sourceId}+${s.targetId}`}
                  suggestion={s}
                  sourceName={sourceName}
                  targetName={targetName}
                  onMerge={() => handleMergeSuggestion(s.sourceId, s.targetId)}
                  mergeDisabled={readOnly}
                  mergeBusy={mergeBusy}
                  onDismiss={() => handleDismissSuggestion(s.sourceId, s.targetId)}
                />
              );
            })}
          </div>
        )}

        <div className="flex items-center gap-2 md:gap-3 mb-4">
          <div className="flex-1 min-w-0 relative">
            <IconSearch className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-ink/40" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search characters"
              className="w-full min-h-[44px] pl-11 pr-4 py-2.5 rounded-full bg-white border border-ink/10 text-sm focus:outline-hidden focus:border-ink/30"
            />
          </div>
        </div>

        {/* Status filter — one toggle chip per status present in the cast, with
            its live count. Multi-select OR: a row shows if it matches any
            active chip. Filters both the desktop table and the mobile cards
            (both iterate `filtered`). */}
        {statusBuckets.length > 0 && (
          <div
            className="flex items-center gap-2 mb-4 flex-wrap"
            role="group"
            aria-label="Filter by voice status"
          >
            {statusBuckets.map((b) => {
              const active = statusFilters.includes(b.key);
              return (
                <button
                  key={b.key}
                  onClick={() => toggleStatusFilter(b.key)}
                  aria-pressed={active}
                  className={`min-h-[44px] fine-pointer:min-h-0 inline-flex items-center gap-1.5 px-3 py-2 sm:py-1.5 rounded-full text-sm font-medium transition-colors ${
                    active
                      ? 'bg-ink text-canvas'
                      : 'border border-ink/10 bg-white text-ink/70 hover:text-ink hover:bg-ink/4'
                  }`}
                >
                  <span>{CHIP_LABELS[b.key] ?? b.key}</span>
                  <span className={`tabular-nums ${active ? 'text-canvas/70' : 'text-ink/60'}`}>
                    {b.count}
                  </span>
                </button>
              );
            })}
            {statusFilters.length > 0 && (
              <button
                onClick={() => setStatusFilters([])}
                className="min-h-[44px] fine-pointer:min-h-0 inline-flex items-center gap-1 px-3 py-2 sm:py-1.5 rounded-full text-sm font-medium text-ink/60 hover:text-ink"
              >
                <IconClose className="w-3.5 h-3.5" />
                Clear
              </button>
            )}
          </div>
        )}

        {/* Plan 81 wave 3 — md:+ table layout (legacy, unchanged contract). */}
        <div className="hidden md:block bg-white rounded-3xl border border-ink/10 shadow-card overflow-hidden">
          <div className="grid grid-cols-[40px_1.9fr_1fr_1.6fr_0.5fr_1fr_1fr_110px] gap-x-3 px-6 py-3 text-[11px] uppercase tracking-wider font-semibold text-ink/60 border-b border-ink/10">
            <span></span>
            <span>Character</span>
            <span>Role</span>
            <span>Voice</span>
            <span className="text-right tabular-nums">Lines</span>
            <span>Tone</span>
            <span>Status</span>
            <span>Sample</span>
          </div>
          {filtered.map((c, i) => {
            const voice = findVoiceForCharacter(c, library, true);
            const ttsVoice = resolveDisplayTtsVoice(c, voice, ttsEngine);
            const isDropTarget = dropTargetCharId === c.id;
            const sampleVoiceId = sampleScopeFor(c, bookId ?? undefined);
            const samplePrefix = `/audio/voices/${encodeURIComponent(sampleVoiceId)}-${modelKeyForEngineChoice(
              effectiveEngineFor(c),
              ttsModelKey,
            )}`;
            const isPlayingThis =
              playback.isPlaying && !!playback.currentUrl?.startsWith(samplePrefix);
            const row = rowState[c.id];
            return (
              <div
                key={c.id}
                data-testid={`cast-row-${c.id}`}
                onDragOver={(e) => {
                  if (draggingVoiceId) {
                    e.preventDefault();
                    setDropTargetCharId(c.id);
                  }
                }}
                onDragLeave={() => setDropTargetCharId((t) => (t === c.id ? null : t))}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDrop(c.id);
                }}
                onClick={() => assignOrOpen(c.id)}
                className={`w-full grid grid-cols-[40px_1.9fr_1fr_1.6fr_0.5fr_1fr_1fr_110px] gap-x-3 px-6 py-4 items-center text-left text-sm hover:bg-ink/2 transition-colors cursor-pointer ${i < filtered.length - 1 ? 'border-b border-ink/5' : ''} ${isDropTarget ? 'drop-active' : ''} ${selectedCharIds.includes(c.id) ? 'bg-peach/4' : ''}`}
              >
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleSelect(c.id);
                  }}
                  aria-label={
                    selectedCharIds.includes(c.id) ? `Deselect ${c.name}` : `Select ${c.name}`
                  }
                  aria-pressed={selectedCharIds.includes(c.id)}
                  className="w-full grid place-items-center cursor-[inherit] coarse-pointer:w-11 coarse-pointer:h-11 coarse-pointer:-mx-0.5 coarse-pointer:-my-3"
                >
                  <span
                    className={`w-5 h-5 rounded-md grid place-items-center transition-colors ${selectedCharIds.includes(c.id) ? 'bg-peach' : 'bg-white border border-ink/20 hover:border-ink/40'}`}
                  >
                    {selectedCharIds.includes(c.id) && <IconCheck className="w-3 h-3 text-on-peach" />}
                  </span>
                </button>
                <span className="flex items-center gap-3 min-w-0">
                  <Avatar name={c.name} color={c.color as CharColor} size={36} />
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5">
                      {/* No 44px touch size: the whole row or card is the touch target. */}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          /* Only a keyboard press asks for the focus back after assigning. */
                          assignOrOpen(c.id, e.detail > 0 ? null : e.currentTarget);
                        }}
                        aria-label={assignLabel(c.name)}
                        className="font-semibold text-ink truncate text-left cursor-pointer rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-peach"
                      >
                        {c.name}
                      </button>
                      {driftChapterCountFor(c.id) > 0 && (
                        <button
                          type="button"
                          title={`${driftChapterCountFor(c.id)} chapter${driftChapterCountFor(c.id) === 1 ? '' : 's'} with voice drift`}
                          aria-label={`${driftChapterCountFor(c.id)} chapter${driftChapterCountFor(c.id) === 1 ? '' : 's'} with voice drift`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onShowDrift(c.id);
                          }}
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700 text-[10px] font-bold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-peach"
                        >
                          <IconAlertTri className="w-2.5 h-2.5" />
                          {driftChapterCountFor(c.id)}
                        </button>
                      )}
                      {/* PR4 — 1.7B quality tier badge: visible when ttsModelKey is pinned */}
                      {storedTiers.get(c.id) === 'qwen3-tts-1.7b' && (
                        <span
                          data-testid={`tier-badge-${c.id}`}
                          title="Pinned to Qwen3-TTS 1.7B quality tier"
                          className="inline-flex items-center px-1.5 py-0.5 rounded-full bg-magenta/10 text-magenta text-[10px] font-bold"
                        >
                          1.7B
                        </span>
                      )}
                    </span>
                    <span className="block text-xs text-ink/60 truncate">
                      {c.attributes?.slice(0, 2).join(' · ')}
                    </span>
                  </span>
                </span>
                <span className="text-ink/70 truncate">{c.role}</span>
                <span className="flex items-center gap-3 min-w-0">
                  {voice ? (
                    <>
                      {/* A mouse click on the swatch intentionally bubbles to the row, so one
                          click plays the sample AND opens the profile drawer (the two plays
                          coalesce in play-sample-with-auto-load). A keyboard press (detail 0)
                          stops here: Enter on a button does only that button's action. */}
                      <span
                        onClick={(e) => {
                          if (e.detail === 0) e.stopPropagation();
                        }}
                      >
                        <VoiceSwatch
                          voice={voice}
                          size="sm"
                          showLabel={false}
                          onSelect={() => {
                            void playSampleFor(c, voice);
                          }}
                          loading={!!rowState[c.id]?.loading}
                        />
                      </span>
                      <span className="min-w-0">
                        <span className="block text-ink/80 truncate font-medium">
                          {voice.character}
                        </span>
                        {/* Voice profile line is identical for generated and
                            reused rows — the match-source line stacks below
                            it so the user still sees which prebuilt voice the
                            reused character will speak with. */}
                        <TtsVoiceLine ttsVoice={ttsVoice} />
                        {c.matchedFrom && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onShowMatchDetail(c.id);
                            }}
                            className="block text-[11px] text-purple-deep/70 hover:text-purple-deep truncate underline-offset-2 hover:underline"
                          >
                            From {c.matchedFrom.bookTitle} ·{' '}
                            {Math.round((c.matchedFrom.confidence ?? 0) * 100)}%
                          </button>
                        )}
                      </span>
                    </>
                  ) : (
                    <span className="min-w-0">
                      <span className="block text-ink/60 truncate italic">No library voice</span>
                      <TtsVoiceLine ttsVoice={ttsVoice} />
                    </span>
                  )}
                </span>
                <span className="text-right tabular-nums text-ink/80 font-medium">{c.lines}</span>
                <span className="flex flex-wrap gap-1">
                  {c.attributes?.slice(2, 4).map((a) => (
                    <Pill key={a}>{a}</Pill>
                  ))}
                </span>
                <span>
                  <StatusPill
                    c={c}
                    voice={voice}
                    projectEngine={ttsEngine}
                    renderedFallbackEngine={renderedFallbackByCharacter[c.id]}
                    usedEmotionsForChar={usedEmotions.get(c.id)}
                  />
                </span>
                <span
                  onClick={(e) => e.stopPropagation()}
                  className="flex flex-col items-start gap-0.5"
                >
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      void playSampleFor(c, voice);
                    }}
                    disabled={row?.loading}
                    title={
                      isPlayingThis
                        ? 'Stop sample'
                        : row?.loading
                          ? 'Generating…'
                          : `Generate & play a 12-second sample via ${ttsLabel(ttsModelKey)}`
                    }
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold transition-colors ${
                      row?.loading
                        ? 'bg-magenta/10 text-magenta cursor-wait'
                        : isPlayingThis
                          ? 'bg-magenta text-canvas hover:bg-magenta/90'
                          : 'bg-ink/6 text-ink/80 hover:bg-magenta/15 hover:text-magenta'
                    }`}
                  >
                    {row?.loading ? (
                      <IconSpinner className="w-3 h-3" />
                    ) : isPlayingThis ? (
                      <IconPause className="w-3 h-3" />
                    ) : (
                      <IconPlay className="w-3 h-3" />
                    )}
                    <span>
                      {row?.loading ? 'Generating…' : isPlayingThis ? 'Stop' : 'Play 12s'}
                    </span>
                  </button>
                  {row?.error && (
                    <span
                      className="text-[10px] text-red-600/80 truncate max-w-[100px]"
                      title={row.error}
                    >
                      ⚠ {row.error}
                    </span>
                  )}
                </span>
              </div>
            );
          })}
        </div>

        {/* Plan 81 wave 3 — <md: card list. Each character row collapses
            to a vertical card: checkbox top-left, avatar + name + drift
            badge in the header, role + tone chips + voice swatch + TTS
            line stacked, Status pill + Play-12s button on the action
            row. Drag-drop targets are wired the same way as the desktop
            grid rows so a desktop user with a narrow window still gets
            drag-to-reassign (Wave 4 will add the tap-to-assign affordance
            for touch devices). */}
        <div data-testid="cast-cards" className="md:hidden flex flex-col gap-3">
          {filtered.map((c) => {
            const voice = findVoiceForCharacter(c, library, true);
            const ttsVoice = resolveDisplayTtsVoice(c, voice, ttsEngine);
            const isDropTarget = dropTargetCharId === c.id;
            const sampleVoiceId = sampleScopeFor(c, bookId ?? undefined);
            const samplePrefix = `/audio/voices/${encodeURIComponent(sampleVoiceId)}-${modelKeyForEngineChoice(
              effectiveEngineFor(c),
              ttsModelKey,
            )}`;
            const isPlayingThis =
              playback.isPlaying && !!playback.currentUrl?.startsWith(samplePrefix);
            const row = rowState[c.id];
            const selected = selectedCharIds.includes(c.id);
            return (
              <div
                key={c.id}
                onDragOver={(e) => {
                  if (draggingVoiceId) {
                    e.preventDefault();
                    setDropTargetCharId(c.id);
                  }
                }}
                onDragLeave={() => setDropTargetCharId((t) => (t === c.id ? null : t))}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDrop(c.id);
                }}
                onClick={() => assignOrOpen(c.id)}
                className={`bg-white rounded-2xl border border-ink/10 shadow-card p-4 flex flex-col gap-3 text-left cursor-pointer transition-colors ${isDropTarget ? 'drop-active' : ''} ${selected ? 'bg-peach/4' : ''}`}
              >
                <div className="flex items-start gap-3">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleSelect(c.id);
                    }}
                    aria-label={selected ? `Deselect ${c.name}` : `Select ${c.name}`}
                    aria-pressed={selected}
                    className="min-w-[44px] min-h-[44px] -m-2.5 p-2.5 grid place-items-center shrink-0"
                  >
                    <span
                      className={`w-6 h-6 rounded-md grid place-items-center transition-colors ${selected ? 'bg-peach' : 'bg-white border border-ink/20'}`}
                    >
                      {selected && <IconCheck className="w-3.5 h-3.5 text-on-peach" />}
                    </span>
                  </button>
                  <Avatar name={c.name} color={c.color as CharColor} size={44} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          /* Only a keyboard press asks for the focus back after assigning. */
                          assignOrOpen(c.id, e.detail > 0 ? null : e.currentTarget);
                        }}
                        aria-label={assignLabel(c.name)}
                        className="font-semibold text-ink truncate text-left cursor-pointer rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-peach"
                      >
                        {c.name}
                      </button>
                      {driftChapterCountFor(c.id) > 0 && (
                        <button
                          type="button"
                          title={`${driftChapterCountFor(c.id)} chapter${driftChapterCountFor(c.id) === 1 ? '' : 's'} with voice drift`}
                          aria-label={`${driftChapterCountFor(c.id)} chapter${driftChapterCountFor(c.id) === 1 ? '' : 's'} with voice drift`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onShowDrift(c.id);
                          }}
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700 text-[10px] font-bold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-peach"
                        >
                          <IconAlertTri className="w-2.5 h-2.5" />
                          {driftChapterCountFor(c.id)}
                        </button>
                      )}
                    </div>
                    <p className="text-xs text-ink/60 truncate">{c.role}</p>
                  </div>
                  <span className="shrink-0 tabular-nums text-xs text-ink/60 self-center">
                    {c.lines}{' '}
                    <span className="text-ink/60">{c.lines === 1 ? 'line' : 'lines'}</span>
                  </span>
                </div>
                <div
                  className="flex items-center gap-3 min-w-0"
                  onClick={(e) => e.stopPropagation()}
                >
                  <VoiceSwatch
                    voice={
                      voice ?? {
                        id: sampleVoiceId,
                        character: c.name,
                        bookTitle: '',
                        bookId: '',
                        attributes: c.attributes ?? [],
                        gradient: ['#A55A2A', '#3C194F'],
                        usedIn: 0,
                        source: 'current',
                        ttsVoice,
                      }
                    }
                    size="sm"
                    showLabel={false}
                    onSelect={() => {
                      void playSampleFor(c, voice);
                    }}
                    loading={!!row?.loading}
                  />
                  <div className="flex-1 min-w-0">
                    {voice ? (
                      <span className="block text-sm text-ink/80 truncate font-medium">
                        {voice.character}
                      </span>
                    ) : (
                      <span className="block text-sm text-ink/60 truncate italic">
                        No library voice
                      </span>
                    )}
                    <TtsVoiceLine ttsVoice={ttsVoice} />
                    {c.matchedFrom && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onShowMatchDetail(c.id);
                        }}
                        className="block text-[11px] text-purple-deep/70 hover:text-purple-deep truncate underline-offset-2 hover:underline"
                      >
                        From {c.matchedFrom.bookTitle} ·{' '}
                        {Math.round((c.matchedFrom.confidence ?? 0) * 100)}%
                      </button>
                    )}
                  </div>
                </div>
                {(c.attributes?.length ?? 0) > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {c.attributes?.slice(0, 4).map((a) => (
                      <Pill key={a}>{a}</Pill>
                    ))}
                  </div>
                )}
                <div className="flex items-center justify-between gap-3">
                  <span>
                    <StatusPill
                    c={c}
                    voice={voice}
                    projectEngine={ttsEngine}
                    renderedFallbackEngine={renderedFallbackByCharacter[c.id]}
                    usedEmotionsForChar={usedEmotions.get(c.id)}
                  />
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void playSampleFor(c, voice);
                    }}
                    disabled={row?.loading}
                    title={
                      isPlayingThis
                        ? 'Stop sample'
                        : row?.loading
                          ? 'Generating…'
                          : `Generate & play a 12-second sample via ${ttsLabel(ttsModelKey)}`
                    }
                    className={`min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold transition-colors ${
                      row?.loading
                        ? 'bg-magenta/10 text-magenta cursor-wait'
                        : isPlayingThis
                          ? 'bg-magenta text-canvas hover:bg-magenta/90'
                          : 'bg-ink/6 text-ink/80 hover:bg-magenta/15 hover:text-magenta'
                    }`}
                  >
                    {row?.loading ? (
                      <IconSpinner className="w-3.5 h-3.5" />
                    ) : isPlayingThis ? (
                      <IconPause className="w-3.5 h-3.5" />
                    ) : (
                      <IconPlay className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {row?.loading ? 'Generating…' : isPlayingThis ? 'Stop' : 'Play 12s'}
                    </span>
                  </button>
                </div>
                {row?.error && (
                  <span className="text-[10px] text-red-600/80 truncate" title={row.error}>
                    ⚠ {row.error}
                  </span>
                )}
              </div>
            );
          })}
        </div>

        <p className="mt-4 text-xs text-ink/60 text-center hidden md:block">
          {draggingVoiceId
            ? 'Drop the voice on any character row to reassign.'
            : 'Drag a voice from the library onto a character to reuse it across this book and others in the series.'}
        </p>

        {selectedCharIds.length > 0 && (
          /* Plan 81 wave 3 — floating selection pill stays sticky at the
             bottom, but on <sm: drops the avatar pile (no room) and
             clamps its max-width to the viewport so it never overflows
             horizontally on a 375px phone. The action buttons all get
             min-h-[44px] for WCAG touch-target compliance. */
          <div className="fixed bottom-[max(1rem,calc(var(--mini-player-h,0px)_+_1rem))] sm:bottom-[max(1.5rem,calc(var(--mini-player-h,0px)_+_1.5rem))] left-1/2 -translate-x-1/2 z-30 fade-in max-w-[calc(100vw-1rem)]">
            <div className="floating-pill-inverse rounded-full shadow-float px-3 sm:px-4 py-2 flex items-center gap-2 sm:gap-3">
              <span className="text-xs text-canvas/60 hidden sm:inline">Selected</span>
              <span className="px-2 py-0.5 rounded-full bg-canvas/15 text-canvas font-bold text-sm tabular-nums">
                {selectedCharIds.length}
              </span>
              <span className="hidden sm:flex items-center -space-x-1.5">
                {selectedCharIds.slice(0, 4).map((id) => {
                  const c = characters.find((x) => x.id === id);
                  return c ? (
                    <Avatar key={id} name={c.name} color={c.color as CharColor} size={24} />
                  ) : null;
                })}
              </span>
              <span className="w-px h-5 bg-canvas/20 hidden sm:inline-block" />
              <button
                onClick={() => {
                  if (readOnly) return;
                  if (selectedCharIds.length === 2)
                    setCompareIds([selectedCharIds[0], selectedCharIds[1]]);
                }}
                disabled={selectedCharIds.length !== 2}
                title={
                  selectedCharIds.length === 2
                    ? 'Compare these two cast members'
                    : 'Select exactly 2 to compare'
                }
                {...pausedControlProps(readOnly)}
                className={`min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-full bg-canvas/15 text-canvas text-xs font-bold hover:bg-canvas/25 disabled:opacity-40 disabled:cursor-not-allowed ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}
              >
                Compare
              </button>
              <button
                onClick={() => setSelectedCharIds([])}
                aria-label="Clear selection"
                className="min-h-[44px] min-w-[44px] px-2 text-xs text-canvas/70 hover:text-canvas font-medium"
              >
                Clear
              </button>
            </div>
          </div>
        )}

        {compareIds &&
          (() => {
            const [aId, bId] = compareIds;
            const a = characters.find((c) => c.id === aId);
            const b = characters.find((c) => c.id === bId);
            if (!a || !b) return null;
            return (
              <CompareCastModal
                characters={[a, b]}
                bookIds={[bookId ?? '', bookId ?? '']}
                library={library}
                ttsModelKey={ttsModelKey}
                onSaveSide={(next) =>
                  setCharacters((prev) => prev.map((c) => (c.id === next.id ? next : c)))
                }
                onClose={() => setCompareIds(null)}
                onOpenProfile={(id) => {
                  setCompareIds(null);
                  onOpenProfile(id);
                }}
              />
            );
          })()}
      </div>

      {/* Plan 81 wave 3 — desktop aside (lg:+). Identical contract to
          the original sticky-aside path; just hidden under lg. */}
      {showLibrary && (
        <aside className="hidden lg:block self-start sticky top-24">
          <VoiceLibraryPanel
            library={library}
            draggingVoiceId={draggingVoiceId}
            setDraggingVoiceId={setDraggingVoiceId}
            compact
            characters={characters}
            onOpenProfile={onOpenProfile}
            onPlaySample={(c, v) => {
              void playSampleFor(c, v, true);
            }}
            onTapAssign={handleTapAssignToggle}
            assigningVoiceId={assigningVoice?.familyKey ?? assigningVoice?.id ?? null}
            assignDisabled={readOnly}
            bookLanguage={bookLanguage}
            bookId={bookId ?? undefined}
            ttsModelKey={ttsModelKey}
          />
        </aside>
      )}

      {/* Plan 81 wave 3 — mobile + tablet bottom-sheet (<lg:). Same
          showLibrary toggle drives this surface so the "Library" pill
          at the top of the cast view feels like a single state. Full-
          height on phone (h-[85vh] leaves a tap-to-dismiss strip at
          the top); half-height on tablet (md:h-[60vh]). Drag-and-drop
          STILL works from inside the sheet — the voice cards inherit
          their normal drag handlers and the underlying cast rows still
          listen for drop events, even though touch users will never
          discover the affordance (tap-to-assign lands in wave 4). */}
      {showLibrary && (
        <div
          className="lg:hidden fixed inset-0 z-40 fade-in"
          role="dialog"
          aria-modal="true"
          aria-label="Voice library"
        >
          <button
            type="button"
            onClick={() => setShowLibrary(false)}
            aria-label="Close voice library"
            className="absolute inset-0 w-full h-full bg-ink/30 cursor-default"
          />
          <div className="absolute bottom-0 left-0 right-0 h-[85vh] md:h-[60vh] bg-white rounded-t-3xl shadow-drawer flex flex-col">
            <div className="flex items-center justify-between px-5 pt-3 pb-2 border-b border-ink/10 shrink-0">
              <span className="w-10 h-1 rounded-full bg-ink/15 absolute left-1/2 top-2 -translate-x-1/2" />
              <h2 className="text-sm font-bold text-ink mt-1">Voice library</h2>
              <button
                type="button"
                onClick={() => setShowLibrary(false)}
                aria-label="Close voice library"
                className="min-w-[44px] min-h-[44px] -m-2 p-2 grid place-items-center text-ink/60 hover:text-ink rounded-full"
              >
                <IconClose className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-hidden">
              <VoiceLibraryPanel
                library={library}
                draggingVoiceId={draggingVoiceId}
                setDraggingVoiceId={setDraggingVoiceId}
                compact
                characters={characters}
                onOpenProfile={(id) => {
                  /* Close the sheet so the profile drawer underneath is
                     visible — sheet's z-40 backdrop would otherwise eat
                     all pointer events meant for the drawer. */
                  setShowLibrary(false);
                  onOpenProfile(id);
                }}
                onPlaySample={(c, v) => {
                  void playSampleFor(c, v, true);
                }}
                displayMode="sheet"
                onTapAssign={(v) => {
                  /* Capture the voice and close the sheet so the user
                     can see + tap the character rows below. The sticky
                     assignment banner stays visible regardless. */
                  handleTapAssignToggle(v);
                  if (
                    !assigningVoice ||
                    (assigningVoice.familyKey ?? assigningVoice.id) !== (v.familyKey ?? v.id)
                  ) {
                    setShowLibrary(false);
                  }
                }}
                assigningVoiceId={assigningVoice?.familyKey ?? assigningVoice?.id ?? null}
                assignDisabled={readOnly}
                bookLanguage={bookLanguage}
                bookId={bookId ?? undefined}
                ttsModelKey={ttsModelKey}
              />
            </div>
          </div>
        </div>
      )}

      {/* PR4 — Pin higher quality confirm dialog */}
      <ConfirmDialog
        open={pinDialogOpen}
        title="Pin 1.7B quality to all Qwen cast?"
        body={
          <p>
            Every Qwen voice in this book (and its series) will render at the higher-quality 1.7B
            tier — expressive prosody included. You can reset this at any time.
          </p>
        }
        confirmLabel="Pin to all cast"
        cancelLabel="Cancel"
        onConfirm={() => { void onConfirmPin(); }}
        onClose={() => setPinDialogOpen(false)}
      />

      {/* PR4 — Reset tier confirm dialog */}
      <ConfirmDialog
        open={resetDialogOpen}
        title="Reset Qwen cast to 0.6B default?"
        body={
          <p>
            All Qwen voices in this book (and its series) will return to the standard 0.6B tier.
          </p>
        }
        confirmLabel="Reset to 0.6B"
        cancelLabel="Cancel"
        onConfirm={() => { void onConfirmReset(); }}
        onClose={() => setResetDialogOpen(false)}
      />

      {pickAsk && pickAsk.bookId === bookId && (
        <PickQuestionDialog
          characterName={characters.find((c) => c.id === pickAsk.charId)?.name ?? pickAsk.charId}
          voiceName={pickAsk.pick.name}
          engineName={pickAsk.pick.engine.charAt(0).toUpperCase() + pickAsk.pick.engine.slice(1)}
          question={pickAsk.question}
          busy={pickBusy}
          onCancel={() => setPickAsk(null)}
          onAnswer={(series) => {
            setPickBusy(true);
            void assignPreset(pickAsk.charId, pickAsk.voice, {
              series,
              seriesDigest: pickAsk.question.seriesDigest,
            }).finally(() => setPickBusy(false));
          }}
          returnFocus={() => assignOpener.current}
        />
      )}

      {lastVoiceDialog}

      {/* #6243 — Assign onto a character that already has a designed voice. */}
      <ConfirmDialog
        open={replaceOpen}
        title={`Replace ${replaceName}'s voice?`}
        body={`${replaceName} already has a designed voice. Assigning will replace it with a copy of ${replaceAsk?.voice.voiceOwner?.character}'s voice, including any emotion variants. This can't be undone.${
          replaceAsk?.lastVoice ? ` ${lastVoiceQuestion(replaceAsk.lastVoice)}` : ''
        }`}
        confirmLabel="Replace voice"
        cancelLabel="Keep current voice"
        onConfirm={() => {
          if (!replaceAsk) return;
          setReplaceAsk(null);
          assignOpener.current?.focus();
          void assignVoice(replaceAsk.charId, replaceAsk.voice, true);
        }}
        onClose={() => {
          setReplaceAsk(null);
          assignOpener.current?.focus();
        }}
      />
    </div>
  );
}

function ttsLabel(key: TtsModelKey): string {
  return TTS_MODEL_OPTIONS.find((o) => o.id === key)?.label ?? key;
}

/* The card's Play: pin the name the card shows, keeping a library slot that the name stands for. */
function cardSampleSubject(card: Voice, engine: TtsEngine): Voice {
  const name = card.ttsVoice!.name;
  const slot = card.overrideTtsVoices?.[engine];
  const kept = slot?.libraryUuid && name === `xtts-${slot.libraryUuid}` ? slot : { name };
  return { ...card, overrideTtsVoices: { [engine]: kept }, overrideTtsVoice: null };
}

/* resolveDisplayTtsVoice now lives in ../lib/tts-voice-mapping (pure + testable
   without booting the view/router). */

/* Engine-aware Status display (plan 117 + reused-badge split). Renders two
   ORTHOGONAL markers via `resolveVoiceStatus`: the lifecycle pill (Needs voice
   → Designed → Generated for Qwen; Matched / Tuned / Locked otherwise) plus a
   small Carried badge whenever the voice was matched from a prior book — so a
   reused Qwen voice reads "Generated · Carried" instead of collapsing to a lone
   "Carried" pill. See src/lib/voice-status.ts for the resolution rules. */
function StatusPill({
  c,
  voice,
  projectEngine,
  renderedFallbackEngine,
  usedEmotionsForChar,
}: {
  c: Character;
  voice: Voice | undefined;
  projectEngine: TtsEngine;
  /* fe-16 — engine this character ACTUALLY rendered in (Qwen → Kokoro
     fallback). `'kokoro'` surfaces the "Fallback (Kokoro)" pill. */
  renderedFallbackEngine?: string | null;
  /* fs-34 — distinct per-quote emotions this character uses in the book.
     Rendered (Qwen only) as a per-emotion glyph strip on line 2. */
  usedEmotionsForChar?: Set<string>;
}) {
  /* Effective engine = the character's own override folded over the project
     default — so a default-engine character on a Qwen project follows the Qwen
     lifecycle (e.g. "Needs voice"), not a stale preset `voiceState` pill. */
  const effectiveEngine = c.ttsEngine ?? projectEngine;
  const { lifecycle, reused } = resolveVoiceStatus(
    c,
    voice,
    effectiveEngine,
    renderedFallbackEngine,
  );
  const isQwen = rendersInQwen(c, voice, effectiveEngine);
  const usedEmotions = usedEmotionsForChar ?? new Set<string>();
  const designed = new Set(Object.keys(c.overrideTtsVoices?.qwen?.variants ?? {}));
  const hasVariants = designed.size > 0;
  const showStrip = isQwen && (usedEmotions.size > 0 || hasVariants);
  if (!lifecycle && !reused && !showStrip) return null;
  return (
    <span className="inline-flex flex-col items-start gap-1.5">
      <span className="inline-flex items-center gap-1.5 flex-wrap">
        {lifecycle && <Pill color={lifecycle.color}>{lifecycle.label}</Pill>}
        {reused && <CarriedBadge />}
      </span>
      {showStrip && <VariantGlyphStrip usedEmotions={usedEmotions} designedEmotions={designed} />}
    </span>
  );
}

interface TtsVoiceLineProps {
  ttsVoice: { provider: string; name: string; description: string };
}
function TtsVoiceLine({ ttsVoice }: TtsVoiceLineProps) {
  /* Qwen is bespoke (no prebuilt catalog) — surface the engine name so a
     Qwen-pinned character reads "Qwen · Designed voice" instead of an empty
     name line. Preset engines keep the name · description shape. */
  const isQwen = ttsVoice.provider === 'qwen';
  /* fs-38 Wave 3c Task 25 [M-3] — a coqui library slot resolves to its raw
     storage key (xtts-<uuid>; see tts-voice-mapping.ts's
     resolveTtsVoiceForCharacter and the server's pickVoiceForEngine), never
     a human name — both the client stub AND the hydrated `voice.ttsVoice`
     from GET /api/voices carry it verbatim once a library voice is
     assigned. Surface it as "Cloned voice" instead of printing the storage
     key. This covers the cast-view/picker third of M-3; the audition route
     (Task 27) and the library card (Task 28) own the other two. */
  const isCoquiClone = ttsVoice.provider === 'coqui' && ttsVoice.name.startsWith('xtts-');
  return (
    <span
      title={
        isQwen
          ? `Qwen bespoke voice — ${ttsVoice.description}`
          : isCoquiClone
            ? `Cloned voice — ${ttsVoice.description}`
            : `Prebuilt ${ttsVoice.provider} voice — ${ttsVoice.description}`
      }
      className="block text-[11px] text-ink/60 truncate"
    >
      {isQwen ? (
        <>
          <span className="font-semibold text-ink/70">Qwen</span>
          {/* Surface the designed voiceId (e.g. "qwen-wren") so the row is
              self-explanatory without opening the profile drawer. Omit the
              segment when no voice has been designed yet — keeps the line
              reading "Qwen · No voice designed yet". */}
          {ttsVoice.name && <span className="text-ink/60"> · {ttsVoice.name}</span>}
          <span className="text-ink/60"> · {ttsVoice.description}</span>
        </>
      ) : isCoquiClone ? (
        <>
          <span className="font-semibold text-ink/70">Cloned voice</span>
          <span className="text-ink/60"> · {ttsVoice.description}</span>
        </>
      ) : (
        <>
          <span className="font-semibold text-ink/70">{ttsVoice.name}</span>
          <span className="text-ink/60"> · {ttsVoice.description}</span>
        </>
      )}
    </span>
  );
}

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  IconClose,
  IconWaveform,
  IconRefresh,
  IconStar,
  IconLock,
  IconPlus,
  IconPause,
  IconSpinner,
  IconChevD,
} from '../lib/icons';
import type { PickQuestion, SeriesRosterEntry } from '../lib/api';
import {
  ALL_TTS_ENGINES,
  TTS_MODEL_OPTIONS,
  engineForModelKey,
  modelKeyForEngineChoice,
} from '../lib/tts-models';
import type { BaseVoice, TtsEngine, TtsModelKey } from '../lib/types';
import {
  Avatar,
  VoiceSwatch,
  Pill,
  PrimaryButton,
  CarriedBadge,
  VariantsBadge,
} from '../components/primitives';
import {
  autoNamesOwnRow,
  borrowsVoiceLink,
  hasDesignedVoice,
  hasOwnDesign,
  resolveVoiceStatus,
} from '../lib/voice-status';
import { CHAR_COLORS } from '../lib/colors';
import { sampleScopeFor } from '../lib/sample-scope';
import type { Character, Voice, CharColor } from '../lib/types';
import { useSamplePlayback } from '../lib/use-sample-playback';
import { playSampleWithAutoLoad, type SampleStatus } from '../lib/play-sample-with-auto-load';
import {
  resolveTtsVoiceForCharacter,
  rowSampleSubject,
} from '../lib/tts-voice-mapping';
import { ownClone, withoutBorrowedVoice } from '../lib/saved-voices';
import { gradientForTtsVoice } from '../lib/voice-palette';
import { useStore } from 'react-redux';
import { useAppDispatch, useAppSelector, type RootState } from '../store';
import { selectHoldsBook } from '../store/open-book';
import { flushBookPersistence, type BookFlushOutcome } from '../store/persistence-middleware';
import { refreshVoiceCards, saveVoiceOverride } from '../store/assign-voice-shared';
import { PickQuestionDialog } from '../components/pick-question-dialog';
import { ConfirmDialog } from './confirm-dialog';
import { lastVoiceQuestion, type LastVoice } from '../lib/last-voice-text';
import { useLastVoiceAsk } from '../components/use-last-voice-ask';
import type { Series } from '../components/series-choice';
import { takeCastVoices } from '../store/take-cast-voices';
import { sayFollowers } from '../store/say-followers';
import { useLocalAnalyzerGuard } from '../hooks/use-local-analyzer-guard';
import { voicesActions } from '../store/voices-slice';
import { notificationsActions } from '../store/notifications-slice';
import { api } from '../lib/api';
import { buildCharacterHint } from '../lib/build-character-hint';
import { VoicePreviewButton } from '../components/voice-preview-button';
import { VoiceOverridePicker } from '../components/voice-override-picker';
import { VoiceEnginePicker, type EngineChoice } from '../components/voice-engine-picker';
import { EmotionVariantDesigner } from '../components/emotion-variant-designer';
import { UnlinkAliasDialog, type UnlinkDestination } from './unlink-alias-dialog';
import { VoiceCompareModal } from './voice-compare-modal';
import { noteSeriesSaved, noteVoiceChange, voiceBeforeOf, voiceKey } from './voice-before';
import { CharacterSearchPicker } from '../components/character-search-picker';
import { castActions } from '../store/cast-slice';
import {
  CAST_EDITS_PAUSED_TOOLTIP,
  CastEditsPausedBanner,
  pausedControlProps,
  useCastReadOnly,
} from '../components/cast-edits-paused-banner';
import { castDesignActions } from '../store/cast-design-slice';
import { refreshEmotionVariants } from '../store/emotion-variants-refresh';
import {
  assignVoice,
  fetchVoiceLibrary,
  unassignVoice,
  promoteCharacterVoice,
  type VoiceLibraryEntry,
} from '../store/voice-library-slice';
import { type DesignPhase } from '../lib/design-phase';

/* fs-38 Wave 1, Task 16 — module-level empty array so the defensive
   voiceLibrary-slice read below (see EMPTY_LIBRARY_BOOKS in voices.tsx /
   EMPTY_LIBRARY_ENTRIES in voice-library-panel.tsx for the same pattern)
   returns a stable reference when the slice isn't registered — most
   existing profile-drawer test stores don't carry it. */
const EMPTY_MY_VOICES: VoiceLibraryEntry[] = [];

/* Default preview line. Pangram + a short follow-on so the user can
   hear consonant + vowel coverage AND a held sentence at typical
   reading pace. Persisted across drawer opens via localStorage so the
   user only customises it once per session. */
const DEFAULT_PREVIEW_TEXT =
  'The quick brown fox jumps over the lazy dog. The sun shone over the field.';
/* fs-2 — Russian preview pangram (covers the alphabet) so a Russian book's
   voice preview/calibration default speaks Russian, not the English fox. */
const RU_PREVIEW_TEXT = 'Съешь же ещё этих мягких французских булок да выпей чаю.';
const PREVIEW_TEXT_STORAGE_KEY = 'voice-preview-sample-text';

/** fs-2 — the default preview text is keyed on the book language so a Russian
    book doesn't show the English pangram. A user's stored override still wins
    (their explicit choice). */
function defaultPreviewTextForLanguage(language?: string): string {
  return language && language !== 'en' && language.toLowerCase().startsWith('ru')
    ? RU_PREVIEW_TEXT
    : DEFAULT_PREVIEW_TEXT;
}

function loadInitialPreviewText(language?: string): string {
  const fallback = defaultPreviewTextForLanguage(language);
  if (typeof window === 'undefined') return fallback;
  try {
    const stored = window.localStorage.getItem(PREVIEW_TEXT_STORAGE_KEY);
    if (stored && stored.trim()) return stored;
  } catch {
    /* Private-browsing / storage-disabled — fall through to default. */
  }
  return fallback;
}

interface Props {
  character: Character;
  voice: Voice | undefined;
  /** Current book id — required for the plan-108 per-character Qwen flow
      (voice-style generate, design-voice, series-scoped override). When
      absent (no book context), the engine picker still renders but the
      Qwen design sub-flow is unavailable. */
  bookId?: string;
  onClose: () => void;
  /** Meta is for the change-log entry in layout.tsx. `hadConflict`: a gender or age edit made
      this Save remove the row's link. `voiceStays`: and she keeps the voice. */
  onSave: (next: Character, meta: { hadConflict: boolean; voiceStays?: boolean }) => void;
  onLock: (character: Character) => void;
  onShowMatchDetail?: (id: string) => void;
  onRegenerateCharacter?: (id: string) => void;
  /** fs-26 — open the per-character "Fix audio" modal (loudness boost /
      re-record + splice) for this character. Omitted = button hidden. */
  onFixAudio?: (id: string) => void;
  /** Other characters in the cast that this character could be merged INTO
      (i.e. the surviving identity). When omitted or empty, the merge
      affordance hides itself. Layout passes `cast \ this`. */
  mergeCandidates?: Character[];
  /** Characters from prior books in the same series — rendered as a
      separate optgroup under the in-book candidates so the user can
      manually link a duplicate ("Hartwell Brennan Vale") to its canonical
      form ("Hart" from book 1) when the auto-matcher's name-score floor
      missed the connection. Each entry carries the prior bookId so the
      link-prior endpoint can address it. */
  mergeCandidatesPrior?: PriorMergeCandidate[];
  /** Fold this character (source) into another (target). Surviving target
      gains `source.name` in its aliases list; all sentences source said are
      reattributed to target. Returns a promise so the UI can show progress
      / surface errors. Drawer closes on resolve. */
  /* `false`: the user said no to the last-voice question, so the picker stays as it is. */
  onMerge?: (sourceId: string, targetId: string) => Promise<boolean | void>;
  /** Manual continuity link — declares "this character (source) is the
      same person as that one (target) from a prior book in the same
      series." Server appends source.name to target's aliases on disk and
      returns a matchedFrom payload the parent uses to seed the
      "Continuity preserved" footer. */
  onLinkPrior?: (
    sourceId: string,
    targetBookId: string,
    targetCharacterId: string,
  ) => Promise<boolean | void>;
  /** Split an alias chip back into its own standalone cast member. The
      auto-fold step (server/src/analyzer/fold-minor-cast.ts) and the
      manual merge route are append-only; this is the only reverse path.
      Layout's handler fires the unlink-alias endpoint, dispatches the
      delta reducer, and opens the reassign-lines flow seeded with
      the server-returned impacted chapters so the user can move the
      right sentences to the new character. */
  onUnlinkAlias?: (
    sourceCharacterId: string,
    aliasName: string,
    destination: UnlinkDestination,
  ) => Promise<void>;
  /** Append a typed name to this character's aliases array. No sentence
      movement — this is for stitching in a name the analyzer missed.
      Used by the Profile Drawer's "+ Add alias" affordance. */
  onAddAlias?: (characterId: string, aliasName: string) => Promise<void>;
  /** Set this character's primary display name. Powers the header rename
      affordance (free-text) and the per-alias-chip "Make primary" promote.
      The old name is always demoted into aliases so a rename never loses a
      name. Dispatch-only (no API call) — the cast-slice persistence rule
      round-trips it to cast.json. When omitted, both affordances hide. */
  onRename?: (characterId: string, name: string) => void;
  /** Plan 101 follow-up (fe-8) — an auto-detected cross-book duplicate
      candidate for THIS character (same base voice, same series, name dedup
      hit, not already linked/variant-marked). When present the Voice-profile
      header renders a "⚠ Possible duplicate of …" chip; clicking it fires
      `onReviewDuplicate`. Omitted → no chip. */
  duplicateOther?: { name: string; bookTitle: string } | null;
  /** Open the duplicate-review modal for this character's candidate. Layout
      wires this to mount `DuplicateReviewModal` pre-populated with the pair. */
  onReviewDuplicate?: () => void;
  /** Plan 130 follow-up (fe-16) — the engine this character ACTUALLY rendered
      in last generation when it differs from its configured engine. `'kokoro'`
      surfaces the "Fallback (Kokoro)" status pill. Threaded into
      `resolveVoiceStatus` as the 4th arg. */
  renderedFallbackEngine?: string | null;
  /** fs-56 — whether the Qwen 1.7B-Base is currently resident on the sidecar.
      When true, the engine picker shows the "Higher quality (1.7B)" toggle. */
  qwen17bAvailable?: boolean;
  /** Open the bulk reassign-lines flow seeded with this character as the
      source. Layout wires this to `setReassignSource({ kind: 'character',
      characterId })`. Omitted = the "Reassign lines…" action hides. */
  onReassignLines?: (characterId: string) => void;
}

export interface PriorMergeCandidate {
  id: string;
  name: string;
  bookId: string;
  bookTitle: string;
}

type CharGender = NonNullable<Character['gender']>;
type CharAgeRange = NonNullable<Character['ageRange']>;

/* Standing background buckets the analyser's fold step creates and the
   cast-merge route auto-synthesises on first downgrade. Keep in sync with
   server/src/analyzer/fold-minor-cast.ts's MALE_BUCKET_ID /
   FEMALE_BUCKET_ID. */
const UNKNOWN_MALE_ID = 'unknown-male';
const UNKNOWN_FEMALE_ID = 'unknown-female';
const NARRATOR_ID = 'narrator';
/* Discriminator for prior-book options in the merge dropdown so the
   change handler can distinguish "fold into another in-book character"
   from "link to a prior series character" without parsing bookIds
   (which contain `__` separators). Option value is
   `${PRIOR_PREFIX}${index}` for priors; the index resolves back to the
   PriorMergeCandidate via the priorByKey Map at render time. */
const PRIOR_PREFIX = 'prior:';
const GENDER_OPTIONS: Array<{ value: CharGender; label: string }> = [
  { value: 'male', label: 'Male' },
  { value: 'female', label: 'Female' },
  { value: 'neutral', label: 'Neutral' },
];
const AGE_OPTIONS: Array<{ value: CharAgeRange; label: string }> = [
  { value: 'child', label: 'Child' },
  { value: 'teen', label: 'Teen' },
  { value: 'adult', label: 'Adult' },
  { value: 'elderly', label: 'Elderly' },
];

export function ProfileDrawer({
  character,
  voice,
  bookId,
  onClose,
  onSave,
  onLock,
  onShowMatchDetail,
  onRegenerateCharacter,
  onFixAudio,
  mergeCandidates,
  mergeCandidatesPrior,
  onMerge,
  onLinkPrior,
  onUnlinkAlias,
  onAddAlias,
  onRename,
  duplicateOther,
  onReviewDuplicate,
  renderedFallbackEngine,
  qwen17bAvailable = false,
  onReassignLines,
}: Props) {
  const [tone, setTone] = useState(
    character.tone ?? { warmth: 50, pace: 50, authority: 50, emotion: 50 },
  );
  /* Editable identity. The analyzer's guess (or the absence of one) seeds
     these; saving the drawer persists them onto the character. They drive
     the voice picker server-side, so a wrong inference can be corrected
     manually without retriggering analysis. */
  const [gender, setGender] = useState<CharGender | ''>(character.gender ?? '');
  const [ageRange, setAgeRange] = useState<CharAgeRange | ''>(character.ageRange ?? '');
  const c = CHAR_COLORS[character.color as CharColor] ?? CHAR_COLORS.narrator;
  const playback = useSamplePlayback();
  const dispatch = useAppDispatch();
  /* Plan 291 (#4031) — the cast is read-only while a re-analysis runs: what
     writes the cast slice (Save, rename, tone, lock, link-prior) is disabled;
     merge, aliases and the library assign save through their own routes and
     stay live. */
  const readOnly = useCastReadOnly();
  const store = useStore<RootState>();
  const ttsModelKey = useAppSelector((s) => s.ui.ttsModelKey);
  const personaWriter = useAppSelector((s) => s.account?.personaWriter);
  /* #3084 W4 — a persona engine on the Voice engine's card pauses a running render first. */
  const { guard: personaGuard, modal: personaGuardModal } = useLocalAnalyzerGuard({ purpose: 'design' });
  const ttsEngine = engineForModelKey(ttsModelKey);
  /* fs-2 — the open book's language, so the preview/calibration default speaks
     the right language (Russian pangram for a Russian book). */
  const bookLanguage = useAppSelector(
    (s) => s.library?.books?.find((b) => b.bookId === bookId)?.language ?? 'en',
  );
  /* fs-60 — engines eligible for this book's language, as reported by the
     server (independent of which engines are installed here). Defaults to
     "everything" so a book with no eligibility data (or a test fixture that
     predates fs-60) stays fully unlocked, matching pre-fs-60 behaviour. */
  const eligibleTtsEngines = useAppSelector(
    (s): readonly TtsEngine[] =>
      s.library?.books?.find((b) => b.bookId === bookId)?.eligibleTtsEngines ?? ALL_TTS_ENGINES,
  );
  const baseVoices = useAppSelector((s) => s.voices.baseVoices);
  const baseVoicesLoaded = useAppSelector((s) => s.voices.baseVoicesLoaded);
  /* "Design full cast" — lock the single-design button while a bulk run owns
     this book's designs (the server also 409s; this stops a doomed click). */
  const bulkDesignActive = useAppSelector(
    (s) =>
      s.castDesign.active?.kind === 'bulk' &&
      s.castDesign.active.state === 'running' &&
      s.castDesign.active.bookId === bookId,
  );
  /* This character's live single-design snapshot (background job, plan
     single-voice-design-background). Non-null only while a single design for
     THIS character is in flight (or staged ready-to-compare) — so reopening the
     drawer mid-design shows live progress and a completed re-design opens the
     A/B compare. Drives the engine picker's progress + the compare effect. */
  const singleDesign = useAppSelector((s) =>
    s.castDesign.active?.kind === 'single' && s.castDesign.active.characterId === character.id
      ? s.castDesign.active
      : null,
  );
  const sliceDesigning = singleDesign?.state === 'running';
  const slicePhase: DesignPhase = singleDesign?.phase ?? 'designing';
  const [overrideError, setOverrideError] = useState<string | null>(null);
  /* #6391 — a pick the server asks about first. Nothing is written or shown until the answer. */
  const [pickAsk, setPickAsk] = useState<{ pick: BaseVoice; question: PickQuestion } | null>(null);
  const [pickBusy, setPickBusy] = useState(false);
  const [sampleStatus, setSampleStatus] = useState<SampleStatus | 'idle'>('idle');
  const [sampleError, setSampleError] = useState<string | null>(null);
  /* Surfaces the auto-evict banner inline above the sample row when the
     JIT model-load path actually unloaded the analyzer. Stays visible
     through synth and the brief moment after playback starts so the
     user has time to read it. Cleared on the next click. */
  const [evictionBanner, setEvictionBanner] = useState<string | null>(null);
  const sampleLoading = sampleStatus !== 'idle';

  /* A pick or Auto for this row alone, by her own id. A pick on a linked character can come back
     as a question (#6391), which the dialog answers through this same function. */
  /* #6391 -- an Auto that takes a last voice is asked about. */
  const { askingLastVoice, lastVoiceDialog } = useLastVoiceAsk();
  const autoQuestion = {
    title: `Use the automatic voice for ${character.name}?`,
    confirmLabel: 'Change voice',
  };
  /* Plan 317 -- an Auto or a removed My voice can put the linked character's voice on the row, on
     another engine. Take the engine and the designed voice over, or a Save writes the old ones. */
  const storeRow = () => store.getState().cast.characters.find((c) => c.id === character.id);
  function takeAnsweredVoice(was: Character | undefined, choiceThen: EngineChoice) {
    const now = storeRow();
    if (!character.matchedFrom || !was || !now) return;
    const voiceOf = (c: Character) =>
      JSON.stringify([c.ttsEngine ?? null, c.overrideTtsVoices?.qwen?.name ?? null]);
    /* An engine the user chose since the request stands. */
    if (voiceOf(was) === voiceOf(now) || engineChoiceRef.current !== choiceThen) return;
    if (!lockedToQwen) {
      const engine = now.ttsEngine;
      setEngineChoice(engine && pickerEngines.includes(engine) ? engine : 'default');
    }
    setDesignedVoiceId(now.overrideTtsVoices?.qwen?.name ?? null);
    setStagedVoiceUuid(now.voiceUuid);
  }
  async function writeOwnRow(
    book: string,
    next: BaseVoice | null,
    answer?: { series: Series; seriesDigest: string },
  ) {
    const was = storeRow();
    const choiceThen = engineChoiceRef.current;
    try {
      let question: PickQuestion | undefined;
      const written = await askingLastVoice(autoQuestion, async (confirmLastVoice) => {
        const res = await dispatch(
          saveVoiceOverride(character.id, next, {
            scope: 'book',
            bookId: book,
            ...answer,
            ...(confirmLastVoice ? { confirmLastVoice } : {}),
          }),
        );
        question = res.question;
        return res.lastVoice;
      });
      if (!written) return;
      if (question && next) {
        setPickAsk({ pick: next, question });
        return;
      }
      setPickAsk(null);
      takeAnsweredVoice(was, choiceThen);
      void dispatch(refreshVoiceCards(book, ttsEngine));
    } catch (err) {
      setPickAsk(null);
      setOverrideError((err as Error).message);
    }
  }

  /* ── Plan 108 per-character engine + bespoke-voice state ──────────────
     `engineChoice` mirrors Character.ttsEngine ('default' = use the
     project default; a real engine = per-character override). `persona`
     is the editable Character.voiceStyle. The design flow caches a
     bespoke Qwen embedding server-side and returns an audition the drawer
     plays; on Save we pin the designed voiceId series-scoped. The
     narrator usually stays default — no character to design a voice for. */
  /* fs-2/fs-60 — when a book hard-locks to Qwen (no Coqui/Kokoro fallback for
     its language; see `lockedToQwen` below), default the choice to 'qwen'
     regardless of any stale/reused ttsEngine on disk, matching the server's
     force-Qwen gate. */
  /* fs-60 — lockedToQwen means "the ONLY eligible engine is Qwen" (a
     non-English language with no Coqui/Kokoro fallback), NOT "there's exactly
     one eligible engine" — a Kokoro-only or Coqui-only install on an ENGLISH
     book must not hard-lock to a disabled, uninstalled Qwen option. */
  const lockedToQwen = eligibleTtsEngines.length === 1 && eligibleTtsEngines[0] === 'qwen';
  /* The engines the picker actually renders option rows for: what it offers,
     narrowed to what this book's language allows. */
  const pickerEngines: TtsEngine[] = (['kokoro', 'qwen', 'coqui'] as const).filter((e) =>
    eligibleTtsEngines.includes(e),
  );
  /* #1534 — clamp the seed to an engine the picker can actually show.
     `cast-link-prior.ts` copies a prior character's `ttsEngine` onto the
     linked one with no language check, and since fs-60 a non-English book no
     longer hard-locks to Qwen, so an ineligible 'kokoro' can reach a
     ru/es/fr/de book. (Automatic series reuse can NOT do this — it vetoes
     cross-language candidates outright, `series-reuse-link.ts` — which is why
     the reuse-path comment further down still correctly says a reused
     character's own `ttsEngine` stays empty.) An unclamped seed leaves the
     controlled <select> on a value with no matching option: React's
     `updateOptions` then selects the first option, so it displays
     "Default (…)" — in a real browser, not just jsdom — while Save writes the
     stale engine the user never picked. Clamp against `pickerEngines`, NOT
     `eligibleTtsEngines`: 'gemini'/'piper' are language-eligible yet have no
     option row, and normalising an engine this drawer cannot represent to
     'default' is deliberate. Server-side the force-loop still corrects the
     engine at render, so this was never wrong audio. */
  const [engineChoice, setEngineChoice] = useState<EngineChoice>(
    lockedToQwen
      ? 'qwen'
      : character.ttsEngine != null && pickerEngines.includes(character.ttsEngine)
        ? character.ttsEngine
        : 'default',
  );
  const engineChoiceRef = useRef(engineChoice);
  engineChoiceRef.current = engineChoice;
  /* #6283 — what the drawer opened with, for the Save of a row on a shared voice. */
  const [opened] = useState(() => ({
    engine: engineChoice,
    qwenName: character.overrideTtsVoices?.qwen?.name,
  }));
  /* The seed alone is not enough: `useState`'s initializer runs once at MOUNT,
     but `eligibleTtsEngines` arrives on a different fetch than the cast. On
     the `?profile=<id>` deep-link cold boot the drawer can mount while
     `state.library.books` is still empty — eligibility falls back to
     ALL_TTS_ENGINES, a stale 'kokoro' passes the clamp, and when the library
     lands the option row vanishes with nothing re-deriving the choice. Narrow
     the choice whenever it stops being renderable; a still-renderable choice
     (including one the user just picked) is left alone. */
  const pickerEnginesKey = pickerEngines.join(',');
  useEffect(() => {
    if (lockedToQwen) return;
    if (engineChoice !== 'default' && !pickerEngines.includes(engineChoice)) {
      setEngineChoice('default');
    }
    /* `pickerEngines` is a fresh array each render — depend on its contents. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickerEnginesKey, engineChoice, lockedToQwen]);
  /* fs-56 — per-character 1.7B Quality-tier model key. Seeded from the character's
     existing ttsModelKey (if any) so a re-open shows the prior selection. */
  const [charModelKey, setCharModelKey] = useState<'qwen3-tts-1.7b' | null>(
    character.ttsModelKey === 'qwen3-tts-1.7b' ? 'qwen3-tts-1.7b' : null,
  );
  const [persona, setPersona] = useState<string>(character.voiceStyle ?? '');
  const personaRef = useRef(persona);
  personaRef.current = persona;
  const [personaBusy, setPersonaBusy] = useState(false);
  const [engineError, setEngineError] = useState<string | null>(null);
  /* #6243 — an old "Assign" left some rows with another character's voice id and
     no voice of their own, or only a title-only `matchedFrom`. Remembered from
     open: a design mirrors its slot into such a row, and it still borrows its
     link afterwards. Also read live (#6283): assigning or removing a My voices
     voice takes a row off a shared voice while the drawer is open. */
  const [borrowedOnOpen] = useState(() =>
    borrowsVoiceLink(character, store.getState().cast?.characters ?? []),
  );
  const liveCast = useAppSelector((s) => s.cast?.characters);
  const onSharedVoice = !!character.sharedVoiceId && character.sharedVoiceId === character.voiceId;
  const borrowsLink =
    borrowsVoiceLink(character, liveCast ?? []) || (borrowedOnOpen && !onSharedVoice);
  /* A row with its own slot and no `voiceUuid` renders from the file under `voiceId`, so
     until it has a uuid its link holds its voice. (A design first moves such a row onto a file of its
     own and drops the link: `readRowForDesign` in server/src/routes/qwen-voice.ts.)
     Read on open: a design mirrors a slot into a row that had none. */
  const [openedWithSlot] = useState(() => hasOwnDesign(character));
  /* The matched card, only when its voice really is this row's: what the Qwen
     voice and `voiceUuid` below may fall back to. Without a full link, a card whose
     voice another character holds is not. */
  const cardIsAnothers =
    !character.matchedFrom?.bookId &&
    !!voice?.voiceOwner &&
    voice.voiceOwner.characterId !== character.id;
  const ownCardVoice =
    !borrowsLink && !cardIsAnothers && hasDesignedVoice(character, voice) ? voice : undefined;
  /* Plan 317 -- the voice cards say whose id her `voiceId` is, so they are read first if the app
     has none yet. */
  async function namesHerRow(book: string): Promise<boolean> {
    const { cast, voices } = store.getState();
    const opts = { bookId: book, borrowsLink, cast: cast.characters, cards: voices.voices };
    if (autoNamesOwnRow(character, opts)) return true;
    if (voices.loaded) return false;
    const res = await api.getVoices({ currentBookId: book, engine: ttsEngine });
    return autoNamesOwnRow(character, { ...opts, cards: res.voices });
  }
  /* Designed voiceId staged this session — set by Design & preview, read
     by Save to write overrideTtsVoices.qwen.name. Seeds from the existing
     assignment so a re-open of an already-Qwen character can Save without
     re-designing. A REUSED character carries its Qwen voice on the matched
     library `voice` (the reuse path leaves the character's own `ttsEngine`/
     `overrideTtsVoices` empty), so fall back to the matched voice — otherwise
     the drawer reads "No voice designed yet" and blocks the sample while the
     cast row correctly shows the reused Qwen voice. */
  const [designedVoiceId, setDesignedVoiceId] = useState<string | null>(
    character.overrideTtsVoices?.qwen?.name ??
      ownCardVoice?.overrideTtsVoices?.qwen?.name ??
      (ownCardVoice?.ttsVoice?.provider === 'qwen' ? ownCardVoice.ttsVoice.name : null) ??
      null,
  );
  /* #6609 — the Qwen voice as the drawer opened it. The server decides which other rows a Save
     reaches, and needs the voice they are still on: every change below is noted (voice-before.ts). */
  const [openedVoice] = useState(() => ({
    name: designedVoiceId,
    voice:
      designedVoiceId === null
        ? null
        : {
            voiceUuid: character.voiceUuid ?? ownCardVoice?.voiceUuid,
            libraryUuid: (character.overrideTtsVoices?.qwen ?? ownCardVoice?.overrideTtsVoices?.qwen)
              ?.libraryUuid,
          },
  }));
  const beforeKey = voiceKey(bookId, character);
  /* #6259 — a redesign was approved in this drawer: its voice can have the name of a borrowed one. */
  const redesignApprovedRef = useRef(false);
  /* srv-43: voiceUuid of the just-designed or just-approved voice, seeded
     before the cast refetch so "Play 12s" can resolve the uuid-keyed cache
     entry immediately. Starts from the persisted value (if any). */
  const [stagedVoiceUuid, setStagedVoiceUuid] = useState<string | undefined>(
    character.voiceUuid ?? ownCardVoice?.voiceUuid,
  );
  /* fs-38 Wave 1, Task 16 — "My voices" picker + "Save to my voices",
     surfaced alongside the Qwen design sub-flow. `libraryActionBusy` holds
     either a voiceUuid (an assign in flight) or the literal 'promote' (a
     save-to-library in flight) so each button's own spinner/disabled state
     is independent; `libraryActionError` is a small inline message shared
     by both, matching this drawer's existing local-error convention
     (`engineError`/`overrideError`) rather than a global toast. */
  const [libraryActionBusy, setLibraryActionBusy] = useState<string | null>(null);
  const [libraryActionError, setLibraryActionError] = useState<string | null>(null);
  /* #6434, #6508 — notes on a SUCCESSFUL assign (Coqui decline, server `warning`);
     amber, never the error slot. */
  const [libraryActionNotice, setLibraryActionNotice] = useState<string | null>(null);
  /* Defensive read — see EMPTY_MY_VOICES above. */
  const myVoicesEntries = useAppSelector(
    (s) => (s as { voiceLibrary?: { entries: VoiceLibraryEntry[] } }).voiceLibrary?.entries,
  );
  const myVoices = myVoicesEntries ?? EMPTY_MY_VOICES;
  /* Whether the qwen voice in play is a CLONE: the live cast slot says so
     (`assignMyVoice` mirrors `provenance` into it), OR the My voices entry the
     slot points at is cloned / consented / linked to a clone (the slot's copy
     of `provenance` can lag a relabelled entry). "Save to my voices" would copy
     a clone into an unconsented `designed` entry that Revoke can't reach, so
     the server refuses it (403) and the drawer must not offer it. */
  const qwenSlot = character.overrideTtsVoices?.qwen;
  const qwenSlotEntry = qwenSlot?.libraryUuid
    ? myVoices.find((e) => e.voiceUuid === qwenSlot.libraryUuid)
    : undefined;
  /* The drawer loads the library on mount when the slice is idle, or retries
     once per mount after a failed load (`error` is otherwise terminal, hiding
     the picker for the session). Save stays unavailable until a slot's entry
     has loaded (a failed load stays unavailable — we can't prove it isn't a
     clone). */
  const libraryStatus = useAppSelector(
    (s) => (s as { voiceLibrary?: { status: string } }).voiceLibrary?.status,
  );
  const qwenEntryPending = !!qwenSlot?.libraryUuid && !qwenSlotEntry && libraryStatus !== 'ready';
  const libraryLoadTriedRef = useRef(false);
  useEffect(() => {
    if (libraryLoadTriedRef.current) return;
    if (libraryStatus === 'idle' || libraryStatus === 'error') {
      libraryLoadTriedRef.current = true;
      void dispatch(fetchVoiceLibrary());
    }
  }, [libraryStatus, dispatch]);
  const qwenVoiceIsClone =
    qwenEntryPending ||
    qwenSlot?.provenance === 'cloned' ||
    qwenSlotEntry?.provenance === 'cloned' ||
    !!qwenSlotEntry?.consent ||
    !!(qwenSlotEntry as { clonedFrom?: unknown } | undefined)?.clonedFrom;

  /* Assigns a "My voices" entry to THIS character (fs-38 spec §2/§5's
     assign flow) — the server writes cast.json directly, so mirror the
     result into the drawer's own session state (same pattern
     `setQwenOverrideName` already documents for the bulk-design SSE
     stream: "the server already persisted it — this is local-only, no
     persist rule") so Save/Play behave as if this character had been
     designed, without waiting on a full cast refetch. */
  const [lastVoiceAsk, setLastVoiceAsk] = useState<{
    entry: VoiceLibraryEntry;
    lastVoice: LastVoice;
  } | null>(null);
  async function assignMyVoice(entry: VoiceLibraryEntry, confirmLastVoice?: true) {
    if (!bookId) return;
    setLibraryActionError(null);
    setLibraryActionNotice(null);
    setLibraryActionBusy(entry.voiceUuid);
    try {
      /* Fix wave 2 (review) — send the drawer's PENDING `engineChoice` (local
         state, not yet Saved onto `character.ttsEngine`), not the character's
         already-saved engine. Without this, "pick Qwen for this character,
         then immediately pick a cloned voice" would assign against the
         character's STALE saved engine and could 409 (or false-200) against
         a real backend — this thunk fires the assign immediately, ahead of
         Save. `charModelKey` carries a pending 1.7B tier pin, if any. */
      const intendedModelKey = modelKeyForEngineChoice(engineChoice, ttsModelKey, charModelKey);
      /* #6259 — an engine that a linked book lends the row ends with this assign, so the
         server judges the one the row renders with then. */
      const lentEngine = !lockedToQwen && engineChoice === character.borrowedVoice?.ttsEngine;
      const before = store.getState().cast.characters;
      const answer = await dispatch(
        assignVoice({
          voiceUuid: entry.voiceUuid,
          bookId,
          characterId: character.id,
          modelKey: lentEngine ? ttsModelKey : intendedModelKey,
          confirmLastVoice,
        }),
      ).unwrap();
      if ('lastVoice' in answer) return setLastVoiceAsk({ entry, lastVoice: answer.lastVoice });
      const { written, warning, castVoices } = answer;
      /* fs-38 Wave 3c Task 26 — target the engine this character is actually
         routed to (same PENDING-choice source as intendedModelKey above),
         not a hardcoded qwen slot: a coqui-routed character's "use a My
         voices entry" pick must land in overrideTtsVoices.coqui, or the UI
         shows an assignment the server never made on an engine the
         character isn't rendering with, while the real coqui slot stays
         untouched. Storage-key prefix mirrors what
         resolveTtsVoiceForCharacter reads back for a clone
         (tts-voice-mapping.ts): qwen-<uuid> / xtts-<uuid>. libraryUuid +
         provenance travel too — the coqui branch of that same resolver only
         recognises a slot as a clone (vs. falling through to the catalog)
         when both are present.

         GATE 1 [F1] — mirror the slots the response says were WRITTEN, not
         the slot we asked for. `/assign` always writes qwen but writes coqui
         only when the entry is clone-capable there (`shouldWriteCoquiSlot`),
         and it used to answer a bare `{ updated: 1 }` — so this mirrored a
         coqui assignment unconditionally, and a designed entry with no
         retained reference clip displayed as a "My voice" coqui assignment
         that cast.json never carried, with nothing to reconcile it (the
         assign thunk refetches the LIBRARY, not the cast). Driving the loop
         off `written` makes the optimistic write settle on what the server
         actually persisted. */
      const routedEngine = engineForModelKey(intendedModelKey);
      noteVoiceChange(beforeKey, openedVoice, `qwen-${entry.voiceUuid}`);
      if (!selectHoldsBook(store.getState(), bookId)) return; // #3519
      const mirror = () => {
        for (const engine of written) {
          dispatch(
            castActions.setOverrideVoiceName({
              characterId: character.id,
              engine,
              name: `${engine === 'coqui' ? 'xtts' : 'qwen'}-${entry.voiceUuid}`,
              libraryUuid: entry.voiceUuid,
              provenance: entry.provenance,
            }),
          );
        }
      };
      /* #6283 — this row now has a voice of its own. Before the answer is taken, which keeps
         every field it does not carry. */
      dispatch(castActions.markOwnVoice({ characterId: character.id }));
      dispatch(takeCastVoices(before, castVoices, mirror));
      /* designedVoiceId/stagedVoiceUuid feed Qwen-only derived state
         (sample-subject construction, redesign/compare gating) elsewhere in
         this component — only meaningful, and only safe to set, when the
         routed engine actually is qwen; setting them from a coqui pick would
         leak an xtts-prefixed name into that qwen-only machinery. */
      if (routedEngine === 'qwen') {
        setDesignedVoiceId(`qwen-${entry.voiceUuid}`);
        setStagedVoiceUuid(entry.voiceUuid);
      }
      /* A declined routed slot (coqui in practice) is a partial success: it goes
         in the amber notice, never the red error slot, ahead of the server's
         `warning` (a non-fatal advisory: #1953, #1998, #1933). */
      const notes: string[] = [];
      if (!written.some((e) => e === routedEngine)) {
        notes.push(
          `“${entry.name}” can’t be used on Coqui XTTS v2 — it has no recording to derive from. ` +
            `It’s assigned on Qwen only, so this character still uses a catalogue voice on Coqui.`,
        );
      }
      if (warning) notes.push(warning);
      setLibraryActionNotice(notes.join('\n') || null);
    } catch (e) {
      setLibraryActionError((e as Error).message || 'Could not assign this voice.');
    } finally {
      setLibraryActionBusy(null);
    }
  }

  /* GATE 1, owner-decided [DELTA-I5] — takes a "My voices" entry back OFF
     this character, returning it to "no voice assigned". Until now there was
     no way back: `PUT /api/voices/:id/override` refuses a clear outright when
     a cloned slot is present (Task 4) and preserves cloned provenance on a
     SET, so picking a stock catalogue voice over a clone left the character
     still rendering the clone. Clears the ASSIGNMENT only — the voice itself
     stays in My voices and is untouched on disk.

     Mirrors the `cleared` slots the route reports, the same
     reconcile-from-the-response discipline `assignMyVoice` uses for `written`. */
  async function removeAssignedVoice(voiceUuid: string) {
    if (!bookId) return;
    setLibraryActionError(null);
    setLibraryActionNotice(null);
    setLibraryActionBusy('unassign');
    try {
      const before = store.getState().cast.characters;
      const was = storeRow();
      const choiceThen = engineChoiceRef.current;
      const { cleared, castVoices } = await dispatch(
        unassignVoice({ voiceUuid, bookId, characterId: character.id }),
      ).unwrap();
      if (cleared.includes('qwen')) noteVoiceChange(beforeKey, openedVoice, null);
      if (!selectHoldsBook(store.getState(), bookId)) return; // #3519
      /* #6283 — the server removes the mark only when it took a voice away. */
      if (cleared.length > 0) {
        dispatch(castActions.markOwnVoice({ characterId: character.id }));
      }
      const mirror = () => {
        for (const engine of cleared) {
          dispatch(
            castActions.clearOverrideVoiceSlot({
              characterId: character.id,
              engine,
              libraryUuid: voiceUuid,
            }),
          );
        }
      };
      /* A linked character has the other's voice now (plan 317): the answer carries it. */
      dispatch(takeCastVoices(before, castVoices, mirror));
      /* Same Qwen-only derived state `assignMyVoice` seeds on assign — drop it
         when the qwen slot is the one that just went, or the drawer keeps
         offering Play/redesign against a voice this character no longer has.
         Guarded on the slot having actually pointed at THIS voice, matching
         the reducer's own predicate. */
      if (character.overrideTtsVoices?.qwen?.libraryUuid === voiceUuid) {
        setDesignedVoiceId(null);
        setStagedVoiceUuid(undefined);
      }
      takeAnsweredVoice(was, choiceThen);
    } catch (e) {
      setLibraryActionError((e as Error).message || 'Could not remove this voice.');
    } finally {
      setLibraryActionBusy(null);
    }
  }

  /* Promotes THIS character's current designed Qwen voice into the
     standalone library (fs-38 spec §2.2). Server-side: mints an
     independent copy — the origin character/cast.json is never touched —
     so there's no local state to mirror back beyond a status message. */
  async function saveToMyVoices() {
    if (!bookId) return;
    setLibraryActionError(null);
    setLibraryActionNotice(null);
    setLibraryActionBusy('promote');
    try {
      await dispatch(
        promoteCharacterVoice({ bookId, characterId: character.id, name: character.name }),
      ).unwrap();
    } catch (e) {
      setLibraryActionError((e as Error).message || 'Could not save this voice to My voices.');
    } finally {
      setLibraryActionBusy(null);
    }
  }
  /* URL of the most-recent audition preview. Now a stable cached-sample URL
     (the design route writes the audition into the voice-sample cache), so
     there's no blob to revoke — the ref only feeds `designPlaying` below. */
  const designPreviewUrlRef = useRef<string | null>(null);
  const designPlaying =
    playback.isPlaying &&
    !!playback.currentUrl &&
    playback.currentUrl === designPreviewUrlRef.current;
  /* Plan 161 — when set, the A/B "current vs proposed" compare modal is open
     with this freshly-staged preview design. Set by `designVoice` after a
     successful preview design; cleared on approve (stages the promoted voice)
     or cancel (discards the preview). */
  const [voiceCompareInitial, setVoiceCompareInitial] = useState<{
    voiceId: string;
    previewUrl: string;
    persona: string;
  } | null>(null);
  /* The analyzer ships ≥3 evidence quotes sorted longest-first
     (server/src/routes/analysis.ts sortEvidence). The drawer shows the
     first 3 by default — index 0 is also the voice-cloning sample, so
     showing it on initial render lets the user verify the sample text
     without expanding. "Show more evidence" reveals any quotes beyond
     3 and is hidden when there's nothing extra. */
  const [showAllEvidence, setShowAllEvidence] = useState(false);
  const EVIDENCE_PREVIEW_LIMIT = 3;
  /* Preview-sample text — persists across drawer opens via localStorage
     so the user customises the line once and re-uses it across every
     character they audition. Default is a pangram + a short follow-on
     (see DEFAULT_PREVIEW_TEXT). The list of per-candidate preview rows
     is collapsed by default to keep the drawer tidy on first open. */
  const [previewText, setPreviewText] = useState<string>(() =>
    loadInitialPreviewText(bookLanguage),
  );
  const [showPreviewCandidates, setShowPreviewCandidates] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(PREVIEW_TEXT_STORAGE_KEY, previewText);
    } catch {
      /* Private-browsing / storage-disabled — drop the persist silently;
         in-memory state still drives the rest of this session. */
    }
  }, [previewText]);
  /* Merge UI state. The picker is collapsed by default — opening it reveals
     the list of candidates; selecting one shows a confirm row. The same
     busy/error pair backs the direct downgrade buttons below so two clicks
     can't fire concurrently. */
  const [mergeTargetId, setMergeTargetId] = useState<string | ''>('');
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [showMergePicker, setShowMergePicker] = useState(false);
  /* Controls the SearchablePicker popover above the merge-target trigger.
     Separate from `showMergePicker` (which gates the entire merge card)
     so the popover can close on row pick while the confirm row stays. */
  const [mergeTargetPickerOpen, setMergeTargetPickerOpen] = useState(false);
  const mergeTargetTriggerRef = useRef<HTMLButtonElement>(null);
  const isBucket = character.id === UNKNOWN_MALE_ID || character.id === UNKNOWN_FEMALE_ID;
  const isNarrator = character.id === NARRATOR_ID;
  /* "Downgrade" — fold this character into a standing background bucket.
     Reuses the merge transport: server auto-synthesises the bucket if the
     book hasn't accumulated one yet. Disabled when the source character is
     itself a bucket or the narrator — neither downgrade makes sense. */
  async function runMergeTo(targetId: string) {
    /* R57 — the server refuses a merge (a downgrade included) while an analysis runs (R55). */
    if (!onMerge || readOnly) return;
    setMergeBusy(true);
    setMergeError(null);
    try {
      if ((await onMerge(character.id, targetId)) === false) return;
      setShowMergePicker(false);
      setMergeTargetId('');
    } catch (e) {
      setMergeError((e as Error).message || 'Merge failed.');
    } finally {
      setMergeBusy(false);
    }
  }

  /* Alias chip management. The chip ✕ opens the unlink-destination dialog
     (#1676(b)) rather than firing the unlink directly; `aliasBusy` gates the
     dialog's own Continue button (and the +Add alias submit) so a fast
     double-click can't double-fire. `aliasError` surfaces server errors
     (e.g. self-alias-rejected) inside the dialog without an interruptive
     modal on top of a modal. `addAliasInput` /
     `showAddAlias` back the inline "+ Add alias" text input.
     Imperative focus on input mount mirrors edit-chapter-title.tsx —
     JSX `autoFocus` would trip jsx-a11y/no-autofocus. */
  const [aliasBusy, setAliasBusy] = useState(false);
  const [aliasError, setAliasError] = useState<string | null>(null);
  /* #1676(b) — the alias currently targeted by the unlink-destination dialog
     (the ✕ button opens this rather than firing the unlink directly). Null
     when the dialog is closed. */
  const [unlinkDialogAlias, setUnlinkDialogAlias] = useState<string | null>(null);
  const [showAddAlias, setShowAddAlias] = useState(false);
  const [addAliasInput, setAddAliasInput] = useState('');
  const addAliasInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (showAddAlias) addAliasInputRef.current?.focus();
  }, [showAddAlias]);

  /* Header rename. `editingName` toggles the inline input; `nameDraft` seeds
     from the current name on each open; `nameError` surfaces the empty guard.
     Imperative focus on mount mirrors the +Add alias input above. The reducer
     is the source of truth for the swap semantics — runRename only validates
     and hands the trimmed value to onRename. */
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (editingName) nameInputRef.current?.focus();
  }, [editingName]);

  function beginRename() {
    if (readOnly) return;
    setNameDraft(character.name);
    setNameError(null);
    setEditingName(true);
  }

  function runRename(value: string) {
    if (!onRename || readOnly) return;
    const trimmed = value.trim();
    if (!trimmed) {
      setNameError('Name cannot be empty.');
      return;
    }
    /* No-op fast path — the reducer also guards this, but skipping the
       dispatch avoids a needless persist PUT. */
    if (trimmed.toLowerCase() !== character.name.trim().toLowerCase()) {
      onRename(character.id, trimmed);
    }
    setEditingName(false);
    setNameError(null);
  }

  async function runUnlinkAlias(aliasName: string, destination: UnlinkDestination) {
    if (!onUnlinkAlias || aliasBusy || (readOnly && destination.mode === 'split')) return;
    setAliasBusy(true);
    setAliasError(null);
    try {
      await onUnlinkAlias(character.id, aliasName, destination);
      setUnlinkDialogAlias(null); // close only on success
    } catch (e) {
      setAliasError((e as Error).message || 'Unlink failed.');
    } finally {
      setAliasBusy(false);
    }
  }

  async function runAddAlias() {
    if (!onAddAlias || aliasBusy) return;
    const trimmed = addAliasInput.trim();
    if (!trimmed) {
      setAliasError('Alias name cannot be empty.');
      return;
    }
    setAliasBusy(true);
    setAliasError(null);
    try {
      await onAddAlias(character.id, trimmed);
      setAddAliasInput('');
      setShowAddAlias(false);
    } catch (e) {
      setAliasError((e as Error).message || 'Add alias failed.');
    } finally {
      setAliasBusy(false);
    }
  }

  /* Manual continuity link — picker variant when the user selected a
     prior-book character (option value carries the PRIOR_PREFIX
     discriminator). Hits the link-prior callback instead of the in-book
     merge; on success the drawer closes and the parent's
     applyManualMatch lights up the "Continuity preserved" footer (not on
     a locked or tuned row, which records no matchedFrom). */
  async function runLinkPriorTo(targetBookId: string, targetCharacterId: string) {
    if (!onLinkPrior || readOnly) return;
    setMergeBusy(true);
    setMergeError(null);
    try {
      if ((await onLinkPrior(character.id, targetBookId, targetCharacterId)) === false) return;
      setShowMergePicker(false);
      setMergeTargetId('');
    } catch (e) {
      setMergeError((e as Error).message || 'Link failed.');
    } finally {
      setMergeBusy(false);
    }
  }

  /* Sample subject: a library voice when one is matched, otherwise a
     character-derived stub so brand-new (unmatched) characters can still
     preview their attributes. Server file is namespaced `char-<id>` for
     character samples to keep them separate from library voice samples. */
  const sampleVoiceId = sampleScopeFor(character, bookId);
  /* Recompute against the *edited* identity so the displayed TTS voice
     updates live as the user changes the dropdowns. Saving the drawer
     persists these values; until then the recompute is local-only. */
  const editedCharacter: Character = {
    ...character,
    gender: gender || undefined,
    ageRange: ageRange || undefined,
    tone,
    /* Stage the effective Qwen voice (designed this session OR inherited from
       a reused match) onto the character so `resolveTtsVoiceForCharacter(…,
       'qwen')` resolves it for the card line + sample, instead of reading the
       character's own (empty-when-reused) override and reporting "No voice
       designed yet". */
    overrideTtsVoices: designedVoiceId
      ? {
          ...(character.overrideTtsVoices ?? {}),
          /* Spread the existing qwen slot so designed emotion `variants`
             (fs-25/fs-34) survive — overwriting it with a bare `{ name }`
             dropped them, which on Save erased them from cast.json. */
          qwen: { ...(character.overrideTtsVoices?.qwen ?? {}), name: designedVoiceId },
        }
      : character.overrideTtsVoices,
  };
  const stubTtsVoice = resolveTtsVoiceForCharacter(editedCharacter, ttsEngine);
  const sampleSubject = voice ?? {
    id: sampleVoiceId,
    character: character.name,
    bookTitle: '',
    bookId: '',
    attributes: character.attributes ?? [],
    gradient: gradientForTtsVoice(stubTtsVoice.name, sampleVoiceId),
    usedIn: 0,
    source: 'current' as const,
    ttsVoice: stubTtsVoice,
  };
  /* Effective engine = this character's per-character override (live
     `engineChoice`) when set, else the project default. Qwen is the only
     override that diverges from the project model key, so a Qwen sample must
     route to the Qwen model key. And a Qwen voice can only synth once it's
     been designed (`designedVoiceId`); without one the server's
     pickVoiceForEngine returns '' and the sidecar 400s, so we gate the
     Play button instead of firing a request we know will fail. */
  const effectiveEngine: TtsEngine = engineChoice === 'default' ? ttsEngine : engineChoice;
  /* fs-38 Wave 3c Task 26 fix round 1 [F2] — resolveTtsVoiceForCharacter's
     coqui branch (tts-voice-mapping.ts) only recognises provenance
     'cloned' | 'designed'; an 'imported' entry assigned to a coqui slot
     would write a slot the resolver can't read, so the card line + Play
     sample would show a stock catalog speaker until the next cast
     refetch — exactly the failure the libraryUuid/provenance markers
     exist to prevent. Qwen's branch doesn't gate on provenance at all
     (it just reads `.name`), so only the coqui path needs filtering. */
  const myVoicesForPanel =
    effectiveEngine === 'coqui' ? myVoices.filter((e) => e.provenance !== 'imported') : myVoices;
  /* GATE 1 [DELTA-I5] — the library voice (if any) currently assigned to this
     character on the engine it will actually render with, which is what the
     "Remove voice" control below clears. Read off `character` (kept fresh by
     the parent's cast-slice selector), NOT the library list: the entry can
     have been deleted or revoked out from under the assignment, and that is
     exactly when the user most needs to be able to clear it. The library
     lookup only supplies a display name, and falls back when it misses. */
  /* #6259 — not when the row only borrows it from a linked book: there is nothing on it to remove. */
  const assignedLibraryUuid = character.borrowedVoice?.overrideTtsVoices?.[effectiveEngine]
    ? undefined
    : character.overrideTtsVoices?.[effectiveEngine]?.libraryUuid;
  const assignedLibraryName =
    myVoices.find((e) => e.voiceUuid === assignedLibraryUuid)?.name ?? 'This voice';
  const effectiveSampleModelKey = modelKeyForEngineChoice(effectiveEngine, ttsModelKey);
  const qwenSampleBlocked = effectiveEngine === 'qwen' && !designedVoiceId;
  const samplePrefix = sampleUrlPrefixFor(sampleVoiceId, effectiveSampleModelKey);
  const isPlayingThis = playback.isPlaying && !!playback.currentUrl?.startsWith(samplePrefix);

  /* Plan 161 — "current voice" for the A/B compare = how the character sounds
     RIGHT NOW, resolved against its PERSISTED engine (not the edited Qwen
     selection), so Side A is the genuine pre-design voice in both the
     first-design (Kokoro/default) and re-design (existing Qwen) cases. */
  const currentEngine: TtsEngine = character.ttsEngine ?? ttsEngine;
  const currentModelKey = modelKeyForEngineChoice(currentEngine, ttsModelKey);
  const currentTtsVoice = resolveTtsVoiceForCharacter(character, currentEngine);
  const currentCard: Voice = voice ?? {
    id: sampleVoiceId,
    character: character.name,
    bookTitle: '',
    bookId: '',
    attributes: character.attributes ?? [],
    gradient: gradientForTtsVoice(currentTtsVoice.name, sampleVoiceId),
    usedIn: 0,
    source: 'current' as const,
    ttsVoice: currentTtsVoice,
  };
  const currentSubject = rowSampleSubject(currentCard, character, currentEngine);

  /* Card-line voice descriptor — resolved against the CHARACTER's engine
     (live `engineChoice`, falling back to the project default) rather than
     the project engine, so switching this character to Qwen updates the
     card immediately. For a Qwen character the preset descriptor
     ("Kokoro · am_erio · …") doesn't apply — `resolveTtsVoiceForCharacter`
     returns the bespoke "Qwen · Designed voice" / "No voice designed yet"
     line and we use it even when a library voice is matched (Qwen overrides
     any preset). Preset engines name the row's own voice (#6259).
     (`effectiveEngine` is derived above.) */
  const cardTtsVoice = resolveTtsVoiceForCharacter(editedCharacter, effectiveEngine);

  /* Conflict detection: a matched library voice carries its own gender +
     age attributes. When the user's edits disagree and the row follows that
     voice, saving removes the link (plan 317, decision 17): the server keeps
     the voice on the row, except a clone (not passed on) and an automatic
     voice (none is stored). No prebuilt voice is picked for a stored one. A
     row with no link and no borrowed id has nothing to remove.

     Gender: hard binary; a Female edit on a Male voice has no recovery
       short of swapping voices.
     Age:   bucket comparison via the same coarse age tags the library
       voice carries (e.g. "12", "60s"). A Teen edit on an Elderly voice
       falls into a different register slot, so the picker would have
       chosen differently. Tone sliders can nudge but can't bridge a
       child↔adult-or-deeper gap. */
  const voiceGender = voiceGenderFromAttributes(voice?.attributes);
  const voiceAge = voiceAgeFromAttributes(voice?.attributes);
  const editedGender = (gender || character.gender) as CharGender | undefined;
  const editedAge = (ageRange || character.ageRange) as CharAgeRange | undefined;
  const hasGenderConflict =
    !!voice &&
    !!voiceGender &&
    !!editedGender &&
    editedGender !== 'neutral' &&
    editedGender !== voiceGender;
  const hasAgeConflict = !!voice && !!voiceAge && !!editedAge && editedAge !== voiceAge;
  const hasConflict = hasGenderConflict || hasAgeConflict;
  /* A marked id (#6283) is not a borrowed one: the server leaves it on the row. */
  const removesLink =
    hasConflict &&
    (!!character.matchedFrom || (borrowsLink && character.ownVoiceId !== character.voiceId));
  /* What she plays, for the sentence: a clone that came through the link is not passed on, and
     with no stored voice an automatic one plays. */
  const playedSlot =
    effectiveEngine === 'qwen' && designedVoiceId
      ? (character.overrideTtsVoices?.qwen ??
        ownCardVoice?.overrideTtsVoices?.qwen ?? {
          name: designedVoiceId,
          provenance: undefined,
          libraryUuid: undefined,
        })
      : (character.overrideTtsVoices?.[effectiveEngine === 'qwen' ? 'kokoro' : effectiveEngine] ??
        ownCardVoice?.overrideTtsVoices?.[effectiveEngine]);
  const playedEntry = playedSlot?.libraryUuid
    ? myVoices.find((e) => e.voiceUuid === playedSlot.libraryUuid)
    : undefined;
  const losesClone =
    (!character.overrideTtsVoices?.[effectiveEngine] ||
      !!character.borrowedVoice?.overrideTtsVoices?.[effectiveEngine]) &&
    (playedSlot?.provenance === 'cloned' ||
      playedEntry?.provenance === 'cloned' ||
      !!playedEntry?.consent ||
      !!(playedEntry as { clonedFrom?: unknown } | undefined)?.clonedFrom);
  const voiceStays = removesLink && !!playedSlot && !losesClone;

  async function playSample() {
    if (isPlayingThis) {
      playback.stop();
      return;
    }
    /* No designed Qwen voice → nothing to synth. The button is already
       disabled in this state; this guards the swatch click path too. */
    if (qwenSampleBlocked) return;
    setSampleError(null);
    setEvictionBanner(null);
    /* `synthesizing` is the most common starting status — for a warm model
       the helper jumps straight to it. Set it eagerly so the button label
       flips on click; the onStatus callback below upgrades it to
       `evicting` / `loading-tts` when those phases actually fire. */
    setSampleStatus('synthesizing');
    /* Live edits — read from drawer state, not the (stale) character prop,
       so the user can preview an attribute change before committing it
       with Save. Server hashes (text, voiceName) into the cache filename,
       so a different (gender, age, tone) really does produce new audio. */
    const characterHint = buildCharacterHint(character, {
      gender: gender || character.gender,
      ageRange: ageRange || character.ageRange,
      tone,
    });

    /* For a designed Qwen voice, the bespoke voiceId lives in
       `designedVoiceId` (live this session, pre-Save), not in the
       sample subject. Inject it into overrideTtsVoices.qwen so the server's
       pickVoiceForEngine('qwen', …) resolves it; preserve any other-engine
       slots already on the subject. Non-qwen engines pass through unchanged.
       srv-43: also inject voiceUuid so qwenStorageKey resolves the uuid-keyed
       cache entry the design route wrote, instead of the legacy name-derived key.
       The character's OWN voiceUuid (freshest prop data, read straight from this
       book's cast.json) wins over the matched library voice's — that field is the
       unambiguous ground truth, whereas `voice` is a derived, cross-book lookup
       that can carry a stale/foreign uuid (the same class of bug cast.tsx's
       playSampleFor was fixed for). `ownCardVoice?.voiceUuid` only fills in for a
       genuinely reused character that carries none of its own. */
    const requestSubject =
      effectiveEngine === 'qwen' && designedVoiceId
        ? {
            ...sampleSubject,
            voiceUuid:
              stagedVoiceUuid ??
              character.voiceUuid ??
              ownCardVoice?.voiceUuid ??
              singleDesign?.preview?.voiceUuid,
            overrideTtsVoices: {
              ...(voice?.overrideTtsVoices ?? {}),
              qwen: { name: designedVoiceId },
            },
          }
        : /* #6259 — the row, not the card: a card is built from one of the rows that share a
             voiceId. */
          rowSampleSubject(sampleSubject, editedCharacter, effectiveEngine);

    console.log('[sample] requesting', {
      voiceId: sampleVoiceId,
      modelKey: effectiveSampleModelKey,
    });
    try {
      await playSampleWithAutoLoad({
        args: {
          voiceId: sampleVoiceId,
          voice: requestSubject,
          modelKey: effectiveSampleModelKey,
          characterHint,
        },
        playback,
        onStatus: (status, { analyzerEvicted }) => {
          setSampleStatus(status);
          if (analyzerEvicted && !evictionBanner) {
            setEvictionBanner('Analyzer unloaded to free VRAM for the voice engine.');
          }
        },
      });
      /* Optimistically advance the Qwen lifecycle pill Designed → Sampled —
         the drawer header reads the same resolveVoiceStatus as the cast row.
         Keyed on the store voice id (matching the cast-view dispatch). */
      if (effectiveEngine === 'qwen') {
        dispatch(
          voicesActions.markSampled({
            voiceId: voice?.id ?? character.voiceId ?? character.id,
          }),
        );
      }
    } catch (err) {
      setSampleError((err as Error).message);
    } finally {
      setSampleStatus('idle');
    }
  }

  /* Auto-generate the persona on first switch to Qwen when the character
     has none yet. Mirrors the server's per-character generator, then
     mirrors the result into redux (setVoiceStyle) so a later cast
     re-hydrate keeps it. No-ops without a bookId. */
  function generatePersona() {
    if (!bookId || personaBusy) return;
    personaGuard(() => void runGeneratePersona(bookId));
  }
  async function runGeneratePersona(bookId: string) {
    setPersonaBusy(true);
    setEngineError(null);
    try {
      const { voiceStyle } = await api.generateVoiceStyle(bookId, character.id);
      setPersona(voiceStyle);
      if (selectHoldsBook(store.getState(), bookId)) // #3519
        dispatch(castActions.setVoiceStyle({ characterId: character.id, voiceStyle }));
    } catch (e) {
      setEngineError((e as Error).message || 'Voice-style generation failed.');
    } finally {
      setPersonaBusy(false);
    }
  }

  /* Plan 149 — seed the persona textarea from the DESIGNED voice's sidecar
     when the character has a designed Qwen voice (`designedVoiceId`) but no
     persisted `voiceStyle`. Historically the persona was saved only on the
     voice sidecar (`instruct`), never mirrored onto the character, and reuse
     copies the override but not the persona — so reused/origin characters
     showed a blank textarea and couldn't re-design (the design route 400s on
     an empty persona). Fetches lazily, mirrors into redux like generatePersona,
     and never clobbers a persona the user has started typing.
     #3519 — only while the slices hold the book, so the textarea and redux
     agree: a persona shown in the textarea alone would never reach the cast.
     `holdsBook` re-runs the lookup once they do. */
  const holdsBook = useAppSelector(
    // Same answer as selectHoldsBook; a store built without the slice (a test's) holds nothing.
    (s) => (bookId ? s.loadedBook?.loadedBookId === bookId : false),
  );
  useEffect(() => {
    if (!bookId || !designedVoiceId || !holdsBook) return;
    if ((character.voiceStyle ?? '').trim()) return;
    let cancelled = false;
    void (async () => {
      try {
        const { instruct } = await api.fetchDesignedPersona(bookId, character.id);
        if (cancelled || !instruct.trim()) return;
        if (!selectHoldsBook(store.getState(), bookId)) return;
        /* Read the typed persona now, not from a setState updater: an updater
           runs when React renders, after this point, so a flag set in one is
           still false here and redux was never told. */
        if (personaRef.current.trim()) return;
        setPersona(instruct);
        dispatch(castActions.setVoiceStyle({ characterId: character.id, voiceStyle: instruct }));
      } catch {
        /* benign — leave the textarea empty exactly as before */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId, character.id, character.voiceStyle, designedVoiceId, holdsBook, dispatch, store]);

  /* First-design completion while the drawer is open: the middleware persisted
     the override + mirrored it into the cast slice. Reflect the designed
     voiceId into local state so the card flips to "designed" and the sample
     unblocks. (v1 does NOT auto-play the audition — the user clicks "Play 12s
     sample".) Ignore `-preview` names (those belong to a staged re-design that
     the A/B compare resolves).
     #6886 — only when the store's name CHANGES: run on a change of
     `designedVoiceId` too, this put the old voice back right after a Keep. */
  const qwenOverrideName = useAppSelector(
    (s) =>
      s.cast.characters.find((c) => c.id === character.id)?.overrideTtsVoices?.qwen?.name ?? null,
  );
  useEffect(() => {
    if (qwenOverrideName && !qwenOverrideName.endsWith('-preview')) {
      setDesignedVoiceId(qwenOverrideName);
      /* The sample and Save go by the uuid. A My voice keeps the one it was picked with. */
      const row = store.getState().cast.characters.find((c) => c.id === character.id);
      if (row?.voiceUuid && !row.overrideTtsVoices?.qwen?.libraryUuid) setStagedVoiceUuid(row.voiceUuid);
    }
  }, [qwenOverrideName, character.id, store]);

  /* Re-design completion: when the slice flips to `ready-to-compare` for this
     character, open the A/B compare seeded from the staged preview. */
  useEffect(() => {
    if (singleDesign?.state === 'ready-to-compare' && singleDesign.preview && !voiceCompareInitial) {
      setVoiceCompareInitial({
        voiceId: singleDesign.preview.previewVoiceId,
        previewUrl: singleDesign.preview.previewUrl,
        persona: singleDesign.preview.persona,
      });
    }
  }, [singleDesign, voiceCompareInitial]);

  /* #6886 — Keep over a designed voice replaces the file the row plays, so it counts without a
     Save. A row whose slot names another voice (a My voice, a voice under an older name) gets the
     same here: its slot takes the kept voice, and the autosave writes it. `clone`: the clone that
     the server has already replaced on the row; the autosave adds the persona. A row with no
     voice waits for Save. */
  function keepInRow(voiceId: string, voiceUuid: string | undefined, clone: string | undefined) {
    const row = () => store.getState().cast.characters.find((c) => c.id === character.id);
    const slot = row()?.overrideTtsVoices?.qwen;
    if (!slot?.name || (!clone && slot.name === voiceId && !slot.libraryUuid)) return;
    if (ownClone(row())) {
      if (!clone || slot.libraryUuid !== clone) return;
      /* The answer had no voices for the row: change it as the server did. */
      const { ttsEngine: engine, overrideTtsVoices: slots } = row()!;
      dispatch(
        castActions.updateCharacter({
          ...row()!,
          ttsEngine: slots?.coqui?.libraryUuid === clone && (engine ?? 'coqui') === 'coqui' ? 'qwen' : engine,
          overrideTtsVoices: {
            ...Object.fromEntries(Object.entries(slots ?? {}).filter(([, s]) => s?.libraryUuid !== clone)),
            qwen: { name: voiceId },
          },
        }),
      );
    }
    dispatch(castActions.setQwenOverrideName({ characterId: character.id, voiceId }));
    const kept = row()!;
    dispatch(castActions.updateCharacter({ ...kept, voiceUuid: voiceUuid ?? kept.voiceUuid }));
    /* Save sends the engine shown here. After a design that ran with the drawer closed that is
       the one the clone played on, where she now has no voice. */
    if (clone && kept.ttsEngine === 'qwen') setEngineChoice('qwen');
  }

  function onSelectEngine(next: EngineChoice) {
    setEngineChoice(next);
    setEngineError(null);
    /* First switch to Qwen with no persona → auto-compose one so the
       textarea isn't empty (the user can then edit / regenerate). */
    if (next === 'qwen' && !persona.trim() && bookId && !personaBusy) {
      void generatePersona();
    }
  }

  function designVoice() {
    if (designPlaying) {
      playback.stop();
      return;
    }
    if (!bookId || sliceDesigning) return;
    const trimmed = persona.trim();
    if (!trimmed) {
      setEngineError('Add a persona before designing a voice.');
      return;
    }
    setEngineError(null);
    /* The A/B "current vs proposed" compare is only meaningful when the
       character ALREADY has a designed bespoke voice to put on Side A. On a
       FIRST design there is nothing to compare against. `designedVoiceId` is
       non-null iff a bespoke voice already exists for this character. */
    const isRedesign = designedVoiceId !== null;
    /* GATE 2 C-6 — mirrors the server's `characterHasClonedSlot` guard
       (single-design.ts): a FIRST design pins ttsEngine='qwen' and persists
       unconditionally, so a character already cloned on EITHER clone-capable
       engine would be silently retargeted off that clone — the exact defect
       the server's 409 (`clone_protected`) exists to prevent. Checked here
       too, not left to the round-trip: api.ts's mock layer is deliberately
       stateless for cast ("the cast lives in redux, not the mock" —
       mockOverrideLibraryCast), so it cannot itself answer this, and would
       otherwise silently "design" a cloned character under mock/e2e/dev —
       exactly the silent substitution this wave exists to remove. Reads the
       same `character` this component already uses for `coquiCloneLocked`
       below. A REDESIGN (preview) is never gated — the preview branch never
       persists via applyOverrideToCastFiles, matching the server. */
    if (
      !isRedesign &&
      (character.overrideTtsVoices?.qwen?.provenance === 'cloned' ||
        character.overrideTtsVoices?.coqui?.provenance === 'cloned' ||
        character.clonedElsewhereInSeries === true)
    ) {
      setEngineError(
        `"${character.name}" is linked to a cloned voice — on this character, or a linked one elsewhere in the series — and cannot be designed on Qwen without silently retargeting it off that clone.`,
      );
      return;
    }
    /* DISPATCH a background single design instead of awaiting the API: the job
       survives closing the drawer / a reload (the middleware owns the SSE,
       persists a first design, and stages a re-design's preview). The drawer
       drives its progress UI off `singleDesign` and opens the A/B compare when
       the slice reports `ready-to-compare`. */
    dispatch(
      castDesignActions.designSingleRequested({
        bookId,
        characterId: character.id,
        name: character.name,
        persona: trimmed,
        sampleVoiceId,
        modelKey: effectiveSampleModelKey,
        mode: isRedesign ? 'redesign' : 'first',
      }),
    );
  }

  return (
    <>
      {/* Plan (status-popover) — the backdrop + drawer start BELOW the 64px
          top-bar header (top-16) so the drawer tucks under the bar rather than
          covering it. This keeps the top bar (Status pill, queue chip, theme,
          avatar) interactive while the drawer is open — clicking/hovering the
          Status pill no longer lands on this backdrop and dismisses the drawer.
          Clicking the dimmed area below the header still closes it. */}
      <div onClick={onClose} className="fixed inset-x-0 top-16 bottom-0 bg-ink/30 z-40 fade-in" />
      <div
        role="dialog"
        aria-label={`${character.name} profile`}
        data-tour-id="profile-drawer"
        className="fixed top-16 right-0 bottom-0 w-full max-w-[520px] bg-white shadow-drawer z-50 overflow-y-auto scrollbar-thin slide-in-right"
        style={{ ['--scrollbar-thin-radius' as string]: '0px' } as React.CSSProperties}
      >
        <div className="sticky top-0 bg-white/95 backdrop-blur-md border-b border-ink/10 px-6 py-4 flex items-center gap-3">
          <Avatar name={character.name} color={character.color as CharColor} size={40} />
          <div className="flex-1 min-w-0">
            {editingName ? (
              <div className="flex items-center gap-1.5 min-w-0">
                <input
                  ref={nameInputRef}
                  aria-label="Character name"
                  value={nameDraft}
                  onChange={(e) => {
                    setNameDraft(e.target.value);
                    if (nameError) setNameError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      runRename(nameDraft);
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setEditingName(false);
                      setNameError(null);
                    }
                  }}
                  className="flex-1 min-w-0 px-2 py-1 rounded-lg border border-ink/20 bg-white text-base font-bold text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30 min-h-[44px] fine-pointer:min-h-0"
                />
                <button
                  aria-label="Save name"
                  disabled={!nameDraft.trim()}
                  onClick={() => runRename(nameDraft)}
                  {...pausedControlProps(readOnly)}
                  className={`shrink-0 px-2.5 py-1 rounded-lg text-xs font-semibold bg-magenta text-canvas hover:bg-magenta/90 disabled:bg-ink/15 disabled:text-ink/40 disabled:cursor-not-allowed min-h-[44px] fine-pointer:min-h-0 ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}
                >
                  Save
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 min-w-0">
                <h3 className="text-lg font-bold text-ink leading-tight truncate min-w-0">
                  {character.name}
                </h3>
                {onRename && !isBucket && (
                  <button
                    aria-label="Rename character"
                    onClick={beginRename}
                    {...pausedControlProps(readOnly)}
                    className={`shrink-0 text-[11px] font-medium text-ink/60 hover:text-magenta underline-offset-2 hover:underline min-h-[44px] fine-pointer:min-h-0 ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}
                  >
                    Rename
                  </button>
                )}
              </div>
            )}
            {nameError && (
              <p className="mt-1 text-[11px] text-red-600/90 font-medium">⚠ {nameError}</p>
            )}
            <p className="text-xs text-ink/60 truncate">{character.role}</p>
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="p-2 rounded-full hover:bg-ink/5 text-ink/60"
          >
            <IconClose className="w-4 h-4" />
          </button>
        </div>
        <CastEditsPausedBanner className="mx-6 mt-4 rounded-xl" />

        <div className="p-6 space-y-8">
          <p className="text-sm text-ink/70 leading-relaxed">{character.description}</p>

          <section>
            <div className="flex items-center justify-between mb-4">
              <p className="text-[11px] uppercase tracking-wider text-ink/60 font-semibold">
                Voice profile
              </p>
              <div className="flex items-center gap-2">
                {/* Lifecycle pill + Carried badge, resolved the same way as the
                    cast view's Status column so the two surfaces agree (a
                    reused Qwen voice shows "Designed/Generated · Carried"). The
                    4th arg (fe-16) surfaces "Fallback (Kokoro)" when this
                    character actually rendered in Kokoro last generation. */}
                {(() => {
                  const { lifecycle, reused, hasEmotionVariants, variantCount } =
                    resolveVoiceStatus(character, voice, effectiveEngine, renderedFallbackEngine);
                  return (
                    <>
                      {lifecycle && <Pill color={lifecycle.color}>{lifecycle.label}</Pill>}
                      {reused && <CarriedBadge />}
                      {hasEmotionVariants && <VariantsBadge count={variantCount} />}
                    </>
                  );
                })()}
              </div>
            </div>

            {/* fe-8 — cross-book "Possible duplicate of …" chip. Surfaces when
                the voices-view duplicate detector flags THIS character as a
                likely same-person match in a series-mate book. Click opens the
                DuplicateReviewModal (mounted by layout) pre-populated with the
                pair so the user can link or mark-as-variant without leaving
                the drawer. 44px tap target on phone. */}
            {duplicateOther && onReviewDuplicate && (
              <button
                type="button"
                onClick={onReviewDuplicate}
                title={`"${character.name}" and "${duplicateOther.name}" (${duplicateOther.bookTitle}) share this base voice across books in the same series — review and link, or mark as an intentional variant.`}
                className="mb-4 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-100 text-amber-800 text-xs font-semibold hover:bg-amber-200 transition-colors min-h-[44px] fine-pointer:min-h-0"
              >
                ⚠ Possible duplicate of &ldquo;{duplicateOther.name}&rdquo; ({duplicateOther.bookTitle}) →
              </button>
            )}

            <div className="flex items-center gap-4 p-4 rounded-2xl bg-canvas border border-ink/10">
              <div>
                <VoiceSwatch
                  voice={voice}
                  size="md"
                  showLabel={false}
                  onSelect={() => {
                    void playSample();
                  }}
                  loading={sampleLoading}
                />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-base font-bold text-ink truncate">
                  {voice?.character ?? character.name}
                </p>
                {character.matchedFrom ? (
                  <button
                    onClick={() => onShowMatchDetail?.(character.id)}
                    className="mt-0.5 text-xs text-purple-deep/70 hover:text-purple-deep underline-offset-2 hover:underline text-left"
                  >
                    Matched from{' '}
                    <span className="font-semibold">{character.matchedFrom.bookTitle}</span> ·{' '}
                    {Math.round((character.matchedFrom.confidence ?? 0) * 100)}% confidence — see
                    why
                  </button>
                ) : (
                  <p className="text-xs text-ink/60 mt-0.5">
                    Synthesised from {character.lines} lines of dialogue
                  </p>
                )}
                {/* Engine-aware TTS voice assignment — what the user will
                    actually hear when they click Play. Mirrors the cast
                    view's TtsVoiceLine so the drawer stays in sync. */}
                <p
                  className="mt-1 text-[11px] truncate"
                  title={`${capitalise(cardTtsVoice.provider)} voice — ${cardTtsVoice.description}`}
                >
                  <span className="text-ink/60">{capitalise(cardTtsVoice.provider)} · </span>
                  {cardTtsVoice.name && (
                    <span className="font-semibold text-ink/70">{cardTtsVoice.name}</span>
                  )}
                  <span className="text-ink/60">
                    {cardTtsVoice.name ? ' · ' : ''}
                    {cardTtsVoice.description}
                  </span>
                </p>
                <div className="mt-2">
                  <button
                    onClick={playSample}
                    disabled={sampleLoading || qwenSampleBlocked}
                    className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                      sampleLoading
                        ? 'bg-magenta/10 text-magenta cursor-wait'
                        : isPlayingThis
                          ? 'bg-magenta text-canvas hover:bg-magenta/90'
                          : 'bg-magenta/10 text-magenta hover:bg-magenta/20'
                    }`}
                  >
                    {sampleLoading ? (
                      <>
                        <IconSpinner className="w-3.5 h-3.5" />
                        <span>{sampleLoadingLabel(sampleStatus, effectiveSampleModelKey)}</span>
                      </>
                    ) : isPlayingThis ? (
                      <>
                        <IconPause className="w-3.5 h-3.5" />
                        <span>Stop sample</span>
                      </>
                    ) : (
                      <>
                        <IconWaveform className="w-3.5 h-3.5" />
                        <span>Play 12s sample</span>
                      </>
                    )}
                  </button>
                  {qwenSampleBlocked && (
                    <p className="mt-1 text-[11px] text-ink/60">
                      Design a Qwen voice below before sampling.
                    </p>
                  )}
                  {!voice && !qwenSampleBlocked && (
                    <p className="mt-1 text-[11px] text-ink/60">
                      No library voice matched yet — sampling directly from {character.name}'s
                      attributes.
                    </p>
                  )}
                  {evictionBanner && (
                    <p className="mt-1 inline-flex items-center gap-1.5 text-[11px] text-emerald-700">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                      {evictionBanner}
                    </p>
                  )}
                  {sampleError && (
                    <p className="mt-1 text-[11px] text-red-600/90 font-medium">⚠ {sampleError}</p>
                  )}
                </div>
              </div>
            </div>

            <VoiceEnginePicker
              value={engineChoice}
              onChange={onSelectEngine}
              installedEngines={pickerEngines}
              defaultEngineLabel={capitalise(ttsEngine)}
              lockedToQwen={lockedToQwen}
              persona={persona}
              onPersonaChange={setPersona}
              onRegeneratePersona={() => void generatePersona()}
              personaBusy={personaBusy}
              personaWriter={personaWriter}
              onDesignVoice={() => designVoice()}
              designBusy={sliceDesigning || bulkDesignActive}
              designPhase={slicePhase}
              designPlaying={designPlaying}
              designedVoiceId={designedVoiceId}
              designedVoiceIsClone={qwenVoiceIsClone}
              error={engineError}
              qwen17bAvailable={qwen17bAvailable}
              charModelKey={charModelKey}
              onCharModelKeyChange={(k) => setCharModelKey(k === 'qwen3-tts-1.7b' ? 'qwen3-tts-1.7b' : null)}
            />

            {/* fs-38 Wave 1, Task 16 — "My voices" picker + "Save to my
                voices", alongside the Qwen design sub-flow above. fs-38 Wave
                3c Task 26 — widened from qwen-only to also cover coqui, the
                other clone-capable engine (assignMyVoice now routes the write
                to whichever engine the character is actually on). "Save to
                my voices" stays qwen-only below — it promotes the
                character's currently-DESIGNED QWEN voice specifically, not
                whatever's in this engine's slot. */}
            {(effectiveEngine === 'qwen' || effectiveEngine === 'coqui') && bookId && (
              <div className="space-y-2">
                {/* GATE 1, owner-decided [DELTA-I5] — the way back to "no
                    voice assigned". Sits directly above the picker because
                    it answers the same question ("which My-voices entry is
                    this character on?"), and this drawer is where every
                    other per-character voice decision is made. Icon-only, so
                    it carries BOTH touch-target dimensions per the mobile
                    protocol (`min-h`/`min-w` 44px, dropped only at
                    fine-pointer — never the `sm:` phone-only variant, which
                    would remove the target across the whole tablet range). */}
                {assignedLibraryUuid && (
                  <div
                    data-testid="profile-drawer-assigned-my-voice"
                    className="flex items-center gap-2 rounded-2xl border border-ink/10 bg-canvas/60 px-3 py-2"
                  >
                    <div className="flex-1 min-w-0">
                      <p className="text-[11px] uppercase tracking-widest text-ink/60 font-semibold">
                        Voice from My voices
                      </p>
                      <p className="text-xs font-semibold text-ink truncate">
                        {assignedLibraryName}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={libraryActionBusy === 'unassign'}
                      onClick={() => void removeAssignedVoice(assignedLibraryUuid)}
                      aria-label={`Remove ${assignedLibraryName} from ${character.name}`}
                      title="Remove voice"
                      data-testid="profile-drawer-remove-my-voice"
                      className="shrink-0 w-8 h-8 grid place-items-center rounded-full text-ink/40 hover:text-red-600 hover:bg-red-600/10 disabled:opacity-50 disabled:cursor-wait transition-colors min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0"
                    >
                      {libraryActionBusy === 'unassign' ? (
                        <IconSpinner className="w-3.5 h-3.5" />
                      ) : (
                        <IconClose className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                )}
                {myVoicesForPanel.length > 0 && (
                  <div className="rounded-2xl border border-ink/10 bg-canvas/60 p-3 space-y-2">
                    <p className="text-[11px] uppercase tracking-widest text-ink/60 font-semibold">
                      Or use a voice from My voices
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {myVoicesForPanel.map((entry) => (
                        <button
                          key={entry.voiceUuid}
                          type="button"
                          disabled={libraryActionBusy === entry.voiceUuid}
                          onClick={() => void assignMyVoice(entry)}
                          data-testid={`profile-drawer-my-voice-${entry.voiceUuid}`}
                          className="px-2.5 py-1.5 rounded-full text-[11px] font-medium bg-ink/4 hover:bg-magenta/15 hover:text-magenta text-ink/70 disabled:opacity-50 disabled:cursor-wait min-h-[44px] fine-pointer:min-h-0"
                        >
                          {libraryActionBusy === entry.voiceUuid ? 'Assigning…' : entry.name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {effectiveEngine === 'qwen' && designedVoiceId && !qwenVoiceIsClone && (
                  <button
                    type="button"
                    disabled={libraryActionBusy === 'promote'}
                    onClick={() => void saveToMyVoices()}
                    data-testid="profile-drawer-save-to-my-voices"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold text-ink/70 hover:text-ink hover:bg-ink/6 disabled:opacity-50 disabled:cursor-wait transition-colors min-h-[44px] fine-pointer:min-h-0"
                  >
                    {libraryActionBusy === 'promote' ? 'Saving…' : 'Save to my voices'}
                  </button>
                )}
                {libraryActionError && (
                  <p
                    data-testid="profile-drawer-my-voices-error"
                    className="text-[11px] text-red-600/90 font-medium"
                  >
                    ⚠ {libraryActionError}
                  </p>
                )}
                {libraryActionNotice && (
                  <p
                    data-testid="profile-drawer-my-voices-notice"
                    className="rounded-2xl border border-amber-200 bg-amber-50/60 px-3 py-2.5 text-[11px] text-amber-900 font-medium whitespace-pre-line"
                  >
                    ⚠ {libraryActionNotice}
                  </p>
                )}
              </div>
            )}

            {/* fs-25 — Qwen-only emotion variant design (gated on the base voice
                existing, and — #1954 — refused outright for a cloned voice;
                both handled inside the component, which reads `character`). */}
            {effectiveEngine === 'qwen' && bookId && (
              <EmotionVariantDesigner
                bookId={bookId}
                character={character}
                sampleVoiceId={sampleVoiceId}
                modelKey={effectiveSampleModelKey}
                baseDesigned={!!designedVoiceId}
                variants={character.overrideTtsVoices?.qwen?.variants}
              />
            )}

            {/* Portaled to document.body: the drawer panel carries
                `scrollbar-thin`, whose `clip-path` clips ALL descendants —
                including `position: fixed` ones — so a nested full-screen A/B
                compare overlay renders clipped to the ~520px drawer column.
                Portaling out (the app's convention for top-bar/tour/picker
                overlays) lets it cover the viewport. */}
            {voiceCompareInitial &&
              bookId &&
              typeof document !== 'undefined' &&
              createPortal(
                <>
                <VoiceCompareModal
                  bookId={bookId}
                  character={character}
                  currentSubject={currentSubject}
                  currentSampleVoiceId={sampleVoiceId}
                  currentModelKey={currentModelKey}
                  designModelKey={effectiveSampleModelKey}
                  sampleVoiceId={sampleVoiceId}
                  initial={voiceCompareInitial}
                  onApprove={({ voiceId, persona: approvedPersona, previewUrl, voiceUuid: approvedUuid, replacedClone }) => {
                    /* Stage the PROMOTED (stable) voice into the drawer; Save
                       persists it series-scoped exactly as before. */
                    setPersona(approvedPersona);
                    setDesignedVoiceId(voiceId);
                    redesignApprovedRef.current = true;
                    noteVoiceChange(beforeKey, openedVoice, voiceId);
                    designPreviewUrlRef.current = previewUrl;
                    /* srv-43: seed the uuid so "Play 12s" can resolve the
                       uuid-keyed cache entry before the next cast refetch. */
                    if (approvedUuid) setStagedVoiceUuid(approvedUuid);
                    /* #3519 — the promote answered late: mirror it only into its own book. */
                    if (selectHoldsBook(store.getState(), bookId)) {
                      dispatch(
                        castActions.setVoiceStyle({
                          characterId: character.id,
                          voiceStyle: approvedPersona,
                        }),
                      );
                      /* The promoted preview is a fresh base embedding, so any
                         emotion variants (minted from the OLD one) are now stale on
                         the server (#4040: dropped from the book GET, the cast PUT
                         and render). Clear this row's immediately so the save-path
                         spreads don't re-persist the stale slots and the cast's
                         "Emotion variants" demand re-surfaces them (the instant
                         half, and the only one a mock backend serves), then prune
                         every OTHER row on the same voice key from the server's
                         read (only rows of the loaded book on this voice key, and
                         only variants present now). No-op on a first design (no
                         variants existed). */
                      dispatch(
                        castActions.clearCharacterEmotionVariants({ characterId: character.id }),
                      );
                      keepInRow(voiceId, approvedUuid, replacedClone);
                    }
                    if (bookId) void dispatch(refreshEmotionVariants(bookId, character.id));
                    setVoiceCompareInitial(null);
                    /* Resolving the compare ends the single-design lifecycle —
                       clear the slice so the Design pill / ready-to-compare state
                       reset (otherwise the effect would re-open the modal). */
                    dispatch(castDesignActions.clear());
                  }}
                  onClose={() => {
                    setVoiceCompareInitial(null);
                    dispatch(castDesignActions.clear());
                  }}
                />
                </>,
                document.body,
              )}

            {/* Preset (Coqui/Kokoro/Gemini) speaker picker — shown only when
                this character will actually synthesise with a PRESET engine.
                Gate on the EFFECTIVE engine, not the live `engineChoice`: a
                default-engine character on a Qwen project resolves to Qwen, so
                its preset slots are inert and the picker would contradict the
                "Active engine: Qwen" header. `effectiveEngine` already folds
                the per-character override over the project default. */}
            {effectiveEngine !== 'qwen' && (
              <ModelVoiceOverridePicker
                voiceId={voice?.id ?? character.voiceId ?? character.id}
                /* #6259 — the row's picks: a card can hold another row's. */
                currentOverrides={mapOverridesToBaseVoiceMap(editedCharacter.overrideTtsVoices)}
                autoVoiceName={
                  resolveTtsVoiceForCharacter(
                    { ...editedCharacter, overrideTtsVoices: undefined },
                    effectiveEngine,
                  ).name
                }
                autoVoiceEngine={effectiveEngine}
                activeEngine={ttsEngine}
                baseVoices={baseVoices}
                baseVoicesLoaded={baseVoicesLoaded}
                error={overrideError}
                previewText={previewText}
                onPreviewTextChange={setPreviewText}
                previewExpanded={showPreviewCandidates}
                onPreviewExpandedChange={setShowPreviewCandidates}
                previewModelKey={ttsModelKey}
                /* fs-38 Wave 3c Task 26 fix round 1 [F1] — this picker writes
                   the VOICES slice (voicesActions.setOverride + PUT
                   /api/voices/:id/override); the "My voices" panel above
                   writes the CAST slice (castActions.setOverrideVoiceName).
                   Neither invalidates the other, so an unguarded pick here
                   would clobber a cloned coqui slot server-side — the
                   upstream-overwrite shape every Phase-0 defect in this wave
                   had. Read straight off the live `character` prop (kept
                   fresh by the parent's cast-slice selector), not `voice`,
                   since it's the cast-slice write this must guard against. */
                coquiCloneLocked={character.overrideTtsVoices?.coqui?.provenance === 'cloned'}
                onChange={async (next) => {
                  /* The lock is enforced inside ModelVoiceOverridePicker,
                     which guards on `tabLocked` before this ever fires (see
                     its own onChange wrapper) — that's the only place that
                     knows which tab a "next === null" (Auto) pick came from.
                     A next?.engine check here couldn't cover Auto at all. */
                  setOverrideError(null);
                  let ownRow = borrowsLink;
                  /* Plan 317 -- an Auto changes only the open character, and so does a pick, which
                     the server asks about when linked books would change. By voice id it would
                     write the series without asking. */
                  if (!ownRow && bookId) {
                    try {
                      ownRow = await namesHerRow(bookId);
                    } catch (err) {
                      setOverrideError((err as Error).message);
                      return;
                    }
                  }
                  if (ownRow) {
                    /* #6243 — the card and its id can be another character's: write to this
                       row by its own id, and leave the card to the answer. */
                    if (!bookId) {
                      setOverrideError('Open the book of this character to change its voice.');
                      return;
                    }
                    await writeOwnRow(bookId, next);
                    return;
                  }
                  const voiceIdForApi = voice?.id ?? character.voiceId ?? character.id;
                  /* On failure, or a question, revert by re-dispatching the prior state.
                     For per-engine overrides this is a coarse revert — we restore the full
                     prior map. The next hydrate corrects any drift. */
                  const revert = () => {
                    if (!voice?.id) return;
                    const prior = voice.overrideTtsVoices ?? null;
                    if (!prior) {
                      dispatch(
                        voicesActions.setOverride({ voiceId: voiceIdForApi, override: null }),
                      );
                      return;
                    }
                    for (const [engine, slot] of Object.entries(prior)) {
                      if (slot?.name) {
                        /* Restore the slot verbatim (not just its name) — a bare
                           {engine,name} revert through setOverride would drop
                           libraryUuid/provenance; see restoreOverride's own comment. */
                        dispatch(
                          voicesActions.restoreOverride({
                            voiceId: voiceIdForApi,
                            engine: engine as TtsEngine,
                            slot,
                          }),
                        );
                      }
                    }
                  };
                  const send = async (confirmLastVoice?: true) => {
                  /* Optimistic local update — slice mutation only takes effect
                   when the targeted Voice exists in the library payload. For
                   unmatched characters (no library Voice yet) the reducer
                   no-ops and the next hydrate picks up the persisted value. */
                  if (voice?.id) {
                    dispatch(voicesActions.setOverride({ voiceId: voiceIdForApi, override: next }));
                  }
                  const yes = confirmLastVoice ? ({ confirmLastVoice } as const) : undefined;
                  if (bookId) {
                    /* #6604 — another row of the book can be on that voice id: name this one. */
                    const { lastVoice } = await dispatch(
                      saveVoiceOverride(voiceIdForApi, next, {
                        bookId,
                        characterId: character.id,
                        ...yes,
                      }),
                    );
                    if (lastVoice) revert();
                    else void dispatch(refreshVoiceCards(bookId, ttsEngine));
                    return lastVoice;
                  }
                  /* A pick asks only with `scope: 'book'`; an Auto can take a last voice (#6391). */
                  const { lastVoice, followers } =
                    (await api.setVoiceOverride(
                      voiceIdForApi,
                      next,
                      ...(yes ? ([yes] as const) : ([] as const)),
                    )) ?? {};
                  sayFollowers(dispatch, followers);
                  if (lastVoice) revert();
                  return lastVoice;
                  };
                  try {
                    await askingLastVoice(autoQuestion, send);
                  } catch (err) {
                    setOverrideError((err as Error).message);
                    revert();
                  }
                }}
              />
            )}

            {removesLink && (
              <div
                data-testid="voice-identity-mismatch"
                className="mt-3 rounded-2xl border border-amber-200 bg-amber-50/70 px-3 py-2.5 text-xs text-amber-900"
              >
                <p className="font-semibold">⚠ Library voice / identity mismatch</p>
                <p className="mt-1 leading-relaxed">
                  <span className="font-semibold">{voice?.character}</span> is{' '}
                  {[
                    voiceGender ? capitalise(voiceGender) : null,
                    voiceAge ? capitalise(voiceAge) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  , but you've set this character to{' '}
                  {[
                    hasGenderConflict && editedGender ? capitalise(editedGender) : null,
                    hasAgeConflict && editedAge ? capitalise(editedAge) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  .{' '}
                  {losesClone
                    ? `Saving removes the link. A cloned voice is not passed on, so ${character.name} will need a new voice.`
                    : voiceStays
                      ? `Saving removes the link. ${character.name} keeps this voice until you choose another.`
                      : 'Saving removes the link. The automatic voice then follows the new gender and age.'}
                </p>
              </div>
            )}

            <div className="mt-3 grid grid-cols-2 gap-2">
              <button className="px-3 py-2 rounded-xl border border-ink/10 hover:bg-ink/4 text-xs font-medium text-ink inline-flex items-center justify-center gap-1.5">
                <IconStar className="w-3.5 h-3.5" /> Save to library
              </button>
              <button
                onClick={() => {
                  if (readOnly) return;
                  onLock(character);
                }}
                {...pausedControlProps(readOnly)}
                className={`px-3 py-2 rounded-xl border text-xs font-medium inline-flex items-center justify-center gap-1.5 ${character.voiceState === 'locked' ? 'border-ink/30 bg-ink/6 text-ink' : 'border-ink/10 hover:bg-ink/4 text-ink'} ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}
              >
                <IconLock className="w-3.5 h-3.5" />{' '}
                {character.voiceState === 'locked' ? 'Locked' : 'Lock'}
              </button>
            </div>
            <button
              onClick={() => onRegenerateCharacter?.(character.id)}
              className="mt-3 w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-2xl bg-peach/15 hover:bg-peach/25 text-magenta text-sm font-semibold transition-colors"
            >
              <IconRefresh className="w-4 h-4" /> Regenerate {character.name.split(' ')[0]}'s lines
              across the book
            </button>
            {onFixAudio && (
              <button
                onClick={() => onFixAudio(character.id)}
                className="mt-2 w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-2xl border border-ink/10 hover:bg-ink/4 text-ink text-sm font-semibold transition-colors min-h-[44px]"
              >
                <IconRefresh className="w-4 h-4" /> Fix {character.name.split(' ')[0]}'s audio
                (loudness / re-record)
              </button>
            )}
          </section>

          <section>
            <p className="text-[11px] uppercase tracking-wider text-ink/60 font-semibold mb-3">
              Evidence from the manuscript
            </p>
            <div className="space-y-3">
              {(showAllEvidence
                ? character.evidence
                : character.evidence?.slice(0, EVIDENCE_PREVIEW_LIMIT)
              )?.map((ev, i) => (
                <div key={i} className="p-4 rounded-2xl bg-canvas border border-ink/10">
                  <blockquote
                    className="font-serif italic text-sm text-ink/85 leading-relaxed border-l-2 pl-3"
                    style={{ borderColor: c.hex }}
                  >
                    {ev.quote}
                  </blockquote>
                  <p className="mt-2 text-xs text-ink/60 leading-relaxed">{ev.note}</p>
                </div>
              ))}
            </div>
            {character.evidence && character.evidence.length > EVIDENCE_PREVIEW_LIMIT && (
              <button
                onClick={() => setShowAllEvidence((v) => !v)}
                className="mt-3 text-xs font-medium text-ink/70 hover:text-ink underline-offset-4 hover:underline"
              >
                {showAllEvidence
                  ? '− Show fewer'
                  : `+ Show ${character.evidence.length - EVIDENCE_PREVIEW_LIMIT} more`}
              </button>
            )}
          </section>

          <section>
            <p className="text-[11px] uppercase tracking-wider text-ink/60 font-semibold mb-3">
              Identity
            </p>
            <div className="grid grid-cols-2 gap-3">
              <label className="flex flex-col gap-1.5">
                <span className="text-[11px] text-ink/60 font-medium">Gender</span>
                <select
                  value={gender}
                  onChange={(e) => setGender(e.target.value as CharGender | '')}
                  className="px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
                >
                  <option value="">— unset —</option>
                  {GENDER_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-[11px] text-ink/60 font-medium">Age range</span>
                <select
                  value={ageRange}
                  onChange={(e) => setAgeRange(e.target.value as CharAgeRange | '')}
                  className="px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
                >
                  <option value="">— unset —</option>
                  {AGE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="mt-2 text-[11px] text-ink/60">
              Drives the gender + register slot in the voice picker. If the engine picked the wrong
              voice for this character, correct these and Save — the voice line above updates
              immediately.
            </p>
          </section>

          <section>
            <p className="text-[11px] uppercase tracking-wider text-ink/60 font-semibold mb-3">
              Inferred attributes
            </p>
            <div className="flex flex-wrap gap-1.5">
              {character.attributes?.map((a) => (
                <Pill key={a}>{a}</Pill>
              ))}
              <button className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border border-dashed border-ink/20 text-ink/60 hover:border-peach hover:text-peach">
                <IconPlus className="w-3 h-3" />
                Add
              </button>
            </div>
          </section>

          <section>
            <p className="text-[11px] uppercase tracking-wider text-ink/60 font-semibold mb-3">
              Cast roster
            </p>
            {(character.aliases && character.aliases.length > 0) || onAddAlias ? (
              <div className="mb-3">
                <p className="text-xs text-ink/60 mb-1.5">Also known as</p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {(character.aliases ?? []).map((a) => (
                    <span
                      key={a}
                      className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full text-[11px] font-medium bg-magenta/12 text-ink min-h-[28px] fine-pointer:min-h-0"
                    >
                      <span>{a}</span>
                      {onRename && !isBucket && (
                        <button
                          aria-label={`Make ${a} the primary name`}
                          onClick={() => {
                            if (readOnly) return;
                            onRename(character.id, a);
                          }}
                          {...pausedControlProps(readOnly)}
                          className={`inline-flex items-center justify-center w-5 h-5 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 rounded-full text-ink/55 hover:bg-magenta/15 hover:text-magenta coarse-pointer:opacity-100 ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}
                        >
                          <IconStar className="w-3 h-3" />
                        </button>
                      )}
                      {onUnlinkAlias && (
                        <button
                          aria-label={`Unlink ${a}`}
                          onClick={() => {
                            setUnlinkDialogAlias(a);
                            setAliasError(null);
                          }}
                          className="inline-flex items-center justify-center w-5 h-5 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 rounded-full text-ink/55 hover:bg-ink/10 hover:text-ink coarse-pointer:opacity-100"
                        >
                          <IconClose className="w-3 h-3" />
                        </button>
                      )}
                    </span>
                  ))}
                  {onAddAlias &&
                    (showAddAlias ? (
                      <span className="inline-flex items-center gap-1">
                        <input
                          ref={addAliasInputRef}
                          aria-label="New alias name"
                          value={addAliasInput}
                          disabled={aliasBusy}
                          onChange={(e) => {
                            setAddAliasInput(e.target.value);
                            if (aliasError) setAliasError(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void runAddAlias();
                            }
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              setShowAddAlias(false);
                              setAddAliasInput('');
                              setAliasError(null);
                            }
                          }}
                          placeholder="alias name"
                          className="px-2 py-0.5 rounded-full border border-ink/20 bg-white text-[11px] text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30 min-h-[28px] fine-pointer:min-h-0"
                        />
                        <button
                          aria-label="Save alias"
                          disabled={aliasBusy || !addAliasInput.trim()}
                          onClick={() => void runAddAlias()}
                          className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-magenta text-canvas hover:bg-magenta/90 disabled:bg-ink/15 disabled:text-ink/40 disabled:cursor-not-allowed"
                        >
                          Save
                        </button>
                      </span>
                    ) : (
                      <button
                        aria-label="Add alias"
                        onClick={() => {
                          setShowAddAlias(true);
                          setAliasError(null);
                        }}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border border-dashed border-ink/20 text-ink/60 hover:border-peach hover:text-peach min-h-[28px] fine-pointer:min-h-0"
                      >
                        <IconPlus className="w-3 h-3" />
                        Add alias
                      </button>
                    ))}
                </div>
                {aliasError && !unlinkDialogAlias && (
                  <p className="mt-1.5 text-[11px] text-red-600/90 font-medium">⚠ {aliasError}</p>
                )}
              </div>
            ) : null}
            {onReassignLines && (
              <button
                type="button"
                onClick={() => onReassignLines(character.id)}
                className="mb-3 text-sm font-semibold text-magenta hover:underline min-h-[44px] fine-pointer:min-h-0"
              >
                Reassign lines…
              </button>
            )}
            {(() => {
              const inBookCount = onMerge && mergeCandidates?.length ? mergeCandidates.length : 0;
              const priorCount =
                onLinkPrior && mergeCandidatesPrior?.length ? mergeCandidatesPrior.length : 0;
              const totalCount = inBookCount + priorCount;
              if (totalCount === 0) {
                return (
                  <p className="text-[11px] text-ink/60">
                    {character.aliases?.length
                      ? 'These names were merged into this character. The voice matcher will use them when later books in the series detect the same person.'
                      : "Once another character is detected as the same person, you can merge them here — their name joins this character's aliases and the matcher learns the link for later books."}
                  </p>
                );
              }
              if (!showMergePicker) {
                return (
                  <button
                    onClick={() => {
                      setShowMergePicker(true);
                      setMergeError(null);
                    }}
                    className="w-full px-3 py-2 rounded-xl border border-dashed border-ink/20 hover:border-peach hover:text-peach text-xs font-medium text-ink/65 inline-flex items-center justify-center gap-1.5"
                  >
                    Merge {character.name.split(' ')[0]} into another character…
                  </button>
                );
              }
              /* Discriminator: an option for a current-book character
                 carries the character's id verbatim; an option for a
                 prior-book character carries `${PRIOR_PREFIX}${index}`
                 so we can look the entry up without parsing bookIds
                 (some of which contain `__` separators that would
                 complicate a flat string scheme). */
              const inBookCandidates = inBookCount > 0 ? mergeCandidates! : [];
              const priorCandidates = priorCount > 0 ? mergeCandidatesPrior! : [];
              const priorByKey = new Map<string, PriorMergeCandidate>(
                priorCandidates.map((p, i) => [`${PRIOR_PREFIX}${i}`, p]),
              );
              const selectedPrior = priorByKey.get(mergeTargetId);
              const selectedInBook = !selectedPrior
                ? inBookCandidates.find((c) => c.id === mergeTargetId)
                : undefined;
              /* PriorMergeCandidate → SeriesRosterEntry adapter. The
                 character picker accepts the roster shape; merge candidates
                 omit aliases / voiceId, which are optional in the roster
                 entry type, so an undefined-fill is safe. The roster
                 picker keys rows by `${bookId}_${id}`, which makes the
                 PRIOR_PREFIX index lookup deterministic on pick. */
              const priorRoster: SeriesRosterEntry[] = priorCandidates.map((p) => ({
                id: p.id,
                name: p.name,
                bookId: p.bookId,
                bookTitle: p.bookTitle,
                voiceId: '',
              }));
              /* Trigger button label: the resolved survivor name, or the
                 placeholder when nothing's picked yet. */
              const triggerLabel = selectedInBook
                ? selectedInBook.name
                : selectedPrior
                  ? `${selectedPrior.name} — ${selectedPrior.bookTitle}`
                  : '— pick a character —';
              return (
                <div className="rounded-2xl bg-canvas border border-ink/10 p-3">
                  <label
                    className="block text-[11px] text-ink/60 font-medium mb-1.5"
                    htmlFor="profile-merge-target"
                  >
                    Keep which character as the survivor?
                  </label>
                  <button
                    id="profile-merge-target"
                    ref={mergeTargetTriggerRef}
                    type="button"
                    aria-label="Merge target"
                    aria-haspopup="listbox"
                    aria-expanded={mergeTargetPickerOpen}
                    disabled={mergeBusy}
                    onClick={() => setMergeTargetPickerOpen((v) => !v)}
                    className="w-full inline-flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink hover:border-ink/30 focus:outline-hidden focus:ring-2 focus:ring-magenta/30 disabled:opacity-60 disabled:cursor-not-allowed min-h-[44px] fine-pointer:min-h-0"
                  >
                    <span
                      className={`truncate text-left flex-1 ${mergeTargetId ? '' : 'text-ink/60'}`}
                    >
                      {triggerLabel}
                    </span>
                    <IconChevD className="w-3.5 h-3.5 text-ink/50 shrink-0" />
                  </button>
                  {mergeTargetPickerOpen && (
                    <CharacterSearchPicker
                      characters={inBookCandidates}
                      priorRoster={priorRoster.length > 0 ? priorRoster : undefined}
                      currentCharacterId=""
                      onPick={(id) => {
                        setMergeTargetId(id);
                        setMergeError(null);
                        setMergeTargetPickerOpen(false);
                      }}
                      onPickRosterEntry={(entry) => {
                        /* Resolve the PRIOR_PREFIX${idx} encoding so the
                           submit handler's selectedPrior branch reaches
                           the right PriorMergeCandidate. */
                        const idx = priorCandidates.findIndex(
                          (p) => p.id === entry.id && p.bookId === entry.bookId,
                        );
                        if (idx >= 0) {
                          setMergeTargetId(`${PRIOR_PREFIX}${idx}`);
                          setMergeError(null);
                        }
                        setMergeTargetPickerOpen(false);
                      }}
                      onClose={() => setMergeTargetPickerOpen(false)}
                      anchorRef={mergeTargetTriggerRef}
                      placement="bottom-start"
                      minWidth={320}
                    />
                  )}
                  {selectedInBook && (
                    <p className="mt-2 text-[11px] text-ink/65 leading-relaxed">
                      <span className="font-semibold text-ink">{character.name}</span> will be
                      folded into{' '}
                      <span className="font-semibold text-ink">{selectedInBook.name}</span>. Their
                      name joins the survivor's aliases and every sentence they spoke is
                      reattributed.
                    </p>
                  )}
                  {selectedPrior && (
                    <p className="mt-2 text-[11px] text-ink/65 leading-relaxed">
                      <span className="font-semibold text-ink">{character.name}</span> will be
                      linked as the same person as{' '}
                      <span className="font-semibold text-ink">{selectedPrior.name}</span> from{' '}
                      <span className="font-semibold text-ink">{selectedPrior.bookTitle}</span>. The
                      matcher learns this link for future books in the series; you can then sync
                      profiles from the cast card.
                    </p>
                  )}
                  {mergeError && (
                    <p className="mt-2 text-[11px] text-red-600/90 font-medium">⚠ {mergeError}</p>
                  )}
                  <div className="mt-3 flex items-center justify-end gap-2">
                    <button
                      disabled={mergeBusy}
                      onClick={() => {
                        setShowMergePicker(false);
                        setMergeTargetId('');
                        setMergeError(null);
                      }}
                      className="px-3 py-1.5 text-xs font-medium text-ink/65 hover:text-ink"
                    >
                      Cancel
                    </button>
                    <button
                      disabled={!mergeTargetId || mergeBusy}
                      onClick={() => {
                        if (!mergeTargetId) return;
                        if (selectedPrior)
                          void runLinkPriorTo(selectedPrior.bookId, selectedPrior.id);
                        else void runMergeTo(mergeTargetId);
                      }}
                      /* Plan 291 — link-prior writes only the source book's cast;
                         the current book's matchedFrom arrives through the cast
                         slice's PUT, so it waits for the re-analysis. R57 — the
                         in-book merge waits too: the server refuses it mid-run (R55). */
                      {...pausedControlProps(readOnly)}
                      className={`px-3 py-1.5 rounded-full text-xs font-semibold ${
                        readOnly ? 'opacity-40 cursor-not-allowed ' : ''
                      }${
                        mergeBusy
                          ? 'bg-magenta/20 text-magenta cursor-wait'
                          : 'bg-magenta text-canvas hover:bg-magenta/90 disabled:bg-ink/20 disabled:text-ink/50 disabled:cursor-not-allowed'
                      }`}
                    >
                      {mergeBusy
                        ? selectedPrior
                          ? 'Linking…'
                          : 'Merging…'
                        : selectedPrior
                          ? 'Link'
                          : 'Merge'}
                    </button>
                  </div>
                </div>
              );
            })()}

            {/* Downgrade affordance — fold a descriptor-named or otherwise
                minor character into the standing background bucket so the
                cast roster doesn't have to carry its own voice slot. Works
                even when no other characters exist in the cast (server
                synthesises the bucket on the fly). Hidden for the narrator
                and for buckets themselves. */}
            {onMerge && !isBucket && !isNarrator && (
              <div className="mt-3">
                <p className="text-xs text-ink/60 mb-1.5">Downgrade to a background voice</p>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    aria-label="Downgrade to Unknown male"
                    disabled={mergeBusy}
                    onClick={() => void runMergeTo(UNKNOWN_MALE_ID)}
                    {...pausedControlProps(readOnly)}
                    className={`px-3 py-2 rounded-xl border border-ink/15 hover:border-ink/30 hover:bg-ink/4 text-xs font-medium text-ink/70 disabled:opacity-50 disabled:cursor-wait ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}
                  >
                    Unknown male
                  </button>
                  <button
                    aria-label="Downgrade to Unknown female"
                    disabled={mergeBusy}
                    onClick={() => void runMergeTo(UNKNOWN_FEMALE_ID)}
                    {...pausedControlProps(readOnly)}
                    className={`px-3 py-2 rounded-xl border border-ink/15 hover:border-ink/30 hover:bg-ink/4 text-xs font-medium text-ink/70 disabled:opacity-50 disabled:cursor-wait ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}
                  >
                    Unknown female
                  </button>
                </div>
                <p className="mt-2 text-[11px] text-ink/60 leading-relaxed">
                  Folds {character.name.split(' ')[0]} into the matching background bucket — every
                  line they speak shares one generic voice with other one-off bystanders.
                </p>
                {mergeError && !showMergePicker && (
                  <p className="mt-2 text-[11px] text-red-600/90 font-medium">⚠ {mergeError}</p>
                )}
              </div>
            )}
          </section>

          <section>
            <p className="text-[11px] uppercase tracking-wider text-ink/60 font-semibold mb-4">
              Tone profile
            </p>
            <div className="space-y-5">
              <ToneSlider
                label="Warmth"
                value={tone.warmth ?? 50}
                disabled={readOnly}
                onChange={(v) => setTone({ ...tone, warmth: v })}
                leftLabel="Cool"
                rightLabel="Warm"
              />
              <ToneSlider
                label="Pace"
                value={tone.pace ?? 50}
                disabled={readOnly}
                onChange={(v) => setTone({ ...tone, pace: v })}
                leftLabel="Slow"
                rightLabel="Brisk"
              />
              <ToneSlider
                label="Authority"
                value={tone.authority ?? 50}
                disabled={readOnly}
                onChange={(v) => setTone({ ...tone, authority: v })}
                leftLabel="Soft"
                rightLabel="Commanding"
              />
              <ToneSlider
                label="Emotion"
                value={tone.emotion ?? 50}
                disabled={readOnly}
                onChange={(v) => setTone({ ...tone, emotion: v })}
                leftLabel="Restrained"
                rightLabel="Expressive"
              />
            </div>
          </section>
        </div>

        <div className="sticky bottom-0 bg-white border-t border-ink/10 px-6 py-4 flex flex-wrap items-center gap-3">
          {libraryActionBusy && (
            <p role="status" className="basis-full text-xs text-ink/60">
              Wait until the change to My voices is done, then save.
            </p>
          )}
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-ink/70 hover:text-ink"
          >
            Discard
          </button>
          {/* Plan 291 — read-only cast: Save stays focusable and aria-disabled so its
              tooltip is reachable by keyboard and touch; the click is ignored. */}
          <PrimaryButton
            variant="dark"
            softDisabled={readOnly || !!libraryActionBusy}
            title={readOnly ? CAST_EDITS_PAUSED_TOOLTIP : undefined}
            onClick={() => {
              if (readOnly || libraryActionBusy) return;
              /* Per-character engine (plan 108): 'default' clears the
                 field (use the project default); a real engine pins it. */
              const nextEngine = engineChoice === 'default' ? undefined : engineChoice;
              const personaTrimmed = persona.trim();
              /* When Qwen is selected with a designed voice, pin it into
                 the character's per-engine override map so the cast view +
                 synth resolve it. The series-scoped write below propagates
                 it to disk across the series.
                 #6259 — not when the drawer still shows the Qwen voice that the row
                 borrows from a linked book: the link brings it, and nobody picked it. */
              const lent = character.borrowedVoice;
              const keepsBorrowedVoice =
                !lockedToQwen &&
                !redesignApprovedRef.current &&
                lent?.ttsEngine === 'qwen' &&
                !!designedVoiceId &&
                lent.overrideTtsVoices?.qwen?.name === designedVoiceId;
              /* #6886 — "Default" on a Qwen project plays a kept voice too. */
              const savesQwen =
                engineChoice === 'qwen' ||
                (engineChoice === 'default' && ttsEngine === 'qwen' && redesignApprovedRef.current);
              const qwenVoiceId =
                savesQwen && !keepsBorrowedVoice
                  ? (designedVoiceId ?? undefined)
                  : undefined;
              /* A picked voice is the row's own, so nothing borrowed stays beside it. */
              const base = qwenVoiceId ? withoutBorrowedVoice(character) : character;
              const next: Character = {
                ...base,
                tone,
                gender: gender || undefined,
                ageRange: ageRange || undefined,
                voiceState: 'tuned',
                ttsEngine: nextEngine ?? null,
                voiceStyle: personaTrimmed || character.voiceStyle,
                /* fs-56 — persist 1.7B Quality-tier selection. Only relevant
                   for Qwen characters; null clears back to the 0.6B default. */
                ttsModelKey:
                  (engineChoice === 'qwen' || lockedToQwen) ? (charModelKey ?? null) : null,
              };
              if (qwenVoiceId) {
                next.overrideTtsVoices = {
                  ...(base.overrideTtsVoices ?? {}),
                  /* Preserve the existing qwen slot (esp. designed emotion
                     `variants`, fs-25/fs-34) when re-pinning the base name —
                     a bare `{ name: qwenVoiceId }` dropped variants, and the
                     onSave → setCharacters persist then erased them from
                     cast.json (the server-written variant clobbered on Save). */
                  qwen: { ...(base.overrideTtsVoices?.qwen ?? {}), name: qwenVoiceId },
                };
                /* srv-43 — stagedVoiceUuid (seeded on design/tune approve,
                   line ~1105) was previously ONLY read by the in-drawer
                   "Play 12s" sample request, never persisted here. Without
                   it, a character whose row had no prior voiceUuid (first
                   design, or one that was never stamped) saves with a
                   correct overrideTtsVoices.qwen.name but a null voiceUuid —
                   pickVoiceForEngine's qwen branch (voice-mapping.ts)
                   ignores the override name for the actual synth key and
                   falls back to `qwen-<character.id>`, a file that was
                   never written, 409-ing every future sample/generation
                   even though the cast row shows "Designed". Same fallback
                   chain as the sample-play requestSubject above (line
                   ~645-649) — kept identical so the two resolvers can't
                   drift apart again. */
                next.voiceUuid =
                  stagedVoiceUuid ??
                  character.voiceUuid ??
                  ownCardVoice?.voiceUuid ??
                  singleDesign?.preview?.voiceUuid;
              }
              /* Conflict reset: drop the voiceId + matchedFrom of a linked row, on a
                 gender or an age-bucket mismatch. The cast save then stores the voice
                 she had through the link on her row (plan 317, decision 17); no
                 prebuilt voice is picked for it.
                 #6243 — a borrowed link goes the same way once the row has a
                 voice to save under its own id. */
              const dropsBorrowedLink =
                borrowsLink && !!qwenVoiceId && !(openedWithSlot && !next.voiceUuid);
              if (removesLink || dropsBorrowedLink) next.voiceId = undefined;
              /* #6283 — a link to an earlier book stays; only the shared id goes. */
              if (removesLink || (dropsBorrowedLink && !character.matchedFrom?.bookId)) {
                next.matchedFrom = undefined;
                next.matchFactors = undefined;
              }
              /* Series-scoped override write — fire-and-forget; the redux
                 character carries the same value so the UI is correct even
                 if the disk write is slow. Only when we actually designed a
                 Qwen voice and have a book to anchor the series. */
              /* #6283 — not for a row on a shared voice whose Qwen voice is as the drawer
                 found it: the other row may have been given another voice since, and
                 nobody picked this one. */
              const sharedVoiceUntouched =
                onSharedVoice &&
                opened.engine === 'qwen' &&
                qwenVoiceId === opened.qwenName &&
                !redesignApprovedRef.current;
              if (qwenVoiceId && bookId && !sharedVoiceUntouched) {
                /* #6243 — its own id may name another character in another book, so a row
                   that borrowed its link is written here and nowhere else. For any other
                   row the server passes over whoever is somebody else (#6609). */
                const ownRowOnly = borrowsLink;
                if (ownRowOnly) next.sharedVoiceId = undefined; // #6283
                const voiceBefore = voiceBeforeOf(beforeKey, openedVoice);
                if (!ownRowOnly) noteVoiceChange(beforeKey, openedVoice, qwenVoiceId);
                /* No question (#6391): the server asks about a ready-made pick only, and this
                   saves a Qwen voice. */
                void api
                  .setVoiceOverride(
                    ownRowOnly ? character.id : (voice?.id ?? character.voiceId ?? character.id),
                    { engine: 'qwen', name: qwenVoiceId },
                    ownRowOnly
                      ? { scope: 'book', bookId }
                      : { scope: 'series', bookId, characterId: character.id, voiceBefore },
                  )
                  .then((answer) => {
                    sayFollowers(dispatch, answer?.followers);
                    if (!ownRowOnly) noteSeriesSaved(beforeKey, qwenVoiceId, next);
                  })
                  .catch(async (err: unknown) => {
                    /* #6886 — did the book's own save (onSave below) land? */
                    const book = (await dispatch(
                      flushBookPersistence(bookId),
                    )) as unknown as BookFlushOutcome | null;
                    if (book?.failedSlices?.includes('cast')) {
                      dispatch(
                        notificationsActions.pushToast({
                          kind: 'error',
                          message: `The voice of ${character.name} isn't saved yet. Open the character again and click Save changes.`,
                          /* The autosave's own message for the same failure: one is enough. */
                          dedupeKey: `book-persist-failed:${bookId}`,
                        }),
                      );
                      return;
                    }
                    /* #6891 — the voice this drawer still showed is gone. */
                    if ((err as { code?: string } | null)?.code === 'voice_deleted') {
                      dispatch(
                        notificationsActions.pushToast({
                          kind: 'error',
                          message: `The voice of ${character.name} was deleted, so it was not saved.`,
                          dedupeKey: `series-voice-override-${character.id}`,
                        }),
                      );
                      return;
                    }
                    if (ownRowOnly) {
                      dispatch(
                        notificationsActions.pushToast({
                          kind: 'error',
                          message: `The voice of ${character.name} may not have been saved. Open the character again to check.`,
                          dedupeKey: `series-voice-override-${character.id}`,
                        }),
                      );
                      return;
                    }
                    /* The open book's own save stands. A 409 is either a consented-clone refusal (#4104)
                       or the transient scan_blind refusal (#5426: a library
                       folder could not be listed; retrying works), told apart
                       by body.code. The route's third 409, book_repaired_reload,
                       never gets here, since repairFetch reloads the page and
                       its promise never settles. A refusal leaves the whole
                       series write undone, so say so. Any other failure is told
                       too, rather than swallowed. A toast, not drawer state, since Save
                       closes the drawer. */
                    const status = (err as { status?: number } | null)?.status;
                    const scanBlind =
                      status === 409 &&
                      (err as { body?: { code?: string } } | null)?.body?.code === 'scan_blind';
                    const refused = status === 409 && !scanBlind;
                    dispatch(
                      notificationsActions.pushToast({
                        kind: refused ? 'info' : 'error',
                        message: scanBlind
                          ? `Saved for this book only. ${(err as Error).message}`
                          : refused
                            ? 'Saved for this book only. Another book in the series uses a cloned voice for this character, so the rest of the series was left as it was.'
                            : 'Saved for this book, but the voice could not be applied to the rest of the series.',
                        dedupeKey: `series-voice-override-${character.id}`,
                      }),
                    );
                  });
              }
              onSave(next, { hadConflict: removesLink, voiceStays });
            }}
          >
            Save changes
          </PrimaryButton>
        </div>
      </div>
      {personaGuardModal}
      {lastVoiceDialog}
      {lastVoiceAsk && (
        <ConfirmDialog
          open
          takesKeyboard
          title={`Use ${lastVoiceAsk.entry.name} for ${character.name}?`}
          body={lastVoiceQuestion(lastVoiceAsk.lastVoice)}
          confirmLabel="Change voice"
          onConfirm={() => {
            setLastVoiceAsk(null);
            void assignMyVoice(lastVoiceAsk.entry, true);
          }}
          onClose={() => setLastVoiceAsk(null)}
        />
      )}
      {pickAsk && bookId && (
        <PickQuestionDialog
          characterName={character.name}
          voiceName={pickAsk.pick.name}
          engineName={capitalise(pickAsk.pick.engine)}
          question={pickAsk.question}
          busy={pickBusy}
          onCancel={() => setPickAsk(null)}
          onAnswer={(series) => {
            setPickBusy(true);
            void writeOwnRow(bookId, pickAsk.pick, {
              series,
              seriesDigest: pickAsk.question.seriesDigest,
            }).finally(() => setPickBusy(false));
          }}
          returnFocus={() =>
            document.querySelector<HTMLElement>('[aria-label^="Model voice override"]')
          }
        />
      )}
      {unlinkDialogAlias && onUnlinkAlias && (
        <UnlinkAliasDialog
          aliasName={unlinkDialogAlias}
          sourceName={character.name}
          targets={mergeCandidates ?? []}
          busy={aliasBusy}
          error={aliasError}
          /* R57 — "its own character" is unlink-alias, which the server refuses mid-run
             (R55); "move to" is repoint-alias and stays live. */
          splitDisabled={readOnly}
          onCancel={() => {
            if (aliasBusy) return;
            setUnlinkDialogAlias(null);
            setAliasError(null);
          }}
          onConfirm={(destination) => void runUnlinkAlias(unlinkDialogAlias, destination)}
        />
      )}
    </>
  );
}

/* The server names cached sample files as
   /audio/voices/{voiceId}-{modelKey}-{paramHash}.mp3 (see
   server/src/routes/voice-sample.ts). We don't know the hash client-side,
   so detect "this voice's sample is currently playing" by prefix match —
   that's stable across attribute edits and the cache-busting hash. */
function sampleUrlPrefixFor(voiceId: string, modelKey: string): string {
  return `/audio/voices/${encodeURIComponent(voiceId)}-${modelKey}`;
}

function ttsModelLabel(key: TtsModelKey): string {
  return TTS_MODEL_OPTIONS.find((o) => o.id === key)?.label ?? key;
}

/* Button label per phase of the auto-load + synth pipeline. Mirrors the
   inline copy on the Generation view's pill so a user moving between
   surfaces sees consistent terminology. */
function sampleLoadingLabel(status: SampleStatus | 'idle', modelKey: TtsModelKey): string {
  switch (status) {
    case 'evicting':
      return 'Evicting analyzer to free VRAM…';
    case 'loading-tts':
      return 'Loading voice engine (~30s)…';
    case 'synthesizing':
    case 'idle':
    default:
      return `Generating with ${ttsModelLabel(modelKey)}… (5–10s)`;
  }
}

function capitalise(s: string): string {
  return s.length === 0 ? s : s[0].toUpperCase() + s.slice(1);
}

/* Lift the gender out of a library voice's attribute tags. Library voices
   carry "Male" / "Female" as the first attribute by convention (see the
   workspace voices route + mock fixtures). Returns null when neither tag
   is present, in which case we can't usefully flag a conflict. */
function voiceGenderFromAttributes(attrs: string[] | undefined): CharGender | null {
  if (!attrs) return null;
  for (const raw of attrs) {
    const lc = raw.toLowerCase();
    if (lc === 'male') return 'male';
    if (lc === 'female') return 'female';
    if (lc === 'neutral') return 'neutral';
  }
  return null;
}

/* Map a library voice's age attribute to the same coarse bucket the
   Character.ageRange uses. Attribute tags vary across fixtures — common
   forms are explicit ("Teen", "Adult"), numeric decades ("60s", "70s"),
   or a single age like "12". Returns null when no recognisable age tag is
   present so the conflict check stays silent (false-positive avoidance). */
function voiceAgeFromAttributes(attrs: string[] | undefined): CharAgeRange | null {
  if (!attrs) return null;
  for (const raw of attrs) {
    const lc = raw.toLowerCase().trim();
    if (lc === 'child') return 'child';
    if (lc === 'teen') return 'teen';
    if (lc === 'adult') return 'adult';
    if (lc === 'elderly') return 'elderly';
    /* "60s", "70s", "12", "12yo" — pull leading digits and bucket. */
    const m = lc.match(/^(\d{1,3})/);
    if (m) {
      const age = Number(m[1]);
      if (age <= 12) return 'child';
      if (age <= 19) return 'teen';
      if (age <= 59) return 'adult';
      return 'elderly';
    }
  }
  return null;
}

/* Picker that lets the user override the auto-assigned model voice with a
   specific base voice from any engine. Sits inside the Voice profile
   section of the drawer so the swap and the resulting preview live
   next to each other. Persists via PUT /api/voices/:id/override. */
/* Normalise the row's per-engine override map into the picker's expected
   shape. */
function mapOverridesToBaseVoiceMap(
  map: Partial<Record<TtsEngine, { name: string }>> | null | undefined,
): Partial<Record<TtsEngine, BaseVoice>> {
  const out: Partial<Record<TtsEngine, BaseVoice>> = {};
  if (map) {
    for (const [engine, slot] of Object.entries(map)) {
      if (slot?.name) {
        out[engine as TtsEngine] = { engine: engine as TtsEngine, name: slot.name };
      }
    }
  }
  return out;
}

interface OverridePickerProps {
  voiceId: string;
  /** Per-engine override map — what's stored on the Voice and what the
      tabbed picker reads/writes. The picker shows one tab per engine
      present in `baseVoices`, with the current selection coming from
      `currentOverrides[engineTab]`. */
  currentOverrides: Partial<Record<TtsEngine, BaseVoice>>;
  /** Name of the auto-resolved voice — shown as "Auto (currently <X>)" so
      the user can compare what they'd be moving away from. */
  autoVoiceName: string;
  /** Engine of the auto-resolved voice — the synth picker resolves this
      against the active engine when no override is set. */
  autoVoiceEngine: TtsEngine;
  /** TTS engine the project is currently set to. Used to decide which
      engine tab is selected on first render and which tab gets the
      "active" badge so the user knows which engine actually drives
      synthesis right now. */
  activeEngine: TtsEngine;
  baseVoices: BaseVoice[];
  baseVoicesLoaded: boolean;
  error: string | null;
  onChange: (next: BaseVoice | null) => Promise<void> | void;
  /** Sample line each preview button speaks. Hoisted into the parent
      drawer so the textarea + every candidate row read from the same
      source of truth. */
  previewText: string;
  onPreviewTextChange: (next: string) => void;
  /** Collapsed-by-default candidate-preview list. Toggled by the
      "Preview candidate voices" button so the drawer stays tidy on
      first open. */
  previewExpanded: boolean;
  onPreviewExpandedChange: (next: boolean) => void;
  /** Project-active model key forwarded to each preview button. The
      sidecar re-maps to a compatible model when the candidate's engine
      doesn't match. */
  previewModelKey: TtsModelKey;
  /** fs-38 Wave 3c Task 26 fix round 1 [F1] — true when THIS character's
      coqui slot (in the cast slice, written by the "My voices" panel
      above) carries `provenance: 'cloned'`. This picker writes a
      DIFFERENT slice (voices) via a DIFFERENT endpoint
      (PUT /api/voices/:id/override) — neither invalidates the other, so
      an unguarded pick here would silently overwrite the clone with a
      catalog voice server-side. Locks only the coqui tab; other engines'
      slots are unaffected. */
  coquiCloneLocked: boolean;
}
function ModelVoiceOverridePicker({
  voiceId,
  currentOverrides,
  autoVoiceName,
  autoVoiceEngine,
  activeEngine,
  baseVoices,
  baseVoicesLoaded,
  error,
  onChange,
  previewText,
  onPreviewTextChange,
  previewExpanded,
  onPreviewExpandedChange,
  previewModelKey,
  coquiCloneLocked,
}: OverridePickerProps) {
  /* Group base voices by engine. Order tabs deterministically so the UI
     doesn't reshuffle between renders — Coqui first (longest-running),
     Kokoro second (new default), then anything else in insertion order. */
  const byEngine = new Map<TtsEngine, BaseVoice[]>();
  for (const bv of baseVoices) {
    const list = byEngine.get(bv.engine) ?? [];
    list.push(bv);
    byEngine.set(bv.engine, list);
  }
  const tabOrder: TtsEngine[] = ['coqui', 'kokoro', 'piper', 'gemini'];
  const availableEngines = tabOrder.filter((e) => byEngine.has(e));
  /* Pick a sensible default tab: the active engine if its catalog has
     voices, otherwise the first available. */
  const initialTab: TtsEngine = availableEngines.includes(activeEngine)
    ? activeEngine
    : (availableEngines[0] ?? activeEngine);
  const [engineTab, setEngineTab] = useState<TtsEngine>(initialTab);
  /* If the catalog hydrates after first render and the active engine
     becomes available, re-pin the tab to the active engine so the user
     lands on the slot that actually drives current synthesis. */
  useEffect(() => {
    if (availableEngines.includes(activeEngine) && engineTab !== activeEngine) {
      const otherSlots = (Object.keys(currentOverrides) as TtsEngine[]).filter(
        (e) => e !== engineTab,
      );
      /* Don't surprise the user mid-edit — only swap to the active
         engine if no slot is currently selected in the other engines
         (i.e. they haven't actively been working in a different tab). */
      if (otherSlots.length === 0) setEngineTab(activeEngine);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseVoicesLoaded]);

  const AUTO = 'auto';
  const currentForTab = currentOverrides[engineTab] ?? null;
  const selectedValue = currentForTab ? `${currentForTab.engine}|${currentForTab.name}` : AUTO;
  const voicesForTab = byEngine.get(engineTab) ?? [];
  /* [F1] Only the coqui tab can ever be locked — coqui is the only
     clone-capable engine outside qwen in the current TtsEngine union. */
  const tabLocked = engineTab === 'coqui' && coquiCloneLocked;

  return (
    <div className="mt-3 p-3 rounded-2xl bg-canvas border border-ink/10">
      <div className="flex items-center justify-between mb-2">
        <label className="text-[11px] text-ink/60 font-medium" htmlFor={`override-${voiceId}`}>
          Model voice
        </label>
        <span className="text-[10px] text-ink/60">Active engine: {capitalise(activeEngine)}</span>
      </div>
      {availableEngines.length > 1 && (
        <div
          role="tablist"
          aria-label="Override engine"
          className="mb-2 inline-flex rounded-xl border border-ink/10 bg-white/40 p-0.5"
        >
          {availableEngines.map((engine) => {
            const isCurrent = engine === engineTab;
            const slotFilled = !!currentOverrides[engine];
            return (
              <button
                key={engine}
                role="tab"
                aria-selected={isCurrent}
                onClick={() => setEngineTab(engine)}
                className={`px-3 py-1.5 text-[11px] font-medium rounded-lg transition-colors inline-flex items-center gap-1.5 ${
                  isCurrent
                    ? 'bg-white text-ink shadow-xs'
                    : 'text-ink/60 hover:text-ink hover:bg-white/60'
                }`}
              >
                <span>{capitalise(engine)}</span>
                {slotFilled && (
                  <span className="w-1.5 h-1.5 rounded-full bg-magenta" aria-hidden="true" />
                )}
                {engine === activeEngine && (
                  <span className="text-[9px] uppercase tracking-wider text-ink/60">Active</span>
                )}
              </button>
            );
          })}
        </div>
      )}
      <VoiceOverridePicker
        voiceId={voiceId}
        engineTab={engineTab}
        autoVoiceEngine={autoVoiceEngine}
        autoVoiceName={autoVoiceName}
        voicesForTab={voicesForTab}
        selectedValue={selectedValue}
        baseVoicesLoaded={baseVoicesLoaded}
        onChange={(next) => {
          /* fs-38 Wave 3c Task 26 fix round 2 [F1 residual] — guard on
             `tabLocked` itself, not `next?.engine`: picking "Auto" calls
             onChange(null), so `next?.engine` is undefined and carries no
             information about which tab it came from. `tabLocked` is known
             right here regardless of what was picked, so it's the only
             correct place to block BOTH a specific coqui voice AND Auto.
             (The parent drawer's onChange no longer needs its own
             next?.engine === 'coqui' check — this supersedes it.) */
          if (tabLocked) return;
          void onChange(next);
        }}
        previewText={previewText}
        previewModelKey={previewModelKey}
        disabled={tabLocked}
        describedById={tabLocked ? `coqui-clone-locked-note-${voiceId}` : undefined}
      />
      {tabLocked && (
        <p
          id={`coqui-clone-locked-note-${voiceId}`}
          className="mt-2 text-[11px] text-ink/60"
          data-testid="coqui-clone-locked-note"
        >
          This character's Coqui voice is a cloned voice — pick a different one from "My
          voices" above to replace it. This picker is locked so it can't silently overwrite
          the clone.
        </p>
      )}
      {error && <p className="mt-2 text-[11px] text-red-600/90 font-medium">⚠ {error}</p>}
      <p className="mt-2 text-[11px] text-ink/60">
        Each engine has its own voice slot — switching the project's engine picks up the
        corresponding slot, so you don't need to re-cast when toggling Coqui ↔ Kokoro.
      </p>
      {/* Candidate-preview affordance — lets the user audition each base
          voice in the current engine's catalog against a custom sample
          line WITHOUT committing the assignment. Pairs with plan 60. */}
      <div className="mt-3 pt-3 border-t border-ink/10">
        <button
          type="button"
          onClick={() => onPreviewExpandedChange(!previewExpanded)}
          aria-expanded={previewExpanded}
          data-testid="voice-preview-toggle"
          className="text-[11px] font-medium text-ink/70 hover:text-ink underline-offset-4 hover:underline"
        >
          {previewExpanded
            ? '− Hide candidate previews'
            : `+ Preview ${capitalise(engineTab)} candidates`}
        </button>
        {previewExpanded && (
          <div className="mt-3 space-y-3">
            <label className="block">
              <span className="block text-[11px] text-ink/60 font-medium mb-1">Sample line</span>
              <textarea
                aria-label="Voice preview sample text"
                data-testid="voice-preview-sample-text"
                value={previewText}
                onChange={(e) => onPreviewTextChange(e.target.value)}
                rows={2}
                className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30 resize-y"
              />
              <span className="block text-[10px] text-ink/60 mt-1">
                Saved across drawer opens. Edit once, audition many.
              </span>
            </label>
            {voicesForTab.length === 0 ? (
              <p className="text-[11px] text-ink/60">
                No {capitalise(engineTab)} voices in the catalog yet.
              </p>
            ) : (
              <ul
                aria-label={`${capitalise(engineTab)} candidate voices`}
                data-testid="voice-preview-candidates"
                className="space-y-1.5 max-h-64 overflow-y-auto scrollbar-thin pr-1"
                style={{ ['--scrollbar-thin-radius' as string]: '0px' } as React.CSSProperties}
              >
                {voicesForTab.map((bv) => {
                  const key = `${bv.engine}|${bv.name}`;
                  const isCurrent = currentForTab?.name === bv.name;
                  return (
                    <li
                      key={key}
                      data-testid={`voice-preview-row-${bv.name}`}
                      className={`flex items-center justify-between gap-3 px-2.5 py-1.5 rounded-xl ${
                        isCurrent
                          ? 'bg-magenta/5 border border-magenta/30'
                          : 'border border-transparent'
                      }`}
                    >
                      <span className="text-xs text-ink/75 truncate">
                        {bv.name}
                        {isCurrent && (
                          <span className="ml-2 text-[10px] uppercase tracking-wider text-magenta">
                            Selected
                          </span>
                        )}
                      </span>
                      <VoicePreviewButton
                        voice={bv}
                        modelKey={previewModelKey}
                        text={previewText}
                        testId={`voice-preview-play-${bv.name}`}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="text-[10px] text-ink/60 leading-relaxed">
              Previews are read-only. The selection above only changes when you pick from the
              dropdown — auditioning a row does NOT commit the assignment.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

interface ToneSliderProps {
  label: string;
  value: number;
  onChange: (v: number) => void;
  leftLabel: string;
  rightLabel: string;
  /* Plan 291 — read-only cast: the slider is disabled with the paused tooltip. */
  disabled?: boolean;
}
export function ToneSlider({
  label,
  value,
  onChange,
  leftLabel,
  rightLabel,
  disabled = false,
}: ToneSliderProps) {
  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <span className="text-sm font-medium text-ink">{label}</span>
        <span className="text-xs text-ink/60 tabular-nums">{value}</span>
      </div>
      <div className={`relative h-1.5 rounded-full bg-ink/10 ${disabled ? 'opacity-50' : ''}`}>
        <div
          className="absolute left-0 top-0 bottom-0 rounded-full bg-gradient-cta-horizontal"
          style={{ width: `${value}%` }}
        />
        <input
          type="range"
          min={0}
          max={100}
          value={value}
          aria-label={label}
          aria-describedby={disabled ? `tone-paused-${label}` : undefined}
          {...pausedControlProps(disabled)}
          onChange={(e) => {
            if (disabled) return;
            onChange(Number(e.target.value));
          }}
          className={`absolute inset-0 w-full opacity-0 ${disabled ? 'cursor-not-allowed' : 'cursor-pointer'}`}
        />
        <span
          className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-4 h-4 rounded-full bg-white border border-ink/30 shadow-sm pointer-events-none"
          style={{ left: `${value}%` }}
        />
      </div>
      {disabled && (
        <span id={`tone-paused-${label}`} className="sr-only">
          {CAST_EDITS_PAUSED_TOOLTIP}
        </span>
      )}
      <div className="flex items-center justify-between mt-1.5 text-[11px] text-ink/60">
        <span>{leftLabel}</span>
        <span>{rightLabel}</span>
      </div>
    </div>
  );
}

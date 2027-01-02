/* "Rebaseline the series" modal (plan 108, Wave 5 — the FINAL wave).

   Moves the principal cast onto bespoke Qwen voices across the whole
   series in one pass. This modal ORCHESTRATES capabilities already on
   main — it does not reimplement them:

   - `selectPrincipalCast` (src/lib/principal-cast.ts) → the default
     selection (~80% of non-narrator lines; narrator excluded).
   - `api.generateVoiceStyle` → the per-character Gemini persona generator
     (Character.voiceStyle). Generated lazily, only for a character that
     lacks a persona — an existing persona is reused, never rebuilt.
   - `api.designQwenVoice` → designs + caches a bespoke Qwen voice from a
     persona and returns an audition preview blob + a derived voiceId.
   - `api.setVoiceOverride(…, { scope:'series', bookId })` → writes the
     per-character Qwen override across the SERIES.
   - `playSampleWithAutoLoad` / `useSamplePlayback` → audition of the
     CURRENT voice; the PROPOSED voice plays the design preview blob.

   Per-character voice/engine changes surface as DRIFT automatically (the
   R5 detector compares resolved voice name + engine on the next revisions
   poll) — this modal never fabricates drift entries.

   Three steps: setup (toggle characters) → propose (design per character,
   current-vs-proposed rows) → approve (series-scoped write). */

import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import {
  IconClose,
  IconSparkle,
  IconRefresh,
  IconPlay,
  IconPause,
  IconSpinner,
  IconCheck,
  IconAlertTri,
} from '../lib/icons';
import { Avatar, Checkbox } from '../components/primitives';
import { api } from '../lib/api';
import { within, BOOK_READ_TIMEOUT_MS } from '../lib/book-read';
import { lastVoiceQuestion } from '../lib/last-voice-text';
import { useStore } from 'react-redux';
import { useAppDispatch, useAppSelector, type RootState } from '../store';
import { useLocalAnalyzerGuard } from '../hooks/use-local-analyzer-guard';
import { designWillGeneratePersona } from '../lib/design-persona';
import { uiActions } from '../store/ui-slice';
import { castActions } from '../store/cast-slice';
import { refreshEmotionVariants } from '../store/emotion-variants-refresh';
import { takeCastVoices } from '../store/take-cast-voices';
import { sayFollowers } from '../store/say-followers';
import { selectHeldBookId, selectLoadedBook } from '../store/loaded-book-slice';
import { notificationsActions } from '../store/notifications-slice';
import { rebaselineActions, includedProposals, type Proposal } from '../store/rebaseline-slice';
import { selectPrincipalCast } from '../lib/principal-cast';
import { NARRATOR_CHARACTER_IDS } from '../lib/narrator-ids';
import {
  hasClone,
  inLanguages,
  mergeSeriesCast,
  qwenVoiceName,
  sameLanguage,
} from '../lib/merge-series-cast';
import { resolveDisplayTtsVoice, rowSampleSubject } from '../lib/tts-voice-mapping';
import { findVoiceForCharacter } from '../lib/voice-character-link';
import { withoutBorrowedVoice } from '../lib/saved-voices';
import { asRejoining, borrowsVoiceLink, hasSlot } from '../lib/voice-status';
import { sampleScopeFor } from '../lib/sample-scope';
import { engineForModelKey, modelKeyForEngineChoice } from '../lib/tts-models';
import { useSamplePlayback } from '../lib/use-sample-playback';
import { playSampleWithAutoLoad } from '../lib/play-sample-with-auto-load';
import { buildCharacterHint } from '../lib/build-character-hint';
import type { Character, CharColor, TtsEngine, Voice, TtsModelKey } from '../lib/types';

function isNarrator(c: Character): boolean {
  if (NARRATOR_CHARACTER_IDS.includes(c.id.toLowerCase())) return true;
  return (c.name ?? '').toLowerCase() === 'narrator';
}

/* #6604 — what tells the window's rows apart. Requests and the loaded cast use `id`. */
const keyOf = (c: Character): string => c.rowKey ?? c.id;

/* #6604 — the row of the book a request starts at, without the voice merged in from another. */
const homeRowOf = (c: Character): Character => c.members?.[0] ?? c;

const bookOf = (c: Character): string =>
  c.sourceBookId ? (c.sourceBookTitle ?? 'Another book') : 'This book';
/* The same inside a sentence. */
const inBookOf = (c: Character): string =>
  c.sourceBookId ? (c.sourceBookTitle ? `"${c.sourceBookTitle}"` : 'another book') : 'this book';

/* #7053 - the languages an approve of `voice` on a row is for: none means every book. A voice
   designed since the row was made is for the language of the book it was designed in. */
function approvedFor(
  row: Character,
  voice: string | null,
  languageOf: (c: Character) => string | undefined,
): string[] | undefined {
  if (voice === qwenVoiceName(row)) return row.designLanguages;
  const home = languageOf(homeRowOf(row))?.trim().toLowerCase().split('-')[0];
  return home ? [home] : undefined;
}

/* #7100 - who follows an approve of the proposal through a link, though their book is not written.
   One whom another ticked row writes gets a voice of its own from that, and follows nobody.
   A voice designed in this window (it has a preview) is judged by the row as it was at Propose:
   before a design lands, the server gives a linked character of another language the voice she
   speaks with as her own, and only the row from before it says who that was. */
function followersOf(
  row: Character,
  proposal: Proposal,
  proposedRows: Map<string, Character>,
  proposals: Proposal[],
  charById: Map<string, Character>,
  languageOf: (c: Character) => string | undefined,
): Character[] {
  const followers =
    (proposal.previewUrl
      ? (proposedRows.get(proposal.characterId) ?? row).linkedFollowNewDesign
      : proposal.proposedVoiceId === qwenVoiceName(row)
        ? row.linkedFollow
        : row.linkedFollowNewDesign) ?? [];
  /* By book and id: a design can replace the loaded book's rows since the one at Propose. */
  const characterIn = (c: Character) => `${c.sourceBookId ?? ''}::${c.id}`;
  const writtenElsewhere = new Set(
    proposals.flatMap((p) => {
      const other = charById.get(p.characterId);
      const ticked = p.include && (p.status === 'ready' || p.status === 'applied');
      if (!ticked || !other || keyOf(other) === keyOf(row)) return [];
      const languages = approvedFor(other, p.proposedVoiceId, languageOf);
      return [...(other.members ?? []), ...(other.alsoReaches ?? [])]
        .filter((m) => !hasClone(m) && inLanguages(languageOf(m), languages))
        .map(characterIn);
    }),
  );
  return followers.filter((c) => !writtenElsewhere.has(characterIn(c)));
}

const hasChosenVoice = (c: Character): boolean =>
  !!qwenVoiceName(c) || Object.values(c.overrideTtsVoices ?? {}).some((slot) => !!slot?.name);

const listed = (items: string[]): string =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/* #6604 — two rows of one name say which book each is from. */
function namesakeBooks(rows: Character[]): (c: Character) => string | undefined {
  const count = new Map<string, number>();
  for (const c of rows) count.set(c.name, (count.get(c.name) ?? 0) + 1);
  return (c) => (count.get(c.name)! > 1 ? bookOf(c) : undefined);
}

/* #6604 — the library card of a row. Two books can each have a card with one bare id, so a card
   found by it only counts when it is from the row's own book. */
function cardOf(c: Character, voices: Voice[], openedBookId: string): Voice | undefined {
  const card = findVoiceForCharacter(c, voices);
  if (!card || (c.voiceId && card.id === c.voiceId)) return card;
  return voices.find((v) => v.id === c.id && v.bookId === (c.sourceBookId ?? openedBookId));
}

/* #6604 — a new design or an approve of this row also changes the voice of a character on another
   row, so neither happens before the user ticks it. */
const changesOthers = (c: Character | undefined): boolean =>
  !!c?.alsoReaches || !!c?.designReaches;

/* The voice a row was given for the engine it plays on; none for an automatic one. */
function chosenVoice(c: Character, projectEngine: TtsEngine): string | undefined {
  const engine = c.ttsEngine ?? projectEngine;
  return engine === 'qwen' ? qwenVoiceName(c) : c.overrideTtsVoices?.[engine]?.name;
}

/* `characterId` is a row key. `tied`: the design changes somebody else (`changesOthers`). */
interface DesignJob {
  characterId: string;
  persona: string;
  tied: boolean;
}

/* What Propose does with a row, see runPropose. */
type Plan =
  | { kind: 'offer'; voice: string; include?: boolean }
  | { kind: 'keep'; voice: string }
  | { kind: 'design' };
function planFor(c: Character | undefined): Plan {
  const voice = c?.overrideTtsVoices?.qwen?.name;
  if (c?.keepsClone || c?.clonedNoneHere || c?.linkedVoiceOnly) {
    return { kind: 'keep', voice: voice ?? '' };
  }
  if (!voice) return { kind: 'design' };
  if (c?.voicesDifferNoneHere) return { kind: 'offer', voice, include: false };
  if (!c?.someWithoutVoice && c?.ttsEngine === 'qwen') return { kind: 'keep', voice };
  return { kind: 'offer', voice };
}

/* A `voice-override-linked` 207 entry that refused a book because a row there carries a
   consented clone. The server types the entry (reason: 'clone_protected',
   server/src/routes/voice-override-linked.ts, applyToBookLocked); the sentence match is only a
   fallback for an older server that does not send it yet. */
function isCloneRefusal(f: { error: string; reason?: string }): boolean {
  return f.reason === 'clone_protected' || f.error.includes('has a consented cloned voice');
}

/* #6601 — what the setup step says when the list may not be the whole series. */
function unreadableBooksNotice(titles: string[]): string | null {
  if (titles.length === 0) return null;
  if (titles.length === 1) {
    return `Castwright can't read "${titles[0]}", so its characters aren't listed and its voices won't change. Close other programs that may be using its files, then open this window again. If it still can't be read and the library shows it as damaged, restore a snapshot of it there; otherwise re-parse that book. If that doesn't work, import a full backup (.zip) of it, or its manuscript, and delete the damaged book. Then re-voice the series once more.`;
  }
  return `Castwright can't read these books, so their characters aren't listed and their voices won't change: ${titles.join(', ')}. Close other programs that may be using their files, then open this window again. If they still can't be read, restore a snapshot of each one the library shows as damaged, and re-parse the others. If that doesn't work, import a full backup (.zip) of each, or its manuscript, and delete the damaged books. Then re-voice the series once more.`;
}

const SERIES_CAST_FAILED_NOTICE =
  "The other books of this series could not be loaded, so only this book's characters are listed. A voice you approve is still used in the other books, but a designed voice does not reach a book of another language. Close this window and open it again to try once more.";

/* Wires the modal to the store. Mounted in the Voices view; renders nothing
   when the modal is closed OR there is no book to anchor the series write
   (the global #/voices tab without a loaded book). */
export function RebaselineModalContainer({
  bookId,
}: {
  bookId: string | null;
}): JSX.Element | null {
  const open = useAppSelector((s) => s.ui.rebaselineModalOpen);
  if (!open || !bookId) return null;
  return <RebaselineModal bookId={bookId} />;
}

function RebaselineModal({ bookId }: { bookId: string }): JSX.Element {
  const dispatch = useAppDispatch();
  const reduxCharacters = useAppSelector((s) => s.cast.characters);
  /* The open book (redux cast is its cast). When the modal targets the open
     book we use redux directly; for a foreign book (the per-series global-
     view buttons), we fetch that book's cast on open.
     #3519 — redux is the open book's cast only while the slices hold it: the
     stage names its book before the read lands, and until then it is read
     like a foreign one. */
  const currentBookId = useAppSelector((s) =>
    s.ui.stage.kind === 'ready' && selectHeldBookId(s) === s.ui.stage.bookId
      ? s.ui.stage.bookId
      : null,
  );
  const voices = useAppSelector((s) => s.voices.voices);
  const ttsModelKey = useAppSelector((s) => s.ui.ttsModelKey);
  /* #3084 W4 — the design batch asks once, before it starts, when the persona engine shares a rendering card. */
  const { guard: designGuard, modal: designGuardModal } = useLocalAnalyzerGuard({ purpose: 'design' });
  const status = useAppSelector((s) => s.rebaseline.status);
  const selectedCharacterIds = useAppSelector((s) => s.rebaseline.selectedCharacterIds);
  const proposals = useAppSelector((s) => s.rebaseline.proposals);
  const appliedCount = useAppSelector((s) => s.rebaseline.appliedCount);
  const playback = useSamplePlayback();

  const targetIsOpenBook = bookId === currentBookId;
  /* #7053 - the opened book's language. The library entry reads 'en' for a book that sets none,
     so `languageSet` decides. */
  const openedLanguage = useAppSelector((s) => {
    const book = s.library?.books.find((b) => b.bookId === bookId && !b.idFromFolder);
    return book?.languageSet === true ? book.language : undefined;
  });
  /* The book the cast/manuscript slices HOLD (the loaded-book pair, #3519) — not the stage's: the global
     #/voices page keeps a book loaded in memory with none on screen, and its
     next whole-roster cast PUT would revert a rebaseline the slices never saw. */
  const store = useStore<RootState>();
  /* Read at the moment of each write, never captured: a book switch while a server
     call is in flight must not land this book's result on the new book's same-id row. */
  const loadedBookNow = () => selectLoadedBook(store.getState()).loadedBookId;

  /* Anchor cast (the book the modal is keyed to). For the open book that's
     redux; for a foreign book (the per-series global-view buttons) we fetch
     it. null while loading / before the fetch resolves; the open-book path
     leaves it null and reads redux instead. */
  const [foreignCharacters, setForeignCharacters] = useState<Character[] | null>(null);
  const [foreignError, setForeignError] = useState<string | null>(null);
  const [foreignLanguage, setForeignLanguage] = useState<string | undefined>(undefined);

  /* Series-mates' casts — the full cast of every OTHER confirmed book in this
     (author, series), fetched on open and merged onto the anchor below. This
     is what makes the modal cover the WHOLE series: a character introduced in
     a later volume becomes selectable, and principal-cast line counts reflect
     the series total. null while loading; [] when the book is in no series OR
     the fetch failed (degrade gracefully to the anchor-only cast). */
  const [siblingCharacters, setSiblingCharacters] = useState<Character[] | null>(null);
  const [unreadableBooks, setUnreadableBooks] = useState<string[]>([]);
  const [seriesCastFailed, setSeriesCastFailed] = useState(false);

  useEffect(() => {
    if (targetIsOpenBook) return;
    let cancelled = false;
    /* #3967 — bounded (BOOK_READ_TIMEOUT_MS) and aborted on cleanup. */
    const ctrl = new AbortController();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    setForeignCharacters(null);
    setForeignError(null);
    setForeignLanguage(undefined);
    within(api.getBookState(bookId, ctrl.signal), BOOK_READ_TIMEOUT_MS, timers, () => ctrl.abort())
      .then((res) => {
        if (cancelled) return;
        setForeignLanguage(res?.state?.language);
        setForeignCharacters(res?.cast?.characters ?? []);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('[rebaseline] target cast fetch failed', err);
        setForeignError('Could not load that series’ cast — try again.');
        setForeignCharacters([]);
      });
    return () => {
      cancelled = true;
      ctrl.abort();
      timers.forEach(clearTimeout);
      timers.clear();
    };
  }, [bookId, targetIsOpenBook]);

  useEffect(() => {
    let cancelled = false;
    setSiblingCharacters(null);
    setUnreadableBooks([]);
    setSeriesCastFailed(false);
    api
      .getSeriesCast(bookId)
      .then((res) => {
        if (cancelled) return;
        setSiblingCharacters(res.characters ?? []);
        setUnreadableBooks(res.unreadableBooks ?? []);
      })
      .catch((err) => {
        if (cancelled) return;
        /* A series-cast fetch failure isn't fatal — fall back to the anchor
           cast so the modal still works (it just won't include other books'
           characters). The anchor fetch above owns the hard-error surface. */
        console.error('[rebaseline] series-cast fetch failed', err);
        setSiblingCharacters([]);
        setSeriesCastFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [bookId]);

  /* The anchor cast: redux for the open book, the fetched cast otherwise.
     Empty array while a foreign fetch is in flight. */
  const anchorCharacters = useMemo(
    () => (targetIsOpenBook ? reduxCharacters : (foreignCharacters ?? [])),
    [targetIsOpenBook, reduxCharacters, foreignCharacters],
  );

  const anchorLanguage = targetIsOpenBook ? openedLanguage : foreignLanguage;
  const languageOf = (c: Character): string | undefined =>
    c.sourceBookId ? c.sourceBookLanguage : anchorLanguage;
  /* #7053 - does the series have books a designed voice of one cannot go to? */
  const mixedLanguages = useMemo(() => {
    const languages = [
      ...new Set([anchorLanguage, ...(siblingCharacters ?? []).map((c) => c.sourceBookLanguage)]),
    ];
    return languages.some((a) => languages.some((b) => !sameLanguage(a, b)));
  }, [anchorLanguage, siblingCharacters]);

  /* The cast the modal works from: the anchor merged with every series-mate,
     one row per person (see mergeSeriesCast) with line counts summed
     series-wide. Falls back to the anchor alone while siblings load. */
  const characters = useMemo(
    () => mergeSeriesCast(anchorCharacters, siblingCharacters ?? [], bookId, anchorLanguage),
    [anchorCharacters, siblingCharacters, bookId, anchorLanguage],
  );

  /* Wait for BOTH the anchor cast AND the series aggregation before seeding
     the default selection, so the principal cast reflects series-total line
     counts rather than one book's. */
  const loadingCast =
    (!targetIsOpenBook && foreignCharacters === null) || siblingCharacters === null;

  /* Guards the approve loop against a second click + a close mid-flight (so a
     dispatch doesn't fire against a reset slice). */
  const runningRef = useRef(false);
  /* The book of the window on screen; null once it closed (closing unmounts, so a reopened
     window has a ref of its own). A request of a run that is over must not change the next
     one: its proposal writes go through `dispatchToRun`. */
  const shownBookRef = useRef<string | null>(null);
  useEffect(() => {
    shownBookRef.current = bookId;
    return () => {
      shownBookRef.current = null;
    };
  }, [bookId]);
  const dispatchToRun = (action: Parameters<typeof dispatch>[0]) => {
    if (shownBookRef.current === bookId) dispatch(action);
  };

  /* Serial design queue — every voice design (the propose batch, Re-design,
     Regenerate) runs through this single FIFO so only one /qwen/design-voice
     call hits the sidecar at a time. Re-design/Regenerate therefore JOIN the
     queue (the row shows "Queued…") instead of firing a competing request that
     contends for the GPU and times out. */
  const designQueueRef = useRef<DesignJob[]>([]);
  const drainingRef = useRef(false);
  const settleAfterDrainRef = useRef(false);

  /* Per-row line counts → the principal-cast default selection. Keyed by row key. */
  const lineCountById = useMemo(() => {
    const map: Record<string, number> = {};
    for (const c of characters) map[keyOf(c)] = c.lines ?? 0;
    return map;
  }, [characters]);

  /* Seed the default selection (principal cast) once the resolved cast is in
     hand. For the open book that's on mount; for a foreign book it's once the
     fetch lands (guarded so a transient empty cast during the fetch doesn't
     seed an empty selection). `begin` resets any prior run. */
  const seededRef = useRef(false);
  useEffect(() => {
    if (seededRef.current) return;
    if (loadingCast) return;
    seededRef.current = true;
    /* The narrator is left out here by its own id: the selector sees only the row key. */
    const principal = selectPrincipalCast(
      characters.filter((c) => !isNarrator(c)).map((c) => ({ id: keyOf(c), name: c.name })),
      lineCountById,
    );
    dispatch(rebaselineActions.begin({ bookId, selectedCharacterIds: Array.from(principal) }));
    // Deps intentionally narrow: seed exactly once per modal open, after the
    // cast resolves. A later cast re-hydrate must not blow away user toggles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadingCast]);

  function close() {
    if (playback.isPlaying) playback.stop();
    dispatch(uiActions.closeRebaselineModal());
    dispatch(rebaselineActions.reset());
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') close();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const charById = useMemo(() => {
    const map = new Map<string, Character>();
    for (const c of characters) map.set(keyOf(c), c);
    return map;
  }, [characters]);

  /* #6604 — the rows as they were at Propose: a design is mirrored into the open book only, and
     who shares a voice with whom must not be worked out from half of the change. */
  const [proposedRows, setProposedRows] = useState(charById);
  const isTied = (rowKey: string) => changesOthers(proposedRows.get(rowKey));

  /* Stable top-to-bottom order: most-spoken first (matches the setup step),
     name as the tie-break. Used for BOTH the rendered row order and the design
     enqueue order so the queue visibly works down the list, one by one. */
  const orderByLineDesc = useMemo(
    () => (aId: string, bId: string) => {
      const byLines = (lineCountById[bId] ?? 0) - (lineCountById[aId] ?? 0);
      if (byLines !== 0) return byLines;
      return (charById.get(aId)?.name ?? aId).localeCompare(charById.get(bId)?.name ?? bId);
    },
    [lineCountById, charById],
  );

  /* #6604 — asked again before each design of a row that changes somebody else, in the queue and
     after the persona: the user may have unticked the row, or closed the window. */
  const stillTicked = (rowKey: string) =>
    shownBookRef.current === bookId && !!store.getState().rebaseline.proposals[rowKey]?.include;

  /* Design one character's bespoke voice: generate a persona if we don't
     have one, then design + cache the Qwen voice. Tolerates failure. */
  async function designOne({ characterId: rowKey, persona: seedPersona, tied }: DesignJob): Promise<void> {
    dispatchToRun(rebaselineActions.proposalDesigning({ characterId: rowKey }));
    /* #6604 — the row's own book: one that is only in a later book is unknown to the anchor. */
    const character = charById.get(rowKey);
    const characterId = character?.id ?? rowKey;
    const homeBookId = character?.sourceBookId ?? bookId;
    try {
      let persona = seedPersona.trim();
      if (!persona) {
        const res = await api.generateVoiceStyle(homeBookId, characterId);
        persona = res.voiceStyle;
        /* Local mirror only when this book is the loaded one: series books share
           character ids, so for another book the write would land on the loaded
           book's row and its next autosave would PUT it into that cast.json. The
           server already persisted it. */
        if (homeBookId === loadedBookNow()) dispatch(castActions.setVoiceStyle({ characterId, voiceStyle: persona }));
        if (tied && !stillTicked(rowKey)) {
          dispatchToRun(rebaselineActions.proposalHeld({ characterId: rowKey, persona }));
          return;
        }
      }
      /* Cache the audition under the same identity playCurrent / the cast row
         use, so the proposed preview doubles as the character's 12s sample. */
      const matched = character ? cardOf(character, voices, bookId) : undefined;
      /* bug #1411 code-review follow-up: this modal walks a series' characters
         across MULTIPLE books, so the fallback scope must use the character's
         OWN home book (its stamped sourceBookId for a sibling, the anchor
         bookId for an anchor-book row) — not always the anchor `bookId` — or
         two different books' same-slug voiceId-less characters (narrator,
         unknown-male, ...) share one cache-file prefix. Same call shape as
         playCurrent below (falls back to a characterId-only stand-in only
         for the rare charById miss, so both sites read identically). */
      const sampleVoiceId = matched?.id ?? sampleScopeFor(character ?? { id: characterId }, homeBookId);
      const before = store.getState().cast.characters;
      const { voiceId, previewUrl, castVoices } = await api.designQwenVoice(homeBookId, characterId, {
        persona,
        sampleVoiceId,
        modelKey: modelKeyForEngineChoice('qwen', ttsModelKey),
        /* #6601 — a broken book of the series must not stop the re-voice. */
        moveOffUnreadable: true,
      });
      /* #6429 — the design may have moved other rows of this book. */
      if (homeBookId === loadedBookNow()) dispatch(takeCastVoices(before, castVoices));
      dispatchToRun(
        rebaselineActions.proposalReady({
          characterId: rowKey,
          persona,
          proposedVoiceId: voiceId,
          previewUrl,
        }),
      );
      /* This non-preview design re-keyed the base, so the server now drops
         every variant minted from the old one (#4040) — follow it in this tab. */
      void dispatch(refreshEmotionVariants(homeBookId, characterId));
    } catch (e) {
      dispatchToRun(
        rebaselineActions.proposalFailed({
          characterId: rowKey,
          error: (e as Error).message || 'Voice design failed.',
        }),
      );
    }
  }

  /* Drain the serial design queue one job at a time. Re-entrant-safe via
     drainingRef; the loop re-reads the shared queue each turn so a job enqueued
     mid-drain (a Re-design clicked while the batch runs) is picked up in order
     rather than firing concurrently. */
  async function drainDesignQueue() {
    if (drainingRef.current) return;
    drainingRef.current = true;
    while (designQueueRef.current.length > 0) {
      const job = designQueueRef.current.shift()!;
      if (job.tied && !stillTicked(job.characterId)) {
        dispatchToRun(rebaselineActions.proposalHeld({ characterId: job.characterId }));
        continue;
      }
      await designOne(job);
    }
    drainingRef.current = false;
    if (settleAfterDrainRef.current) {
      settleAfterDrainRef.current = false;
      dispatchToRun(rebaselineActions.proposingSettled());
    }
  }

  /* Enqueue one design job and kick the drainer. An empty persona means
     "generate a fresh persona first" (Regenerate); a non-empty one re-designs
     off that exact text (Re-design). The row is marked pending so it reads
     "Queued…" until the worker reaches it — it never jumps the queue. */
  function enqueueDesign(characterId: string, persona: string) {
    dispatch(rebaselineActions.proposalQueued({ characterId }));
    designQueueRef.current.push({ characterId, persona, tied: isTied(characterId) });
    void drainDesignQueue();
  }

  /* #6604 — the tick a held row waited for also starts its design. */
  function toggleInclude(characterId: string) {
    const persona = proposals[characterId]?.persona.trim();
    const toggle = () => {
      const held = store.getState().rebaseline.proposals[characterId]?.status === 'held';
      dispatch(rebaselineActions.toggleProposalInclude({ characterId }));
      if (held) enqueueDesign(characterId, persona ?? '');
    };
    if (proposals[characterId]?.status === 'held' && !persona) designGuard(toggle);
    else toggle();
  }

  /* Propose step — flip to the proposing phase immediately (so the queued rows
     + footer progress show the instant Propose is clicked), then handle each
     selected character TOP-TO-BOTTOM:
       - a clone, here (`keepsClone`) or in another book (`clonedNoneHere`), or a
         voice only a link brings (`linkedVoiceOnly`) → 'unchanged', whatever
         engine the row is on: the server would refuse it (#6604);
       - different voices and none in this book (`voicesDifferNoneHere`) →
         ready with the carried voice, NOT ticked (#6604);
       - one voice in the series that some book lacks (`someWithoutVoice`) →
         ready with that voice, so approve fills it in (#6604);
       - already on its bespoke Qwen voice HERE → 'unchanged' (skip entirely);
       - has an approved Qwen voice but the wrong engine in this book → reuse
         that voice with NO re-design, marked ready so approve re-applies it
         (the series write also fixes the engine — see server applyOverride);
       - otherwise → enqueue a fresh design.
     A row whose approve or new design would also change the voice of a character of
     another row (`changesOthers`) starts unticked, and its design is held until
     the user ticks it (#6604).
     designOne reuses an existing persona and generates one only when missing,
     so we never rebuild a persona OR a voice that already exists. Per-character
     failures don't abort the run. */
  function runPropose() {
    if (status !== 'setup' || drainingRef.current) return;
    /* Asks only when a persona will be written: designOne generates one just for a row it designs
       (no existing Qwen voice) whose seed is empty — see runProposeNow's branches. */
    const designed = selectedCharacterIds.filter(
      (id) => planFor(charById.get(id)).kind === 'design' && !changesOthers(charById.get(id)),
    );
    const rows = characters.map((c) => ({ id: keyOf(c), voiceStyle: c.voiceStyle }));
    if (designWillGeneratePersona(rows, designed)) designGuard(runProposeNow);
    else runProposeNow();
  }
  function runProposeNow() {
    const seeds: Record<string, string> = {};
    for (const id of selectedCharacterIds) {
      const c = charById.get(id);
      if (c?.voiceStyle) seeds[id] = c.voiceStyle;
    }
    setProposedRows(charById);
    const unticked = selectedCharacterIds.filter((id) => changesOthers(charById.get(id)));
    dispatch(rebaselineActions.startProposing({ personaSeeds: seeds, unticked }));
    settleAfterDrainRef.current = true;
    const ordered = [...selectedCharacterIds].sort(orderByLineDesc);
    for (const id of ordered) {
      const plan = planFor(charById.get(id));
      if (plan.kind === 'offer') {
        dispatch(
          rebaselineActions.proposalReady({
            characterId: id,
            persona: seeds[id] ?? '',
            proposedVoiceId: plan.voice,
            include: plan.include,
          }),
        );
      } else if (plan.kind === 'keep') {
        dispatch(
          rebaselineActions.proposalUnchanged({ characterId: id, proposedVoiceId: plan.voice }),
        );
      } else if (changesOthers(charById.get(id))) {
        dispatch(rebaselineActions.proposalHeld({ characterId: id }));
      } else {
        designQueueRef.current.push({ characterId: id, persona: seeds[id] ?? '', tied: false });
      }
    }
    void drainDesignQueue();
  }

  /* Approve step — for each INCLUDED proposal, write the series-scoped Qwen
     override + persist ttsEngine:'qwen' + voiceStyle on the character. The
     drift detector flags affected chapters on the next poll. */
  async function runApprove() {
    if (runningRef.current) return;
    runningRef.current = true;
    const included = includedProposals({
      status,
      bookId,
      selectedCharacterIds,
      proposals,
      appliedCount,
    });
    dispatch(rebaselineActions.startApproving());
    let applied = 0;
    /* Refused-book titles collected across the whole batch (any book the
       server declined because it would have laundered a consented cloned
       voice) — surfaced as one error toast after the loop, mirroring the
       `res.failed` → toast pattern in src/views/voices.tsx. */
    const refusedBookTitles = new Set<string>();
    /* PR #4109 review pass 3 -- every other `failed` entry (the route's name guard, lock
       contention, a missing cast) is not a kept clone, and is reported as what it is. */
    const failedBookTitles = new Set<string>();
    /* #6601 */
    const unreadableTitles = new Set<string>();
    const rejectedNames: string[] = [];
    /* #7053 - the books the server says it wrote, and whether one of another language kept
       its own voice. */
    const writtenBooks = new Set<string>();
    let keptTheirs = false;
    let allHadOne = true;
    let followed = false;
    let asked = 0;
    for (const p of included) {
      const character = charById.get(p.characterId);
      if (!character || !p.proposedVoiceId) continue;
      /* Name/alias-aware series write (plan 122): the server rediscovers this
         character's whole name/alias group across the series, unifies their
         voiceId, and writes the Qwen override to every member — so this reaches
         books on a divergent key, not just the ones already sharing voiceId.
         The rep's HOME book is its source book (siblings) or the modal's book
         (anchor rows). */
      const homeBookId = character.sourceBookId ?? bookId;
      try {
        const linked = await api.setVoiceOverrideLinked(
          homeBookId,
          character.id,
          { engine: 'qwen', name: p.proposedVoiceId },
          /* The row showed its last-voice sentence, so this press is the yes. */
          ...(p.lastVoice ? ([{ confirmLastVoice: true }] as const) : []),
        );
        /* A book in the run's own failed list is not named a second time here. */
        sayFollowers(dispatch, linked.followers, {
          reportedBookIds: new Set(linked.failed.map((f) => f.bookId)),
        });
        for (const title of linked.unreadableBooks ?? []) unreadableTitles.add(title);
        for (const f of linked.failed) {
          (isCloneRefusal(f) ? refusedBookTitles : failedBookTitles).add(f.bookTitle);
        }
        /* The endpoint refuses PER BOOK (a book with a consented cloned slot
           refuses that book's write while siblings still update) — a 207
           response resolves normally, it does NOT throw. Refusing to apply
           REQUIRES checking `failed` for THIS character's home book: applying
           the optimistic update unconditionally is exactly how a refused,
           cloned-voice-protecting write still launders the slot client-side. */
        const refusal = linked.failed.find((f) => f.bookId === homeBookId);
        if (refusal) {
          dispatchToRun(
            rebaselineActions.proposalFailed({ characterId: p.characterId, error: refusal.error }),
          );
          continue;
        }
        /* Mirror into the LOADED book's redux row (engine, override, the
           now-unified voiceId) so nothing re-reads it and a later whole-roster
           cast PUT cannot revert the server's write. Series books share character
           ids, so only rows the server actually wrote in the loaded book qualify:
           the home row when the home book is the loaded one (with the persona),
           plus any linked row the response lists for the loaded book. */
        const loadedBookId = loadedBookNow();
        const mirrorIds = new Set<string>();
        if (homeBookId === loadedBookId) mirrorIds.add(character.id);
        for (const u of linked.updated) if (u.bookId === loadedBookId) mirrorIds.add(u.characterId);
        /* Read once: mirroring one row changes what another row's link reads as. */
        const castBefore = store.getState().cast.characters;
        for (const id of mirrorIds) {
          const row = store.getState().cast.characters.find((c) => c.id === id);
          if (!row) continue;
          /* #6259: the server wrote the row, not what it borrows from a linked book. */
          const cur = withoutBorrowedVoice(row);
          /* #6585: what the server left on this row, which may be a copy of the voice. */
          const saved = linked.updated.find((u) => u.bookId === loadedBookId && u.characterId === id)?.saved;
          /* #6243: the server drops a borrowed link from a row it writes. */
          const borrowed = borrowsVoiceLink(asRejoining(cur), castBefore);
          const voiceId = linked.canonicalVoiceId ?? cur.voiceId;
          dispatch(
            castActions.updateCharacter({
              ...cur,
              ...(borrowed ? { matchedFrom: undefined, matchFactors: undefined } : {}),
              ...(borrowed && !hasSlot(cur) ? { voiceUuid: undefined } : {}),
              ...(saved ? { voiceUuid: saved.voiceUuid } : {}),
              voiceId,
              /* #6283 — another row's id as `voiceId` reads as borrowed without the mark. */
              sharedVoiceId: voiceId !== id ? voiceId : undefined,
              ownVoiceId: undefined, // the rebaseline puts the row on the shared voice again
              ttsEngine: 'qwen',
              ...(id === character.id && homeBookId === loadedBookId ? { voiceStyle: p.persona } : {}),
              overrideTtsVoices: {
                ...(cur.overrideTtsVoices ?? {}),
                /* The server writes `{ ...slot, name }`; keep the variants/uuid/provenance
                   so the next whole-roster PUT does not delete the takes on disk. */
                qwen: (saved?.qwen ?? {
                  ...(cur.overrideTtsVoices?.qwen ?? {}),
                  name: p.proposedVoiceId,
                }) as NonNullable<Character['overrideTtsVoices']>['qwen'],
              },
            }, { routeBacked: true }),
          );
        }
        for (const u of linked.updated) writtenBooks.add(u.bookId);
        const languages = approvedFor(character, p.proposedVoiceId, languageOf);
        const left = (character.members ?? []).filter(
          (m) =>
            !inLanguages(languageOf(m), languages) &&
            !linked.updated.some(
              (u) => u.bookId === (m.sourceBookId ?? bookId) && u.characterId === m.id,
            ),
        );
        keptTheirs ||= left.length > 0;
        allHadOne &&= left.every(hasChosenVoice);
        followed ||=
          followersOf(character, p, proposedRows, Object.values(proposals), charById, languageOf)
            .length > 0;
        dispatchToRun(rebaselineActions.proposalApplied({ characterId: p.characterId }));
        applied += 1;
      } catch (e) {
        const { code, books, unreadable } = e as {
          code?: string;
          books?: number;
          unreadable?: boolean;
        };
        if (code === 'last_voice' && books !== undefined) {
          dispatchToRun(
            rebaselineActions.proposalAsks({
              characterId: p.characterId,
              lastVoice: { books, unreadable },
            }),
          );
          asked += 1;
          continue;
        }
        /* A failed series write leaves the row un-applied and says why; the next cast
           hydrate reconciles. We don't abort the rest of the batch. */
        rejectedNames.push(character.name);
        dispatchToRun(
          rebaselineActions.proposalFailed({
            characterId: p.characterId,
            error: (e as Error).message || 'The voice could not be saved.',
          }),
        );
      }
    }
    /* With a question open the window stays on the proposals; `appliedCount` adds up. */
    const total = appliedCount + applied;
    dispatchToRun(
      asked
        ? rebaselineActions.approvePaused({ appliedCount: total })
        : rebaselineActions.approveDone({ appliedCount: total }),
    );
    if (applied > 0 || !asked) dispatch(
      notificationsActions.pushToast({
        kind: 'info',
        message:
          applied > 0
            ? `Rebaselined ${applied} character${applied === 1 ? '' : 's'} ${
                keptTheirs || followed
                  ? `in ${writtenBooks.size} book${writtenBooks.size === 1 ? '' : 's'}; ${
                      followed
                        ? 'linked characters in another language follow the new voice'
                        : `books in another language ${allHadOne ? 'kept their own voices' : 'were left as they were'}`
                    }`
                  : 'across the series'
              } — drift will flag affected chapters to regenerate.`
            : 'No characters were rebaselined.',
        dedupeKey: `rebaseline-done:${bookId}`,
      }),
    );
    if (refusedBookTitles.size > 0) {
      dispatch(
        notificationsActions.pushToast({
          kind: 'error',
          message: `Kept consented cloned voices unchanged in: ${[...refusedBookTitles].join(', ')}.`,
          dedupeKey: `rebaseline-refused:${bookId}`,
        }),
      );
    }
    if (failedBookTitles.size > 0) {
      dispatch(
        notificationsActions.pushToast({
          kind: 'error',
          message: `Couldn't update the voice in: ${[...failedBookTitles].join(', ')}.`,
          dedupeKey: `rebaseline-failed:${bookId}`,
        }),
      );
    }
    if (rejectedNames.length > 0) {
      dispatch(
        notificationsActions.pushToast({
          kind: 'error',
          message: `Couldn't change the voice of: ${rejectedNames.join(', ')}.`,
          dedupeKey: `rebaseline-request-failed:${bookId}`,
        }),
      );
    }
    if (unreadableTitles.size > 0) {
      dispatch(
        notificationsActions.pushToast({
          kind: 'error',
          message: `Couldn't read: ${[...unreadableTitles].join(', ')}. ${unreadableTitles.size === 1 ? 'Its' : 'Their'} voices were not changed.`,
          dedupeKey: `rebaseline-unreadable:${bookId}`,
        }),
      );
    }
    runningRef.current = false;
  }

  /* Audition the CURRENT voice for a character (existing sample path). */
  async function playCurrent(character: Character) {
    /* Deliberately NOT preferCurrentBook: true — rebaseline walks a SERIES'
       characters across multiple books, not just the globally-open one;
       preferring the open book's own same-id voice would silently
       substitute the wrong book's voice/sample for a sibling-book character. */
    const matched = cardOf(character, voices, bookId);
    /* bug #1411 code-review follow-up: same book-scoped fallback fix as
       designOne above — this character may be a sibling from another book. */
    const voiceId = matched?.id ?? sampleScopeFor(character, character.sourceBookId ?? bookId);
    const subject: Voice =
      matched ??
      ({
        id: voiceId,
        character: character.name,
        bookId,
        bookTitle: '',
        attributes: character.attributes ?? [],
        usedIn: 0,
        source: 'current',
      } as Voice);
    /* Audition in THIS character's own effective engine, not the book's
       default (#1839) — mirrors cast.tsx's effectiveEngineFor / profile-
       drawer.tsx's currentEngine, and this file's own designOne, which
       already resolves the Qwen design tier through the same mapper. */
    const effectiveEngine = character.ttsEngine ?? engineForModelKey(ttsModelKey);
    try {
      await playSampleWithAutoLoad({
        args: {
          voiceId,
          voice: rowSampleSubject(subject, character, effectiveEngine),
          modelKey: modelKeyForEngineChoice(effectiveEngine, ttsModelKey),
          characterHint: buildCharacterHint(character),
        },
        playback,
      });
    } catch {
      /* The row surfaces nothing extra on a current-voice play failure —
         it's an audition, not a gating step. */
    }
  }

  /* Audition the PROPOSED voice — plays the design preview blob. */
  async function playProposed(previewUrl: string) {
    if (playback.isPlaying && playback.currentUrl === previewUrl) {
      playback.stop();
      return;
    }
    try {
      await playback.play(previewUrl);
    } catch {
      /* no-op */
    }
  }

  const orderedSelected = useMemo(
    () =>
      characters
        .filter((c) => selectedCharacterIds.includes(keyOf(c)))
        .sort((a, b) => (b.lines ?? 0) - (a.lines ?? 0)),
    [characters, selectedCharacterIds],
  );

  const proposalList = useMemo(
    () => Object.values(proposals).sort((a, b) => orderByLineDesc(a.characterId, b.characterId)),
    [proposals, orderByLineDesc],
  );

  /* The ticked rows the server asked about: the next approve is the yes for them. */
  const lastVoiceRows = proposalList.filter(
    (p) => p.include && p.status === 'ready' && p.lastVoice,
  );

  const includedCount = includedProposals({
    status,
    bookId,
    selectedCharacterIds,
    proposals,
    appliedCount,
  }).length;

  const proposeBusy = status === 'proposing';
  const approveBusy = status === 'approving';
  /* Any row still queued or designing — true during the propose run AND while a
     standalone Re-design/Regenerate is in flight. Drives the footer progress +
     keeps Approve disabled until every design has settled. */
  const designing = useMemo(
    () => proposalList.some((p) => p.status === 'pending' || p.status === 'designing'),
    [proposalList],
  );

  return createPortal(
    <>
      <div
        onClick={close}
        className="fixed inset-0 bg-ink/40 z-50 fade-in"
        data-testid="rebaseline-overlay"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Rebaseline the series"
        className="fixed inset-0 z-50 grid place-items-center p-0 sm:p-6 pointer-events-none"
      >
        <div className="bg-white w-full h-full sm:h-auto sm:rounded-3xl shadow-float sm:max-w-2xl pointer-events-auto fade-in overflow-hidden sm:max-h-[90vh] flex flex-col">
          <div className="px-6 py-4 border-b border-ink/10 flex items-center gap-3">
            <span className="w-10 h-10 rounded-full bg-magenta/10 grid place-items-center text-magenta shrink-0">
              <IconSparkle className="w-5 h-5" />
            </span>
            <div className="flex-1 min-w-0">
              <p className="text-[10px] uppercase tracking-widest text-ink/60 font-semibold">
                Rebaseline the series
              </p>
              <h3 className="text-base font-bold text-ink leading-tight">
                Move the principal cast onto bespoke Qwen voices
              </h3>
            </div>
            <button
              onClick={close}
              aria-label="Close"
              className="p-2 rounded-full hover:bg-ink/5 text-ink/60 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 grid place-items-center"
            >
              <IconClose className="w-4 h-4" />
            </button>
          </div>

          <div className="p-6 overflow-y-auto scrollbar-thin flex-1">
            {loadingCast ? (
              <div
                className="grid place-items-center py-16 text-center"
                data-testid="rebaseline-loading"
              >
                <IconSpinner className="w-6 h-6 text-magenta mb-3" />
                <p className="text-sm text-ink/60">Loading the series’ cast…</p>
              </div>
            ) : foreignError ? (
              <p className="text-sm text-red-600 py-8 text-center" role="alert">
                {foreignError}
              </p>
            ) : status === 'setup' ? (
              <SetupStep
                notice={
                  seriesCastFailed
                    ? SERIES_CAST_FAILED_NOTICE
                    : unreadableBooksNotice(unreadableBooks)
                }
                candidates={characters.filter((c) => !isNarrator(c))}
                narrators={characters.filter(isNarrator)}
                selectedIds={selectedCharacterIds}
                lineCountById={lineCountById}
                onToggle={(id) => dispatch(rebaselineActions.toggleSelected(id))}
              />
            ) : (
              <ProposeStep
                proposals={proposalList}
                ttsModelKey={ttsModelKey}
                charById={charById}
                proposedRows={proposedRows}
                bookTitleOf={namesakeBooks(characters)}
                cardOf={(c) => cardOf(c, voices, bookId)}
                playbackUrl={playback.currentUrl}
                playbackPlaying={playback.isPlaying}
                onPlayCurrent={playCurrent}
                onPlayProposed={playProposed}
                onPersonaChange={(characterId, persona) =>
                  dispatch(rebaselineActions.setProposalPersona({ characterId, persona }))
                }
                onRegenerate={(characterId) => enqueueDesign(characterId, '')}
                onRedesign={(characterId, persona) => {
                  if (persona.trim()) enqueueDesign(characterId, persona.trim());
                }}
                onToggleInclude={toggleInclude}
                done={status === 'done'}
                mixedLanguages={mixedLanguages}
                languageOf={languageOf}
              />
            )}
          </div>

          {status === 'proposed' && lastVoiceRows.length > 0 && (
            <div
              data-testid="rebaseline-last-voice"
              role="alert"
              className="px-6 py-3 border-t border-ink/10 text-sm font-medium text-ink break-words"
            >
              {lastVoiceRows.map((p) => (
                <p key={p.characterId}>
                  {lastVoiceRows.length > 1 && `${charById.get(p.characterId)?.name}: `}
                  {lastVoiceQuestion(p.lastVoice!)}
                </p>
              ))}
            </div>
          )}

          <div className="px-6 py-4 border-t border-ink/10 flex items-center gap-3 flex-wrap">
            {status === 'setup' && (
              <>
                <span className="text-xs text-ink/60">
                  {selectedCharacterIds.length} character
                  {selectedCharacterIds.length === 1 ? '' : 's'} selected
                </span>
                <button
                  onClick={() => void runPropose()}
                  disabled={orderedSelected.length === 0}
                  data-testid="rebaseline-propose"
                  className="ml-auto inline-flex items-center gap-2 px-4 py-2 rounded-full bg-ink text-canvas text-sm font-semibold hover:bg-ink-soft disabled:opacity-40 disabled:cursor-not-allowed min-h-[44px] fine-pointer:min-h-0"
                >
                  <IconSparkle className="w-4 h-4" /> Propose voices
                </button>
              </>
            )}
            {(status === 'proposing' || status === 'proposed') && (
              <>
                <span
                  data-testid="rebaseline-progress"
                  className="text-xs text-ink/60 inline-flex items-center gap-1.5"
                >
                  {proposeBusy || designing ? (
                    <>
                      <IconSpinner className="w-3.5 h-3.5" />
                      Designing voices… (
                      {
                        proposalList.filter(
                          (p) => p.status !== 'pending' && p.status !== 'designing',
                        ).length
                      }{' '}
                      of {proposalList.length})
                    </>
                  ) : (
                    `${includedCount} of ${proposalList.length} included`
                  )}
                </span>
                <button
                  onClick={close}
                  className="ml-auto px-4 py-2 rounded-full border border-ink/10 bg-white text-sm font-medium text-ink/70 hover:text-ink min-h-[44px] fine-pointer:min-h-0"
                >
                  Cancel
                </button>
                <button
                  onClick={() => void runApprove()}
                  disabled={proposeBusy || designing || includedCount === 0}
                  data-testid="rebaseline-approve"
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-magenta text-canvas text-sm font-semibold hover:bg-magenta/90 disabled:opacity-40 disabled:cursor-not-allowed min-h-[44px] fine-pointer:min-h-0"
                >
                  {approveBusy ? (
                    <IconSpinner className="w-4 h-4" />
                  ) : (
                    <IconCheck className="w-4 h-4" />
                  )}
                  {lastVoiceRows.length > 0 ? 'Change anyway' : 'Approve transfer'}
                </button>
              </>
            )}
            {(status === 'approving' || status === 'done') && (
              <>
                <span className="text-xs text-ink/60">
                  {status === 'approving'
                    ? 'Writing series overrides…'
                    : `Rebaselined ${appliedCount} character${appliedCount === 1 ? '' : 's'}.`}
                </span>
                <button
                  onClick={close}
                  disabled={status === 'approving'}
                  data-testid="rebaseline-done"
                  className="ml-auto px-4 py-2 rounded-full bg-ink text-canvas text-sm font-semibold hover:bg-ink-soft disabled:opacity-40 min-h-[44px] fine-pointer:min-h-0"
                >
                  Done
                </button>
              </>
            )}
          </div>
        </div>
      </div>
      {designGuardModal}
    </>,
    document.body,
  );
}

function SetupStep({
  notice,
  candidates,
  narrators,
  selectedIds,
  lineCountById,
  onToggle,
}: {
  notice: string | null;
  candidates: Character[];
  narrators: Character[];
  selectedIds: string[];
  lineCountById: Record<string, number>;
  onToggle: (id: string) => void;
}): JSX.Element {
  const sorted = [...candidates].sort(
    (a, b) => (lineCountById[keyOf(b)] ?? 0) - (lineCountById[keyOf(a)] ?? 0),
  );
  const bookTitleOf = namesakeBooks([...candidates, ...narrators]);
  return (
    <div className="space-y-4">
      <p className="text-sm text-ink/70 leading-relaxed">
        Every speaking character across the whole series is listed here; the principal cast (those
        who carry ~80% of the series' dialogue) is pre-selected. Each selected character gets a
        bespoke Qwen voice designed from a persona. The narrator stays on its Kokoro preset by
        default.
      </p>
      {notice && (
        <p
          role="status"
          data-testid="rebaseline-notice"
          className="px-4 py-3 rounded-2xl border border-amber-200 bg-amber-50/70 text-xs text-amber-800 leading-relaxed break-words"
        >
          {notice}
        </p>
      )}
      <ul className="space-y-2">
        {sorted.map((c) => (
          <CharacterToggleRow
            key={keyOf(c)}
            character={c}
            bookTitle={bookTitleOf(c)}
            lines={lineCountById[keyOf(c)] ?? 0}
            checked={selectedIds.includes(keyOf(c))}
            onToggle={() => onToggle(keyOf(c))}
          />
        ))}
        {narrators.map((c) => (
          <CharacterToggleRow
            key={keyOf(c)}
            character={c}
            bookTitle={bookTitleOf(c)}
            lines={lineCountById[keyOf(c)] ?? 0}
            checked={selectedIds.includes(keyOf(c))}
            onToggle={() => onToggle(keyOf(c))}
            isNarrator
          />
        ))}
      </ul>
    </div>
  );
}

function CharacterToggleRow({
  character,
  bookTitle,
  lines,
  checked,
  onToggle,
  isNarrator: narratorRow,
}: {
  character: Character;
  bookTitle?: string;
  lines: number;
  checked: boolean;
  onToggle: () => void;
  isNarrator?: boolean;
}): JSX.Element {
  return (
    <li>
      <label
        className="flex items-center gap-3 p-3 rounded-2xl border border-ink/10 bg-white hover:bg-ink/2 cursor-pointer min-h-[44px]"
        data-testid={`rebaseline-row-${keyOf(character)}`}
      >
        <Checkbox
          checked={checked}
          onChange={onToggle}
          aria-label={`Rebaseline ${character.name}`}
        />
        <Avatar name={character.name} color={character.color as CharColor} size={32} />
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-ink truncate">
            {character.name}
            {narratorRow && (
              <span className="ml-2 text-[10px] uppercase tracking-wider text-ink/60 font-semibold">
                Narrator
              </span>
            )}
          </p>
          <p className={`text-xs text-ink/60 ${bookTitle ? 'break-words' : 'truncate'}`}>
            {bookTitle ? [character.role, bookTitle].filter(Boolean).join(' · ') : character.role}
          </p>
        </div>
        <span className="text-xs text-ink/60 tabular-nums shrink-0">
          {lines} line{lines === 1 ? '' : 's'}
        </span>
      </label>
    </li>
  );
}

function ProposeStep({
  proposals,
  charById,
  proposedRows,
  bookTitleOf,
  cardOf,
  ttsModelKey,
  playbackUrl,
  playbackPlaying,
  onPlayCurrent,
  onPlayProposed,
  onPersonaChange,
  onRegenerate,
  onRedesign,
  onToggleInclude,
  done,
  mixedLanguages,
  languageOf,
}: {
  proposals: Proposal[];
  charById: Map<string, Character>;
  /** The rows as they were at Propose: who else a row changes is read from them. */
  proposedRows: Map<string, Character>;
  bookTitleOf: (c: Character) => string | undefined;
  cardOf: (c: Character) => Voice | undefined;
  ttsModelKey: TtsModelKey;
  playbackUrl: string | null;
  playbackPlaying: boolean;
  onPlayCurrent: (c: Character) => void;
  onPlayProposed: (previewUrl: string) => void;
  onPersonaChange: (characterId: string, persona: string) => void;
  onRegenerate: (characterId: string) => void;
  onRedesign: (characterId: string, persona: string) => void;
  onToggleInclude: (characterId: string) => void;
  done: boolean;
  /** #7053 - the series has books of more than one language. */
  mixedLanguages: boolean;
  languageOf: (c: Character) => string | undefined;
}): JSX.Element {
  return (
    <div className="space-y-3">
      <p className="text-sm text-ink/70 leading-relaxed">
        Review each character's current voice against the proposed bespoke Qwen voice. Edit a
        persona and regenerate, or untick a row to leave it unchanged. Approving writes the new
        voices across the series
        {mixedLanguages ? '; a designed voice stays in books of its own language' : ''} — drift
        will flag the affected chapters.
      </p>
      {proposals.map((p) => {
        const character = charById.get(p.characterId);
        if (!character) return null;
        const bookTitle = bookTitleOf(character);
        const label = bookTitle ? `${character.name}, ${bookTitle}` : character.name;
        const projectEngine = engineForModelKey(ttsModelKey);
        const home = homeRowOf(character);
        /* #6259 — the row speaks its own voice, not its card's. #6604 — nor another book's. */
        const currentVoiceName =
          resolveDisplayTtsVoice(home, cardOf(home), projectEngine).name ||
          `None in ${inBookOf(home)}`;
        const proposedPlaying = playbackPlaying && !!p.previewUrl && playbackUrl === p.previewUrl;
        /* #6604 — said only of the carried voice, not of one designed since. */
        const offersCarried =
          p.status === 'ready' && p.proposedVoiceId === character.overrideTtsVoices?.qwen?.name;
        const members = character.members ?? [character];
        /* #6792 — the members of a row can have other names than it, two of them in one book. */
        const ofOther = (m: Character) => (m.name === character.name ? '' : ` of ${m.name}`);
        const voiceFrom =
          offersCarried && qwenVoiceName(home) !== p.proposedVoiceId
            ? members.find((m) => qwenVoiceName(m) === p.proposedVoiceId)
            : undefined;
        /* #7053 - the books the save leaves alone are not named. */
        const languages = approvedFor(character, p.proposedVoiceId, languageOf);
        const written = members.filter((m) => inLanguages(languageOf(m), languages));
        const everyBook =
          written.length < members.length ? 'every book of its language' : 'all of them';
        const replaced =
          p.status === 'ready'
            ? written.flatMap((m) => {
                const name = hasClone(m) ? undefined : chosenVoice(m, projectEngine);
                return name && name !== p.proposedVoiceId ? [`${name}${ofOther(m)} in ${inBookOf(m)}`] : [];
              })
            : [];
        /* #7100 - one of another name is named too: her book alone would not say who. */
        const followerNames =
          p.status === 'ready'
            ? [
                ...new Set(
                  followersOf(character, p, proposedRows, proposals, charById, languageOf).map((c) =>
                    c.name === character.name ? inBookOf(c) : `${c.name} in ${inBookOf(c)}`,
                  ),
                ),
              ]
            : [];
        const cloneRow = members.find(hasClone);
        const noOffer = !!character.clonedNoneHere || !!character.linkedVoiceOnly;
        const proposedName = (!(noOffer && p.status === 'unchanged') && p.proposedVoiceId) || '';
        const proposedRow = proposedRows.get(p.characterId);
        const tied = !done && changesOthers(proposedRow);
        /* A kept row that changes others is ticked to allow its Re-design. */
        const canBeTicked = !done && p.status !== 'failed' && (p.status !== 'unchanged' || tied);
        const others = (cs: Character[]) => listed(cs.map((c) => `${c.name} in ${inBookOf(c)}`));
        return (
          <article
            key={p.characterId}
            data-testid={`rebaseline-proposal-${p.characterId}`}
            className={`p-4 rounded-2xl border bg-white ${
              p.status === 'failed' ? 'border-red-300' : 'border-ink/10'
            }`}
          >
            <div className="flex items-start gap-3">
              {canBeTicked && (
                <Checkbox
                  className="mt-1"
                  checked={p.include}
                  onChange={() => onToggleInclude(p.characterId)}
                  aria-label={`Include ${label}`}
                  data-testid={`rebaseline-include-${p.characterId}`}
                />
              )}
              <Avatar name={character.name} color={character.color as CharColor} size={36} />
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap mb-2">
                  <h4 className="text-sm font-bold text-ink">{character.name}</h4>
                  {bookTitle && (
                    <span className="text-xs text-ink/60 break-words min-w-0">{bookTitle}</span>
                  )}
                  {p.status === 'held' && (
                    <span className="text-[11px] text-ink/60">Not designed yet</span>
                  )}
                  {p.status === 'pending' && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-ink/60">
                      <IconSpinner className="w-3 h-3" /> Queued…
                    </span>
                  )}
                  {p.status === 'designing' && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-magenta">
                      <IconSpinner className="w-3 h-3" /> Designing…
                    </span>
                  )}
                  {p.status === 'ready' && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700">
                      <IconCheck className="w-3 h-3" /> Ready
                    </span>
                  )}
                  {p.status === 'unchanged' && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-ink/60">
                      <IconCheck className="w-3 h-3" />{' '}
                      {noOffer
                        ? 'No voice to offer'
                        : character.keepsClone && home.ttsEngine !== 'qwen'
                          ? 'Cloned voice — kept'
                          : 'Already on Qwen — kept'}
                    </span>
                  )}
                  {p.status === 'applied' && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 font-semibold">
                      <IconCheck className="w-3 h-3" /> Applied
                    </span>
                  )}
                  {p.status === 'failed' && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-red-600">
                      <IconAlertTri className="w-3 h-3" /> Failed
                    </span>
                  )}
                </div>

                {/* current vs proposed, side-by-side per row */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="rounded-xl border border-ink/10 bg-canvas/50 p-3">
                    <p className="text-[10px] uppercase tracking-wider font-semibold text-ink/60 mb-1">
                      Current voice
                    </p>
                    <p className="text-xs text-ink/70 truncate" title={currentVoiceName}>
                      {currentVoiceName}
                    </p>
                    <button
                      type="button"
                      onClick={() => onPlayCurrent(home)}
                      data-testid={`rebaseline-play-current-${p.characterId}`}
                      className="mt-2 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-ink/6 text-ink/70 hover:text-ink text-[11px] font-medium min-h-[32px]"
                    >
                      <IconPlay className="w-3 h-3" /> Audition
                    </button>
                  </div>
                  <div className="rounded-xl border border-magenta/20 bg-magenta/4 p-3">
                    <p className="text-[10px] uppercase tracking-wider font-semibold text-magenta/70 mb-1">
                      Proposed (Qwen)
                    </p>
                    {p.status === 'designing' ? (
                      <p className="text-xs text-magenta inline-flex items-center gap-1.5">
                        <IconSpinner className="w-3 h-3" /> Designing voice…
                      </p>
                    ) : p.status === 'pending' ? (
                      <p className="text-xs text-ink/60 inline-flex items-center gap-1.5">
                        <IconSpinner className="w-3 h-3" /> Queued…
                      </p>
                    ) : (
                      <p className="text-xs text-ink/70 truncate" title={proposedName}>
                        {proposedName || '—'}
                      </p>
                    )}
                    {p.status === 'unchanged' && noOffer && (
                      <p
                        data-testid={`rebaseline-no-offer-${p.characterId}`}
                        className="mt-1 text-[11px] text-ink/70 leading-relaxed break-words"
                      >
                        {character.clonedNoneHere && cloneRow
                          ? `This character has a cloned voice in ${inBookOf(cloneRow)}. Re-voicing does not copy a cloned voice to other books.`
                          : character.linkedOtherLanguage
                            ? "This character's voice comes through a link to a book in another language, so it can't be used for this one."
                            : "This character's voice comes through a link to a book that is not listed here, so it can't be used for the series."}
                      </p>
                    )}
                    {voiceFrom && (
                      <p
                        data-testid={`rebaseline-voice-from-${p.characterId}`}
                        className="mt-1 text-[11px] text-ink/70 leading-relaxed break-words"
                      >
                        This is the voice{ofOther(voiceFrom)} from {inBookOf(voiceFrom)}.
                      </p>
                    )}
                    {offersCarried && character.someWithoutVoice && (
                      <p
                        data-testid={`rebaseline-fill-in-${p.characterId}`}
                        className="mt-1 text-[11px] text-ink/70 leading-relaxed break-words"
                      >
                        Not every book has this voice yet. Approve to use it in {everyBook}.
                      </p>
                    )}
                    {offersCarried && character.voicesDifferNoneHere && (
                      <p
                        data-testid={`rebaseline-differs-${p.characterId}`}
                        className="mt-1 text-[11px] text-ink/70 leading-relaxed break-words"
                      >
                        The books have different voices for this character
                        {chosenVoice(home, projectEngine) ? '' : `, and ${inBookOf(home)} has none`}.
                        Approve to use this one in {everyBook}.
                      </p>
                    )}
                    {replaced.length > 0 && (
                      <p
                        data-testid={`rebaseline-replaces-${p.characterId}`}
                        className="mt-1 text-[11px] text-ink/70 leading-relaxed break-words"
                      >
                        Approve replaces {listed([...new Set(replaced)])}.
                      </p>
                    )}
                    {followerNames.length > 0 && (
                      <p
                        data-testid={`rebaseline-follows-${p.characterId}`}
                        className="mt-1 text-[11px] text-ink/70 leading-relaxed break-words"
                      >
                        Through {followerNames.length === 1 ? 'its link' : 'their links'},{' '}
                        {listed(followerNames)} will play the new voice too.
                      </p>
                    )}
                    {p.status === 'ready' && cloneRow && (
                      <p className="mt-1 text-[11px] text-ink/70 leading-relaxed break-words">
                        The cloned voice in {inBookOf(cloneRow)} stays as it is.
                      </p>
                    )}
                    {tied && p.status !== 'applied' && proposedRow?.designReaches && (
                      <p
                        data-testid={`rebaseline-design-changes-${p.characterId}`}
                        className="mt-1 text-[11px] text-ink/70 leading-relaxed break-words"
                      >
                        A new design already changes the voice of {others(proposedRow.designReaches)},
                        before you approve.
                      </p>
                    )}
                    {tied && p.status !== 'applied' && proposedRow?.alsoReaches && (
                      <p
                        data-testid={`rebaseline-also-${p.characterId}`}
                        className="mt-1 text-[11px] text-ink/70 leading-relaxed break-words"
                      >
                        Approve also changes the voice of {others(proposedRow.alsoReaches)}.
                      </p>
                    )}
                    {tied && p.status !== 'applied' && !p.include && (
                      <p
                        data-testid={`rebaseline-tick-first-${p.characterId}`}
                        className="mt-1 text-[11px] text-ink/70 leading-relaxed break-words"
                      >
                        Tick the row to design a new voice.
                      </p>
                    )}
                    <button
                      type="button"
                      onClick={() => p.previewUrl && onPlayProposed(p.previewUrl)}
                      disabled={!p.previewUrl}
                      data-testid={`rebaseline-play-proposed-${p.characterId}`}
                      className="mt-2 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-magenta/10 text-magenta hover:bg-magenta/20 text-[11px] font-medium disabled:opacity-40 min-h-[32px]"
                    >
                      {proposedPlaying ? (
                        <IconPause className="w-3 h-3" />
                      ) : (
                        <IconPlay className="w-3 h-3" />
                      )}
                      {proposedPlaying ? 'Stop' : 'Audition'}
                    </button>
                  </div>
                </div>

                {/* editable persona + regenerate */}
                {!done && (
                  <div className="mt-3">
                    <div className="flex items-center justify-between mb-1">
                      <label
                        className="text-[11px] text-ink/60 font-medium"
                        htmlFor={`rebaseline-persona-${p.characterId}`}
                      >
                        Voice persona
                      </label>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onRedesign(p.characterId, p.persona)}
                          disabled={
                            p.status === 'designing' ||
                            p.status === 'pending' ||
                            (tied && !p.include) ||
                            p.persona.trim().length === 0
                          }
                          data-testid={`rebaseline-redesign-${p.characterId}`}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-semibold bg-ink/6 text-ink/70 hover:text-ink disabled:opacity-40 disabled:cursor-wait min-h-[32px]"
                        >
                          <IconSparkle className="w-3 h-3" /> Re-design
                        </button>
                        <button
                          type="button"
                          onClick={() => onRegenerate(p.characterId)}
                          disabled={
                            p.status === 'designing' ||
                            p.status === 'pending' ||
                            (tied && !p.include)
                          }
                          data-testid={`rebaseline-regenerate-${p.characterId}`}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-semibold bg-peach/15 text-magenta hover:bg-peach/25 disabled:opacity-40 disabled:cursor-wait min-h-[32px]"
                        >
                          <IconRefresh className="w-3 h-3" /> Regenerate
                        </button>
                      </div>
                    </div>
                    <textarea
                      id={`rebaseline-persona-${p.characterId}`}
                      aria-label={`Voice persona for ${label}`}
                      data-testid={`rebaseline-persona-${p.characterId}`}
                      value={p.persona}
                      onChange={(e) => onPersonaChange(p.characterId, e.target.value)}
                      rows={2}
                      className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30 resize-y"
                    />
                  </div>
                )}

                {p.error && (
                  <p className="mt-2 text-[11px] text-red-600/90" role="alert">
                    ⚠ {p.error}
                  </p>
                )}
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );
}

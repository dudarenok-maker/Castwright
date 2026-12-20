/* Export audiobook modal — entry point for sideloading a finished book
   onto a phone (PocketBook Reader, Smart AudioBook Player, etc.) or
   shovelling it into a synced folder.

   Two tabs:
   - "Download to phone": shows the server's LAN URL + a QR code so the
     user can scan it from their Android phone's camera, hit the link in
     Chrome, and let the browser save the audiobook into Downloads/.
     Tap → Open with → PocketBook Reader.
   - "Save to sync folder": writes the finished archive into a user-
     configured directory (typically OneDrive / Syncthing). The path
     field is bound to userSettings.exportSyncFolder.

   Phase A ships `mp3-zip` only. The submit button kicks off
   `createBookExport` and dispatches `exportStarted`; the store-level
   `exportPollMiddleware` then drives the job to completion. The modal is
   a pure view of the `exports` slice, rendering progress via the shared
   `ExportQueueRow`. On 409 `export_incomplete` we surface the
   missing-chapter slug list with a "Re-open Generate view" CTA. */

import QRCode from 'qrcode';
import { useEffect, useId, useRef, useState } from 'react';
import { IconClose, IconDownload, IconExternal } from '../lib/icons';
import { ExportQueueRow } from '../components/export-queue-row';
import { bookExportJobToQueueItem } from '../lib/export-queue-adapter';
import { api, ExportIncompleteError, type SyncFolderProbeResult } from '../lib/api';
import { useAppDispatch, useAppSelector } from '../store';
import { exportsActions } from '../store/exports-slice';
import { refreshExport } from '../store/exports-middleware';
import { saveAccountSettings } from '../store/account-slice';
import { notificationsActions } from '../store/notifications-slice';
import type { BookExportJob, BookExportRequest } from '../lib/types';

interface Props {
  open: boolean;
  bookId: string;
  /** Optional starting tab — the PocketBook ListenerApp tile opens the
      modal pre-set to the download path since that's the primary
      sideload story on Android. */
  initialTab?: TabId;
  /** Optional per-app specialisation. When `appHint` is set, the modal
      collapses to that app's single supported shape — the format and
      destination toggles are hidden and the submit button copy adapts.
      The generic header pill + non-app-specific entry points pass
      `prefill={undefined}` to keep the full UX. */
  prefill?: ExportPrefill;
  /** #3507 — ids of the book's skipped no-text chapters. When a 409 names only
      these, generating can't fix it, so the banner says there is no narratable
      text instead. */
  noTextChapterIds?: number[];
  onClose: () => void;
}

export interface ExportPrefill {
  format?: FormatId;
  destination?: TabId;
  /** Per-app key. When the key matches a `TILE_HINTS` entry the modal
      collapses to that tile's single supported shape (format +
      destination forced, toggles hidden, header + submit + body copy
      specialised). Unknown keys fall back to the generic two-tab UX
      with `format` / `destination` still applied as defaults. */
  appHint?: TileHintKey | string;
}

type TabId = 'download' | 'sync-folder';
/* Plan 72 widens the union with `aac-m4a-zip` and `opus-ogg-zip` — the
   codec-zip companions to `mp3-zip`. They require the book's
   `audioFormat` to match (server-side gate); the picker just dispatches
   the format and surfaces the same missing-chapter banner if the book
   was generated with a different codec. */
type FormatId = 'm4b' | 'mp3-zip' | 'mp3-folder' | 'aac-m4a-zip' | 'opus-ogg-zip' | 'captions';
type TileHintKey = 'voice' | 'smart_audiobook' | 'bookplayer' | 'audiobookshelf';

/* Per-tile specialisation. Adding a new live tile is one entry here +
   the corresponding handler wire-up in `src/views/listen.tsx`. The
   modal then renders the tile-collapsed UX without any new branching.
   The `format`/`destination` fields are the contract the route
   accepts; if the user picks a different export shape the toggles
   surface via the generic two-tab UX (no TILE_HINTS entry).

   Plan 33 (B Voice) seeded this pattern; plan 34 B2-B4 fills in the
   folder-format trio. */
interface TileHint {
  format: FormatId;
  destination: TabId;
  headerTitle: string;
  submitLabel: string;
  footerNote: string;
  bodyIntro: string;
  folderInputLabel: string;
  /** Caption shown above the input when a sync folder is already
      configured. Receives the saved path so the copy can name it. */
  savedCaption: (savedPath: string) => string;
  /** fs-54 — when set, TileBody renders a small format toggle (mp3-folder
      vs m4b today) instead of collapsing to the single fixed `format`
      above. Currently only the Audiobookshelf tile uses this — every
      other tile keeps its one fixed shape. */
  formatOptions?: Array<{ id: FormatId; label: string }>;
}

const TILE_HINTS: Record<TileHintKey, TileHint> = {
  voice: {
    format: 'm4b',
    destination: 'sync-folder',
    headerTitle: 'Send to Voice library',
    submitLabel: 'Export to Voice library',
    footerNote:
      'Voice on the device picks up the new .m4b once your sync folder finishes pushing it.',
    bodyIntro:
      'Voice scans a folder on your Android device for new audiobooks. Point this at the same folder your sync app (Syncthing, OneDrive, Google Drive desktop) keeps mirrored to the phone — your M4B lands there and Voice picks it up on its next library scan.',
    folderInputLabel: 'Voice library folder',
    savedCaption: (saved) => `Saves to your Voice library at ${saved}.`,
  },
  smart_audiobook: {
    format: 'mp3-folder',
    destination: 'sync-folder',
    headerTitle: 'Send to Smart AudioBook Player',
    submitLabel: 'Export to Smart AudioBook Player',
    footerNote:
      'Smart AudioBook Player scans its books folder on the device — the new book appears after your sync app finishes pushing it.',
    bodyIntro:
      'Smart AudioBook Player reads a folder per book from a configurable books directory on your Android device. Point this at the same folder your sync app mirrors there — the per-chapter MP3s arrive tagged with title, author, and cover art (when one is set).',
    folderInputLabel: 'Smart AudioBook Player books folder',
    savedCaption: (saved) => `Saves to your Smart AudioBook Player books folder at ${saved}.`,
  },
  bookplayer: {
    /* Reserved for B3 — wired here so the type stays exhaustive and the
       handler in listen.tsx can be added in a one-line follow-up. */
    format: 'mp3-folder',
    destination: 'sync-folder',
    headerTitle: 'Send to BookPlayer',
    submitLabel: 'Export for BookPlayer',
    footerNote:
      'AirDrop the folder from Finder to your iPhone, then open with BookPlayer. The Files import preserves the chapter order.',
    bodyIntro:
      'BookPlayer reads a folder per book on iOS via the Files app. Point this at a folder on your Mac that you can AirDrop from — the per-chapter MP3s arrive with tags and cover art ready to import.',
    folderInputLabel: 'BookPlayer staging folder',
    savedCaption: (saved) => `Stages BookPlayer-ready folders at ${saved}.`,
  },
  audiobookshelf: {
    format: 'mp3-folder',
    destination: 'sync-folder',
    headerTitle: 'Send to Audiobookshelf',
    submitLabel: 'Export to Audiobookshelf library',
    footerNote:
      'Audiobookshelf rescans its library on a schedule — the new book appears after the next scan once your sync finishes pushing it.',
    bodyIntro:
      "Audiobookshelf scans a configured library root on the server and treats each subfolder as one book. Point this at the same folder your sync app mirrors to the server's library path. Pick M4B for one chaptered file, or MP3 folder for per-chapter files with a metadata.json Audiobookshelf reads directly — either way, chapters, cover, and series arrive tagged and ready.",
    folderInputLabel: 'Audiobookshelf library folder',
    savedCaption: (saved) => `Saves to your Audiobookshelf library at ${saved}.`,
    formatOptions: [
      { id: 'mp3-folder', label: 'MP3 folder' },
      { id: 'm4b', label: 'M4B' },
    ],
  },
};

function tileHintFor(appHint: string | undefined): TileHint | null {
  if (!appHint) return null;
  return (TILE_HINTS as Record<string, TileHint | undefined>)[appHint] ?? null;
}

export function ExportAudiobookModal({
  open,
  bookId,
  initialTab = 'download',
  prefill,
  noTextChapterIds,
  onClose,
}: Props) {
  const dispatch = useAppDispatch();
  const lanUrls = useAppSelector((s) => s.exports.lanUrls);
  const account = useAppSelector((s) => s.account);
  /* prefill (when set) overrides the initialTab/default-format on open
     and on each open-toggle reset. Tile callers (Voice, Smart AudioBook
     Player, BookPlayer, Audiobookshelf, …) pass `appHint` so the modal
     can drop the format/destination toggles and surface tile-specific
     header/body/submit/footer copy from `TILE_HINTS`. */
  const tileHint = tileHintFor(prefill?.appHint);
  const titleId = useId();
  const [tab, setTab] = useState<TabId>(prefill?.destination ?? initialTab);
  const [format, setFormat] = useState<FormatId>(prefill?.format ?? 'm4b');
  const [captionFileFormat, setCaptionFileFormat] = useState<'srt' | 'vtt'>('srt');
  const [captionGranularity, setCaptionGranularity] = useState<'line' | 'sentence' | 'word'>(
    'sentence',
  );
  const [captionScope, setCaptionScope] = useState<'whole-book' | 'per-chapter'>('whole-book');
  const [whisperAvailable, setWhisperAvailable] = useState(true);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [missing, setMissing] = useState<string[] | null>(null);
  /* Missing slugs lead with the zero-padded chapter id. */
  const missingAllNoText =
    !!missing &&
    missing.length > 0 &&
    missing.every((slug) => noTextChapterIds?.includes(Number.parseInt(slug, 10)));
  const [submitting, setSubmitting] = useState(false);
  const [syncFolderDraft, setSyncFolderDraft] = useState(account.exportSyncFolder ?? '');
  const [syncFolderSaving, setSyncFolderSaving] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  /* Hydrate LAN URLs once when the modal opens — they don't change without
     a server restart, so we keep the value cached on the slice. */
  useEffect(() => {
    if (!open) return;
    if (lanUrls.length > 0) return;
    let cancelled = false;
    api
      .getExportLanUrls()
      .then((info) => {
        if (!cancelled) dispatch(exportsActions.lanUrlsHydrated(info));
      })
      .catch(() => {
        /* swallow — modal still renders, just without a URL */
      });
    return () => {
      cancelled = true;
    };
  }, [open, lanUrls.length, dispatch]);

  /* fs-52 — hydrate whether the sidecar's Whisper package is installed so
     the Captions "Word" granularity option can be disabled when it isn't.
     Re-probed each time the modal opens (cheap health check, no caching
     needed like the LAN URLs above). If Word was already selected and the
     probe resolves unavailable, reset the selection in the SAME state
     update (not a second effect keyed off whisperAvailable) — two effects
     would commit in separate renders, leaving a real intermediate frame
     where the Word pill is already disabled but captionGranularity is
     still 'word', which handleSubmit reads with no re-validation. Setting
     both together lets React batch them into one commit, so no such frame
     ever exists. */
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api
      .getSidecarHealth()
      .then((h) => {
        if (cancelled) return;
        const available = h.whisperPackageInstalled !== false;
        setWhisperAvailable(available);
        if (!available) {
          setCaptionGranularity((g) => (g === 'word' ? 'sentence' : g));
        }
      })
      .catch(() => {
        /* swallow — Word stays enabled optimistically if the probe fails */
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  /* Reset transient UI state on close so the next open is a clean slate.
     Prefill (when set) overrides the per-open defaults — so the Voice tile
     reopening the modal lands on M4B + sync-folder regardless of what the
     previous open left selected.

     Gated on the open FALSE→TRUE transition (via wasOpenRef), not merely
     "open is currently true" — this effect's own deps include
     account.exportSyncFolder (so syncFolderDraft picks up the latest saved
     path on open), but that same value changes mid-open whenever the user
     saves the sync-folder path from inside this modal (handleSaveSyncFolder
     dispatches saveAccountSettings). Without the transition gate, that save
     re-fires the whole reset block — including setFormat — silently
     reverting a format toggle the user had just changed (fs-54 bug). */
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setTab(prefill?.destination ?? initialTab);
      setFormat(prefill?.format ?? 'm4b');
      setActiveJobId(null);
      setMissing(null);
      setSubmitting(false);
      setSyncFolderDraft(account.exportSyncFolder ?? '');
    }
    wasOpenRef.current = open;
  }, [open, initialTab, prefill?.destination, prefill?.format, account.exportSyncFolder]);

  /* QR render of the first LAN URL. Stays null until both the URL and
     the tab agree it's worth drawing. */
  useEffect(() => {
    const url = lanUrls[0];
    if (!open || tab !== 'download' || !url) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(url, { margin: 1, scale: 6 })
      .then((dataUrl) => {
        if (!cancelled) setQrDataUrl(dataUrl);
      })
      .catch(() => {
        /* fall back to text URL */
      });
    return () => {
      cancelled = true;
    };
  }, [open, tab, lanUrls]);

  /* Hook must run on every render — keep it above the early return. */
  const activeJob: BookExportJob | undefined = useAppSelector((s) =>
    activeJobId ? (s.exports.byBookId[bookId] ?? []).find((j) => j.id === activeJobId) : undefined,
  );

  /* A job in flight: Cancel shows and Submit is disabled as "Exporting…" (#5971). */
  const running =
    !!activeJob && (activeJob.status === 'in_progress' || activeJob.status === 'queued');

  if (!open) return null;

  /* #5971 — Cancel's slot is reserved from the first render and the primary has
     a fixed width (narrower below sm so the group fits a phone), so the
     controls keep their places along the footer row when a job starts or
     settles; the row itself can move vertically when the job row appears
     and labels wrap inside the primary. The invariant is that what sits
     under the cursor never changes role. */
  const primaryBox = ' w-[7.75rem] sm:w-48 shrink-0 min-h-[44px] fine-pointer:min-h-0';

  /* `retryBody` is a failed job's own request (see handleRetry); without it the
     body comes from the picker's live state. */
  const handleSubmit = async (retryBody?: BookExportRequest) => {
    setMissing(null);
    setSubmitting(true);
    try {
      const body: BookExportRequest = retryBody ?? {
        format,
        destination: tab === 'sync-folder' ? 'sync-folder' : 'download',
        ...(format === 'captions'
          ? {
              captionFileFormat,
              captionGranularity,
              captionScope,
            }
          : {}),
      };
      const job = await api.createBookExport(bookId, body);
      dispatch(exportsActions.exportStarted(job));
      setActiveJobId(job.id);
    } catch (e) {
      if (e instanceof ExportIncompleteError) {
        /* 409 — the server is missing a chapter file. Keep the
           in-modal missing-chapters list so the user has a direct
           "regenerate this" path; toasting + closing the modal would
           lose the per-chapter affordance. */
        setMissing(e.missing);
      } else {
        /* Everything else (5xx, network, malformed response) is not
           a missing-chapter problem — funnelling it into the missing
           list rendered the error text as a fake "chapter". Push it
           through the global toast surface and dismiss the modal so
           the user sees the failure even after they navigate away.
           dedupeKey 'export' collapses retry storms. */
        dispatch(
          notificationsActions.pushToast({
            kind: 'error',
            message: (e as Error).message ?? 'Export failed.',
            dedupeKey: 'export',
          }),
        );
        onClose();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveSyncFolder = async () => {
    setSyncFolderSaving(true);
    try {
      await dispatch(saveAccountSettings({ exportSyncFolder: syncFolderDraft.trim() || null }));
    } finally {
      setSyncFolderSaving(false);
    }
  };

  /* Plan 79 — auto-save on blur when the input lost focus with unsaved
     content. Previously the user had to spot and click the small "Save
     folder" button before the submit gate unlocked; quietly persisting
     on blur matches every other settings field in the app and removes
     the "I typed it, it didn't stick" failure mode the user hit with
     the Voice → Google Drive flow. The explicit Save button stays as a
     keyboard-only fallback. */
  const handleSyncFolderBlur = () => {
    const trimmed = syncFolderDraft.trim();
    const savedNow = account.exportSyncFolder ?? '';
    if (trimmed === savedNow) return;
    void handleSaveSyncFolder();
  };

  /* Cancel a running export. Returns the modal to the picker at once (a failed
     DELETE doesn't block that) and leaves the job in the slice: its row reads
     `cancelling` until the server says the work has stopped, and the poll
     middleware removes it then (#2303). */
  const handleCancel = async () => {
    if (!activeJobId) return;
    const idAtClick = activeJobId;
    setActiveJobId(null);
    setMissing(null);
    try {
      await api.cancelBookExport(bookId, idAtClick);
    } catch {
      /* server may already be gone; the poll keeps reporting the job */
    }
    await dispatch(refreshExport(bookId, idAtClick));
  };

  /* Retry from FAILED: drop the failed job from the slice and re-submit
     the job's own format/destination (and caption fields) immediately, not
     the picker's live state, which the user may have changed since — the
     same body the Listen rail's Retry sends (retryExport). Until the
     POST answers there is no active job: the job row is gone and the primary
     button reads "Starting…" (submitting is set); handleSubmit sets the new
     activeJobId only on success, after the await. */
  const handleRetry = () => {
    const failed = activeJob;
    if (activeJobId) {
      dispatch(exportsActions.exportDismissed({ bookId, exportId: activeJobId }));
      setActiveJobId(null);
    }
    void handleSubmit(
      failed
        ? {
            format: failed.format,
            destination: failed.destination,
            ...(failed.format === 'captions'
              ? {
                  captionFileFormat: failed.captionFileFormat ?? undefined,
                  captionGranularity: failed.captionGranularity ?? undefined,
                  captionScope: failed.captionScope ?? undefined,
                }
              : {}),
          }
        : undefined,
    );
  };

  /* Remove on the job row: dismiss the job from the slice (the same action
     the Listen rail's Remove dispatches) and return the modal to the picker. */
  const handleRemove = () => {
    if (!activeJobId) return;
    dispatch(exportsActions.exportDismissed({ bookId, exportId: activeJobId }));
    setActiveJobId(null);
    setMissing(null);
  };

  const lanUrl = lanUrls[0] ?? null;
  const syncFolder = account.exportSyncFolder ?? null;
  const canSubmit =
    !submitting &&
    (tab === 'download' ? lanUrl != null : syncFolder != null && syncFolder.length > 0);

  return (
    <>
      <div onClick={onClose} className="fixed inset-0 bg-ink/40 z-50 fade-in" />
      <div className="fixed inset-0 z-50 grid place-items-center p-6 pointer-events-none">
        <div
          className="bg-white rounded-3xl shadow-float w-full max-w-2xl pointer-events-auto fade-in overflow-hidden flex flex-col max-h-[calc(100dvh-3rem)]"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          data-testid="export-audiobook-modal"
        >
          <div className="px-6 py-4 border-b border-ink/10 flex items-center gap-3 shrink-0">
            <span className="w-9 h-9 rounded-full grid place-items-center shrink-0 bg-peach/15 text-magenta">
              <IconDownload className="w-4 h-4" />
            </span>
            <div className="flex-1 min-w-0">
              <p className="text-[10px] uppercase tracking-widest text-ink/60 font-semibold">
                Export audiobook
              </p>
              <h3 id={titleId} className="text-base font-bold text-ink truncate">
                {tileHint?.headerTitle ?? 'Sideload to your phone or sync folder'}
              </h3>
            </div>
            <button
              onClick={onClose}
              className="p-2 rounded-full hover:bg-ink/5 text-ink/60"
              aria-label="Close"
            >
              <IconClose className="w-4 h-4" />
            </button>
          </div>

          {/* #5971 — the body scrolls, header and footer stay put, so a short
              phone can always reach the footer's buttons. */}
          <div className="overflow-y-auto min-h-0">
            {!tileHint && (
              <div className="px-6 pt-4 flex items-center justify-between gap-4 flex-wrap">
                <div className="flex items-center gap-1 bg-ink/4 rounded-full p-0.5 text-xs">
                  {(
                    [
                      { id: 'download', label: 'Download to phone' },
                      { id: 'sync-folder', label: 'Save to sync folder' },
                    ] as Array<{ id: TabId; label: string }>
                  ).map((t) => (
                    <button
                      key={t.id}
                      data-testid={`export-tab-${t.id}`}
                      onClick={() => setTab(t.id)}
                      className={`px-3 py-1.5 rounded-full font-medium transition-colors ${tab === t.id ? 'bg-white text-ink shadow-card' : 'text-ink/60'}`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[10px] uppercase tracking-widest text-ink/60 font-semibold">
                    Format
                  </span>
                  <div className="flex items-center gap-1 flex-wrap bg-ink/4 rounded-full p-0.5 text-xs">
                    {(
                      [
                        { id: 'm4b', label: 'M4B' },
                        { id: 'mp3-zip', label: 'MP3.ZIP' },
                        { id: 'aac-m4a-zip', label: 'AAC (M4A)' },
                        { id: 'opus-ogg-zip', label: 'Opus (Ogg)' },
                        { id: 'captions', label: 'Captions' },
                      ] as Array<{ id: FormatId; label: string }>
                    ).map((f) => (
                      <button
                        key={f.id}
                        data-testid={`export-format-${f.id}`}
                        onClick={() => setFormat(f.id)}
                        className={`px-3 py-1.5 rounded-full font-medium transition-colors ${format === f.id ? 'bg-white text-ink shadow-card' : 'text-ink/60'}`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            <div className="px-6 py-5 text-sm text-ink/75 leading-relaxed">
              {format === 'captions' && (
                <CaptionsOptions
                  fileFormat={captionFileFormat}
                  setFileFormat={setCaptionFileFormat}
                  granularity={captionGranularity}
                  setGranularity={setCaptionGranularity}
                  scope={captionScope}
                  setScope={setCaptionScope}
                  wordAvailable={whisperAvailable}
                />
              )}
              {tileHint ? (
                <TileBody
                  hint={tileHint}
                  hintKey={prefill?.appHint as string}
                  format={format}
                  setFormat={setFormat}
                  draft={syncFolderDraft}
                  setDraft={setSyncFolderDraft}
                  saved={syncFolder}
                  saving={syncFolderSaving}
                  onSave={handleSaveSyncFolder}
                  onBlur={handleSyncFolderBlur}
                  saveError={account.error}
                />
              ) : tab === 'download' ? (
                <DownloadTab url={lanUrl} qrDataUrl={qrDataUrl} />
              ) : (
                <SyncFolderTab
                  draft={syncFolderDraft}
                  setDraft={setSyncFolderDraft}
                  saved={syncFolder}
                  saving={syncFolderSaving}
                  onSave={handleSaveSyncFolder}
                  onBlur={handleSyncFolderBlur}
                  saveError={account.error}
                />
              )}

              {missing && missing.length > 0 && (
                <div
                  data-testid="export-missing-banner"
                  className="mt-4 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-rose-800"
                >
                  <p className="font-semibold text-sm">
                    {missingAllNoText
                      ? 'No narratable text to export.'
                      : 'Some chapters still need audio.'}
                  </p>
                  <ul className="mt-1 text-xs list-disc list-inside">
                    {missing.slice(0, 6).map((slug) => (
                      <li key={slug}>{slug}</li>
                    ))}
                    {missing.length > 6 && <li>… and {missing.length - 6} more.</li>}
                  </ul>
                  <p className="mt-2 text-xs">
                    {missingAllNoText
                      ? 'These chapters have no text to narrate, so there is no audio to put in the file.'
                      : 'Generate those chapters from the Generate view, then try the export again.'}
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* The job row sits outside the scrolling body so a short phone
              always shows the export's progress next to its buttons. */}
          {activeJob && (
            <div className="px-6 pb-4 shrink-0">
              <div
                className="bg-canvas rounded-2xl border border-ink/10 overflow-hidden"
                data-testid="export-active-job"
              >
                <ExportQueueRow
                  item={bookExportJobToQueueItem(activeJob)}
                  onDownload={() => {
                    if (activeJob.downloadUrl) window.location.assign(activeJob.downloadUrl);
                  }}
                  onRetry={() => handleRetry()}
                  onRemove={handleRemove}
                />
              </div>
            </div>
          )}

          <div
            data-testid="export-footer"
            className="px-5 sm:px-6 py-4 border-t border-ink/10 flex flex-col items-stretch sm:flex-row sm:items-center sm:justify-between gap-3 shrink-0"
          >
            <p className="text-xs text-ink/60">
              {tileHint
                ? tileHint.footerNote
                : format === 'm4b'
                  ? 'M4B: one file, chapter markers, resumes where you stop. PocketBook lists it under Audiobooks.'
                  : format === 'mp3-zip'
                    ? 'MP3.ZIP: a folder of tagged MP3s. Universal compatibility; any audiobook app reads it.'
                    : format === 'aac-m4a-zip'
                      ? 'AAC (M4A) zip: per-chapter .m4a files in a zip. Smaller than MP3 at the same quality; native on iOS / Apple Books. Requires the book to be generated with AAC output.'
                      : format === 'opus-ogg-zip'
                        ? 'Opus (Ogg) zip: per-chapter .ogg files in a zip. Smallest size at narration quality; broad support on Android / VLC. Requires the book to be generated with Opus output.'
                        : format === 'captions'
                          ? 'Captions: .srt/.vtt from your book’s render-time alignment. Word mode needs the sidecar’s Whisper model.'
                          : 'MP3 folder: per-chapter tagged MP3s mirrored into your sync folder. Folder-scanning apps pick them up.'}
            </p>
            <div className="flex items-center justify-end gap-2 sm:gap-3 shrink-0">
              <button
                onClick={onClose}
                className="text-sm font-medium text-ink/60 hover:text-ink min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0"
              >
                Close
              </button>
              {/* #5971 — Cancel has its own slot and never shares one with
                  Submit. The slot exists from the first render; outside a
                  running job the button is hidden and disabled, so its box
                  stays reserved and nothing under the cursor changes role.
                  Signals the server to abort and returns the picker. */}
              <button
                onClick={handleCancel}
                disabled={!running}
                aria-hidden={!running}
                tabIndex={running ? undefined : -1}
                data-testid="export-cancel"
                className={`px-3 sm:px-5 py-2 rounded-full font-semibold text-sm bg-rose-100 text-rose-800 hover:bg-rose-200 min-h-[44px] fine-pointer:min-h-0${running ? '' : ' invisible'}`}
              >
                Cancel
              </button>
              {activeJob && activeJob.status === 'failed' ? (
                /* FAILED — Retry re-POSTs the same format/destination
                   without re-opening the picker. Same intent as Submit, so
                   it keeps the primary slot. */
                <button
                  onClick={handleRetry}
                  data-testid="export-retry"
                  className={`px-2 sm:px-5 py-2 rounded-full font-semibold text-sm bg-ink text-canvas hover:bg-ink-soft${primaryBox}`}
                >
                  Retry
                </button>
              ) : (
                <button
                  onClick={() => void handleSubmit()}
                  disabled={running || !canSubmit}
                  data-testid="export-submit"
                  className={`px-2 sm:px-5 py-2 rounded-full font-semibold text-sm bg-ink text-canvas hover:bg-ink-soft disabled:opacity-50 disabled:cursor-not-allowed${primaryBox}`}
                >
                  {running
                    ? 'Exporting…'
                    : submitting
                      ? 'Starting…'
                      : tileHint
                        ? tileHint.submitLabel
                        : tab === 'download'
                          ? 'Build download'
                          : 'Build and save'}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

/* fs-52 — Captions format sub-controls: file-format (SRT/VTT), granularity
   (line/sentence/word), and scope (whole-book/per-chapter). Word
   granularity is disabled when the sidecar doesn't have the Whisper
   package installed (`wordAvailable`, hydrated from getSidecarHealth in
   the parent). Follows the same pill-toggle pattern as the format picker
   above — compact controls, no dedicated touch-target override, matching
   every other toggle in this modal. */
interface CaptionsOptionsProps {
  fileFormat: 'srt' | 'vtt';
  setFileFormat: (v: 'srt' | 'vtt') => void;
  granularity: 'line' | 'sentence' | 'word';
  setGranularity: (v: 'line' | 'sentence' | 'word') => void;
  scope: 'whole-book' | 'per-chapter';
  setScope: (v: 'whole-book' | 'per-chapter') => void;
  wordAvailable: boolean;
}
function CaptionsOptions({
  fileFormat,
  setFileFormat,
  granularity,
  setGranularity,
  scope,
  setScope,
  wordAvailable,
}: CaptionsOptionsProps) {
  return (
    <div className="space-y-4 mb-4" data-testid="captions-options">
      <div>
        <span className="text-[11px] uppercase tracking-wider text-ink/60 font-semibold">
          File format
        </span>
        <div className="mt-1 flex items-center gap-1 bg-ink/4 rounded-full p-0.5 text-xs w-fit">
          {(['srt', 'vtt'] as const).map((f) => (
            <button
              key={f}
              type="button"
              data-testid={`captions-file-format-${f}`}
              onClick={() => setFileFormat(f)}
              className={`px-3 py-1.5 rounded-full font-medium transition-colors ${fileFormat === f ? 'bg-white text-ink shadow-card' : 'text-ink/60'}`}
            >
              {f.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
      <div>
        <span className="text-[11px] uppercase tracking-wider text-ink/60 font-semibold">
          Granularity
        </span>
        <div className="mt-1 flex items-center gap-1 bg-ink/4 rounded-full p-0.5 text-xs w-fit">
          {(
            [
              { id: 'line', label: 'Line' },
              { id: 'sentence', label: 'Sentence' },
              { id: 'word', label: 'Word' },
            ] as const
          ).map((g) => (
            <button
              key={g.id}
              type="button"
              data-testid={`captions-granularity-${g.id}`}
              disabled={g.id === 'word' && !wordAvailable}
              title={
                g.id === 'word' && !wordAvailable
                  ? 'Whisper is not installed on the server.'
                  : undefined
              }
              onClick={() => setGranularity(g.id)}
              className={`px-3 py-1.5 rounded-full font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${granularity === g.id ? 'bg-white text-ink shadow-card' : 'text-ink/60'}`}
            >
              {g.label}
            </button>
          ))}
        </div>
      </div>
      <div>
        <span className="text-[11px] uppercase tracking-wider text-ink/60 font-semibold">
          Scope
        </span>
        <div className="mt-1 flex items-center gap-1 bg-ink/4 rounded-full p-0.5 text-xs w-fit">
          {(
            [
              { id: 'whole-book', label: 'Whole book' },
              { id: 'per-chapter', label: 'Per chapter' },
            ] as const
          ).map((s) => (
            <button
              key={s.id}
              type="button"
              data-testid={`captions-scope-${s.id}`}
              onClick={() => setScope(s.id)}
              className={`px-3 py-1.5 rounded-full font-medium transition-colors ${scope === s.id ? 'bg-white text-ink shadow-card' : 'text-ink/60'}`}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function DownloadTab({ url, qrDataUrl }: { url: string | null; qrDataUrl: string | null }) {
  if (!url) {
    return (
      <p>
        The server doesn't currently see a LAN-routable IP. Make sure your PC and phone are on the
        same Wi-Fi, then re-open this modal.
      </p>
    );
  }
  return (
    <div className="grid grid-cols-1 sm:grid-cols-[1fr_180px] gap-5 items-center">
      <div className="min-w-0">
        <p>
          Open the link below in Chrome on your Android phone, then tap the downloaded file and
          choose <strong>Open with PocketBook Reader</strong>. The audiobook arrives with chapter
          markers and title/author tags already in place.
        </p>
        <div className="mt-3 inline-flex items-center gap-2 px-3 py-2 rounded-full bg-canvas border border-ink/10 text-sm font-mono">
          <a href={url} target="_blank" rel="noreferrer" className="text-ink hover:underline">
            {url}
          </a>
          <IconExternal className="w-3.5 h-3.5 text-ink/50" />
        </div>
        <p className="mt-3 text-xs text-ink/60">
          The "Build download" button below stages a zip on the server, then the link above takes
          you to it.
        </p>
      </div>
      <div className="flex justify-center sm:justify-end">
        {qrDataUrl ? (
          <img
            src={qrDataUrl}
            alt="LAN URL QR code"
            className="w-[160px] h-[160px] rounded-xl border border-ink/10 bg-white p-1"
          />
        ) : (
          <div className="w-[160px] h-[160px] rounded-xl border border-dashed border-ink/15 grid place-items-center text-xs text-ink/60">
            QR…
          </div>
        )}
      </div>
    </div>
  );
}

interface SyncFolderTabProps {
  draft: string;
  setDraft: (next: string) => void;
  saved: string | null;
  saving: boolean;
  onSave: () => void;
  /** Plan 79 — auto-save on blur. Parent fires `saveAccountSettings`
      when the input loses focus with unsaved content. */
  onBlur: () => void;
  /** Plan 79 — surfaces `account.error` from the slice when the most
      recent save was rejected (server 5xx, validation 400). Cleared on
      the next successful save. */
  saveError: string | null;
}
function SyncFolderTab({
  draft,
  setDraft,
  saved,
  saving,
  onSave,
  onBlur,
  saveError,
}: SyncFolderTabProps) {
  const isDirty = (saved ?? '') !== draft;
  return (
    <div className="space-y-3">
      <p>
        Set a folder your phone keeps in sync (OneDrive, Syncthing, Google Drive desktop). The
        finished archive lands there and your phone picks it up automatically.
      </p>
      <label className="block">
        <span className="text-[11px] uppercase tracking-wider text-ink/60 font-semibold">
          Sync folder
        </span>
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={onBlur}
          placeholder="C:\Users\you\OneDrive\Audiobooks"
          className="mt-1 w-full px-3 py-2 rounded-xl bg-canvas border border-ink/10 text-sm text-ink focus:outline-hidden focus:border-ink/30 font-mono"
          aria-label="Sync folder"
          data-testid="sync-folder-input"
        />
      </label>
      <SyncFolderControls
        draft={draft}
        isDirty={isDirty}
        saving={saving}
        onSave={onSave}
        saveError={saveError}
      />
    </div>
  );
}

/* Per-tile body shared across every TILE_HINTS entry. The user sets
   their tile-specific folder once (lives on
   userSettings.exportSyncFolder, shared across tiles — only one synced
   folder per user makes sense) and re-uses it across exports. Format +
   destination toggles are hidden by the parent on tile mode; this body
   is the only interactive surface.

   Tile copy comes from TILE_HINTS; the layout is shared. Each tile
   gets its own `export-tile-body-<hintKey>` / `export-tile-caption-<hintKey>`
   testids so a spec can target one tile without false positives across
   the others. The Voice tile retains its plan-33 `export-voice-body` /
   `export-voice-caption` testids as aliases so the existing spec
   doesn't churn for a refactor. */
interface TileBodyProps extends SyncFolderTabProps {
  hint: TileHint;
  hintKey: string;
  /** fs-54 — only rendered when hint.formatOptions is set. */
  format: FormatId;
  setFormat: (next: FormatId) => void;
}
function TileBody({
  hint,
  hintKey,
  format,
  setFormat,
  draft,
  setDraft,
  saved,
  saving,
  onSave,
  onBlur,
  saveError,
}: TileBodyProps) {
  const isDirty = (saved ?? '') !== draft;
  const bodyTestId = hintKey === 'voice' ? 'export-voice-body' : `export-tile-body-${hintKey}`;
  const captionTestId =
    hintKey === 'voice' ? 'export-voice-caption' : `export-tile-caption-${hintKey}`;
  return (
    <div className="space-y-3" data-testid={bodyTestId}>
      <p>{hint.bodyIntro}</p>
      {hint.formatOptions && (
        <div
          className="flex items-center gap-1 bg-ink/4 rounded-full p-0.5 text-xs w-fit"
          data-testid="export-tile-format-toggle"
        >
          {hint.formatOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              data-testid={`export-tile-format-${opt.id}`}
              onClick={() => setFormat(opt.id)}
              className={`px-3 py-1.5 rounded-full font-medium transition-colors ${format === opt.id ? 'bg-white text-ink shadow-card' : 'text-ink/60'}`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}
      {saved && !isDirty ? (
        <p className="text-xs text-ink/60" data-testid={captionTestId}>
          {hint.savedCaption(saved)}
        </p>
      ) : null}
      <label className="block">
        <span className="text-[11px] uppercase tracking-wider text-ink/60 font-semibold">
          {hint.folderInputLabel}
        </span>
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={onBlur}
          placeholder="C:\Users\you\OneDrive\Audiobooks"
          className="mt-1 w-full px-3 py-2 rounded-xl bg-canvas border border-ink/10 text-sm text-ink focus:outline-hidden focus:border-ink/30 font-mono"
          aria-label={hint.folderInputLabel}
          data-testid="sync-folder-input"
        />
      </label>
      <SyncFolderControls
        draft={draft}
        isDirty={isDirty}
        saving={saving}
        onSave={onSave}
        saveError={saveError}
      />
    </div>
  );
}

/* Plan 79 — shared controls row beneath the sync-folder input. Renders
   the Test probe button, the Save button (kept as a keyboard-only
   fallback to the input's onBlur autosave), and any server save error
   as a red banner. Probe state is local because each modal-open is a
   fresh probe attempt — no value in lifting it. */
interface SyncFolderControlsProps {
  draft: string;
  isDirty: boolean;
  saving: boolean;
  onSave: () => void;
  saveError: string | null;
}
function SyncFolderControls({
  draft,
  isDirty,
  saving,
  onSave,
  saveError,
}: SyncFolderControlsProps) {
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<SyncFolderProbeResult | null>(null);
  const canProbe = draft.trim().length > 0 && !probing;

  const runProbe = async () => {
    setProbing(true);
    setProbe(null);
    try {
      const result = await api.testSyncFolderPath(draft.trim());
      setProbe(result);
    } catch (e) {
      setProbe({ ok: false, message: (e as Error).message });
    } finally {
      setProbing(false);
    }
  };

  return (
    <>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <button
          type="button"
          onClick={runProbe}
          disabled={!canProbe}
          data-testid="sync-folder-test"
          className="text-xs font-semibold px-3 py-1.5 rounded-full bg-ink/4 text-ink hover:bg-ink/8 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {probing ? 'Testing…' : 'Test'}
        </button>
        <button
          onClick={onSave}
          disabled={!isDirty || saving}
          className="text-xs font-semibold px-3 py-1.5 rounded-full bg-ink/4 text-ink hover:bg-ink/8 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {saving ? 'Saving…' : isDirty ? 'Save folder' : 'Saved'}
        </button>
      </div>
      {probe ? (
        probe.ok ? (
          <p className="text-xs text-emerald-700" data-testid="sync-folder-probe-ok">
            ✓ Folder is writable.
          </p>
        ) : (
          <p className="text-xs text-rose-700" data-testid="sync-folder-probe-fail">
            ✗ Cannot write to this folder
            {probe.code ? ` (${probe.code})` : ''}
            {probe.message ? `: ${probe.message}` : '.'}
          </p>
        )
      ) : null}
      {saveError ? (
        <p
          className="text-xs text-rose-700 rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2"
          data-testid="sync-folder-save-error"
        >
          Couldn't save the folder: {saveError}
        </p>
      ) : null}
    </>
  );
}

/* Workspace path resolution and slug helpers.

   Workspace root resolves from a folder saved in Settings if there is one
   (workspaceDirOverride, see below), else WORKSPACE_DIR (env), defaulting to
   ../castwright-workspace relative to the server folder. A saved folder
   therefore also defeats a per-worktree WORKSPACE_DIR. The books/ tree is
   always three levels deep: <Author>/<Series>/<Book>. Standalone titles use
   a synthetic series named 'Standalones'. */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unicodeKebab } from '../util/safe-id.js';
import { safeSegment, assertContained, sanitizeIdSegment } from '../util/safe-path.js';
import { stripEdges } from '../util/text-match.js';
import { isContainer } from '../container.js';
import { USER_SETTINGS_PATH, LEGACY_USER_SETTINGS_PATH } from './user-settings-path.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = resolve(__dirname, '..', '..');

/* WORKSPACE_DIR resolves relative to server/ (where .env lives). The default
   lands inside the repo at <repo>/castwright-workspace/, so opening the
   project in a file browser surfaces the library too. Override to put it
   anywhere — absolute paths are honoured as-is.

   Resolution precedence (boot-time only — restart required to change):
     1. `workspaceDirOverride` from the resolved USER_SETTINGS_PATH (plan 122
        shared-settings location, honouring a USER_SETTINGS_FILE test/ops
        override — synchronous best-effort read), falling back to the legacy
        pre-plan-122 path when the shared file hasn't been migrated yet and
        no USER_SETTINGS_FILE override is active (see readBootOverride)
     2. WORKSPACE_DIR env var
     3. built-in `../castwright-workspace` default
   In a container (isContainer, #433) step 1 is skipped: the library folder
   comes from WORKSPACE_DIR only, and the source is reported as 'container'.
   This is read once at module load — `WORKSPACE_ROOT` is a const export
   the rest of the server caches via destructuring, so mutating it mid-process
   would corrupt path resolution. The UI flags edits as "restart required".

   A saved override that displaces a different WORKSPACE_DIR is warned about
   at boot, in a git worktree only (#2347). */
const ENV_DIR = process.env.WORKSPACE_DIR?.trim();
const OVERRIDE_DIR = readBootOverride();
const RESOLVED_DIR =
  OVERRIDE_DIR ?? (ENV_DIR && ENV_DIR.length > 0 ? ENV_DIR : '../castwright-workspace');
export const WORKSPACE_ROOT = resolve(SERVER_ROOT, RESOLVED_DIR);
export const BOOKS_ROOT = join(WORKSPACE_ROOT, 'books');
export const WORKSPACE_SOURCE: 'env' | 'default' | 'override' | 'container' = isContainer()
  ? 'container'
  : OVERRIDE_DIR
    ? 'override'
    : ENV_DIR && ENV_DIR.length > 0
      ? 'env'
      : 'default';

/** True when `repoRoot` is a git linked worktree: there `.git` is a FILE
    pointing at the main repo, where a plain clone has a directory. */
export function isLinkedWorktree(repoRoot: string): boolean {
  try {
    return statSync(join(repoRoot, '.git')).isFile();
  } catch {
    return false;
  }
}

/** The warning to log when the saved folder displaces a different
    WORKSPACE_DIR in a git worktree (where `wt-new` sets a worktree-local
    one), or null when there is nothing to warn about. Outside a worktree the
    saved folder is meant to win over the value a launcher or the Pinokio
    installer sets, so it stays silent. */
export function describeWorkspaceOverrideCollision(
  overrideDir: string | null,
  envDir: string | undefined,
  serverRoot: string,
  isWorktree: boolean,
): string | null {
  const env = envDir?.trim();
  if (!isWorktree || !overrideDir || !env) return null;
  const saved = resolve(serverRoot, overrideDir);
  const fromEnv = resolve(serverRoot, env);
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (fold(saved) === fold(fromEnv)) return null;
  return `the workspace folder saved in Settings (${saved}) is in use; it overrides WORKSPACE_DIR (${fromEnv}) set for this worktree. The saved folder is stored in a file every checkout reads, so clearing it in Settings clears it for every checkout; to isolate only this worktree, set USER_SETTINGS_FILE in this worktree's server/.env.`;
}

export const WORKSPACE_OVERRIDE_COLLISION = describeWorkspaceOverrideCollision(
  OVERRIDE_DIR,
  ENV_DIR,
  SERVER_ROOT,
  isLinkedWorktree(resolve(SERVER_ROOT, '..')),
);

function readWorkspaceOverrideFrom(path: string): string | null {
  try {
    /* Synchronous read so this can run inline during module load without
       blocking ESM hoisting on a top-level await. The file is small
       (a few hundred bytes); missing or malformed falls through silently. */
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, 'utf8');
    /* Strip a leading UTF-8 BOM (U+FEFF) if present — mirrors state-io.ts's
       readJson. Node does not strip it when reading with 'utf8' encoding, and
       JSON.parse rejects the BOM as invalid. Windows editors and PowerShell
       5.1's -Encoding utf8 write a BOM, so a hand-edited user-settings.json
       would otherwise silently lose workspaceDirOverride to this catch. */
    const stripped = raw.startsWith('\ufeff') ? raw.slice(1) : raw;
    const parsed = JSON.parse(stripped) as { workspaceDirOverride?: unknown };
    const override = parsed?.workspaceDirOverride;
    return typeof override === 'string' && override.trim().length > 0 ? override.trim() : null;
  } catch {
    return null;
  }
}

/* Sync best-effort read of user-settings.json so the boot-time workspace
   resolution can honour an override without an async dance. A missing or
   malformed file falls through to env/default — never blocks startup.
   Reads USER_SETTINGS_PATH first (not a hardcoded per-checkout path) so this
   stays in sync with plan 122's shared-settings location and so a test/ops
   USER_SETTINGS_FILE override is actually honoured here too — pre-fix this
   read a stale hardcoded `<SERVER_ROOT>/user-settings.json` path unrelated to
   USER_SETTINGS_FILE, so a stray legacy file on disk silently overrode every
   test's WORKSPACE_DIR isolation (#1337).

   Falls back to the legacy path when USER_SETTINGS_PATH has no override AND
   no USER_SETTINGS_FILE test/ops override is active. This matters because
   `migrateLegacyUserSettings` (user-settings.ts) only copies the legacy file
   across the first time `readUserSettings()` runs — which is async and, for
   the server's own boot (index.ts imports `./workspace/paths.js` before ever
   calling `readUserSettings()`), strictly LATER than this synchronous
   module-eval-time read. Without this fallback, a user whose override still
   lives only in the legacy file would have it silently ignored for an entire
   process lifetime (needing a second restart before migration catches up) —
   a real regression the #1337 fix would otherwise have introduced. The
   `!USER_SETTINGS_FILE` gate keeps this fallback out of the test path
   (test-setup.ts always sets that var), so a stray real legacy file on a dev
   machine still can't defeat a test's WORKSPACE_DIR isolation.

   Paths/env are injectable (mirrors resolveUserSettingsPath's `env` param in
   user-settings.ts) so this is unit-testable against temp files without
   touching the real shared/legacy locations on disk. */
export function readBootOverride(
  sharedPath: string = USER_SETTINGS_PATH,
  legacyPath: string = LEGACY_USER_SETTINGS_PATH,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (isContainer(env)) return null;
  const fromShared = readWorkspaceOverrideFrom(sharedPath);
  if (fromShared) return fromShared;
  if (env.USER_SETTINGS_FILE?.trim()) return null;
  return readWorkspaceOverrideFrom(legacyPath);
}

export function ensureWorkspace(): void {
  mkdirSync(BOOKS_ROOT, { recursive: true });
}

/** URL-safe slug. Deburrs accented Latin, lowercases, collapses non-(letter|
    number) to '-', trims, caps at 80 chars. Plan 219: uses the shared
    Unicode-preserving kebab so a non-Latin title/author (Cyrillic) yields a
    distinct slug instead of collapsing to `untitled` — which made `makeBookId`
    map EVERY Russian book to `untitled__standalones__untitled`. ASCII output is
    byte-identical to the pre-219 slug. */
export function slug(s: string): string {
  return unicodeKebab(s).slice(0, 80).replace(/-+$/g, '') || 'untitled';
}

export const STANDALONES_SERIES = 'Standalones';

/** Compose bookId from human-readable parts. Stable, URL-safe, machine-independent. */
export function makeBookId(author: string, series: string, title: string): string {
  return `${slug(author)}__${slug(series || STANDALONES_SERIES)}__${slug(title)}`;
}

/** Parse a bookId back into its three slug parts. Returns null if malformed. */
export function parseBookId(
  bookId: string,
): { authorSlug: string; seriesSlug: string; titleSlug: string } | null {
  const parts = bookId.split('__');
  if (parts.length !== 3 || parts.some((p) => !p)) return null;
  return { authorSlug: parts[0], seriesSlug: parts[1], titleSlug: parts[2] };
}

/* Strip only path-hostile characters from a display segment — keep spaces,
   hyphens, casing, and Unicode so folders stay human-readable. Collapses any
   `..` run, trims trailing dots/spaces (Windows), caps length, and never
   yields an empty (level-collapsing) segment. This is the single chokepoint —
   scan.ts/samples.ts/findBookBy all compose through bookDirByDisplay, so the
   on-disk name they compute always matches what import wrote. */
function sanitizeDisplaySegment(s: string): string {
  const cleaned = stripEdges(s.replace(/[/\\:*?"<>|\x00]/g, '_').replace(/\.{2,}/g, '_'), /[. ]/)
    .trim()
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : '_';
}

/** Path to the book folder on disk, given the display strings the user confirmed.
    Preserves original casing/spaces/hyphens so the user sees readable folder
    names (while bookId stays slug-based), but sanitizes path-hostile characters
    and asserts containment so a crafted display string can't escape BOOKS_ROOT. */
export function bookDirByDisplay(author: string, series: string, title: string): string {
  const dir = join(
    BOOKS_ROOT,
    sanitizeDisplaySegment(author),
    sanitizeDisplaySegment(series || STANDALONES_SERIES),
    sanitizeDisplaySegment(title),
  );
  assertContained(BOOKS_ROOT, dir);
  return dir;
}

export function dotAudiobook(bookDir: string): string {
  return join(bookDir, '.audiobook');
}

export function audioDir(bookDir: string): string {
  return join(bookDir, 'audio');
}

/** Plan 79 — user-visible exports folder sibling to `audio/` and `.audiobook/`.
    Finished artifacts (M4B, MP3.ZIP, AAC/Opus zips, portable bundle, and
    the per-chapter MP3 folder) land here under their slugged filenames so
    the user can grab them from File Explorer without opening the hidden
    `.audiobook/` jail. Per-export isolation is gone — clobber-newest-wins
    keeps `<slug>.m4b` always pointing at the latest build. */
export function bookExportsDir(bookDir: string): string {
  return join(bookDir, 'exports');
}

/** Plan 79 — manifest jail. The user-facing artifact lives in `exports/`;
    the per-job JSON manifest (status, sizeBytes, downloadUrl, format, etc.)
    stays hidden under `.audiobook/export-manifests/<exportId>.json` so it
    doesn't clutter the exports folder the user actually browses. */
export function bookExportManifestsDir(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'export-manifests');
}

export function stateJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'state.json');
}

export function castJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'cast.json');
}

/* srv-13 — a reparse deletes cast.json before the next analysis can carry its
   reuse/voice links forward. The reparse handler snapshots the reuse-relevant
   slice of cast.json here first; the analysis route reads it as a fallback for
   `priorCastForMerge` when cast.json is absent, then a fresh cast.json (which
   takes precedence) makes it inert until the next reparse refreshes it. */
export function castReuseCarryoverJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'cast-reuse-carryover.json');
}

export function manuscriptEditsJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'manuscript-edits.json');
}

/* The edits rewrite's input, persisted before a restructure's state.json write so
   an interrupted restructure can redo the manuscript-edits.json rewrite (#4227). */
export function restructureEditsJournalPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'restructure-edits-journal.json');
}

/* #3703 — the restructured chapter bodies, so a server restart hydrates them
   instead of re-parsing a manuscript that knows nothing about the restructure. */
export function manuscriptHintsJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'manuscript-hints.json');
}

/* srv-1 — per-book deterministic merge journal. Each manual merge / auto-fold
   appends or replaces an entry recording which sentences it rewrote, so the
   unlink-alias route can surface exactly those sentences instead of guessing
   from the chapterCast roster. Sibling to manuscript-edits.json. */
export function castMergesJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'cast-merges.json');
}

/** Per-book merge SUGGESTIONS (the dedup pass's diminutive pairs today) — a
    sibling file that persists across the cast.json envelope so the UI can
    surface "Оля + Ольга — same person?" prompts without losing them on a
    re-analysis. Kept pair-keyed and added to by each analysis run (under the
    cast lock), read by the suggestions route, removed on accept and dismissed
    (durably) by the user. */
export function castMergeSuggestionsJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'cast-merge-suggestions.json');
}

export function revisionsJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'revisions.json');
}

export function changeLogJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'change-log.json');
}

/* Per-book listening bookmark — `{ chapterId, currentSec, updatedAt }`.
   Sibling JSON to state.json so the schema-versioning shape from plan
   27 stays stable (state.json's rotating-backup contract is the
   load-bearing piece; this file is cheap to re-derive on loss so it
   stays on bare writeJsonAtomic). Plan 47. */
export function listenProgressJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'listen-progress.json');
}

/** fs-16 — per-book listening-stats sibling to listen-progress.json. */
export function listenStatsJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'listen-stats.json');
}

/* Per-book snapshot of the in-flight analyzer's state — written at phase
   boundaries / on pause / on terminal events. Lets the top-bar
   AnalysisPill rehydrate across browser reload AND server restart
   (the in-memory inFlightAnalysisByManuscript map is wiped by both).
   Sibling to state.json so the cold-boot discovery endpoint in
   book-state.ts can look it up via the same findBookByBookId path. */
export function analysisStateJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'analysis-state.json');
}

/* #3004 — per-book record of the LAST terminal outcome (result/error) an
   analysis job ended with, keyed by manuscriptId. Sibling to
   analysis-state.json but deliberately never deleted on success: unlike the
   running-state snapshot (which disappears once the pill has nothing to
   show), this file's whole purpose is to answer "what happened to the job
   that USED to be here" for a rejoin that finds no live job. */
export function analysisLastOutcomeJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'analysis-last-outcome.json');
}

/** fs-58 follow-up — per-chapter checkpointed script-review findings, keyed
    by chapterId, with a book-scoped `nextVersion` counter at the top level.
    Sibling to analysis-state.json. See script-review-ledger.ts for the I/O. */
export function scriptReviewLedgerJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'script-review-pending.json');
}

/** Per-book dropped-quote ledger. Each Phase 0 verify pass appends a
    batch; we never overwrite, so the user can audit what the model
    fabricated across every analyser run (model switch, retry, etc.).
    File envelope shape lives in store/dropped-quotes.ts. */
export function droppedQuotesJsonPath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'dropped-quotes.json');
}

/** Per-book cached cover image. JPEG bytes downloaded via the cover search
    (server/src/cover/store.ts). Sibling to state.json so the
    library scan can discover it cheaply via existsSync. Always a .jpg —
    OpenLibrary serves JPEGs and we don't re-encode. */
export function coverImagePath(bookDir: string): string {
  return join(dotAudiobook(bookDir), 'cover.jpg');
}

/** Workspace-level voice metadata (pin flags). Spans every book in the
    workspace, so it lives at the workspace root rather than inside any
    one book's .audiobook/ folder. */
export function voicesMetaPath(): string {
  return join(WORKSPACE_ROOT, 'voices.json');
}

/** Workspace-level directory holding bespoke Qwen voice sidecars — one
    `<voiceId>.{json,pt}` pair per designed voice (the `.json` carries the
    design `instruct`/persona + ref text; the `.pt` is the cached embedding).
    Shared across every book, so it lives at the workspace root. Mirrors the
    `QWEN_VOICES_DIR` the sidecar is spawned with (spawn-sidecar.ts). */
export function qwenVoicesDir(): string {
  return join(WORKSPACE_ROOT, 'voices', 'qwen');
}

/** Workspace-level record of the voice uuids "Don't reuse" separated (PR #4007
    pass 13): one empty file per uuid, named by it. Outside every cast.json and
    outside voices/qwen (which the sidecar lists), so neither re-analysis nor the
    sidecar ever reads it. See separated-voices.ts. */
export function separatedVoicePath(voiceUuid: string): string {
  const dir = join(WORKSPACE_ROOT, 'voices', 'separated');
  const p = join(dir, sanitizeIdSegment(safeSegment(voiceUuid)));
  assertContained(dir, p);
  return p;
}

/** Path to a single designed Qwen voice's JSON sidecar (its `instruct`
    persona + ref text). `name` is the designed voiceId, e.g. `qwen-wren`. */
export function qwenVoiceSidecarPath(name: string): string {
  const p = join(qwenVoicesDir(), `${sanitizeIdSegment(safeSegment(name))}.json`);
  assertContained(qwenVoicesDir(), p);
  return p;
}

/** Path to a single Qwen voice's cached `.pt` speaker embedding. `name` is
    the designed/cloned voiceId, e.g. `qwen-wren`. Moved here (fs-38 Wave 3b2
    MINOR-1) from `routes/qwen-voice.ts` — this module is import-cycle-free
    (unlike `routes/qwen-voice.ts`, which imports `buildHintFromCast`/
    `toVoiceLike`/`CastCharacter` from `tts/synthesise-chapter.ts`), so both
    that route module and `synthesise-chapter.ts` can import the one
    definition instead of each keeping its own copy. `routes/qwen-voice.ts`
    re-exports it so its existing importers are unaffected. */
export function qwenVoicePtPath(name: string): string {
  const p = join(qwenVoicesDir(), `${sanitizeIdSegment(safeSegment(name))}.pt`);
  assertContained(qwenVoicesDir(), p);
  return p;
}

/** Path to a designed voice's retained reference-clip WAV (fs-38 Wave 3b2
    §2.3) — `name` is the full artifact key including its `__master` suffix,
    e.g. `qwen-<uuid>__master`, mirroring how `qwenVoicePtPath` is called with
    `${key}__1.7b`. Written by the sidecar's `design_voice` (not consumed by
    voice design itself — see `purgeCloneArtifacts`, the only current
    consumer here, which erases it alongside the other clone artifacts). */
export function qwenVoiceWavPath(name: string): string {
  const p = join(qwenVoicesDir(), `${sanitizeIdSegment(safeSegment(name))}.wav`);
  assertContained(qwenVoicesDir(), p);
  return p;
}

/** Workspace-level directory holding cloned XTTS speaker latents (fs-38
    Wave 3c) — one `<voiceId>.{pt,json}` pair per cloned voice: the `.pt` is
    the cached conditioning-latents tensor pair, the `.json` carries clone
    metadata. Shared across every book, so it lives at the workspace root,
    sibling to voices/qwen. Mirrors the `XTTS_VOICES_DIR` the sidecar is
    spawned with (spawn-sidecar.ts) — a derived spawn env like
    `QWEN_VOICES_DIR`, deliberately with no registry knob of its own. */
export function xttsVoicesDir(): string {
  return join(WORKSPACE_ROOT, 'voices', 'xtts');
}

/** Path to a single cloned XTTS voice's cached `.pt` conditioning-latents
    tensor pair. `name` is the cloned voiceId, e.g. `xtts-<uuid>`. */
export function xttsVoiceLatentsPath(name: string): string {
  const p = join(xttsVoicesDir(), `${sanitizeIdSegment(safeSegment(name))}.pt`);
  assertContained(xttsVoicesDir(), p);
  return p;
}

/** Path to a single cloned XTTS voice's JSON sidecar (clone metadata). `name`
    is the cloned voiceId, e.g. `xtts-<uuid>`. */
export function xttsVoiceSidecarPath(name: string): string {
  const p = join(xttsVoicesDir(), `${sanitizeIdSegment(safeSegment(name))}.json`);
  assertContained(xttsVoicesDir(), p);
  return p;
}

/** Path to a cloned XTTS voice's transient derive-source reference WAV
    (fs-38 Wave 3c, Task 13) — `CoquiEngine.clone_voice` (main.py) writes the
    normalised reference clip here as `<latents-basename>.derive-src.tmp.wav`
    beside the `.pt`, feeds it to `get_conditioning_latents` (which takes an
    audio PATH, not an array), then deletes it in a `finally` on every
    testable path. It SURVIVES a hard/external process kill, though — the
    one on-disk XTTS clone artifact that isn't cleaned up by the happy path
    — so `purgeCloneArtifacts` must attempt-delete it too (tolerating
    not-found) for Property 2 ("erasure is total") to hold: this is the
    real person's source audio, not a derived artifact. Same sanitisation as
    `xttsVoiceLatentsPath`, so this always names the exact sibling file the
    sidecar would have written for the same `name`. */
export function xttsVoiceDeriveSrcTmpWavPath(name: string): string {
  const p = join(xttsVoicesDir(), `${sanitizeIdSegment(safeSegment(name))}.derive-src.tmp.wav`);
  assertContained(xttsVoicesDir(), p);
  return p;
}

/** fs-38 Wave 1 — workspace-level voice-library manifest jail. Each library
    entry gets its own directory keyed by voiceUuid, holding `voice.json` (the
    manifest, see workspace/voice-library.ts) plus future per-entry sidecar
    assets (sample audio, etc.). Shared across every book, so it lives at the
    workspace root, sibling to voices/qwen. */
export function voiceLibraryDir(): string {
  return join(WORKSPACE_ROOT, 'voice-library');
}

/** Plan 102 — workspace-level chapter-generation queue. ONE file holds the
    cross-book queue so the user can mix-and-match order across books in a
    single ordering (e.g. "regenerate these 2 chapters of Book 1, then these
    5 of Book 5, then all of Book 6") without the server needing to
    aggregate-and-reconcile on every read. Sibling to voices.json at the
    workspace root. */
export function queueJsonPath(): string {
  return join(WORKSPACE_ROOT, '.queue.json');
}

/** #3713 / PR #4004 pass 3 — the repaired-id write gate's persistence (no expiry)
    (`workspace/repaired-book-gate.ts`). Workspace-root sibling to `.queue.json`. */
export function repairedBookGateJsonPath(): string {
  return join(WORKSPACE_ROOT, '.repaired-book-gate.json');
}

/** srv-33 — workspace-level per-device access tokens (companion multi-device
    pairing + revoke, layered on srv-20's shared secret). One file holds every
    paired device's record `{ id, label, tokenHash, createdAt, lastSeenAt?,
    revoked? }`; sibling to voices.json at the workspace root. */
export function deviceTokensJsonPath(): string {
  return join(WORKSPACE_ROOT, 'device-tokens.json');
}

/** srv-2 — workspace-level backup jail. Per-book state.json snapshots live at
    `<WORKSPACE_ROOT>/.backups/<bookId>/<YYYYMMDD-HHMMSS>.json` — OUTSIDE the
    book folder so a book move/delete doesn't take its history with it, and so
    every snapshot sits in one place the user can browse/copy. */
export function backupsRootDir(): string {
  return join(WORKSPACE_ROOT, '.backups');
}

export function bookBackupsDir(bookId: string): string {
  const p = join(backupsRootDir(), sanitizeIdSegment(safeSegment(bookId)));
  assertContained(backupsRootDir(), p);
  return p;
}

/** fs-20 — workspace-level telemetry jail. Per-run resource telemetry (RTF,
    VRAM, host RAM per chapter) is appended as JSONL to
    `<WORKSPACE_ROOT>/.telemetry/resource-telemetry.jsonl`. Sibling to
    `.backups` at the workspace root so it spans every book and survives a
    single book's move/delete; the admin console's trend panel reads it back. */
export function telemetryDir(): string {
  return join(WORKSPACE_ROOT, '.telemetry');
}

/** #6599 — the resumable analysis cache (store/analysis-cache.ts), one
    `<manuscriptId>.json` per book. In the library, not the install folder, so an
    in-app update keeps half-analysed books. Scripts spell the same name in
    scripts/lib/resolve-workspace.mjs. */
export function analysisCacheDir(): string {
  return join(WORKSPACE_ROOT, '.analysis-cache');
}

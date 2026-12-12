/* Inbox/outbox file paths used for traceability. The Gemini analyzer
   writes the prompt that went to the model into the inbox and writes the
   raw JSON response into the outbox so a developer can reproduce a
   particular run from disk. The historical manual file-drop "cowork"
   analyzer used the same paths to coordinate human responses; that
   analyzer is gone, so awaitOutbox + chokidar are gone too. */

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeSegment, assertContained, sanitizeIdSegment } from '../util/safe-path.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HANDOFF_ROOT = resolve(__dirname, '..', '..', 'handoff');
const INBOX = join(HANDOFF_ROOT, 'inbox');
const OUTBOX = join(HANDOFF_ROOT, 'outbox');

/* Handoff key identifying the slice of work the inbox/outbox pair carries.
   Literal types instead of free strings so callers can't typo a key.
   `1-ch{n}` is per-chapter Phase 0a cast detection (the current flow);
   plain `1` is the legacy whole-book stage 1 (kept for back-compat).
   `emotion-ch{n}` is the fs-33 emotion-only backfill pass.
   `escalation-ch{n}-w{n}` is the srv-59 flagged-window attribution-escalation
   pass (Task 9) — the window suffix keys each of a chapter's escalated
   conversation windows separately, so a chapter with N queried windows
   leaves N sets of forensics on disk instead of only the last one (#1483).
   `2-ch{n}-c{n}` is the SAME fix for stage 2 (#2324): a large chapter is
   attributed in sections by runStage2ChapterChunked, and every section — plus
   every coverage retry and every adaptive re-split — used to call writeInbox
   under a bare `2-ch{n}`, whose first act is to rm the previous response. So a
   chapter attributed in 4 sections left forensics for section 4 only, and the
   #2306 investigation found every recorded prompt was a LAST chunk (the ones
   that don't fail). The suffix is the per-chapter CALL sequence, not the
   section index, so a retried section and its original are both preserved. */
export type HandoffKey =
  | '1'
  | `1-ch${number}`
  | '2'
  | `2-ch${number}`
  | `2-ch${number}-c${number}`
  | `c2-ch${number}`
  | `c2-ch${number}-c${number}`
  | `f2-ch${number}`
  | `f2-ch${number}-c${number}`
  | `emotion-ch${number}`
  | `review-ch${number}`
  | `instruct-ch${number}`
  | `escalation-ch${number}-w${number}`
  | `nonstory-ch${number}`;

/** #2324 — the stage-2 handoff key for ONE model call. Shared by both engines
    so the naming rule has a single home (`gemini.ts` and `ollama.ts` had
    byte-identical copies of the old one-liner). `seq` is StageCall's
    `stage2CallSeq`: absent means this call's first attempt, which keeps the
    historical `2-ch{n}` filename byte-for-byte; present numbers the call.

    #2342 item 6 made this NOT a chunked-vs-single-call signal: a single-call
    chapter's own coverage retries are numbered from the same counter a
    chunked chapter's sections use (`stage2-chunk.ts`'s shared `callSeq`), so
    a single-call chapter that retried once also writes `2-ch{n}-c1` — you
    can no longer tell from the filename alone whether `-c1` means "this
    chapter's first section" or "this chapter's first retry". The suffix only
    guarantees each call's own forensics survive without a later call
    overwriting them; it says nothing about which call PRODUCED it. */
export function stage2HandoffKey(chapterId: number, seq?: number): HandoffKey {
  return seq === undefined ? `2-ch${chapterId}` : `2-ch${chapterId}-c${seq}`;
}

/** #2366 (plan 298) — the key of a numbered-units stage-2 call. Its own, because
    writeInbox removes the previous reply under a key: a full-text fallback under
    `2-ch{n}` must not delete the units reply that explains it. */
export function stage2UnitsHandoffKey(chapterId: number, seq?: number): HandoffKey {
  return seq === undefined ? `c2-ch${chapterId}` : `c2-ch${chapterId}-c${seq}`;
}

/** #2366 (plan 298) - the key of the shadow-mode CONTROL call (fullB): the same
    full-text prompt as fullA, a second time. Its own key, because writeInbox removes
    the previous reply under a key and fullA already owns `2-ch{n}`. The `f2` prefix
    keeps `-stagef2-ch{n}.json` out of every stage-2 reply matcher. */
export function stage2ControlHandoffKey(chapterId: number, seq?: number): HandoffKey {
  return seq === undefined ? `f2-ch${chapterId}` : `f2-ch${chapterId}-c${seq}`;
}

async function ensureDirs(): Promise<void> {
  await mkdir(INBOX, { recursive: true });
  await mkdir(OUTBOX, { recursive: true });
}

export function inboxPath(manuscriptId: string, key: HandoffKey): string {
  const p = join(INBOX, `${sanitizeIdSegment(safeSegment(manuscriptId))}-stage${key}.md`);
  assertContained(INBOX, p);
  return p;
}

export function outboxPath(manuscriptId: string, key: HandoffKey): string {
  const p = join(OUTBOX, `${sanitizeIdSegment(safeSegment(manuscriptId))}-stage${key}.json`);
  assertContained(OUTBOX, p);
  return p;
}

/** #2366 (plan 298) - where a shadow-mode record lives, named after the units key it
    belongs to (`<m>-stagec2-ch{n}[-c{seq}].shadow.json`). Never matches the stage-2
    reply patterns (`stage2...-ch{n}.json`, REPLY_NAME). A later run of the same
    chapter asks for `run` 2, 3, ... (`....r2.shadow.json`) rather than overwrite. */
export function shadowRecordPath(manuscriptId: string, key: HandoffKey, run = 1): string {
  const tag = run > 1 ? `.r${run}` : '';
  const p = join(OUTBOX, `${sanitizeIdSegment(safeSegment(manuscriptId))}-stage${key}${tag}.shadow.json`);
  assertContained(OUTBOX, p);
  return p;
}

export function errorPath(manuscriptId: string, key: HandoffKey): string {
  const p = join(OUTBOX, `${sanitizeIdSegment(safeSegment(manuscriptId))}-stage${key}.errors.json`);
  assertContained(OUTBOX, p);
  return p;
}

/* Forensic record of a model response that failed parse/validation. Lives
   alongside the structured `errors.json` so a developer can open the
   actual bytes (e.g. byte 1365 line 46 col 37) and diagnose what tripped
   the parser. `attempt` is 1 or 2 — both attempts get their own file when
   they fail, so a partial-success retry preserves the first attempt's text
   for comparison. */
export function rawAttemptPath(manuscriptId: string, key: HandoffKey, attempt: 1 | 2): string {
  const p = join(OUTBOX, `${sanitizeIdSegment(safeSegment(manuscriptId))}-stage${key}.attempt${attempt}.raw.txt`);
  assertContained(OUTBOX, p);
  return p;
}

export async function writeInbox(
  manuscriptId: string,
  key: HandoffKey,
  body: string,
): Promise<string> {
  safeSegment(manuscriptId);
  await ensureDirs();
  const path = inboxPath(manuscriptId, key);
  // Clean any stale outbox so a stale dropped file can't masquerade as fresh.
  await rm(outboxPath(manuscriptId, key), { force: true });
  await rm(errorPath(manuscriptId, key), { force: true });
  await rm(rawAttemptPath(manuscriptId, key, 1), { force: true });
  await rm(rawAttemptPath(manuscriptId, key, 2), { force: true });
  await writeFile(path, body, 'utf8');
  return path;
}

export { INBOX, OUTBOX };

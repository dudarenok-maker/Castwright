/**
 * srv-36 Centroid persistence — read/write of per-character centroid stats.
 *
 * Written by the aggregate orchestrator (aggregate.ts) after building each
 * character's centroid; read by the repair route (Task 13) to retrieve the
 * character's `cleanMean` for the accept-check.
 *
 * File: `<bookDir>/audio/render-integrity.centroids.json`
 * (sibling to the audio/ folder's chapter files, found via audioDir helper)
 *
 * Null on ENOENT — safe to call when no chapters have been scored yet.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomic } from '../../workspace/state-io.js';
import { audioDir } from '../../workspace/paths.js';

/** Identity of the voice an audition centroid was built from (#1969). */
export interface AuditionVoiceRef {
  /** Resolved voice name actually sent to the provider (snapshot resolvedVoiceName, #1972). */
  voiceName: string;
  /** The TTS model key the audition rendered under. */
  modelKey: string;
  /** Book language the audition rendered in (#1951). Optional — pre-#1951 auditions carry none. */
  language?: string;
  /** Whether the voice is a clone on this engine. Always present on built rows. */
  cloned?: boolean;
}

/** Per-character centroid stats persisted across the book's render-integrity pass. */
export interface CharacterCentroid {
  characterId: string;
  /** L2-normalized centroid vector (number[] for JSON round-trip). */
  centroid: number[];
  /** Mean cosine of the anchor-eligible set against this centroid.
   *  Used as the accept-check threshold in the auto-fix route (Task 13). */
  cleanMean: number;
  /** Band boundary at the severe edge (E — severe-edge boundary).
   *  Only 'audition' referenceKind rows carry `bandMethod`. The field's presence/value
   *  distinguishes post-fix rows (trusted) from pre-fix rows (missing field = rebuild).
   *  - When `bandMethod` is 'percentile': a percentile-of-pool value (used on both
   *    real-anchor audition pools AND synthetic-only audition pools that were too dispersed
   *    for sigma calibration and fell back to percentile computation).
   *  - When `bandMethod` is 'synthetic-sigma': a sigma-based threshold computed from
   *    mean ± severeSigma × std (used only on tight synthetic-only audition pools). */
  pSevere: number;
  /** Band boundary at the inconclusive-band upper boundary (U — inconclusive-band upper boundary).
   *  Only 'audition' referenceKind rows carry `bandMethod`. The field's presence/value
   *  distinguishes post-fix rows (trusted) from pre-fix rows (missing field = rebuild).
   *  - When `bandMethod` is 'percentile': a percentile-of-pool value (used on both
   *    real-anchor audition pools AND synthetic-only audition pools that were too dispersed
   *    for sigma calibration and fell back to percentile computation).
   *  - When `bandMethod` is 'synthetic-sigma': a sigma-based threshold computed from
   *    mean ± bandSigma × std (used only on tight synthetic-only audition pools). */
  pBand: number;
  /** How this centroid was built:
   *  - 'in-book': from the character's own clean anchor segments (in-book mode)
   *  - 'audition': from the character's audition sample (Task 10 Option-B)
   *  - 'too-short': not enough clean segments; segments scored inconclusive */
  referenceKind: 'in-book' | 'audition' | 'too-short';
  /** #1969 / #3676 — the voice this centroid was computed under, recorded on 'audition' rows and
   *  on 'too-short' rows that had voice info, so resolveCharacterReference can tell when a voice
   *  reassignment has made the persisted reference stale. Absent on 'in-book' rows, on a legacy
   *  row written before this field existed, and on a 'too-short' row computed with no voice
   *  info. An 'audition' row with no recorded voice is treated as unknown and rebuilt; a
   *  'too-short' row with none is reused only while there is still no voice info. */
  auditionVoice?: AuditionVoiceRef;
  /** #3524 — the cast.json voice an 'in-book' row's anchors were pooled from (only lines
   *  rendered in the character's then-current voice count). Recorded only when the character
   *  had a current voice; absent on 'audition'/'too-short' rows and on legacy rows. Lets the
   *  qa-repair route tell when the in-book reference has gone stale after a voice change. */
  inBookVoiceName?: string;
  /** #3518 — the Qwen/TTS tier the anchors pooled into an 'in-book' row were rendered at: the one
   *  model key when every pooled anchor shares it, `IN_BOOK_MIXED_TIER` when they differ. Each anchor's
   *  tier is its own segment's `renderedModelKey` stamp (#4225), never a snapshot or chapter key. Absent
   *  when any pooled anchor's segment is unstamped (tier unknown), on 'audition'/'too-short' rows, and on
   *  a row written before this field existed. Absent / mixed means "no single tier": qa-repair drops the
   *  row. */
  inBookModelKey?: string;
  /** #3518 — on an 'audition' row, the tier of the REAL anchors blended into it (same uniform /
   *  `IN_BOOK_MIXED_TIER` / absent-when-unknown semantics as `inBookModelKey`), or
   *  `AUDITION_NO_ANCHORS` when it was built from fresh renders alone. The row is usable only when this
   *  is `AUDITION_NO_ANCHORS` or equals `auditionVoice.modelKey`. Absent on a legacy row (written before
   *  this field existed) and on non-audition rows: a legacy row that blended no anchors cannot be told
   *  from one that did, so ALL legacy audition rows fail closed until scoreBook rebuilds them. */
  auditionAnchorModelKey?: string;
  /** #3524 — marker on a 'too-short' row written for a character that has a current cast voice
   *  but NO rendered line in it yet (reassigned before any re-render, or rendered only on a
   *  fallback engine). It is a conclusive "nothing to check yet", not a reference: it takes the
   *  character off the qa-report's `charactersPending`, is never reused as a reference, and the
   *  next pass that finds a current-voice line rebuilds a real one over it. */
  noCurrentVoiceReference?: true;
  /** A36 fix — detection of pre-fix persisted audition rows. Records which band-computation
   *  method was used on post-fix audition centroid rows:
   *  - 'percentile': percentile-of-pool method (used on real-anchor paths, or on synthetic-only
   *    pools that triggered the dispersion fallback due to high std dev > 0.05).
   *  - 'synthetic-sigma': sigma-based method (mean ± sigma × std; used only on tight synthetic-only
   *    pools with low std dev ≤ 0.05).
   *  Pre-fix rows lack this field entirely — they are detected and rebuilt to apply the current
   *  band-computation logic. Only present on 'audition' referenceKind rows. */
  bandMethod?: 'percentile' | 'synthetic-sigma';
}

/** #3518 — `inBookModelKey` value for an in-book row whose pooled anchors span more than one tier.
 *  Never equal to a real model key, so a comparison against the current key can only fail. */
export const IN_BOOK_MIXED_TIER = 'mixed';

/** #3518 — `auditionAnchorModelKey` value for an audition row built from fresh renders only (no real
 *  anchor blended in), which has no anchor tier to disagree with the voice's. */
export const AUDITION_NO_ANCHORS = 'none';

/** #3518 — whether an audition row's blended real anchors were all rendered at the row's own tier.
 *  Shared by qa-repair's usability rule and scoreBook's reuse gate so the two cannot drift. */
export function auditionAnchorsMatchTier(row: CharacterCentroid): boolean {
  const stamp = row.auditionAnchorModelKey;
  if (stamp == null || row.auditionVoice == null) return false;
  return stamp === AUDITION_NO_ANCHORS || stamp === row.auditionVoice.modelKey;
}

const CENTROIDS_FILENAME = 'render-integrity.centroids.json';

function centroidsPath(bookDir: string): string {
  return join(audioDir(bookDir), CENTROIDS_FILENAME);
}

/** Write all character centroids atomically.
 *  `rows` is the full set for the book — overwrites any prior file. */
export async function writeCentroids(
  bookDir: string,
  rows: CharacterCentroid[],
): Promise<void> {
  const record: Record<string, CharacterCentroid> = {};
  for (const row of rows) {
    record[row.characterId] = row;
  }
  await writeJsonAtomic(centroidsPath(bookDir), record);
}

/** Read all character centroids.
 *  Returns null on ENOENT (no centroid file written yet). */
export async function readCentroids(
  bookDir: string,
): Promise<Record<string, CharacterCentroid> | null> {
  let raw: string;
  try {
    raw = await readFile(centroidsPath(bookDir), 'utf8');
  } catch (e) {
    if (e && (e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  return JSON.parse(raw) as Record<string, CharacterCentroid>;
}

/** #1969 sibling — is a persisted centroid usable to score a character given the
 *  character's CURRENT resolved voice name + model key. The caller
 *  (chapter-qa-repair.ts) derives BOTH the voice name and the model key from the
 *  CURRENT cast (#3449, #3518), never from the previous render's snapshot. Voice name staleness after a reassignment with no re-render is caught here
 *  (#3449). An in-book row is usable when it recorded NO `inBookVoiceName` (a legacy
 *  row, or one built when no current voice was known — kept as before, rebuilt with
 *  the field once a line is rendered in the current voice and `scoreBook` runs) or when that name equals the character's
 *  current voice; a recorded name that differs (or a missing current voice) means the
 *  anchors came from a voice the character no longer has and the row is dropped
 *  (#3524, settles #3517's in-book half). An in-book row is ALSO usable only when its
 *  recorded `inBookModelKey` (the tier every anchor pooled into it was rendered at, stamped
 *  by scoreBook) EXACTLY equals `currentModelKey` (#3518). A `mixed` stamp, an absent stamp
 *  (an anchor of unknown tier, or a row written before the stamp existed — fail closed, not
 *  grandfathered) and an unknown current key all drop the row; the next scoreBook pass
 *  rebuilds it with a stamp. An 'audition' row is
 *  usable ONLY when it recorded a voice identity AND that identity matches the
 *  character's current resolved voice/model — otherwise it is a stale reference
 *  (possibly for a voice the character no longer is) and must not be scored against. It must
 *  also pass `auditionAnchorsMatchTier` (#3518): every real anchor blended into it was rendered
 *  at the row's own tier.
 *  A null/absent current (no resolved voice or model key to compare) is never trusted.
 *  The repair seam passes `currentWire` (the character's current `cloned` flag + book
 *  language, #5766) so an audition row also has to agree on those, exactly like
 *  `matchesCurrentVoice` in aggregate.ts; a caller that omits it compares the voice
 *  name + model key only. `sameNames` (#6707): earlier names of the current voice
 *  (`readSameVoiceNames`), accepted in place of its name on either kind of row. */
export function auditionCentroidUsableForCurrent(
  row: CharacterCentroid,
  currentVoiceName: string | undefined,
  currentModelKey: string | undefined,
  currentWire?: { cloned: boolean; language: string | undefined },
  sameNames: string[] = [],
): boolean {
  const isCurrentName = (name: string) => name === currentVoiceName || sameNames.includes(name);
  if (row.referenceKind === 'in-book') {
    if (row.inBookModelKey == null || currentModelKey == null || row.inBookModelKey !== currentModelKey) return false;
    return row.inBookVoiceName == null || isCurrentName(row.inBookVoiceName);
  }
  if (row.referenceKind !== 'audition') return false; // incl. 'too-short'
  if (row.auditionVoice == null || currentVoiceName == null || currentModelKey == null) return false;
  if (!auditionAnchorsMatchTier(row)) return false;
  if (!isCurrentName(row.auditionVoice.voiceName) || row.auditionVoice.modelKey !== currentModelKey) return false;
  /* #5766 — when the caller passes the current wire identity, `cloned` and `language` are
     compared STRICTLY like `sameVoiceIdentity`: an audition recorded before a linked copy
     was read as cloned (or in another language) is stale, not merely re-scored later. */
  if (currentWire && (row.auditionVoice.cloned !== currentWire.cloned || row.auditionVoice.language !== currentWire.language)) return false;
  return true;
}

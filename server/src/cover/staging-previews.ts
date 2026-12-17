/* #4013 (plan 302) — what a staged import remembers about covers: the bytes the
   details screen has previewed (bounded, least recently used out) and the
   candidates the server found (bounded, oldest out). Lives and expires with the
   staging entry. */

import type { ChoiceKey, StagedCoverCandidate, StagedImport } from '../store/import-staging.js';
import { STANDALONES_SERIES } from '../workspace/paths.js';
import type { DesignedCoverInput } from './designed.js';

export type { ChoiceKey, StagedCoverCandidate };

/** `embedded` and `upload` are kept on top of this. */
const MAX_CANDIDATE_PREVIEWS = 8;
const MAX_CANDIDATES = 48;

/** The previewed bytes for `key`; reading them counts as a use. */
export function getPreview(entry: StagedImport, key: ChoiceKey): Buffer | undefined {
  const bytes = entry.coverPreviews?.get(key);
  if (bytes) {
    putPreview(entry, key, bytes);
    return bytes;
  }
  return key === 'embedded' ? entry.embeddedCover : undefined;
}

export function putPreview(entry: StagedImport, key: ChoiceKey, bytes: Buffer): void {
  const previews = (entry.coverPreviews ??= new Map<ChoiceKey, Buffer>());
  /* Re-insert, so the Map's order is the recency order. */
  previews.delete(key);
  previews.set(key, bytes);
  const candidates = [...previews.keys()].filter((k) => k.startsWith('candidate:'));
  for (const old of candidates.slice(0, -MAX_CANDIDATE_PREVIEWS)) previews.delete(old);
}

export function mergeCandidates(entry: StagedImport, list: StagedCoverCandidate[]): void {
  const known = (entry.coverCandidates ??= new Map<string, StagedCoverCandidate>());
  for (const candidate of list) {
    known.delete(candidate.id);
    known.set(candidate.id, candidate);
  }
  for (const id of [...known.keys()].slice(0, -MAX_CANDIDATES)) known.delete(id);
}

/** The one place the standalone rule lives: a standalone book draws no series. */
export function designedInputFromFields(
  fields: {
    title: string;
    author: string | null;
    series: string | null;
    seriesPosition: number | null;
    isStandalone: boolean;
    language: string | null;
  },
  gradient: [string, string],
): DesignedCoverInput {
  const standalone = fields.isStandalone || fields.series === STANDALONES_SERIES;
  const series = standalone ? null : fields.series || null;
  return {
    title: fields.title,
    author: fields.author,
    series,
    seriesPosition: series === null ? null : fields.seriesPosition,
    language: fields.language,
    gradient,
  };
}

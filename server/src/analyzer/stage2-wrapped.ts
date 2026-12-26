/* Which chapters with line breaks inside their paragraphs get the short stage-2 format
   on their joined text (#6301, plan 298 "Which sources are joined"). */

import type { ManuscriptFormat } from '../store/manuscripts.js';
import type { LanguageConventions } from './dialogue-structure/types.js';
import { joinWrappedLines, type JoinRefusal } from './wrapped-lines.js';

/** The page layouts a source is joined for: all of them, only the one with blank lines
    between paragraphs, or none.

    A source is in only when the join rule met its limits on real files of that kind.
    PDFs miss three of them, plain text without blank lines misses one, and `.md`, EPUB
    and MOBI files with broken lines were not measured. To turn PDFs on, set `'all'`. */
export const JOINED_LAYOUTS: Record<ManuscriptFormat, 'all' | 'blank-lines' | 'none'> = {
  plaintext: 'blank-lines',
  pdf: 'none',
  markdown: 'none',
  epub: 'none',
  mobi: 'none',
};

/** Blank-line blocks per joined paragraph, at least. About 1 where blank lines separate
    the paragraphs, far below where they only mark a page end. */
const MIN_BLOCKS = 0.6;

export type NotJoined = JoinRefusal | 'source' | 'language' | 'no-blank-lines';

/** The chapter with its lines joined, or why it stays on the long format. */
export function joinForUnits(
  body: string,
  conventions: LanguageConventions,
  source: ManuscriptFormat | undefined,
): { text: string } | { reason: NotJoined } {
  const layouts = source ? JOINED_LAYOUTS[source] : 'none';
  if (layouts === 'none') return { reason: 'source' };
  /* The rule was measured on English only. */
  if (conventions.language !== 'en') return { reason: 'language' };
  const joined = joinWrappedLines(body, conventions);
  if ('reason' in joined || layouts === 'all') return joined;
  const blocks = body.trim().split(/\n\s*\n/).length;
  const paragraphs = joined.text.split('\n\n').length;
  return blocks >= MIN_BLOCKS * paragraphs ? joined : { reason: 'no-blank-lines' };
}

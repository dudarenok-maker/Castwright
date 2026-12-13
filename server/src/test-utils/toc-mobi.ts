/* Synthetic legacy MOBI with a working TOC; no corpus bytes (#5734).

   Output chapters, in order: the title page, the TOC page, chapter A and chapter
   B. The TOC's two anchors point (by `filepos`) at chapter A and chapter B, so at
   extractor v4 they are titled "The Lamp at Dusk" / "The Long Tide"; below v4
   every chapter keeps its synthesized "Chapter N" title. Chapter B is the
   library's last chapter, so it also exercises the open-ended final spine entry. */
import { buildMinimalMobi } from './minimal-mobi.js';

export const TOC_MOBI_TITLES_V4 = ['Chapter 1', 'Chapter 2', 'The Lamp at Dusk', 'The Long Tide'];
export const TOC_MOBI_TITLES_LEGACY = ['Chapter 1', 'Chapter 2', 'Chapter 3', 'Chapter 4'];

/** `anchors` is the inner markup of the two TOC anchors (default: plain text);
    `bodies` is the markup of chapters A and B (default: one paragraph each);
    `toc` replaces the whole TOC page markup, with `{A}` / `{B}` standing for the
    `filepos=…` attribute of the anchors that point at chapters A and B. */
export function buildTocMobi(
  anchors: [string, string] = ['The Lamp at Dusk', 'The Long Tide'],
  bodies: [string, string] = ['<p>Chapter A body.</p>', '<p>Chapter B body.</p>'],
  toc?: string,
): Buffer {
  const PB = '<mbp:pagebreak/>';
  const W = '0000000000'; // a 10-digit placeholder, so filling the offsets in does not move anything
  const tocPage =
    toc?.replace('{A}', `filepos=${W}`).replace('{B}', `filepos=${W}`) ??
    `<p><a filepos=${W}>${anchors[0]}</a></p><p><a filepos=${W}>${anchors[1]}</a></p>`;
  const layout =
    `<html><head><guide><reference type="toc" title="Contents" filepos=${W} /></guide></head><body>Title page text.` +
    `${PB}${tocPage}` +
    `${PB}${bodies[0]}${PB}${bodies[1]}</body></html>`;
  // offsets of the three pagebreak tags, in order: before the TOC page, before chapter A, before chapter B
  const pbs: number[] = [];
  for (let i = layout.indexOf(PB); i >= 0; i = layout.indexOf(PB, i + 1)) pbs.push(i);
  const offs = pbs.map((n) => String(n).padStart(10, '0'));
  let k = 0;
  // reference -> TOC page, anchor 1 -> chapter A, anchor 2 -> chapter B
  const html = layout.replace(new RegExp(W, 'g'), () => offs[k++]);
  return buildMinimalMobi(html);
}

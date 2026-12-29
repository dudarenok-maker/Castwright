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
    `filepos=…` attribute of the anchors that point at chapters A and B (each
    may appear more than once). */
export function buildTocMobi(
  anchors: [string, string] = ['The Lamp at Dusk', 'The Long Tide'],
  bodies: [string, string] = ['<p>Chapter A body.</p>', '<p>Chapter B body.</p>'],
  toc?: string,
): Buffer {
  const PB = '<mbp:pagebreak/>';
  // 10-character placeholders, so filling the offsets in does not move anything
  const [T, A, B] = ['@@@TOCPAGE', '@@@CHAPT_A', '@@@CHAPT_B'];
  const tocPage =
    toc?.replaceAll('{A}', `filepos=${A}`).replaceAll('{B}', `filepos=${B}`) ??
    `<p><a filepos=${A}>${anchors[0]}</a></p><p><a filepos=${B}>${anchors[1]}</a></p>`;
  const layout =
    `<html><head><guide><reference type="toc" title="Contents" filepos=${T} /></guide></head><body>Title page text.` +
    `${PB}${tocPage}` +
    `${PB}${bodies[0]}${PB}${bodies[1]}</body></html>`;
  // offsets of the three pagebreak tags, in order: before the TOC page, before chapter A, before chapter B
  const pbs: number[] = [];
  for (let i = layout.indexOf(PB); i >= 0; i = layout.indexOf(PB, i + 1)) pbs.push(i);
  // filepos is a byte offset, so count UTF-8 bytes (a label may be non-ASCII)
  const offs = pbs.map((n) => String(Buffer.byteLength(layout.slice(0, n), 'utf8')).padStart(10, '0'));
  // reference -> TOC page, {A} -> chapter A, {B} -> chapter B
  const html = layout.replaceAll(T, offs[0]).replaceAll(A, offs[1]).replaceAll(B, offs[2]);
  return buildMinimalMobi(html);
}

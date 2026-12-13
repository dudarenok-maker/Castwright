/* Extractor version 3 parity (#5563, #5564).

   Version 3 changed what the parser emits for HTML emphasis that opens inside
   a word or on punctuation (#5563) and where quote pairing restarts (#5564).
   A book pinned below 3 must re-read byte-identically to the code before that
   change, because its persisted sentence offsets index into this text. The
   version-1/2 values below were recorded from `main` at 2f696284 (before PR
   #5572) by running its own `parseText` and `stripHtml` + quote detectors on
   these inputs; never regenerate them from this branch. */
import { describe, expect, it } from 'vitest';
import { buildEpub } from '../test-utils/empty-href-epub.js';
import { parseManuscript } from './index.js';

const HTML_BODY =
  '<p><span class="dropcaps">Q</span><em>UINCE went home.</em></p>\n' +
  '<p>She was listening to her<em>, that was the trouble</em>.</p>\n' +
  '<p>It was the worst<em>?</em> she asked.</p>\n' +
  '<p>"Roses are red,<br/>I love you!" she sang. He laughed!</p>\n' +
  '<p>Stray " quote here.</p>\n' +
  '<p>He saw "glimmers", as sick men do! Then left.</p>';

const TEXT =
  'Chapter 1\n\n' +
  '"I tell you it is true," cried the old man, "and you will see it\n' +
  'with your own eyes!" He struck the table. The cups jumped! "Now go."\n\n' +
  'Stray " quote here.\n\n' +
  'He saw "glimmers", as sick men do! Then left.\n';

const chapter = (body: string) =>
  `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>${body}</body></html>`;

/* Recorded from main (2f696284). */
const MAIN_EPUB_BODY =
  'Q[emphatic] UINCE went home.\n\n' +
  'She was listening to her[emphatic] , that was the trouble.\n\n' +
  'It was the worst[emphatic] ? she asked.\n\n' +
  '"[excited] Roses are red,\nI love you!" she sang. He laughed!\n\n' +
  'Stray " quote here.\n\n' +
  'He saw "glimmers"[excited] , as sick men do! Then left.';
const MAIN_TEXT_BODY =
  '"I tell you it is true," cried the old man, "[excited] and you will see it\n' +
  'with your own eyes!" He struck the table. The cups jumped! "Now go."\n\n' +
  'Stray " quote here.\n\n' +
  'He saw "glimmers"[excited] , as sick men do! Then left.';

async function bodies(version: number) {
  const epub = await parseManuscript({
    buffer: await buildEpub([chapter(HTML_BODY)]),
    fileName: 'x.epub',
    extractorVersion: version,
  });
  const text = await parseManuscript({ text: TEXT, fileName: 'x.txt', extractorVersion: version });
  /* A stored book re-reads its source file as a buffer (`buildManuscriptRecord`). */
  const file = await parseManuscript({
    buffer: Buffer.from(TEXT, 'utf8'),
    fileName: 'x.txt',
    extractorVersion: version,
  });
  expect(file.chapters.map((c) => c.body)).toEqual(text.chapters.map((c) => c.body));
  return { epub: epub.chapters.map((c) => c.body), text: text.chapters.map((c) => c.body) };
}

describe('extractor version 3 parity (#5563, #5564)', () => {
  it.each([1, 2])('version %i re-reads byte-identically to main', async (version) => {
    expect(await bodies(version)).toEqual({ epub: [MAIN_EPUB_BODY], text: [MAIN_TEXT_BODY] });
  });

  it('version 4 re-reads EPUB and text byte-identically to version 3 (#5734 changes only legacy MOBI titles)', async () => {
    expect(await bodies(4)).toEqual(await bodies(3));
  });

  it('version 3 rejoins split words, places tags after punctuation and pairs per paragraph', async () => {
    expect(await bodies(3)).toEqual({
      epub: [
        '[emphatic] QUINCE went home.\n\n' +
          'She was listening to her, [emphatic] that was the trouble.\n\n' +
          'It was the worst? she asked.\n\n' +
          '"[excited] Roses are red,\nI love you!" she sang. He laughed!\n\n' +
          'Stray " quote here.\n\n' +
          'He saw "glimmers", as sick men do! Then left.',
      ],
      text: [
        '"I tell you it is true," cried the old man, "[excited] and you will see it\n' +
          'with your own eyes!" He struck the table. The cups jumped! "Now go."\n\n' +
          'Stray " quote here.\n\n' +
          'He saw "glimmers", as sick men do! Then left.',
      ],
    });
  });
});

/* Bumped when the title-extraction parsers change in a way that could
   produce different chapter titles for an existing manuscript.

   Books on disk carry their last-seen version in
   `BookStateJson.chapterTitleParserVersion`. When that field is missing
   or lower than `CHAPTER_TITLE_PARSER_VERSION`, the book-state GET
   handler runs a non-destructive title refresh: parses the saved
   source file, replaces chapter titles (preserving slug, excluded
   flag, audio, analysis, etc.), and bumps the version. See
   `server/src/routes/book-state.ts` → `refreshChapterTitles`.

   History:
   - 1: pre-improvement (NCX-only EPUB titles, parseText-only PDF
        titles, no subtitle merge). Implicit when the field is absent.
   - 2: subtitle merge in text/markdown, EPUB <h1>/<h2> body fallback,
        PDF outline-based title replacement. */
export const CHAPTER_TITLE_PARSER_VERSION = 2;

/* Which extraction a manuscript's source file is read with (#4217). Unlike
   `CHAPTER_TITLE_PARSER_VERSION` this stamp PINS: a book keeps the extraction
   it was imported with, because persisted sentence offsets index into the
   extracted text. The value is threaded as the `extractorVersion` option from
   `parseManuscript` down to `stripHtml`, `tagHtmlEmphasis`, the raw-zip EPUB
   reader, `parseText` / `parsePdf` and the quote detectors in `audio-tags.ts`.

   History:
   - 1: the extraction before #4217. Implicit when the field is absent: only
        `</p>`, `<br>` and `<hr>` break, and raw-zip EPUB `href`/`src` values
        are not entity-decoded.
   - 2: #4217: the named block closers break paragraphs; raw-zip `href`/`src`
        are XML-entity-decoded (child 3).
   - 3: #5563: an HTML emphasis element that opens inside a word (drop cap,
        `un<em>believ</em>able`) rejoins the word with `[emphatic]` before it,
        and one that opens on punctuation after a word puts the tag after the
        punctuation (or drops it for a punctuation-only body). #5564: quote
        pairing restarts at every paragraph break (a blank line), in every
        format. #5572: an uppercase-`x` hex character reference (`&#X27;`)
        decodes, where earlier versions leave it literal. #5512: an empty (or
        whitespace-only) block element that sits inside a word (a lone first letter
        of its run before it, a letter or an apostrophe, literal or an entity
        such as `&#x2019;`, and a letter after it) is
        deleted before the closers break, so a spacer between a decorative
        first letter and the rest of its word no longer splits the word; any
        other empty block keeps its break.
   - 4: #5734: a legacy MOBI chapter's title comes from the book's own table of
        contents. The library's TOC entries are keyed by byte offset
        (`filepos:N`) and its spine ids are `'0'`, `'1'`, ..., so before this
        version the title lookup never matched and a titled chapter imported as
        "Chapter N" (or its body heading). From version 4 each `filepos` is
        resolved to the spine chapter containing it. A legacy MOBI body can change
        too: a chapter whose leading heading its new title does not contain keeps
        that heading in its body (v3 titled it with the heading and stripped it);
        a heading its new title contains is stripped at both versions. Books
        pinned to 1-3 keep their titles and bodies. AZW3 (KF8) is unchanged.
   - 5: #6046: a PDF whose chapter openers are bare numerals on their own line
        (an ascending run of at least three) has each rewritten to `Chapter N`
        before chapter detection (`normalizePdfText` in pdf.ts), so the book no
        longer collapses to one or two chapters. Only PDF output changes at 5;
        books pinned to 1-4 keep their text.
   - 6: #6074: a PDF with a trusted bookmark outline is split at its outline:
        the chapters are the outline's own (Part entries replaced by their
        children), each located in the text, and each heading line is rewritten
        to `Chapter N: <title>` before chapter detection. Used only when at
        least `OUTLINE_TRUST_RATIO` of the chapter entries are located, and the
        bare-numeral rewrite of 5 is then skipped; otherwise the version-5
        path runs unchanged. Only PDF output changes at 6; books pinned to 1-5
        keep their text.
   - 7: #6088: a PDF with no usable outline is split at its chapter-level
        typographic headings: the large or bold lines near the top of a page, of
        the one heading style that sits furthest apart (`detectTypoHeadings` in
        pdf-structure.ts), located and rewritten like an outline's. Used only
        when the result has more chapters than the version-6 result, and more
        than `bandChapters` (2) more; otherwise the version-6 text and
        titles stand. Only PDF output changes at 7; books pinned to 1-6 keep
        their text.
   - 8: #6118: three more PDF chapter splits over the version-7 result. A
        bookmark or heading that wraps onto two or three lines is found
        (`joinWrapped`); an outline that is not trusted as is, is tried with one
        leading number stripped from each title; and bold headings anywhere on
        the page are read (`detectAnywhereHeadings`). The last two replace the
        version-7 result only when they add more than `bandChapters` (2)
        chapters. Only PDF output changes at 8; books pinned to 1-7 keep their
        text.
   - 9: #6245: Japanese reading notes are dropped. HTML (EPUB, MOBI): the `<rt>`,
        `<rp>` and `<rtc>` of a `<ruby>` in a chapter that contains kana
        (`stripRubyReadings` in html-utils.ts), in body and title. A contents label
        that is the heading's own text loses its readings too. Text (#6314, also
        Markdown and PDF text, which goes through `parseText`): the `《kana》`
        readings, their `｜` or `|`, and the `［＃…］` notes; a table row keeps its
        `|`. In both, a base that cannot be read (an image, `※`, `〓`, a
        private-use character) gives way to its reading only when `readingCovers`
        (util/cjk.ts) says so; otherwise both stay. PDF outline titles are
        cleaned as the text is. Books pinned to 1-8 keep their text.
   - 10: #6321: speech printed in straight single marks gets the `[shouting]`,
        `[excited]` and `[hesitant]` tags that double-quoted speech gets, in a
        chapter that clearly prints its speech so (`audio-tags.ts`). Every format;
        books pinned to 1-9 keep their text.
   - 11: #6389: one curly or angle opening mark (`“`, `‘`, `«`) no longer stops the
        version 10 tags; each counts as an opening double mark does
        (`straight-single.ts`). Books pinned to 10 keep their text.
   - 12: #6537: a Markdown manuscript's leading block quote marks (`>`, nested ones
        too) are dropped from the body and from a subtitle merged into a heading; a
        line of marks alone becomes blank; speech marks `>…<` stay, and a byte order
        mark goes. Headings are detected as before, and a
        quoted Japanese table row keeps its bars (`markCellBars`). Only
        Markdown changes at 12; books pinned to 1-11 keep their text.
   - 13: #6733: a legacy MOBI filepos TOC label that is not a title is dropped
        (`isTitleLikeTocLabel` in mobi.ts), by seven rules: empty, too long (a
        numbered chapter label gets a higher limit),
        contents label, URL, footnote mark, line of dialogue, bare generic word.
        The chapter is then titled as version 3 titled it, and one whose label read
        as front matter is marked `frontMatterLabel`, so it is still left out. Only legacy MOBI
        titles (and a body heading a rejected label would have kept, see 4)
        change at 13; books pinned to 1-12 keep their text. */
export const LEGACY_EXTRACTOR_VERSION = 1;
export const MANUSCRIPT_EXTRACTOR_VERSION = 13;

/* Every extractor version from the legacy one to the current: what the parse
   worker parity harness (`scripts/parse-worker-parity.ts`) runs each book at. */
export function extractorVersionsUpToCurrent(): number[] {
  return Array.from({ length: MANUSCRIPT_EXTRACTOR_VERSION }, (_, i) => LEGACY_EXTRACTOR_VERSION + i);
}

/* The extractor version a book's source file is implicitly re-read with: its
   `state.json` stamp, or 1 when the stamp is absent (every pre-#4217 book). */
export function extractorVersionOf(state: { manuscriptExtractorVersion?: number }): number {
  return state.manuscriptExtractorVersion ?? LEGACY_EXTRACTOR_VERSION;
}

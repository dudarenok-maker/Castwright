---
status: stable
shipped: 2026-05-13
owner: null
---

# Upload (paste or file)

> Status: stable
> Key files: `src/views/upload.tsx`, `src/lib/api.ts` (`uploadManuscript`, `inferFormat`)
> URL surface: `#/new`
> OpenAPI ops: `POST /api/manuscripts`

## What this covers

The upload screen accepts either inline pasted text or a binary file drop (`.md/.markdown/.txt/.text/.epub/.pdf/.mobi/.azw3`). Format is inferred from filename extension; word count and byte size are computed locally for previewing. On submit, the server stores the manuscript and the app transitions to the analysing stage.

MOBI / AZW3 parsing is owned by [`52-mobi-parsing.md`](archive/52-mobi-parsing.md) — that
plan covers the parser module, DRM detection, and the extension-preserving
persist path. EPUB parsing (epub2 primary path + the namespace-prefixed-OPF
raw-zip fallback + the `UnusableEpubError` diagnostics) is owned by
[`archive/116-epub-parsing.md`](archive/116-epub-parsing.md). This plan owns the upload UI
surface only.

## Invariants to preserve

- `UploadArgs` requires `text` OR `file`; both real and mock throw "requires either `text` or `file`" if neither is supplied (`src/lib/api.ts:336, 394`).
- `inferFormat` recognises extensions `md|markdown|txt|text|epub|pdf|mobi|azw3` only (`src/lib/api.ts:65-78`). Unknown extensions return `null` and fall through to `'markdown'` default. `.azw3` maps to format `'mobi'` (shared parser identity); the original extension is preserved on persist by `server/src/routes/import.ts`, not by `inferFormat`.
- Word count = `text.trim().split(/\s+/).filter(Boolean).length`. Byte size = `file.size` for files, `new Blob([text]).size` for paste. These are computed client-side for preview; the server may recompute its own canonical value.
- The view never imports `mockXxx`/`realXxx` directly — it goes through `api.uploadManuscript` only (see `23-mock-toggle.md`).
- On successful upload, dispatches `manuscriptUploaded({ bookId, manuscriptId })` which transitions stage `'upload' → 'analysing'` (guarded by `ui-slice.ts:61-64`).
- **Analysis-model picker** — the "Analysis model" dropdown above the dropzone uses `<AnalysisModelPicker>` (`src/components/analysis-model-picker.tsx`), which wraps the shared `<SearchablePicker>` primitive. Trigger button shows the resolved label + chevron; clicking opens a portal popover with a "Search model…" autocomplete input and the same Gemini-then-Local Ollama groups (`MODEL_OPTION_GROUPS` from `src/lib/models.ts`) the legacy `<select>` + `<optgroup>` carried. Picks dispatch `uiActions.setSelectedModel(id)`. Touch-target rule (≥44 px on phone, plan 81) baked into the trigger button.
- **Markdown stores no block quote marks (#6537, extractor version 12).** `parseText` drops the leading `>` marks of a Markdown line, nested ones too (each behind up to 3 spaces, with or without a space after it); a line of marks alone becomes blank. A `>` elsewhere in a line stays, and plain text is untouched. German speech marks `>…<` and `>>…<<` that open a line stay: of a run of `>` sitting on a character, as many remain as there are `<` in the next angle mark of the same paragraph, when that mark is a `<` directly after a character and not an HTML tag; `> >Hallo<` loses only the quotation mark. A whole inner pair on one line is passed over (`>>Er sagte >nein< zu mir<<`). The opening mark of a speech is still lost when any other angle mark comes before its closer (`a > b`, `->`, an inner pair broken over two lines, a tag written `<b >`), when an inner quotation ends together with the speech (`>>Er sagte: >Nein!<<<`), or when it closes only in a later paragraph. A byte order mark does not protect the first line. `>90%`, `>= 5` and `>:(` at the start of a line, with nothing closing them, lose the mark, as CommonMark reads them. The format comes from the file extension, and the upload view sends pasted text as `pasted.md`, so a paste counts as Markdown. Headings are detected on the lines as written, so `> Chapter 3` splits as it did before and `> # Title` does not become the book title. In Japanese text, a quoted table row keeps its bars when the reading notes are dropped. Fenced code blocks are not recognised. Books pinned to 1-11 keep their text. Locked by `server/src/parsers/text.test.ts`.

## Acceptance walkthrough

Run `npm run dev:mock`. Open `#/new`.

1. **Paste a single paragraph** (e.g. "The morning broke over the cliffs.") → word count "5 words" appears below the textarea. Byte size matches `Blob` length.
2. **Click Continue with no text and no file** → button stays disabled (or surfaces an inline error). API is not called.
3. **Drop a `.txt` file** → format reads "plaintext". Word count populates from file contents (after read). **Drop a `.pdf`** → format reads "pdf". **Drop a `.unknownext` file** → format falls back to `'markdown'`.
4. **Drop a `.md` file containing `# Northern Star\n\nText…`** → preview title shows "Northern Star" (H1 heuristic; `mockUploadManuscript` matches `^#\s+(.+)$` on first line; `src/lib/api.ts:182-184`).
5. **Click Continue** → `POST /api/manuscripts` fires (FormData if file, JSON if text). Response carries `manuscriptId, format, title, wordCount, byteSize, uploadedAt, sourceText`.
6. **Stage transition** → URL becomes `#/books/<bookId>/analysing` (mock generates `bookId` server-side after analysis starts; the immediate transition uses `manuscriptUploaded` with `manuscriptId` only, then analyse → confirm assigns the canonical `bookId`).
7. **Server-side error (force `res.ok = false`)** → frontend throws `Error('Upload failed (<status>): <body>')`. UI surfaces the error inline; user can retry without losing their pasted text.

## Out of scope

- File parsing/extraction (EPUB unzip, PDF text extraction) — that's server-side, covered by the analyser plans implicitly.
- Drag-and-drop visual styling.
- Multi-file uploads — v1 is single-file only.

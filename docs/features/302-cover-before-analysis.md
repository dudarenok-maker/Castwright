---
status: draft
shipped: null
owner: null
---

# Cover before analysis Implementation Plan (#4013)

> Status: draft. The design was approved 2026-12-15. This plan is awaiting adversarial review.
> Key files: `server/src/cover/designed.ts` (new), `server/src/cover/fonts.ts` (new), `server/src/cover/cover-url.ts` (new), `server/src/cover/staging-previews.ts` (new), `server/src/routes/import-cover.ts` (new), `server/src/parsers/epub.ts`, `server/src/store/import-staging.ts`, `server/src/routes/import.ts`, `server/src/routes/cover.ts`, `server/src/cover/store.ts`, `server/src/routes/book-state.ts`, `server/src/workspace/scan.ts`, `server/src/routes/library-sync-manifest.ts`, `openapi.yaml`, `src/lib/api.ts`, `src/modals/cover-picker.tsx`, `src/views/confirm-metadata.tsx`, `src/views/analysing.tsx`, `apps/android/lib/src/data/cover_thumbnails.dart`
> URL surface: the upload → details ("Confirm book details") → Analysing flow; the cover picker everywhere it opens
> OpenAPI ops: `GET /api/import/{tempId}/cover/candidates`, `GET /api/import/{tempId}/cover/preview/{choiceKey}`, `POST /api/import/{tempId}/cover/upload`, `POST /api/books` (new `cover` field, `coverImageUrl` in the response), `POST /api/books/{bookId}/cover/designed`, `DELETE /api/books/{bookId}/cover` (now 200 + URL)

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Settle every new book's cover on the details screen before analysis starts. The cover comes from the EPUB's embedded cover, then an online match, then a server-rendered designed cover. That one `cover.jpg` is then shown on Analysing, the library, Listen, exports and the companion.

**Architecture:** Cover bytes are previewed and cached on the in-memory import staging entry. `POST /books` writes exactly the previewed bytes inside the existing creation span, or falls back to today's background fetch (`auto`), which ends in a designed render. The designed cover comes from `sharp` text rendering with bundled font files and a guard that refuses a silent font fallback. Cover URLs carry `?v=<fetchedAt>`, so every change is a new URL in the browser and on the companion.

**Tech Stack:** Node/Express + TypeScript server, `sharp` 0.35.6, yauzl/epub2 for EPUB, React 18 + RTK frontend, Flutter companion, Vitest, Playwright, flutter test.

**Spec:** [`docs/superpowers/specs/2026-12-15-cover-before-analysis-design.md`](../superpowers/specs/2026-12-15-cover-before-analysis-design.md). Read it before any task. This plan argues from it.

## Benefit / Rationale

- **User:** a new book looks finished from the first screen. Its cover is visible and changeable before the long analysis, and it is never blank in an audiobook player.
- **Technical:** an EPUB's own cover is used (exact, offline), and a cover change now reaches the browser and the companion immediately. This fixes today's 1-hour browser cache and the companion's forever cache.
- **Architectural:** every book created through the details screen has a `cover.jpg`. `coverImage.source` gains `epub` and `designed`, and reserves `generated` for #5958.

## Global Constraints

- Fonts: Lora (OFL) for Latin and Cyrillic; Noto Serif CJK SC and JP (OFL) for `zh` and `ja`. Ship **static TTF/OTF, never woff2**. No runtime font CDN (#698). General Sans is never baked into an image.
- Designed cover: **1600×1600 JPEG**, centred type block, a deterministic two-stop gradient from `bookId`. The series line is language-neutral: `<series> · <position>`, with no "Book N of".
- No network fetch and no render inside `withBookPathClaim`. `state-json` is a leaf lock: never call `updateStateAtDir`/`patchStateCover` inside the creation span.
- New route errors go through `requestFailureMessage` / `requestFailureMessageFs`. No raw `(e as Error).message` in a 5xx body.
- Type shapes come from `openapi.yaml`. Run `npm run openapi:types` after every edit to it, and never hand-write `src/lib/api-types.ts`.
- Mock mode stays whole: every new `api.*` call has a `src/mocks` counterpart.
- Touch targets: `min-h-[44px] fine-pointer:min-h-0` (plus `min-w-[44px] fine-pointer:min-w-0` for icon-only controls).
- Cover sources must never fail an import or a Confirm, except for the explicit `cover_preview_expired` 409.
- Staging preview cache: at most **8** previews per entry, plus `embedded` and `upload`. The oldest non-embedded preview is evicted first, and the 30-minute entry expiry is kept.
- Embedded-cover zip entries larger than the existing 5 MB download cap (`MAX_COVER_BYTES` in `cover/store.ts`, exported rather than duplicated) are dropped **before** decode.
- Commit subjects follow `<type>(<scope>): <subject>`. Every task is one commit, or more if a task says so.

## Review Focus

1. **SVG or other non-raster EPUB cover.** The EPUB declares `cover-image` on an `image/svg+xml` item. Expected: the cover is ignored (the SVG loader stays unreachable, as #3533 decided for uploads), and the import continues to the online search. The test is in Task 4.
2. **A title the chosen font cannot draw.** For example, a Greek or Hebrew title on an `en` book, or Japanese text in a book whose language is `en`. Expected: the cmap check fails and the render throws `DesignedCoverError('glyphs')`. The caller leaves the gradient. A cover with missing-glyph boxes or borrowed system-font glyphs never ships. The test is in Task 1.
3. **A server restart (or 30-minute expiry) between preview and Confirm.** Expected: Confirm answers 409 `cover_preview_expired`. The client re-requests the preview once and re-confirms. If that also fails, it sends `auto` and shows the inline note. The book is never created with a cover the user did not see. The tests are in Tasks 6 and 10.
4. **Renaming a book with a designed cover.** A title edit moves the folder (`moveBookFolder`). Expected: the re-rendered cover lands in the **new** folder with the new title, the URL version changes, and the old folder is not recreated. The test is in Task 8.
5. **A title with no spaces.** A 60-character single word, or a CJK title (CJK has no spaces). Expected: it wraps by character, stays inside the margins, and gives identical line breaks on every OS. The test is in Task 1.

---

## File structure

| File | Responsibility |
|---|---|
| `server/assets/fonts/` (new) | Bundled `Lora-Regular.ttf`, `Lora-SemiBold.ttf`, `NotoSerifSC-SemiBold.otf`, `NotoSerifJP-SemiBold.otf`, plus `OFL.txt` |
| `server/src/cover/fonts.ts` (new) | Resolves the asset dir from `src` or `dist`. Picks the font by language. Runs the cmap coverage check and the font-loaded probe. |
| `server/src/cover/designed.ts` (new) | `renderDesignedCover` |
| `server/src/cover/cover-url.ts` (new) | `coverImageUrlFor(bookId, coverImage)`, the single place a cover URL is minted |
| `server/src/cover/staging-previews.ts` (new) | The preview cache on `StagedImport` (keys, cap, eviction) |
| `server/src/routes/import-cover.ts` (new) | The three staging routes |
| `server/src/parsers/epub-cover.ts` (new) | Locates and reads the embedded cover from the zip |

---

### Task 1: Font spike, bundled fonts and the designed-cover renderer

**Files:**
- Create: `server/assets/fonts/*` (see the table above; fetched from the upstream Google Fonts / Noto GitHub releases, static instances only)
- Create: `server/src/cover/fonts.ts`, `server/src/cover/designed.ts`
- Test: `server/src/cover/designed.test.ts`, `server/src/cover/fonts.test.ts`
- Modify: `scripts/build-release-zip.mjs` (include `server/assets/**`), `server/package.json` `files` if present

**Interfaces:**
- Produces:
  - `type CoverScript = 'latin' | 'cjk-sc' | 'cjk-jp'`
  - `fontForLanguage(language: string | null): { script: CoverScript; regular: string; heading: string; family: string }`, returning absolute file paths
  - `assertFontLoaded(font): Promise<void>`, memoised per font path
  - `coversText(fontPath: string, text: string): boolean`
  - `class DesignedCoverError extends Error { kind: 'font' | 'glyphs' }`
  - `renderDesignedCover(input: { bookId: string; title: string; author: string | null; series: string | null; seriesPosition: number | null; language: string | null }): Promise<Buffer>`, a JPEG
  - `warmDesignedCover(): Promise<void>`, called once from server start in `server/src/index.ts`

- [ ] **Step 1: Spike (stop condition).** Write `designed.test.ts`'s cross-OS case first. Render the fixed titles `["The Coalfall Commission", "Угольная комиссия", "煤落委托书", "石炭落ちの依頼", "Supercalifragilisticexpialidociouslyunbreakable"]`, and assert `assertFontLoaded` passes and the computed line breaks equal the committed snapshot `designed.linebreaks.json`. Push the branch and run `gh workflow run cross-os.yml --ref <branch>`.
  - **Pass:** the guard is green and the line breaks are identical on ubuntu, macOS and windows. Pixel identity is not required.
  - **Any other result: stop and report to the controller.** The glyph-to-path fallback is a design change.
- [ ] **Step 2: Write the failing unit tests**
  - `renders a 1600x1600 JPEG`: `sharp(buf).metadata()` → `{ format: 'jpeg', width: 1600, height: 1600 }`.
  - `guard fires on woff2`: point Lora at `public/fonts/lora-400.woff2` → rejects `DesignedCoverError` with `kind: 'font'`. Mutation check: this test must fail if the guard is removed.
  - `guard fires on a missing path` → `kind: 'font'`.
  - `glyph check refuses a Greek title on an en book` (`'Ἰλιάς'`) → `kind: 'glyphs'`. This is Review Focus 2.
  - `zh title uses Noto SC; ja title uses Noto JP`: assert `fontForLanguage('zh').script === 'cjk-sc'` and `('ja') === 'cjk-jp'`, and that both render without throwing.
  - `long unbroken word stays in bounds`: the text layer width is ≤ 1600 − 2×margin. This is Review Focus 5.
  - `series line is language-neutral`: with series `'The Kettle Saga'` and position `2`, the composed series string is `'The Kettle Saga · 2'`. Expose `composeSeriesLine` for the test.
  - `empty author renders`.
  - `same bookId → same gradient; different bookId → (usually) different`.
- [ ] **Step 3: Run the tests to confirm they fail.** Run `cd server && npx vitest run src/cover/designed.test.ts src/cover/fonts.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 4: Implement `fonts.ts` and `designed.ts`**
  - Text goes through `sharp({ text: { text, font: family, fontfile, width, align: 'centre', rgba: true, wrap: 'word-char' } })`, composited over an SVG `linearGradient` background.
  - The font-loaded probe renders `"Hamburgefonstiv"` with the bundled `fontfile` and with a deliberately unmatched family. If the two raw buffers are equal, the font did not load.
  - The cmap check reads the font's cmap with a tiny parser. A pure-JS approach is preferred, such as reading the `cmap` table via `fontkit`, but **only if it is already a transitive dependency**. Otherwise hand-parse format 4/12 cmap subtables. Do not add a new dependency without asking the controller.
  - The palette lives in a `COVER_GRADIENTS` constant with a comment naming the `src/styles.css` tokens it mirrors.
- [ ] **Step 5: Run the tests to confirm they pass.** Run the same command. Expected: PASS.
- [ ] **Step 6: Commit** `feat(server): designed cover renderer with bundled fonts (#4013)`.

### Task 2: Versioned cover URLs and the new source values (server + OpenAPI)

**Files:**
- Create: `server/src/cover/cover-url.ts`, test `cover-url.test.ts`
- Modify:
  - `server/src/workspace/scan.ts:762-769`, the `coverImage.source` union at `:196`
  - `server/src/routes/library-sync-manifest.ts:139-142`
  - `server/src/routes/cover.ts`: the POST/upload responses
  - `server/src/cover/sources/types.ts`: `CoverSource` gains `'epub'`
  - `openapi.yaml`: the `CoverCandidate.source` enum (~`:7409`), the book state `coverImage.source`, and the `coverImageUrl` description
  - `src/lib/api-types.ts` (generated)

**Interfaces:**
- Produces:
  - `coverImageUrlFor(bookId: string, coverImage: { fetchedAt?: string; uploadedAt?: string } | undefined): string`, which returns `/api/books/<id>/cover?v=<encodeURIComponent(fetchedAt ?? uploadedAt ?? '0')>`
  - `CoverImageSource = 'openlibrary' | 'apple' | 'google' | 'local' | 'epub' | 'designed'`
- Every writer of `coverImage` from here on sets `fetchedAt` to the write time. That includes uploads, which already set `uploadedAt`; they now set both.

- [ ] **Step 1: Failing tests**
  - `coverImageUrlFor` includes `?v=` and changes when `fetchedAt` changes.
  - scan test: the `coverImageUrl` of a book with a cover contains `?v=`.
  - sync-manifest test: `coverUrl` contains the same `?v=`.
- [ ] **Step 2: Run the tests.** Run `cd server && npx vitest run src/cover/cover-url.test.ts src/workspace/scan.test.ts src/routes/library-sync-manifest.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Replace the three hand-built URL strings with `coverImageUrlFor`. Edit `openapi.yaml`, then run `npm run openapi:types`.
- [ ] **Step 4: Run the tests above, then `npm run typecheck`.** Expected: PASS. Fix any frontend `SOURCE_LABEL` exhaustiveness error by adding `epub: 'Your EPUB'`.
- [ ] **Step 5: Commit** `feat(server,frontend): versioned cover URLs and epub/designed cover sources (#4013)`.

### Task 3: Companion refreshes its thumbnail when the cover version changes

**Files:**
- Modify:
  - `apps/android/lib/src/domain/library_tree.dart` (`LibraryBook` gains `final String? coverUrl`)
  - `apps/android/lib/src/data/sync_controller.dart:85-92,201` (pass `b.coverUrl`)
  - `apps/android/lib/src/data/cover_thumbnails.dart:51-62`
  - `apps/android/lib/src/ui/library_home_screen.dart:153-163`
- Test: `apps/android/test/data/cover_thumbnails_test.dart`

**Interfaces:**
- Produces: `Future<String> ensureThumbnail(String bookId, {String? coverUrl})`. The thumbnail file is `thumbs/<bookId>-<v>.jpg`, where `v` is the `v` query parameter of `coverUrl`, or `'0'`.
  - A cached path is reused only if its version suffix equals `v`.
  - On a mismatch it re-fetches, writes the new file and deletes the old one.

- [ ] **Step 1: Failing tests**
  - `re-fetches when the cover version changes`: the first call with `?v=a` fetches once; a second call with `?v=a` fetches zero more times; a call with `?v=b` fetches again and the old file is deleted.
  - `legacy coverUrl without v still caches`.
- [ ] **Step 2: Run** `cd apps/android && flutter test test/data/cover_thumbnails_test.dart`. Expected: FAIL.
- [ ] **Step 3: Implement.** In `library_home_screen.dart`, key `_covers` by `bookId + coverUrl`, so a version change re-runs `_loadCovers` for that book.
- [ ] **Step 4: Run the test, then `flutter analyze`.** Expected: PASS, no issues.
- [ ] **Step 5: Commit** `fix(app): refresh cover thumbnail when the cover version changes (#4013)`.

### Task 4: EPUB embedded cover → staging

**Files:**
- Create: `server/src/parsers/epub-cover.ts`, test `epub-cover.test.ts`, and fixture EPUBs under `server/src/parsers/__fixtures__/covers/` (built by a small committed script `make-cover-fixtures.mjs`, so they are reproducible)
- Modify:
  - `server/src/parsers/epub.ts` (both the epub2 path and the raw-zip fallback call `extractEpubCover`)
  - `ParsedManuscript` in `server/src/parsers/text.ts` (optional `embeddedCover?: Buffer`)
  - `server/src/store/import-staging.ts`
  - `server/src/routes/import.ts` (`POST /import` puts it on staging; the response gains `hasEmbeddedCover: boolean`)
  - `openapi.yaml`
- Export `MAX_COVER_BYTES` from `server/src/cover/store.ts`.

**Interfaces:**
- Produces: `extractEpubCover(zip: Buffer): Promise<Buffer | null>`. It returns normalised JPEG bytes via `cover/reencode.ts`, or `null`, and never throws. `StagedImport.embeddedCover?: Buffer`.

- [ ] **Step 1: Failing tests.** One per case, each asserting a decodable JPEG or `null`:
  - epub3 `properties="cover-image"` → JPEG
  - epub2 `<meta name="cover" content="<id>">` → JPEG
  - epub2 meta whose content is an href → JPEG
  - guide-only `<reference type="cover">` → JPEG (the first `<img>`/`<image>` of the referenced XHTML)
  - no cover → `null`
  - corrupt image bytes → `null`
  - entry > `MAX_COVER_BYTES` → `null`, **without** decoding (spy on the reencode helper and assert it was not called)
  - `image/svg+xml` cover item → `null` (Review Focus 1)
  - a raw-zip-fallback EPUB (`opf:`-prefixed) with a cover → JPEG
- [ ] **Step 2: Run** `cd server && npx vitest run src/parsers/epub-cover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Only `image/jpeg` and `image/png` media types are accepted.
- [ ] **Step 4: Run the tests.** Expected: PASS. Then run `npx vitest run src/parsers/` to confirm no other parser test changed.
- [ ] **Step 5: Commit** `feat(server): extract the EPUB's embedded cover at import (#4013)`.

### Task 5: Staging preview cache and the staging cover routes

**Files:**
- Create: `server/src/cover/staging-previews.ts`, `server/src/routes/import-cover.ts`, and tests for each
- Modify:
  - `server/src/store/import-staging.ts` (`coverPreviews`, `coverCandidates`)
  - `server/src/app.ts` (mount the router)
  - `openapi.yaml`
  - `src/lib/api.ts` (real and mock: `findStagedCoverCandidates`, `stagedCoverPreviewUrl`, `uploadStagedCover`)
  - `src/mocks/canned-data.ts`

**Interfaces:**
- Consumes: `aggregateCovers`, `fetchCoverJpeg`, `renderDesignedCover` (Task 1), `validateUpload`/`encodeUploadedCover` (`cover/upload.ts`).
- Produces:
  - `type ChoiceKey = 'embedded' | 'upload' | \`candidate:${string}\` | \`designed:${string}\``
  - `designedKey(input: { title; author; series; seriesPosition; language }): ChoiceKey`, a sha1 of the joined fields, truncated to 12 characters
  - `getPreview(entry, key): Buffer | undefined`
  - `putPreview(entry, key, bytes): void`, which enforces the cap and eviction
  - Routes:
    - `GET /api/import/:tempId/cover/candidates?title=&author=` → `{ candidates: CoverCandidate[] }`. The embedded cover comes first as `{ id: 'embedded', source: 'epub', coverUrl: '/api/import/<tempId>/cover/preview/embedded' }`. Other candidates keep their provider URL for grid thumbnails. The server stores the full candidate list on the entry, keyed by id.
    - `GET /api/import/:tempId/cover/preview/:choiceKey?title=&author=&series=&seriesPosition=&language=` → `image/jpeg`, `Cache-Control: no-store`. A candidate is downloaded from the **server-stored** URL only; an unknown candidate id is a 404. For `designed:*` it renders from the query fields and verifies the key matches them (400 if not).
    - `POST /api/import/:tempId/cover/upload` (multipart) → `{ choiceKey: 'upload' }`.
  - An unknown or expired `tempId` → 404 `{ error: 'staging_expired' }`.

- [ ] **Step 1: Failing tests**
  - The cap: a 9th candidate preview evicts the oldest, and never `embedded` or `upload`.
  - The preview of `candidate:x` never fetches a URL that was not stored by the candidates call (spy on `fetchCoverJpeg`).
  - A second preview of the same key does not re-download.
  - `no-store` header.
  - Designed key mismatch → 400.
  - Upload validation is reused (oversize → 413, the same code as the per-book upload).
  - Expired tempId → 404 `staging_expired`.
  - A 5xx body never contains a filesystem path (use the existing raw-error guard).
- [ ] **Step 2: Run** `cd server && npx vitest run src/cover/staging-previews.test.ts src/routes/import-cover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, then run `npm run openapi:types`.
- [ ] **Step 4: Run the tests, `npm run typecheck`, and `cd server && npx vitest run src/workspace/raw-error-body.guard.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(server,frontend): staging cover previews and routes (#4013)`.

### Task 6: `POST /books` writes the chosen cover; `auto` ends in a designed cover

**Files:**
- Modify:
  - `server/src/routes/import.ts:205-512`
  - `server/src/cover/store.ts` (`backgroundFetchCover`)
  - `openapi.yaml`
  - `src/lib/api.ts` (the `confirmBook` request and response types)
- Test: `server/src/routes/import.test.ts` (or the existing books-confirm test file), `server/src/cover/store.test.ts`

**Interfaces:**
- Consumes: `getPreview` (Task 5), `renderDesignedCover` (Task 1), `coverImageUrlFor` (Task 2).
- Produces:
  - Request `cover?: { kind: 'preview'; choiceKey: ChoiceKey; framing?: CoverFraming } | { kind: 'auto' }`
  - Response gains `coverImageUrl?: string`
  - New error 409 `{ error: 'cover_preview_expired' }`
  - `backgroundFetchCover` ends with `writeDesignedCover(bookId, hintDir)` on no match **and** on a failed download
  - `writeDesignedCover(bookId: string, hintDir: string): Promise<void>` in `cover/store.ts`. It renders outside the lock, and then, under `withBookOp`, writes the file and patches `coverImage = { source: 'designed', fetchedAt }`. It is best-effort and logs on `DesignedCoverError`.

- [ ] **Step 1: Failing tests**
  - `preview kind writes byte-identical bytes`: the bytes in `cover.jpg` equal the previewed bytes (compare a sha256), and `state.coverImage.source` matches the choice (`epub`, a candidate's source, `local` for an upload with framing persisted, or `designed`).
  - `preview kind makes no network call` (spy on `fetchCoverJpeg`: 0 calls during `POST /books`).
  - `no render or fetch inside the path claim`: wrap `withBookPathClaim` in a test spy that flags any `renderDesignedCover`/`fetchCoverJpeg` call made while it is held.
  - `missing preview key → 409 cover_preview_expired and nothing created` (no book folder). This is Review Focus 3, server half.
  - `auto and absent kinds run backgroundFetchCover`.
  - `backgroundFetchCover writes designed on no match`.
  - `backgroundFetchCover writes designed when the download fails`.
  - `the response coverImageUrl is the versioned /api/books URL`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Resolve the bytes from staging **before** `withBookPathClaim`.
  - Inside the span, write `cover.jpg` beside `manuscript.<ext>` and put `coverImage` in the initial `BookStateJsonWrite`.
  - Run `npm run openapi:types`.
- [ ] **Step 4: Run the tests, plus `npx vitest run src/workspace/` (the lock guard tests) and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): write the confirmed cover at book creation (#4013)`.

### Task 7: Per-book "Use designed cover", and Remove falls back to designed (server)

**Files:**
- Modify: `server/src/routes/cover.ts` (new `POST /:bookId/cover/designed`; `DELETE` now renders designed), `openapi.yaml`, `src/lib/api.ts` (`setDesignedCover`; `removeCover` returns `{ coverImageUrl }`)
- Test: `server/src/routes/cover.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/books/:bookId/cover/designed` → 200 `{ coverImageUrl }`
  - `DELETE /api/books/:bookId/cover` → 200 `{ coverImageUrl }` (designed)
  - On `DesignedCoverError`, `DELETE` falls back to today's behaviour: it clears the cover and answers 200 `{ coverImageUrl: null }`, so the client shows the gradient.

- [ ] **Step 1: Failing tests**
  - `designed route writes source designed and returns a versioned URL`.
  - `DELETE returns the designed URL and the file is a 1600x1600 JPEG`.
  - `DELETE with a renderer failure clears and returns null` (stub the renderer to throw).
  - Update the existing DELETE-204 tests to the new contract.
- [ ] **Step 2: Run** `cd server && npx vitest run src/routes/cover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Writes go under `withBookOp`, using `writeDesignedCover`'s helpers. Errors go through `requestFailureMessageFs`.
- [ ] **Step 4: Run the tests and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): designed cover route; Remove falls back to designed (#4013)`.

### Task 8: Re-render a designed cover on title, author or series edits

**Files:**
- Modify: `server/src/routes/book-state.ts`, both branches of the `state` slice `PUT` (the `moveBookFolder` branch ~`:1610-1635` and the in-place branch ~`:1636-1660`)
- Test: `server/src/routes/book-state.test.ts` (or the existing PUT-state test file)

**Interfaces:**
- Consumes: `renderDesignedCover`, `coverImageUrlFor`.
- Produces: no new API. It is a side effect of `PUT /api/books/:bookId/state`.

- [ ] **Step 1: Failing tests**
  - `title change on a designed cover re-renders in the NEW folder` (Review Focus 4): after the PUT, `cover.jpg` exists in the moved folder, `coverImage.fetchedAt` changed, and the old folder does not exist.
  - `series-position change re-renders in place`.
  - `edit on a fetched (non-designed) cover does not touch cover.jpg` (bytes unchanged).
  - `an edit that changes no rendered field does not re-render` (spy).
  - `renderer failure leaves the edit 200 and the old cover in place`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Before the write, compute whether a rendered field changed and the source is `designed`.
  - Render outside the state-json/book locks. The handler already holds `book-op`, and a render is about 75 ms of CPU, so it is acceptable inside it.
  - After the metadata write, write `cover.jpg` to the book's **current** folder (the moved dir in the move branch) and stamp `coverImage.fetchedAt` through `updateStateAtDir`. This is still inside the handler's book-op, and never nested inside the state-json span.
  - The step is best-effort: log, never fail the PUT.
- [ ] **Step 4: Run the tests and `npx vitest run src/workspace/state-lock.guard.test.ts src/workspace/book-op-lock.guard.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): re-render a designed cover on metadata edits (#4013)`.

### Task 9: Cover picker gets a staging target, a Designed tile and the new Remove contract

**Files:**
- Modify: `src/modals/cover-picker.tsx`; the callers that treat `onPicked('')` as "removed" (`src/components/library/library-grid.tsx`, `src/components/library/library-table.tsx`, `src/views/listen.tsx`, `src/routes/index.tsx`)
- Test: `src/modals/cover-picker.test.tsx`

**Interfaces:**
- Consumes: the `api.*` calls from Tasks 5 and 7.
- Produces:
  - Props: replace `bookId: string` with `target: { kind: 'book'; bookId: string } | { kind: 'staging'; tempId: string; title: string; author: string | null; series: string | null; seriesPosition: number | null; language: string | null }`
  - `onPicked(choice: { coverImageUrl: string | null; choiceKey?: ChoiceKey })`. In staging mode `choiceKey` is set and the URL is the preview URL. In book mode `coverImageUrl === null` means the gradient (the renderer-failure path only).
  - A "Designed cover" tile is first in the grid in both modes. Remove is hidden when the current cover is designed.

- [ ] **Step 1: Failing tests**
  - `staging mode lists candidates from findStagedCoverCandidates and returns a choiceKey`.
  - `Designed tile in book mode calls setDesignedCover`.
  - `Remove calls removeCover and passes the returned URL`.
  - `Remove hidden when current source is designed`.
  - `staging upload returns choiceKey 'upload'`.
  - `Designed tile is ≥44px on coarse pointer` (class assertion).
- [ ] **Step 2: Run** `npx vitest run src/modals/cover-picker.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.** Update the callers to the new `onPicked` shape. The gradient fallback in the cards and Listen stays.
- [ ] **Step 4: Run** `npm test` (the full frontend suite, since hand-built stores break on new reads) **and** `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(frontend): cover picker staging mode, designed tile, new Remove contract (#4013)`.

### Task 10: Details screen cover tile

**Files:**
- Modify: `src/views/confirm-metadata.tsx`, `src/store/manuscript-slice.ts` (if `importCandidate` needs `hasEmbeddedCover`)
- Create: `src/components/confirm-cover-tile.tsx` and its test

**Interfaces:**
- Consumes: Tasks 5, 6 and 9.
- Produces: `useStagedCoverChoice(tempId, fields) → { previewUrl: string; provenance: 'epub' | 'openlibrary' | 'apple' | 'google' | 'designed' | 'upload' | 'searching'; confirmCover: { kind: 'preview'; choiceKey } | { kind: 'auto' }; pick(choice): void }`.
  - Explicit-pick stickiness: after `pick`, field edits never change the choice.
  - With no explicit pick and no embedded cover: show `designed:<key>` as a placeholder. Start the candidate search, debounced at 600 ms on title/author edits. When the first candidate's preview loads (`<img onLoad>`), it becomes the default.
  - While searching, `confirmCover` is `{ kind: 'auto' }`.
- Copy (exact): provenance lines `From your EPUB`, `Found on OpenLibrary` / `Found on Apple Books` / `Found on Google Books`, `Designed cover`, `Your upload`, `Still looking…`. The button reads `Change`. The 409 fallback note reads: `That cover expired before you confirmed, so we'll find one for you after import.`

- [ ] **Step 1: Failing tests**
  - `embedded cover is the default when present`.
  - `designed placeholder then swap-in when first candidate loads`.
  - `explicit pick survives title edits`.
  - `confirm while searching sends auto`.
  - `409 cover_preview_expired re-previews once and re-confirms; second 409 sends auto and shows the note` (Review Focus 3, client half).
  - `optimistic library card uses response coverImageUrl`.
  - `phone: tile above fields; sm+: left` (class assertion).
- [ ] **Step 2: Run** `npx vitest run src/components/confirm-cover-tile.test.tsx src/views/confirm-metadata.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement**, following the sketch in spec §7.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(frontend): cover tile on the details screen (#4013)`.

### Task 11: Analysing screen shows the cover

**Files:**
- Modify: `src/views/analysing.tsx` (heading block ~`:1730`)
- Test: `src/views/analysing.test.tsx`

- [ ] **Step 1: Failing tests**
  - `shows the active book's coverImageUrl beside the heading`.
  - `no cover URL → no tile` (legacy).
  - `reload/deep link (library hydrated) still shows it`.
- [ ] **Step 2: Run** `npx vitest run src/views/analysing.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.** Read `activeBook.coverImageUrl` from the library slice. The tile is square, above the heading on phones and to its left from `sm:`. Use `alt=""` (decorative; the title is in the heading).
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(frontend): show the cover on the Analysing screen (#4013)`.

### Task 12: E2E, docs and release notes

**Files:**
- Create: `e2e/cover-before-analysis.spec.ts`
- Modify:
  - `e2e/responsive/coverage.spec.ts` (a details-screen-with-cover case)
  - `docs/features/INDEX.md` (entry for 302)
  - `docs/release-notes-next.md`, `RELEASE_NOTES.md`
  - this plan's status and Ship notes

- [ ] **Step 1: The e2e spec (mock mode).** Upload → the details screen shows a cover tile with a provenance line → Change → pick "Designed cover" → Confirm → the Analysing screen shows an `<img>` whose `src` contains `/cover?v=`.
- [ ] **Step 2: Run** `npm run test:e2e -- cover-before-analysis` and `npm run test:e2e:mobile -- --grep coverage`. Expected: PASS.
- [ ] **Step 3: Docs.** Add the INDEX entry. Write the release notes: technical (PR-refed) and a brand-voice line, e.g. "Your book's cover now shows up before analysis — found, pulled from your EPUB, or designed for you." Mention in both that the cover-cache fix reaches the companion.
- [ ] **Step 4: Run** `npm run verify:fast:branch`. Expected: green.
- [ ] **Step 5: Commit** `docs(docs): plan 302 index, release notes (#4013)`.

## On-box acceptance

None owed. Nothing here needs a GPU, a sidecar or an analyzer. Cross-OS font rendering is proven in CI (Task 1's `cross-os.yml` dispatch and `release.yml`'s macOS/Windows legs), and the companion change has a `flutter test`.

## Ship notes

_Filled at ship time._

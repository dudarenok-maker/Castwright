---
status: draft
shipped: null
owner: null
---

# Cover before analysis Implementation Plan (#4013)

> Status: draft. Design approved 2026-12-15; plan revised the same day after the Premium adversarial review (assumption-checker on Fable). See the spec's "Revisions after plan review" section for what changed and why.
> Key files: `server/src/cover/designed.ts`, `server/src/cover/fonts.ts`, `server/src/cover/cmap.ts`, `server/src/cover/gradient.ts`, `server/src/cover/designed-write.ts`, `server/src/cover/cover-url.ts`, `server/src/cover/limits.ts`, `server/src/cover/staging-previews.ts` (all new), `server/src/routes/import-cover.ts` (new), `server/src/parsers/epub-cover.ts` (new), `server/src/store/import-staging.ts`, `server/src/routes/import.ts`, `server/src/routes/cover.ts`, `server/src/cover/store.ts`, `server/src/cover/upload.ts`, `server/src/routes/book-state.ts`, `server/src/workspace/scan.ts`, `server/src/routes/library-sync-manifest.ts`, `server/src/index.ts`, `openapi.yaml`, `src/lib/api.ts`, `src/modals/cover-picker.tsx`, `src/views/confirm-metadata.tsx`, `src/views/analysing.tsx`, `apps/android/lib/src/data/cover_thumbnails.dart`
> URL surface: the upload → details ("Confirm book details") → Analysing flow; the cover picker everywhere it opens
> OpenAPI ops: `GET /api/import/{tempId}/cover/candidates`, `GET /api/import/{tempId}/cover/preview/{choiceKey}`, `GET /api/import/{tempId}/cover/designed-preview`, `POST /api/import/{tempId}/cover/upload`, `POST /api/books` (new `cover` field, `coverImageUrl` in the response), `POST /api/books/{bookId}/cover/designed`, `DELETE /api/books/{bookId}/cover` (now 200 + URL), `GET /api/books/{bookId}/cover/meta`

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Settle every new book's cover on the details screen before analysis starts. The cover comes from the EPUB's embedded cover, then an online match, then a server-rendered designed cover. That one `cover.jpg` is then shown on Analysing, the library, Listen, exports and the companion.

**Architecture:** Cover bytes are previewed and cached on the in-memory import staging entry. `POST /books` writes exactly the previewed bytes (or a designed cover rendered from the final fields) inside the existing creation span. `auto` keeps today's detached background fetch, which now ends in a designed render and never overwrites a cover that landed meanwhile. The designed cover comes from `sharp` text rendering (Pango markup, escaped) with bundled font files, a pinned-hash file check and a measured-width probe that refuses a silent font fallback. Cover URLs carry `?v=<numeric version>`, so every change is a new URL in the browser and on the companion.

**Tech Stack:** Node/Express + TypeScript server, `sharp` 0.35.6, yauzl/epub2 for EPUB, React 18 + RTK frontend, Flutter companion, Vitest, Playwright, flutter test.

**Spec:** [`docs/superpowers/specs/2026-12-15-cover-before-analysis-design.md`](../superpowers/specs/2026-12-15-cover-before-analysis-design.md). Read it, including its "Revisions after plan review" section, before any task.

## Benefit / Rationale

- **User:** a new book looks finished from the first screen. Its cover is visible and changeable before the long analysis, and it is never blank in an audiobook player.
- **Technical:** an EPUB's own cover is used (exact, offline), and a cover change now reaches the browser and the companion immediately. This fixes today's 1-hour browser cache and the companion's forever cache.
- **Architectural:** every book created through the details screen has a `cover.jpg`. `coverImage.source` gains `epub` and `designed` (reserving `generated` for #5958), and the client can finally see a book's cover source.

## Architectural impact

- New server module family under `server/src/cover/` (renderer, fonts, cmap, gradient, designed-write, URL minting, limits). `cover/limits.ts` is a leaf so the parser layer can import the size cap without pulling in the lock graph.
- `server/assets/fonts/` is a new runtime asset directory holding only Lora; the release zip and its manifest test must carry it. The CJK fonts are **not** in the repo or the release zip: install scripts fetch them into a cover-fonts directory outside the release (`<install>/models/fonts/` on a versioned install, via a `COVER_FONTS_DIR` env that `launch.mjs` sets like the Kokoro paths; `server/assets/fonts-cjk/`, git-ignored, in a checkout or Pinokio install), so they survive in-app upgrades.
- Import staging grows a per-entry preview cache (bounded) and a merged candidate map (bounded).
- `LibraryBook` gains `coverSource`; the cover URL gains a version query. The companion's thumbnail cache becomes version-aware.
- One new deliberate lock-timeout swallow site (Task 8), recorded in CLAUDE.md's enumeration.

## Invariants to preserve

- Lock order `design → library-voice → book-op → book-path-claim → cast → book → state-json`; `state-json` is a leaf; never nest `withBookOp`; a `/:bookId` write handler carries a textual `withBookOp(` (G2 of `book-op-lock.guard.test.ts`).
- No network fetch and no render inside `withBookPathClaim`.
- No raw caught-error message in a 5xx body (`raw-error-body.guard.test.ts`).
- The EPUB parse path (`parseManuscript`, the parse worker, `parse-in-worker.parity.test.ts`) is untouched: cover extraction lives in `POST /import` only.
- The import cycle allowlist (`server/madge-cycles-allowlist.json`) does not grow.
- Mock mode stays whole.

## Global Constraints

- Fonts: Lora (OFL) Regular + SemiBold for Latin and Cyrillic, **committed** under `server/assets/fonts/`; Noto Serif SC and Noto Serif JP (OFL) Regular + SemiBold for `zh` and `ja`, **installed, not bundled** (owner decision 2026-12-16): fetched by `scripts/fetch-cover-fonts.mjs` from the install scripts into the cover-fonts directory. Missing or hash-mismatched CJK fonts make only `zh`/`ja` designed renders refuse with `DesignedCoverError('font')` (the gradient shows); Latin covers keep working. Use **static TTF/OTF, never woff2 and never a `.ttc`/`.otc` collection**. No runtime font CDN (#698). General Sans is never baked into an image. Each file's source URL, upstream version and sha256 are pinned in `scripts/fetch-cover-fonts.mjs` (precedent: `scripts/fetch-self-hosted-fonts.mjs`) and the sha256s are mirrored in `FONT_MANIFEST` in `fonts.ts`.
- Designed cover: **1600×1600 JPEG**, centred type block, two-stop gradient taken from the caller (never computed inside the renderer). The series line is language-neutral: `<series> · <position>` (or just `<series>`), with no "Book N of". A standalone book has `series: null` (the `Standalones` sentinel never reaches the renderer).
- All text reaches sharp as **Pango markup with every user string escaped** (`&`, `<`, `>`, `'`, `"`); size, weight and colour are set by markup `<span>` attributes, with `dpi: 72` so points equal pixels.
- No network fetch and no render inside `withBookPathClaim`. Never call `updateStateAtDir`/`patchStateCover` inside the creation span.
- New route errors go through `requestFailureMessage` / `requestFailureMessageFs`. No raw `(e as Error).message` in a 5xx body.
- Type shapes come from `openapi.yaml`. Run `npm run openapi:types` after every edit to it, and never hand-write `src/lib/api-types.ts`.
- Mock mode stays whole: every new `api.*` call has a `src/mocks` counterpart; mock cover images are Vite-imported fixture assets (same-origin URLs, since `safeImageSrc` refuses `data:`/`blob:`), never live provider URLs.
- Touch targets: `min-h-[44px] fine-pointer:min-h-0` (plus `min-w-[44px] fine-pointer:min-w-0` for icon-only controls).
- Cover sources never fail an import or a Confirm, except the explicit `cover_preview_expired` 409, which the client recovers from.
- Staging preview cache: at most **8** candidate previews per entry, plus `embedded` and `upload`; least-recently-used candidate preview evicted first; `getPreview` counts as a use. The merged candidate map is capped at 48 ids. The 30-minute entry expiry is kept.
- Any expired or unknown `tempId` answers **410** `{ error: 'staging_expired' }` on every staging route, matching `POST /books`.
- Embedded-cover entries larger than `MAX_COVER_BYTES` (moved to the leaf `server/src/cover/limits.ts`, imported by `cover/store.ts` and `parsers/epub-cover.ts`) are dropped **before** decode.
- The cover URL version `v` is a non-negative integer (epoch ms), never an ISO string.
- Commit subjects follow `<type>(<scope>): <subject>`. Every task is one commit, or more if a task says so. Never `--no-verify`.

## Review Focus

1. **A picked or embedded cover replaced after Confirm.** The detached `backgroundFetchCover` runs only for `auto`, and under its own `withBookOp` it writes nothing if `coverImage` is already set. Expected: the bytes the user saw are the bytes on disk a minute later. Tests in Task 6.
2. **Titles with markup characters.** `Fish & Chips`, `A < B`, `Tom <3 Jerry`, `<b>x</b>`. Expected: rendered literally, never a throw, never interpreted as markup. Tests in Task 1.
3. **A preview evicted (or never cached) before Confirm.** Expected: 409 `cover_preview_expired`; the client re-previews once and re-confirms; a second 409 sends `auto` with the inline note; the title is never renamed (the 409 is not a slug collision). A server restart is the existing 410 "import expired" path, unchanged. Tests in Tasks 6, 10 and the API client test.
4. **Renaming a book with a designed cover.** Expected: the re-rendered cover lands in the **new** folder with the new title, the version changes in the same state write as the file, and the old folder is not recreated. Test in Task 8.
5. **A title with no spaces, or a CJK title.** Expected: it wraps by character, stays inside the margins, and has the same line count on every OS. Tests in Task 1, measured cross-OS.

---

## File structure

| File | Responsibility |
|---|---|
| `server/assets/fonts/` (new, committed) | `Lora-Regular.ttf`, `Lora-SemiBold.ttf`, `OFL.txt` |
| cover-fonts dir (installed, never committed) | `NotoSerifSC-Regular.otf`, `NotoSerifSC-SemiBold.otf`, `NotoSerifJP-Regular.otf`, `NotoSerifJP-SemiBold.otf`, `OFL.txt` |
| `scripts/fetch-cover-fonts.mjs` (new) | Downloads the CJK fonts from pinned URLs into `--dest` (default: `COVER_FONTS_DIR`, else `server/assets/fonts-cjk/`); idempotent (skips files whose sha256 already matches); verifies sha256; exits non-zero on mismatch; `--check` reports without downloading. Also re-fetches Lora for maintainers (`--lora`). |
| `server/src/cover/fonts.ts` (new) | Asset-dir resolution (src or dist), `FONT_MANIFEST`, font choice by language, file check, width probe, warm-up |
| `server/src/cover/cmap.ts` (new) | Hand-parsed cmap (formats 4 and 12); `coversText` |
| `server/src/cover/gradient.ts` (new) | The single `deterministicGradient(seed)`; replaces the two private copies in `import.ts:61` and `scan.ts:692` |
| `server/src/cover/designed.ts` (new) | `renderDesignedCover`, `escapeMarkup`, `composeSeriesLine` |
| `server/src/cover/designed-write.ts` (new) | `designedFieldsFromState`, `commitDesignedCoverLocked`, `writeDesignedCover` |
| `server/src/cover/cover-url.ts` (new) | `coverImageUrlFor`, the single place a cover URL is minted |
| `server/src/cover/limits.ts` (new) | `MAX_COVER_BYTES` (leaf, no imports) |
| `server/src/cover/staging-previews.ts` (new) | The preview cache and candidate map on `StagedImport` |
| `server/src/routes/import-cover.ts` (new) | The four staging routes |
| `server/src/parsers/epub-cover.ts` (new) | Locates and reads the embedded cover from the uploaded EPUB |

---

### Task 1: Bundled fonts and the designed-cover renderer (with the cross-OS stop condition)

**Files:**
- Create: `server/assets/fonts/*` (Lora only), `scripts/fetch-cover-fonts.mjs` (+ `scripts/tests/fetch-cover-fonts.test.mjs`: idempotent skip, hash mismatch exits non-zero and deletes the bad file, `--check`), `.gitignore` entry for `server/assets/fonts-cjk/`, `server/src/cover/fonts.ts`, `server/src/cover/cmap.ts`, `server/src/cover/gradient.ts`, `server/src/cover/designed.ts`, `server/src/cover/designed.layout.json` (committed layout fixture)
- Test: `server/src/cover/designed.test.ts`, `server/src/cover/fonts.test.ts`, `server/src/cover/cmap.test.ts`, `server/src/cover/gradient.test.ts`
- Modify: `server/src/routes/import.ts:61` and `server/src/workspace/scan.ts:692` (import `deterministicGradient` from `cover/gradient.ts`; first confirm the two copies are identical; if not, keep `scan.ts`'s and say so in the commit body), `server/src/index.ts` (call `warmDesignedCover()` at start-up, not awaited), `scripts/build-release-zip.mjs` (include `server/assets/**`), `scripts/tests/release-manifest.test.mjs` (assert every Lora file is in the zip list and no `.otf` is), and the CI workflows that run the server suite (`verify.yml`, `cross-os.yml`, `release.yml`): add a cached `node scripts/fetch-cover-fonts.mjs` step (cache key = the script's hash) before the server tests, plus a root `package.json` script `fonts:cover`

**Interfaces:**
- Produces:
  - `type CoverScript = 'latin' | 'cjk-sc' | 'cjk-jp'`
  - `fontForLanguage(language: string | null): { script: CoverScript; family: string; regularFile: string; semiboldFile: string }` (absolute paths)
  - `verifyFontFiles(): void`, which checks every manifest file exists, starts with `0x00010000` or `OTTO`, and matches its pinned sha256; throws `DesignedCoverError('font')`
  - `probeFont(family: string, file: string, weight: 400 | 600): Promise<number>`, the rendered width of `"Hamburgefonstiv"` at 64 px
  - `PROBE_WIDTHS: Record<string, { 400: number; 600: number }>`, pinned per family from the spike, with a ±3% tolerance
  - `warmDesignedCover(): Promise<void>`: runs `verifyFontFiles`, registers every face by rendering once with each file, then checks `probeFont` against `PROBE_WIDTHS` for both weights of every family. It **never rejects**; on failure it logs once and sets a module flag so every later render throws `DesignedCoverError('font')`. `renderDesignedCover` awaits the warm-up promise first.
  - `coversText(fontFile: string, text: string): boolean`
  - `normaliseCoverText(s: string): string`: NFC, strips `\p{Default_Ignorable_Code_Point}`, collapses whitespace, trims. This is both what is checked and what is drawn.
  - `class DesignedCoverError extends Error { kind: 'font' | 'glyphs' }`
  - `escapeMarkup(s: string): string`, `composeSeriesLine(series: string | null, position: number | null): string | null`
  - `deterministicGradient(seed: string): [string, string]`
  - `renderDesignedCover(input: { title: string; author: string | null; series: string | null; seriesPosition: number | null; language: string | null; gradient: [string, string] }): Promise<Buffer>`, a JPEG

- [ ] **Step 1: Write `scripts/fetch-cover-fonts.mjs`** (pinned URLs, versions and sha256s; static instances only), commit Lora with `OFL.txt`, and run `npm run fonts:cover` locally to install the CJK fonts. `fontForLanguage` resolves CJK files from `COVER_FONTS_DIR`, else `server/assets/fonts-cjk/`.
- [ ] **Step 2: Write the failing tests**
  - `renders a 1600x1600 JPEG`: `sharp(buf).metadata()` → `{ format: 'jpeg', width: 1600, height: 1600 }`.
  - `verifyFontFiles rejects a woff2` / `a missing file` / `a wrong hash`: point the manifest (injectable for the test) at `public/fonts/lora-400.woff2`, a missing path and a copied-then-modified TTF → `DesignedCoverError` `kind: 'font'`. These do not depend on prior renders.
  - `probe detects a fallback`: `probeFont('NoSuchFamily-4013', <Lora path>, 400)` is outside Lora's pinned tolerance. `probe detects the wrong weight`: Lora's 600 width differs from its 400 width by more than the tolerance. Both are order-independent because they compare against pinned widths, not against another render.
  - `render refuses when warm-up failed` (set the flag through a test seam) → `kind: 'font'`. Mutation check: remove the flag check and this test must fail.
  - `markup characters render literally`: each of `Fish & Chips`, `A < B`, `Tom <3 Jerry`, `<b>x</b>`, `"Quotes" & 'apostrophes'` renders without throwing (Review Focus 2). `escapeMarkup('<b>&')` → `'&lt;b&gt;&amp;'`.
  - `glyph check refuses a Greek title on an en book` (`'Ἰλιάς'`) → `kind: 'glyphs'`. `glyph check covers author and series too` (Greek author, Latin title) → `kind: 'glyphs'`. `zero-width and soft-hyphen code points do not fail the check` (`'Tit​le­'`).
  - `zh uses Noto SC; ja uses Noto JP`, and both render. CJK render tests need the installed fonts: when they are absent they **fail on CI** (`process.env.CI`) and skip locally with a banner naming `npm run fonts:cover`. They never skip on CI.
  - `missing CJK fonts refuse only zh/ja`: point the cover-fonts dir at an empty temp dir → a `zh` render throws `kind: 'font'`, an `en` render still succeeds.
  - `long unbroken word stays in bounds` and `CJK title stays in bounds`: the text layer width is ≤ 1600 − 2×margin (Review Focus 5).
  - `layout matches the committed fixture`: for each of `["The Coalfall Commission", "Угольная комиссия", "煤落委托书", "石炭落ちの依頼", "Supercalifragilisticexpialidociouslyunbreakable", "A Very Long Title That Certainly Needs To Wrap Onto Several Lines Of Text"]`, the title layer's line count (`round(info.height / lineHeight)`) equals `designed.layout.json` exactly and its width is within 3%.
  - `series line is language-neutral`: `composeSeriesLine('The Kettle Saga', 2)` → `'The Kettle Saga · 2'`; `(null, 2)` → `null`; `('X', null)` → `'X'`.
  - `empty author renders`.
  - `fonts load from a path with spaces and non-ASCII`: copy the assets to `<tmp>/cover fonts ünï/` and render.
  - `deterministicGradient` is stable for one seed and matches the value both old copies produced for a fixed seed.
- [ ] **Step 3: Run** `cd server && npx vitest run src/cover/`. Expected: FAIL (modules not found).
- [ ] **Step 4: Implement** `gradient.ts`, `cmap.ts` (formats 4 and 12, no new dependency: fontkit is in neither lockfile), `fonts.ts` and `designed.ts`. Text goes through `sharp({ text: { text: <markup>, fontfile, width, dpi: 72, align: 'centre', rgba: true, wrap: 'word-char' } })` with `<span font_family=… font_weight=… font_size=… foreground=…>`, composited over an SVG `linearGradient` from `input.gradient`. Record `PROBE_WIDTHS` and `designed.layout.json` from this machine.
- [ ] **Step 5: Run** the same command, plus `node --test scripts/tests/release-manifest.test.mjs` (or however that file is run in `package.json`). Expected: PASS.
- [ ] **Step 6: Commit** `feat(server): designed cover renderer with bundled fonts (#4013)`.
- [ ] **Step 7: Stop condition.** Push the branch and open the draft PR so `verify.yml` runs the server suite on ubuntu, then `gh workflow run cross-os.yml --ref <branch>` (macOS + Windows run `verify:quick`, which includes the server suite).
  - **Pass:** `designed.test.ts` and `fonts.test.ts` are green on all three OSes: the probe widths and the layout fixture hold within tolerance. Pixel identity is not required.
  - **Any other result: stop and report to the controller** with the per-OS measured widths and line counts. Widening a tolerance or per-OS fixtures is a decision for the controller, and a glyph-to-path fallback is a design change.

### Task 2: Versioned cover URLs, cover source on the library, and the new source values

**Files:**
- Create: `server/src/cover/cover-url.ts`, `cover-url.test.ts`
- Modify:
  - every URL site: `server/src/workspace/scan.ts:766-769`, `server/src/routes/library-sync-manifest.ts:139-142`, `server/src/routes/cover.ts:104` and `:253`
  - `server/src/workspace/scan.ts`: the `coverImage` type at `:196` gains `version?: number` and the source union gains `'epub' | 'designed'`; `LibraryBook` (`:468-472`, built at `:961-962`) gains `coverSource`
  - every `coverImage` writer sets `version: Date.now()`: `cover/store.ts` (`patchStateCover`), `cover/upload.ts` (`patchStateLocalCover`), and the framing patch if it rewrites `coverImage`
  - `server/src/cover/sources/types.ts` is **not** widened: `CoverSource` stays the provider set; `CoverImageSource` is a separate type in `cover-url.ts`
  - `openapi.yaml`: `CoverCandidate.source` enum (~`:7409`) gains `epub`; `LibraryBook` gains `coverSource` (nullable enum `openlibrary|apple|google|local|epub|designed`); the `coverImageUrl` descriptions mention the version
  - `src/lib/api-types.ts` (generated); `src/modals/cover-picker.tsx:195` (drop the `?t=` cache-buster: the URL is already versioned)
  - existing assertions of the unversioned URL: `server/src/routes/cover.test.ts:142,255` and any others `git grep -n "/cover'" -- '*.test.ts'` finds
- Test: `cover-url.test.ts`, `scan.test.ts`, `library-sync-manifest.test.ts`, `cover.test.ts`

**Interfaces:**
- Produces:
  - `type CoverImageSource = 'openlibrary' | 'apple' | 'google' | 'local' | 'epub' | 'designed'`
  - `coverVersion(coverImage: { version?: number; fetchedAt?: string; uploadedAt?: string } | undefined): number`: `version`, else `Date.parse(fetchedAt ?? uploadedAt)` when finite, else `0`
  - `coverImageUrlFor(bookId: string, coverImage): string` → `/api/books/<encoded id>/cover?v=<coverVersion>`

- [ ] **Step 1: Failing tests:** `coverImageUrlFor` includes an integer `?v=` and changes when `version` changes; a legacy `fetchedAt`-only cover gets a numeric `v`; scan `coverImageUrl` and `coverSource` are set; the sync-manifest `coverUrl` carries the same `v`; the upload and POST cover responses are versioned.
- [ ] **Step 2: Run** `cd server && npx vitest run src/cover/cover-url.test.ts src/workspace/scan.test.ts src/routes/library-sync-manifest.test.ts src/routes/cover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Replace all four URL sites. Edit `openapi.yaml`, then `npm run openapi:types`. Add `epub: 'Your EPUB'` to the picker's `SOURCE_LABEL`.
- [ ] **Step 4: Run** the tests above, `npm run typecheck` and `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server,frontend): versioned cover URLs and cover source on the library (#4013)`.

### Task 3: Companion refreshes its thumbnail when the cover version changes

**Files:**
- Modify: `apps/android/lib/src/domain/library_tree.dart` (`LibraryBook` gains `final String? coverUrl`), `apps/android/lib/src/data/sync_controller.dart:85-92` (manifest build passes `b.coverUrl`; the local-row build at `:201` passes `null`), `apps/android/lib/src/data/cover_thumbnails.dart:51-62`, `apps/android/lib/src/ui/library_home_screen.dart:153-163`
- Test: `apps/android/test/data/cover_thumbnails_test.dart`, plus a `library_home_screen` widget test if one exists for `_loadCovers`

**Interfaces:**
- Produces: `Future<String?> ensureThumbnail(String bookId, {String? coverUrl})`. Files are `thumbs/<bookId>-<v>.jpg` with integer `v`; legacy `thumbs/<bookId>.jpg` is version-unknown.
  - `coverUrl == null` (local snapshot, offline): return any existing file for `bookId` (versioned or legacy) without fetching; `null` if none.
  - `coverUrl` with `v`: reuse the file whose suffix is `v`; otherwise fetch, write the new file, then delete every other file for `bookId` and update the persisted `coverThumbPath`. On a failed fetch, return the existing file (stale beats none).
- `_covers` stays keyed by `bookId` (so `library_pane.dart:175,369,380` are untouched); `_loadCovers` re-runs for a book when its `coverUrl` changes between snapshots.
- No Drift schema change.

- [ ] **Step 1: Failing tests:** `re-fetches when the version changes and deletes the old file`; `same version fetches once`; `null coverUrl returns the cached file and never fetches`; `legacy <bookId>.jpg is served offline and replaced online`; `failed fetch returns the stale file`.
- [ ] **Step 2: Run** `cd apps/android && flutter test test/data/cover_thumbnails_test.dart`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `flutter test` and `flutter analyze`. Expected: PASS, no issues.
- [ ] **Step 5: Commit** `fix(app): refresh cover thumbnail when the cover version changes (#4013)`.

### Task 4: EPUB embedded cover → staging

**Files:**
- Create: `server/src/cover/limits.ts`, `server/src/parsers/epub-cover.ts`, `epub-cover.test.ts`, fixtures under `server/src/parsers/__fixtures__/covers/` built by a committed `make-cover-fixtures.mjs`
- Modify: `server/src/cover/store.ts` (import `MAX_COVER_BYTES` from `limits.ts`), `server/src/store/import-staging.ts` (`embeddedCover?: Buffer`), `server/src/routes/import.ts` (`POST /import` calls the extractor after a successful parse; the response gains `hasEmbeddedCover: boolean`), `openapi.yaml`
- **Not modified:** `parsers/epub.ts`, `parsers/index.ts`, `ParsedManuscript`, the parse worker.

**Interfaces:**
- Produces: `extractEpubCover(source: { path: string } | { buffer: Buffer }): Promise<Buffer | null>`. Reads the zip with yauzl (from the upload's path when it was spooled to disk, otherwise its buffer), returns normalised JPEG bytes via `cover/reencode.ts` or `null`, never throws, and gives up after 10 s (returns `null`). Imports only `cover/limits.ts` and `cover/reencode.ts`.

- [ ] **Step 1: Failing tests,** each asserting a decodable JPEG or `null`: epub3 `properties="cover-image"`; epub2 `<meta name="cover" content="<id>">`; epub2 meta whose content is an href; guide-only `<reference type="cover">` (first `<img>`/`<image>` of the XHTML); no cover; corrupt bytes; entry > `MAX_COVER_BYTES` → `null` without decoding (spy on the reencode helper); `image/svg+xml` → `null`; an `opf:`-prefixed OPF; the `{ path }` and `{ buffer }` forms give the same bytes; a route test that `POST /import` of a cover EPUB stages the cover and answers `hasEmbeddedCover: true`, and that an extractor rejection still answers 200 with `false`.
- [ ] **Step 2: Run** `cd server && npx vitest run src/parsers/epub-cover.test.ts src/routes/import.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Only `image/jpeg` and `image/png` are accepted. Then `npm run openapi:types`.
- [ ] **Step 4: Run** the tests, `npx vitest run src/parsers/` (parity test unchanged), `npm run typecheck` and `npm run check:cycles`. Expected: PASS, no new cycle.
- [ ] **Step 5: Commit** `feat(server): extract the EPUB's embedded cover at import (#4013)`.

### Task 5: Staging preview cache and the staging cover routes

**Files:**
- Create: `server/src/cover/staging-previews.ts`, `server/src/routes/import-cover.ts`, tests for each
- Modify: `server/src/store/import-staging.ts` (`coverPreviews`, `coverCandidates`), `server/src/app.ts` (mount), `server/src/cover/upload.ts` (extract the 413/415 status mapping now inlined at `routes/cover.ts:191-192,225` into `uploadErrorStatus(err)`, used by both routes), `openapi.yaml`, `src/lib/api.ts` (real and mock), `src/mocks/canned-data.ts`, a fixture JPEG under `src/mocks/assets/`

**Interfaces:**
- Consumes: `aggregateCovers`, `fetchCoverJpeg`, `renderDesignedCover`, `deterministicGradient`, `validateUpload`/`encodeUploadedCover`.
- Produces:
  - `type ChoiceKey = 'embedded' | 'upload' | \`candidate:${string}\``
  - `getPreview(entry, key): Buffer | undefined` (marks it used), `putPreview(entry, key, bytes): void` (cap and LRU eviction), `mergeCandidates(entry, list): void` (merge by id, cap 48, oldest out)
  - `GET /api/import/:tempId/cover/candidates?title=&author=` → `{ candidates: CoverCandidate[] }`, embedded first as `{ id: 'embedded', source: 'epub', coverUrl: '/api/import/<tempId>/cover/preview/embedded' }`. Results are merged into the entry's candidate map, not replacing it.
  - `GET /api/import/:tempId/cover/preview/:choiceKey` → `image/jpeg`, `Cache-Control: no-store`. A candidate is downloaded only from the server-stored URL and cached; an unknown id is 404.
  - `GET /api/import/:tempId/cover/designed-preview?title=&author=&series=&seriesPosition=&language=` → `image/jpeg`, `no-store`, rendered with `gradient = deterministicGradient(tempId)`; never cached; `DesignedCoverError` → 422 `{ error: 'designed_unavailable' }`.
  - `POST /api/import/:tempId/cover/upload` (multipart) → `{ choiceKey: 'upload' }`.
  - Unknown or expired `tempId` → **410** `{ error: 'staging_expired' }` on all four.
  - Client: `findStagedCoverCandidates`, `stagedCoverPreviewUrl(tempId, key)`, `stagedDesignedPreviewUrl(tempId, fields)`, `uploadStagedCover`.

- [ ] **Step 1: Failing tests:** cap and LRU (a 9th candidate evicts the least recently used, never `embedded`/`upload`; a re-read refreshes recency); a candidate from an earlier search stays previewable after a later search; never fetches a URL not stored by the candidates call (spy on `fetchCoverJpeg`); a second preview does not re-download; `no-store`; designed preview escapes and renders `Fish & Chips`; designed failure → 422; upload oversize → 413 through `uploadErrorStatus` (and the per-book route still answers 413); expired tempId → 410 on each route; a 5xx body never contains a path.
- [ ] **Step 2: Run** `cd server && npx vitest run src/cover/staging-previews.test.ts src/routes/import-cover.test.ts src/routes/cover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, then `npm run openapi:types`.
- [ ] **Step 4: Run** the tests, `npm run typecheck`, `npx vitest run src/workspace/raw-error-body.guard.test.ts` and `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server,frontend): staging cover previews and routes (#4013)`.

### Task 6: `POST /books` writes the chosen cover; `auto` never overwrites

**Files:**
- Create: `server/src/cover/designed-write.ts`, `designed-write.test.ts`, `server/src/routes/import-cover.flow.test.ts`
- Modify: `server/src/routes/import.ts:205-539`, `server/src/cover/store.ts` (`backgroundFetchCover`), `openapi.yaml`, `src/lib/api.ts` (`confirmBook` types; `realConfirmBook` at ~`:3083-3098` checks `error === 'cover_preview_expired'` **before** the generic 409 → `SlugCollisionError` mapping and throws `CoverPreviewExpiredError`), `src/lib/api.test.ts`

**Interfaces:**
- Consumes: `getPreview`, `renderDesignedCover`, `deterministicGradient`, `coverImageUrlFor`, `coverImagePath`/`writeCoverFile` (`cover/store.ts:39-52`, `workspace/paths.ts:344-346`).
- Produces:
  - Request `cover?: { kind: 'preview'; choiceKey: ChoiceKey; framing?: CoverFraming } | { kind: 'designed' } | { kind: 'auto' }` (absent = `auto`)
  - Response gains `coverImageUrl: string | null`; new 409 `{ error: 'cover_preview_expired' }`; `class CoverPreviewExpiredError extends Error` in `src/lib/api.ts`
  - New books get `coverGradient = deterministicGradient(tempId)` (so the designed preview and every later designed render share colours)
  - `designedFieldsFromState(state): { title; author; series: string | null; seriesPosition: number | null; language: string | null; gradient: [string, string] }`: `series` is `null` when the book is standalone or its series is `STANDALONES_SERIES` (`paths.ts:162`); `gradient` is `state.coverGradient ?? deterministicGradient(bookId)`
  - `commitDesignedCoverLocked(bookDir: string, bytes: Buffer, when: (current: CoverImage | undefined) => boolean): Promise<boolean>`: must be called inside the caller's `withBookOp`; uses `patchStateCover`'s `beforeWrite` shape so the file write and the `coverImage = { source: 'designed', version, fetchedAt }` stamp happen in one `updateStateAtDir` span, after re-reading state and checking `when`; returns whether it wrote
  - `writeDesignedCover(bookId: string, hintDir: string): Promise<void>`: `peekBook` → `designedFieldsFromState` → render (no lock) → `withBookOp` → re-resolve → `commitDesignedCoverLocked(dir, bytes, c => c === undefined)`; best-effort, logs `DesignedCoverError`
  - `backgroundFetchCover`: before its write, under its existing `withBookOp`, re-reads state and writes nothing if `coverImage` is set; on no match or a failed download it calls `writeDesignedCover` (after releasing its own span: never nested)

- [ ] **Step 1: Failing tests**
  - `preview kind writes byte-identical bytes to .audiobook/cover.jpg` (sha256 vs the previewed bytes; path from `coverImagePath`) and `source` is `epub`, the candidate's provider, `local` (framing persisted) as chosen.
  - `designed kind renders from the final fields` (a title edited after the last designed preview shows the new title's layout: assert via a spy on `renderDesignedCover` input) and `source: 'designed'`.
  - `preview and designed kinds never start backgroundFetchCover` (spy); `auto and absent kinds do`.
  - `backgroundFetchCover writes nothing when a cover already exists` (call it directly on a book with a cover and await it: file and state unchanged). Review Focus 1.
  - `backgroundFetchCover writes designed on no match` and `when the download fails`, and the designed cover carries the standalone book's `series: null`.
  - `no render or fetch inside the path claim`: wrap `withBookPathClaim` via `vi.mock` to set a flag; spies on `renderDesignedCover`/`fetchCoverJpeg` assert the flag is false at every call. Positive control: a test-only variant that renders inside the claim makes the assertion fail.
  - `missing preview key → 409 cover_preview_expired and nothing created` (no book folder).
  - `cover write failure inside the span still creates the book` (stub `writeCoverFile` to throw): 200, no `coverImage`, `backgroundFetchCover` started.
  - `response coverImageUrl is versioned` (and `null` for `auto`).
  - Flow test (`import-cover.flow.test.ts`): `POST /import` a cover EPUB → candidates → preview `embedded` → `POST /books` `{ kind: 'preview', choiceKey: 'embedded' }` → `GET` the returned URL → bytes equal the preview's.
  - Client (`api.test.ts`): a 409 with `cover_preview_expired` throws `CoverPreviewExpiredError`, not `SlugCollisionError`; a plain 409 still throws `SlugCollisionError`.
- [ ] **Step 2: Run** `cd server && npx vitest run src/cover/ src/routes/import.test.ts src/routes/import-cover.flow.test.ts` and `npx vitest run src/lib/api.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Resolve the bytes (or render the designed cover) **before** `withBookPathClaim`. Inside the span, write with `writeCoverFile(coverImagePath(bookDir), bytes)` and fold `coverImage` into the initial `BookStateJsonWrite`. Then `npm run openapi:types`.
- [ ] **Step 4: Run** the tests, `npx vitest run src/workspace/` (lock guards), `npm run typecheck`, `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server,frontend): write the confirmed cover at book creation (#4013)`.

### Task 7: "Use designed cover", Remove falls back to designed, and cover meta (server)

**Files:**
- Modify: `server/src/routes/cover.ts`, `openapi.yaml`, `src/lib/api.ts` (`setDesignedCover`, `removeCover` returns `{ coverImageUrl }`, `getCoverMeta`), mocks
- Test: `server/src/routes/cover.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/books/:bookId/cover/designed` → 200 `{ coverImageUrl }`: `peekBook` → render (outside any lock) → `withBookOp(` in the handler → re-resolve → `commitDesignedCoverLocked(dir, bytes, () => true)`.
  - `DELETE /api/books/:bookId/cover` → 200 `{ coverImageUrl }`: peek → render outside → `withBookOp(` → remove the old file and commit the designed one. On `DesignedCoverError` from the render: `withBookOp(` → today's clear → 200 `{ coverImageUrl: null }`.
  - `GET /api/books/:bookId/cover/meta` → `{ coverImageUrl: string | null; source: CoverImageSource | null }` (read-only, no lock beyond what reads use today).
  - Neither handler calls `writeDesignedCover` (that would nest `withBookOp`).

- [ ] **Step 1: Failing tests:** designed route writes `source: 'designed'` and returns a versioned URL; DELETE returns the designed URL and the file is a 1600×1600 JPEG; DELETE with a renderer failure clears and returns `null`; existing DELETE-204 tests updated to the new contract; meta returns source and URL, and `null`s for a coverless book; a standalone book's designed cover gets `series: null`.
- [ ] **Step 2: Run** `cd server && npx vitest run src/routes/cover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Errors go through `requestFailureMessageFs`. Then `npm run openapi:types`.
- [ ] **Step 4: Run** the tests, `npx vitest run src/workspace/book-op-lock.guard.test.ts src/workspace/raw-error-body.guard.test.ts`, `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): designed cover route, Remove falls back to designed, cover meta (#4013)`.

### Task 8: Re-render a designed cover when a rendered field changes

**Files:**
- Modify: `server/src/routes/book-state.ts`, both branches of the `state` slice `PUT` (the `moveBookFolder` branch ~`:1610-1635` and the in-place branch ~`:1636-1660`); `CLAUDE.md` (add this site to the "handlers swallow it deliberately" enumeration and bump its count)
- Test: `server/src/routes/book-state.test.ts` (or the existing PUT-state test file)

**Interfaces:**
- Consumes: `designedFieldsFromState`, `renderDesignedCover`, `commitDesignedCoverLocked`.
- Rendered fields: `title`, `author`, `series`, `seriesPosition`, `isStandalone`, `language`.

- [ ] **Step 1: Failing tests**
  - `title change on a designed cover re-renders in the NEW folder` (Review Focus 4): `cover.jpg` exists in the moved folder, `coverImage.version` changed, the old folder does not exist.
  - `series-position change re-renders in place`; `standalone toggle re-renders without a series line`; `language change re-renders`.
  - `edit on a non-designed cover does not touch cover.jpg`; `an edit that changes no rendered field does not render` (spy).
  - `renderer failure leaves the edit 200 and the old cover in place`; `a commit-step lock timeout leaves the edit 200` (stub to throw `LockAcquisitionTimeoutError`) and is logged.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.** Decide "rendered field changed and source is `designed`" from the pre-write state. After the metadata write (and after `moveBookFolder` in that branch), render (CPU only; the handler already holds `book-op`), then `commitDesignedCoverLocked(<post-move bookDir>, bytes, c => c?.source === 'designed')`. Best-effort: catch, log in full, never fail the PUT. Update CLAUDE.md's enumeration in the same commit.
- [ ] **Step 4: Run** the tests and `npx vitest run src/workspace/state-lock.guard.test.ts src/workspace/book-op-lock.guard.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): re-render a designed cover on metadata edits (#4013)`.

### Task 9: Cover picker gets a staging target, a Designed tile and the new Remove contract

**Files:**
- Modify: `src/modals/cover-picker.tsx`; callers that treat `onPicked('')` as removed (`src/components/library/library-grid.tsx`, `src/components/library/library-table.tsx`, `src/views/listen.tsx`, `src/routes/index.tsx`); callers pass `currentCoverSource` from `LibraryBook.coverSource`
- Test: `src/modals/cover-picker.test.tsx`

**Interfaces:**
- Produces:
  - Props: `bookId: string` becomes `target: { kind: 'book'; bookId: string } | { kind: 'staging'; tempId: string; fields: { title: string; author: string | null; series: string | null; seriesPosition: number | null; language: string | null } }`; new `currentCoverSource: CoverImageSource | null`.
  - `onPicked(choice: { coverImageUrl: string | null; cover?: { kind: 'preview'; choiceKey: ChoiceKey; framing?: CoverFraming } | { kind: 'designed' } })`. In staging mode `cover` is set; in book mode `coverImageUrl === null` means the gradient (renderer-failure path only).
  - A "Designed cover" tile first in the grid in both modes (staging: `stagedDesignedPreviewUrl`; book: `setDesignedCover`). Remove is hidden when `currentCoverSource === 'designed'`.
  - Staging mode: the Frame tab edits framing locally and returns it in `cover.framing`; it never calls `patchCoverFraming`.

- [ ] **Step 1: Failing tests:** staging mode lists `findStagedCoverCandidates` results and returns a `preview` choice; staging Designed tile returns `{ kind: 'designed' }`; book Designed tile calls `setDesignedCover`; Remove calls `removeCover` and passes the returned URL; Remove hidden when source is designed; staging upload returns `choiceKey: 'upload'`; staging Frame tab makes no API call and returns framing; Designed tile ≥44px on coarse pointer (class assertion).
- [ ] **Step 2: Run** `npx vitest run src/modals/cover-picker.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.** Update the callers. The gradient fallback in the cards and Listen stays.
- [ ] **Step 4: Run** `npm test` (full suite) and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(frontend): cover picker staging mode, designed tile, new Remove contract (#4013)`.

### Task 10: Details screen cover tile

**Files:**
- Modify: `src/views/confirm-metadata.tsx` (the optimistic card at ~`:176` uses the response `coverImageUrl`; the confirm call handles `CoverPreviewExpiredError`), `src/store/manuscript-slice.ts` (carry `hasEmbeddedCover` if `importCandidate` needs it)
- Create: `src/components/confirm-cover-tile.tsx` and its test

**Interfaces:**
- Produces: `useStagedCoverChoice(tempId, fields) → { previewUrl: string; provenance: 'epub' | 'openlibrary' | 'apple' | 'google' | 'designed' | 'upload' | 'searching'; confirmCover: ConfirmCover; pick(choice): void; repreview(): Promise<void> }`.
  - Explicit-pick stickiness: after `pick`, field edits never change a `preview` choice. A picked `designed` choice re-fetches its preview (debounced 600 ms) on field edits, and Confirm sends `{ kind: 'designed' }`, so the server renders the final fields.
  - With no explicit pick and no embedded cover: show the designed preview as a placeholder; start the candidate search (debounced 600 ms on title/author edits). When the first candidate's preview loads (`<img onLoad>`), it becomes the default.
  - While searching with no default, `confirmCover` is `{ kind: 'auto' }`.
- Copy (exact): provenance lines `From your EPUB`, `Found on OpenLibrary` / `Found on Apple Books` / `Found on Google Books`, `Designed cover`, `Your upload`, `Still looking…`. The button reads `Change`. The 409 fallback note reads: `That cover expired before you confirmed, so we'll find one for you after import.`

- [ ] **Step 1: Failing tests:** embedded is the default when present; designed placeholder then swap-in when the first candidate loads; explicit preview pick survives title edits; picked designed re-previews on title edits and confirms as `designed`; confirm while searching sends `auto`; `CoverPreviewExpiredError` re-previews once and re-confirms, a second one sends `auto` and shows the note, and the title is never changed (Review Focus 3, client half); the optimistic library card uses the response `coverImageUrl`; phone tile above the fields, `sm:` to the left (class assertion).
- [ ] **Step 2: Run** `npx vitest run src/components/confirm-cover-tile.test.tsx src/views/confirm-metadata.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement**, following the sketch in spec §7.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(frontend): cover tile on the details screen (#4013)`.

### Task 11: Analysing screen shows the cover

**Files:**
- Modify: `src/views/analysing.tsx` (heading block ~`:1730`; it receives `bookId?: string | null`)
- Create: `src/hooks/use-book-cover-meta.ts` (or the repo's hook location) and its test
- Test: `src/views/analysing.test.tsx`

**Interfaces:**
- Produces: `useBookCoverMeta(bookId: string | null) → { coverImageUrl: string | null; source: CoverImageSource | null }`. Seeds from the library slice's entry when present, calls `getCoverMeta` on mount, then polls every 4 s while `coverImageUrl` is `null`, for at most 2 minutes; stops on unmount.

- [ ] **Step 1: Failing tests:** shows the cover beside the heading when meta has a URL; `auto` path: `null` then a URL on a later poll → the tile appears (fake timers); stops polling after 2 minutes; no `bookId` → no tile and no calls; reload/deep link with a hydrated library shows it without waiting for a poll.
- [ ] **Step 2: Run** `npx vitest run src/views/analysing.test.tsx src/hooks/use-book-cover-meta.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Square tile, above the heading on phones and to its left from `sm:`; `alt=""`. While `null`, show the book's gradient with `Finding a cover…`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(frontend): show the cover on the Analysing screen (#4013)`.

### Task 12: Install scripts fetch the CJK cover fonts

**Files:**
- Modify: `pinokio-scripts/install.js` and `pinokio-scripts/update.js` (a `shell.run` step `node scripts/fetch-cover-fonts.mjs` after the build), `launch.mjs` (set `COVER_FONTS_DIR` to `<install>/models/fonts`, next to the `KOKORO_*_PATH` entries at ~`:143`), `scripts/setup-versioned-install.mjs` (create `<install>/models/fonts/`), `server/src/upgrade/apply.ts` (after a successful apply, run the fetch into `COVER_FONTS_DIR` if `--check` fails; best-effort: a failure is logged and never fails the upgrade), `INSTALL.md` (a step after "Install Node deps" on Windows, macOS and Linux: `npm run fonts:cover`, with the one-line reason), the Pinokio tests under `pinokio-scripts/` (`npm run test:pinokio`), `server/src/upgrade/apply.test.ts`
- Test: the Pinokio menu/script test asserts the fetch step is present in install and update; `launch.mjs`'s env test (or a new one) asserts `COVER_FONTS_DIR`; `apply.test.ts` asserts a fetch failure leaves the upgrade successful and a present-and-valid font set triggers no download.

- [ ] **Step 1: Failing tests** as listed.
- [ ] **Step 2: Run** `npm run test:pinokio`, `cd server && npx vitest run src/upgrade/apply.test.ts`, and the launch test. Expected: FAIL.
- [ ] **Step 3: Implement.** No `postinstall` hook: `npm install` must not download fonts (CI, worktrees).
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ops): install scripts fetch the CJK cover fonts (#4013)`.

### Task 13: E2E, release notes and ship bookkeeping

**Files:**
- Create: `e2e/cover-before-analysis.spec.ts`
- Modify: `e2e/responsive/coverage.spec.ts` (details screen with cover), `docs/release-notes-next.md`, `RELEASE_NOTES.md`, this plan's status and Ship notes

- [ ] **Step 1: The e2e spec (mock mode).** Mock cover URLs resolve to the Vite-imported fixture; the spec also `page.route`s `**/api/books/*/cover*` and `**/api/import/*/cover/**` to serve the fixture JPEG and fails on any request to an external host. Flow: upload → the details screen shows a cover tile with a provenance line and the `<img>` has `naturalWidth > 0` → Change → pick "Designed cover" → Confirm → the Analysing screen's cover `<img>` has a `src` containing `/cover?v=` **and** `naturalWidth > 0`.
- [ ] **Step 2: Run** `npm run test:e2e -- cover-before-analysis` and `npm run test:e2e:mobile -- --grep coverage`. Expected: PASS.
- [ ] **Step 3: Register row:** add the on-box row described under "On-box acceptance" to the register, regenerate with `npm run register:build`, run `npm run check:onbox-register`, and edit the live-view HTML (publishing follows the register's procedure at ship).
- [ ] **Step 3b: Release notes:** technical (PR-refed) and a brand-voice line, e.g. "Your book's cover now shows up before analysis — found, pulled from your EPUB, or designed for you." Mention in both that a changed cover now reaches the companion.
- [ ] **Step 4: Run** `npm run verify:fast:branch` and `npm run check:cycles`. Expected: green.
- [ ] **Step 5: Commit** `docs(docs): release notes for cover before analysis (#4013)`.

## Test plan

### Automated coverage

Per task above. Seams covered across the client/server boundary: the server flow test (Task 6), the API client's 409 mapping (Task 6), and the e2e with real image loads (Task 13). Cross-OS font behaviour: Task 1's measured fixtures on ubuntu (`verify.yml`) and macOS/Windows (`cross-os.yml`; also every release via `release.yml`).

### Manual acceptance walkthrough

On a dev box with the real server (`npm run dev`):

1. Import `server/src/parsers/__fixtures__/covers/epub3-cover.epub`. The details screen shows `From your EPUB` with the fixture image. Confirm; Analysing shows the same image; the library card and Listen match.
2. Import a coverless `.md` (`server/src/__fixtures__/the-coalfall-commission.md`). The tile shows a designed cover, then swaps to an online match if one loads. Change → Designed cover → edit the title → the preview follows. Confirm; the cover shows the edited title.
3. In the library, rename that book. The designed cover re-renders with the new title without a hard reload.
4. Remove a fetched cover from Listen: it becomes the designed cover; Remove is now hidden.
5. With the companion paired, change a cover and sync: the companion shows the new cover.

## Out of scope

- AI-generated artwork (#5958, fs-81).
- Backfilling covers for existing, sample or bundle-imported books (owner decision).
- Surviving a server restart between upload and Confirm (the existing 410 path).

## On-box acceptance

One row owed, added to `docs/testing/onbox-acceptance-register.md` (and its live view, per Before-shipping step 3) by Task 13: **CJK cover fonts arrive through a real install.** Prerequisite: a clean machine or VM with network. Observe: (1) a fresh Pinokio install leaves the four Noto files in `server/assets/fonts-cjk/` with matching hashes; (2) an in-app upgrade on a versioned install without them leaves them in `<install>/models/fonts/`, and the upgrade succeeds with the network cut; (3) after either, importing `server/src/__fixtures__/the-coalfall-commission.zh.md` with no online match shows a designed cover in Chinese type on the details screen. Nothing else needs hardware: cross-OS font rendering is proven by Task 1's stop condition and `release.yml`; the companion change has `flutter test`.

## Ship notes

_Filled at ship time._

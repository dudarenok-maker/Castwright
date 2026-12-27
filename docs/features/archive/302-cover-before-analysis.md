---
status: stable
shipped: 2026-12-17
owner: null
---

# Cover before analysis Implementation Plan (#4013)

> Status: stable (shipped 2026-12-17, PR #6041). Design approved 2026-12-15; plan revised after three Premium adversarial reviews (assumption-checker on Fable: 2026-12-15, 2026-12-16, and a third on Tasks 1 and 12 on 2026-12-16) and six owner decisions of 2026-12-16 (letters drawn as outlines; CJK fonts fetched by the server; the manifest checked by the release workflow; a visible reason while fonts download; dash variants folded; Latin runs in a CJK title drawn with Lora). See the spec's "Revisions after plan review" section.
> Key files: `server/src/cover/designed.ts`, `server/src/cover/fonts.ts`, `server/src/cover/text-layout.ts`, `server/src/cover/font-install.ts`, `server/src/cover/gradient.ts`, `server/src/cover/designed-write.ts`, `server/src/cover/cover-url.ts`, `server/src/cover/limits.ts`, `server/src/cover/staging-previews.ts` (all new), `server/src/routes/import-cover.ts` (new), `server/src/parsers/epub-cover.ts` (new), `server/src/store/import-staging.ts`, `server/src/routes/import.ts`, `server/src/routes/cover.ts`, `server/src/cover/store.ts`, `server/src/cover/upload.ts`, `server/src/routes/book-state.ts`, `server/src/workspace/scan.ts`, `server/src/routes/library-sync-manifest.ts`, `server/src/index.ts`, `openapi.yaml`, `src/lib/api.ts`, `src/modals/cover-picker.tsx`, `src/views/confirm-metadata.tsx`, `src/views/analysing.tsx`, `apps/android/lib/src/data/cover_thumbnails.dart`
> URL surface: the upload → details ("Confirm book details") → Analysing flow; the cover picker everywhere it opens
> OpenAPI ops: `GET /api/import/{tempId}/cover/candidates`, `GET /api/import/{tempId}/cover/preview/{choiceKey}`, `GET /api/import/{tempId}/cover/designed-preview`, `POST /api/import/{tempId}/cover/upload`, `POST /api/books` (new `cover` field, `coverImageUrl` in the response), `POST /api/books/{bookId}/cover/designed`, `DELETE /api/books/{bookId}/cover` (now 200 + URL), `GET /api/books/{bookId}/cover/meta`

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Settle every new book's cover on the details screen before analysis starts. The cover comes from the EPUB's embedded cover, then an online match, then a server-rendered designed cover. That one `cover.jpg` is then shown on Analysing, the library, Listen, exports and the companion.

**Architecture:** Cover bytes are previewed and cached on the in-memory import staging entry. `POST /books` writes exactly the previewed bytes (or a designed cover rendered from the final fields) inside the existing creation span. `auto` keeps today's detached background fetch, which now ends in a designed render and never overwrites a cover that landed meanwhile. The designed cover is drawn without any system text engine: a JS font library reads the font file's bytes, our own line-breaker lays out the text, each glyph becomes an SVG path, and sharp only rasterises paths over a gradient. Fonts are read from buffers, so install paths never matter, and layout is pure JS, so it is identical on every OS. Lora is committed; the CJK fonts are downloaded by the server on start. Cover URLs carry `?v=<numeric version>`, so every change is a new URL in the browser and on the companion.

**Tech Stack:** Node/Express + TypeScript server, `sharp` 0.35.6 (SVG rasterising and JPEG only), a font-parsing library (`fontkit` expected, `opentype.js` the alternative, both MIT; chosen by the measured gate in Task 1 Step 1), yauzl/epub2 for EPUB, React 18 + RTK frontend, Flutter companion, Vitest, Playwright, flutter test.

**Spec:** [`docs/superpowers/specs/2026-12-15-cover-before-analysis-design.md`](../../superpowers/specs/2026-12-15-cover-before-analysis-design.md). Read it, including its "Revisions after plan review" section, before any task.

## Benefit / Rationale

- **User:** a new book looks finished from the first screen. Its cover is visible and changeable before the long analysis, and it is never blank in an audiobook player.
- **Technical:** an EPUB's own cover is used (exact, offline), and a cover change now reaches the browser and the companion immediately. This fixes today's 1-hour browser cache and the companion's forever cache.
- **Architectural:** every book created through the details screen has a `cover.jpg`, unless no cover can be drawn for it (its script's fonts are not downloaded yet, or its text has glyphs the font lacks), in which case it keeps the gradient. `coverImage.source` gains `epub` and `designed` (reserving `generated` for #5958), and the client can finally see a book's cover source.

## Architectural impact

- New server module family under `server/src/cover/` (renderer, fonts, text layout, font download, gradient, designed-write, URL minting, limits). `cover/limits.ts` is a leaf so the parser layer can import the size cap without pulling in the lock graph.
- `server/assets/fonts/` is a new runtime asset directory holding Lora and `cjk-manifest.json` (URLs, sizes and sha256s of the CJK fonts); the release zip and its manifest test must carry it. The CJK fonts are **not** in the repo or the release zip: the server downloads any that are missing, in the background on start, into a cover-fonts directory outside the release, so they survive in-app upgrades and need no launcher change. Test-only CJK **subsets** (just the glyphs the tests draw) are committed under `server/src/cover/__fixtures__/fonts/`, so no test or CI job downloads anything.
- Import staging grows a per-entry preview cache (bounded) and a merged candidate map (bounded).
- `LibraryBook` gains `coverSource`; the cover URL gains a version query. The companion's thumbnail cache becomes version-aware.
- One new deliberate lock-timeout swallow site (Task 8), recorded in CLAUDE.md's enumeration; each task that adds a `requestFailureMessage(Fs)` call site updates CLAUDE.md's call-site count and per-file list in the same commit.
- A new runtime dependency: one font-parsing library (Task 1). sharp's SVG loader is used only on SVG the server generates itself (paths and a gradient, no text, no external references); uploads still never reach it (#3533).

## Invariants to preserve

- Lock order `design → library-voice → book-op → book-path-claim → cast → book → state-json`; `state-json` is a leaf; never nest `withBookOp`; a `/:bookId` write handler carries a textual `withBookOp(` (G2 of `book-op-lock.guard.test.ts`).
- No network fetch and no render inside `withBookPathClaim`.
- No raw caught-error message in a 5xx body (`raw-error-body.guard.test.ts`).
- The EPUB parse path (`parseManuscript`, the parse worker, `parse-in-worker.parity.test.ts`) is untouched: cover extraction lives in `POST /import` only.
- The import cycle allowlist (`server/madge-cycles-allowlist.json`) does not grow.
- Mock mode stays whole.

## Global Constraints

- Fonts: Lora (OFL) Regular + SemiBold for Latin and Cyrillic, **committed** under `server/assets/fonts/`; Noto Serif SC and Noto Serif JP (OFL) Regular + SemiBold for `zh` and `ja`, **downloaded by the server, not bundled** (owner decisions 2026-12-16). Static TTF/OTF only, never woff2 or a collection. No runtime font CDN for the web app (#698) and no General Sans in an image. The CJK files' URLs, sizes and sha256s live in `server/assets/fonts/cjk-manifest.json`, the single source the downloader and the checks read.
- Font sources are pinned to commits, never a branch or a release page:
  - Noto: `https://raw.githubusercontent.com/notofonts/noto-cjk/9b0f1436e455d902de067a2501422e5dc71ad16b/Serif/SubsetOTF/{SC,JP}/NotoSerif{SC,JP}-{Regular,SemiBold}.otf` (noto-cjk tag `Serif2.003`; about 36 MB for the four files). Each manifest entry also lists the jsDelivr mirror of the same commit path, `https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@9b0f1436e455d902de067a2501422e5dc71ad16b/Serif/SubsetOTF/…`, tried when the primary fails. The sha256 protects both.
  - Lora: the static TTFs from `cyrealtype/Lora-Cyrillic` `fonts/ttf/`, at a commit SHA recorded in the Task 1 commit body and in `NOTICE`.
  - The manifest is proven against the real bytes by `font-install-cli --verify-manifest` (Task 12), run by the maintainer when the manifest changes and by `release.yml` before publish (owner decision 2026-12-16). PR CI still downloads nothing.
- `NOTICE` lists Lora (committed) and the Noto subsets (committed fixtures); `server/.env.example` documents `COVER_FONTS_DIR`.
- Cover-fonts directory: `COVER_FONTS_DIR` if set; else, on a versioned install, `<installRoot>/models/fonts`; else (a checkout or Pinokio install) `~/.castwright/cover-fonts`, shared by every worktree and every server process on the box, so all writes into it are safe across processes. A versioned install is detected through `server/src/upgrade/paths.ts` **and** the `.current-version` marker `launch.mjs:116-117` requires; a checkout that merely sits under a folder named `releases` is not one. The server creates the directory. The CLI loads `server/.env` from its own file location, not the working directory, so it and the server always resolve the same directory.
- Text is drawn as glyph outlines from font **buffers**: no sharp `text` input, no Pango, no fontconfig, no system fonts, ever. A script whose fonts are missing or fail their sha256 refuses only its own renders (`DesignedCoverError('fonts-pending')`) and re-triggers the download, at most once per 5 minutes; the others keep working.
- In a `zh` or `ja` title, runs of Latin or Cyrillic letters (with their punctuation and digits) are measured and drawn with Lora; everything else with the Noto font (owner decision 2026-12-16).
- Measuring and drawing use the same shaped run (the library's layout with kerning and ligatures), never a per-character sum.
- Text normalisation, in this order: strip C0/C1 controls, U+FFFC, U+FFFD and `\p{Default_Ignorable_Code_Point}`; NFC; fold dash variants to dashes Lora has (U+2010 and U+2011 → `-`, U+2012 → `–`, U+2015 → `—`; owner decision 2026-12-16); collapse whitespace; trim. Any other character the font lacks (e.g. `★`, `→`) still refuses with `DesignedCoverError('glyphs')`.
- Memory: the server's resident memory with all six fonts cached and one cover rendered per script stays under 200 MB above a bare Node baseline.
- Designed cover: **1600×1600 JPEG**, centred type block, two-stop gradient taken from the caller (never computed inside the renderer). The title size steps are `140, 132, …, 76, 72` (8 px steps, the last clamped to the 72 px floor). The title takes the largest size at which it fits in at most 4 lines **without splitting any word**; only at 72 px may a word wider than the line break by grapheme cluster; past that, the 4th line ends in `…`. Author and series are one line each, ending in `…` when too long. Nothing ever draws outside the 1280 px text box. The series line is language-neutral: `<series> · <position>` (or just `<series>`), with no "Book N of". A standalone book has `series: null` (the `Standalones` sentinel never reaches the renderer).
- No network fetch and no render inside `withBookPathClaim`. Never call `updateStateAtDir`/`patchStateCover` inside the creation span.
- New route errors go through `requestFailureMessage` / `requestFailureMessageFs`. No raw `(e as Error).message` in a 5xx body.
- Type shapes come from `openapi.yaml`. Run `npm run openapi:types` after every edit to it, and never hand-write `src/lib/api-types.ts`.
- Mock mode stays whole: every new `api.*` call has a `src/mocks` counterpart; mock cover images are Vite-imported fixture assets (same-origin URLs, since `safeImageSrc` refuses `data:`/`blob:`), never live provider URLs.
- Touch targets: `min-h-[44px] fine-pointer:min-h-0` (plus `min-w-[44px] fine-pointer:min-w-0` for icon-only controls).
- Cover sources never fail an import or a Confirm, except the explicit `cover_preview_expired` 409, which the client recovers from. An explicit choice (`preview` or `designed`) that cannot be written leaves the book on the gradient; it is never silently replaced by an online search.
- Staging preview cache: at most **8** candidate previews per entry, plus `embedded` and `upload`; least-recently-used candidate preview evicted first; `getPreview` counts as a use. The merged candidate map is capped at 48 ids. The 30-minute entry expiry is kept.
- Any expired or unknown `tempId` answers **410** on every staging route with the same body `POST /books` already sends (`{ error: 'Import expired or already consumed. Please re-upload.' }`, `import.ts:230-234`), plus `code: 'staging_expired'`; `POST /books` gains the same `code`.
- Embedded-cover entries larger than `MAX_COVER_BYTES` (moved to the leaf `server/src/cover/limits.ts`, imported by `cover/store.ts` and `parsers/epub-cover.ts`) are dropped **before** decode.
- The cover URL version `v` is a non-negative integer (epoch ms), never an ISO string.
- Commit subjects follow `<type>(<scope>): <subject>`. Every task is one commit, or more if a task says so. Never `--no-verify`.

## Review Focus

1. **A picked or embedded cover replaced after Confirm.** The detached `backgroundFetchCover` runs only for `auto`, and under its own `withBookOp` it writes nothing if `coverImage` is already set. Expected: the bytes the user saw are the bytes on disk a minute later. Tests in Task 6.
2. **Install paths and long titles.** The app installed under a folder named in Cyrillic, CJK or with accents; a 250-character title; `Fish & Chips` or `<b>x</b>` in a title. Expected: a designed cover that renders, fits the canvas and shows the characters literally, checked on the decoded pixels, not on the layout's own numbers (a mirrored, mis-scaled or blank cover must fail CI). Tests in Task 1.
3. **A preview evicted (or never cached) before Confirm.** Expected: 409 `cover_preview_expired`; the client re-previews once and re-confirms; a second 409 sends `auto` with the inline note; the title is never renamed (the 409 is not a slug collision). A server restart is the existing 410 "import expired" path, unchanged. Tests in Tasks 6, 10 and the API client test.
4. **Renaming a book with a designed cover.** Expected: the re-rendered cover lands in the **new** folder with the new title, the version changes in the same state write as the file, and the old folder is not recreated. Test in Task 8.
5. **A title with no spaces, or a CJK title.** Expected: it wraps by character, stays inside the margins, and lays out identically on every OS (layout is pure JS). Tests in Task 1.

---

## File structure

| File | Responsibility |
|---|---|
| `server/assets/fonts/` (new, committed) | `Lora-Regular.ttf`, `Lora-SemiBold.ttf`, `OFL.txt`, `cjk-manifest.json` |
| cover-fonts directory (downloaded, never committed) | `NotoSerifSC-Regular.otf`, `NotoSerifSC-SemiBold.otf`, `NotoSerifJP-Regular.otf`, `NotoSerifJP-SemiBold.otf` |
| `server/src/cover/__fixtures__/fonts/` (new, committed, never in the release zip) | Test-only Noto subsets covering exactly the test strings, `OFL.txt`, and `make-subsets.md` (the exact `pyftsubset` command, run once by a maintainer, with `--name-IDs='*'` so the licence name records survive) |
| `server/src/cover/fonts.ts` (new) | Font directory resolution, per-script loading from buffers (cached), sha256 checks, glyph coverage |
| `server/src/cover/font-install.ts` (new) | `ensureCoverFonts`: downloads missing CJK fonts on start and on a `fonts-pending` refusal |
| `server/src/cover/font-install-cli.ts` (new) | The CLI: install (`--best-effort` for install scripts) and `--verify-manifest` |
| `server/src/cover/text-layout.ts` (new) | Line breaking, shrink-to-fit and ellipsis, in pure JS over glyph advances |
| `server/src/cover/gradient.ts` (new) | The single `deterministicGradient(seed)`; replaces the two private copies in `import.ts:61` and `scan.ts:692` |
| `server/src/cover/designed.ts` (new) | `renderDesignedCover` (SVG of glyph paths → sharp → JPEG), `composeSeriesLine` |
| `server/src/cover/designed-write.ts` (new) | `designedFieldsFromState`, `commitDesignedCoverLocked`, `writeDesignedCover` |
| `server/src/cover/cover-url.ts` (new) | `coverImageUrlFor`, the single place a cover URL is minted |
| `server/src/cover/limits.ts` (new) | `MAX_COVER_BYTES` (leaf, no imports) |
| `server/src/cover/staging-previews.ts` (new) | The preview cache and candidate map on `StagedImport` |
| `server/src/routes/import-cover.ts` (new) | The four staging routes |
| `server/src/parsers/epub-cover.ts` (new) | Locates and reads the embedded cover from the uploaded EPUB |

---

### Task 1: Fonts and the designed-cover renderer (glyph outlines)

**Files:**
- Create: `server/assets/fonts/{Lora-Regular.ttf,Lora-SemiBold.ttf,OFL.txt,cjk-manifest.json}`, `server/src/cover/__fixtures__/fonts/*` (Noto SC/JP subsets for the test strings, plus `make-subsets.md`), `server/src/cover/fonts.ts`, `server/src/cover/text-layout.ts`, `server/src/cover/gradient.ts`, `server/src/cover/designed.ts`
- Test: `server/src/cover/designed.test.ts`, `fonts.test.ts`, `text-layout.test.ts`, `gradient.test.ts`
- Modify: `server/package.json` and its lockfile (the chosen font library, pinned to an exact version); `NOTICE` (Lora entry with its source commit; Noto subsets as test fixtures); `server/.env.example` (`COVER_FONTS_DIR`); `server/src/test-setup.ts` (set `COVER_FONTS_DIR` to a per-run temp dir, as it already does for `USER_SETTINGS_FILE`, so no server test reads the real `~/.castwright/cover-fonts`); `server/src/routes/import.ts:61` and `server/src/workspace/scan.ts:692` (import `deterministicGradient` from `cover/gradient.ts`; first confirm the two copies are identical; if not, keep `scan.ts`'s and say so in the commit body); `scripts/build-release-zip.mjs` (include `server/assets/**`; exclude `server/src/cover/__fixtures__/fonts/**`, which the existing `'server/src/**'` include would otherwise ship); `scripts/tests/release-manifest.test.mjs` (Lora and `cjk-manifest.json` are in the zip list; no `.otf` and nothing under `__fixtures__/fonts` is)

**Interfaces:**
- Produces:
  - `type CoverScript = 'latin' | 'cjk-sc' | 'cjk-jp'`; `scriptForLanguage(language: string | null): CoverScript` (`zh*` → `cjk-sc`, `ja` → `cjk-jp`, else `latin`)
  - `coverFontsDir(): string` (per Global Constraints); `setFontSourcesForTest(map)` test seam; `setFontsPendingHandler(fn: (script: CoverScript) => void)`, registered by `server/src/index.ts` with the rate-limited `ensureCoverFonts` (Task 12), so `fonts.ts` never imports `font-install.ts`
  - `loadScriptFonts(script): Promise<{ regular: Font; semibold: Font }>`: reads each file with `fs.readFile`, checks its sha256 (Lora against constants in `fonts.ts`, Noto against `cjk-manifest.json`), parses from the buffer and caches per script. A missing or mismatched CJK file → `DesignedCoverError('fonts-pending')` for that script only and a call to the pending handler; a Lora or parse failure → `DesignedCoverError('font')`. Nothing is cached on failure, so fonts downloaded after start are picked up without a restart.
  - `normaliseCoverText(s: string): string`, in the Global Constraints order (strip, then NFC, then fold dashes, then whitespace). What is checked is what is drawn.
  - `missingGlyphs(fonts: ScriptFonts, text: string): string[]` (a character is covered by the font its run is drawn with)
  - `layoutLines(fonts, text, sizePx, maxWidth, maxLines, opts: { splitWords: boolean }): { lines: string[]; truncated: boolean; splitWord: boolean }`: greedy over grapheme clusters (`Intl.Segmenter`). Breaks at spaces, and between any two CJK ideographs or kana. No line may start with `、。，．・：；？！）」』】〉》〕］｝”’…—`, and none may end with `（「『【〈《〔［｛“‘`. With `splitWords: false` a word wider than `maxWidth` is reported, not split. Widths come from the shaped run (kerning and ligatures).
  - `fitTitle(fonts, text): { sizePx: number; lines: string[] }`: sizes `140, 132, …, 76, 72`; the largest size that fits in at most 4 lines with no split word; else 72 px with words split by grapheme cluster; then `…`.
  - `class DesignedCoverError extends Error { kind: 'fonts-pending' | 'font' | 'glyphs'; script: CoverScript }`
  - `composeSeriesLine(series: string | null, position: number | null): string | null`
  - `deterministicGradient(seed: string): [string, string]`
  - `renderDesignedCover(input: { title: string; author: string | null; series: string | null; seriesPosition: number | null; language: string | null; gradient: [string, string] }): Promise<Buffer>`, a JPEG. Any failure that is not already a `DesignedCoverError` is wrapped as `DesignedCoverError('font')`, with the cause logged, so every caller handles one class. A test-only option `flatBackground: string` replaces the gradient with one colour, for the pixel tests.

- [ ] **Step 1: Choose the library.** Download the four Noto files from the pinned URLs in Global Constraints and the two Lora TTFs into a scratch dir. For each library, in a fresh `node` process, measure: parse time per file; process RSS before loading anything, and after all six fonts are loaded and one cover is laid out per script; and correct outlines, judged by the Step 3 pixel tests run against the real fonts. **Gate:** every file parses in under 3 s, the RSS increase stays under 200 MB, the pixel tests pass, and `npm run audit:server` is clean. Pin the passing library to an exact version. The third review measured fontkit 3.1.1 at +77 MB with all six fonts (opentype.js 2.0.2: +633 MB), so fontkit is expected to win. Record the numbers in the commit body. If neither passes, **stop and report to the controller.**
- [ ] **Step 2: Commit Lora, the manifest and the subsets.** Lora's two static TTFs come from the pinned `cyrealtype/Lora-Cyrillic` commit; the manifest's URLs, mirror URLs, sizes and sha256s are measured from the files downloaded in Step 1. Build the subsets with the command in `make-subsets.md` (it keeps all name records); they cover exactly the CJK test strings below. Add `OFL.txt` beside both the committed fonts and the subsets, and the `NOTICE` entries.
- [ ] **Step 3: Write the failing tests**
  - `renders a 1600x1600 JPEG`: `sharp(buf).metadata()` → `{ format: 'jpeg', width: 1600, height: 1600 }`.
  - `fonts load from any path`: copy the font files to `<tmp>/cover fonts ünï Шрифты 字体/` and render, on every OS (on Windows this is the round-2 failure case). Uses `setFontSourcesForTest` and a fresh module (`vi.resetModules()`), so no earlier load can mask it.
  - `missing font refuses only its script`: CJK sources pointed at an empty dir → `zh` throws `kind: 'fonts-pending'` and calls the pending handler once, `en` still renders.
  - `wrong hash refuses`: a copied-then-modified CJK file → `kind: 'fonts-pending'`; a modified Lora → `kind: 'font'`.
  - `fonts arriving later are picked up`: an empty dir refuses; after the files are copied in, the next render succeeds.
  - `characters render literally`: `Fish & Chips`, `A < B`, `<b>x</b>` and `"Q" & 'A'` render; the SVG handed to sharp contains no `<text` element; the layout's `lines.join('')` (spaces aside) equals the normalised input; and the SVG's `<path` count equals the number of non-space glyphs drawn.
  - Pixel oracle (render with `flatBackground`, decode with `sharp(...).raw()`, count pixels that differ from the background by more than a threshold):
    - `ink lies inside the text box and is centred`: for the six fixture titles and the 250-character title, the ink bounding box lies within the 1280 px box, and its vertical centre is within 24 px of the canvas centre.
    - `ink amount is plausible`: the ink count for each fixture title lies within ±15% of a value recorded in the inline snapshot; a blank render (0) and a doubled render both fail.
    - `glyphs are upright`: a cover whose title is `L` alone has its ink mass in the lower-left quadrant of its own bounding box (a font drawn y-up without the flip fails).
  - Normalisation: `e` + U+0301 normalises to `é`; `Well‑Known` (U+2011) folds to `-` and renders; a title with `★` → `kind: 'glyphs'`; a C0 control and U+FFFD are stripped.
  - `glyph check refuses a Greek title on an en book` (`'Ἰλιάς'`), and `a Greek author on a Latin title` → `kind: 'glyphs'`. `'Tit​le­'` renders.
  - `zh uses Noto SC; ja uses Noto JP` (with the committed subsets).
  - `Latin runs in a CJK title use Lora`: for `煤落委托书 O’Brien`, the width of the `O’Brien` run equals Lora's shaped advance at that size, not Noto SC's (whose `’` is a full em).
  - text-layout:
    - `long unbroken word breaks by character within maxWidth`
    - `CJK breaks between ideographs and never starts a line with 。`
    - `a 250-character title fits in 4 lines at ≥72 px with a trailing …`
    - `a short title stays at 140 px`
    - `the size steps end at 72` (`…, 80, 76, 72`)
    - `long words shrink instead of splitting`: `Kriminalgeschichten` lays out whole on one line (at 124 px or smaller), and `Достопримечательности` whole (at 100 px or smaller)
    - `kinsoku`: no line starts with `”`, `’`, `…` or `—`, and none ends with `“` or `‘`
    - `ligatures are measured as drawn`: the measured width of `office` in Lora equals the width of its drawn paths' advances
    - `author longer than one line ends in …`
  - `layout is deterministic`: the same input gives the same lines and sizes twice, and matches a committed inline snapshot for the six fixture titles `["The Coalfall Commission", "Угольная комиссия", "煤落委托书", "石炭落ちの依頼", "Supercalifragilisticexpialidociouslyunbreakable", "A Very Long Title That Certainly Needs To Wrap Onto Several Lines Of Text"]`.
  - `series line is language-neutral`: `composeSeriesLine('The Kettle Saga', 2)` → `'The Kettle Saga · 2'`; `(null, 2)` → `null`; `('X', null)` → `'X'`.
  - `empty author renders`.
  - `an unexpected sharp error surfaces as DesignedCoverError` (stub sharp to throw).
  - `deterministicGradient` is stable for one seed, and matches the value both old copies produced for a fixed seed.
- [ ] **Step 4: Run** `cd server && npx vitest run src/cover/`. Expected: FAIL (modules not found).
- [ ] **Step 5: Implement.** The SVG is a `linearGradient` background plus one `<path d=…>` per glyph, and nothing else. Fill colours are the existing tokens' hex values, named in a comment. sharp rasterises it and encodes the JPEG (quality 88).
- [ ] **Step 6: Run** the same command. Then stage the new files and run the release-manifest test (it reads tracked and staged files) and `npm run audit:server`. Expected: PASS. Also run the pixel tests once against the real downloaded fonts (`setFontSourcesForTest` pointed at the Step 1 scratch dir) and record the result in the commit body; CI only ever sees the subsets.
- [ ] **Step 7: Commit** `feat(server): designed cover renderer drawing glyph outlines (#4013)`.
- [ ] **Step 8: Cross-OS smoke.** Push and open the draft PR (`verify.yml` runs ubuntu and its Windows job). Then run `gh workflow run cross-os.yml --ref <branch>` for macOS and Windows.
  - **Pass:** the `src/cover/` tests are green on all three. Pixel identity is not required.
  - **Any red:** stop and report to the controller with the failing output.

### Task 2: Versioned cover URLs, cover source on the library, and the new source values

**Files:**
- Create: `server/src/cover/cover-url.ts`, `cover-url.test.ts`
- Modify:
  - every URL site: `server/src/workspace/scan.ts:766-769`, `server/src/routes/library-sync-manifest.ts:139-142`, `server/src/routes/cover.ts:104` and `:253`
  - `server/src/workspace/scan.ts`: the `coverImage` type at `:196` gains `version?: number` and the source union gains `'epub' | 'designed'`; `LibraryBook` (`:468-472`, built at `:961-962`) gains `coverSource`
  - every `coverImage` writer sets `version: Date.now()`: `cover/store.ts` (`patchStateCover`), `cover/upload.ts` (`patchStateLocalCover`), and the framing patch if it rewrites `coverImage`
  - `server/src/cover/sources/types.ts` is **not** widened: `CoverSource` stays the provider set; `CoverImageSource` is a separate type in `cover-url.ts`
  - `openapi.yaml`: `CoverCandidate.source` enum (~`:7409`) gains `epub`; `LibraryBook` gains `coverSource` (nullable enum `openlibrary|apple|google|local|epub|designed`); the `coverImageUrl` descriptions mention the version
  - `src/lib/api-types.ts` (generated); drop every `?t=` cache-buster now that URLs are versioned: `src/modals/cover-picker.tsx:195`, `src/components/library/library-grid.tsx:480-486`, `src/components/library/library-table.tsx:476`, `src/views/listen.tsx:443-447` (and any other cover-URL `?t=` that `git grep -n "?t=" -- src` finds)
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
  - `coverUrl` with `v`: the current file is the persisted `coverThumbPath` (no directory listing: `FileStore` has no list method). Reuse it if its suffix is `v`; otherwise fetch, write the new file, update `coverThumbPath`, then delete the old path. On a failed fetch, return the existing file (stale beats none).
  - `coverUrl` without `v` (a server older than this release): today's behaviour: reuse any existing file, fetch only if none.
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
- Produces: `extractEpubCover(zip: Buffer): Promise<Buffer | null>` (`POST /import` uses memory storage, `import.ts:49`, so the upload is always a buffer). Reads the zip with yauzl `fromBuffer`, returns normalised JPEG bytes via `cover/reencode.ts` or `null`, never throws, and gives up after 10 s (returns `null`). Imports only `cover/limits.ts` and `cover/reencode.ts`.

- [ ] **Step 1: Failing tests,** each asserting a decodable JPEG or `null`: epub3 `properties="cover-image"`; epub2 `<meta name="cover" content="<id>">`; epub2 meta whose content is an href; guide-only `<reference type="cover">` (first `<img>`/`<image>` of the XHTML); no cover; corrupt bytes; entry > `MAX_COVER_BYTES` → `null` without decoding (spy on the reencode helper); `image/svg+xml` → `null`; an `opf:`-prefixed OPF; a route test that `POST /import` of a cover EPUB stages the cover and answers `hasEmbeddedCover: true`, and that an extractor rejection still answers 200 with `false`.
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
  - `GET /api/import/:tempId/cover/designed-preview?title=&author=&series=&seriesPosition=&language=` → `image/jpeg`, `no-store`, rendered with `gradient = deterministicGradient(tempId)`; never cached. Standalone arrives as `isStandalone=1` and becomes `series: null` through `designedInputFromFields` (introduced here, reused by Task 6). `DesignedCoverError` → 422: `kind: 'fonts-pending'` → `{ error: 'cover_fonts_pending', code: 'cover_fonts_pending', script: 'cjk-sc' | 'cjk-jp' }`; any other kind → `{ error: 'designed_unavailable', code: 'designed_unavailable' }`.
  - `POST /api/import/:tempId/cover/upload` (multipart) → `{ choiceKey: 'upload' }`.
  - Unknown or expired `tempId` → **410** with the `POST /books` body plus `code: 'staging_expired'` on all four.
  - Candidate searches are cached on the entry per normalised `(title, author)`, so a debounced edit back to an earlier value does not re-query the three providers.
  - Client: `findStagedCoverCandidates`, `stagedCoverPreviewUrl(tempId, key)`, `stagedDesignedPreviewUrl(tempId, fields)`, `uploadStagedCover`.

- [ ] **Step 1: Failing tests:** cap and LRU (a 9th candidate evicts the least recently used, never `embedded`/`upload`; a re-read refreshes recency); a candidate from an earlier search stays previewable after a later search; never fetches a URL not stored by the candidates call (spy on `fetchCoverJpeg`); a second preview does not re-download; `no-store`; designed preview renders `Fish & Chips`; designed preview with `isStandalone=1` and `series=Standalones` draws no series line (spy on the renderer input); designed failure → 422 `designed_unavailable`, and a missing CJK font → 422 `cover_fonts_pending` with its `script`; upload oversize → 413 through `uploadErrorStatus` (and the per-book route still answers 413); expired tempId → 410 on each route; a 5xx body never contains a path.
- [ ] **Step 2: Run** `cd server && npx vitest run src/cover/staging-previews.test.ts src/routes/import-cover.test.ts src/routes/cover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, then `npm run openapi:types`.
- [ ] **Step 4: Run** the tests, `npm run typecheck`, `npx vitest run src/workspace/raw-error-body.guard.test.ts` and `npm test`. Expected: PASS.
- [ ] **Step 5: Update CLAUDE.md's `requestFailureMessage(Fs)` call-site count and list** for the handlers this task adds. **Commit** `feat(server,frontend): staging cover previews and routes (#4013)`.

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
  - `designedInputFromFields(fields: { title; author; series; seriesPosition; isStandalone; language }, gradient): RenderInput` (from Task 5): the **one** place the standalone rule lives: `series` is `null` when `isStandalone` or the series equals `STANDALONES_SERIES` (`paths.ts:162`). Used by the staging preview, the Confirm render here, and `designedFieldsFromState`.
  - `designedFieldsFromState(state, bookId): RenderInput`, via `designedInputFromFields`, with `gradient = state.coverGradient ?? deterministicGradient(bookId)`
  - `commitDesignedCoverLocked(bookDir: string, bytes: Buffer, when: (current: CoverImage | undefined) => boolean): Promise<boolean>`: must be called inside the caller's `withBookOp`; uses `patchStateCover`'s `beforeWrite` shape so the file write and the `coverImage = { source: 'designed', version, fetchedAt }` stamp happen in one `updateStateAtDir` span, after re-reading state and checking `when`; returns whether it wrote
  - `writeDesignedCover(bookId: string, hintDir: string): Promise<void>`: `peekBook` → `designedFieldsFromState` → render (no lock) → `withBookOp` → re-resolve → **re-validate** (re-read the state; if the rendered fields changed since the peek, re-render inside the span: CPU only, ~60 ms) → `commitDesignedCoverLocked(dir, bytes, c => c === undefined)`; best-effort, logs `DesignedCoverError`
  - `backgroundFetchCover`: its write goes through a new conditional `patchStateCoverIf(bookDir, cover, when)` (the existing `patchStateCover`, `cover/store.ts:109-133`, stays as is for the picker route): under its existing `withBookOp` it re-reads state and writes nothing if `coverImage` is set. On no match or a failed download it calls `writeDesignedCover` (after releasing its own span: never nested). While it runs, the book id is in an in-memory `coverSearchesInFlight` set (removed in `finally`), which Task 7's meta route reads.

- [ ] **Step 1: Failing tests**
  - `preview kind writes byte-identical bytes to .audiobook/cover.jpg` (sha256 vs the previewed bytes; path from `coverImagePath`) and `source` is `epub`, the candidate's provider, `local` (framing persisted) as chosen.
  - `designed kind renders from the final fields` (a title edited after the last designed preview shows the new title's layout: assert via a spy on `renderDesignedCover` input) and `source: 'designed'`.
  - `preview and designed kinds never start backgroundFetchCover` (spy); `auto and absent kinds do`.
  - `backgroundFetchCover writes nothing when a cover already exists` (call it directly on a book with a cover and await it: file and state unchanged). Review Focus 1.
  - `backgroundFetchCover writes designed on no match` and `when the download fails`, and the designed cover carries the standalone book's `series: null`.
  - `no render or fetch inside the path claim`: wrap `withBookPathClaim` via `vi.mock` to set a flag; spies on `renderDesignedCover`/`fetchCoverJpeg` assert the flag is false at every call. Positive control: a test-only variant that renders inside the claim makes the assertion fail.
  - `missing preview key → 409 cover_preview_expired and nothing created` (no book folder).
  - `cover write failure inside the span still creates the book` (stub `writeCoverFile` to throw): 201, no `coverImage`, `coverImageUrl: null`, and **no** `backgroundFetchCover` (an explicit choice is never silently replaced).
  - `designed render failure at Confirm still creates the book`: stub the renderer to throw `DesignedCoverError` and, separately, a plain `Error` → 201, `coverImageUrl: null`, no background fetch.
  - `designed Confirm with isStandalone draws no series line` (spy on the renderer input).
  - `response coverImageUrl is versioned` (and `null` for `auto`).
  - Flow test (`import-cover.flow.test.ts`): `POST /import` a cover EPUB → candidates → preview `embedded` → `POST /books` `{ kind: 'preview', choiceKey: 'embedded' }` → `GET` the returned URL → bytes equal the preview's.
  - Client (`api.test.ts`): a 409 with `cover_preview_expired` throws `CoverPreviewExpiredError`, not `SlugCollisionError`; a plain 409 still throws `SlugCollisionError`.
- [ ] **Step 2: Run** `cd server && npx vitest run src/cover/ src/routes/import.test.ts src/routes/import-cover.flow.test.ts` and `npx vitest run src/lib/api.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Resolve the bytes (or render the designed cover) **before** `withBookPathClaim`. Inside the span, write with `writeCoverFile(coverImagePath(bookDir), bytes)` and fold `coverImage` into the initial `BookStateJsonWrite`. Then `npm run openapi:types`.
- [ ] **Step 4: Run** the tests, `npx vitest run src/workspace/` (lock guards), `npm run typecheck`, `npm test`. Expected: PASS.
- [ ] **Step 5: Update CLAUDE.md's call-site count/list if this task adds curated handlers. Commit** `feat(server,frontend): write the confirmed cover at book creation (#4013)`.

### Task 7: "Use designed cover", Remove falls back to designed, and cover meta (server)

**Files:**
- Modify: `server/src/routes/cover.ts`, `openapi.yaml`, `src/lib/api.ts` (`setDesignedCover`, `removeCover` returns `{ coverImageUrl }`, `getCoverMeta`), mocks
- Test: `server/src/routes/cover.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/books/:bookId/cover/designed` → 200 `{ coverImageUrl }`: `peekBook` → render (outside any lock) → `withBookOp(` in the handler → re-resolve → re-validate (re-render inside the span if the rendered fields changed) → `commitDesignedCoverLocked(dir, bytes, () => true)`.
  - `DELETE /api/books/:bookId/cover` → 200 `{ coverImageUrl }`: peek → render outside → `withBookOp(` → remove the old file and commit the designed one. On **any** render failure (it surfaces as `DesignedCoverError`, Task 1): `withBookOp(` → today's clear → 200 `{ coverImageUrl: null }`.
  - `GET /api/books/:bookId/cover/meta` → `{ coverImageUrl: string | null; source: CoverImageSource | null; searching: boolean }` (`searching` = the book is in `coverSearchesInFlight`; read-only).
  - Neither handler calls `writeDesignedCover` (that would nest `withBookOp`).

- [ ] **Step 1: Failing tests:** designed route writes `source: 'designed'` and returns a versioned URL; DELETE returns the designed URL and the file is a 1600×1600 JPEG; DELETE with a renderer failure clears and returns `null`; existing DELETE-204 tests updated to the new contract; meta returns source and URL, `null`s and `searching: false` for a coverless legacy book, and `searching: true` while a background fetch for the book is in flight; a standalone book's designed cover gets `series: null`.
- [ ] **Step 2: Run** `cd server && npx vitest run src/routes/cover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Errors go through `requestFailureMessageFs`. Then `npm run openapi:types`.
- [ ] **Step 4: Run** the tests, `npx vitest run src/workspace/book-op-lock.guard.test.ts src/workspace/raw-error-body.guard.test.ts`, `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Update CLAUDE.md's call-site count/list. Commit** `feat(server): designed cover route, Remove falls back to designed, cover meta (#4013)`.

### Task 8: Re-render a designed cover when a rendered field changes

**Files:**
- Modify: `server/src/routes/book-state.ts`, both branches of the `state` slice `PUT` (the `moveBookFolder` branch ~`:1610-1635` and the in-place branch ~`:1636-1660`); the frontend caller that saves title/author/series edits through the `state` slice PUT, and `src/store/library-slice.ts` (a `setCoverUrl(bookId, url)` reducer); `CLAUDE.md` (add this site to the "handlers swallow it deliberately" enumeration and bump its count)
- Test: `server/src/routes/book-state.test.ts` (or the existing PUT-state test file)

**Interfaces:**
- Consumes: `designedFieldsFromState`, `renderDesignedCover`, `commitDesignedCoverLocked`.
- Rendered fields: `title`, `author`, `series`, `seriesPosition`, `isStandalone`, `language`.

- [ ] **Step 1: Failing tests**
  - `title change on a designed cover re-renders in the NEW folder` (Review Focus 4): `cover.jpg` exists in the moved folder, `coverImage.version` changed, the old folder does not exist.
  - `series-position change re-renders in place`; `standalone toggle re-renders without a series line`; `language change re-renders`.
  - `edit on a non-designed cover does not touch cover.jpg`; `an edit that changes no rendered field does not render` (spy).
  - frontend: `after a metadata save that changed a rendered field, the library entry's coverImageUrl is refreshed from getCoverMeta` (the new `?v=` reaches the card and Listen without a reload).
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
- If the designed preview answers 422 `designed_unavailable` or fails to load, the placeholder is the book's gradient with the line `No cover yet`, and Confirm sends `auto` unless something else was picked. If it answers 422 `cover_fonts_pending`, the line reads `Chinese cover fonts are still downloading. Try again in a minute.` (`Japanese …` for `cjk-jp`), with a `Try again` button that re-requests the designed preview; Confirm still sends `auto` unless something else was picked. A 410 goes through the existing import-expired handling. (Owner decision 2026-12-16: say why.)
- Copy (exact): provenance lines `From your EPUB`, `Found on OpenLibrary` / `Found on Apple Books` / `Found on Google Books`, `Designed cover`, `Your upload`, `Still looking…`. The button reads `Change`. The 409 fallback note reads: `That cover expired before you confirmed, so we'll find one for you after import.`

- [ ] **Step 1: Failing tests:** embedded is the default when present; designed placeholder then swap-in when the first candidate loads; explicit preview pick survives title edits; picked designed re-previews on title edits and confirms as `designed`; confirm while searching sends `auto`; `CoverPreviewExpiredError` re-previews once and re-confirms, a second one sends `auto` and shows the note, and the title is never changed (Review Focus 3, client half); the optimistic library card uses the response `coverImageUrl`; a 422 `designed_unavailable` shows `No cover yet` and confirms `auto`; a 422 `cover_fonts_pending` shows the downloading line for its script, and `Try again` re-requests the preview, which then shows; phone tile above the fields, `sm:` to the left (class assertion).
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
- Produces: `useBookCoverMeta(bookId: string | null) → { coverImageUrl: string | null; searching: boolean }`. Seeds from the library slice's entry when present, calls `getCoverMeta` on mount, then polls every 4 s **only while `searching` is true**, for at most 2 minutes; stops on unmount.

- [ ] **Step 1: Failing tests:** shows the cover beside the heading when meta has a URL; `auto` path: `searching: true` with no URL, then a URL on a later poll → the tile appears (fake timers); stops polling after 2 minutes and then shows the plain gradient without `Finding a cover…`; a coverless legacy book (`searching: false`) makes exactly one meta call and shows the plain gradient; no `bookId` → no tile and no calls; reload/deep link with a hydrated library shows it without waiting for a poll.
- [ ] **Step 2: Run** `npx vitest run src/views/analysing.test.tsx src/hooks/use-book-cover-meta.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Square tile, above the heading on phones and to its left from `sm:`; `alt=""`. While `searching`, show the book's gradient with `Finding a cover…`; with no URL otherwise, the gradient alone.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(frontend): show the cover on the Analysing screen (#4013)`.

### Task 12: The server downloads the CJK cover fonts

**Files:**
- Create: `server/src/cover/font-install.ts`, `font-install.test.ts`, `server/src/cover/font-install-cli.ts`, `font-install-cli.test.ts`
- Modify:
  - `server/src/index.ts`: start `ensureCoverFonts()` in the background after listen; it is never awaited and never throws. Register `setFontsPendingHandler` with a wrapper that calls it at most once per 5 minutes.
  - `server/package.json`: `"fonts:cover": "node dist/cover/font-install-cli.js"` (the built file, which ships; `tsx` is a devDependency and absent from a release).
  - `pinokio-scripts/install.js` and `update.js`: after the build, run `node dist/cover/font-install-cli.js --best-effort` with `server/` as the working directory, so the first launch already has the fonts and a failed download never fails an install or update (same rule as `setup-lan-certs.mjs:168-172`). Update their tests (`npm run test:pinokio`).
  - `.github/workflows/release.yml`: before publish, after the build, run `node server/dist/cover/font-install-cli.js --verify-manifest`; a failure blocks the release (owner decision 2026-12-16).
  - `INSTALL.md`: one line under each OS saying the server downloads about 36 MB of Chinese and Japanese cover fonts on first start, and that `npm --prefix server run fonts:cover` (after a build) does it ahead of time.

**Interfaces:**
- Produces: `ensureCoverFonts(opts?: { dir?: string; fetchImpl?: typeof fetch; manifest?: CjkManifest }): Promise<{ installed: string[]; skipped: string[]; failed: string[] }>`. For each manifest entry:
  - skip it if the file exists with the right sha256;
  - otherwise download it from the primary URL, then the mirror, each with a 30 s **stall** timeout (no bytes for 30 s aborts; a slow but moving download is never cut off), streaming to a unique `<file>.<pid>.<random>.part`; verify size and sha256 and rename into place;
  - delete its own bad or aborted `.part`, never another's; if the rename fails, re-check the final file's sha256 and report `skipped` when another process already installed it.
  - Concurrent calls in one process share one in-flight promise, and it logs one line per outcome. It sends nothing but the GET.
- The CLI prints the outcome. It exits non-zero if any file failed, except with `--best-effort`, which always exits 0 and prints a warning. `--verify-manifest` downloads every entry from its primary URL into a temp dir, checks size and sha256, loads each with `loadScriptFonts` and renders one `zh` and one `ja` cover, and exits non-zero on any mismatch; it never touches the cover-fonts directory.
- No change to `launch.mjs`, `setup-versioned-install.mjs` or `upgrade/apply.ts`. The stable launcher is never replaced and the previous release runs the upgrade, so the new release's own server fetching on its first start is what makes upgrades work.

- [ ] **Step 1: Failing tests.** `font-install.test.ts` uses a local `http.createServer` serving fixture bytes, never the network:
  - downloads into an empty dir and verifies;
  - skips files that are already correct (zero requests);
  - a sha256 mismatch deletes the `.part` and reports `failed`;
  - a stalled response (headers, then no bytes) reports `failed` after the stall timeout and leaves no partial file, while a slow response that keeps sending bytes past 30 s total succeeds (fake timers or a short injected timeout);
  - the primary answering 404 falls back to the mirror;
  - two concurrent calls in one process make one request per file;
  - **two processes**: two child processes run the CLI against the same dir and the same local server at once; both exit 0 and the final files are correct;
  - a `fonts-pending` refusal triggers a download, and a second refusal within 5 minutes does not;
  - `coverFontsDir()` picks `COVER_FONTS_DIR`, then `<installRoot>/models/fonts` on a versioned layout with `.current-version` (fixture dirs), then `~/.castwright/cover-fonts` (with home injected, never the real one); a checkout under a folder named `releases` but without the marker gets the home dir;
  - the CLI run from the repo root picks up `COVER_FONTS_DIR` from `server/.env`;
  - `--best-effort` exits 0 when every download fails, and without it the exit is non-zero;
  - `--verify-manifest` against the local server passes for correct bytes and fails for a wrong sha256;
  - after a successful install, a `zh` render succeeds without a restart (this ties to Task 1's "fonts arriving later" path).
  - Pinokio tests: the step is present in install and update, after the build, with `--best-effort`.
- [ ] **Step 2: Run** `cd server && npx vitest run src/cover/font-install.test.ts src/cover/font-install-cli.test.ts` and `npm run test:pinokio`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests, `npm run typecheck` and the release-manifest test. INSTALL.md now names `fonts:cover`, so the CLI must ship; confirm the zip list covers `server/dist/cover/**`. Then run `npm --prefix server run build` and `node server/dist/cover/font-install-cli.js --verify-manifest` once against the real network and paste its output in the commit body. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): download the CJK cover fonts on start (#4013)`.

### Task 13: E2E, release notes and ship bookkeeping

**Files:**
- Create: `e2e/cover-before-analysis.spec.ts`
- Modify: `e2e/responsive/coverage.spec.ts` (details screen with cover), `docs/release-notes-next.md`, `RELEASE_NOTES.md`, this plan's status and Ship notes

- [ ] **Step 1: The e2e spec (mock mode).** Mock cover and preview URLs are the Vite-imported fixture asset; the spec fails on any request to an external host. Flow: upload → the details screen shows a cover tile with a provenance line and the `<img>` has `naturalWidth > 0` → Change → pick "Designed cover" → Confirm → the Analysing screen's cover `<img>` has the `src` the mock confirm returned **and** `naturalWidth > 0`.
- [ ] **Step 2: Run** `npm run test:e2e -- cover-before-analysis` and `npm run test:e2e:mobile -- --grep coverage`. Expected: PASS.
- [ ] **Step 3: Register row**, per CLAUDE.md Before-shipping step 3 and the register's own "Live view" section: allocate the row ID once from the chosen group's `next-id` marker (group E per the current glance table, unless its prerequisites say otherwise) and bump the marker; hand-update that group's glance-table count and the owed total wherever the register's header says they are hand-edited; run `npm run register:build` and `npm run check:onbox-register`; edit `docs/testing/onbox-acceptance-register-live-view.html`; run `npm run stamp:publish-token` (CI checks it with `--stamped-since HEAD^1`). Publishing the live view, with `--against-published` first, happens at ship per the register's publishing procedure.
- [ ] **Step 3b: Release notes:** technical (PR-refed) and a brand-voice line, e.g. "Your book's cover now shows up before analysis — found, pulled from your EPUB, or designed for you." Mention in both that a changed cover now reaches the companion.
- [ ] **Step 4: Run** `npm run verify:fast:branch` and `npm run check:cycles`. Expected: green.
- [ ] **Step 5: Commit** `docs(docs): release notes for cover before analysis (#4013)`.

## Test plan

### Automated coverage

Per task above. Seams covered across the client/server boundary: the server flow test (Task 6), the API client's 409 mapping (Task 6), and the e2e with real image loads (Task 13). Cross-OS: Task 1's cover tests on ubuntu and Windows (`verify.yml`) and macOS/Windows (`cross-os.yml`; also every release via `release.yml`).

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

One row was owed (register row E128, discharged 2026-12-27 on the owner's confirmation), added by Task 13: **designed covers on real installs.** Prerequisites: a Windows machine (or VM) with network, a versioned install whose path contains non-ASCII characters (e.g. a user profile folder named `Тест`), and a Pinokio install on any box. Observe:

1. After an in-app upgrade into this release, `<install>/models/fonts/` holds the four Noto files within a few minutes of the first start, and their sha256s match `cjk-manifest.json`.
2. Importing `server/src/__fixtures__/the-coalfall-commission.zh.md` with cover search finding nothing shows a designed cover in Chinese type on the details screen; a `ja` import shows one in Japanese type; an English book's designed cover renders on the same install.
3. With the fonts directory emptied and the network blocked, start the server and import the `zh` fixture: the tile says the Chinese cover fonts are still downloading. Unblock the network and press `Try again` after the 5-minute window: the Chinese designed cover appears without a restart.
4. After rendering `en`, `zh` and `ja` covers, the server's resident memory is within 200 MB of what it was before the first render (Task Manager or `Get-Process`).
5. A Pinokio install and a Pinokio update both run the font step; with the network blocked, both still complete. Everything else is proven in CI: layout is pure JS and the cover tests run on ubuntu, macOS and Windows; the companion change has `flutter test`.

## Ship notes

Tasks 1 to 13 are on `feat/server-4013-cover-before-analysis` as of 2026-12-17 (first commit 38cef644). Merged 2026-12-17 via PR #6041 (merge commit `643c8d9a1`), closing #4013. On-box row E128 was confirmed cleared by the repo owner on 2026-12-27 and discharged; plan flipped to `stable` and archived.

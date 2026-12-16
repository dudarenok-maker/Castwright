---
status: draft
issue: 4013
---

# Cover before analysis — design (#4013)

## Intent and why

Feedback #4013 says the first minutes with a new book look unfinished. You pick a
file, confirm the details, and then sit on a text-only Analysing screen for a long
run. The cover only shows up afterwards, on the library card. The owner wants the
book's cover settled **before** analysis starts, whether it was found online or
made, so the import feels polished from the first screen.

## What exists today (grounding)

- `POST /api/import` parses the upload into an in-memory **staging entry**
  (`server/src/store/import-staging.ts`, keyed by `tempId`, 30-minute expiry).
  At this point the book does not exist on disk.
- `POST /api/books` (`server/src/routes/import.ts`) creates the book inside
  `withBookPathClaim(() => withStateJsonLock(...))` (`import.ts:432`), calls
  `dropStaging`, and then fires `backgroundFetchCover` (`server/src/cover/store.ts`)
  fire-and-forget (`import.ts:486`). That fetch is `firstAvailableCover`
  (OpenLibrary → Apple → Google). It downloads the top hit to `.audiobook/cover.jpg`
  under `withBookOp` and patches `state.coverImage`. If the download fails, it
  logs and leaves no cover (`store.ts:181-183`).
- **Nothing shows that cover before or during analysis.**
  - `src/views/confirm-metadata.tsx` has no cover.
  - `src/views/analysing.tsx` shows a text heading over a wash.
  - The optimistic library card hard-codes a purple gradient (`confirm-metadata.tsx:176`).
- **EPUB embedded covers are discarded.** `server/src/parsers/epub.ts` reads no
  cover item, on either the epub2 path or the raw-zip fallback.
- Exports already embed `cover.jpg` when it exists: the M4B `covr` atom
  (`export/build-m4b.ts:130`) and the MP3 APIC tag (`export/id3-tags.ts`). The sync
  manifest emits `coverUrl` when `state.coverImage` is set and the file exists
  (`library-sync-manifest.ts:139-142`). The companion fetches
  `/api/books/:id/cover` and caches a thumbnail per `bookId` **forever**
  (`apps/android/lib/src/data/cover_thumbnails.dart:51-60`). The companion reads
  only `coverUrl`, never `coverImage.source`, so new source values are safe for it.
- `GET /api/books/:bookId/cover` sends `Cache-Control: public, max-age=3600` on a
  URL that never changes (`routes/cover.ts:131`). Library scan emits that URL with
  no version (`scan.ts:766-769`). Only the picker adds a `?t=` cache-buster.
- After import, the cover is changed through `src/modals/cover-picker.tsx`
  (a candidate grid, an upload with pan/zoom framing, and remove) against
  `/api/books/:bookId/cover*`. Remove (`DELETE`, 204) returns the book to the
  gradient, and the picker signals that with `onPicked('')`.
- `sharp` 0.35.6 is a server dependency. Its prebuilt binaries bundle pango,
  fontconfig and freetype on every OS. The spec-check probe confirmed on Windows
  that its `text` input renders in a font passed via `fontfile`. It also found that
  every failure mode **falls back silently** to a system font: a woff2 file, a wrong
  path, a family-name mismatch, or glyphs missing from the font. Lora has no CJK
  glyphs.

## Goals

1. The details screen shows a cover next to the title/author fields and lets the
   user **change** it before Confirm. They can browse found covers, upload their
   own, or use the designed cover.
2. With no user action, the cover resolves in this priority order:
   1. the EPUB's embedded cover;
   2. the first online match;
   3. a **designed cover**.
   This applies to every book created through the details screen (scope: see
   Non-goals).
3. **What is saved is what was shown.** The bytes previewed on the details screen
   are the bytes `POST /books` writes. No download happens at Confirm.
4. The **designed cover** is a server-rendered JPEG: title and author set in a
   bundled serif over a brand gradient. It is written to `.audiobook/cover.jpg`, so
   the library, Analysing, Listen, M4B/MP3 exports and the companion all show it.
5. The Analysing screen shows the confirmed cover beside "Reading *Title*".
6. Editing the title, author or series of a book whose cover is designed
   re-renders the cover. Every surface (browser, companion) shows the new image
   promptly.
7. **"Remove cover" falls back to the designed cover** (owner decision). Under this
   design a book always has artwork from then on.

## Non-goals

- **AI-generated artwork.** It is filed as a separate linked ticket, likely an
  extension of the free Gemini path. This design leaves room for a future
  `source: 'generated'` value and builds nothing for it.
- **No backfill** (owner decision). Books already in the library, sample books,
  bundle imports and folder adoption keep what they have. Any of them can get a
  designed cover by hand through the picker, using "Use designed cover" or Remove.
- Restyling the library card, Listen header or picker beyond what the goals need.
- New cover search sources, or changes to how candidates are ranked.

## Anti-goals

- **Confirm waits on the network.** Confirm must never block on a cover source.
- **A cover is saved without the user ever seeing it.** One exception is accepted
  explicitly: "still searching" at Confirm time (§3, `kind: 'auto'`). That case
  keeps today's behaviour, where the online cover lands after creation.
- **The designed cover reads as a placeholder or a broken image.**
- **A silent font fallback ships.** Examples are a monospace "designed" cover, or
  CJK glyphs taken from whatever fonts the host machine has.
- **Quick confirmers lose the real online cover** they get today.

## Constraints

- **Fonts.**
  - Lora (OFL) covers Latin and Cyrillic.
  - **Noto Serif CJK** (OFL) covers zh and ja. Owner decision: bundle it and
    accept the larger release (~20–30 MB).
  - Ship static TTF/OTF files, not woff2 (woff2 fails silently). Put them under a
    server asset directory that resolves from both `server/src` (tests, release
    zip) and `server/dist` (`tsc` does not copy assets).
  - General Sans stays app-UI only.
  - No runtime font CDN (#698).
- **Gradient colours** live in one server module, cross-referenced to the
  `src/styles.css` tokens.
- **Locking** (CLAUDE.md):
  - `book-path-claim` is a single workspace-wide key, so no network fetch or render
    may run inside it.
  - `state-json` is a leaf. The existing `patchStateCover` and
    `patchStateLocalCover` helpers take `book` → `state-json` and cannot be called
    inside the creation span.
  - Writes to an existing book go through `withBookOp`.
- New route handlers curate errors via `requestFailureMessage(Fs)` (#3702).
- `openapi.yaml` is the type source. Run `npm run openapi:types`.
- Mock mode (`src/mocks`) gains the staging cover calls, for the e2e and marketing
  harnesses.
- Responsive rules and the ≥44 px touch rule apply (CLAUDE.md).

## Approaches considered

Where the designed cover is drawn:

1. **Drawn in the app only** (React over the gradient). *Rejected.* Exports and the
   companion would get no artwork, so the book would be blank in an audiobook
   player.
2. **Rendered on the server as a JPEG with `sharp`.** One image everywhere, and
   exports pick it up unchanged. The cost is bundled fonts and a check that they
   really load. **Chosen.**
3. **Both** (an app component plus a server render at export). *Rejected.* Two
   renderers would drift.

When the user sees and chooses the cover:

- **On the details screen, before Confirm.** **Chosen.**
- Appearing on Analysing with no choice. *Rejected:* a wrong-edition match would
  sit there for the whole run.

## The design

### 1. EPUB embedded cover (server, parse time)

During `POST /api/import`, the EPUB parser resolves the cover image. It works on
both the epub2 path and the raw-zip fallback, and checks in this order:

1. EPUB 3: the manifest item with `properties="cover-image"`.
2. EPUB 2: `<meta name="cover" content="…">`. The content is a manifest id, or an
   href when no id matches.
3. `<guide><reference type="cover">`, whose image is taken from the referenced
   XHTML's first `<img>`/`<image>`.

The zip entry's size is checked against the 5 MB download cap
(`store.ts`'s constant, shared rather than duplicated) **before** decode. The image
is then normalised through `cover/reencode.ts` and kept as a **preview** on the
staging entry (§2). Any failure drops the cover silently. Import never fails
because of a cover.

### 2. Staging previews and endpoints (server)

`StagedImport` gains `coverPreviews: Map<choiceKey, Buffer>` (normalised JPEG
bytes) plus the bookkeeping for the online search.

- **Cap:** at most 8 previews per entry, plus the embedded cover and one upload.
  The oldest non-embedded preview is evicted first. Entries keep the existing
  30-minute expiry.
- **Keys:**
  - `embedded`
  - `candidate:<id>`
  - `upload`
  - `designed:<hash of title|author|series|language>`

Routes, mirroring the per-book ones:

- `GET /api/import/:tempId/cover/candidates?title=&author=`
  - Runs `aggregateCovers`.
  - Returns the embedded cover first when there is one, as a candidate with a new
    source value `epub` and a server preview URL.
  - The `CoverCandidate` source enum gains `epub`. The per-book picker never sees it.
- `GET /api/import/:tempId/cover/preview/:choiceKey`
  - Serves the preview bytes.
  - For a candidate not yet previewed, it downloads once, using the URL the server
    already holds from the candidate search (never a client URL), and caches the
    bytes.
  - For `designed`, it renders and caches.
  - `Cache-Control: no-store`.
- `POST /api/import/:tempId/cover/upload` stores the upload preview. It uses the
  same validation as `cover/upload.ts`.

### 3. The choice travels with Confirm

`POST /api/books` gains an optional `cover` field:

- `{ kind: 'preview', choiceKey }`. The user's explicit pick, or the auto-default
  once its bytes exist. The server writes exactly the cached bytes.
  - If the key is no longer in the staging cache (expiry, or a server restart),
    Confirm answers 409 `cover_preview_expired`. The client then re-previews or
    falls back to `auto`. The server never substitutes a cover silently.
  - For an upload, framing is stored as today, as render-time `framing` on
    `state.coverImage`. Exports get the unframed image, which is the existing
    behaviour and is accepted.
- `{ kind: 'auto' }`. Sent when nothing has been shown except the designed
  placeholder (the online search is still running). After creation the server
  runs today's `backgroundFetchCover`. When that finds no match **or a download
  fails**, it ends by rendering the designed cover. Quick confirmers therefore
  keep the real online cover where one exists.
- Absent: treated as `auto` (older clients, API callers).

**Locking and order in `POST /books`:**

- The preview bytes are resolved from staging **before** the path claim. That is
  a memory read only.
- Inside the existing creation span, `cover.jpg` is written next to
  `manuscript.<ext>`, and `coverImage` is folded into the **initial** `state.json`
  write. No `updateStateAtDir` is needed.
- The response gains `coverImageUrl` (versioned, §5), so the optimistic library
  card and the Analysing screen use the real `/api/books/:id/cover` URL. The
  staging preview URL dies at `dropStaging`.

`state.coverImage.source` gains `epub` and `designed` (today: `openlibrary`,
`apple`, `google`, `local`).

### 4. Designed cover renderer (server)

`server/src/cover/designed.ts`:
`renderDesignedCover({ title, author, series?, seriesPosition?, language, bookId }) → Buffer`
(JPEG).

- **Size:** square, 1600×1600, the audiobook-player standard. The type block is
  centred with generous margins, so the 16:10 library-card crop still reads.
- **Background:** a two-stop brand gradient chosen deterministically from
  `bookId`.
- **Type:**
  - The title is large, wrapped and auto-sized.
  - The author is smaller.
  - The series appears in a **language-neutral** form, e.g. `The Kettle Saga · 2`,
    with no English "Book 2 of" baked into a Russian or Japanese cover.
- **Font selection:** by `language`. Lora for Latin/Cyrillic, Noto Serif CJK
  SC/JP for zh/ja. The `fontfile` is passed explicitly every time.
- **Fallback guard:**
  - The renderer verifies the bundled font actually loaded. At first use, it
    renders a fixed probe string and compares it against a render known to use
    the fallback font; if the two match, the font did not load.
  - It also checks that the title's code points are covered by the chosen font
    (cmap check).
  - On failure it throws and logs. A silent fallback never ships.
  - The caller then leaves the gradient, as today, and does not write a broken
    cover.
- **Warm-up:** the renderer warms once at server start. The first render in a
  process measured ~750 ms; warm renders take 45–75 ms.
- **Re-render triggers:**
  - creation with `auto` that ends with no cover;
  - "Use designed cover" in the picker;
  - Remove (goal 7);
  - a metadata edit, as below.
- **Metadata-edit hook:** `PUT /:bookId/state` (`book-state.ts`), in **both**
  branches: the `moveBookFolder` branch for title/author/series/standalone changes
  (`:1615-1625`), and the in-place series-position branch (`:1631-1650`).
  - When `coverImage.source === 'designed'` and a rendered field actually changed,
    it re-renders.
  - The render happens outside any lock (it is CPU only). The write goes under
    `withBookOp` on the book's current folder, after the metadata write.
  - It is **best-effort**: a failure is logged and never fails the edit. The old
    designed cover stays until the next edit or a manual re-pick.

### 5. Cover URL versioning (also fixes an existing staleness defect)

`coverImageUrl` carries `?v=<coverImage.fetchedAt>` everywhere the server emits
it: library scan, the `POST /books` response, picker responses and the sync
manifest. `GET …/cover` keeps its cache header, which is now safe because every
change gets a new URL.

The companion keys its cached thumbnail by `coverUrl`, including the version, not
by `bookId` alone. It re-fetches when the version changes and prunes the old file.

This also fixes today's defect: a picker change leaves the old cover cached for up
to an hour in the browser, and forever on the companion. Declare it as "also fixed"
in the PR. It gets an Android test.

### 6. Picker changes (per-book and staging)

- `CoverPicker` gains a target: `{ bookId }` (today) or `{ tempId }` (staging mode),
  plus a **"Designed cover"** tile in both modes.
- **Remove (per-book):**
  - `DELETE /api/books/:bookId/cover` renders and writes the designed cover, and
    answers 200 with the new versioned `coverImageUrl`, not 204.
  - The picker's `onPicked('')` "removed" contract is replaced by `onPicked(url)`.
  - When the current cover is already designed, Remove is hidden, since
    "Use designed cover" covers that case.
- The gradient-plus-title fallback in `library-grid.tsx`, `library-table.tsx` and
  `listen.tsx` **stays**, for legacy books (no backfill) and for the
  renderer-failure path.
- `cover-picker.test.tsx` and the cover-route tests are updated for the new Remove
  behaviour.

### 7. Details screen (frontend)

```
┌──────────────────────────────────────────────────────┐
│  CONFIRM BOOK DETAILS                                 │
│  A few details before we meet the cast                │
│                                                       │
│  ┌────────┐   Title   [The Coalfall Commission   ]    │
│  │ cover  │   Author  [A. N. Author              ]    │
│  │  tile  │   Series  [ ] Standalone ...              │
│  └────────┘   Language ...                            │
│  [ Change ]                                           │
│  From your EPUB · Found on OpenLibrary · Designed     │
│                                    [ Confirm → ]      │
└──────────────────────────────────────────────────────┘
```

- **Tile default:**
  - If there is an embedded cover, show it. It is the default choice
    (`preview:embedded`).
  - Otherwise, show the designed preview right away as a **placeholder** and start
    the online search. When the first hit's preview bytes arrive, swap it in; that
    becomes the default `preview:candidate:<id>`.
  - Clicking Confirm while still searching sends `auto` (§3).
- **Re-search:** the search re-runs, debounced, when the title or author is edited,
  but **only until the user picks**. An explicit pick is never overridden.
- **Change** opens `CoverPicker` in staging mode.
- **Provenance line:** "From your EPUB" / "Found on OpenLibrary|Apple|Google" /
  "Designed cover" / "Your upload" / "Still looking…".
- **Layout:** on phones the tile sits above the fields; on `sm:` and up it sits to
  the left. Change is ≥44×44 px on touch.
- **On Confirm:** the optimistic library card uses the response's `coverImageUrl`.
  A `cover_preview_expired` 409 re-previews once, then falls back to `auto` with an
  inline note.

### 8. Analysing screen (frontend)

The confirmed cover appears beside the "Reading *Title*" heading. It is a square
tile above the heading on phones and to its left from `sm:` up. It reads
`activeBook.coverImageUrl` from the library slice, so a reload or deep link shows
it too. With no URL (legacy book, render failure), nothing is shown, as today.

## Testing

**Server unit**

- EPUB cover extraction: epub3 `cover-image`, epub2 meta-by-id, epub2 meta-by-href,
  guide-only, no cover, corrupt image, oversized entry rejected before decode.
  Cover both the epub2 path and the raw-zip fallback.
- Staging preview cache: the cap, eviction, `no-store`, never fetching a client URL.
- `POST /books` with `preview` (written bytes are byte-identical to the served
  preview), `auto`, absent, and `cover_preview_expired`.
- No network or render runs inside `withBookPathClaim`. Assert it with a spy, or
  check that the lock guard tests still pass.
- `backgroundFetchCover` ends with a designed cover both on no match **and** on a
  failed download.

**Renderer**

- A 1600×1600 decodable JPEG.
- **The font-loaded guard fires** when given a woff2 or a bad path. This is the
  mutation check: break the font path and the test must fail.
- Long titles stay in bounds.
- `.ru` fixture title (Cyrillic, Lora).
- A zh and a ja title (Noto CJK), with the cmap check.
- Empty author.
- A language-neutral series line.

**Metadata-edit re-render**

- Both `PUT /state` branches.
- Only when the source is `designed`.
- A render failure leaves the edit green.

**Versioned URLs**

- Changing the cover changes the URL in the scan and the manifest.
- Companion (Flutter test): the thumbnail refreshes on a version change.

**Frontend unit**

- Default and swap-in logic; an explicit pick is never overridden; `auto` when
  still searching.
- Picker staging mode; the new Remove contract.

**E2E (mock mode)**

- Import → details shows a cover → Change → Designed → Confirm → Analysing shows it.
- A responsive-coverage case.

## Builder's first task: font spike

On Windows, macOS and Linux (CI matrix or `cross-os.yml` dispatch), prove two
things for the bundled Lora and Noto Serif CJK files:

1. The font-loaded guard passes, so the bundled font really rendered rather than a
   fallback.
2. A fixed set of titles wraps to identical line breaks.

**Pass criterion:** identical line breaks and a passing guard on all three OSes.
Pixel identity is **not** required, because hinting and antialiasing differ by
host. If the guard cannot be made to pass on some OS, stop and come back. The
fallback (glyph-to-path via a pure-JS font library) is a design change.

## Left to the builder

- Exact route names within §2 and §6, as long as the per-book and staging variants
  mirror each other.
- The gradient palette and the type scale. Review them against `brand/`
  guidelines on the primary checkout.
- How picker staging mode is factored.
- The debounce interval.
- Whether "Use designed cover" is a body flag on `POST …/cover` or a sibling route.

## Calls made during design (for owner review)

- Preview bytes are cached on staging, and Confirm writes exactly them (no
  confirm-time download).
- The `auto` kind keeps today's background fetch for quick confirmers, and the
  designed cover is the final fallback there (no match **or** a failed download).
- The `cover_preview_expired` 409 replaces a silent substitution.
- Versioned cover URLs plus a companion thumbnail refresh. This fixes the existing
  staleness bug too.
- The series line on designed covers is language-neutral.
- Metadata-edit re-render is best-effort, after the edit.
- The spike passes on a working font guard and identical line breaks, not on
  pixel identity.

## Revisions after plan review (2026-12-15)

The Premium adversarial review of plan 302 (assumption-checker on Fable, with
sharp 0.35.6 experiments) contradicted several mechanisms above. Each fix
keeps the approved behaviour; plan 302 is authoritative where they differ.

- **Auto never overwrites.** `backgroundFetchCover` runs only for `auto`, and
  under its own book-op it writes nothing if a cover already exists. (As
  first written, a picked cover would have been replaced seconds after
  Confirm.)
- **Designed is its own Confirm kind.** `cover: { kind: 'designed' }`: the
  server renders from the final fields just before the path claim. There is
  no `designed:<hash>` key, so the client hashes nothing and a stale pick
  cannot ship an old title.
- **Gradient seed.** No bookId exists at staging, so new books get
  `coverGradient = deterministicGradient(tempId)`. Every designed render takes
  the book's persisted `coverGradient`, so colours never change across
  re-renders. One shared `deterministicGradient` replaces the two private
  copies; there is no new palette.
- **Letters are drawn as outlines** (owner decision 2026-12-16, after the
  second review). sharp's text engine silently failed to load fonts from a
  Windows install path with non-ASCII characters, and its probe could not tell
  Lora's weights apart. So the server reads fonts from their bytes with a JS
  font library, lays out the text itself (pure JS, identical on every OS:
  word wrap, a character break for long words, CJK breaks between
  ideographs), turns each glyph into an SVG path, and lets sharp only
  rasterise. This replaces the Pango markup, the width probe, the cmap parser
  and the cross-OS layout stop condition. Titles shrink from 140 px to 72 px
  to fit 4 lines, then end in `…`.
- **Glyph check** covers title, author and series after NFC normalisation and
  stripping default-ignorable code points, using the font library's lookup.
- **EPUB extraction** moves out of the parse worker into `POST /import`
  (works from the spooled path or the buffer, with a 10 s cap). This keeps
  reparse paths and worker parity untouched, and `MAX_COVER_BYTES` moves to a
  leaf module so no import cycle forms.
- **Expiry.** A server restart or 30-minute expiry loses the whole staging
  entry: that is the existing 410 path, unchanged. `cover_preview_expired`
  (409) covers only an evicted preview, and the API client maps it before
  its generic 409 → slug-collision rename. Staging routes answer 410
  `staging_expired`.
- **Cover version** is a numeric `coverImage.version` (epoch ms), so it is
  filename-safe on the companion. The companion keeps `covers[bookId]`,
  serves its cached file when offline, and needs no schema change.
- **The client sees the source.** `LibraryBook.coverSource` is new, so
  "Remove hidden when designed" has data behind it.
- **Analysing with `auto`** polls a new `GET /books/:id/cover/meta` every 4 s
  for up to 2 minutes, showing the gradient with "Finding a cover…" until a
  cover lands.
- **CJK fonts are downloaded by the server, not bundled** (owner decisions
  2026-12-16). Lora stays committed. On start, the server downloads any
  missing Noto Serif SC/JP file (pinned URLs and sha256s in
  `server/assets/fonts/cjk-manifest.json`) into `<install>/models/fonts` on a
  versioned install, or `~/.castwright/cover-fonts` otherwise. Install scripts
  could not do it for upgrades: the stable launcher is never replaced and the
  previous release runs the upgrade. Pinokio also fetches them at install.
  Until they arrive, only `zh`/`ja` designed covers fall back to the
  gradient. Tests use committed glyph subsets, so CI downloads nothing. One
  on-box row is owed (a real upgrade on a non-ASCII Windows path).
- **Explicit choices are never silently replaced.** If a picked or designed
  cover cannot be written at Confirm, the book keeps the gradient; no
  background search starts.
- **Analysing polls only while a search is running** (`searching` on the
  cover meta), so coverless legacy books never show "Finding a cover…".
- **Standalone books** pass `series: null` to the renderer; the
  `Standalones` sentinel is never printed.

## Revisions after the third review (2026-12-16, Tasks 1 and 12)

- **Font sources are pinned to commits.** The Noto files exist as single
  downloads only as repository files, so the manifest points at a fixed
  noto-cjk commit (tag `Serif2.003`), with the jsDelivr mirror of the same
  path as a fallback. Lora comes from a pinned `cyrealtype/Lora-Cyrillic`
  commit. About 36 MB in total.
- **The release workflow checks the manifest** against the real files
  before publishing (owner decision). PR CI still downloads nothing.
- **A visible reason while fonts download** (owner decision). The details
  screen says the Chinese or Japanese cover fonts are still downloading, with
  a Try again button. A refusal re-triggers the download, at most every
  5 minutes.
- **Dash variants are folded** to dashes Lora has (owner decision); other
  missing symbols still mean no designed cover.
- **Latin runs in a Chinese or Japanese title use Lora** (owner decision).
- **Rendering is checked on pixels.** A mirrored, mis-scaled or blank cover
  now fails CI.
- **The library is chosen on measured memory** (under 200 MB with all six
  fonts loaded); fontkit measured far lower than opentype.js.
- **Long words shrink before they split**, and the size steps end exactly
  at 72 px.
- **The download is safe across processes**, uses a stall timeout rather
  than a total one, and never fails a Pinokio install or update.
- The on-box row now also covers a Japanese cover, an offline start that
  recovers, memory, and the Pinokio step.

## Follow-up ticket

#5958 (fs-81) — AI-generated cover artwork, likely via the free Gemini path, as a
further cover option. Related: #1600 (designed covers for the zh/ja Coalfall
samples).

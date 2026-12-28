---
status: stable
shipped: 2026-05-20
owner: dudarenok
---

# 75 — Portable book bundle (export + import)

> Status: stable
> Extended by [plan 316](../316-complete-book-backup.md) (#6396, #6462): the cast and text corrections travel, and large bundles import.
> Key files: `server/src/export/build-portable-book.ts`, `server/src/workspace/portable-files.ts`, `server/src/import/scan-import-folder.ts`, `server/src/import/portable-zip.ts`, `server/src/routes/exports-portable.ts`, `src/components/listen/listen-download-section.tsx`, `src/components/library/library-chrome.tsx`, `src/views/book-library.tsx`, `src/lib/api.ts`
> URL surface: Listen view ("Or download a file" rail — Portable bundle tile); Library view ("Import portable bundle" button next to "Start a new book").
> OpenAPI ops: `GET /api/books/{bookId}/export/portable`, `POST /api/import/portable`

## Benefit / Rationale

- **User:** Move a complete in-progress (or finished) book between machines without re-uploading the manuscript, re-running analysis, choosing the cast's voices again, or re-rendering chapter audio. Voice files stay out: on another computer, designed and cloned voices must be designed or cloned again before new audio is made. A book whose cast was not confirmed is analysed again. Closes the gap between "I generated this on my desktop GPU" and "I want it on my laptop" — and gives the same artifact a second life as a per-book backup.
- **Technical:** A single .zip captures every load-bearing artifact under `books/<Author>/<Series>/<Book>/`: state.json, manuscript, audio/*, .audiobook/cover.jpg, .audiobook/change-log.json, .audiobook/manuscript-hints.json, the cast files, .audiobook/manuscript-edits.json, audio/<slug>.peaks.json, audio/<slug>.segments.json. `MANIFEST.json` carries schemaVersion and sha256 hashes of state.json, the manuscript and the cover. The importer checks schemaVersion only; it reads no hash.
- **Architectural:** Establishes a versioned bundle format (`PORTABLE_SCHEMA_VERSION`) the workspace tree can be projected into and rehydrated from. Every file the import keeps is first written under `<workspace>/.staging/`. A new book is put in place by one folder rename. An overwrite renames file by file, so a crash part-way is repaired by importing again with `onConflict=overwrite`.

## Architectural impact

- **New seams / extension points:**
  - `buildPortableBundle(bookDir, state, snapshot?)` returns `{ buffer, sizeBytes, entries, manifest }` — reads a book directory and writes nothing. The export route passes a `snapshot` of the editable files (`readPortableSnapshot`), read in one `book-op` span; without one the function reads them itself. A `cast.json` or `manuscript-edits.json` that fails its check fails the export. Independent of route plumbing so tests can drive it directly with a fixture tree.
  - `importPortableBundle(source, opts)` (`source` is a Buffer or `{ path }`) with `onConflict: 'rename' | 'overwrite' | 'fail'`. Default `'rename'` keeps a double-click on Import from silently overwriting.
  - `MANIFEST.json` envelope shape pins the schema (currently version 1).
  - `api.exportPortable(bookId): Promise<Blob>` + `api.importPortable(file): Promise<PortableImportResult>` — frontend-facing surface, both real and mock. The result's `restored` is `complete`, `no-cast` or `not-confirmed`.
- **Invariants preserved:**
  - `BookStateJson` schema unchanged — the bundle ships whatever shape state.json currently has (forward-compat with parallel agents adding `audioFormat` / `tags`).
  - `listen-progress.json` stays per-machine and is never bundled.
  - Existing three download tiles (M4B, MP3 ZIP, Streaming link) untouched — the Portable bundle is a 4th tile.
- **Migration story:** First-ship of the format, no migration. The cast files and edits added by plan 316 did not bump the version: an older release skips names it does not know. Future incompatible changes bump `PORTABLE_SCHEMA_VERSION`; the import side refuses bundles with a higher version than the running server understands (HTTP 400, `reason: 'unsupported_schema'`).
- **Reversibility:** No on-disk schema changes; removing the routes + tile reverts the feature with no data loss. Bundles produced under v1 remain readable.

## Bundle internal layout

Entry names are relative to the root of the zip.

```
  MANIFEST.json
  state.json
  manuscript.<ext>
  cover.jpg             (optional)
  change-log.json       (optional)
  manuscript-hints.json (optional, #3703)
  cast.json             (optional, #6396)
  cast-id-history.json  (optional)
  cast-merges.json      (optional)
  cast-merge-suggestions.json (optional)
  cast-reuse-carryover.json   (optional)
  manuscript-edits.json (optional — the text corrections)
  audio/
    <chapter-slug>.mp3         (or .m4a / .ogg, mirroring disk)
    <chapter-slug>.segments.json
    <chapter-slug>.peaks.json  (when present)
```

Deterministic entry order: MANIFEST first → state.json → manuscript → cover (if any) → change-log (if any) → manuscript-hints (if any) → the cast files in the order listed above, then manuscript-edits (each if on disk) → audio entries in chapter-id order. Every entry is "stored" (no deflate) — MP3 / M4A are already compressed, and stored entries make round-trip checksum tests stable.

## MANIFEST schema (v1)

```jsonc
{
  "schemaVersion": 1,
  "exportedAt": "2026-05-20T12:00:00.000Z",
  "exportedFrom": {
    "appVersion": "1.3.1",
    "stateSchemaVersion": 2          // optional, present iff state.json.schema is set
  },
  "book": {
    "bookId": "demo__standalones__example",
    "title": "Example",
    "author": "Demo",
    "series": "Standalones"
  },
  "contents": {
    "stateJsonHash": "<sha256-hex>",
    "manuscriptHash": "<sha256-hex>",
    "coverHash": "<sha256-hex>",     // optional
    "audioCount": 12,
    "totalSizeBytes": 47482817
  }
}
```

## Excluded files

- Voice files and voice samples. The cast keeps which voice each character has.
- `.audiobook/listen-progress.json` — per-machine listening bookmark.
- `.audiobook/revisions.json` — points at earlier takes that do not travel.
- `.audiobook/script-review-pending.json`, `.audiobook/restructure-edits-journal.json`.
- Listening stats and the analyzer cache.
- `.audiobook/analysis-state.json` — in-flight analyzer scratch.
- `.audiobook/dropped-quotes.json` — operator-audit only, large, not needed to re-create the book.
- `exports/` and `.audiobook/exports/` — staged export artifacts.
- `.audiobook/state.json.bak.*` — rotating backups; the live state.json is the authoritative copy.
- `audio/<slug>.previous.mp3` / `.previous.segments.json` — rollback-only artifacts; not portable.
- Staged or set-aside takes, and each chapter's loudness, embedding and verdict sidecars.

## Conflict handling on import

When the target `books/<Author>/<Series>/<Title>/` directory already exists:

| `onConflict` | Behaviour |
|---|---|
| `rename` (default) | Appends ` (imported)`, then ` (imported 2)`, ` (imported 3)`, … to the title until the slug-based directory is free. state.json gets the new `title` and a newly minted `bookId`. The response includes `conflict: { strategy: 'rename', renamedTo: '<new path>' }`. Capped at 100 attempts. |
| `overwrite` | Writes into the existing directory, which keeps its `bookId`, replacing files by path. Each chapter the bundle carries audio for has its take replaced whole. Other files not in the bundle are LEFT IN PLACE (listen-progress.json survives), with these exceptions. A local `manuscript-hints.json` the bundle does not carry is deleted (#3703). A bundle with `cast.json` or `cast-reuse-carryover.json` replaces the cast files as a set, removing the ones it does not carry. A bundle with a cast or edits removes the local pending script review, clears the analyzer cache, and removes local edits it does not carry. Refused with 409 `book_busy` while a long job runs on the book. API only. |
| `fail` | Returns HTTP 409 with `{ error: 'bundle_conflict', message }`. It imports nothing and the existing book is not changed. The message names no path. |

Whatever the strategy, an imported book that keeps an id other than the bundle's, while another book in the library has the bundle's, gets its own copies of the Qwen voice files, and its cast is rewritten to name them (plan 316 §4). Library (My voices) and cloned voices are not copied.

## Size

The upload is written to a file under `<workspace>/.staging/`, and audio entries are streamed out of it, so the bundle is not held in memory. The limit is 4 GB (HTTP 413, `bundle_too_large`). A non-audio entry the importer uses may be at most 100 MB (`entry_too_large`); an entry it does not use is skipped unread, whatever its size. Every HTTP and HTTPS server the app starts allows one hour for a request to arrive. An import needs about twice the bundle's size in free disk space for a short time. The export still builds the zip in memory.

## Round-trip guarantee

For any fixture book exported via `buildPortableBundle` and re-imported via `importPortableBundle`, the following are byte-identical:

- the cast files and manuscript-edits.json, on a fresh or `rename` import (a copy beside its original has its `cast.json` or carryover rewritten; a cast file that is not valid JSON is dropped)
- manuscript.<ext>
- every `audio/<slug>.<ext>`
- change-log.json, when present
- manuscript-hints.json, when present (#3703), unless the import mints a new `manuscriptId`

state.json is NOT byte-identical: it is re-serialised with a new `editEpoch`, an explicit `language` key, and whatever `title`, `bookId` and `manuscriptId` the import decided.

The cover is not byte-identical either: it is re-encoded to a clean JPEG (quality 85) on import and stored as `cover.jpg`, so it is visually the same image (#3535).

The manuscript and audio bytes are pinned by the "round-trip" case in `server/src/import/scan-import-folder.test.ts`, the cast files and edits by `scan-import-folder.cast-edits.test.ts`. The MANIFEST `exportedAt` field is the one expected non-deterministic field; everything else in MANIFEST comes from the book and the server version, and is the same for the same input.

## Invariants to preserve

- `PORTABLE_SCHEMA_VERSION` in `server/src/export/build-portable-book.ts:69` MUST be bumped on any incompatible MANIFEST or layout change.
- `buildPortableBundle` MUST exclude `.audiobook/listen-progress.json` and `.previous.*` files — pinned by the matching test cases in `build-portable-book.test.ts`.
- `importPortableBundle` default conflict strategy MUST be `'rename'` — pinned by `scan-import-folder.test.ts` ("default 'rename' strategy appends ' (imported)' on conflict and rewrites bookId/title in state.json").
- `state.manuscriptFile` MUST be preserved through the round-trip — the bundle's manuscript entry name mirrors this field. Pinned by the round-trip test.
- The Listen view's existing three download tiles MUST remain present alongside the Portable tile. Pinned by `listen-download-section.test.tsx` ("renders the Portable bundle tile alongside the existing three").
- The Library view's "Import portable bundle" button MUST be additive — absent when `onImportPortable` prop is not provided. Pinned by `book-library.test.tsx` ("omits the Import button entirely when onImportPortable is not provided").

## Test plan

### Automated coverage

- Vitest server (`server/src/export/build-portable-book.test.ts`) — MANIFEST shape and hashes, exclusions, entry order, optional files, the cast files and edits.
- Vitest server (`server/src/import/scan-import-folder*.test.ts`) — validation, conflict strategies, containment, import from a file on disk, cast and edits restore, overwrite, take replacement.
- Vitest server (`server/src/routes/exports-portable*.test.ts`) — the two routes, their refusals, the upload limit.
- Vitest frontend (`src/components/listen/listen-download-section.test.tsx`) — the Portable bundle tile.
- Vitest frontend (`src/views/book-library.test.tsx`) — the Import button.

### Manual acceptance walkthrough

Run with the real server + `npm run dev` (mock mode also works end-to-end on the tile presence; the round-trip requires the real backend).

1. Open Listen view for any complete book. The "Or download a file" rail shows five tiles in a 4-column grid on desktop. The fourth tile is "Portable bundle".
2. Click Download on the Portable bundle tile. The browser saves a `<bookId>.portable.zip` file. Open it with any zip viewer and confirm MANIFEST.json is the first entry.
3. Navigate to the Library view. A pill button "Import portable bundle" sits to the left of "Start a new book".
4. Click Import portable bundle, select the zip from step 2. A toast surfaces "Imported: <book-title>" (followed by a second sentence if the backup has no cast or its cast was not confirmed); the library refreshes and the imported book appears (with " (imported)" appended to the title if the source book was still present in the workspace).
5. Open the imported book — every chapter has audio, the manuscript matches, and the cover matches (it is re-encoded to JPEG on import, so compare visually, not byte-for-byte).

## Out of scope

- No cross-version migration. A bundle declaring `schemaVersion: 2` from a future build is refused with HTTP 400; the operator must use a server new enough to read it.
- No encrypted bundles. Bytes are written verbatim — share carefully.
- No diff/merge of an imported book against an existing book ("apply the new analysis but keep the old audio"). Operators wanting that today use `onConflict: 'rename'` and copy artifacts manually.
- No multi-book bundles. One bundle = one book. A workspace-wide backup is a future Could.
- No streaming export. The export still builds the zip in memory.
- No voice files in the bundle (#485).

## Ship notes

Shipped 2026-05-20 on branch `feat/server-portable-book-export`. Closes BACKLOG Could #10 ("Portable book export with embedded state"). Adds the `yauzl` (and `@types/yauzl`) dependency to `server/package.json` since it was not previously installed despite being a natural pair for the existing `yazl` writer.

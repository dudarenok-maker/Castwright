---
status: active
shipped: null
owner: null
---

# Nullable `sidecarUrl`: "not chosen" becomes a value the setting can hold (#2639)

> Status: active (design of record for #2639; both rounds of owner choices of 2026-12-04 and the adversarial review applied; Tasks 1-7 committed on `fix/server-2639-nullable-sidecar-url`, not yet merged)
> Key files: `server/src/workspace/user-settings.ts`, `server/src/routes/user-settings.ts`, `openapi.yaml`, `src/lib/api-types.ts` (generated), `src/components/model-settings-form.tsx`, `src/lib/account-defaults.ts`, `src/lib/api.ts` (mock), `server/.env.example`
> URL surface: Admin → Model Manager → Server configuration → "Voice engine URL"
> OpenAPI ops: `GET /api/user/settings`, `PUT /api/user/settings`

Issue: #2639. Follows #2632 / PR #2635 (per-worktree `LOCAL_TTS_PORT`).

**Owner decision (2026-12-04), binding.** `sidecarUrl` becomes nullable. Absent or `null` means "not chosen". No provenance field (`sidecarUrlSource`) is added. The owner's two later rounds of choices are in "Decisions" below.

All `file:line` citations are against `origin/main` at `a773c610` (this branch after merging it, `b17b6d29`).

## The problem, in the code

- `sidecarUrl` is a required non-empty string: `sidecarUrl: z.string().min(1).max(2000)` (`server/src/workspace/user-settings.ts:303`). Its factory value is `'http://localhost:9000'` (`:490`).
- Every read fills missing keys from the defaults before parsing: `userSettingsSchema.safeParse({ ...DEFAULT_USER_SETTINGS, ...loaded })` (`:1214`). So the in-memory settings always hold a URL string.
- Every writer persists the whole merged object, so the first write of any kind puts the factory URL on disk:
  - `writeUserSettings` (`:1526-1573`; `merged = { ...current }` at `:1544`, written at `:1559-1561`)
  - `writeGeminiApiKey` (`:1943-1958`)
  - `mutateUserSettings` (`:1966-1991`), used by the analyzer endpoint routes and `writeAnalyzerCapabilityRecord` (`:2000`)
  - `writeUpgradeMeta` (`:2068-2086`)
  - `writeSetupCompletedAt` (`:2099`)
  - `writeTourCompletedAt` (`:2123`)
- The interim from PR #2635 is an inference: the resolver uses the stored URL only when the key was in the file AND the value differs from the factory default (`getResolvedSidecarUrl`, `:1699-1703`), with the key set tracked in `explicitlySetKeys` (`:554`, filled at `:1211`, read through `wasKeyExplicitlySet`, `:1466-1468`). Its own comment says the deliberate-default user "remains mis-served on this head, tracked at #2639" (`:1690-1693`) and that the key check is not load-bearing (`:1693-1698`). The issue's review comment confirms it: dropping the key conjunct turns 0 of 12 tests red.
- The frontend sends `sidecarUrl` on every Model Manager save, changed or not (`src/components/model-settings-form.tsx:261`), and tells the user never to leave it blank (`:454`).

## Decisions (owner, 2026-12-04)

### Round 1 (issue comment "Owner choices on the draft plan 299")

1. **An old settings file is told from a new one by `schemaVersion`,** which becomes `2`. The draft's disk-only marker key is rejected and is not part of this design.
2. **Migration: every saved value the interim fix ignores today for being default-valued becomes "not chosen".** Narrowed by round 2, B.
3. **A blank field shows the server's resolved address as hint text,** through a new read-only response field `resolvedSidecarUrl`.
4. **Clearing a choice: blank the field and Save.** No extra button.
5. **A chosen URL whose port differs from this checkout's own voice engine says nothing.** No log line, no note in the UI.
6. **An empty-string `PUT` answers 400.** Only `null` clears.
7. **The `defaultAnalysisModel` shadowing finding goes to its own issue.** Filed as #5127; the issue text is Appendix A.

### Round 2 (after the adversarial review)

- **A. Self-heal by spelling.** Round 1 accepted "no self-heal" when an older build rewrites the file. Round 2 replaces that. An older build that rewrites the file puts back exactly `http://localhost:9000` (its `DEFAULT_USER_SETTINGS.sidecarUrl`, `:490`) and carries `schemaVersion: 2` through. So this build never stores that exact string: a deliberate choice of the factory address is stored as `http://localhost:9000/` (trailing slash; the same address, the resolver strips it at `:1706`). The exact string `http://localhost:9000` in a file stamped 2 or higher is read as "an older build filled this in": not chosen, and deleted on read. Designed in "The reserved spelling" below.
- **B. The migration clears only the factory-default spellings.** A stored non-private URL is kept as a choice; it is still ignored at resolve time with the existing srv-21 warning (`:1705-1715`).
- **C. This build always stamps exactly `2`.** When the file declares a `schemaVersion` above 2, a write by this build sets it to `USER_SETTINGS_SCHEMA_VERSION` (2), not the larger number.

### Choices this plan makes that the owner can still overrule

Each is one line in the hand-over report.

- **What the field shows for a stored `http://localhost:9000/`:** the stored value, trailing slash included ("The reserved spelling").
- **The hint reads `Automatic (http://127.0.0.1:9010)`,** so it is not mistaken for a value to copy ("Frontend behaviour").
- **`schemaVersion` is stripped from the settings response** rather than documented in OpenAPI ("Server changes").
- **`resolvedSidecarUrl` is not added to `FORBIDDEN_KEYS`:** the entry would be inert ("The new contract", point 4).

## The new contract

1. **Type.** `sidecarUrl: string | null`, in the stored settings, in `UserSettings` (still listed under `required`, now `nullable: true`) and in `UserSettingsPatch` (`nullable: true`).
2. **Meaning.** `null` means nobody chose a voice engine URL. A string means that address was chosen, including the factory address (held as `http://localhost:9000/`).
3. **Effective URL** (`getResolvedSidecarUrl`, `user-settings.ts:1682-1753`). Precedence, highest first:
   1. `sidecarUrl` when it is a string and passes the srv-21 private-host check (`isPrivateHostUrl`, `server/src/workspace/sidecar-url.ts:14-23`). No comparison with the factory default. Trailing slashes are stripped from the returned URL, as today (`:1706`). A non-private value is ignored with the existing one-time warning (`:1708-1715`).
   2. `LOCAL_TTS_URL` when set, private, and not default-valued (unchanged, `:1721-1737`).
   3. `http://127.0.0.1:<LOCAL_TTS_PORT>` (unchanged, `:1740-1752`; port from `resolveSidecarPort`, `server/src/tts/sidecar-owner.ts:47`).
   4. `http://127.0.0.1:9000` when `LOCAL_TTS_PORT` is unset or invalid (same code path).

   | Stored `sidecarUrl` | Checkout | Effective URL |
   |---|---|---|
   | `null` | primary, no `LOCAL_TTS_PORT` | `http://127.0.0.1:9000` |
   | `null` | worktree, `LOCAL_TTS_PORT=9010` | `http://127.0.0.1:9010` |
   | `null` | any, `LOCAL_TTS_URL=http://192.168.1.20:9000` | `http://192.168.1.20:9000` |
   | `"http://localhost:9000/"` | worktree, `LOCAL_TTS_PORT=9010` | `http://localhost:9000` |
   | `"http://192.168.1.20:9000"` | any | `http://192.168.1.20:9000` |
   | `"http://evil.example.com"` | worktree, `LOCAL_TTS_PORT=9010` | `http://127.0.0.1:9010` plus the srv-21 warning |

4. **New read-only response field `resolvedSidecarUrl`** on `GET`/`PUT /api/user/settings`: the value of `getResolvedSidecarUrl()` for the server that answered. It is a true mirror of `resolvedTtsModelKey`: a property that is NOT in `UserSettings.required` (`openapi.yaml:6374-6388`; generated as optional, `src/lib/api-types.ts:4243`), so the frontend's existing `UserSettings` literals keep compiling (`src/store/account-slice.ts:40-53`, `src/store/account-slice.test.ts:35`, `src/views/account.test.tsx:36`, `src/views/account.backups.test.tsx:43`, `src/views/model-manager.test.tsx:123`). It is never stored. A `PUT` that sends it is ignored like any unknown key: the schema strips it and the merge copies only keys present in the validated object (`user-settings.ts:1546`). It is not added to `FORBIDDEN_KEYS`, because that entry could not be tested (a test of it passes with or without the entry).
5. **PUT.** `{ "sidecarUrl": null }` clears the choice. A string is stored as typed, except the one reserved spelling (below). An empty string is a 400: `min(1)` is kept, and the `ZodError` maps to 400 at `server/src/routes/user-settings.ts:231-233`. Omitting the key leaves the stored value alone (`sentKeys` merge, `user-settings.ts:1540-1547`). The reviewer verified that under zod 4 `userSettingsSchema.partial()` (`:1470`) keeps a `null` and that `''` fails `min(1)`.
6. **What does not change.** The server still spawns and supervises its own sidecar on `LOCAL_TTS_PORT` whatever URL is chosen (`server/src/tts/spawn-sidecar.ts:115-119`; documented at `server/.env.example:379-387`). The settings file is one per user, shared by every checkout (`user-settings.ts:1-3`), so a chosen URL applies to every worktree.

## The reserved spelling (decision A)

The exact string `http://localhost:9000` is reserved to mean "an older build filled this in". Call it the factory string. Everything else, including every other way to write the same address, is an ordinary value.

**Storing.** `writeUserSettings` is the only path that takes a `sidecarUrl` from outside (the other five writers and every `mutateUserSettings` caller, `server/src/routes/analyzer-endpoints.ts:63`, `:127`, `:138`, `:164`, never carry one). After its merge, when the caller sent `sidecarUrl` and the value is exactly the factory string, it stores `http://localhost:9000/`. The cache and the disk hold the same value.

| The user types | Stored | Why |
|---|---|---|
| `http://localhost:9000` | `http://localhost:9000/` | the reserved string gets its trailing slash |
| `http://localhost:9000/` | `http://localhost:9000/` | already distinct; storing it again changes nothing |
| `http://127.0.0.1:9000`, `http://LOCALHOST:9000`, `http://localhost:9000//` | as typed | not the exact reserved string, so already safe |
| any other URL | as typed | |
| blank | key absent (`null` in memory) | not chosen |

**Reading.** In a file stamped 2 or higher, the migration deletes a `sidecarUrl` that is exactly the factory string. Every other string is a choice.

**Idempotence.** Saving the same field text twice gives the same file. A stored `http://localhost:9000/` sent back by the form is stored unchanged. Reading a healed file does not rewrite it again.

**What the field shows.** The stored value, so `http://localhost:9000/` with its slash. A user who types `http://localhost:9000` and saves sees the field settle on `http://localhost:9000/` (the form re-syncs from the response, `src/components/model-settings-form.tsx:182`). Reason: one representation in the file, the API and the field keeps the dirty check a plain comparison and leaves no display-to-stored mapping to get wrong. `resolvedSidecarUrl` shows the address without the slash.

**What an older build does with `http://localhost:9000/`.** It reads it, treats it as default-valued (the interim normalises trailing slashes, `:1675-1680`) and ignores it, as it does today. Its Model Manager form shows the stored string and sends it back unchanged, so the choice survives an older build's save.

**Limits.**

- Someone who hand-edits the exact factory string into a stamped file gets "not chosen". The UI cannot produce that file.
- A deliberate factory-address choice made in an older build's UI after the file was stamped is the exact string, so it is healed away. Older builds never honoured that choice anyway.

## On-disk shape

**Rule 1: `sidecarUrl: null` is never written by a writer. "Not chosen" is stored as the key being absent.**

Why: the settings file is shared with servers running older code (sibling worktrees on older branches, a rolled-back install). Their schema is the non-nullable string at `:303`. They would read `null`, fail the whole-object parse at `:1214`, fall back to `DEFAULT_USER_SETTINGS` for every setting (`:1215`), and their next write would persist those defaults over the user's file, the saved Gemini key included. An absent key is read by old code as the factory URL, which is what it does today.

**Rule 2: every writer write carries `schemaVersion: 2`, exactly** (decision C).

**Rule 3: no writer write holds the exact factory string** ("The reserved spelling").

**Rule 4: one function decides what the six writers put on disk.** They already pass their merged object through `withUnarchivedEntries` (`:1046-1063`; call sites `:1559`, `:1948`, `:1980`, `:2076`, `:2103`, `:2127`). It becomes `toDiskShape(merged)`, which does what `withUnarchivedEntries` does today and also deletes `sidecarUrl` when it is `null` and sets `schemaVersion: USER_SETTINGS_SCHEMA_VERSION` (2). It always returns a new object (today `withUnarchivedEntries` returns `merged` itself when nothing is pending, `:1047`); the cache keeps `merged`. `stampCacheAfterWrite(written)` (`:1515-1521`) keeps working because it measures the object that was written.

**The three writes that do not go through a writer.** Rules 1-3 are about writer writes. These copy file content instead:

- the stranded-backup write-back (`:1275`) writes the migrated content of the recovered backup (the output of the read-time migrations, not the raw bytes);
- the legacy-location copy (`migrateLegacyUserSettings`, `copyFile` at `:57`) copies an old file to the shared location unchanged;
- the migration write-back (`:1389-1395`) writes `migrated`, the output of the read-time migrations.

The first two can put an unstamped file, a factory string or a hand-edited `null` on disk. That is safe: the next read runs the migration. For the third, `migrateSidecarUrlChoice` (below) guarantees its own output never holds a non-string `sidecarUrl` or, in a stamped file, the factory string. Its output is unstamped only when the file was unstamped and this migration had nothing to change (another legacy migration fired alone); "Why an unstamped file with nothing to remove is not stamped" explains why that is safe.

**Does the migration write-back need a guard?** It runs outside `writeChain` and has no generation check (`:1389-1395`), and with this change it fires once for almost every existing install. One guard exists: the write-back is skipped for a stranded read (`migrated !== raw && !stranded`, `user-settings.ts:~1447`). Under a live sibling write marker the read stamps `STAMP_FORCE_REREAD`, so a later read migrates once the sibling is done and main is never written under a live marker; under a dead marker the strand write-back has already written `migrated`, so the file is written exactly once. Otherwise no new guard:

- In one process a writer cannot interleave with it. Reads are single-flight (`:1141`, `:1154-1155`) and every writer reads inside `writeChain` before it writes (`:1543`), so a writer either joins the read that is doing the write-back or runs after it. `commitRead` already keeps a write's cache over a stale read (`:1184-1187`).
- Across processes (two servers sharing the file) every settings write is already last-writer-wins on an atomic rename. The write-back adds one more such write per install; a write it overtakes is kept in the `.bak.N` rotation.

## `schemaVersion` today, and what version 2 means

**Today.** `schemaVersion: z.number().int().optional()` (`:387`), described as "this file's own stamp (v1 today)" (`:386`). In `server/src` and `src/` nothing reads it and nothing writes it for user settings:

- `FORBIDDEN_KEYS` strips it from the general `PUT` (`:1590`).
- `writeUpgradeMeta` accepts it in its patch type (`:2071`), but neither caller passes it (`server/src/workspace/upgrade-coordinator.ts:59`, `:192`, `:215`; `server/src/routes/info.ts:178`).
- No migration looks at it.
- `GET /api/user/settings` spreads the stored settings into its response (`server/src/routes/user-settings.ts:96-102`), so the key is returned whenever a file holds it. It is not in the OpenAPI `UserSettings` schema.
- The other `schemaVersion` hits in the repo are different files (sync manifest, portable-book export, import scan, `scripts/verify-cache.mjs`).

Per the owner, every tag `v1.6.0` to `v1.15.0` has `schemaVersion` optional in the schema, so those builds carry a `2` through their writes.

**Version 2 means:** in this file a stored `sidecarUrl` is a choice, "not chosen" is an absent key, and the exact factory string is something an older build put back.

**Who sets it.** `toDiskShape` on every writer write, and the migration in its output when it changes an unstamped file. `writeUpgradeMeta` loses the `schemaVersion` member of its patch type (`:2071`): no caller uses it.

**Who reads it.** Only the migration. A value above 2 is treated as stamped, and this build's next write sets it back to 2 (decision C).

**The response.** Once every file is stamped, every `GET` would carry an undocumented `schemaVersion: 2` through the spread at `server/src/routes/user-settings.ts:96-102`. `envDerived` deletes it from the response, next to the two keys it already deletes (`:97-98`). It is file bookkeeping with no client use (`git grep schemaVersion -- src` finds only the sync-manifest types).

## Migration of existing files

A new pure step, `migrateSidecarUrlChoice(raw)`, runs with the three existing read-time migrations in `deriveSettingsFromRaw` (`:1212`), before the default merge. It is raw-in, raw-out, never throws, and returns the same object when it has nothing to do, like its siblings (`:76-102`, `:133`, `:175-231`).

"Stamped" means `raw.schemaVersion` is a number `>= 2`. The factory string is the constant already at `:1659`.

| File | `sidecarUrl` in the file | Result | Rewritten on read? |
|---|---|---|---|
| any | present and not a string (`null`, a number) | key deleted; stamped 2 if it was unstamped | yes, once |
| unstamped | any spelling of the factory address under `normalizeSidecarUrlForCompare` (`:1675-1680`: trailing slashes, case, `127.0.0.1` for `localhost`) | key deleted, stamped 2: not chosen | yes, once |
| unstamped | a different URL, private or not | kept: still chosen | no; stamped by the next write |
| unstamped | absent | not chosen | no |
| stamped | exactly `http://localhost:9000` | key deleted: not chosen (decision A) | yes, each time an older build puts it back |
| stamped | anything else, including `http://localhost:9000/` and `http://127.0.0.1:9000` | kept: chosen | no |
| stamped | absent | not chosen | no |

A stored non-private URL is kept in both columns and stays ignored at resolve time with the srv-21 warning (decision B).

When the output differs from the input, the existing write-back at `:1389-1395` rewrites the file (rotating one `.bak.N`). `primeUserSettingsCacheReadOnly` (`:1433-1450`) shares `deriveSettingsFromRaw`, so it sees the migrated settings and still writes nothing.

The set an unstamped file loses is the set the interim already ignores for being default-valued (`:1699-1703`), so the migration changes no one's effective URL on the day it runs.

**Why an unstamped file with nothing to remove is not stamped.** Stamping it would rewrite the file for no change in meaning. Leaving it is safe: an unstamped file can only gain a factory URL from an older build's write, and the unstamped rule then removes it. A choice made on this build is written through `toDiskShape`, which stamps in the same write.

**What cannot be recovered.** A user who deliberately typed the factory address before this change has a file identical to one where an unrelated writer put it there. That user becomes "not chosen". On a normal install nothing changes for them: "not chosen" resolves to `http://127.0.0.1:9000` (`:1752`), the same voice engine. It matters only in a worktree with `LOCAL_TTS_PORT` set or with a non-default `LOCAL_TTS_URL`; there they enter the address again once.

## The older-build case

"Older build" means any build without this change that shares the settings file: a sibling worktree on a branch that has not merged it, or an install rolled back to an earlier release.

**Reading a version-2 file.** It parses: `schemaVersion: 2` is a valid integer for `:387`, an absent `sidecarUrl` is filled with the factory URL (`:1214`), and the interim treats that as "not chosen". A chosen non-default URL is honoured. A chosen `http://localhost:9000/` is ignored by the older build (the interim's rule). Reading alone does not rewrite the file.

**Writing a version-2 file.** Any of its writers persists its whole merged object (`:1544`): the exact factory string it filled in on read, and the `schemaVersion: 2` it parsed. The next read by this build finds the exact factory string in a stamped file, deletes it, and rewrites the file. The file is "not chosen" again. This is the issue's first acceptance criterion, kept even when the unrelated writer is an older build: in a worktree with `LOCAL_TTS_PORT=9010` the server resolves `http://127.0.0.1:9010`.

**What triggers an older build's write** (each rewrites the whole file):

- a Model Manager save (`writeUserSettings`, `server/src/routes/user-settings.ts:228`); its form always sends `sidecarUrl`;
- an Advanced Settings change or reset (`server/src/routes/config.ts:205`, `:261-265`);
- forking or resetting a prompt (`server/src/config/prompts.ts:93`, `:101`);
- choosing an accelerator profile (`server/src/routes/accelerator-profile.ts:47-48`);
- creating, editing, deleting or testing an analyzer endpoint (`server/src/routes/analyzer-endpoints.ts:63`, `:127`, `:138`, `:164`; `writeAnalyzerCapabilityRecord`, `user-settings.ts:2000`);
- finishing or leaving first-run setup, or the tour (`:2099`, `:2123`);
- dismissing the What's New banner (`server/src/routes/info.ts:178`);
- saving or clearing the Gemini key (`:1943`);
- its boot upgrade coordinator recording a version (`server/src/workspace/upgrade-coordinator.ts:192`, `:215`; on a rollback it writes nothing, `:199-202`).

**What is still lost.** Between an older build's write and this build's next read of the file, nothing: the older build ignores the factory string itself. After the heal, a deliberate choice stored as `http://localhost:9000/` is intact unless the older build's user changed the field.

**Guards, and why each exists.**

- Rule 1 (never `null` from a writer): without it an older build fails the parse and overwrites the whole file with defaults.
- The reserved spelling: without it an older build's write reads as a choice and every worktree talks to port 9000.
- `writeUpgradeMeta` can no longer set `schemaVersion`: without that, a write could un-stamp a file, and the unstamped rule would then delete a deliberate `http://localhost:9000/`.

A build older than fs-1 has no `schemaVersion` in its schema, so its writes un-stamp the file; the unstamped rule then applies, which also heals the factory fill. That rule folds every factory spelling, so it also deletes a deliberate `http://localhost:9000/` or `http://127.0.0.1:9000` choice: for builds that old, the intact-choice claim above does not hold. Which releases that covers was not checked beyond the owner's `v1.6.0` to `v1.15.0` statement.

## Server changes

- Schema `sidecarUrl: z.string().min(1).max(2000).nullable()` (`:303`); `DEFAULT_USER_SETTINGS.sidecarUrl = null` (`:490`).
- `USER_SETTINGS_SCHEMA_VERSION = 2`; `toDiskShape`; `migrateSidecarUrlChoice`; the reserved-spelling step in `writeUserSettings` (after the merge at `:1544-1547`); the comment at `:381-386` says version 2 and what it means.
- `getResolvedSidecarUrl` step 1 becomes `typeof c?.sidecarUrl === 'string'` (`:1699-1703`); the comment block at `:1685-1698` and the header at `:1646-1655` are rewritten (the header cites `openapi.yaml:4539`; the `sidecarUrl` description is at `openapi.yaml:6437-6447`).
- Removed, because this change orphans them: `explicitlySetKeys` (`:551-554`), `ReadOutcome.explicitKeys` and its assignment (`:1178`, `:1189`), the `explicitKeys` half of `deriveSettingsFromRaw` (`:1210-1211`, `:1215`) and of its callers (`:1326`, `:1346`, `:1369`, `:1388`, `:1410`), the adds in `writeUserSettings` (`:1565-1568`) and `mutateUserSettings` (`:1986`), `wasKeyExplicitlySet` (`:1462-1468`), `_setExplicitlySetKeysForTest` (`:2199-2202`), and the resets at `:1310`, `:1444`, `:1449`, `:2170`, `:2196`. The only users are `user-settings.ts` and `user-settings.test.ts`.
- `writeUpgradeMeta`'s patch type loses `schemaVersion` (`:2071`).
- `envDerived` adds `resolvedSidecarUrl: getResolvedSidecarUrl()` and deletes `schemaVersion` from the response (`server/src/routes/user-settings.ts:96-133`).
- No config-registry change: `sidecarUrl` is not a registry knob.
- Every consumer goes through the resolver and needs no change: `git grep -n "getResolvedSidecarUrl()" -- server/src` lists 29 call sites outside `user-settings.ts` and its tests, all of which use the returned string.

## Frontend behaviour

- **Field when `null`:** the input is empty. Its hint text (the input's `placeholder`) is `Automatic (<resolvedSidecarUrl>)`, built as `account.resolvedSidecarUrl ? \`Automatic (${account.resolvedSidecarUrl})\` : ''`. Today it is the hard-coded `http://localhost:9000` (`src/components/model-settings-form.tsx:460`), which is wrong in a worktree. The resolved URL is never put in the input's value: the form sends `sidecarUrl` on every save (`:261`), so a prefilled value would turn any unrelated save into a choice.
- **Why "Automatic (…)".** The hint is this checkout's own derived address (for example `http://127.0.0.1:9010`). A user who copies it into the field makes it the choice for every checkout sharing the file, the copy-back mistake #2887/#2888 folded away for the factory address (`user-settings.ts:1661-1674`). The word "Automatic" says the address is what blank already gives. The alternative, storing a typed value equal to the resolved address as "not chosen", was rejected: it would silently drop a deliberate `http://127.0.0.1:9000` typed in the primary checkout, which is the choice this issue exists to honour. Owner-confirmable.
- **Field when a string:** shows the stored URL, as today (see "The reserved spelling" for the trailing slash).
- **Sublabel** (replaces `:454`): "Voice engine endpoint used to generate speech. Leave blank to use the voice engine bundled with this app. Only fill this in if you're pointing at a different voice engine." No `LOCAL_TTS_PORT`, no "this checkout", no "shown below" (the N37 test at `src/components/model-settings-form.test.tsx:276-283` stays).
- **Clearing back to "not chosen":** empty the field and Save. The form sends `sidecarUrl: null` when the trimmed text is empty, otherwise the text.
- **Dirty check** (`:225`): compares `(text.trim() || null)` with `account.sidecarUrl`.
- **Validation** (`:218`): unchanged; blank is now a real, valid state. The comment at `:212-217` is rewritten.
- **Defaults and mock:** `FRONTEND_ACCOUNT_DEFAULTS.sidecarUrl = null` (`src/lib/account-defaults.ts:55`); `MOCK_USER_SETTINGS` gains `resolvedSidecarUrl: 'http://127.0.0.1:9000'` (`src/lib/api.ts:7605-7611`); the mock PUT already passes `null` through (`:8241-8265` filters only `undefined`) and gains the reserved-spelling step so mock mode matches the server.
- **Slice:** `setSidecarUrl` (`src/store/account-slice.ts:195-197`) has no caller outside the slice (the form uses local state, `model-settings-form.tsx:152`). It is removed, with any test of it, in the task that touches the slice.
- **Responsive / touch:** one text input and its sublabel; no layout, target-size or hover change.

## `ollamaUrl` and the other settings

Test applied to each setting: does "nobody chose" resolve differently from "the user chose the factory value"? Only then is there a hole.

| Setting | Finding | In this plan? |
|---|---|---|
| `ollamaUrl` | **No hole today.** #3141 step 2 removed it from the stored document: the read-time migration moves a saved non-default value to `configOverrides['analyzer.ollama.url']` and deletes the field (`user-settings.ts:175-231`), `PUT` rejects the key with a 400 (`server/src/routes/user-settings.ts:58-63`, `:174-182`), and `GET` returns the resolver's value (`:120`; `server/src/config/ollama-resolved.ts:23`). `configOverrides` is a sparse map, so an absent key is "not chosen" and a key holding the default URL is a stored choice. | Left alone. |
| `defaultTtsModelKey` | Had the hole (Qwen-when-installed vs a deliberate Kokoro). Closed by `defaultTtsModelKeyExplicit` (`:296-302`, latch at `:1552-1558`, read at `:1895-1905`). | Left alone. |
| `defaultAnalysisModel` | **Same class, open.** `getResolvedOllamaModel` prefers the cached `defaultAnalysisModel` when it looks like an Ollama tag (`server/src/config/ollama-resolved.ts:42-46`). Once the cache is warm that field always holds at least the factory `'qwen3.5:4b'` (`user-settings.ts:477`, `:1214`), so `OLLAMA_MODEL` and the `analyzer.ollama.model` override look unreachable in a running server. Read from code, not run. | Not in this plan (decision 7). Issue text: Appendix A. |
| `LOCAL_TTS_URL` (env) | Same inference for an env var: a default-valued `LOCAL_TTS_URL` is treated as unset (`:1721-1724`). | Left alone. `server/.env.example:369-378` documents the rule. |
| `workspaceDirOverride`, `exportSyncFolder`, `geminiApiKey` | Already nullable. | No change. |
| `autoStartSidecar`, `dualModelEnabled`, `generationWorkers`, `backup*`, `defaultThemePreference`, `coverPickerDefaultTab`, `minorCastMinLines`, `analysisEngine`, `allowCloudFallback`, `displayName` | No hole: each resolves as `saved ?? default` (e.g. `:1772`, `:1817`). | No change. |

## Benefit / Rationale

- **User:** someone who deliberately points Castwright at `http://localhost:9000` gets that, in every checkout. Someone who never touched the field gets the bundled voice engine on whatever port their checkout runs it, and the field shows which address that is.
- **Technical:** the resolver stops inferring intent from a value. The explicit-keys bookkeeping, which no test pinned, is deleted. An older build's write can no longer turn into a choice.
- **Architectural:** one function owns what the settings writers put on disk, and the file's `schemaVersion` starts doing a job.

## Architectural impact

- **New seams:** `toDiskShape`; `migrateSidecarUrlChoice`; `USER_SETTINGS_SCHEMA_VERSION`; the reserved spelling; response field `resolvedSidecarUrl`.
- **Invariants preserved:** OpenAPI stays the type source (`src/lib/api-types.ts` is regenerated, never hand-edited); the read path's I1-I4 (`user-settings.ts:1104`, `:1184`, `:1228`, `:1261`) are untouched; srv-21 stays at the resolver.
- **Migration:** above. Lazy, on read.
- **Reversibility:** rolling back to the previous build is safe for the file (Rule 1), and rolling forward again heals what the older build wrote.

## Invariants to preserve

1. No writer write holds `sidecarUrl: null`; the six writers all write through `toDiskShape`.
2. Every writer write carries `schemaVersion: 2` exactly.
3. No writer write, and no settings object in memory after a read or a write, holds the exact string `http://localhost:9000`.
4. `migrateSidecarUrlChoice`'s output never holds a non-string `sidecarUrl`, and never holds the exact factory string when stamped.
5. The resolved URL never appears as the input's value while `sidecarUrl` is `null`.
6. `getResolvedSidecarUrl` never compares the stored URL with the factory default.
7. `normalizeSidecarUrlForCompare` is used only by the unstamped migration rule and by the `LOCAL_TTS_URL` step.
8. A non-private stored URL is never returned by the resolver (srv-21, `:1705-1715`).

## Task breakdown

One branch, one PR: `fix/server-2639-nullable-sidecar-url`, title `fix(server,frontend): make sidecarUrl nullable so "not chosen" is expressible (#2639)`, body `Closes #2639`. Multi-scope, so review depth is `high`.

Each task is one commit: one change, its tests, and its mutation check (apply the mutation, see the named test go red, restore it, see green; the commit holds only the restored code). Tasks run in this order. Every commit leaves `npm run typecheck` green and leaves a working app: the frontend learns to hold `null` (Task 2) before the server starts returning it (Task 3).

### Global constraints (every task, every implementer and reviewer run)

- **The real settings file is never touched.** Before and after every implementer run and every reviewer run, take the sha256 of the real `~/.castwright/user-settings.json` (PowerShell: `Get-FileHash $HOME\.castwright\user-settings.json -Algorithm SHA256`). The two hashes must match; a mismatch fails the run and is reported, not explained away. The hand-over brief for each task repeats this.
- **Every manual server start sets `USER_SETTINGS_FILE`** to a scratch file first. No exceptions, including "just to look".
- **Tests** run under `server/src/test-setup.ts:16-19`, which points `USER_SETTINGS_FILE` at a temp file before any module loads; tests use `USER_SETTINGS_PATH` from the module and never build a home-directory path.
- **Test fixtures write files in the shape production writes.** `user-settings.test.ts` builds many fixture files with `JSON.stringify(DEFAULT_USER_SETTINGS …)` (the reviewer counted 26 such writes); once the default is `null` those would put `"sidecarUrl": null` on disk, a shape no writer produces. Task 3 adds one helper in that test file, `settingsFile(overrides)`, which spreads `DEFAULT_USER_SETTINGS`, drops a `null` `sidecarUrl` and adds `schemaVersion: 2`, and moves those writes onto it. A fixture meant to be a legacy file spells the factory URL and omits the stamp on purpose, and says so in a comment.
- Server test command form: `npm --prefix server run test -- <path relative to server/>`. Frontend: `npm test -- <path>`.

### Task 1. One disk boundary for the settings writers (refactor, no behaviour change)

*Benefit (architectural):* later tasks change the on-disk shape in one place, not six.

- **What:** rename `withUnarchivedEntries` to `toDiskShape`; behaviour unchanged. Update the three comments that name it.
- **Files:** `server/src/workspace/user-settings.ts:1046-1063` (definition), call sites `:1559`, `:1948`, `:1980`, `:2076`, `:2103`, `:2127`, comments `:643`, `:1004`, `:1401`. New `server/src/workspace/user-settings.disk-shape.guard.test.ts`.
- **Test:** the guard scans `user-settings.ts` and fails when a `writeJsonAtomic(USER_SETTINGS_PATH, …)` call's second argument is not a variable assigned from `toDiskShape(...)`, except the two raw write-backs, allow-listed by the argument name they write (`raw` at `:1275`, `migrated` at `:1390`) and by count (2).
- **Mutation that must turn it red:** make `writeTourCompletedAt` write `merged` directly.
- **Acceptance:**
  - `npm --prefix server run test -- src/workspace/user-settings.disk-shape.guard.test.ts` passes.
  - `git grep -n withUnarchivedEntries -- server/src` returns nothing.
  - `npm --prefix server run test -- src/workspace/user-settings` passes with no existing test edited.
- **NOT in scope:** any change to what is written.

### Task 2. The wire contract, and a frontend that can hold `null`

*Benefit (technical):* the published contract and the client are ready before the server's behaviour changes, so no commit ships a form that throws.

Without this ordering the server would return `sidecarUrl: null` to a form that does `useState(account.sidecarUrl)` (`src/components/model-settings-form.tsx:152`) and `sidecarUrl.trim()` during render (`:218`), a TypeError, and whose dirty check compares `''` with `null` (`:225`).

- **What:**
  - `openapi.yaml`: `UserSettings.sidecarUrl` (`:6437-6447`) gets `nullable: true` and a description rewritten to the new contract; new property `resolvedSidecarUrl` (string, `readOnly`, NOT in `required`); `UserSettingsPatch.sidecarUrl` (`:6898`) gets `nullable: true`. Run `npm run openapi:types`; commit `src/lib/api-types.ts`.
  - Form: local state from `account.sidecarUrl ?? ''` (`:152`, `:182`); sends `text.trim() || null` (`:261`); dirty check compares `(text.trim() || null)` with `account.sidecarUrl` (`:225`).
  - `FRONTEND_ACCOUNT_DEFAULTS.sidecarUrl = null` (`src/lib/account-defaults.ts:55`); mock gains `resolvedSidecarUrl` and the reserved-spelling step in its PUT (`src/lib/api.ts:7605-7611`, `:8241-8265`).
  - Remove `setSidecarUrl` (`src/store/account-slice.ts:195-197`) and any test of it.
- **Files:** `openapi.yaml`, `src/lib/api-types.ts`, `src/components/model-settings-form.tsx`, `src/components/model-settings-form.test.tsx`, `src/lib/account-defaults.ts`, `src/lib/api.ts`, `src/store/account-slice.ts`, `src/store/account-slice.test.ts`.
- **Tests,** `src/components/model-settings-form.test.tsx`: with `sidecarUrl: null` the form renders and the input value is `''`; changing another field and saving sends `sidecarUrl: null`; clearing a stored URL makes the form dirty and saving sends `null`; typing a URL sends that string; with `sidecarUrl: null` and no other change the form is not dirty.
- **Mutations, each alone:** drop the `?? ''` (the render test throws); send the raw text (the clear test goes red); compare raw text in the dirty check (the not-dirty test goes red).
- **Acceptance:**
  - `npm run openapi:types` leaves `git status` clean.
  - `npm run typecheck` passes.
  - `npm test -- src/components/model-settings-form.test.tsx src/views/model-manager.test.tsx src/views/account.test.tsx src/views/account.backups.test.tsx src/store/account-slice.test.ts` passes.
  - `git grep -n setSidecarUrl -- src` finds only the form's local state setter.
  - Against the unchanged server the app behaves as before: a blank field still cannot be saved (the server answers 400 to `null`, as it does to `''` today).
- **NOT in scope:** any server file; the hint text and sublabel (Task 6).

### Task 3. Nullable storage, `schemaVersion: 2`, the migration, the reserved spelling, the resolver

*Benefit (user / technical):* both halves of the issue's acceptance: an unrelated settings write (by this build or an older one) no longer reads as a choice, and a deliberate factory-address choice is honoured.

- **What:**
  - schema nullable (`:303`), default `null` (`:490`);
  - `USER_SETTINGS_SCHEMA_VERSION = 2`; `toDiskShape` drops a `null` `sidecarUrl`, sets `schemaVersion: 2`, and always returns a new object;
  - `migrateSidecarUrlChoice` added to the chain at `:1212`, with the seven rows of the migration table;
  - the reserved-spelling step in `writeUserSettings` (after `:1544-1547`);
  - resolver step 1 becomes `typeof c?.sidecarUrl === 'string'` (`:1699-1703`); comments at `:1646-1655` and `:1685-1698` rewritten;
  - `writeUpgradeMeta` patch type loses `schemaVersion` (`:2071`); comment at `:381-386` updated;
  - `envDerived` deletes `schemaVersion` from the response (`server/src/routes/user-settings.ts:96-98`);
  - `wasKeyExplicitlySet` is no longer called by the resolver but is left in place; Task 4 deletes it.
- **Files:** `server/src/workspace/user-settings.ts`; `server/src/routes/user-settings.ts`; `server/src/workspace/user-settings.test.ts`; `server/src/routes/user-settings.test.ts`; any other server test file that reads the raw settings file (the reviewer counted 5; `git grep -l "USER_SETTINGS_PATH" -- "server/src/**/*.test.ts"` lists the candidates).
- **Tests,** in `server/src/workspace/user-settings.test.ts`, in the `getResolvedSidecarUrl` block (`:1039-1318`) unless stated:
  - **A1 (issue acceptance 1), table-driven over the six writers.** Start with no file. Call the writer (`writeSetupCompletedAt`, `writeTourCompletedAt`, `writeGeminiApiKey`, `writeUpgradeMeta`, `mutateUserSettings` with an endpoint patch, `writeUserSettings({ displayName })`). Assert the raw file has no own `sidecarUrl` key and has `schemaVersion: 2`. Reset the cache, set `LOCAL_TTS_PORT=9110`, read, assert `getCachedUserSettings().sidecarUrl === null` and `getResolvedSidecarUrl() === 'http://127.0.0.1:9110'`.
    Mutations, each alone: restore the string default at `:490`; remove the null-drop from `toDiskShape`.
  - **A2, the migration table.** One case per row of the table in "Migration of existing files": write the bytes, read, assert the settings value, the raw file afterwards, and that a second read does not rewrite the file. Include an unstamped file with `schemaVersion: 1` and the factory URL (migrates), a stamped file with `sidecarUrl: null` (key deleted), and an unstamped file with a non-private URL (kept, decision B).
    Mutations: compare with `===` in the unstamped rule (the `127.0.0.1` and trailing-slash rows go red); delete every `sidecarUrl` (the kept rows go red); skip the non-string rule (the `null` row goes red).
  - **A3 (issue acceptance 1, older build), flipped from the first revision.** Write `{ sidecarUrl: 'http://localhost:9000', schemaVersion: 2, setupCompletedAt: … }`, the file an older build leaves. Set `LOCAL_TTS_PORT=9110`, read. Assert `getCachedUserSettings().sidecarUrl === null`, `getResolvedSidecarUrl() === 'http://127.0.0.1:9110'`, the raw file has no `sidecarUrl` key and still has `schemaVersion: 2`, and a second read does not rewrite it.
    Mutation: remove the stamped rule from the migration.
  - **A4, never `null` on disk.** `writeUserSettings({ sidecarUrl: null })` over a file that held a custom URL: the raw file has no `sidecarUrl` key; the returned value is `null`.
  - **A5 (issue acceptance 2), through the real writer and a real re-read.** `writeUserSettings({ sidecarUrl: 'http://localhost:9000' })`. Assert the returned value and the raw file both hold `http://localhost:9000/`. Reset the cache; set `LOCAL_TTS_PORT=9110`; `readUserSettings()`; assert `getResolvedSidecarUrl() === 'http://localhost:9000'` and the file was not rewritten. Repeat the same write: the file is byte-identical (idempotence).
    Mutations, each alone: put the "differs from default" conjunct back in the resolver; remove the reserved-spelling step (the choice is healed away on re-read); stop `toDiskShape` stamping (the unstamped rule deletes the choice).
  - **A5b, the other spellings are stored as typed.** Table over `http://localhost:9000/`, `http://127.0.0.1:9000`, `http://LOCALHOST:9000`: after a write and a re-read the stored value is the typed string and the resolver returns it with trailing slashes stripped.
  - **A6, both halves in one file state.** After A5's write, call `writeSetupCompletedAt`; reset; read; the chosen address is still returned. Then `writeUserSettings({ sidecarUrl: null })`; reset; read; `http://127.0.0.1:9110`.
  - **A7, the stamp is exactly 2 (decision C).** A file with `schemaVersion: 3`; any writer; the raw file holds `2`.
    Mutation: write `Math.max(existing, 2)`.
  - **Existing tests rewritten:** the three "N21 … sidecarUrl setting is still a non-choice" tests (`:1144`, `:1152`, `:1173`), "B3 regression" (`:1182-1194`) and "N2" (`:1196-1208`) describe the interim; they are replaced by A2 plus one cache-seeded test that a stored `http://127.0.0.1:9000` is honoured. "B3 regression (live path)" (`:1214-1239`) keeps its assertion; its fixture spells the factory URL literally. The `LOCAL_TTS_URL` tests (`:1104-1142`, `:1165`) stay, seeded with the default `null`. The test title at `:1092` drops its stale `openapi.yaml:4539` reference.
  - The fs-1 block (`:943-986`) gains: `writeUpgradeMeta({ showWhatsNew: true })` on no file leaves `schemaVersion: 2` on disk.
  - `primeUserSettingsCacheReadOnly` parity (`:2121-2162`) gains fixtures `{ sidecarUrl: 'http://localhost:9000' }` and `{ sidecarUrl: 'http://localhost:9000', schemaVersion: 2 }`, both showing `sidecarUrl === null`.
  - `server/src/routes/user-settings.test.ts`: `:96` and `:148` expect `null`; `PUT { sidecarUrl: null }` → 200 with `sidecarUrl: null`; `PUT { sidecarUrl: '' }` → 400 and the file unchanged; `PUT { sidecarUrl: 'http://localhost:9000' }` → the response holds `http://localhost:9000/`; after any write, `GET` has no `schemaVersion` key (mutation: remove the delete in `envDerived`).
  - The fixture helper from "Global constraints".
- **Acceptance:**
  - `npm --prefix server run test -- src/workspace/user-settings src/routes/user-settings.test.ts` passes.
  - `npm run test:server` passes once at this commit (41 server test files seed the settings cache, and raw-file comparisons now see the stamp and no `sidecarUrl` key).
  - `npm run typecheck` passes.
  - `git grep -n "JSON.stringify(DEFAULT_USER_SETTINGS" -- server/src/workspace/user-settings.test.ts` returns nothing.
  - Each listed mutation was applied and its test went red.
- **NOT in scope:** deleting the explicit-keys code (Task 4); `resolvedSidecarUrl` (Task 5); any frontend file.

### Task 4. Delete the explicit-keys mechanism (refactor)

*Benefit (technical):* removes bookkeeping that no production path reads after Task 3.

- **What:** remove everything listed under "Server changes → Removed".
- **Files:** `server/src/workspace/user-settings.ts` (`:551-554`, `:1178`, `:1189`, `:1203-1215`, `:1310`, `:1326`, `:1346`, `:1369`, `:1386-1388`, `:1410`, `:1444`, `:1449`, `:1462-1468`, `:1565-1568`, `:1986`, `:2170`, `:2196`, `:2199-2202`); `server/src/workspace/user-settings.test.ts` (import at `:33`; calls at `:1077`, `:1097`, `:1272`, `:1294`, `:1308`; the parity test at `:2165-2186` drops its explicit-keys comparison and keeps the settings comparison).
- **Test:** no new test; this is deletion.
- **Acceptance:**
  - `git grep -n "wasKeyExplicitlySet\|explicitlySetKeys\|explicitKeys\|_setExplicitlySetKeysForTest" -- server/src scripts` returns nothing.
  - `npm --prefix server run test -- src/workspace/user-settings src/routes/user-settings.test.ts` passes.
  - `npm run typecheck` passes.
- **NOT in scope:** any behaviour change; `defaultTtsModelKeyExplicit`.

### Task 5. `resolvedSidecarUrl` in the settings response

*Benefit (user):* the UI can say which address "blank" means, correctly in a worktree.

- **What:** `envDerived` returns `resolvedSidecarUrl: getResolvedSidecarUrl()` (`server/src/routes/user-settings.ts:101-133`; response type at `:65-70`). No `FORBIDDEN_KEYS` entry.
- **Files:** `server/src/routes/user-settings.ts`, `server/src/routes/user-settings.test.ts`.
- **Tests:** with `LOCAL_TTS_PORT=9110` and no choice, `GET` returns `sidecarUrl: null` and `resolvedSidecarUrl: 'http://127.0.0.1:9110'`; after `PUT { sidecarUrl: 'http://192.168.1.20:9000' }` the `PUT` response and the next `GET` both return that address as `resolvedSidecarUrl`; after `PUT { sidecarUrl: 'http://localhost:9000' }`, `resolvedSidecarUrl` is `http://localhost:9000` (no slash).
- **Mutation that must turn it red:** return a constant from `envDerived` instead of calling the resolver.
- **Acceptance:** `npm --prefix server run test -- src/routes/user-settings.test.ts` passes; `npm run typecheck` passes; the mutation went red.
- **NOT in scope:** a test that `PUT { resolvedSidecarUrl }` writes nothing (it cannot fail: the schema strips unknown keys); the form.

### Task 6. The Voice engine URL field

*Benefit (user):* blank is a real, explained state, and a user can return to it.

- **What:** hint text `Automatic (<resolvedSidecarUrl>)`, empty when the field is absent from the response (`:460`); new sublabel (`:454`); comment at `:212-217` rewritten.
- **Files:** `src/components/model-settings-form.tsx`; `src/components/model-settings-form.test.tsx`; `e2e/model-manager-dual-model.spec.ts`.
- **Tests,** `src/components/model-settings-form.test.tsx`:
  - with `sidecarUrl: null` and `resolvedSidecarUrl: 'http://127.0.0.1:9010'` the input value is `''` and the placeholder is `Automatic (http://127.0.0.1:9010)`;
  - changing another field and saving sends `sidecarUrl: null`, never the resolved URL (mutation: prefill the input with `resolvedSidecarUrl`);
  - with no `resolvedSidecarUrl` the placeholder is empty and nothing throws;
  - the N22 and N43 tests at `:250-267` are inverted: the sublabel says "Leave blank to use" and no longer says "do not leave it blank". N37 (`:276-283`) is unchanged.
- **e2e:** one new case in `e2e/model-manager-dual-model.spec.ts`, which already opens `/#/models`, changes a field in this form and saves (`:48-52`): type `http://localhost:9000` into `account-sidecar-url`, Save, the field reads `http://localhost:9000/`; clear it, Save, no `sidecar-url-invalid` element, the field is empty and its placeholder starts with `Automatic (`. Mock mode keeps settings in memory, so the case does not reload. No existing spec touches the field (`git grep account-sidecar-url -- e2e` finds only `e2e/marketing/scenes.ts:547-548`, which waits on the test id; the id is kept).
- **Acceptance:**
  - `npm test -- src/components/model-settings-form.test.tsx src/views/model-manager.test.tsx` passes.
  - `npx playwright test e2e/model-manager-dual-model.spec.ts --project=chromium` passes.
  - The mutation went red.
- **NOT in scope:** a clear button; any note about ports (decision 5); layout or style changes.

### Task 7. Docs and release notes

*Benefit (user / technical):* the documented precedence matches the code.

- **What:**
  - `server/.env.example:404-410`: precedence item 1 becomes "user settings `sidecarUrl`, when set (a blank field in the UI means not set)"; item 3 says `http://127.0.0.1:<port>` (it says `localhost` at `:409`, which has been wrong since `user-settings.ts:1741-1752`).
  - `docs/release-notes-next.md` and `RELEASE_NOTES.md` (text below).
  - This plan: Ship notes when it ships; `docs/features/INDEX.md` entry updated to match.
- **Acceptance:** `git grep -n "only if explicitly set in the file" -- server/.env.example` returns nothing; both release-notes files hold the new entries; `RELEASE_NOTES.md` does not tell anyone to re-enter an address; `npm run verify:fast:branch` passes on the finished branch.
- **NOT in scope:** `docs/testing/onbox-acceptance-register.md` and its live view (no row is owed); CLAUDE.md.

## Test plan

### Automated coverage

- Vitest server `server/src/workspace/user-settings.test.ts`: A1-A7, A5b.
- Vitest server `server/src/workspace/user-settings.disk-shape.guard.test.ts`: every writer writes through `toDiskShape`.
- Vitest server `server/src/routes/user-settings.test.ts`: `null` round-trip, 400 on empty string, the reserved spelling, no `schemaVersion` in the response, `resolvedSidecarUrl`.
- Vitest frontend `src/components/model-settings-form.test.tsx`: null tolerance, save payloads, hint text, sublabel.
- Playwright: one case, Task 6.
- Not covered by any automated test: a real older build reading or writing a version-2 file. A3 pins what this build does with the file an older build leaves; the older build's side is checked once by hand, step 6.

### Manual acceptance walkthrough

Run in the PR; results go in the PR body. Every server here runs with `USER_SETTINGS_FILE` pointing at one scratch file, and the real file's sha256 is taken before step 1 and after step 6.

New build: `npm run dev` in the implementation worktree, whose `server/.env` sets `LOCAL_TTS_PORT=9010`.

1. Start with the scratch file holding `{"sidecarUrl":"http://localhost:9000","displayName":"Scratch","setupCompletedAt":"2026-01-01T00:00:00.000Z"}`. Open Model Manager → Server configuration. The Voice engine URL field is blank; its hint reads `Automatic (http://127.0.0.1:9010)`. The file now has no `sidecarUrl` key and has `"schemaVersion": 2`.
2. Change "Generation workers", Save. The file still has no `sidecarUrl` key.
3. Type `http://localhost:9000`, Save. The field reads `http://localhost:9000/`; the file holds that string; `GET /api/user/settings` returns `resolvedSidecarUrl: "http://localhost:9000"`.
4. Restart the server. The field still shows `http://localhost:9000/`.
5. Clear the field, Save. The hint is back; the file has no `sidecarUrl` key; `resolvedSidecarUrl` is `http://127.0.0.1:9010`.
6. Older build. Stop the new server. Create a detached worktree at the pinned commit `a773c610` (`git worktree add --detach ../wt-2639-older a773c610`), never the primary checkout. Junction `node_modules` and `server/node_modules` into it, give it its own `PORT`, `LOCAL_TTS_PORT` and a scratch `WORKSPACE_DIR` in `server/.env`, set `DISABLE_AUTOSTART_SIDECAR=1`, and the same `USER_SETTINGS_FILE`. Start its server.
   - `GET /api/user/settings` on the older build returns `displayName: "Scratch"`. That value exists only in the file, so it proves the older build parsed the version-2 file instead of falling back to defaults (a fallback would return `Castwright`; `sidecarUrl` proves nothing here, because it reads `http://localhost:9000` either way, `:1214-1215`).
   - `PUT /api/user/settings` on the older build with `{"displayName":"Scratch 2"}`. The file now holds `"sidecarUrl": "http://localhost:9000"`, `"schemaVersion": 2` and `"displayName": "Scratch 2"`.
   - Stop it, start the new build. The field is blank with the `Automatic (…)` hint, `resolvedSidecarUrl` is `http://127.0.0.1:9010`, `displayName` is `Scratch 2`, and the file has no `sidecarUrl` key.
   - Remove the detached worktree.

### On-box acceptance

None owed, and no task adds a register row. The issue states the acceptance is provable without hardware, and every behaviour here is a function of a settings file and two env vars: no GPU, no live sidecar, no analyzer, no book. Step 6 needs a second checkout, not hardware, and is run in the PR.

## Release notes

`docs/release-notes-next.md` (technical):

> - **`sidecarUrl` is now nullable; "not chosen" is no longer inferred** (#2639, PR #NNNN). `GET /api/user/settings` returns `sidecarUrl: null` until the user sets a voice engine URL, plus a read-only `resolvedSidecarUrl`. `PUT` accepts `null` to clear it; an empty string is a 400. A stored URL is honoured as written, the factory address included, which the interim from #2635 ignored. The settings file's `schemaVersion` is now `2`. A file without it is migrated on first read: a stored factory-default URL (any spelling) becomes "not chosen"; any other URL is kept. `null` is never written to the file, so older builds sharing it keep reading it. A deliberate choice of the factory address is stored as `http://localhost:9000/`; the exact string `http://localhost:9000` in a version-2 file is what an older build writes back, and is read as "not chosen" and removed. Only for worktree or `LOCAL_TTS_URL` setups: if you had deliberately set the factory address so a checkout with its own `LOCAL_TTS_PORT` would use port 9000, set it again once.

`RELEASE_NOTES.md` (user-facing):

> - **The Voice engine URL can now be left blank.** Blank means Castwright uses its own bundled voice engine, and the field shows which address that is. If you type an address, Castwright uses exactly that one.

The user-facing note does not ask anyone to re-enter an address. On a normal install "not chosen" already reaches the same voice engine at `http://127.0.0.1:9000` (`user-settings.ts:1752`), and typing `localhost` would pick the spelling that hangs on a machine where `localhost` resolves to `::1` first (`:1741-1751`).

## Out of scope

- Any message, log line or UI note when the chosen URL's port differs from this checkout's own sidecar (decision 5), and whether the server should spawn its own sidecar in that case. Today's behaviour is documented at `server/.env.example:379-387`.
- `defaultAnalysisModel` shadowing `OLLAMA_MODEL` (decision 7, Appendix A).
- The default-valued `LOCAL_TTS_URL` inference.
- Moving `sidecarUrl` into the config registry.
- Per-checkout voice engine URLs. The setting stays per user.
- Retrofitting `defaultTtsModelKeyExplicit` to the nullable pattern.
- A whitespace-only `PUT` value. It passes `min(1)` today, is stored, and is ignored by srv-21 with the warning; unchanged.
- A generation check or `writeChain` for the migration write-back (see "Does the migration write-back need a guard?").

## Findings made in passing

- **`defaultAnalysisModel` / `OLLAMA_MODEL`:** filed as #5127; text in Appendix A.
- `server/.env.example:409` says the derived URL is `http://localhost:<port>`; the code returns `http://127.0.0.1:<port>` (`user-settings.ts:1752`). Fixed in Task 7.
- `user-settings.ts:1647` and the test title at `user-settings.test.ts:1092` cite `openapi.yaml:4539` for the `sidecarUrl` description; it is at `:6437`. Both lines are rewritten in Task 3.
- `setSidecarUrl` (`src/store/account-slice.ts:195-197`) is unused. Removed in Task 2.
- `writeUpgradeMeta`'s `schemaVersion` patch member (`user-settings.ts:2071`) has no caller. Removed in Task 3.

## Not verified

Re-checked against `a773c610` on 2026-12-04. Nothing in this plan was run by its author; all of it is read from code, except where a line says the reviewer or the owner verified it.

1. **The older build's behaviour.** That it parses a version-2 file, carries `schemaVersion: 2` through its writes, and puts back exactly `http://localhost:9000` is read from `:303`, `:387`, `:490`, `:1214` and `:1544` on current `main`; the owner states the schema part holds for `v1.6.0` to `v1.15.0`. Manual step 6 checks it once for `a773c610`. Releases before `v1.6.0` were not read.
2. That no older release's default was a different spelling of the factory address. If one was, its rewrite is not healed in a stamped file. Not checked across tags.
3. The reviewer's counts: 26 `JSON.stringify(DEFAULT_USER_SETTINGS…)` fixture writes in `user-settings.test.ts` and raw settings-file reads in 5 server test files. A quick grep here found 19 one-line matches and 3 files with a narrower pattern, so the exact numbers depend on the pattern; Task 3's acceptance uses a grep and the full server suite, not the counts.
4. That zod 4's `.partial()` keeps `null` and `''` fails `min(1)`: verified by the reviewer, not re-run here. Task 3's route tests prove both.
5. That no reader outside `server/src` and `src/` parses `sidecarUrl` or `schemaVersion` from the settings file or the settings API. `git grep` found none in `scripts/`, `apps/` or `e2e/` beyond the test id; the Android companion was checked by grep only.
6. That `e2e/model-manager-dual-model.spec.ts` can reach and save the field without further mock setup. Read from its first 95 lines only.
7. That exposing `resolvedSidecarUrl` to LAN clients is no new disclosure. `GET /api/sidecar/catalog-audit` already returns the resolved URL in its 503 body (`server/src/routes/sidecar-health.ts:856-862`); the two routes' device-scope rules were not compared.
8. That `DISABLE_AUTOSTART_SIDECAR=1` alone keeps the older build from touching a sidecar in step 6 (`server/src/tts/spawn-sidecar.ts:812` logs it; the gate itself was not traced).
9. The cross-process claim in "Does the migration write-back need a guard?" is an argument, not a test.
10. The `defaultAnalysisModel` finding: read from two files, not reproduced.
11. Whether numbers 297 and 298 are claimed by open plan PRs. No `299-*.md` exists on `origin/main` at `a773c610`.
12. Line numbers are from `a773c610`; `user-settings.ts` changes often. The implementer re-anchors by symbol name where a line has moved.

## Appendix A. Issue to file: `defaultAnalysisModel` shadowing (filed as #5127)

For the main thread to file. Labels: `bug`. Not part of #2639.

**Title:** `The saved default analysis model shadows OLLAMA_MODEL and the analyzer.ollama.model override once settings are loaded`

**Body:**

> **What happens.** `getResolvedOllamaModel` (`server/src/config/ollama-resolved.ts:42-46`) returns the cached `defaultAnalysisModel` whenever it looks like an Ollama tag (contains `:` and is not an endpoint id). It falls through to the `analyzer.ollama.model` knob (env `OLLAMA_MODEL`, then the Advanced Settings override, then the registry default) only when that field is unset. But once the settings cache is warm the field is never unset: every read fills it from `DEFAULT_USER_SETTINGS` (`server/src/workspace/user-settings.ts:477`, merge at `:1214`), so it holds at least the factory `qwen3.5:4b`. `getCachedDefaultAnalysisModelIfSet` (`:1458-1460`) guards only the window before the first read.
>
> **Effect.** In a running server, setting `OLLAMA_MODEL` or the `analyzer.ollama.model` override appears to do nothing for a user who never picked an analysis model: the factory value wins. This is the same class as #2639 (`sidecarUrl`): a factory default that cannot be told from a choice.
>
> **Status of the evidence.** Read from the two files above. Not reproduced on a running server. First step: a test that seeds the cache with `DEFAULT_USER_SETTINGS`, sets `OLLAMA_MODEL=some:tag`, and asserts what `getResolvedOllamaModel()` returns.
>
> **Decision owed (design pass).** Which should win when the user has not chosen an analysis model: the env var / Advanced Settings override, or the Account default? And when the user has chosen one in the Account view, should a deploy-level `OLLAMA_MODEL` still override it? The answer decides whether the fix is "treat the factory value as not chosen" (needs a way to tell, as #2639 did for `sidecarUrl`) or "the Account model always wins and the knob is documented as a fallback only".
>
> **Acceptance.** The chosen precedence is written in `server/.env.example` and the knob's registry description, and a test pins each tier.
>
> Found while planning #2639 (`docs/features/299-nullable-sidecar-url.md`).

## Ship notes

Not shipped yet; the shipped date and merge SHA are filled in when status flips to `stable`.

Commits on `fix/server-2639-nullable-sidecar-url`: Task 1 `4c7ca89f`, Task 2 `c544732e`, Task 3 `e3a57934`, Task 4 `abda1ec4`, Task 5 `8d1b1f43`, Task 6 `e27968b1`, Task 7 the docs commit that follows them. Pass-1 review fixes: `5247eaa3` (strand and migration write-backs, invariants cases, disk-shape guard) and `c4c83541` (plan 299, `INDEX.md`, `openapi.yaml`, `api-types.ts`, `account-defaults.ts`).

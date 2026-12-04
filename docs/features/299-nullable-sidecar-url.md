---
status: active
shipped: null
owner: null
---

# Nullable `sidecarUrl`: "not chosen" becomes a value the setting can hold (#2639)

> Status: active (design of record for #2639; owner choices of 2026-12-04 applied; no code yet)
> Key files: `server/src/workspace/user-settings.ts`, `server/src/routes/user-settings.ts`, `openapi.yaml`, `src/lib/api-types.ts` (generated), `src/components/model-settings-form.tsx`, `src/lib/account-defaults.ts`, `src/lib/api.ts` (mock), `server/.env.example`
> URL surface: Admin → Model Manager → Server configuration → "Voice engine URL"
> OpenAPI ops: `GET /api/user/settings`, `PUT /api/user/settings`

Issue: #2639. Follows #2632 / PR #2635 (per-worktree `LOCAL_TTS_PORT`).

**Owner decision (2026-12-04), binding.** `sidecarUrl` becomes nullable. Absent or `null` means "not chosen". No provenance field (`sidecarUrlSource`) is added. The owner's later choices on the first draft of this plan are in "Decisions" below; the main one replaces the draft's disk-only marker key with `schemaVersion: 2`.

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

Source: the issue comment "Owner choices on the draft plan 299 (2026-12-04)".

1. **An old settings file is told from a new one by `schemaVersion`.** The file's `schemaVersion` becomes `2`. The draft's disk-only marker key `sidecarUrlChoiceRecorded` is rejected and appears nowhere in this design. The owner accepted the known cost: when an older build rewrites the file there is no self-heal. "The older-build case" below spells out exactly what happens.
2. **Migration: every saved value the interim fix ignores today becomes "not chosen".** That is every spelling that normalises to the factory URL (`http://localhost:9000`, `http://127.0.0.1:9000`, any case, trailing slashes). A different URL the user typed is kept. This plan reads the choice as being about the default-valued spellings, which was the question put to the owner. A stored non-private URL is also ignored by the interim, but through the srv-21 check with a warning; it is kept, so the warning keeps firing. This reading is listed under "Not verified".
3. **A blank field shows the server's resolved address as hint text**, through a new read-only response field `resolvedSidecarUrl`.
4. **Clearing a choice: blank the field and Save.** No extra button.
5. **A chosen URL whose port differs from this checkout's own voice engine says nothing.** No log line, no note in the UI. (Not asked again; the draft's choice stands.)
6. **An empty-string `PUT` answers 400.** Only `null` clears. (Draft's choice stands.)
7. **The `defaultAnalysisModel` shadowing finding goes to its own issue.** It is not fixed here and the issue is not yet filed: it is owed. See "Findings made in passing".

## The new contract

1. **Type.** `sidecarUrl: string | null`, in the stored settings, in `UserSettings` (still listed under `required`, now `nullable: true`) and in `UserSettingsPatch` (`nullable: true`).
2. **Meaning.** `null` means nobody chose a voice engine URL. A string means that exact URL was chosen, including when it is `http://localhost:9000`.
3. **Effective URL** (`getResolvedSidecarUrl`, `user-settings.ts:1682-1753`). Precedence, highest first:
   1. `sidecarUrl` when it is a string and passes the srv-21 private-host check (`isPrivateHostUrl`, `server/src/workspace/sidecar-url.ts:14-23`). No comparison with the factory default. A non-private value is ignored with the existing one-time warning (`user-settings.ts:1708-1715`).
   2. `LOCAL_TTS_URL` when set, private, and not default-valued (unchanged, `:1721-1737`).
   3. `http://127.0.0.1:<LOCAL_TTS_PORT>` (unchanged, `:1740-1752`; port from `resolveSidecarPort`, `server/src/tts/sidecar-owner.ts:47`).
   4. `http://127.0.0.1:9000` when `LOCAL_TTS_PORT` is unset or invalid (same code path).

   | `sidecarUrl` | Checkout | Effective URL |
   |---|---|---|
   | `null` | primary, no `LOCAL_TTS_PORT` | `http://127.0.0.1:9000` |
   | `null` | worktree, `LOCAL_TTS_PORT=9010` | `http://127.0.0.1:9010` |
   | `null` | any, `LOCAL_TTS_URL=http://192.168.1.20:9000` | `http://192.168.1.20:9000` |
   | `"http://localhost:9000"` | worktree, `LOCAL_TTS_PORT=9010` | `http://localhost:9000` |
   | `"http://192.168.1.20:9000"` | any | `http://192.168.1.20:9000` |
   | `"http://evil.example.com"` | worktree, `LOCAL_TTS_PORT=9010` | `http://127.0.0.1:9010` plus the srv-21 warning |

4. **New read-only response field `resolvedSidecarUrl: string`** on `GET`/`PUT /api/user/settings`: the value of `getResolvedSidecarUrl()` for the server that answered. It mirrors `resolvedTtsModelKey` (`server/src/routes/user-settings.ts:116`). It is never stored and never accepted by `PUT` (added to `FORBIDDEN_KEYS`, `user-settings.ts:1578-1610`, as a defensive entry like `droppedEndpointEntries` at `:1603-1607`; the schema already strips unknown keys).
5. **PUT.** `{ "sidecarUrl": null }` clears the choice. A string is stored verbatim. An empty string is a 400: `min(1)` is kept, the `ZodError` from `writeUserSettings` maps to 400 at `server/src/routes/user-settings.ts:231-233`. Omitting the key leaves the stored value alone (`sentKeys` merge, `user-settings.ts:1540-1547`).
6. **What does not change.** The server still spawns and supervises its own sidecar on `LOCAL_TTS_PORT` whatever URL is chosen (`server/src/tts/spawn-sidecar.ts:115-119`; documented at `server/.env.example:379-387`). The settings file is one per user, shared by every checkout (`user-settings.ts:1-3`), so a chosen URL applies to every worktree. Both are true today for any non-default URL; this plan only adds the default-valued URL to the set of URLs that can be chosen.

## On-disk shape

**Rule 1: `sidecarUrl: null` is never written. "Not chosen" is stored as the key being absent.**

Why: the settings file is shared with servers running older code (sibling worktrees on older branches, a rolled-back install). Their schema is the non-nullable string at `:303`. They would read `null`, fail the whole-object parse at `:1214`, fall back to `DEFAULT_USER_SETTINGS` for every setting (`:1215`), and their next write would persist those defaults over the user's file, the saved Gemini key included. An absent key is read by old code as the factory URL, which is what it does today. This rule is the one guard the older-build case needs; it stays whatever tells old files from new.

A build with this change reads both an absent key and an explicit `null` as `null`.

**Rule 2: every write by this build carries `schemaVersion: 2`.**

**Rule 3: one function decides what goes on disk.** All six writers already pass their merged object through `withUnarchivedEntries` (`:1046-1063`; call sites `:1559`, `:1948`, `:1980`, `:2076`, `:2103`, `:2127`). It becomes `toDiskShape(merged)`, which does what `withUnarchivedEntries` does today and also:

- deletes `sidecarUrl` from the written object when it is `null`;
- sets `schemaVersion` to `Math.max(merged.schemaVersion ?? 0, USER_SETTINGS_SCHEMA_VERSION)`, with `USER_SETTINGS_SCHEMA_VERSION = 2`. `max`, so this build never lowers a number a later build wrote.

`toDiskShape` always returns a new object (today `withUnarchivedEntries` returns `merged` itself when nothing is pending, `:1047`); the cache keeps `merged`. `stampCacheAfterWrite(written)` (`:1515-1521`) keeps working because it measures the object that was written.

Two other sites write the file without going through a writer: the stranded-backup write-back (`:1275`, writes the recovered bytes unchanged) and the migration write-back (`:1390`, writes the migration's output). Both write raw file content, not merged settings. The first is left as is (the next read migrates it). The second writes the migration's output, which already follows all three rules.

## `schemaVersion` today, and what version 2 means

**Today.** `schemaVersion: z.number().int().optional()` (`:387`), described as "this file's own stamp (v1 today)" (`:386`). In `server/src` and `src/` nothing reads it and nothing writes it for user settings:

- `FORBIDDEN_KEYS` strips it from the general `PUT` (`:1590`).
- `writeUpgradeMeta` accepts it in its patch type (`:2071`), but neither caller passes it: the upgrade coordinator's `writeMeta` type has only `lastSeenAppVersion` and `showWhatsNew` (`server/src/workspace/upgrade-coordinator.ts:59`, calls at `:192` and `:215`), and the dismiss route passes `showWhatsNew` (`server/src/routes/info.ts:178`).
- No migration looks at it. The three existing read-time migrations each key on the presence of their own legacy fields (`:79`, `:133`, `:178-183`).
- `GET /api/user/settings` spreads the stored settings into its response (`server/src/routes/user-settings.ts:96-102`), so the key is already returned whenever a file holds it. It is not in the OpenAPI `UserSettings` schema.
- The other `schemaVersion` hits in the repo are different files: the sync manifest, the portable-book export, the import scan and `scripts/verify-cache.mjs`.

So a real settings file has no `schemaVersion` today unless someone put one in by hand.

**Version 2 means:** this file was last brought to its current shape by a build in which a stored `sidecarUrl` is a choice and "not chosen" is an absent key.

**Who sets it.** `toDiskShape` on every write, and the migration below in its output. `writeUpgradeMeta` loses the `schemaVersion` member of its patch type (`:2071`): no caller uses it, and after this change it would be a second writer able to lower the number.

**Who reads it.** Only the migration.

## Migration of existing files

A new pure step, `migrateSidecarUrlChoice(raw)`, runs with the three existing read-time migrations in `deriveSettingsFromRaw` (`:1212`), before the default merge. It is raw-in, raw-out, never throws, and returns the same object when it has nothing to do, like its siblings (`:76-102`, `:133`, `:175-231`).

- `raw.schemaVersion` is a number `>= 2`: return `raw` unchanged. Whatever `sidecarUrl` holds is a choice, the factory URL included.
- Otherwise (no `schemaVersion`, or a lower one, or a non-number):
  - `sidecarUrl` is a string equal to the factory URL under `normalizeSidecarUrlForCompare` (`:1675-1680`: trailing slashes, case, `127.0.0.1` for `localhost`): return a copy with the key deleted and `schemaVersion: 2`.
  - anything else: return `raw` unchanged. There is nothing to remove, and the next write stamps the file.

The factory URL the migration compares against is the string already held at `:1659` (`DEFAULT_LOCAL_TTS_URL`), since `DEFAULT_USER_SETTINGS.sidecarUrl` becomes `null`.

When the output differs from the input, the existing write-back at `:1389-1395` rewrites the file once (rotating one `.bak.N`), and the migration does not fire again. `primeUserSettingsCacheReadOnly` (`:1433-1450`) shares `deriveSettingsFromRaw`, so it sees the migrated settings and still writes nothing.

**What each existing file becomes**

| File before (no `schemaVersion: 2`) | After | Rewritten on read? |
|---|---|---|
| no `sidecarUrl` key | not chosen | no |
| factory URL, put there by an unrelated writer | not chosen, `schemaVersion: 2` | yes, once |
| factory URL in another spelling (`http://127.0.0.1:9000`, `http://LOCALHOST:9000/`) | not chosen, `schemaVersion: 2` | yes, once |
| a different URL the user chose | kept, still chosen | no; stamped by the next write |
| a non-private URL | kept; still ignored at resolve time with the srv-21 warning | no; stamped by the next write |

The set that becomes "not chosen" is the set the interim already ignores for being default-valued (`:1699-1703`), so the migration changes no one's effective URL on the day it runs.

**Why an unstamped file with nothing to remove is not stamped on read.** Stamping it would rewrite every such file for no change in meaning. It is safe to leave: an unstamped file can only gain a factory URL from an older build's write, and the next read by this build then migrates it. A choice made on this build is always written through `toDiskShape`, which stamps in the same write.

**What cannot be recovered.** A user who deliberately typed the factory URL before this change has a file that is byte-identical to one where an unrelated writer put it there. That user becomes "not chosen". In a primary checkout they keep reaching port 9000 (as `127.0.0.1`, which is what they get today). To have the choice honoured in a worktree with `LOCAL_TTS_PORT` set, or over a non-default `LOCAL_TTS_URL`, they enter the URL again once and save. The release note says so.

## The older-build case

"Older build" means any build without this change that shares the settings file: a sibling worktree on a branch that has not merged this change, or an install rolled back to an earlier release.

**An older build reading a version-2 file.** It parses. `schemaVersion: 2` is a valid integer for `:387`. An absent `sidecarUrl` is filled with the factory URL (`:1214`), and the interim resolver treats that as "not chosen", so the older build behaves as it does today. A chosen non-default URL is honoured. A chosen factory URL is ignored by the older build (the interim's rule). Nothing breaks, because of Rule 1. Reading alone never rewrites the file: the older build's write-back fires only when one of its own three migrations changed something (`:1389`).

**An older build writing a version-2 file.** Any of its six writers persists its whole merged object (`merged = { ...current }`, `:1544`). That object holds the factory URL it filled in on read, and `schemaVersion: 2`, which it parsed and carries through. The file is now:

```json
{ "sidecarUrl": "http://localhost:9000", "schemaVersion": 2, "...": "..." }
```

That is byte-for-byte what this build writes when a user deliberately chooses the factory URL. A build with this change then reads it as a choice. Nothing in the file says otherwise, and this is the "no self-heal" the owner accepted in decision 1.

**The exact consequence**, on every checkout that shares the file, until someone clears the field:

- **A worktree with `LOCAL_TTS_PORT=9010`:** the server still spawns its own sidecar on 9010 (`spawn-sidecar.ts:115-119`) but sends every request to `http://localhost:9000`. If the primary checkout's sidecar is up, the worktree silently uses it (two servers on one voice engine, the #2632 failure). If nothing listens on 9000, its voice engine reads as unreachable.
- **A checkout with a non-default `LOCAL_TTS_URL`:** the env var is shadowed by the stored URL.
- **The primary checkout:** it talks to `http://localhost:9000` instead of `http://127.0.0.1:9000`. Same sidecar on most machines. On a machine where `localhost` resolves to `::1` first, requests hang on the IPv6 attempt (the failure described at `user-settings.ts:1741-1751`).
- **What the user sees:** the Voice engine URL field holds `http://localhost:9000` as a value, not as hint text. Nothing else announces it (decision 5).
- **The fix:** blank the field and Save. It comes back each time an older build writes the file again.

**When an older build writes.** Any settings save in its UI (its Model Manager form always sends `sidecarUrl`, and its field shows the factory URL), finishing or leaving first-run setup or the tour, saving or clearing the Gemini key, any analyzer endpoint edit or Test, dismissing the What's New banner, and its boot upgrade coordinator when it records a version (`upgrade-coordinator.ts:192`, `:215`). On a rollback the coordinator itself writes nothing (`:199-202`), so a rolled-back install rewrites the file only when the user does one of the other things.

**Who is exposed.** An end user only after a rollback followed by a settings write on the old release followed by upgrading again. A developer whenever a server from a branch without this change writes the shared per-user file, which will be common on a box with several worktrees until every live branch has merged this change.

**Does anything need a guard?**

- Rule 1 (never `null` on disk) is needed and stays. Without it an older build would fail the parse and overwrite the user's whole file with defaults on its next write.
- `toDiskShape` never lowers `schemaVersion`, and `writeUpgradeMeta` can no longer set it. Without those, a write could un-stamp a file that holds a deliberate factory URL, and the next read would migrate the choice away.
- **No guard against the re-materialised factory URL.** None is possible inside the owner's choices: once the marker is rejected the file carries no bit that separates the two cases, and a log line or UI note for "chosen URL on a different port" is ruled out by decision 5. The plan pins the behaviour with a test named for it (A3), states it in the technical release note, and adds a manual step that runs a real older build against a scratch file. If this proves painful in daily worktree use, the cheapest later mitigation is the one-line startup log decision 5 declined; that would be a new owner decision, not part of this work.
- A build older than fs-1 has no `schemaVersion` in its schema, so its parse drops the key and its writes un-stamp the file; the next read by this build then migrates, which is the safe direction. Which releases that covers was not checked.

## Server changes

- Schema `sidecarUrl: z.string().min(1).max(2000).nullable()` (`:303`); `DEFAULT_USER_SETTINGS.sidecarUrl = null` (`:490`).
- `USER_SETTINGS_SCHEMA_VERSION = 2`; `toDiskShape`; `migrateSidecarUrlChoice`; the comment at `:381-386` says version 2 and what it means.
- `getResolvedSidecarUrl` step 1 becomes "`typeof c?.sidecarUrl === 'string'`" (`:1699-1703`); the comment block at `:1685-1698` and the header at `:1646-1655` are rewritten (the header cites `openapi.yaml:4539`, which is no longer the `sidecarUrl` description; that is at `openapi.yaml:6437-6447`).
- Removed, because this change orphans them: `explicitlySetKeys` (`:551-554`), `ReadOutcome.explicitKeys` and its assignment (`:1178`, `:1189`), the `explicitKeys` half of `deriveSettingsFromRaw` (`:1210-1211`, `:1215`) and of its callers (`:1326`, `:1346`, `:1369`, `:1388`, `:1410`), the adds in `writeUserSettings` (`:1565-1568`) and `mutateUserSettings` (`:1986`), `wasKeyExplicitlySet` (`:1462-1468`), `_setExplicitlySetKeysForTest` (`:2199-2202`), and the resets at `:1310`, `:1444`, `:1449`, `:2170`, `:2196`. The only users are `user-settings.ts` and `user-settings.test.ts` (`git grep -l "wasKeyExplicitlySet\|explicitlySetKeys\|_setExplicitlySetKeysForTest" -- server/src scripts`).
- `writeUpgradeMeta`'s patch type loses `schemaVersion` (`:2071`).
- `envDerived` adds `resolvedSidecarUrl: getResolvedSidecarUrl()` (`server/src/routes/user-settings.ts:101-133`).
- No config-registry change: `sidecarUrl` is not a registry knob (the only URL knob is `analyzer.ollama.url`, `server/src/config/registry.ts:1099`).
- Every consumer goes through the resolver and needs no change: `git grep -n "getResolvedSidecarUrl()" -- server/src` lists 29 call sites outside `user-settings.ts` and its tests, all of which use the returned string. No server code outside `user-settings.ts` reads the stored field (the `.sidecarUrl` hits elsewhere are function options, e.g. `server/src/tts/embed-client.ts:65`).

## Frontend behaviour

- **Field when `null`:** the input is empty. Its hint text (the input's `placeholder`) is `resolvedSidecarUrl`. Today it is the hard-coded `http://localhost:9000` (`src/components/model-settings-form.tsx:460`), which is wrong in a worktree. The resolved URL is never put in the input's value: the form sends `sidecarUrl` on every save (`:261`), so a prefilled value would turn any unrelated save into a choice.
- **Field when a string:** shows the stored URL, as today.
- **Sublabel** (replaces `:454`): "Voice engine endpoint used to generate speech. Leave blank to use the voice engine bundled with this app. Only fill this in if you're pointing at a different voice engine." No `LOCAL_TTS_PORT`, no "this checkout", no "shown below" (the N37 test at `src/components/model-settings-form.test.tsx:276-283` stays).
- **Clearing back to "not chosen":** empty the field and Save. The form sends `sidecarUrl: null` when the trimmed text is empty, otherwise the text.
- **Dirty check** (`:225`): compares `(text.trim() || null)` with `account.sidecarUrl`.
- **Validation** (`:218`): unchanged; blank is now a real, valid state instead of an in-progress one. The comment at `:212-217` is rewritten.
- **Defaults and mock:** `FRONTEND_ACCOUNT_DEFAULTS.sidecarUrl = null` (`src/lib/account-defaults.ts:55`); `MOCK_USER_SETTINGS` gains `resolvedSidecarUrl: 'http://127.0.0.1:9000'` (`src/lib/api.ts:7605-7611`); the mock PUT already passes `null` through (`:8241-8265` filters only `undefined`).
- **Slice:** `setSidecarUrl`'s payload type becomes `string | null` (`src/store/account-slice.ts:195-196`).
- **Responsive / touch:** one text input and its sublabel; no layout, target-size or hover change.

## `ollamaUrl` and the other settings

Test applied to each setting: does "nobody chose" resolve differently from "the user chose the factory value"? Only then is there a hole.

| Setting | Finding | In this plan? |
|---|---|---|
| `ollamaUrl` | **No hole today.** #3141 step 2 removed it from the stored document: the read-time migration moves a saved non-default value to `configOverrides['analyzer.ollama.url']` and deletes the field (`user-settings.ts:175-231`), `PUT` rejects the key with a 400 (`server/src/routes/user-settings.ts:58-63`, `:174-182`), and `GET` returns the resolver's value (`:120`; `server/src/config/ollama-resolved.ts:23`). `configOverrides` is a sparse map, so an absent key is "not chosen" and a key holding the default URL is a stored choice. | Left alone. |
| `defaultTtsModelKey` | Had the hole (Qwen-when-installed vs a deliberate Kokoro). Closed by `defaultTtsModelKeyExplicit` (`:296-302`, latch at `:1552-1558`, read at `:1895-1905`). | Left alone. It works and is tested; the "no provenance field" ruling is about `sidecarUrl`. |
| `defaultAnalysisModel` | **Same class, open.** `getResolvedOllamaModel` prefers the cached `defaultAnalysisModel` when it looks like an Ollama tag (`server/src/config/ollama-resolved.ts:42-46`). Once the cache is warm that field always holds at least the factory `'qwen3.5:4b'` (`user-settings.ts:477`, `:1214`), so `OLLAMA_MODEL` and the `analyzer.ollama.model` override look unreachable in a running server. Read from code, not run. | Not in this plan (decision 7). Issue owed. |
| `LOCAL_TTS_URL` (env) | Same inference for an env var: a default-valued `LOCAL_TTS_URL` is treated as unset (`:1721-1724`). | Left alone. A `.env` line cannot be migrated, and `server/.env.example:369-378` documents the rule. |
| `workspaceDirOverride`, `exportSyncFolder`, `geminiApiKey` | Already nullable. | No change. |
| `autoStartSidecar`, `dualModelEnabled`, `generationWorkers`, `backup*`, `defaultThemePreference`, `coverPickerDefaultTab`, `minorCastMinLines`, `analysisEngine`, `allowCloudFallback`, `displayName` | No hole: each resolves as `saved ?? default` (e.g. `:1772`, `:1817`), so the factory value and "not chosen" behave the same. | No change. |

## Benefit / Rationale

- **User:** someone who deliberately points Castwright at `http://localhost:9000` gets that, in every checkout. Someone who never touched the field gets the bundled voice engine on whatever port their checkout runs it, and the field shows which address that is.
- **Technical:** the resolver stops inferring intent from a value. The explicit-keys bookkeeping, which no test pinned, is deleted.
- **Architectural:** one function owns the on-disk shape of user settings, and the file's `schemaVersion` starts doing a job. The next change to the file's meaning has a version to key on.

## Architectural impact

- **New seams:** `toDiskShape` (the single disk boundary for the six writers); `migrateSidecarUrlChoice`; `USER_SETTINGS_SCHEMA_VERSION`; response field `resolvedSidecarUrl`.
- **Invariants preserved:** OpenAPI stays the type source (`src/lib/api-types.ts` is regenerated, never hand-edited); the read path's I1-I4 (`user-settings.ts:1104`, `:1184`, `:1228`, `:1261`) are untouched, since the migration is pure and reuses the existing write-back; srv-21 stays at the resolver.
- **Migration:** above. Lazy, on first read, one rewrite for a file that holds the factory URL.
- **Reversibility:** rolling back to the previous build is safe for the file (Rule 1). What is lost on a roll-back-then-forward is in "The older-build case".

## Invariants to preserve

1. `sidecarUrl: null` never reaches disk; the six writers all write through `toDiskShape`.
2. Every write by this build carries `schemaVersion >= 2`, and no write lowers it.
3. The resolved URL never appears as the input's value while `sidecarUrl` is `null`.
4. `getResolvedSidecarUrl` never compares the stored URL with the factory default.
5. `normalizeSidecarUrlForCompare` is used only by the migration and by the `LOCAL_TTS_URL` step.
6. A non-private stored URL is never returned by the resolver (srv-21, `:1705-1715`).
7. The migration returns its input unchanged when `schemaVersion >= 2`.

## Task breakdown

One branch, one PR: `fix/server-2639-nullable-sidecar-url`, title `fix(server,frontend): make sidecarUrl nullable so "not chosen" is expressible (#2639)`, body `Closes #2639`. Multi-scope, so review depth is `high`.

Each task is one commit: one change, its tests, and its mutation check (apply the mutation, see the named test go red, restore it, see green; the commit holds only the restored code). Tasks run in this order; each leaves `npm run typecheck` green.

**Rules for every task**

- Tests never touch the real `~/.castwright/user-settings.json`. Server suites run under `server/src/test-setup.ts:16-19`, which points `USER_SETTINGS_FILE` at a temp file before any module loads; tests use `USER_SETTINGS_PATH` from the module and never build a home-directory path. Any manual server start in this work sets `USER_SETTINGS_FILE` to a scratch file first.
- No test uses the removed draft marker key. `git grep sidecarUrlChoiceRecorded -- server src e2e scripts openapi.yaml` returns nothing at every commit.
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
  - `npm --prefix server run test -- src/workspace/user-settings` (all five existing files plus the guard) passes with no existing test edited.
- **NOT in scope:** any change to what is written; `sidecarUrl`; `schemaVersion`.

### Task 2. Nullable storage, `schemaVersion: 2`, the migration, and the resolver

*Benefit (user / technical):* both halves of the issue's acceptance: an unrelated settings write no longer looks like a choice, and a deliberate factory-URL choice is honoured.

- **What:**
  - schema nullable (`:303`), default `null` (`:490`);
  - `USER_SETTINGS_SCHEMA_VERSION = 2`; `toDiskShape` drops a `null` `sidecarUrl`, stamps `schemaVersion` with `max`, and always returns a new object;
  - `migrateSidecarUrlChoice` added to the chain at `:1212`;
  - resolver step 1 becomes `typeof c?.sidecarUrl === 'string'` (`:1699-1703`); comments at `:1646-1655` and `:1685-1698` rewritten;
  - `writeUpgradeMeta` patch type loses `schemaVersion` (`:2071`); comment at `:381-386` updated.
  - `wasKeyExplicitlySet` is no longer called by the resolver but is left in place; Task 3 deletes it.
- **Files:** `server/src/workspace/user-settings.ts` (lines above); `server/src/workspace/user-settings.test.ts`; `server/src/routes/user-settings.test.ts`.
- **Tests,** in `server/src/workspace/user-settings.test.ts`, in the `getResolvedSidecarUrl` block (`:1039-1318`) unless stated:
  - **A1 (issue acceptance 1), table-driven over the six writers.** Start with no file. Call the writer (`writeSetupCompletedAt`, `writeTourCompletedAt`, `writeGeminiApiKey`, `writeUpgradeMeta`, `mutateUserSettings` with an endpoint patch, `writeUserSettings({ displayName })`). Assert the raw file has no own `sidecarUrl` key and has `schemaVersion: 2`. Reset the cache, set `LOCAL_TTS_PORT=9110`, read, assert `getCachedUserSettings().sidecarUrl === null` and `getResolvedSidecarUrl() === 'http://127.0.0.1:9110'`.
    Mutations, each alone: restore the string default at `:490`; remove the null-drop from `toDiskShape`.
  - **A2, legacy files.** For each row of "What each existing file becomes": write the bytes with no `schemaVersion`, read, assert the settings value, the raw file afterwards (rewritten rows hold `schemaVersion: 2` and no `sidecarUrl`; the others are byte-identical), and that a second read does not rewrite the file. Include one row with `schemaVersion: 1` and the factory URL (migrates).
    Mutations: compare with `===` instead of `normalizeSidecarUrlForCompare` (the `127.0.0.1` and trailing-slash rows go red); drop every `sidecarUrl` (the non-default row goes red).
  - **A3, the older-build rewrite is read as a choice (decision 1, no self-heal).** Write `{ sidecarUrl: 'http://localhost:9000', schemaVersion: 2, setupCompletedAt: … }`, the shape an older build leaves. Set `LOCAL_TTS_PORT=9110`, read. Assert `getResolvedSidecarUrl() === 'http://localhost:9000'` and the file is byte-identical. The test's name and comment say this is the accepted cost, so nobody "fixes" it by accident.
    Mutation: make the migration ignore `schemaVersion`.
  - **A4, never `null` on disk.** `writeUserSettings({ sidecarUrl: null })` over a file that held a custom URL: the raw file has no `sidecarUrl` key; the returned value is `null`.
  - **A5 (issue acceptance 2), through the real writer and a real re-read.** `writeUserSettings({ sidecarUrl: 'http://localhost:9000' })`; reset the cache; set `LOCAL_TTS_PORT=9110`; `readUserSettings()`; assert `getResolvedSidecarUrl() === 'http://localhost:9000'` and the file still holds the URL. It must go through disk: a cache-seeded version would not exercise the stamp.
    Mutations, each alone: put the "differs from default" conjunct back in the resolver; stop `toDiskShape` stamping `schemaVersion`.
  - **A6, both halves in one file state.** After A5's write, call `writeSetupCompletedAt`; reset; read; the chosen URL is still returned. Then `writeUserSettings({ sidecarUrl: null })`; reset; read; `http://127.0.0.1:9110`.
  - **A7, the stamp is never lowered.** A file with `schemaVersion: 3`; any writer; the raw file still holds `3`.
    Mutation: replace the `max` with a plain assignment of `2`.
  - **Existing tests rewritten:** the three "N21 … sidecarUrl setting is still a non-choice" tests (`:1144`, `:1152`, `:1173`), "B3 regression" (`:1182-1194`) and "N2" (`:1196-1208`) describe the interim; they are replaced by A2 plus one cache-seeded test that a stored `http://127.0.0.1:9000` is honoured verbatim. "B3 regression (live path)" (`:1214-1239`) keeps its assertion and its fixture now spells the factory URL literally (it used `DEFAULT_USER_SETTINGS.sidecarUrl`, which becomes `null`). The `LOCAL_TTS_URL` tests (`:1104-1142`, `:1165`) stay, seeded with the default `null`. The test title at `:1092` drops its stale `openapi.yaml:4539` reference. `_setExplicitlySetKeysForTest` calls in this block become no-ops for the resolver; they are deleted in Task 3, not here.
  - The fs-1 block (`:943-986`) gains: `writeUpgradeMeta({ showWhatsNew: true })` on no file leaves `schemaVersion: 2` on disk.
  - `primeUserSettingsCacheReadOnly` parity (`:2121-2162`) gains a fixture `{ sidecarUrl: 'http://localhost:9000' }` showing `sidecarUrl === null`.
  - `server/src/routes/user-settings.test.ts`: `:96` and `:148` expect `null`; new cases `PUT { sidecarUrl: null }` → 200 with `sidecarUrl: null`; `PUT { sidecarUrl: '' }` → 400 and the file unchanged.
- **Acceptance:**
  - `npm --prefix server run test -- src/workspace/user-settings src/routes/user-settings.test.ts` passes.
  - `npm run test:server` passes once at this commit. Reason: 41 server test files seed the settings cache, and tests that compare the raw settings file after a write now see `schemaVersion: 2` and no `sidecarUrl` key.
  - `npm run typecheck` passes.
  - Each listed mutation was applied and its test went red.
- **NOT in scope:** `openapi.yaml`, `api-types.ts` and any frontend file (Task 4); deleting the explicit-keys code (Task 3); `resolvedSidecarUrl` (Task 4).

### Task 3. Delete the explicit-keys mechanism (refactor)

*Benefit (technical):* removes bookkeeping that no production path reads after Task 2.

- **What:** remove everything listed under "Server changes → Removed".
- **Files:** `server/src/workspace/user-settings.ts` (`:551-554`, `:1178`, `:1189`, `:1203-1215`, `:1310`, `:1326`, `:1346`, `:1369`, `:1386-1388`, `:1410`, `:1444`, `:1449`, `:1462-1468`, `:1565-1568`, `:1986`, `:2170`, `:2196`, `:2199-2202`); `server/src/workspace/user-settings.test.ts` (import at `:33`; calls at `:1077`, `:1097`, `:1272`, `:1294`, `:1308`; the parity test at `:2165-2186` drops its explicit-keys comparison and keeps the settings comparison).
- **Test:** no new test; this is deletion. The parity test still proves `primeUserSettingsCacheReadOnly` and `readUserSettings` agree on settings.
- **Mutation check:** not applicable to a deletion; the check is the grep below plus green suites.
- **Acceptance:**
  - `git grep -n "wasKeyExplicitlySet\|explicitlySetKeys\|explicitKeys\|_setExplicitlySetKeysForTest" -- server/src scripts` returns nothing.
  - `npm --prefix server run test -- src/workspace/user-settings src/routes/user-settings.test.ts` passes.
  - `npm run typecheck` passes.
- **NOT in scope:** any behaviour change; `defaultTtsModelKeyExplicit`.

### Task 4. The wire contract: nullable `sidecarUrl` and `resolvedSidecarUrl`

*Benefit (user):* the UI can say which address "blank" means, correctly in a worktree, and the published contract matches the server.

- **What:**
  - `openapi.yaml`: `UserSettings.sidecarUrl` (`:6437-6447`) gets `nullable: true` and a description rewritten to the new contract; new `resolvedSidecarUrl` (string, `readOnly`, added to `required` at `:6374-6384`); `UserSettingsPatch.sidecarUrl` (`:6898`) gets `nullable: true`. Run `npm run openapi:types`; commit `src/lib/api-types.ts`.
  - Server: `envDerived` returns `resolvedSidecarUrl` (`server/src/routes/user-settings.ts:101-133`, type at `:65-70`); `'resolvedSidecarUrl'` added to `FORBIDDEN_KEYS` (`user-settings.ts:1578-1610`).
  - Frontend, only what `npm run typecheck` needs: `FRONTEND_ACCOUNT_DEFAULTS.sidecarUrl = null` (`src/lib/account-defaults.ts:55`); slice payload type (`src/store/account-slice.ts:195`); mock `resolvedSidecarUrl` (`src/lib/api.ts:7605-7611`); the form holds `account.sidecarUrl ?? ''` (`src/components/model-settings-form.tsx:152`, `:182`) and sends `text.trim() || null` (`:261`).
- **Files:** as above, plus `server/src/routes/user-settings.test.ts`.
- **Tests,** `server/src/routes/user-settings.test.ts`: with `LOCAL_TTS_PORT=9110` and no choice, `GET` returns `sidecarUrl: null` and `resolvedSidecarUrl: 'http://127.0.0.1:9110'`; after `PUT { sidecarUrl: 'http://localhost:9000' }` both are `http://localhost:9000`; `PUT { resolvedSidecarUrl: 'http://x' }` answers 200 and the raw file has no such key.
- **Mutation that must turn it red:** return a constant from `envDerived` instead of calling the resolver.
- **Acceptance:**
  - `npm --prefix server run test -- src/routes/user-settings.test.ts` passes.
  - `npm run openapi:types` leaves `git status` clean (the committed `api-types.ts` is the generated one).
  - `npm run typecheck` passes.
  - `npm test -- src/components/model-settings-form.test.tsx src/views/model-manager.test.tsx src/store/account-slice.test.ts` passes.
- **NOT in scope:** the hint text, sublabel, dirty check and e2e (Task 5); the `PUT` operation's prose at `openapi.yaml:61-69` unless it becomes false.

### Task 5. The Voice engine URL field

*Benefit (user):* blank is a real, explained state, and a user can return to it.

- **What:** hint text from `account.resolvedSidecarUrl` (`:460`); new sublabel (`:454`); dirty check compares `(text.trim() || null)` with `account.sidecarUrl` (`:225`); comment at `:212-217` rewritten.
- **Files:** `src/components/model-settings-form.tsx`; `src/components/model-settings-form.test.tsx`; one Playwright spec.
- **Tests,** `src/components/model-settings-form.test.tsx`:
  - with `sidecarUrl: null` the input value is `''` and the placeholder is the resolved URL;
  - changing another field and saving sends `sidecarUrl: null`, never the resolved URL (mutation: prefill the input with `resolvedSidecarUrl`);
  - clearing a stored URL makes the form dirty and saving sends `null` (mutation: send the raw text);
  - typing a URL sends that string;
  - the N22 and N43 tests at `:250-267` are inverted: the sublabel says "Leave blank to use" and no longer says "do not leave it blank". N37 (`:276-283`) is unchanged.
- **e2e:** one new case in `e2e/model-manager-dual-model.spec.ts`, which already opens `/#/models`, changes a field in this form and saves (`:48-52`): type a URL into `account-sidecar-url`, Save, clear it, Save, assert no `sidecar-url-invalid` element and that the field is empty with the mock's resolved URL as its placeholder. Mock mode keeps settings in memory, so the case does not reload. No existing spec touches the field (`git grep account-sidecar-url -- e2e` finds only `e2e/marketing/scenes.ts:547-548`, which waits on the test id; the id is kept).
- **Acceptance:**
  - `npm test -- src/components/model-settings-form.test.tsx src/views/model-manager.test.tsx` passes.
  - `npx playwright test e2e/model-manager-dual-model.spec.ts --project=chromium` passes.
  - Each listed mutation was applied and its test went red.
- **NOT in scope:** a clear button; any note about ports (decision 5); layout or style changes; `e2e/responsive/coverage.spec.ts` (no new view).

### Task 6. Docs and release notes

*Benefit (user / technical):* the documented precedence matches the code.

- **What:**
  - `server/.env.example:404-410`: precedence item 1 becomes "user settings `sidecarUrl`, when set (a blank field in the UI means not set)"; item 3 says `http://127.0.0.1:<port>` (it says `localhost` at `:409`, which has been wrong since `user-settings.ts:1741-1752`).
  - `docs/release-notes-next.md` and `RELEASE_NOTES.md` (text below).
  - This plan: Ship notes when it ships; `docs/features/INDEX.md` entry updated to match.
- **Files:** the four above.
- **Acceptance:** `git grep -n "only if explicitly set in the file" -- server/.env.example` returns nothing; both release-notes files hold the new entries; `npm run verify:fast:branch` passes on the finished branch.
- **NOT in scope:** `docs/testing/onbox-acceptance-register.md` and its live view (no row is owed, see below); CLAUDE.md.

## Test plan

### Automated coverage

- Vitest server `server/src/workspace/user-settings.test.ts`: A1-A7.
- Vitest server `server/src/workspace/user-settings.disk-shape.guard.test.ts`: every writer writes through `toDiskShape`.
- Vitest server `server/src/routes/user-settings.test.ts`: `null` round-trip, 400 on empty string, `resolvedSidecarUrl`, forbidden key.
- Vitest frontend `src/components/model-settings-form.test.tsx`: field, hint text, save payloads, sublabel.
- Playwright: one case, Task 5.
- Not covered by any automated test: a real older build reading or writing a version-2 file. A3 pins what this build does with the file an older build leaves; the older build's own behaviour is argued from its code (`:303`, `:387`, `:1214-1215`, `:1544`) and checked once by hand, step 6 below.

### Manual acceptance walkthrough

Real backend (`npm run dev`) in a worktree whose `server/.env` sets `LOCAL_TTS_PORT=9010`, with `USER_SETTINGS_FILE` pointed at a scratch file so the shared per-user file is not touched. Run in the PR; results go in the PR body.

1. Start with the scratch file holding `{"sidecarUrl":"http://localhost:9000","setupCompletedAt":"2026-01-01T00:00:00.000Z"}`. Open Model Manager → Server configuration. The Voice engine URL field is blank; its hint text reads `http://127.0.0.1:9010`. The file now has no `sidecarUrl` key and has `"schemaVersion": 2`.
2. Change "Generation workers", Save. The file still has no `sidecarUrl` key.
3. Type `http://localhost:9000`, Save. `GET /api/user/settings` returns `resolvedSidecarUrl: "http://localhost:9000"`. The file holds that string.
4. Restart the server. The field still shows `http://localhost:9000`.
5. Clear the field, Save. The hint text is back; the file has no `sidecarUrl` key; `resolvedSidecarUrl` is `http://127.0.0.1:9010`.
6. Older build. Stop the server. Start a server from a checkout of `main` before this change, with the same `USER_SETTINGS_FILE`. It starts and `GET /api/user/settings` answers 200 with `sidecarUrl: "http://localhost:9000"` (the file parsed). Save anything in its Model Manager. The file now holds `"sidecarUrl": "http://localhost:9000"` and `"schemaVersion": 2`. Start the new build again: the field shows `http://localhost:9000` as a value and `resolvedSidecarUrl` is `http://localhost:9000`. This is the accepted no-self-heal behaviour. Clear the field and Save to end.

### On-box acceptance

None owed, and no task adds a register row. The issue states the acceptance is provable without hardware, and every behaviour here is a function of a settings file and two env vars: no GPU, no live sidecar, no analyzer, no book. Step 6 needs a second checkout, not hardware, and is run in the PR.

## Release notes

`docs/release-notes-next.md` (technical):

> - **`sidecarUrl` is now nullable; "not chosen" is no longer inferred** (#2639, PR #NNNN). `GET /api/user/settings` returns `sidecarUrl: null` until the user sets a voice engine URL, plus a read-only `resolvedSidecarUrl`. `PUT` accepts `null` to clear it; an empty string is a 400. A stored URL is honoured as written, including `http://localhost:9000`, which the interim from #2635 ignored. The settings file's `schemaVersion` is now `2`. A file without it is migrated on first read: a stored factory-default URL (any spelling) becomes "not chosen"; any other URL is kept. If you had deliberately set the factory-default URL, set it again once. `null` is never written to the file, so older builds sharing it keep reading it. Known limit: if an older build writes the shared file, it puts `http://localhost:9000` back with `schemaVersion: 2` intact and this build reads that as a chosen URL (a worktree then talks to port 9000 instead of its own `LOCAL_TTS_PORT`); clear the Voice engine URL field and save to undo it.

`RELEASE_NOTES.md` (user-facing):

> - **The Voice engine URL can now be left blank.** Blank means Castwright uses its own bundled voice engine, and the field shows which address that is. If you type an address, Castwright uses exactly that one. If you had typed the standard address (`http://localhost:9000`) yourself before this update, enter it once more.

## Out of scope

- Any message, log line or UI note when the chosen URL's port differs from this checkout's own sidecar (decision 5), and whether the server should spawn its own sidecar in that case. Today's behaviour is documented at `server/.env.example:379-387`.
- Detecting or healing an older build's rewrite of the file (decision 1).
- `defaultAnalysisModel` shadowing `OLLAMA_MODEL` (decision 7).
- The default-valued `LOCAL_TTS_URL` inference.
- Moving `sidecarUrl` into the config registry.
- Per-checkout voice engine URLs. The setting stays per user.
- Retrofitting `defaultTtsModelKeyExplicit` to the nullable pattern.
- Adding `schemaVersion` to the OpenAPI `UserSettings` schema. It is already returned when a file holds it and stays undocumented.
- A whitespace-only `PUT` value. It passes `min(1)` today, is stored, and is ignored by srv-21 with the warning; unchanged.

## Findings made in passing

- **`defaultAnalysisModel` / `OLLAMA_MODEL` (owed: its own issue, not yet filed).** See the settings table. The decision owed is whether the Account model should beat the env var and the Advanced Settings override.
- `server/.env.example:409` says the derived URL is `http://localhost:<port>`; the code returns `http://127.0.0.1:<port>` (`user-settings.ts:1752`). Stale doc line; fixed in Task 6, which rewrites that block.
- `user-settings.ts:1647` and the test title at `user-settings.test.ts:1092` cite `openapi.yaml:4539` for the `sidecarUrl` description; it is at `:6437`. Both lines are rewritten in Task 2.
- `setSidecarUrl` in `src/store/account-slice.ts:195-196` has no caller in `src/` outside the slice (the form uses local state, `model-settings-form.tsx:152`). Possibly dead; the implementer confirms against tests and reports it rather than deleting it on sight.
- `writeUpgradeMeta`'s `schemaVersion` patch member (`user-settings.ts:2071`) has no caller. Removed in Task 2, where it becomes a hazard.

## Not verified

Re-checked against `a773c610` on 2026-12-04. Nothing in this plan was run; all of it is read from code.

1. **The older build's behaviour.** That it parses a version-2 file, carries `schemaVersion: 2` through its writes, and re-materialises the factory URL is read from `:303`, `:387`, `:1214` and `:1544` on current `main`. It was not run, and releases older than current `main` were not read. Manual step 6 checks it once for current `main`.
2. **The reading of decision 2 for non-private URLs.** The owner's words were "every saved value the interim fix ignores today"; this plan migrates the default-valued spellings and keeps a stored non-private URL (still ignored, with its warning). If the owner meant non-private values too, the migration gains one branch and A2 one row.
3. That zod's `.nullable()` on the field composes with `patchSchema = userSettingsSchema.partial()` (`:1470`) so `null` in a PUT survives to `validatedRecord`. Expected; Task 2's route test proves it.
4. How many existing server tests compare the raw settings file or a whole `GET` body exactly, and so need `schemaVersion: 2` or the missing `sidecarUrl` key added. Not counted. Task 2 runs the full server suite for this reason.
5. That no reader outside `server/src` and `src/` parses `sidecarUrl` or `schemaVersion` from the settings file or the settings API. `git grep` found none in `scripts/`, `apps/` or `e2e/` beyond the test id; the Android companion was checked by grep only (its `schemaVersion` hits are the sync manifest's).
6. That `e2e/model-manager-dual-model.spec.ts` can reach and save the field without further mock setup. Read from its first 95 lines only.
7. That exposing `resolvedSidecarUrl` to LAN clients is no new disclosure. `GET /api/sidecar/catalog-audit` already returns the resolved URL as `sidecarUrl` in its 503 body (`server/src/routes/sidecar-health.ts:856-862`); the two routes' device-scope rules were not compared.
8. The `defaultAnalysisModel` finding: read from two files, not reproduced.
9. Which releases predate fs-1 and so drop `schemaVersion` on write.
10. Whether numbers 297 and 298 are claimed by open plan PRs. No `299-*.md` exists on `origin/main` at `a773c610`.
11. Line numbers are from `a773c610`; `user-settings.ts` changes often. The implementer re-anchors by symbol name where a line has moved.

## Ship notes

(Filled in when status flips to `stable`.)

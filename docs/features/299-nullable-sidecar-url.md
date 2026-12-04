---
status: draft
shipped: null
owner: null
---

# Nullable `sidecarUrl`: "not chosen" becomes a value the setting can hold (#2639)

> Status: draft (design of record for #2639; no code yet)
> Key files: `server/src/workspace/user-settings.ts`, `server/src/routes/user-settings.ts`, `openapi.yaml`, `src/lib/api-types.ts` (generated), `src/components/model-settings-form.tsx`, `src/lib/account-defaults.ts`, `src/lib/api.ts` (mock), `server/.env.example`
> URL surface: Admin → Model Manager → Server configuration → "Voice engine URL"
> OpenAPI ops: `GET /api/user/settings`, `PUT /api/user/settings`

Issue: #2639. Follows #2632 / PR #2635 (per-worktree `LOCAL_TTS_PORT`).

**Owner decision (2026-12-04), binding.** `sidecarUrl` becomes nullable. Absent or `null` means "not chosen". No provenance field (`sidecarUrlSource`) is added. This plan also checks `ollamaUrl` and every other setting whose factory value is also a real choice.

All `file:line` citations below are against `origin/main` at `8d6cd98d`.

## The problem, in the code

- `sidecarUrl` is a required non-empty string: `sidecarUrl: z.string().min(1).max(2000)` (`server/src/workspace/user-settings.ts:303`). Its factory value is `'http://localhost:9000'` (`:490`).
- Every read fills missing keys from the defaults before parsing: `userSettingsSchema.safeParse({ ...DEFAULT_USER_SETTINGS, ...loaded })` (`:1214`). So the in-memory settings always hold a URL string.
- Every writer persists the whole merged object, so the first write of any kind puts the factory URL on disk:
  - `writeUserSettings` (`:1526-1573`; `merged = { ...current }` at `:1544`, written at `:1559-1561`)
  - `writeGeminiApiKey` (`:1943-1958`)
  - `mutateUserSettings` (`:1966-1991`), used by the analyzer endpoint routes and `writeAnalyzerCapabilityRecord` (`:2000-2013`)
  - `writeUpgradeMeta` (`:2068-2086`)
  - `writeSetupCompletedAt` (`:2099-2113`)
  - `writeTourCompletedAt` (`:2123-2137`)
- The interim from PR #2635 is an inference: the resolver uses the stored URL only when the key was in the file AND the value differs from the factory default (`getResolvedSidecarUrl`, `:1699-1703`), with the key set tracked in `explicitlySetKeys` (`:554`, filled at `:1211`, read through `wasKeyExplicitlySet`, `:1466-1468`). Its own comment says the deliberate-default user "remains mis-served on this head, tracked at #2639" (`:1690-1693`), and that the key check is not load-bearing (`:1694-1698`). The issue's review comment confirms it: dropping the key conjunct turns 0 of 12 tests red.
- The frontend sends `sidecarUrl` on every Model Manager save, changed or not (`src/components/model-settings-form.tsx:261`), and tells the user never to leave it blank (`:454`).

## The new contract

1. **Type.** `sidecarUrl: string | null`, in the stored settings, in `UserSettings` (still listed under `required`, now `nullable: true`) and in `UserSettingsPatch` (`nullable: true`).
2. **Meaning.** `null` means nobody chose a voice engine URL. A string means the user chose that exact URL, including when it is `http://localhost:9000`.
3. **Effective URL** (`getResolvedSidecarUrl`). Precedence, highest first:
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

4. **New read-only response field `resolvedSidecarUrl: string`** on `GET`/`PUT /api/user/settings`: the value of `getResolvedSidecarUrl()` for the server that answered. It is what the UI shows while `sidecarUrl` is `null`. It mirrors `resolvedTtsModelKey` (`server/src/routes/user-settings.ts:116`). It is never stored and never accepted by `PUT` (added to `FORBIDDEN_KEYS`, `user-settings.ts:1578-1610`).
5. **PUT.** `{ "sidecarUrl": null }` clears the choice. A string is stored verbatim. An empty string stays a 400 (`min(1)` is kept). Omitting the key leaves the stored value alone (`sentKeys` merge, `:1540-1547`).
6. **What does not change.** The server still spawns and supervises its own sidecar on `LOCAL_TTS_PORT` whatever URL is chosen (`server/src/tts/spawn-sidecar.ts:118-120`; documented at `server/.env.example:369-377`). The settings file is one per user, shared by every checkout (`user-settings.ts:1-3`), so a chosen URL applies to every worktree. Both are true today for any non-default URL; this plan only adds the default-valued URL to the set of URLs that can be chosen.

## On-disk shape

**Rule 1: `sidecarUrl: null` is never written. "Not chosen" is stored as the key being absent.**

Why: the settings file is shared with servers running older code (sibling worktrees on older branches, a rolled-back install). Their schema is the non-nullable string at `:303`. They would read `null`, fail the whole-object parse at `:1214`, fall back to `DEFAULT_USER_SETTINGS` for every setting (`:1215`), and their next write would persist those defaults over the user's file, including the saved Gemini key. An absent key is read by old code as the factory URL, which is what it does today.

A build with this change reads both an absent key and an explicit `null` as `null`.

**Rule 2: one function decides what goes on disk.** All six writers already pass their merged object through `withUnarchivedEntries` (`:1046-1063`; call sites `:1559`, `:1948`, `:1980`, `:2076`, `:2103`, `:2128`). It becomes `toDiskShape(merged)`, which does what `withUnarchivedEntries` does today and also:

- deletes `sidecarUrl` from the written object when it is `null`;
- sets the marker `sidecarUrlChoiceRecorded: true` (see "Migration").

No writer handles `sidecarUrl` or the marker itself. The whole-object persist stops re-materialising the default because the default is now `null` and `null` is dropped at the one disk boundary. `stampCacheAfterWrite(written)` (`:1515-1521`) keeps working because it measures the same object that was written.

Two other sites write the file without going through a writer: the stranded-backup write-back (`:1275`, writes the recovered bytes unchanged) and the migration write-back (`:1390`, writes the migration's output). Both write raw file content, not merged settings. The first is left as is (the next read migrates it). The second writes the migration's output, which already follows both rules.

## Migration of existing files

A new pure step, `migrateSidecarUrlChoice(raw)`, runs with the three existing read-time migrations in `deriveSettingsFromRaw` (`:1212`), before the default merge. It is raw-in, raw-out, never throws, and returns the same object when it has nothing to do, like its siblings (`:76-102`, `:133-155`, `:175-231`).

- **Marker present** (`raw.sidecarUrlChoiceRecorded === true`): return `raw` unchanged. Whatever `sidecarUrl` holds is a choice, the factory URL included.
- **Marker absent** (every file written before this change, and every file an older build has rewritten since):
  - `sidecarUrl` is a string equal to the factory default under `normalizeSidecarUrlForCompare` (`:1675-1680`: trailing slashes, case, `127.0.0.1` for `localhost`): delete the key.
  - any other value: keep it.
  - set the marker.

Because the output differs from the input, the existing write-back at `:1389-1395` rewrites the file once (rotating one `.bak.N`), and the migration does not fire again. `primeUserSettingsCacheReadOnly` (`:1433-1450`) shares `deriveSettingsFromRaw`, so it sees the migrated settings and still writes nothing.

**What each existing file becomes**

| File before | After |
|---|---|
| no `sidecarUrl` key | not chosen |
| factory URL, put there by an unrelated writer | not chosen |
| factory URL in another spelling (`http://127.0.0.1:9000`, `http://LOCALHOST:9000/`) | not chosen |
| a different URL the user chose | kept, still chosen |
| a non-private URL | kept; still ignored at resolve time with the srv-21 warning |

The set that becomes "not chosen" is exactly the set the interim already ignores (`:1699-1703`), so the migration changes no one's effective URL on the day it runs.

**What cannot be recovered.** A user who deliberately typed the factory URL before this change has a file that is byte-identical to one where an unrelated writer put it there. That user becomes "not chosen". In a primary checkout they keep reaching port 9000 (as `127.0.0.1`, which is what they get today). To have the choice honoured in a worktree with `LOCAL_TTS_PORT` set, or over a non-default `LOCAL_TTS_URL`, they enter the URL again once and save. The release note says so.

**Why a marker is needed, and why it is not a provenance field.** The two acceptance criteria together need one bit: "an existing file's factory URL is not a choice" and "a factory URL saved after this change is a choice" describe the same bytes in `sidecarUrl`. Something must separate files written before the change from files written after it. The marker is that bit. It differs from the rejected `sidecarUrlSource`:

- it describes the file, not who set the value;
- no writer sets it or keeps it correct; `toDiskShape` writes it and the migration reads it, both on the raw file;
- it is not in `userSettingsSchema`, not in `UserSettings`, not in the API.

**Why a new key and not `schemaVersion: 2`.** `schemaVersion` exists (`:387`) and nothing writes it today (`writeUpgradeMeta` accepts it at `:2068-2072`; its only caller passes `showWhatsNew`, `server/src/routes/info.ts:178`). But older builds know that key and carry it through every write. An older build sharing the file would rewrite it with the factory URL back in place and `schemaVersion: 2` intact, and the new build would then read the factory URL as a choice: the #2632 failure (spawn on one port, talk to another) returns for every worktree. A key older builds do not know is dropped by their parse (`userSettingsSchema` is a plain `z.object`, `:281`), so each old-build write removes the marker and the next new-build read migrates again. The cost is in the safe direction: a deliberate factory-URL choice is lost when an older build writes the file, and the user is back to "not chosen". Non-default choices survive in both directions. This is Owner decision 1.

## Server changes

- Schema `sidecarUrl: z.string().min(1).max(2000).nullable()` (`:303`); `DEFAULT_USER_SETTINGS.sidecarUrl = null` (`:490`).
- `getResolvedSidecarUrl` step 1 becomes "`c?.sidecarUrl` is a string" (`:1699-1703`); the comment block at `:1685-1698` and the header at `:1646-1655` are rewritten.
- Removed, because this change orphans them: `explicitlySetKeys` (`:554`), `ReadOutcome.explicitKeys` and its assignment (`:1178`, `:1189`), the `explicitKeys` half of `deriveSettingsFromRaw` (`:1211`, `:1215`), the adds in `writeUserSettings` (`:1565-1568`) and `mutateUserSettings` (`:1986`), `wasKeyExplicitlySet` (`:1462-1468`), `_setExplicitlySetKeysForTest` (`:2199-2202`), and the resets at `:1310`, `:1444`, `:1449`, `:2170`, `:2196`. `getResolvedSidecarUrl` is the only reader (`grep wasKeyExplicitlySet` finds `user-settings.ts` and its test only).
- `envDerived` adds `resolvedSidecarUrl: getResolvedSidecarUrl()` (`server/src/routes/user-settings.ts:101-133`).
- No config-registry change: `sidecarUrl` is not a registry knob (`server/src/config/registry.ts` has no `LOCAL_TTS` or sidecar-URL entry; the only URL knob is `analyzer.ollama.url`, `:1099`).
- Every consumer goes through the resolver and needs no change: `server/src/index.ts:442`, `routes/info.ts:114`, `routes/sidecar-health.ts:451,607,682,735,817`, `routes/qwen-voice.ts:2351`, `routes/voices.ts:578`, `tts/design-voice-core.ts:339`, `tts/derive-engine-artifact.ts:126`, `tts/embed-client.ts:65`, `tts/transcribe-client.ts:93`. No server code outside `user-settings.ts` reads the stored field (`grep '\.sidecarUrl'` over `server/src`).

## Frontend behaviour

- **Field when `null`:** the input is empty. Its placeholder is `resolvedSidecarUrl` (today it is the hard-coded `http://localhost:9000`, `model-settings-form.tsx:460`, which is wrong in a worktree). The resolved URL is never put in the input's value: the form sends `sidecarUrl` on every save (`:261`), so a prefilled value would turn any unrelated save into a choice.
- **Field when a string:** shows the stored URL, as today.
- **Sublabel** (replaces `:454`): "Voice engine endpoint used to generate speech. Leave blank to use the voice engine bundled with this app. Only fill this in if you're pointing at a different voice engine." No `LOCAL_TTS_PORT`, no "this checkout" (the N37 test at `model-settings-form.test.tsx:276-283` stays).
- **Clearing back to "not chosen":** empty the field and Save. The form sends `sidecarUrl: null` when the trimmed text is empty, otherwise the text. No extra button (Owner decision 3).
- **Dirty check** (`:225`): compares `(text.trim() || null)` with `account.sidecarUrl`.
- **Validation** (`:218`): unchanged; blank is now a real, valid state instead of an in-progress one. The comment at `:212-217` is rewritten.
- **Defaults and mock:** `FRONTEND_ACCOUNT_DEFAULTS.sidecarUrl = null` (`src/lib/account-defaults.ts:55`); `MOCK_USER_SETTINGS` gains `resolvedSidecarUrl: 'http://127.0.0.1:9000'` (`src/lib/api.ts:7605`); the mock PUT already passes `null` through (`:8241-8265` filters only `undefined`).
- **Slice:** `setSidecarUrl`'s payload type becomes `string | null` (`src/store/account-slice.ts:195-196`).
- **Responsive / touch:** one text input and its sublabel; no layout, target-size or hover change.

## `ollamaUrl` and the other settings

Test applied to each setting: does "nobody chose" resolve differently from "the user chose the factory value"? Only then is there a hole.

| Setting | Finding | In this plan? |
|---|---|---|
| `ollamaUrl` | **No hole today.** #3141 step 2 removed it from the stored document: the read-time migration moves a saved non-default value to `configOverrides['analyzer.ollama.url']` and deletes the field (`user-settings.ts:175-231`), `PUT` rejects the key with a 400 (`routes/user-settings.ts:58-63`, `:174-182`), and `GET` returns the resolver's value (`:120`; `config/ollama-resolved.ts:23-26`). `configOverrides` is a sparse map, so an absent key is "not chosen" and a key holding the default URL is a stored choice. | Left alone. The one-time #3141 migration used the same "differs from default" test (`:188-195`), so a deliberate default typed before #3141 was dropped; that cannot be recovered and has no effect, because env → override → default resolves to the same URL either way. |
| `defaultTtsModelKey` | Had the hole (Qwen-when-installed vs a deliberate Kokoro). Closed by `defaultTtsModelKeyExplicit` (`:296-302`, latch at `:1552-1558`, read at `:1895-1905`). | Left alone. It works and is tested; the "no provenance field" ruling is about `sidecarUrl`. |
| `defaultAnalysisModel` | **Same class, open.** `getResolvedOllamaModel` prefers the cached `defaultAnalysisModel` when it looks like an Ollama tag (`config/ollama-resolved.ts:42-46`). Once the cache is warm that field always holds at least the factory `'qwen3.5:4b'` (`user-settings.ts:477`, `:1214`), so `OLLAMA_MODEL` and the `analyzer.ollama.model` override look unreachable in a running server. Read from code, not run. | Not in this plan. Whether the Account model should beat the env var is a behaviour decision; it needs its own issue (Owner decision 6). |
| `LOCAL_TTS_URL` (env) | Same inference for an env var: a default-valued `LOCAL_TTS_URL` is treated as unset (`:1721-1724`). | Left alone. A `.env` line cannot be migrated, old `.env` files carry it uncommented, and `server/.env.example:359-368` documents the rule. |
| `workspaceDirOverride`, `exportSyncFolder`, `geminiApiKey` | Already nullable. | No change. |
| `autoStartSidecar`, `dualModelEnabled`, `generationWorkers`, `backup*`, `defaultThemePreference`, `coverPickerDefaultTab`, `minorCastMinLines`, `analysisEngine`, `allowCloudFallback`, `displayName` | No hole: each resolves as `saved ?? default` (e.g. `:1772`, `:1796-1801`, `:1816-1818`, `:1915`, `:1928`), so the factory value and "not chosen" behave the same. | No change. |

## Benefit / Rationale

- **User:** someone who deliberately points Castwright at `http://localhost:9000` gets that, in every checkout. Someone who never touched the field gets the bundled voice engine on whatever port their checkout runs it, and the field says so.
- **Technical:** the resolver stops inferring intent from a value. The explicit-keys bookkeeping, which no test pinned, is deleted.
- **Architectural:** one function owns the on-disk shape of user settings. "Absent means not chosen" becomes a pattern the next such setting can reuse without a new inference.

## Architectural impact

- **New seams:** `toDiskShape` (the single disk boundary for the six writers); `migrateSidecarUrlChoice`; response field `resolvedSidecarUrl`; disk-only marker `sidecarUrlChoiceRecorded`.
- **Invariants preserved:** OpenAPI stays the type source (`src/lib/api-types.ts` is regenerated, never hand-edited); the read path's I1–I4 (`user-settings.ts:1078-1114`) are untouched, since the migration is pure and reuses the existing write-back; srv-21 stays at the resolver.
- **Migration:** above. Lazy, on first read, one rewrite.
- **Reversibility:** rolling back to the previous build is safe by Rule 1. The old build reads an absent key as the factory URL and ignores the marker. A deliberate factory-URL choice made on the new build is treated by the old build as before (ignored), and is lost once the old build writes the file.

## Invariants to preserve

1. `sidecarUrl: null` never reaches disk; the six writers all write through `toDiskShape`.
2. The resolved URL never appears as the input's value while `sidecarUrl` is `null`.
3. `getResolvedSidecarUrl` never compares the stored URL with the factory default.
4. `normalizeSidecarUrlForCompare` is used only by the migration and by the `LOCAL_TTS_URL` step.
5. A non-private stored URL is never returned by the resolver (srv-21, `:1705-1715`).
6. The migration returns its input unchanged when the marker is present.

## Task breakdown

One branch, one PR (`fix/server-2639-nullable-sidecar-url`, title `fix(server,frontend): make sidecarUrl nullable so "not chosen" is expressible (#2639)`, `Closes #2639`). Multi-scope, so review depth is `high`. Each task is about one commit; the server contract comes first. Every test named is new unless marked "existing".

**Task 1. One disk boundary for the settings writers (refactor, no behaviour change).**
*Benefit (architectural):* later tasks change the on-disk shape in one place, not six.
- Rename `withUnarchivedEntries` to `toDiskShape`; keep its behaviour.
- Test: `server/src/workspace/user-settings.disk-shape.guard.test.ts`. Scans `user-settings.ts` and fails when a `writeJsonAtomic(USER_SETTINGS_PATH, …)` call's second argument is not the result of `toDiskShape`, except the two raw write-backs, allow-listed by the name of the argument they write (`raw`, `migrated`) and by count (2).
- Mutation that must turn it red: change `writeTourCompletedAt` to write `merged` directly.
- Verify: existing `user-settings.test.ts` and `user-settings.invariants.test.ts` stay green unchanged.

**Task 2. Nullable storage, the wire type, and the migration.**
*Benefit (user / technical):* an unrelated settings write no longer looks like a choice; this is the first half of the issue's acceptance.
- Schema nullable, default `null`; `toDiskShape` drops a `null` `sidecarUrl` and stamps the marker; `migrateSidecarUrlChoice` added to `deriveSettingsFromRaw`.
- `openapi.yaml`: `UserSettings.sidecarUrl` (`:6389-6399`) gets `nullable: true` and a rewritten description; `UserSettingsPatch.sidecarUrl` (`:6850`) gets `nullable: true`. Run `npm run openapi:types`; commit `src/lib/api-types.ts`.
- Frontend, compile-level only so `npm run typecheck` passes: defaults and slice payload type; the form coerces `null` to `''` for display and sends `text.trim() || null`.
- Tests, in `server/src/workspace/user-settings.test.ts`:
  - **A1 (issue acceptance 1), table-driven over the six writers.** Start with no file. Call the writer (`writeSetupCompletedAt`, `writeTourCompletedAt`, `writeGeminiApiKey`, `writeUpgradeMeta`, `mutateUserSettings` with an endpoint patch, `writeUserSettings({ displayName })`). Assert the raw file has no own `sidecarUrl` key and has the marker. Reset the cache, set `LOCAL_TTS_PORT=9110`, read, assert `getCachedUserSettings().sidecarUrl === null` and `getResolvedSidecarUrl() === 'http://127.0.0.1:9110'`.
    Mutations that must turn it red: restore the string default at `:490`; remove the null-drop from `toDiskShape`.
  - **A2, legacy files.** For each row of the "What each existing file becomes" table: write the legacy bytes (no marker), read, assert the settings value, the raw file after the write-back, and that a second read does not rewrite the file (mtime unchanged).
    Mutations: make the migration compare with `===` instead of `normalizeSidecarUrlForCompare` (the `127.0.0.1` and trailing-slash rows go red); make the migration drop every `sidecarUrl` (the non-default row goes red).
  - **A3, old-build rewrite heals.** Write a marker-less file holding the factory URL *after* a new-build write (the shape an older build leaves: marker stripped, default re-materialised). Read. Assert `null` and the marker restored.
    Mutation: key the migration on `schemaVersion` instead of the marker.
  - **A4, never `null` on disk.** `writeUserSettings({ sidecarUrl: null })` over a file that held a custom URL: the raw file has no `sidecarUrl` key; the response value is `null`.
  - Existing, rewritten: the `primeUserSettingsCacheReadOnly` parity test (`:2164-2187`) keeps its settings comparison and adds a legacy factory-URL fixture; `server/src/routes/user-settings.test.ts:96` and `:148` expect `null`.
- `routes/user-settings.test.ts`: `PUT { sidecarUrl: null }` → 200 and `null`; `PUT { sidecarUrl: '' }` → 400.

**Task 3. The resolver honours any chosen URL; the explicit-keys mechanism is deleted.**
*Benefit (user):* a deliberate factory-URL choice is honoured; this is the second half of the issue's acceptance.
- Resolver step 1 as in "The new contract"; remove everything listed under "Server changes → Removed".
- Tests, in `user-settings.test.ts`:
  - **A5 (issue acceptance 2), through the real writer and a real re-read.** `writeUserSettings({ sidecarUrl: 'http://localhost:9000' })`; reset the cache; set `LOCAL_TTS_PORT=9110`; `readUserSettings()`; assert `getResolvedSidecarUrl() === 'http://localhost:9000'`. It must go through disk: a cache-seeded version would not exercise the marker.
    Mutations that must turn it red, each alone: put the "differs from default" conjunct back in the resolver; stop `toDiskShape` writing the marker; make the migration ignore the marker.
  - **A6, both halves in one file state.** After A5's write, call `writeSetupCompletedAt`; reset; read; the chosen URL is still returned. Then `writeUserSettings({ sidecarUrl: null })`; reset; read; `http://127.0.0.1:9110`.
  - Existing tests in the `getResolvedSidecarUrl` block (`:1052-1320`): drop every `_setExplicitlySetKeysForTest` call. The three "N21 … sidecarUrl setting is still a non-choice" tests (`:1144-1158`, `:1173-1179`) and "B3 regression" (`:1182-1194`) describe the interim and are replaced by A2 (those spellings in a legacy file migrate to `null`) plus a cache-seeded test that a stored `http://127.0.0.1:9000` is honoured verbatim. The `LOCAL_TTS_URL` N1/N21 tests (`:1104-1142`, `:1165-1171`) stay as they are, seeded with `sidecarUrl: null`. The two "live path" tests (`:1214-1262`) stay; their legacy fixtures now also prove the migration. N19's srv-21 tests (`:1267-1320`) stay.
- Verify: `grep -rn "wasKeyExplicitlySet\|explicitlySetKeys\|_setExplicitlySetKeysForTest" server/src` returns nothing.

**Task 4. `resolvedSidecarUrl` in the settings response.**
*Benefit (user):* the UI can say which engine "blank" means, correctly in a worktree.
- `envDerived`; `FORBIDDEN_KEYS`; `openapi.yaml` (`UserSettings`, required, `readOnly`); regenerate `api-types.ts`; mock value.
- Tests, `routes/user-settings.test.ts`: with `LOCAL_TTS_PORT=9110` and no choice, `GET` returns `sidecarUrl: null` and `resolvedSidecarUrl: 'http://127.0.0.1:9110'`; after `PUT { sidecarUrl: 'http://localhost:9000' }` both are `http://localhost:9000`; `PUT { resolvedSidecarUrl: 'http://x' }` changes nothing on disk (extend the forbidden-keys test at `:411-470`).
- Mutation: return the factory constant from `envDerived` instead of calling the resolver.

**Task 5. The Voice engine URL field.**
*Benefit (user):* blank is a real, explained state, and a user can return to it.
- Placeholder from `account.resolvedSidecarUrl`; new sublabel; dirty check; comment at `:212-217`.
- Tests, `src/components/model-settings-form.test.tsx`:
  - with `sidecarUrl: null` the input value is `''` and the placeholder is the resolved URL;
  - changing another field and saving sends `sidecarUrl: null`, never the resolved URL (mutation: prefill the input with `resolvedSidecarUrl`);
  - clearing a stored URL and saving sends `null` and the Save button becomes active (mutation: send the raw text);
  - typing a URL sends that string;
  - the two N22/N43 tests at `:250-267` are inverted: the sublabel says "Leave blank to use…" and no longer says "do not leave it blank".
- e2e: one case in the Playwright spec that already opens the Model Manager's server-configuration section (candidates: `e2e/admin-ui-polish.spec.ts`, `e2e/gpu-device-badge.spec.ts`; the implementer picks the one that reaches `account-sidecar-url`): clear the field, Save, no validation error, field stays blank with the placeholder. Mock mode keeps settings in memory, so the spec does not reload.
- Check `e2e/marketing/scenes.ts:547-548`: it waits on the `account-sidecar-url` test id, which is kept.

**Task 6. Docs and release notes.**
*Benefit (user / technical):* the documented precedence matches the code.
- `server/.env.example:394-400`: precedence item 1 becomes "user settings `sidecarUrl`, when set (blank in the UI means not set)"; item 3 says `http://127.0.0.1:<port>` (it says `localhost` today, which has been wrong since the 127.0.0.1 change at `user-settings.ts:1741-1752`).
- `docs/release-notes-next.md` and `RELEASE_NOTES.md` (lines below).
- This plan: `status: active`, then Ship notes and archive when it ships; `docs/features/INDEX.md` entry moved accordingly.

## Test plan

### Automated coverage

- Vitest server `server/src/workspace/user-settings.test.ts`: A1–A6 above.
- Vitest server `server/src/workspace/user-settings.disk-shape.guard.test.ts`: every writer writes through `toDiskShape`.
- Vitest server `server/src/routes/user-settings.test.ts`: `null` round-trip, 400 on empty string, `resolvedSidecarUrl`, forbidden key.
- Vitest frontend `src/components/model-settings-form.test.tsx`: field, placeholder, save payloads, sublabel.
- Playwright: one case, Task 5.
- Not covered by any test: the behaviour of an older build reading a new file. It is argued from the old code (`:1214-1215`, `:281`) and pinned only from the new side (A3, A4).

### Manual acceptance walkthrough

Real backend (`npm run dev`) in a worktree whose `server/.env` sets `LOCAL_TTS_PORT=9010`, with `USER_SETTINGS_FILE` pointed at a scratch file so the shared per-user file is not touched.

1. Start with the scratch file holding `{"sidecarUrl":"http://localhost:9000","setupCompletedAt":"2026-01-01T00:00:00.000Z"}`. Open Model Manager → Server configuration. The Voice engine URL field is blank; its placeholder reads `http://127.0.0.1:9010`. The file now has no `sidecarUrl` key.
2. Change "Generation workers", Save. The file still has no `sidecarUrl` key.
3. Type `http://localhost:9000`, Save. `GET /api/user/settings` returns `resolvedSidecarUrl: "http://localhost:9000"`. The file holds that string.
4. Restart the server. The field still shows `http://localhost:9000`.
5. Clear the field, Save. The placeholder is back; the file has no `sidecarUrl` key; `resolvedSidecarUrl` is `http://127.0.0.1:9010`.

### On-box acceptance

None owed. The issue states the acceptance is provable without hardware, and every behaviour here is a pure function of a settings file and two env vars. No register row.

## Release notes

`docs/release-notes-next.md` (technical):

> - **`sidecarUrl` is now nullable; "not chosen" is no longer inferred** (#2639, PR #NNNN). `GET /api/user/settings` returns `sidecarUrl: null` until the user sets a voice engine URL, plus a read-only `resolvedSidecarUrl`. `PUT` accepts `null` to clear it. A stored URL is honoured as written, including `http://localhost:9000`, which the interim from #2635 ignored. Existing settings files are migrated on first read: a stored factory-default URL becomes "not chosen"; any other URL is kept. If you had deliberately set the factory-default URL, set it again once. `null` is never written to the settings file, so older builds sharing it keep working.

`RELEASE_NOTES.md` (user-facing):

> - **The Voice engine URL can now be left blank.** Blank means Castwright uses its own bundled voice engine, and the field shows which address that is. If you type an address, Castwright uses exactly that one. If you had typed the standard address (`http://localhost:9000`) yourself before this update, enter it once more.

## Out of scope

- Whether the server should spawn its own sidecar when the chosen URL points elsewhere, or warn about it (Owner decision 5). Today's behaviour is documented at `server/.env.example:369-377`.
- `defaultAnalysisModel` shadowing `OLLAMA_MODEL` (Owner decision 6).
- The default-valued `LOCAL_TTS_URL` inference.
- Moving `sidecarUrl` into the config registry.
- Per-checkout voice engine URLs. The setting stays per user.
- Retrofitting `defaultTtsModelKeyExplicit` to the nullable pattern.

## Findings made in passing

- `server/.env.example:399` says the derived URL is `http://localhost:<port>`; the code returns `http://127.0.0.1:<port>` (`user-settings.ts:1752`). Stale doc line; fixed in Task 6, which rewrites that block.
- `setSidecarUrl` in `src/store/account-slice.ts:195-196` has no caller in `src/` outside the slice (the form uses local state, `model-settings-form.tsx:152`). Possibly dead; the implementer confirms against tests and reports it rather than deleting it on sight.
- `defaultAnalysisModel` / `OLLAMA_MODEL`, above. Needs its own issue.

## Self-check: unverified assumptions and open forks

**Not verified in code or by running anything**

1. That an older build drops the unknown marker key on write. Read from `z.object` at `:281` and the writers' use of the parsed object; not run against an older build. If older builds kept unknown keys, the marker would behave like `schemaVersion` (no self-heal) and nothing else would break.
2. That zod's `.nullable()` on the field composes with `patchSchema = userSettingsSchema.partial()` (`:1470`) so `null` in a PUT survives to `validatedRecord`. Expected; Task 2's route test proves it.
3. That no reader outside `server/src` and `src/` parses `sidecarUrl` from the settings file or the API. `grep` over the repo (docs excluded) found none in `scripts/`, `apps/` or `e2e/` beyond the test id; the Android companion was checked by grep only.
4. Which Playwright spec reaches the field (Task 5).
5. The `defaultAnalysisModel` finding: read from two files, not reproduced.
6. That a single extra rewrite of every user's settings file on first read is acceptable. It is what the three existing migrations do.
7. That exposing `resolvedSidecarUrl` to LAN clients is no new disclosure. A sidecar route response already carries the resolved URL as `sidecarUrl` (`server/src/routes/sidecar-health.ts:827`, `:839`); which route that is, and the two routes' device-scope rules, were not checked.
8. Line numbers are from `8d6cd98d`; `user-settings.ts` changes often.

**Places where two outcomes are defensible** (each is an owner decision in the hand-over report)

1. The pre/post-change bit: a disk-only marker unknown to older builds (this plan), `schemaVersion: 2`, or storing the choice in `configOverrides` like `ollamaUrl`.
2. Which legacy spellings migrate to "not chosen": everything the interim ignores (this plan), or only the literal factory string.
3. How a user clears the field: blank and Save (this plan), or a dedicated button.
4. What a blank field shows: the server's resolved URL via a new response field (this plan), or a fixed word such as "Automatic".
5. A chosen URL whose port differs from this checkout's own sidecar: say nothing (this plan), log once, or show a note.
6. `defaultAnalysisModel`: separate issue (this plan), or fold in.
7. An empty-string PUT: 400 (this plan), or treat as `null`.

## Ship notes

(Filled in when status flips to `stable`.)

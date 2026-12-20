# CodeQL path-injection composed-path residue (for dismissal)

These sinks receive an **already-composed absolute path** from their callers and
have **no single containment root** to assert against (so they cannot host an
in-function `assertContained` guard — unlike `cover/store.downloadCover`, which is
always under `WORKSPACE_ROOT` and was guarded in Task A6). Every path that reaches
them is composed from a source that is already contained or constant:

- workspace state/cast paths → `stateJsonPath`/`castJsonPath(bookDir)` where `bookDir`
  comes from the A5-contained `bookDirByDisplay` (asserts `BOOKS_ROOT` containment) or
  a filesystem-scanned `findBookByBookId().dir` (inherently within `BOOKS_ROOT`);
- the analysis cache path → `cachePath(manuscriptId)` (A2: `safeSegment` guard);
- the analyzer handoff paths → guarded in their write functions (A4);
- `USER_SETTINGS_PATH` → a module constant at `~/.audiobook-generator/`, not request-derived.

Because `state-io` legitimately serves **both** the workspace **and** the external
`~/.audiobook-generator` settings file, no single root can be asserted here — hence
dismissal rather than an in-function guard.

**These are candidates only.** Task D3 dismisses (by alert number, after the
post-merge re-scan) **only the ones still open** — many may auto-clear via the
upstream A2/A4/A5 barriers. Any *other* still-open path-injection alert is re-fixed,
not dismissed (the D3 "re-fix, don't dismiss" gate).

| file:line (approx) | rule | justification |
|---|---|---|
| `server/src/workspace/state-io.ts` (readJson / readJsonWithRecovery / writeJsonAtomic tmp+rename / rotateBackups) | js/path-injection | receives a pre-composed path; sources are A5-contained `bookDir`, scanned dirs, A2/A4-guarded ids, or the constant `USER_SETTINGS_PATH`; multi-root (workspace + `~/.audiobook-generator`) so no single containment root to assert |
| `server/src/workspace/atomic-rename.ts` (`renameWithRetry` src/dest) | js/path-injection | shared low-level rename used by state-io + cover + export writers; both args are pre-composed by the (already-contained) callers; multi-root |

**Not exploitable today** — recorded so the dismissals in D3 are traceable, not to
imply these were live vulnerabilities. `voiceSampleFilePath` is traversal-safe via its
`-<modelKey>-<hash>.mp3` filename suffix (not via `asciiFileScope`, which passes `.`);
`auto-backup` is gated by `findBookByBookId` + `STAMP_RE`.

## `js/polynomial-redos` — `text.ts` filename/title parsers (for dismissal)

`FILENAME_RE` (`server/src/parsers/text.ts:140`) carries two adjacent lazy `.+?` groups
whose delimiters (`-`, `(`/`)`) legitimately appear inside author / series / title. No
parse-identity-preserving linear rewrite exists on Node 20 (no atomic groups), and its
input is the **user's own uploaded filename** — server-side, not attacker-streamed
content — so the ReDoS is at most a self-inflicted parse stall on a pathological
self-named file. Parse identity is locked by the existing `parseFilenameMetadata`
characterization tests, so that regex is left unchanged and dismissed.

`SERIES_FROM_TITLE_RE` (`:184`) is **no longer dismissed**: #5805 (PR #5788) replaced it
with the linear `seriesFromTitle`, output-identical to the regex (differential-tested),
so its alert closes as fixed. Its input was not only a self-named file: it is the title
of a downloaded book's package, so a long run of brackets in a book's own metadata could
stall an import. (The two
trim ReDoS — `text-match.ts` `normaliseForMatch` and `voice-sample-cache.ts`
`stripQuoteMarks` — WERE fixed in A10 by splitting the `^…|…$` alternation.)

| file:line | rule | justification |
|---|---|---|
| `server/src/parsers/text.ts:140` (`FILENAME_RE`) | js/polynomial-redos | server-side filename-stem input; no parse-preserving linear rewrite (Node 20, no atomic groups); parse identity locked by characterization tests |
| `server/src/parsers/text.ts:184` (`SERIES_FROM_TITLE_RE`) | js/polynomial-redos | **replaced, not dismissed** — rewritten as the linear `seriesFromTitle` in #5805 (PR #5788); close the alert as fixed |

## `js/incomplete-multi-character-sanitization` — `htmlCellText` (for dismissal)

Dismissed on **2026-08-21** as a provably inert fixpoint loop.

The `htmlCellText` function in `scripts/check-onbox-register.mjs` runs a regex
loop to remove HTML tags via the pattern `/<[^>]*>/g`. CodeQL flags this as
potentially vulnerable to incomplete multi-character sanitization, implying a
second pass could reveal new matches. However, the regex `/<[^>]*>/` is **already
complete in a single global pass**: any surviving `<` in the input has no following
`>`, and removing tags cannot manufacture a new `>` adjacent to a surviving `<`.
Therefore, a second pass will never find a new match, and the fixpoint loop is
provably redundant — though harmless.

In contrast, `stripHtmlComments` (alert #218) has a genuine second-pass case: the
pattern `<!--[\s\S]*?-->` (lazy match) can leave residue when removing a comment
manufactures a new complete comment from the survivors (e.g., `<<!--x-->!--y-->`).
The fixpoint loop for `stripHtmlComments` is load-bearing; the one for `htmlCellText`
is not.

| file:line | rule | justification |
|---|---|---|
| Alert #219, `scripts/check-onbox-register.mjs:366` (`htmlCellText`) | js/incomplete-multi-character-sanitization | regex `/<[^>]*>/g` is already complete in one pass; any surviving `<` has no matching `>`, and removing tags cannot create a new tag; the fixpoint loop is provably inert, kept for consistency with `stripHtmlComments` (#218) which DOES need fixpoint behaviour |

## `py/stack-trace-exposure` — sidecar curated exception echoes (for dismissal)

Dismissed on **2026-08-18** (#220, #223) and **2026-08-21** (#212, #221, #222) as `false positive`. The GitHub dismissal comments
for alerts #212, #220, #221, #222 each point back to this file.

Four `{"detail": str(exc)}` sites in `server/tts-sidecar/main.py` echo the text
of a caught exception into a JSON response body. CodeQL flags these as
potential stack-trace exposure, but both exception types involved build their
messages entirely from curated, non-sensitive inputs — never from a traceback,
a filesystem path, or a third-party exception string.

**`DesignContentionTimeoutError`** (raised at `main.py:5873`) builds its message
from a **static template plus one float**: *"Qwen VoiceDesign has been in
flight for over {wait_seconds:.0f}s — refusing to evict it out from under an
active design. Retry the synth shortly."* No traceback, no filesystem path, no
third-party exception string. Alerts #220 (`/qwen/mint-variant`, `:10163`),
#221 (`/synthesize`, `:10606`), #222 (`/synthesize-batch`, `:10934`).

**`VoiceLanguageUnsupportedError`** (raised at `main.py:2377`) builds its
message entirely from the **requested voice and language plus the loaded
model's own config language list**. The audit was already recorded in-code at
`main.py:10569-10573` before this dismissal. Alert #212 (`:10579`).

Both echoes are **deliberate, user-facing guidance**, not incidental leakage:
the contention message tells the caller to retry, and the language message
replaced a `voice_not_designed` response that told users to re-clone the
voice — a remedy that cannot work.

All four sites now carry an audited `# exc-text-safe:` marker, and
`test_no_exception_text_reaches_a_response` was widened in the same PR so the
marker is load-bearing. The guard previously matched the literal text `str(e)`
/ `repr(e)`, so it stepped over all four `str(exc)` sites and had never
actually held — the widening was necessary to bring these sites under the
test's coverage.

| file:line | rule | justification |
|---|---|---|
| Alert #220, `server/tts-sidecar/main.py:10163` (`/qwen/mint-variant`) | py/stack-trace-exposure | `str(exc)` on `DesignContentionTimeoutError`; message is a static template plus a timeout float; `exc-text-safe` marker and widened test guard |
| Alert #221, `server/tts-sidecar/main.py:10606` (`/synthesize`) | py/stack-trace-exposure | `str(exc)` on `DesignContentionTimeoutError`; same curated template; `exc-text-safe` marker |
| Alert #222, `server/tts-sidecar/main.py:10934` (`/synthesize-batch`) | py/stack-trace-exposure | `str(exc)` on `DesignContentionTimeoutError`; same curated template; `exc-text-safe` marker |
| Alert #212, `server/tts-sidecar/main.py:10579` (`/synthesize`) | py/stack-trace-exposure | `str(exc)` on `VoiceLanguageUnsupportedError`; message built from voice/language/model config list only; in-code audit at `:10569-10573`; `exc-text-safe` marker |

## `js/path-injection` — the `/workspace` static guard (for dismissal)

Dismissed on **2026-08-18** as `false positive`. The GitHub dismissal comment
for alert #223 points back to this file.

CodeQL flags `realpathSync` at `server/src/app.ts:182` as a path-injection
sink. The flagged call sits **inside the guard itself**
(`resolveWorkspaceStaticCandidate`), not downstream of it.

The guard, hardened under **#2223**, canonicalises the candidate via
`realpathSync`, **fails closed** by returning `null` when `realpathSync` throws
on a path that exists (catching case/8.3/ADS aliasing), 404s on malformed
percent-encoding, and then requires containment under `books`, `voices`, or
`voice-library` — or an exact match on `voices.json` — via `isContainedIn`
(`app.ts:190-219`), which demands a real path separator (`sep`) immediately
after the root rather than a bare string-prefix match (so a sibling directory
sharing the root as a text prefix, e.g. `voices-secret` against `voices`,
cannot pass).

Dismissed because the containment guard **is not a CodeQL-recognized
sanitizer**, which is the same argument this repo used for alerts #150–#153
and #171.

**Note the tension explicitly:** the composed-path section above (line 23)
carries a "re-fix, don't dismiss" gate for path-injection alerts outside its
two listed sinks. That gate was written when re-fixing meant *adding a missing
`assertContained` guard*. Here the guard already exists and is thorough —
`realpathSync` canonicalisation, fail-closed on error, separator-strict
containment, an explicit allowed-roots allowlist resolved fresh on every
request — so there is nothing to add. That is why this one is dismissed
rather than re-fixed, and the gate does not apply.

| file:line | rule | justification |
|---|---|---|
| `server/src/app.ts:182` (`resolveWorkspaceStaticCandidate`) | js/path-injection | `realpathSync` sits inside the containment guard itself; guard is thorough (realpath canonicalisation, fail-closed, separator-strict `isContainedIn`, per-request allowlist) but not a CodeQL-recognized sanitizer; same argument as alerts #150–#153 and #171 |

## Alerts #227–#236 — the #3721 security sweep (for dismissal)

Dismissed on **2026-10-23** (#227–#232, #234, #235, and also #233 and #236).
The eleven `js/tainted-format-string` alerts this change re-raised (see below)
were settled later: #211 and #214–#217 were dismissed on 2026-11-24, and #76,
#77, #172, #210, #213 and #224 were closed by CodeQL as `fixed`, not dismissed
(GitHub records no dismissal reason for them). The GitHub
dismissal comments for #227–#231 cite #3721 ("Audited in #3721."); those for
#232, #234 and #235 cite nothing. This file is the record.

- **`py/stack-trace-exposure` (#227–#231, `false positive`)** — five more
  `{"detail": str(exc)}` echoes in `server/tts-sidecar/main.py` (`:12201`,
  `:12652`, `:12679`, `:13015`, `:11973`), the same shape as the four recorded
  above. Each exception class (`DesignContentionTimeoutError`,
  `Base17ContentionTimeoutError` (#231, `:11973`), `VoiceLanguageUnsupportedError`)
  builds its message from curated values — never a traceback, path, or
  third-party text — and the sites carry the audited `# exc-text-safe:` marker.
  The contention errors are a fixed template plus a number; #228's
  `VoiceLanguageUnsupportedError` message is a template echoing the requested
  voice and language and the model's supported-language list (the dismissal
  comment's "fixed template + number" does not describe it).
- **`js/incomplete-multi-character-sanitization` (#232, `used in tests`)** —
  `scripts/tests/stamp-publish-token.test.mjs:36`: a test asserting that
  stripping HTML comments hides a token; not sanitization of untrusted HTML.
- **`js/incomplete-sanitization` (#234, `used in tests`)** —
  `scripts/tests/npm-check-onbox-register-routing.test.mjs:53`: a test-only
  `quoteArg` helper building a spawn command from hardcoded arguments.
- **`js/insufficient-password-hash` (#235, `false positive`)** —
  `server/src/analyzer/catalog/gemini-catalog.ts:100`: SHA-256 of the Gemini API
  key is an in-memory cache key (`keyHash`) scoping the model catalog to the
  active key. It is not password storage.
- **`js/tainted-format-string` (#233 `routes/book-state.ts:606`, #236
  `routes/revisions.ts:271`)** — request-derived ids sit in a template-literal
  first argument of a `console` call. In the running server this is neutralised:
  `installTimestamps()` (`server/src/logger.ts`, installed at boot in
  `server/src/index.ts`) always passes the timestamp as Node's format argument,
  so a caller's own first argument is never interpreted as a format string.
  `server/src/logger.test.ts` ("renders a template-literal first argument…")
  pins this against the real patch. A consequence recorded in the same change:
  `%s` placeholders do not work in server code, and the sites that used them were
  rewritten as template literals. `server/src/console-format-placeholder.guard.test.ts`
  fails the build on any `console` call whose first argument has a placeholder.
- **Re-raised `js/tainted-format-string` alerts (#211 and #214–#217 dismissed
  2026-11-24; #76, #77, #172, #210, #213 and #224 closed by CodeQL as `fixed`)** — commit
  `ebac5b35` (Aug 18) had fixed these by turning template literals into `%s`
  placeholders; #3721 reverts that at 10 sites, so the first weekly scan on
  `main` re-opens them: #76 (`routes/queue.ts`), #77 (`routes/voice-style.ts`),
  #172 (`routes/export.ts`), #210, #213, #224 (`routes/voice-library.ts`, revoke
  and delete) and #211, #214, #215, #216, #217
  (`workspace/purge-clone-artifacts.ts`). Same reason as #233/#236: the boot-time
  timestamp patch makes the timestamp Node's format argument, so the template
  literal is never format-interpreted, while a `%s` there printed literally
  (pinned by `logger.test.ts` and the new guard).

| alert | rule | justification |
|---|---|---|
| #227–#231, `server/tts-sidecar/main.py` | py/stack-trace-exposure | `str(exc)` of a curated sidecar exception; fixed template plus curated values; `exc-text-safe` marker |
| #232, `scripts/tests/stamp-publish-token.test.mjs:36` | js/incomplete-multi-character-sanitization | test asserting HTML-comment stripping hides a token; used in tests |
| #234, `scripts/tests/npm-check-onbox-register-routing.test.mjs:53` | js/incomplete-sanitization | test-only `quoteArg` over hardcoded arguments; used in tests |
| #235, `server/src/analyzer/catalog/gemini-catalog.ts:100` | js/insufficient-password-hash | SHA-256 of an API key as an in-memory cache key, not password storage; false positive |
| #233 `routes/book-state.ts:606`, #236 `routes/revisions.ts:271` | js/tainted-format-string | boot-time timestamp patch makes the timestamp the format argument, so the template-literal first argument is never format-interpreted; pinned by `logger.test.ts`; dismissed 2026-10-23 |
| #76, #77, #172, #210, #211, #213, #214, #215, #216, #217, #224 (re-raised after merge: `queue.ts`, `voice-style.ts`, `export.ts`, `voice-library.ts`, `purge-clone-artifacts.ts`) | js/tainted-format-string | same patch argument as #233/#236; `%s` there printed literally; pinned by `logger.test.ts` and `console-format-placeholder.guard.test.ts`; #211 and #214–#217 dismissed 2026-11-24, #76, #77, #172, #210, #213 and #224 closed by CodeQL as `fixed` |

## Alerts #237–#240 and #243–#253 — the 2026-11-24 dismissals (for dismissal)

Dismissed on **2026-11-24**; the GitHub dismissal comments point at this file,
which is the record.

- **`js/path-injection` (#250–#253, `won't fix`)** — `POST /sync-folder/test`
  in `server/src/routes/user-settings.ts` (`:277`, the probe at `:295`–`:310`).
  By design it probes the folder the user chose as their own sync target. LAN
  callers are gated by `requireLanToken` (`server/src/lan-auth.ts`, mounted over
  `/api` and `/workspace` in `server/src/app.ts:151`); a loopback caller is the
  local user. The path must already be an existing directory (`lstat`, so a
  symlink at the given path itself is refused and nothing is created, srv-22).
  `lstat` inspects only the final path component: a junction or symlink in a
  parent directory is followed, and `writeFile` (`:304`) follows a
  `.audiobook-write-probe` symlink that already exists in the directory. The
  threat model still holds, because the caller is the local user or a
  token-gated LAN client configuring their own folder. The only write is a
  fixed `.audiobook-write-probe` name that is unlinked straight after.
  Re-raised because #4446 added the `expandHomePath` reassignment (`:288`),
  which CodeQL reads as a fresh taint path.
- **`js/weak-cryptographic-algorithm` (#246, `false positive`)** — `previewTag` in
  `server/src/routes/qwen-voice.ts` (`:1530`): a SHA-1 of `bookId|characterId`
  cut to 10 hex characters, used as a filename tag. Not a security use; changing
  the algorithm would orphan preview files already staged under the old tag.
- **`js/incomplete-sanitization` (#247, `false positive`)** — the `VARIANT_FILE`
  regex in `qwen-voice.ts` (`:1807`) escapes only the dots of the constant
  `VARIANT_MEMBERS` literals (`:546`), never user input.
- **`js/loop-bound-injection` (#243, #244, `false positive`)** —
  `deterministicGradient` in `server/src/routes/import.ts` (`:61`) and
  `server/src/workspace/scan.ts` (`:684`): the loop bound is the length of a
  server-minted or scanned `bookId` string, not a user-controlled array-like.
- **`js/tainted-format-string` (#237–#240, #245, #248, #249)**
  — more re-raised instances of the template-literal `console` false positive
  recorded above (#233/#236 and the re-raised set, whose #211 and #214–#217
  were dismissed in this same round). `installTimestamps()`
  (`server/src/logger.ts`) passes the timestamp as Node's format argument, so a
  caller's first argument is never format-interpreted; pinned by
  `server/src/console-format-placeholder.guard.test.ts`.

| alert | rule | justification |
|---|---|---|
| #250–#253, `server/src/routes/user-settings.ts:295`–`:310` | js/path-injection | probes the user's own chosen sync folder; `requireLanToken` gates LAN callers; `lstat` requires an existing directory (no mkdir); writes/unlinks only a fixed `.audiobook-write-probe`; re-raised by #4446's `expandHomePath`; won't fix |
| #246, `server/src/routes/qwen-voice.ts:1530` | js/weak-cryptographic-algorithm | SHA-1 as a non-security 10-char filename tag of `bookId\|characterId`; changing it orphans staged previews; false positive |
| #247, `server/src/routes/qwen-voice.ts:1807` | js/incomplete-sanitization | `VARIANT_FILE` escapes only constant `VARIANT_MEMBERS` literals; false positive |
| #243, `server/src/routes/import.ts:61`; #244, `server/src/workspace/scan.ts:684` | js/loop-bound-injection | `deterministicGradient` loops over a server-minted / scanned `bookId` string's own length, not a user-controlled array-like; false positive |
| #237–#240, #245, #248, #249 | js/tainted-format-string | re-raised instances of the known console-template false positive; timestamp is Node's format argument (`logger.ts` `installTimestamps()`); guarded by `console-format-placeholder.guard.test.ts` |

## Alerts #254–#262 — the 2026-12-20 dismissals (for dismissal)

- **`js/tainted-format-string` (#254, #255 `server/src/workspace/purge-clone-artifacts.ts:516,529`;
  #257, #258 `server/src/routes/revision-ops.ts:72,143`; #261
  `server/src/routes/book-state.ts:807` (806 at scan `a0308f05`), `false positive`)** — same mechanism as
  the earlier format-string entries above. `installTimestamps()`
  (`server/src/logger.ts`) passes the timestamp as Node's format argument, so the
  template literal is never format-interpreted; CodeQL's `%s` rewrite would
  print a literal `%s` (#3721). Guarded by
  `server/src/console-format-placeholder.guard.test.ts`.
- **`js/incomplete-multi-character-sanitization` (#262
  `server/src/parsers/audio-tags.ts:218`, `false positive`)** — the tag strip
  only decides whether any visible letter or digit remains; the stripped string
  is never emitted, the original body is.
- **`js/incomplete-multi-character-sanitization` (#259
  `scripts/build-register-live-view.mjs:418`, #260
  `scripts/check-onbox-register.mjs:467`, `false positive`)** — CI / `register:build`
  tooling (not test code) run over the repo's own tracked register. At
  `build-register-live-view.mjs:418` the stripped string is only compared to
  `''`; at `check-onbox-register.mjs:467` `stripMirrorTags` feeds
  `normaliseMirrorText`, whose output is only compared or printed as a text
  report, never written as HTML.
- **`js/xss-through-dom` (#256 `src/lib/use-sample-playback.ts:102`, `false positive`)**
  — the value is assigned to an `HTMLAudioElement`'s `src`; a media element does
  not execute script from its source URL.
- Dismissed on **2026-12-20**: all nine (#254–#262) as `false positive`, #259/#260 included.
- `torch` 2.13 (Dependabot #24/#25/#27) is not part of this round; it stays with #893.

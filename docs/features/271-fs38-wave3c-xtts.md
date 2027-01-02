---
status: active
shipped: null
owner: null
---

# 271 — fs-38 Wave 3c: cloned + designed voices on Coqui XTTS v2

> Status: active — live-GPU acceptance owed (see §"Owed on-box acceptance" below)
> Key files: `server/tts-sidecar/main.py` (`CoquiEngine.clone_voice`,
> `_synth_lock`, `_latents_cache`/`_evict_epoch`/`_bump_evict_epoch`,
> `POST /xtts/clone-voice`, `POST /xtts/evict-voice`, `_voice_paths`,
> `_atomic_torch_save`), `server/src/workspace/paths.ts`
> (`xttsVoiceLatentsPath`, `xttsVoiceSidecarPath`, `xttsVoiceDeriveSrcTmpWavPath`,
> `xttsVoicesDir`), `server/src/workspace/purge-clone-artifacts.ts` (xtts artifact
> set + evict wiring), `server/src/tts/clone-voice-resolver.ts`
> (`pickVoiceForEngine`, `resolveClonedVoicesForChapter`,
> `resolveDesignedVoicesForChapter` — both engine-parametric),
> `server/src/tts/synthesise-chapter.ts` (engine-partitioned derive +
> per-arm evict-before-first-derive hooks, the union pre-pass filter,
> `applyQwenFallback`), `server/src/tts/clone-engines.ts` (shared
> vocabulary — `hasClonedProvenance`/`clonedSlotForEngine`/`CLONE_ENGINE_LIST`),
> `server/src/routes/voice-library.ts` (provenance-gated dual-slot assign,
> Coqui availability signal), `server/src/tts/coqui-install-detect.ts`
> (`coqui_weights_present`), `server/src/tts/sidecar-health.ts`,
> `src/components/voices/voice-library-card.tsx` (per-engine cloned-voice
> state chip), `src/modals/profile-drawer.tsx`, `src/views/cast.tsx`,
> `src/mocks/voice-library.ts` (failure-injectable mock layer),
> `openapi.yaml`
> URL surface: `#/voices` (My voices — a cloned or designed card now shows
> per-engine state, Qwen and Coqui independently); Cast picker (a cloned
> voice can be cast on a Coqui-routed character; audition uses the routed
> engine)
> OpenAPI ops: the new sidecar routes `POST /xtts/clone-voice` / `POST
> /xtts/evict-voice` are internal, Node-to-sidecar only, not part of
> `openapi.yaml`. The follow-up campaign below did add one Node-contract
> endpoint — `DELETE /api/voice-library/{voiceUuid}/assign` (unassign) —
> plus a corrected response schema for the existing assign/delete routes
> (`written`, `deleted: false` + `artifactPurgeIncomplete`).

Source spec: [`docs/superpowers/specs/2026-07-25-fs38-wave3-clone-pipeline-design.md`](../superpowers/specs/2026-07-25-fs38-wave3-clone-pipeline-design.md) §2.3 (designed clip-persist), §3.2 (latents persist), §5.3 (sidecar), §5.6 (erasure), §6/§8 (3c scope)
Implementation plan: [`docs/superpowers/plans/2026-07-26-fs38-wave3c-xtts.md`](../superpowers/plans/2026-07-26-fs38-wave3c-xtts.md)
Continues: [`267-fs38-wave3-voice-clone.md`](267-fs38-wave3-voice-clone.md) (3a ingest/consent/recorder + 3b1 first Qwen clone), [`268-fs38-wave3b2-resolver.md`](268-fs38-wave3b2-resolver.md) (3b2 resolver + lifecycle, Qwen-only)
Umbrella doc: [`194-voice-cloning.md`](194-voice-cloning.md) · fs-38 · [#624](https://github.com/dudarenok-maker/Castwright/issues/624)

## Benefit / Rationale

- **User:** a cloned or designed voice now works exactly the same way on
  Coqui XTTS v2 as it already did on Qwen — the same never-substitute
  guarantee, the same "fails loud with a reason" behaviour, and the same
  library card. A book routed to Coqui (most non-English books today) can
  finally cast a cloned real person, not just Qwen books. A designed voice
  travels with a book that switches to Coqui too, instead of silently
  reverting to a stock catalogue speaker.
- **Technical:** extends the resolver/erasure machinery 3b2 built for Qwen
  to a second, structurally different engine (no `CloningMixin`, hand-rolled
  latents, a single conditioning-tensor pair instead of Qwen's
  base/1.7B-tier split) without duplicating the never-substitute or
  total-erasure invariants — `pickVoiceForEngine`, `clone-voice-resolver.ts`
  and `purgeCloneArtifacts` are now engine-parametric rather than
  Qwen-hardcoded, and a THIRD notion — "the validate set must be a superset
  of the resolve set" (D-G) — was made explicit and enforced by construction
  rather than by inspection.
- **Architectural:** the wave shipped its own scope widening mid-flight
  (D-B, delivered at the user's explicit direction): designed voices ALSO
  derive lazily on Coqui, under a deliberately **opposite** failure policy
  from cloned voices (fail-soft, never hard-fails a chapter) — because a
  designed voice is not a real person's identity, so falling back to the
  catalogue on a bad derive is the *current, acceptable* behaviour, while a
  cloned voice's identity must never be silently swapped. Keeping the two
  policies in genuinely separate code paths (never a shared branch) is the
  wave's central architectural discipline, verified explicitly at every
  review pass.

## Architectural impact

- **New seams / extension points:**
  - `CoquiEngine.clone_voice` (`server/tts-sidecar/main.py`) — derives XTTS
    conditioning latents (`get_conditioning_latents`) config-faithfully from
    a reference clip and persists `xtts-<uuid>.pt` + `.json` via
    `_atomic_torch_save`, mirroring `QwenEngine.clone_voice`'s
    derive→persist→audition shape. Runs under the same `_synth_lock` Task 8
    added around the whole forward — clone and synthesise are now two
    concurrent entry points into `self._tts` and are fully serialized
    against each other, matching the pre-existing Qwen house pattern
    (`QwenEngine._guarded_base_synth`), not a Wave 3c regression in
    throughput.
  - An in-process `_latents_cache` + `_evict_epoch`/`_bump_evict_epoch` pair
    — a **VRAM-reclaim/dedup cache, not a consent boundary** (see Invariant
    5). `clone_voice` bumps the epoch on every persist, including a
    re-clone of the same `voice_id`, so a repeat clone from new source
    audio can never keep serving stale latents from a racing render.
  - `POST /xtts/clone-voice` and `POST /xtts/evict-voice`
    (`server/tts-sidecar/main.py`) — the sidecar HTTP surface Node drives,
    mirroring the Qwen pair. Both are fail-loud (`provenance: 'cloned'`);
    evict is deliberately **not** gated on model residency and pops the
    cache unconditionally (Invariant 5).
  - `xttsVoiceLatentsPath`/`xttsVoiceSidecarPath`/`xttsVoiceDeriveSrcTmpWavPath`
    (`server/src/workspace/paths.ts`) — the Node-side artifact-path helpers
    Task 13 of Wave 3b2 already anticipated a slot for
    (`purge-clone-artifacts.ts`'s `TODO(3c)`). The artifact set per cloned
    Coqui voice is **three** deterministic paths, not two: the `.pt`, the
    `.json`, and a reference-audio temp WAV
    (`<safe>.derive-src.tmp.wav`) that survives only a hard process kill
    mid-derive — the same severity class as the master recording itself,
    because it *is* the person's source audio, not a derived artifact.
  - `purgeCloneArtifacts` widened to erase all three Coqui paths on both
    revoke and delete, and to route Coqui through the same
    `evictSidecarVoice()` helper the Qwen sweep already used (byte-equivalent
    extraction, no Qwen regression) — closing the `TODO(3c)` gap.
  - `pickVoiceForEngine`, `resolveClonedVoicesForChapter` and
    `resolveDesignedVoicesForChapter` (`server/src/tts/clone-voice-resolver.ts`)
    are now engine-parametric instead of Qwen-hardcoded — the same pure
    classifier and async orchestrators 268 built now run once per
    clone-capable engine present in a chapter, over a **union filter**
    (Task 20) across every clone-capable slot rather than only the routed
    engine.
  - `synthesise-chapter.ts`'s per-chapter pre-pass gained a genuinely
    parallel **designed-voice-on-Coqui** arm (Task 20a, D-B) with its own,
    opposite failure policy from the cloned arm, plus per-arm
    evict-before-first-derive VRAM hooks (Task 22) — **scoped to the
    pre-pass itself**, so a chapter with many in-chapter designed speakers
    doesn't co-resident Qwen-1.7B-tier and XTTS **for the duration of the
    pre-pass's own derives**. The invariant is explicitly narrower than
    "never co-resident in this chapter": it does not extend past the
    pre-pass's own return — the anchor group rendered immediately after can
    still reload XTTS, and the code says so in its own comment. See
    Invariant 8 and Known limitation (o) for the two gaps this
    scoping leaves open by design.
  - `POST /:voiceUuid/assign` (`server/src/routes/voice-library.ts`, Task
    24) now writes **both** clone-capable slots when the entry can actually
    render on both — `provenance === 'cloned'`, or `provenance === 'designed'`
    **and** a retained designed clip exists on disk (D-E, amended twice
    during review — an earlier `entry.master`-based test was unsatisfiable
    dead code, since `master` is written only by the Qwen `/clone` promote
    and no designed entry can ever carry it).
  - A Coqui-availability wire field, `coqui_weights_present`
    (`server/tts-sidecar/main.py` `/health`, mirrored by
    `server/src/tts/coqui-install-detect.ts`/`sidecar-health.ts`) — closes a
    real, reachable defect Task 20 exposed: on a remote/LAN sidecar,
    `coqui_package_installed: true` used to fall back to a **local** disk
    stat of Coqui's weights directory, which is always absent on the box
    the *server* runs on when the sidecar is elsewhere — aborting chapter 1
    of every book with "Re-enable Coqui" on a box where Coqui was installed
    and working.
- **Invariants preserved:** every 267/268 invariant for the Qwen engine is
  untouched — this wave is additive on top of the engine-parametric
  refactor, not a rewrite of the Qwen path (confirmed at every review pass
  that the qwen arm's byte-for-byte behaviour, including its stale-`.pt`
  self-heal skip and its `applyQwenFallback` cloned-voice exemption, is
  unchanged). `TtsEngine` gains **no** `'xtts'` member — see Invariant 10.
- **Migration story:** additive to the data shape. A pre-existing `cast.json`
  entry with only a `qwen` clone-capable slot is unaffected; the new dual-slot
  write only happens on a fresh `/assign` call (Task 24) going forward, so no
  backfill exists or is needed. A pre-existing `voices/xtts/` directory
  cannot exist before this wave (3b2's `purgeCloneArtifacts` only had a
  `TODO(3c)` for it), so there is no legacy-data shape to reconcile on the
  erasure side either.
- **Reversibility:** a revert leaves Coqui exactly as "clone/design on this
  engine does not exist" — every new code path is gated on the presence of
  an `xtts-` slot or a coqui-routed clone/design call, inert otherwise for
  every existing Qwen-only entry.

## Global constraints this wave holds itself to

Carried verbatim from the implementation plan's "Global Constraints"
section, because they are the invariants every task below was reviewed
against:

- **Property 1 — never-silent-substitution**, now engine-neutral. A cloned
  voice either renders as itself on the engine it's cast on, or fails loud.
  Never substituted — not by a stock catalogue voice, not by
  `applyQwenFallback`, not by the sidecar silently accepting an unbacked
  `xtts-` key, and not by having its marker deleted upstream (Phase 0 — see
  Invariant 3).
- **Property 2 — erasure is total**, qualified. On revoke, every artifact the
  voice can be rebuilt or rendered from is destroyed — disk artifacts,
  sidecar in-process caches, and every audition cache regardless of scope
  key. **Already-rendered chapter audio is explicitly out of scope, by
  product decision** — stated here rather than left implicit (see Invariant
  4 for the timing qualification this wave adds on top).
- **`provenance` decides the failure policy, never a name prefix.**
  `cloneStorageKey('coqui', uuid)` returns `xtts-<uuid>` for **both**
  `cloned` and `designed` entries — a bare `xtts-` prefix test is not a
  "this is cloned" test. `cloned` ⇒ fail loud, always, on any engine.
  `designed` ⇒ fail soft, falls back to the catalogue, never hard-fails a
  chapter that rendered before (D-F).

## Design decisions carried forward from the plan

| Decision | What it means | Why |
|---|---|---|
| **D-A** | No engine picker in the clone wizard. Coqui derives lazily the first time a chapter routes a cloned character to it. | A picker asks the user to commit to an engine they cannot evaluate yet; `deriveEngineArtifact` already serves engine-switch + orphan self-heal for Qwen, unchanged pattern here. |
| **D-B** *(scope widened mid-wave, at the user's explicit direction)* | Designed-voice XTTS eligibility is in scope, with a **fail-soft** policy — the exact opposite of the cloned one. | A designed voice on a Coqui book today renders an unrelated stock catalogue speaker; even an imperfect derive from its own calibration clip is closer to the intended identity. The quality question is real and unresolved by anything short of a human listening — see the Known limitations and the acceptance-sheet §E starred item. |
| **D-F** *(required by D-B)* | Failure policy differs by provenance: cloned → fail loud, always; designed → fall back to the catalogue, never hard-fail. A designed entry with **no retained clip** gets no coqui slot at all and keeps byte-for-byte pre-wave behaviour. | Without this, D-B reintroduces exactly the Critical an earlier review round caught: a designed voice is not a real person's identity, so substituting it is acceptable; a cloned voice's identity is not. |
| **D-G** *(required by D-F)* | The validate set must be a superset of the resolve set — anything that can resolve to `xtts-<uuid>` must first have passed through a pre-pass that either derived the artifact or removed the slot. | An earlier delta review found three reachable paths (fs-60's Qwen→Coqui fallback, `qwenUnavailable`, `clearMismatchedDesignedVoices` deleting only the qwen slot) where a designed coqui slot could reach `pickVoiceForEngine` with no derive, turning a chapter that renders today into a 409. This is the single constraint that makes D-B safe. |
| **D-C** | Hand-rolled latents (`get_conditioning_latents` + `_atomic_torch_save`), not XTTS's built-in `CloningMixin`. | The built-in slugifies and writes via a plain, non-atomic `torch.save` to a path we don't control — purge could not reliably erase it, and a crash mid-write could corrupt it. |
| **D-D** | Sidecar substitution of a cloned key is fatal Node-side, gated on the `xtts-` prefix **plus provenance**. | Gating on `qwen-`/`xtts-` alone would make a **designed** substitution fatal too, which Property 1's designed-fail-soft policy forbids. |
| **D-E** *(amended twice during review)* | Assign writes both clone-capable slots only when the entry can actually render on both — `cloned`, or `designed` with a retained clip on disk. | The unconditional form was a shipped Critical: a qwen-only-backed slot written to the coqui field means an engine switch silently drops to a stock catalogue voice for a real person. `entry.master` is the wrong test (write-once by the Qwen `/clone` promote only) — the correct test is the designed clip **file**'s existence. |

## Invariants to preserve

1. **Never-silent-substitution is engine-neutral, and prefix-fatal is
   provenance-gated (D-D).** A substituted `xtts-<uuid>` key on the sidecar
   side is fatal Node-side (`sidecar.ts`), mirroring the pre-existing
   `qwen-` guard from 268 — gated on the prefix **and** on `provenance`, so a
   `designed` entry's coqui slot substituting under fail-soft (Invariant 2)
   never trips it.
2. **The two failure policies never share a code path (D-F).**
   `UnresolvableClonedVoiceError` is constructed only inside
   `resolveClonedVoicesForChapter`; `resolveDesignedVoicesForChapter`'s only
   throw is a deliberate `AbortError` re-throw (mirroring 268's Invariant 8).
   A designed voice with no retained clip on disk gets **no** coqui slot at
   `/assign` time at all (D-E) — the fail-soft path exists only for a voice
   that *could* derive but hit a transient/permanent failure doing so, never
   for one that was never eligible.
3. **The validate set is a superset of the resolve set (D-G), by
   construction.** Task 20's pre-pass filter derives its libraryUuid through
   the same `libraryVoiceForEngine` predicate the renderer itself gates on,
   so a malformed cloned slot fails the same way in both places; Task 20a's
   designed-coqui selection set is "the character has an xtts slot",
   independent of the character's routed engine and of `qwenUnavailable` —
   narrower selection here is exactly what turned three delta-review
   Criticals into live 409s on chapters that render today.
4. **Erasure is total but revoke is not instantaneous, and already-rendered
   audio survives by design.** `/xtts/evict-voice` pops the in-memory cache
   unconditionally and is empirically proven to close every subsequent
   `/synthesize` call (an epoch re-check on the warm-cache hot path, Task
   11a). But an `inference()` forward call already **past**
   `_load_voice_latents` when the evict lands still completes and returns
   audio — the worst-case revoke-to-silence bound is **one XTTS forward's
   wall-clock, not zero**. A mid-render 409 from this surface is never
   retried or rerouted (`sidecar.ts` marks `transient` only for 408/5xx), so
   it fails loud, consistent with Property 1. Already-rendered chapter
   audio is never erased on revoke — a deliberate product decision, not an
   oversight (see Global Constraints, Property 2).
5. **`_latents_cache` is a VRAM-reclaim cache, not a consent boundary.**
   `CoquiEngine.unload()` never touches `_latents_cache` — verified in
   source, and this corrects a false claim that appeared in one of this
   wave's own task briefs (Task 22's), not just in code: `unload()` nulls
   `self._tts`/`self._torch` only, and cache entries are loaded
   `map_location="cpu"`, so they never hold VRAM and clearing them on
   unload would free nothing. Erasure is `/xtts/evict-voice`'s job alone,
   unconditional on load state — so a revoked voice cannot render through
   the cache regardless of whether the engine happens to be loaded.
6. **`provenance` is never inferred from a name prefix.** A `qwen-`/`xtts-`
   prefix identifies the *slot*, not the *provenance* — `cloneStorageKey`
   returns the same shape for `cloned` and `designed` entries alike.
   Anything that branches on failure policy must read `provenance`, never
   the key shape.
7. **The Coqui-availability signal is a wire fact, not a local heuristic.**
   `coqui_weights_present` on `/health` mirrors the pre-existing
   `qwen_weights_present` field exactly; the local-disk-stat fallback is
   retained only for talking to an older sidecar that doesn't send the new
   field, never preferred over it when present.
8. **Per-arm VRAM eviction is policy-scoped, memoised once per chapter, and
   scoped to the pre-pass only.** The leading/trailing coqui↔qwen evict
   hooks each run from *inside* their own resolver arm's existing
   `try`/`catch` — cloned's evict failure is fail-loud, designed's is
   fail-soft — never a single shared eviction call whose failure mode is
   ambiguous between the two policies. Memoisation is per-chapter: a
   chapter with 8–15 in-chapter designed speakers pays the evict cost once,
   not once per character. **The guarantee does not extend past the
   pre-pass's own return** — this is stated explicitly in the code's own
   comment, not just inferred. Two gaps this leaves open by design: **(1)
   the anchor group** rendered immediately after the pre-pass returns can
   still reload XTTS, so the pre-pass's own VRAM discipline doesn't cover
   the very next synth call; **(2) two books on one card** — this hook has
   no cross-book awareness, so a second book's chapter starting its own
   pre-pass while the first book's anchor-group render still holds Coqui
   resident is not accounted for at all. Neither is a regression (nothing
   evicted either before this wave); both are the honest boundary of what
   Task 22 actually closes.
9. **The narrator stub resolves its real cast row before any resolver runs
   (Task 23).** An orphaned-`characterId` narrator with a cloned/designed
   voice is looked up by its real uuid, not treated as a synthetic stub with
   no consent state — closing a blind spot the union-filter widening in
   Task 20/20a would otherwise have inherited.
10. **`TtsEngine` has no `'xtts'` member.** The engine is `'coqui'`; `xtts`
    is only the manifest slot key, the artifact-directory name, and the
    `cloneStorageKey('coqui', uuid)` storage-key prefix. Writing `'xtts'`
    into a `TtsEngine`-typed field anywhere is a type error and a
    misunderstanding of the layering — the single most common mistake this
    wave's own reviewers had to correct.

## Test plan

### Automated coverage

- Pytest sidecar (`server/tts-sidecar/tests/test_xtts_clone_voice.py`) — the
  full `CoquiEngine.clone_voice`/`synthesize`/evict surface: config-faithful
  latents derive against the real installed `xtts.py` signature (including
  the `max_ref_len` → `max_ref_length` rename trap), fail-loud on a missing
  `.pt`, the `language in config.languages` guard (including the upstream
  `zh`-always-passes quirk), the epoch-guarded cache (a re-clone of the same
  `voice_id` invalidates a racing render's stale latents — proven by a
  genuine `threading.Event` interleaving test, not a sleep), and the
  three-artifact purge set.
- Pytest sidecar (`server/tts-sidecar/tests/test_xtts_clone_voice.py`,
  Task 11a) — an evict landing while a forward is already past
  `_load_voice_latents` still completes (documents the non-zero
  revoke-to-silence bound); an evict landing before that point is
  epoch-rejected. Both reproduced empirically (a scratch-sandbox rebuild of
  the pre-fix tree, not just "review says so").
- Pytest sidecar (`test_install_state.py`, Task 19) — `coqui_weights_present`
  present/absent/true/false branches, and independence from
  `coqui_package_installed`.
- Vitest server (`server/src/workspace/purge-clone-artifacts.test.ts`) —
  erases all three xtts artifact paths incl. the reference-audio temp WAV,
  wired into both revoke and delete, ordering (files first, sidecar evict
  last) preserved for both engines.
- Vitest server (`server/src/tts/clone-voice-resolver.test.ts`) — the
  classifier and both orchestrators now run parametrically over `'qwen'`
  and `'coqui'`; the designed-coqui arm's narrower fail-soft rules (`ptExists`
  gates BOTH soft-fail branches so a working `.pt` is never downgraded to a
  catalogue voice on a transient derive failure); the removal set is
  provably equal to the selection set (two characters sharing a uuid, only
  the designed slot dropped).
- Vitest server (`server/src/tts/synthesise-chapter-cloned-resolver.test.ts`
  / `synthesise-chapter-designed-resolver.test.ts`) — a coqui-routed cloned
  character fails the whole chapter fast on Broken; a coqui-routed designed
  character with a forced derive failure still renders the chapter on the
  catalogue voice (D-F, the acceptance sheet's starred item); the
  per-chapter evict-before-first-derive memoisation (same-arm AND cross-arm:
  cloned pays once, designed reuses).
- Vitest server (`server/src/routes/voice-library.test.ts`, Task 24) — a
  cloned voice assigns to a coqui-routed character and writes both
  engine-correct slot names; a designed entry with a retained clip also
  writes both; a designed entry with **no** retained clip writes only the
  qwen slot (byte-for-byte pre-wave behaviour); `variants` cleared on both
  slots; the read-modify-write window stays hoisted above the async work so
  it does not reopen the cast.json clobber class Task 14 closed.
- Playwright e2e (`e2e/voice-library.spec.ts` / a Coqui cast/audition spec,
  Task 30, headline case added Task 41) — **covers both the assign-time
  rejection path AND a successful Coqui assign.** `_mockAssignGuardError`
  (`src/lib/api.ts`) was re-mirrored against the real `/assign` route's
  current guard order (revoked → not-ready → wrong-*non-clone-capable*-
  engine) — it rejects only an engine that is neither Qwen nor Coqui, so a
  cloned voice with a ready `xtts` slot now assigns cleanly to a
  Coqui-routed character in the mock. Step 7 drives exactly that: it selects
  Coqui as the character's engine, assigns `lib-cloned-demo` (the fixture
  Task 29 gave a ready `xtts` slot specifically for this), and asserts the
  assign succeeds with no error surfaced — the headline "assigns on Coqui
  and succeeds" case. This bullet itself used to claim the opposite (no
  Coqui-success coverage existed) — that was exactly this wave's own
  signature defect class ("an artifact asserts what its source no longer
  says") reproduced inside its own plan; corrected here rather than left
  standing. A real browser-level walkthrough on live hardware (not the mock)
  is still what Section E's E-01 (on-box) exists to close.
- Pytest sidecar golden gate (`server/tts-sidecar/tests/golden/test_cross_engine_sanity.py`,
  Task 31) — `test_coqui_sanity` now actually runs on a Coqui-only box (an
  `import TTS` probe replaces a Kokoro-shaped weights-path check that never
  fired for Coqui); new `test_xtts_clone_sanity`
  (`GOLDEN_XTTS_CLONE=<voiceUuid>`) and `test_xtts_designed_sanity`
  (`GOLDEN_XTTS_DESIGNED=<voiceUuid>`) — loose format/RMS/duration checks
  plus a long-sentence case (the shape that would have caught the
  `enable_text_splitting` crash), gated behind real weights and exercised
  only their SKIP path on this dev box (see Owed acceptance).

### Manual acceptance walkthrough

Scripted in full, with copy-pasteable PowerShell and expected artifact
listings, as **Section E** of
[`docs/testing/fs38-wave3-onbox-acceptance.md`](../testing/fs38-wave3-onbox-acceptance.md)
— the same run sheet 267/268's Sections A–D already cover, extended rather
than duplicated. Run it against a real Coqui-capable sidecar (a Russian or
other non-English book is the natural fixture, since that's the common case
that routes to Coqui today).

## Owed on-box acceptance

> **ATTEMPTED 2026-07-29 — BLOCKED, none of E-1…E-7 discharged.** First on-box
> run, SHA `2503bca6`. Coqui/XTTS **cannot load in a sidecar that has already
> served ECAPA `/embed`** (`ImportError: Lazy import of
> LazyModule(…speechbrain.integrations.k2_fsa)` → `RuntimeError: Failed to import
> coqui-tts`, surfaced as a bare 500); a freshly-started sidecar returns a clean
> 409 instead. Since cloning **always** calls `/embed` for the fidelity check,
> the natural clone→render-on-Coqui sequence trips it. Filed as **#1944**, which
> also covers two secondary defects: `/health` reports
> `coqui_package_installed: true` from a spec probe that never imports (this is
> how the run was mis-scoped as unblocked), and the `RuntimeError` text blames a
> missing PyTorch when torch is installed and Qwen is rendering on GPU in the
> same process.
>
> E-01 was attempted: the Coqui splice reported `splice_complete` but wrote **no
> `voices\xtts\` artifacts** and left `characterSnapshots.wren.voiceEngine` as
> `qwen`, because the character's own `ttsEngine: 'qwen'` overrides the requested
> `modelKey`. To retry, flip the target character's engine to coqui (or use the
> Russian Coalfall twin) **and** start from a sidecar that has never called
> `/embed`. **Reassuringly, no silent substitution occurred** — the resulting
> audio still measured as the cloned speaker (0.66 / 0.61 vs the human source),
> so the never-substitute guarantee held even on the path that failed to reach
> XTTS. E-08 (dual-slot provenance-gated assign) **did pass**, exercised from the
> Qwen side via run-sheet B-07. Details in
> [`docs/testing/fs38-wave3-onbox-acceptance.md`](../testing/fs38-wave3-onbox-acceptance.md) §7
> and register row A1.

None of the items below can be settled from a CI box — they need either a
real GPU running the real sidecar, a real coqui-tts version bump, or a human
ear. Tracked here rather than silently dropped; **not a merge blocker** per
CLAUDE.md's Before-shipping checklist step 3.

- **E-1 — Designed voice vs. stock catalogue, judged by ear (D-B's open
  question).** Cast a designed voice on a Coqui-routed book, force a derive,
  and listen: does the synthetic-clip→latents derive genuinely sound closer
  to the designed persona than the stock `COQUI_PROFILE_VOICES` entry it
  replaces? This is the check the spec flagged as "quality-unvalidated" when
  scoping D-B, and format-level CI assertions (RMS/duration/no-crash) can
  only prove the audio isn't broken, never that it sounds right. Scripted as
  the Section E starred item.
- **E-2 — Golden gate real-voice pass path, unproven on this box.**
  `test_xtts_clone_sanity`/`test_xtts_designed_sanity` (Task 31) only ever
  exercised their SKIP branch here — no cloned `.pt` existed on this
  machine to gate `GOLDEN_XTTS_CLONE`/`GOLDEN_XTTS_DESIGNED` open. The tests
  themselves are real (loose-check pattern, long-sentence case, `_assert_sane`
  already asserts `substituted_from is None`), but their genuine PASS path
  has never actually executed.
- **E-3 — coqui-tts version-bump staleness detection, on a real bump.** The
  whole point of Task 18/19's staleness recompute is that an artifact
  derived under coqui-tts version N is (or isn't) safe to keep serving under
  N+1 — that premise has never been checked against a real version bump on
  a live box, only against a synthetic `currentArtifactVersion` mismatch in
  unit tests.
- **E-4 — `importlib.metadata.version("coqui-tts")` on the AMD/ROCm profile.**
  If it returns `None` there (a real possibility for a ROCm wheel with
  different package metadata), coqui staleness detection stays silently
  inert on that profile only — everywhere else it's live. Needs a ROCm box.
- **E-5 — A corrupted `.json` sidecar manifest, on real disk.** The
  fail-loud path for a coqui voice manifest that fails to `json.load` at
  render time has unit coverage against an injected read failure, but not
  against a genuinely hand-corrupted file on a real filesystem (permissions,
  partial write, encoding — the class of thing that only happens on real
  disk).
- **E-6 — sidecar-side derive WRITE path vs. Node-side READ path, on a real
  round trip.** Task 18 fixed the Node READ side to look for a coqui
  artifact under `xttsVoiceLatentsPath`; whether the sidecar's derive
  actually WRITES there was verified this wave only **statically** (both
  the `nanoid()` and `crypto.randomUUID()` mint-site alphabets are strict
  subsets of the Python sanitizer's allowlist, so it's a no-op on both
  sides for every id this codebase mints) — never exercised via an actual
  live derive-then-classify round trip on hardware. If they ever disagree
  in practice, every classify sees a missing artifact and re-derives on
  every chapter of every book, so this is worth a real confirmation, not
  just a paper one.
- **E-7 — does an undetected coqui-tts version mismatch self-heal or loop?**
  The equivalent Qwen-side residual (Task 19) was proven bounded — a stale
  `coquiVersion` stamp converts "loops forever" into "self-heals after at
  most one spurious re-derive," because the re-derive itself writes a fresh
  version stamp. The Coqui side inherits the identical code shape, but that
  specific bounded-not-infinite property has not been independently
  confirmed for Coqui on real hardware — it is inferred from code symmetry
  with the Qwen case, not observed.

## Known limitations

> **This list is not exhaustive.** Every task-level review on this branch
> left a roll-up of deferred Minor findings (M1–M24 in the implementation
> ledger) for GATE 1 (a whole-branch review) to triage. **GATE 1 has since
> run and closed a cluster of them** — the persona-redesign provenance gap
> (the most serious finding on the branch: `/redesign`/`/promote` could
> silently overwrite a cloned voice's identity with a stranger's), a
> crash-orphan artifact sweep, several remaining case-fold gaps, a
> fail-soft fix for a designed Coqui slot that outlives its library entry,
> the My-voices card's Preview button preferring a ready engine over always
> Qwen, and half a dozen smaller `CoquiEngine` hardening fixes — see the
> "GATE 1 whole-branch review" entry in `docs/release-notes-next.md` for
> the full account. **GATE 2 (independent review) and GATE 3
> (verify/push/PR/CI) have not run.** Roughly five of the M1–M24 Minors were
> already folded into the items below because they were judged
> consent-adjacent or otherwise load-bearing enough to record early; whether
> GATE 1's own findings (numbered separately, C1–C5/F1–F2/M-1–M-6/MIN-1–MIN-6
> in its review report rather than the M1–M24 ledger) also discharge any of
> the remaining ledger entries has not been cross-checked here — this list
> should still not be read as the ledger's replacement. A future reader who
> wants the full picture needs the ledger itself.

- **(a) All three of the plan's originally-not-landed tasks have since
  landed** (Task 27 as of `b1685fb5`, most recently) — each closed a
  narrower-than-first-thought hole its own fix round then found; those
  follow-on holes are also closed except where noted below.
  - **Task 10a landed** (`493d6b8f` + a same-day fix round) — the
    manual-link consent hole (`voice-override-linked.ts` accepting an
    arbitrary client-supplied coqui slot name) is **closed**. The guard
    derives its reserved-prefix test from `manifestSlotFor(engine)` (no
    hardcoded `'xtts-'`/`'qwen-'` literal) and — closing a review-caught
    bypass — the prefix comparison is **case-folded**: the original guard
    was case-sensitive while the sidecar's filesystem lookup is not, so
    `name:'XTTS-<uuid>'` would have sailed past a case-sensitive check on
    NTFS/APFS. [#1884](https://github.com/dudarenok-maker/Castwright/issues/1884)
    is closed. **That fix's own review found a wider hole it did not
    close — since fixed in a follow-up (`225274c1`, "keep voiceUuid
    server-owned and reject foreign clone keys on a cast save")**: `PUT
    /api/books/:bookId` with `{slice: 'cast'}` used to persist the client's
    cast wholesale with no clone-key or provenance guard at all, and
    `voiceUuid` was not pinned to the on-disk value — a client could restamp
    `voiceUuid` and the matching engine-slot name in two requests through
    this route directly, without needing `voice-override-linked.ts` as an
    intermediate step. `server/src/workspace/preserve-cast-voices.ts` now
    pins `voiceUuid` to the existing on-disk value unconditionally
    (`preserveDesignedVoicesOnCastWrite`) and `rejectForeignCloneKeys`
    throws (refusing the whole wholesale write) on any incoming
    `libraryUuid` or clone-engine-prefixed `name` that doesn't match what
    this exact character already owns on disk — both wired into
    `book-state.ts`'s cast-write handler. Filed as
    [#1899](https://github.com/dudarenok-maker/Castwright/issues/1899), fixed
    on this branch — closes when this PR merges.
  - **Task 14a landed** (`1bed9ed8`) — a failed/timed-out sidecar evict on
    revoke is no longer invisible: `artifactPurgeFailedPaths` now reports it
    instead of the old bare `catch {}`.
    [#1886](https://github.com/dudarenok-maker/Castwright/issues/1886) is
    closed. Two Medium findings from that fix's own review are worth
    tracking even though they didn't block the fix: **(1)** a stopped
    sidecar (autostart off) reports the same "purge incomplete" signal as a
    genuine evict failure, even though a non-running sidecar has no
    in-process cache to leak from — the signal can cry wolf on a common,
    benign case; **(2)** the fix's `/revoke`-only scope was justified on
    blast-radius grounds the review found backwards — after `/revoke` the
    entry survives so a second revoke can retry the purge, but after
    `DELETE` (not covered by this fix) the manifest is gone with no way to
    retrigger, so `DELETE` arguably needs the fix *more*, not less.
  - **Task 27 landed** (`b1685fb5`, "audition a library voice on a chosen
    engine") — `POST /:voiceUuid/sample` no longer hardcodes a Qwen voice
    name/model key/cache scope. `modelKey` now selects the engine to
    audition; `voiceName`/`cacheScope` are derived via the shared
    `cloneStorageKey(engine, voiceUuid)` (never hand-built), so a
    Coqui-cloned card's Play button auditions the Coqui artifact instead of
    always the Qwen one, and no longer 409s just because the Qwen artifact
    happens to be stale while the Coqui one is ready. Filed as
    [#1887](https://github.com/dudarenok-maker/Castwright/issues/1887), closed.
- **(b) The synthetic-clip→latents quality claim is delivered but validated
  only at format level in CI.** Format-level checks (RMS/duration/no-crash)
  can prove a designed-voice-on-Coqui derive is not broken; only a human ear
  can judge whether it sounds better than the stock catalogue voice it
  replaces. The listening test is on-box only — see Owed acceptance E-1.
- **(c) Already-rendered chapter audio is not erased on revoke.** A
  deliberate product decision carried unchanged from 268, restated here so
  Property 2's "erasure is total" is never read as unqualified.
- **(d) Cross-process voice-library entry writes are still unserialized.**
  Two separate `node` server processes sharing one workspace can still race
  each other — the per-uuid lock added by Wave 3c Task 14 (`updateEntry` /
  `withEntryLock`) serialises in-process only. Cross-process is the one
  remaining gap, and it is out of scope, the same carve-out #1826 has always
  carried. Within a single server process the entry-write race is closed:
  `guardPostDeriveWrite` (inherited from 268) closed the seconds-wide
  GPU-derive window, and Task 14 closed the millisecond one between a re-read
  and its write.
- **(e) A Coqui clone reserves VRAM against the plain `coqui` engine
  footprint** — Task 11's settled simplification; there is no
  clone-specific admission tier, mirroring how a Qwen clone reserves against
  the plain `qwen` footprint.
- **(f) ~~The splice/repair path's `clearMismatchedDesignedVoices` call is
  asymmetric.~~ CLOSED on this branch.** All three routes now call it:
  `generation.ts`, `chapter-splice.ts`, and — since `d8b34278` /
  `f879407c` — `chapter-qa-repair.ts`, which also emits the matching
  `warning` SSE frame. The frontend now reads that frame on every one of the
  three streams: `generation-stream-runner` already did, and the splice and
  QA-repair consumers were added afterwards (the QA-repair endpoint had no
  frontend consumer at all until then). [#1889](https://github.com/dudarenok-maker/Castwright/issues/1889).
- **(g) ~~`voiceSubstitutedFrom` is not carried through a re-record merge~~
  CLOSED.** `[ADV-H6]` — the per-line diagnostic field that records when a
  rendered line used a substituted voice did not survive the re-record/merge
  path that folds a repaired line back into a chapter's segment list.
  Root cause was produced-but-dropped (shape (a), not (b)):
  `synthesiseChapter` (`server/src/tts/synthesise-chapter.ts`) always
  computed the field correctly per segment, but it was dropped at three
  separate points downstream — both repair routes' inline `synth` closures
  (`server/src/routes/chapter-splice.ts`, `chapter-qa-repair.ts`, the latter
  also in its local `best` take-tracker) never read it off the fresh
  segment, and `buildSynthReplacements`'s `freshVerdict` construction
  (`server/src/audio/build-synth-replacement.ts`) never carried it into the
  `SegmentReplacement` the splice engine merges (`server/src/audio/
  splice-chapter.ts`). Fixed by threading it through all four sites —
  unconditionally, unlike `voiceName`/`baseVoiceName`'s omit-when-absent
  rule, since a re-record always has a definite substitution answer and an
  omitted key would let a clean take's merge preserve a stale prior
  substitution flag. Filed as
  [#1888](https://github.com/dudarenok-maker/Castwright/issues/1888), fixed
  on `fix/server-substitution-provenance` — closes when that PR merges.
  **Scope caveat — the merge is fixed, the diagnostic is not yet universal.**
  On the **batched** synth path the field is never *produced* in the first
  place: `SynthesizeBatchOutput` (`server/src/tts/index.ts`) has no field to
  carry it, unlike `SynthesizeOutput`, and the per-group scatter in
  `synthesise-chapter.ts` rebuilds each result as `{ pcm, sampleRate }`. That
  path is the default for a real render (Qwen, `tts.batch.size` 32), so most
  body groups still persist no substitution provenance regardless of this
  fix. Closing that needs an interface change to `SynthesizeBatchOutput` plus
  a per-item sidecar batch response contract — tracked separately as
  [#2033](https://github.com/dudarenok-maker/Castwright/issues/2033). Read
  this item as "the re-record merge no longer drops it", not "the diagnostic
  now works everywhere".
- **(h) The manual cast-link consent bypass (copy direction, linked copies of a clone included) is closed;
  the destructive-path gap in the same file is now closed too.** `[ADV-M4]`
  The two copy-direction bypasses this item originally described are both
  fixed: `cast-link-prior.ts:193-197` now carries a
  `sourceIsCloned`/`targetIsCloned` fail-safe guard (`characterHasClonedSlot`)
  refusing to denormalise a cloned slot across a manual link in either
  direction, and `series-reuse-link.ts`'s own denormalise call (via
  `resolveReusedVoiceFields`, `hydrate-reused-voice.ts:107/147/179`) now
  guards both the starting character and the terminal chain source the same
  way. Adjacent to but distinct from Task 6a's force-to-Qwen fix (that closed
  a different interaction on the same file). Filed as
  [#1885](https://github.com/dudarenok-maker/Castwright/issues/1885), fixed
  on this branch — closes when this PR merges.
  **The separate, destructive-direction gap in the same file is now closed
  too**: `series-reuse-link.ts`'s `clearStaleLink` used to unconditionally
  delete `overrideTtsVoices`/`voiceStyle`/`ttsEngine`/`voiceUuid` on any
  `voiceState: 'reused'` character when its link went stale, with no
  `characterHasClonedSlot` guard — so a user's own cloned assignment onto a
  `reused`-state row (e.g. via `POST /:voiceUuid/assign`, which never touches
  `voiceState`) was silently erased the next time `pruneStaleReuseLinks` found
  the link stale, and the character reverted to an ordinary designed voice.
  `clearStaleLink` now carries the same `characterHasClonedSlot` guard: it
  still clears the dead link's `matchedFrom`/`matchFactors`, but preserves a
  cloned character's voice fields instead of erasing them.
  A linked copy of a cloned library voice (#5766: a `designed`-labelled slot whose library entry is `cloned`) is refused on the same footing (#5811, owner decision 2026-12-13), at two seams. (1) The hydration source gate (`resolveReusedVoiceFields`, `server/src/tts/hydrate-reused-voice.ts`) refuses it because `createWorkspaceCastLoader` (`hydrate-reused-voice-workspace.ts`) relabels the source characters `cloned` in memory before they are memoised; that relabel fails CLOSED when the library entry cannot be read while the voice's `.pt` exists, as `voice-library.ts`'s save-to-library gate does, but ONLY on the paths that SAVE a copy of the voice: the analysis-time series link (`series-reuse-link.ts`) and the book-state PUT denormalise (`book-state.ts`) opt in with `createWorkspaceCastLoader({ failClosed: true })`. **Render-time hydration (generation, chapter-splice, chapter-qa-repair, the voices listing) stays fail-open, as on main**, so a transient manifest read error never turns a designed library voice into a Kokoro fallback chapter. (2) the hand link (`prepare-link.ts`, used by `cast-link-prior.ts`) runs the same relabel on a COPY of the source and target rows before `characterHasClonedSlot`, never in place (`mergedTarget` shares `overrideTtsVoices`, so an in-place relabel would save `provenance: 'cloned'` into book 1); an unreadable manifest with the `.pt` present is a retryable 503 that writes nothing (the `voice-library.ts` precedent), not a 200 with a silently missed adopt. The stale-link prune (`applyStaleLinkPrune`, now async, in `series-reuse-link.ts`) is covered by the owner decision of 2026-12-13 (#5858): it relabels a COPY of the row's slot with `markLinkedCloneSlots` (`failClosed`, because the prune is destructive), keeps the voice fields of a pre-fix linked-copy row, clears only the dead link, and never persists the relabel. Existing book-2 rows that received a linked copy before #5856 are not migrated; a revoked copy stops the chapter per #5789. Pinned by `hydrate-reused-voice-workspace.linked-clone.test.ts`, `series-reuse-link.linked-clone.test.ts` (including the #5858 stale-link cases), `analysis-cast-io.test.ts` (the #5858 cases), `synthesise-chapter-linked-clone-copy.test.ts` (the revoked-row case in book 2), the `#5811` block of `cast-link-prior.test.ts`, and the call-site pins in `hydrate-call-sites.guard.test.ts`.
- **(i) `spawn-sidecar.ts`'s `XTTS_VOICES_DIR`/`QWEN_VOICES_DIR` now route
  through `paths.ts`'s helpers — closed.** (`920bed07`, "route sidecar
  voice-dir env vars through the paths helpers".) They used to be literal
  `join(...)` calls, byte-identical to the helpers' output but able to
  silently diverge from them over time — now they call `qwenVoicesDir()`/
  `xttsVoicesDir()` directly, so a future change to either path helper
  can't leave the sidecar writing artifacts purge cannot reach. Filed as
  [#1890](https://github.com/dudarenok-maker/Castwright/issues/1890), fixed
  on this branch — closes when this PR merges.
- **(j) A legacy qwen slot with a `libraryUuid` and no `provenance` field
  is now revocation-checked; this was a real gap, now closed.**
  `characterHasClonedSlot`'s pre-pass filter correctly requires
  `provenance === 'cloned'` (matching the pre-3c behaviour), so this old-shape
  slot used to skip the resolver pre-pass entirely and render straight from
  the voice-library artifact regardless of revocation state. Not a Wave 3c
  regression — the pre-existing filter had the identical requirement.
  `synthesise-chapter.ts:1520-1564` now feeds this legacy shape (a qwen slot
  with a non-empty `libraryUuid` and `provenance === undefined`) into the
  same resolver the cloned pre-pass already uses, reading the raw
  `libraryUuid` the way `pickVoiceForEngine`'s qwen branch does — scoped to
  qwen only, since Coqui's branch has no equivalent bare-uuid exemption to
  close. Filed as [#1891](https://github.com/dudarenok-maker/Castwright/issues/1891),
  fixed on this branch — closes when this PR merges.
- **(k) `npm run test:golden-audio:sidecar` crashes on this dev box**, in a
  sox/PowerShell-stderr interaction on the untouched Qwen probe line —
  reproduces identically on unmodified `main`. The gate is opt-in so nothing
  in CI depends on it, but a gate nobody can execute on their own box decays
  into a gate nobody trusts. Filed as [#1892](https://github.com/dudarenok-maker/Castwright/issues/1892).
- **(l) Two pre-existing fs-60 mixed-engine eviction gaps, both predating
  this wave** (blamed to 245862e0, 2026-07-11, unrelated to Wave 3c). **The
  first is now closed** (`451d3e67`, "keep a failed engine evict from
  aborting a chapter"): `evictCoquiForQwenPhase` is no longer a bare
  top-level `await` with no enclosing `try`/`catch` — it now runs from
  inside `beforeFirstQwenDerive`, memoised once per chapter and invoked
  from within each resolver's own existing `try`/`catch` (fail-loud for
  cloned, fail-soft for designed), the same shape the leading Coqui-side
  evict already had. Filed as
  [#1893](https://github.com/dudarenok-maker/Castwright/issues/1893), closed.
  **The second is now closed too, by two independent mechanisms.**
  [#1894](https://github.com/dudarenok-maker/Castwright/issues/1894)'s
  sidecar half has since **shipped on `main`**: `CoquiEngine.maybe_free_idle`,
  `_synth_in_flight`/`_last_used`, and the VRAM-starved idle reclaim now free
  a resident-but-idle XTTS before reporting `noCapacity` — admission-time,
  demand-driven, and global (it frees XTTS the moment *any* starved GPU
  operation needs the room, on any book). This branch adds a **second,
  complementary** mechanism on top, Node-side (`bd59cae3`, "evict XTTS once
  a chapter's Coqui phase is done"): `synthesiseChapter` now evicts Coqui at
  the one point where "no further Coqui work is queued this chapter" is a
  known fact rather than a guess — the end of the chapter's Coqui phase —
  mirroring the existing Qwen-side evict under the identical mixed-engine
  gate. This is reactive and local (fires at a specific chapter boundary a
  render plan already knows), where main's is idle-driven and global (fires
  on demand, at admission, with no notion of "this chapter's phase ended").
  Both are fail-soft. Keeping both mechanisms rather than consolidating into
  one was a deliberate owner decision — the over-wide regression an earlier
  fix round for this wave had to back out of is exactly the risk a merge
  would reintroduce — and consolidation is filed separately as
  [#1932](https://github.com/dudarenok-maker/Castwright/issues/1932)
  (`side-18`, `type:chore`).
- **(m) A fourth inline copy of the `['narrator', 'char-narrator']` pair — closed.**
  Already duplicated across `tts-voice-mapping.ts`, `routes/voices.ts`
  (`isNarratorId`), and `voice-style.ts` before this wave; Task 23's
  narrator-retarget fix is a fourth. None of the four are exported, so
  centralising means a cross-module export — a wider refactor than this
  wave's surgical-changes scope allows. Filed as [#1895](https://github.com/dudarenok-maker/Castwright/issues/1895)
  and closed by PR [#2009](https://github.com/dudarenok-maker/Castwright/pull/2009)
  (`b913d842`, "centralise the narrator/char-narrator id pair"), which
  exported one shared constant per side (`NARRATOR_CHARACTER_IDS`) and
  converged every site onto it.
- **(n) `voice-library-panel.tsx`'s fire-and-forget `assignVoice` dispatch
  now surfaces a server rejection — closed.** (`3ae7074f`, "surface a
  rejected library assign from the voices panel".) The profile drawer's
  equivalent path was fixed to surface a refusal (part of 268's work,
  pinned by a regression test added in this wave's Task 29); this second
  surface, one panel over, was found but initially left — now the
  `assignVoice(...).unwrap().catch(...)` chain sets a
  `myVoicesAssignError` state and renders it inline, the same class of fix
  Task 29 applied elsewhere. Filed as
  [#1896](https://github.com/dudarenok-maker/Castwright/issues/1896), fixed
  on this branch — closes when this PR merges.
- **(o) An explicit stock-voice pick over a cloned slot still renders the
  clone — the user's choice is ignored, and a real person's voice plays
  instead** `[DELTA-I5]` — **now closed.** The "unassign a library voice"
  affordance this needed was carried forward twice — first to Task 24, then
  to Task 25 — and never actually delivered in either; it landed in the
  follow-up campaign instead (`cd5e91ac` + `839e3a36`, "report the assign's
  written slots and add an unassign route" / "reconcile a library assign
  and ship a Remove voice control"). A new `DELETE
  /api/voice-library/{voiceUuid}/assign?bookId=&characterId=` route clears
  every `overrideTtsVoices` slot on that one character whose `libraryUuid`
  is this voice, never refusing (it destroys no artifact, so it works even
  against a revoked or already-deleted entry), and the profile drawer gains
  a "Remove voice" control that dispatches it. Consent-adjacent: this
  wasn't a substitution *away* from a real person's voice (which Property 1
  already forbade), it was the opposite failure — a user trying to move
  *off* a cloned voice and not succeeding.
- **(p) A revoke's timing guarantee is scoped to the pre-pass, not the
  chapter.** Task 22's per-arm VRAM-eviction discipline (Invariant 8) is
  explicit in its own code comment that it does not extend past the
  pre-pass's own return: the **anchor group** rendered immediately
  afterward can still reload XTTS, and there is no cross-book awareness at
  all for a **second book's** chapter starting its own pre-pass while a
  first book's anchor-group render still holds Coqui resident. Neither is a
  regression — nothing evicted for either case before this wave — but both
  are the honest boundary of what Task 22 actually closes, not an
  oversight to be surprised by later.
- **(q) The assign readiness gate is Qwen-only and over-blocks a
  Coqui-routed assign.** `POST /:voiceUuid/assign` refuses a cloned entry
  whose **Qwen** slot isn't `ready`, even when the character would actually
  route to Coqui and that slot already is. Fail-closed — nothing unsafe
  ships, it just refuses some assigns it could safely allow. Fixing it
  correctly means checking the *routed* engine's readiness rather than
  Qwen's unconditionally, which needs the routed engine resolved before the
  gate runs (currently computed later, once the cast is read) — a per-engine
  readiness rule, not a one-line fix. Filed as
  [#1933](https://github.com/dudarenok-maker/Castwright/issues/1933).

## Out of scope

- **Catalogue rebuild.** Still deferred, per 267/268 — unaffected by this
  wave.
- **A clone-engine picker in the wizard (D-A).** Coqui derives lazily; there
  is no UI to pre-select it.
- **A dedicated VRAM admission tier for a Coqui clone.** See Known
  limitation (e).
- **Three pre-existing gaps that fold into "already tracked elsewhere"**:
  the two engine→modelKey mapper overlap (#1812) and the resolver
  progress-channel gap (#1813), both inherited unchanged from 268; the
  entry-write serialization proper fix (#1826), inherited from 268 — closed
  in-process by Task 14 this wave, with only the intentionally out-of-scope
  cross-process carve-out remaining.

## Ship notes

**Shipped 2026-07-29** via [PR #1936](https://github.com/dudarenok-maker/Castwright/pull/1936),
merge commit `6a2e4e17`. `Refs #624` — fs-38 is multi-wave and Wave 2 remains
deferred, so this is a partial delivery of the epic, matching Waves 3a
([#1807](https://github.com/dudarenok-maker/Castwright/pull/1807)), 3b1
([#1809](https://github.com/dudarenok-maker/Castwright/pull/1809)) and 3b2
([#1827](https://github.com/dudarenok-maker/Castwright/pull/1827)).

**Status stays `active`, not `stable`** — live-GPU acceptance is owed (row A1 of
[`docs/testing/onbox-acceptance-register.md`](../testing/onbox-acceptance-register.md),
criteria in [`docs/testing/fs38-wave3-onbox-acceptance.md`](../testing/fs38-wave3-onbox-acceptance.md)).
This plan is therefore **not** archived yet, following the same convention as
plan 249. It moves to `docs/features/archive/` when that walkthrough runs and
its result is recorded — not before.

**Wave 12 update (2026-09-06/07) — still not `stable`.** Section E is now 8 of
9 discharged (E-01 through E-05, E-07, E-08, E-09 — including the
never-substitute proof even on the path that first failed to reach XTTS).
Only **E-06** remains: judging a designed voice's Coqui derive against the
stock catalogue voice it replaces, by ear (D-B's open question) — its kit is
staged (#2919) but the Coqui-derive half is itself still blocked on GPU
capacity, and no instrument substitutes for the ear judgment either way. Row
A1 also still carries items shared with 267/268 (B-03, B-11, and others) that
this plan does not own outright but that keep the row, and therefore this
plan's archival, from closing. Moves to `docs/features/archive/` only once
E-06 is run and recorded.

### Delta vs. the plan

- **Tasks 10a, 14a and 27 all landed in this same PR**, not a follow-up, along
  with 6a, 8a and 11a — six defects found mid-implementation and folded in
  rather than deferred.
- **Two whole-branch review gates ran, the second blind.** GATE 2's four
  reviewers were given no sight of GATE 1's findings, and turned up 2 Critical,
  11 Important and 10 Minor — including two Criticals GATE 1 had missed: a
  wholesale cast write could still erase a cloned slot, and a voice reachable
  under a non-canonical key survived revoke while the API reported total
  erasure. Both are fixed here, each with a test watched failing first.
- **Owner-decided behaviour added during the fold**, beyond the plan as written:
  a cast PUT restores an omitted cloned slot and refuses a replacement (409); a
  bulk design sweep skips already-cloned characters and names them rather than
  retargeting them off their clone; the #1899 consent refusal returns 409 rather
  than 500.
- **Coqui VRAM eviction ships as two complementary mechanisms**, deliberately:
  this wave's Node-side evict after the last Coqui chapter (reactive, local,
  driven by the generation plan) alongside `main`'s sidecar-side idle reclaim
  from [#1894](https://github.com/dudarenok-maker/Castwright/issues/1894)
  (idle-driven, global, driven by demand at admission). Consolidation is owed
  and tracked as [#1932](https://github.com/dudarenok-maker/Castwright/issues/1932).

### Follow-ups filed rather than folded in

[#1932](https://github.com/dudarenok-maker/Castwright/issues/1932) (consolidate
the two evict mechanisms) ·
[#1933](https://github.com/dudarenok-maker/Castwright/issues/1933) (assign
readiness gate is Qwen-only — fail-closed, so it over-blocks) ·
[#1934](https://github.com/dudarenok-maker/Castwright/issues/1934) (the six
design SSE endpoints are absent from `openapi.yaml`) ·
[#1935](https://github.com/dudarenok-maker/Castwright/issues/1935) (three
controls below the 44 px touch target on tablets). Each was split out on the
fix-now bar rather than by severity: they need a design decision or a
verification pass this PR could not carry.

### Post-ship: #1967 — cloned-voice derive on Coqui failed on static-FFmpeg boxes

Found by the first fs-38 Wave 3 on-box acceptance run against this wave's own Section E (2026-07-31), on `main` @ `b5479e9c`, blocking all nine of that section's items. `clone_voice`'s derive (`main.py:2500-2508`) writes the decoded reference PCM to a temp WAV and hands XTTS the *path*; XTTS's own `load_audio` (`TTS/tts/models/xtts.py`) then re-decodes that WAV through torchaudio's loader, which on torchaudio >= 2.9 dispatches unconditionally to torchcodec — and torchcodec needs FFmpeg's **shared** libraries. The normal Windows install (`winget install Gyan.FFmpeg`, and the one this repo's own docs steer deployers to) is a static build with no `avcodec-*.dll` at all, so every cloned-voice derive on Coqui failed there, surfaced as `derive-failed` wrapped in copy that told the user to "Re-enable **Qwen**" after a **Coqui** failure.

This is exactly the divergence recorded in the correction note on [`2026-07-04-fs38-voices-library-design.md:196`](../superpowers/specs/2026-07-04-fs38-voices-library-design.md): that design specified loading `master.wav` via `soundfile`, with a guardrail test forbidding `torchaudio.load`; Wave 3c instead shipped the path handoff above, and the named guardrail (`test_audio_io_invariant.py`) could not see the divergence because it only scans the sidecar's own top-level source, not a call made from inside the installed `TTS` package.

**Fixed** in [#1967](https://github.com/dudarenok-maker/Castwright/issues/1967) by patching XTTS's reference loader out for the duration of the derive — a new `server/tts-sidecar/xtts_audio_io.py` decodes the WAV with the stdlib `wave` module + NumPy instead, swapped into `TTS.tts.models.xtts` by a scoped context manager inside `_synth_lock` — rather than by switching to `soundfile` as originally specified. `install-coqui.mjs` also gained a post-install verification step that fails the Coqui install outright if a future `coqui-tts` release moves or reshapes the loader this patches. Full design: [`2026-07-31-xtts-clone-torchcodec-ffmpeg-design.md`](../superpowers/specs/2026-07-31-xtts-clone-torchcodec-ffmpeg-design.md); implementation plan: [`2026-07-31-xtts-clone-torchcodec-ffmpeg.md`](../superpowers/plans/2026-07-31-xtts-clone-torchcodec-ffmpeg.md).

This PR also re-derived and re-triaged this wave's `Re-enable Coqui` copy site: the on-box run's [#1936 grep](https://github.com/dudarenok-maker/Castwright/pull/1936) citation for one at `:144` above resolves, on re-derivation, to the `coqui_weights_present` remote-sidecar bug this wave itself fixed (Task 20) — a pre-existing, unrelated "Re-enable Coqui" symptom that occurred when a remote/LAN sidecar's weights were present but a local disk stat said otherwise. It is historical record of that bug, not a stale copy site, and is left unchanged.

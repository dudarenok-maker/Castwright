---
status: active
shipped: null
owner: null
---

# 176 — Per-character re-record / splice (fs-26)

> Status: active
> Key files: `server/src/audio/splice-chapter.ts`, `server/src/audio/finalize-chapter-write.ts`, `server/src/routes/chapter-splice.ts`, `server/src/tts/{mp3,gain-pcm}.ts`, `src/modals/fix-character-audio.tsx`, `src/lib/api.ts`
> URL surface: `POST /api/books/{bookId}/chapters/{chapterId}/splice` (SSE); UI entry on the cast profile drawer
> OpenAPI ops: `POST /api/books/{bookId}/chapters/{chapterId}/splice`

## Benefit / Rationale

- **User:** fix ONE character across rendered chapters without regenerating whole chapters. The headline case: a too-quiet voice (e.g. "Castor") gets a loudness boost in seconds — no GPU, no full re-render. Re-record is there for wrong pronunciation/tone.
- **Technical:** a single byte-range splice engine serves both a no-GPU gain re-mix and a GPU re-record; reuses the existing encode/loudnorm/`.previous.*` machinery, so the A/B + rollback player works unchanged.
- **Architectural:** decode → substitute target segments → re-time → re-encode is a reusable primitive. `buildCharacterSnapshots` is now shared between generation and splice so drift snapshots can't diverge.

## Why loudness ≠ re-record (the core product insight)

Chapter audio is loudness-normalised to a fixed integrated target (−16 LUFS) over the whole chapter. Re-synthesising a character with the same voice reproduces the same *relative* quietness. The fix for "too quiet" is a **per-character gain** applied to that character's segments, then a whole-chapter loudnorm re-pass. Because loudnorm targets integrated loudness with essentially one program-wide gain, boosting a character changes their level **relative to the rest** while the chapter stays at −16 LUFS — exactly the desired outcome. (See `chapter-splice.ts` header + the gain test.)

## Architectural impact

- **New seams:** `spliceChapterSegments` (pure engine), `decodeAudioToPcm` (mp3.ts), `applyGainToPcm` (gain-pcm.ts), `finalizeChapterAudioWrite` (shared encode/persist tail), `buildCharacterSnapshots` (extracted), `chapter-job-coordination.ts` (mutual displacement), `api.streamSplice`.
- **Invariants preserved:** segments-file shape unchanged; `.previous.*` preservation reused verbatim (A/B + rollback); state.json duration/QA stamped identically to a regen; never-cross-language (re-record forces Qwen + forbids the Kokoro fallback on non-English books, like generation).
- **Reversibility:** every splice preserves the prior take as `.previous.*`; reject restores it. The endpoint is additive — no existing route changed behaviour.
- **Deliberate scope cut:** generation.ts still inlines its own encode/persist tail; converging it onto `finalizeChapterAudioWrite` is a follow-up (kept the hot generation path untouched in this PR). `buildCharacterSnapshots` IS already shared.

## Invariants to preserve

1. `secToByteOffset` MUST use `round` (not floor): synthesis stamped `endSec = bytes/(sr*2)`, so `round(sec*sr)*2` recovers the exact byte boundary — floor accumulates drift.
2. Everything outside a replaced segment's byte range is copied **verbatim** from the decoded PCM (head/lead-silence, inter-segment gaps, title beat, tail). The engine never special-cases the title silences.
3. Reassembly integrity: `runningBytes === reassembled pcm.length` (engine throws otherwise; pinned in `splice-chapter.test.ts`).
4. `decodeAudioToPcm` MUST force `-ar <segments.sampleRate>` so the decoded grid matches the timings the cut points are computed from.
5. Gain is sample-count-preserving (`applyGainToPcm`), so a remix never shifts downstream timings or changes duration.
6. A splice and a full regen of the same chapter mutually displace each other (`chapter-job-coordination.ts` + `abortInFlightChapterJob`) — they must never both write the chapter's files.
7. The splice and audio-QA repair routes MUST call `assertDecodedBaseMatchesSegments` right after decoding the base, so a decode shorter than its segments is refused before any offset is applied (#5593). In the splice route that is also before `abortInFlightChapterJob`: a refusal advising "generate the chapter again" must not first kill the running render that would fix it (M2).
8. A re-recorded segment takes the new take's `textHash`, `instructHash`, `decodeCapHit` and `quarantined` (`renderStamps`), and one the take does not set is removed; a remix and every untouched segment keep theirs. The hashes are never recomputed outside `synthesiseChapter` (#6724). Exception: while a speakable sentence (`buildSentenceGroups`) is in no segment (a split line, or a line put back after the render), a re-recorded segment is stamped `missing-audio`, which no text hashes to, so the chapter reads as edited and caption export is refused. Pinned by `server/src/routes/chapter-splice-rerecord-stamps.test.ts`.
9. The open app reads a chapter's `renderedSpeakersByChapter` / `renderedTextByChapter` / `renderedInstructByChapter`, and the chapter's `audioRenderedAt`, again when its audio changes (`src/store/rendered-stamps-refresh.ts`): splice, repair, finished generation, Accept, Reject, restore. The stamp moves back to an older server time only after Accept, Reject or restore. Otherwise the server's time replaces the row's only when newer, so the client's stamp from a re-record or repair stays (also while "take details pending" leaves the server on the old one); a client clock behind the server still takes the server's. The "reassigned" caption compares the stamp with the change log. A replayed, already-done chapter is not read. A failed read's chapters are applied by the next one that lands. A restructure re-hydrate takes all three maps from its fresh read. Pinned by `src/store/rendered-stamps-refresh.test.ts`, `src/views/generation.rendered-mark.test.tsx`, `src/views/restructure.render-maps.test.tsx` and `e2e/character-splice.spec.ts`.

## Test plan

Automated:
- `server/src/audio/splice-chapter.test.ts` — timing/duration integrity, gap reconstruction, downstream shift, drift round-trip, invariant, validation.
- `server/src/tts/gain-pcm.test.ts`, `decode-audio-to-pcm.test.ts` — real-ffmpeg gain math + decode round-trip.
- `server/src/audio/{character-snapshots,build-synth-replacement}.test.ts` — shared snapshot shape + re-record replacement wiring.
- `server/src/routes/chapter-splice.test.ts` — remix route end-to-end (target region louder, `.previous.*` preserved, duration unchanged) + validation + graceful re-record failure paths; `'fs-10 title-led index mapping'` pins the route's own `segmentIndices`→on-disk-array resolution (title-led fixture: index 1 succeeds on the body line, index 0 is rejected title-only).
- `src/modals/fix-character-audio.test.tsx` — candidate filtering, one splice per chapter, pending revisions, remix vs re-record args.
- e2e: `e2e/character-splice.spec.ts` (mock mode) — open cast profile → Fix audio → Loudness → apply → completion.

Manual (owed — live GPU + sidecar):
- Rendered book → Castor profile → Fix audio → +3 dB → all chapters → confirm. Verify each chapter's Castor segments get louder, duration unchanged (gain), `.previous.*` written, A/B audition works, chapter loudness stays ≈−16 LUFS (`ffprobe`/lufs sidecar). Then re-record one chapter's Castor lines: verify timing integrity (downstream shift, no seam, no doubled title). Canonical manuscript per CLAUDE.md.

## Ship notes

Merged to `main` 2026-06-03 via **PR #500** (merge commit `25bf3aa`). `Refs #480` — fs-26's substantive capability (per-character remix + rerecord engine, route, cast-drawer UI) shipped; the literal line-level Listen-view per-sentence entry stays open under #480. Status remains `active` (not `stable`) until the owed **live-GPU re-record acceptance** runs (remix/gain validated with real ffmpeg in CI; the GPU synth path needs a sidecar run on the canonical manuscript). Follow-up `srv-29` (#501) tracks converging generation.ts onto `finalizeChapterAudioWrite`.

**Polish round 2026-06-03 (post-merge follow-ups):** (1) **bug** — re-record now skips the title beat (`kind:'title'`, empty `sentenceIds`) so picking the narrator can't splice silence over the chapter title (`isRerecordableSegment`). (2) the Listen row refreshes immediately on splice — `chaptersActions.markChapterAudioUpdated` bumps duration + an `audioRenderedAt` stamp, and the mini-player cache-busts the audio URL with it (so a gain remix, which keeps the same URL + duration, still reloads fresh bytes). (3) the per-chapter batch moved out of the modal into `splice-runner-middleware` + a `splice` slice, so it survives the modal closing and surfaces a global progress toast; the modal is now a dispatcher that tracks its batch by id. (4) the modal warns the gain is relative to the current audio (stacks on re-apply) and nudges try-one-chapter-first. (5) a full-run mock e2e (`cc`/Eliza) clicks apply→completion. Remaining: live-GPU acceptance, `srv-29`, and the line-level Listen entry (#480).

**Follow-up round 2026-06-05 (this closes #480):** the line-level Listen-view per-sentence entry shipped — a re-record marker on the Listen MarkersPanel now carries a "Fix this line" action that resolves the marker's timestamp → the chapter segment (`lib/resolve-segment-for-sec.ts`) → `{characterId, segmentIndex}` and opens `FixCharacterAudioModal` pre-scoped to that single segment in rerecord mode (`segmentIndices` threaded through `splice-slice`/`splice-runner-middleware` → `api.streamSplice`); a kind toggle on the panel lets a note become a re-record marker. `srv-29` (#501) also landed (generation.ts converged onto `finalizeChapterAudioWrite` via an `onEncoded` callback), so fs-26's substantive scope is now fully delivered. **Still owed: live-GPU re-record acceptance** — `status` stays `active` until that runs.

**Correction 2026-07-24 (fs-10 / #412):** the marker → `segmentIndex` →
`segmentIndices` chain described above was off by one for every chapter with a
voiced title beat. `resolveSegmentForSec` returns a position in the *published*
`ChapterAudio.segments` array, but `chapter-splice.ts` resolves `segmentIndices`
against the *on-disk* array — and the chapter-audio route was filtering the
`kind: 'title'` row out of the published one. "Fix this line" therefore targeted
the line **before** the marked one: silently re-recording the wrong line when
both belonged to the same speaker, and failing with `"segmentIndices must all
belong to the character in this chapter."` at a speaker boundary or `"No
re-recordable lines for this character in this chapter (title-only)."` when the
marked line was the chapter's first. fs-10 removed the filter (the two arrays
are now index-identical, pinned by a `sentenceId`-matched assertion in
`server/src/routes/chapter-audio.test.ts`) and taught the resolver to skip title
rows without renumbering. Anything that re-filters the published array
reintroduces this bug.

The index-alignment guarantee is pinned by four links, not two: the
chapter-audio route test (`server/src/routes/chapter-audio.test.ts` — published
index matches on-disk index by `sentenceId`, both arrays index-identical) →
the resolver test (`src/lib/resolve-segment-for-sec.test.ts` — a marker in the
lead silence resolves past the title without renumbering the rows after it) →
the splice-chapter engine test
(`server/src/audio/splice-chapter.test.ts:224` — `'preserves the title segment
+ its lead silence verbatim when not targeted'`, which builds a title-led array
and asserts the title segment survives a body-line splice byte-identical) →
the splice **route's** own index→segment mapping
(`server/src/routes/chapter-splice.test.ts` — `'fs-10 title-led index
mapping'`, added post-review: a title-led on-disk fixture asserts
`segmentIndices: [1]` targets the first body line while `segmentIndices: [0]`
is rejected with the title-only error). The route-level case closes the one
seam none of the other three touched: `chapter-splice.ts`'s own ownership
check + `isRerecordableSegment` filter over the raw on-disk array, which had
zero coverage before this correction.

**Plan 286 (2026-10):** a splice's A/B entry is recorded by the server at
finalize (`review` with `triggeredBy` `Loudness fix (<first name>)` /
`Re-record (<first name>)`), so the client no longer enqueues a
`splice-<book>-<ch>-<char>` entry or flips it playable, so a splice that
fails leaves no stuck "Rendering…" row. On-box: see the new Group A row (A9's
#3397 gap now points to it).

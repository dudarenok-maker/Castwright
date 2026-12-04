# E5 · fe-39 touch press-feedback — on-box batch 3 result

- **Run date:** 2026-11-29
- **Lane:** `claude`
- **Issue:** Castwright#4927 (parent #4926)
- **Hardware used:** this Windows 11 dev box, browser only. No model, analyzer, TTS sidecar, app server, emulator or phone was started, and no GPU workload was run (the box reports an RTX 4070 Laptop GPU, 8188 MiB).
- **Versions:** Node v24.22.3, `@playwright/test` 1.65.1, Chromium 159.0.8154.6, Vite 8.3.8, Tailwind CSS 4.3.5.
- **Commit under test:** `1567fb10` (local `main`, the base `wt-new` used). `origin/main` was 4 commits ahead; `git diff --stat main..origin/main` listed only `server/` files and the two release-notes files, nothing under `src/`.
- **Worktree / branch:** `C:\Claude\Projects\wt-onbox-batch-3`, `chore/ops-onbox-batch-3`.
- **App mode:** mock mode, frontend only (`node node_modules/vite/bin/vite.js --mode mock`, port 5303, pid 48480; log: `VITE v8.3.8   mock   ready in 4101 ms`). The rail was populated with `window.__SEED_CONTINUE__` (one item, book `sb`, "Solway Bay", chapter 3). Ports 8210 (API) and 9130 (TTS) belong to this worktree and were not started.
- **Profile:** Pixel 7 device descriptor with `hasTouch: true`; in page, `(hover: hover)` = false, `(pointer: coarse)` = true, `maxTouchPoints` = 1.

The register row and the brief agree on what is owed. The row's "Proven so far" line about the "Review ›" chip does not hold up against its own evidence (see below).

## Outcome

The positive control showed **no mid-press style change** in any of nine repetitions. Under the brief's rule the instrument is invalid, so **neither owed bullet has a result**. No bug was filed: nothing here shows the app behaving against the row's criterion.

## Positive control — wizard "Review ›" chip (first row, `#/setup`)

Script: [`e5-touch-probe.mjs`](e5-touch-probe.mjs). One browser instance per mode, control first, touch events only (CDP `Input.dispatchTouchEvent`, `touchStart` held, sampled, then `touchEnd`). 3 repetitions in each of 3 modes.

```
node e5-touch-probe.mjs <worktree> http://127.0.0.1:5303 <outDir> headless-shell 3
node e5-touch-probe.mjs <worktree> http://127.0.0.1:5303 <outDir> new-headless 3
node e5-touch-probe.mjs <worktree> http://127.0.0.1:5303 <outDir> headed 3
```

| Mode | Reps | Samples taken (ms after `touchstart`) | `color` idle / ~150 / ~500 | `:active` |
|---|---|---|---|---|
| headless-shell | 3 | 116–157 and 474–499 | `oklab(0.164546 0.00102162 0.00246866 / 0.4)` at all three | never |
| new-headless | 3 | 104–130 and 441–486 | same value at all three | never |
| headed | 3 | 143–148 and 499–506 | same value at all three | never |

- `backgroundColor`, `borderTopColor`, `opacity`, `transform` and `boxShadow` of the chip and its button were also unchanged. Each JSON records `changedAt150=[]`, `changedAt500=[]`, `instrumentValid: false`.
- A per-animation-frame recorder saw exactly one distinct state between `touchstart` and release in every rep (31–69 frames): `groupActive: false`, `:active` count 0. The count read inside the `touchstart` listener was 0 in all nine reps.
- Event order in every rep: `pointerdown`, `touchstart`, nothing during the hold, then `pointerup`, `touchend`, `mouseover`, `mousedown`, `mouseup`, `click` at release. `:active` first matched on the compatibility mouse events after release, which is not a mid-press touch result.
- Click-through worked: after release the chip was gone and the wizard showed "Step 1 of 8" (`screens/headed-control-review-chip-4-after-short-tap.png`). This is an in-view step change; the hash stays `#/setup`.
- The idle and mid-press screenshots are byte-identical in each mode (SHA-256 prefixes: headless-shell `05AAD5341EE72AFC`, new-headless `8D9A7CE35A4256E1`, headed `ECF2DF8FB4764E02`).

Log excerpt (headless-shell, rep 1):

```
idle t=null color=oklab(0.164546 0.00102162 0.00246866 / 0.4) ... groupActive=false activeCount=0
150  t=116 color=oklab(0.164546 0.00102162 0.00246866 / 0.4) ... groupActive=false activeCount=0
500  t=474 color=oklab(0.164546 0.00102162 0.00246866 / 0.4) ... groupActive=false activeCount=0
changedAt150=[] changedAt500=[] held=672ms
events: pointerdown@null touchstart@0 pointerup@641 touchend@642 mouseover@648* mousedown@650* mouseup@652* click@653*
[continue-play-badge] SKIPPED - instrument invalid (positive control showed no mid-press change)
[add-book-tile] SKIPPED - instrument invalid (positive control showed no mid-press change)
```

## Owed bullets

### 1. "Continue-listening play badge: under touch emulation, pressing it…" — **NOT RUN**

The positive control did not show its change, so the instrument cannot distinguish a working press style from a missing one. The gated script skipped this control. Neither the style change nor the tap navigation is scored.

### 2. "\"Add book\" tile: the same check." — **NOT RUN**

Same reason. Skipped by the gate; not scored.

Disclosure: before the gate was added to the script, exploratory single-rep passes in the three modes also pressed these two controls. Those readings came from the same invalid instrument, are not results, and are not committed.

## Why the instrument fails (diagnostic, not a result for either bullet)

Script: [`e5-instrument-diagnostic.mjs`](e5-instrument-diagnostic.mjs), raw output `instrument-diagnostic.json`. It presses a static page holding one `<button>` with a `button:active` colour rule (no app code), and the control chip. It does not press the two controls under test.

| Variant (headless-shell and new-headless) | Static button mid-press | Control chip mid-press |
|---|---|---|
| `dispatchTouchEvent`, held 2000 ms | no `:active`, no change | no `:active`, no change |
| with `id`, `radiusX/Y`, `force` | no | no |
| with a 1 px `touchMove` | no | no |
| with a page `touchstart` listener | no | no |
| launched with `--touch-events=enabled` | no | no |
| `Input.synthesizeTapGesture`, `gestureSourceType: touch`, 1000 ms | no | no |

24 rows, 0 errors, `activeMidPress` false in all. So on this box CDP-injected touch does not set `:active` during a hold even without the app. The 2000 ms hold also produced no `contextmenu` event; my inference is that Chromium's press and long-press gesture timers do not run for this injected input. The 2026-09-06 "no change" readings used the same primitive, so they should not be read as evidence of a regression, nor of its absence.

### CSS compile check (no touch; not a result for either bullet)

At the end of each probe run, `:active` was forced over CDP (`CSS.forcePseudoState`) on the nearest `.group` ancestor. Identical in all three modes:

| Element | Forced element | Change |
|---|---|---|
| Review chip | `button.group` | `color` ink/40 → `rgb(164, 60, 108)` |
| Play badge | `div.group` (the card, not the button) | `backgroundColor` alpha `0.2` → `0.35` |
| Add book icon | `button.group` | `color` `rgb(15, 14, 13)` → `rgb(255, 255, 255)`; `backgroundColor` `rgb(255, 255, 255)` → `rgb(247, 154, 131)`; `borderTopColor` ink/10 → `rgb(247, 154, 131)` |

This shows only that the compiled variants restyle when `:active` matches. Whether a real touch makes it match on these controls is still unobserved.

## Finding for the fold child: the 2026-08-21 "Review ›" discharge is not supported

- `docs/testing/onbox-wave4-results/step-5d-e5-e7-observations.md` quotes `oklab(0.164546 0.00102162 0.00246866 / 0.4)` as the mid-press `group-active:text-magenta` colour. That is exactly the chip's **idle** colour (`text-ink/40`) measured here; the forced magenta is `rgb(164, 60, 108)`.
- Its `step-5d-e5-e7-screens/e5-results.json` stores `duringPress` only, with no idle sample to compare against.
- Its screenshot `26-review-chip-mid-press-2026-08-21T03-06-35-409Z.png` shows every "Review ›" chip grey.

So the register's "Proven so far" statement of "a measurably distinct mid-press colour" appears to be wrong, and the chip may belong back under "Owed". The click-through part is consistent with this run. The register was not edited.

## What a retest needs (not tried here)

An input path that runs Chromium's real press gesture, validated with the same control first: for example Chrome on the Android emulator driven by `adb shell input swipe x y x y 1000`, or a hand-driven DevTools device-toolbar press (that one is mouse-driven emulation, so the owner would need to accept it). Choosing between them changes the method the brief prescribed, so it was not done in this run.

## Process cleanup

- Vite pid 48480 and its child `conhost` 41112 were stopped; no listener remained on 5303, 8210 or 9130.
- Playwright browsers were closed by the scripts. Some `chrome-headless-shell` processes seen afterwards belonged to another run's script (claude-4922) and were left alone.

**Row verdict: KEEP — still owed: Continue-listening play badge (NOT RUN: positive control showed no mid-press change, instrument invalid); "Add book" tile (NOT RUN: same reason)**

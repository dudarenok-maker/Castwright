# Row B101 discharged, 2026-11-29 (#4920)

Row **B101** (stage-runner extraction behaves identically on a real Ollama daemon and a real Gemini key; [#3084](https://github.com/dudarenok-maker/Castwright/issues/3084), PR [#3349](https://github.com/dudarenok-maker/Castwright/pull/3349)) was discharged and removed from the [on-box acceptance register](../onbox-acceptance-register.md) on 2026-11-29. Group B went from 8 to 7 rows and the owed total from 77 to 76.

The two items the row still owed both passed on 2026-11-29, run by the claude lane:

| item | result |
|---|---|
| A completed current-side run with no `[gemini] generate failed` line | PASS |
| Throttle chip on screen only when the limiter waits | PASS |

The clean comparison of `369b644e` against `802bab81` also passed (6 characters on all 10 counted runs, both medians 78 attributed sentences). Its attributed-sentence item had already left the owed list on 2026-11-28 ([#4953](https://github.com/dudarenok-maker/Castwright/issues/4953)).

## Evidence

- [`comparison/`](comparison/README.md): the clean comparison (#4921).
- [`current/`](current/README.md): the clean current run and the throttle chip (#4922), including where the method differed from the brief.
- Earlier results, including the local Ollama half: [`../onbox-batch-2-results/B101/`](../onbox-batch-2-results/B101/) and [`../onbox-gemini-rerun-results/B101/`](../onbox-gemini-rerun-results/B101/).

The row's last full text, with its two dated run notes, is in git: `git show 6fa38e40:docs/testing/onbox-acceptance-register.md`.

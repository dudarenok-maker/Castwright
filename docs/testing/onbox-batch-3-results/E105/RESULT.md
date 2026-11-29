# E105: ops-72 step and pipeline time budgets, on-box result

- **Run date:** 2026-11-29, about 13:12 to 13:57 local (UTC+11).
- **Lane:** `claude`. Issue #4928, parent #4926.
- **Hardware used:** this Windows dev box (OS build 10.0.26300). No GPU work, no model, no server, no browser.
- **Versions:** node v24.22.3, npm 11.19.1, vitest 5.1.1 (server), PowerShell 7.7.0.
- **Commit under test:** branch `chore/ops-onbox-batch-3` at `61656ac4`, merge-base with `origin/main` `1567fb10`. `scripts/verify-cache.mjs` and `scripts/reap-stale-batteries.mjs` last changed in `75409cc8`.
- **Box load:** not idle. Other worktrees were running vitest batteries throughout. Nothing of theirs was stopped.

## Summary

| Owed bullet | Verdict |
|---|---|
| (1) Step timeout reports `[timeout]` and the whole tree is gone | **PASS** |
| (2) Orphan blind spot reproduced and `runCensus` kill reaps the survivor | **NOT RUN** (cannot be produced as written; see the supplementary variant) |
| (3) Run-level timeout aborts a real `npm run verify` with `[timeout]` | **PASS** |

## How it was observed

A scratch PowerShell harness (outside any checkout) started `npm run verify ...` in this worktree, walked the process tree from its own root PID with `Get-CimInstance Win32_Process` about once a second, and checked every PID it had seen with `Get-Process` afterwards. Box-wide probes excluded the harness's own ancestry.

Probe control, repeated before every saved run (`bullet1-events.log`):

```
13:13:12.676  PROBE CONTROL: box-wide wt probe before any start: 0 match(es)
13:13:14.273  PROBE CONTROL: with idle node pid=33332 running: 1 match(es): 33332
13:13:14.888  PROBE CONTROL: after stopping it: 0 match(es)
```

## (1) "Run a slow fork-pool-heavy step (for example `npm run test:server`) ..." : PASS

Command, with `CASTWRIGHT_STEP_TIMEOUT_MIN=0.2` and `SKIP_CONTENTION_CHECK=1` (so sibling batteries could not double the 12 s budget or drop the pool to one fork):

```
npm run verify -- --steps test:server --no-cache
```

Console (`bullet1-console-markers.log`); no `[retry]` or `[fail]` line appeared:

```
[run] test:server
[timeout] test:server (exceeded budget after 16.1s)
```

Exit code 1. The 16.1 s includes the kill path on top of the 12 s budget.

Tree while alive, 13:13:25 to 13:13:34 (`bullet1-peak-tree.txt`): step root `cmd.exe` 23120, npm 65924, `cmd.exe` 24460, npm 63816, `cmd.exe` 54640, vitest main 22172, forks **39092** and **49588**, vitest watchdog 21168.

The timeout ran `taskkill /PID 23120 /T /F` at 13:13:34.161. Samples (`bullet1-samples.log`):

```
13:13:34.632 t=19.7s alive=16 forks=2
13:13:35.658 t=20.7s alive=7 forks=0     <- only the verify launcher chain and the census's powershell
13:13:36.669 t=21.8s alive=0 forks=0
```

After exit (`bullet1-events.log`):

```
13:13:40.801  FINAL: processes ever seen=20 (forks seen=2)
13:13:40.805  FINAL: Get-Process -Id <all 20 seen pids> returned 0 process(es):
13:13:40.819  FINAL: CIM same-pid-same-start survivors=0
13:13:40.847  FINAL: box-wide wt-onbox-batch-3 probe (own ancestry excluded): 0 match(es)
```

An earlier attempt at 13:12:43 also ended with `[timeout] test:server (exceeded budget after 16.4s)` and left none of its 13 listed PIDs alive. The harness crashed on that attempt (reading a log that did not exist yet), and its console file was overwritten by the saved run, so no raw file backs it.

## (2) "Reproduce the blind spot: start the same step, kill the immediate parent of one vitest fork ..." : NOT RUN

**Reason:** on this stack a vitest fork does not outlive its immediate parent, so there is no survivor for `taskkill /T /F` to miss or for the reaper to reap.

Two runs with `CASTWRIGHT_STEP_TIMEOUT_MIN=0.75`, force-killing only the fork's parent (the vitest main process) before the timeout:

| Run | Parent killed | Time after `[run]` | Both forks first seen gone | Step outcome |
|---|---|---|---|---|
| 1 (`bullet2-run1-events.log`) | 61892 | about 20 s | +52 ms | `[fail] test:server (exit 4294967295, took 21.5s)` |
| 2 (`bullet2-run2-events.log`) | 54844 | about 9 s | +42 ms | `[fail] test:server (exit 4294967295, took 9.9s)` |

```
13:14:39.520  Stop-Process -Force pid=61892 (that process only)
13:14:45.533    vitest-main pid=61892 GONE (first seen gone +51 ms after the kill)
13:14:45.554    fork pid=54032 GONE (first seen gone +52 ms after the kill)
13:14:45.589    fork pid=51824 GONE (first seen gone +52 ms after the kill)
```

(The line stamps are when the 6 s watch loop was reported; the `+N ms` figure is the measurement.)

The step ended before its 45 s budget, so the timeout's `taskkill` never ran.

**Control** (`bullet2-parent-kill-control.log`): plain node, no vitest. A parent starts an ordinary child and a `detached` child, both in a synchronous busy loop, then only the parent is force-killed:

```
before kill: parent=40188 alive=true attached=61712 alive=true detached=48024 alive=true
taskkill /PID 40188 /F exit=0
2 s after kill: parent alive=false attached alive=false detached alive=true
```

So the probe can see a survivor, and an ordinary node child dies with its parent here even when it cannot run any handler. This matches libuv's kill-on-close job object for non-detached children. Vitest 5.1.1 also has its own cleanup (a `disconnect` handler in the worker and a watchdog process). The runs do not show which of these acted first.

### Supplementary variant (not the row's bullet): kill one level higher

Here the process killed was the `cmd.exe /c vitest run` shim, the **parent of the fork's parent**. Then the harness ran the timeout's own `taskkill /PID <step root> /T /F`.

In both runs the vitest main, both forks and the watchdog survived. In both runs the step root had **already exited** when `taskkill` reached it (`ERROR: The process "..." not found`, exit 128), so "survives a `taskkill /T /F` against a live root" was **not** observed. What was observed is that the tree outlived the chain above it and the step timeout.

**Variant run 1** (13:40, `variant-run1-*`):

- Survivors: vitest main 52576, forks 49936 and 56660, watchdog 56060.
- The step reported:
  ```
  [timeout] test:server: 'close' not seen after the kill and 3 re-sweep(s); settling as a timeout without it. Surviving pids still holding the step's pipe: none identified
  [timeout] test:server (exceeded budget after 68.3s)
  ```
  All four were still alive after `verify` had exited (`FINAL: CIM same-pid-same-start survivors=5`, the fifth being the harness launcher's `conhost.exe`).
- Dry census listed two would-reap roots, mine (52576, `allMine=true`) and another worktree's (54212, `wt-sidecar-venv-resolver-siblings`). The kill form was **not run**.
- I polled for a clear list. The vitest main and its listed children were gone by 13:43:36 (last console write 13:43:28), before the list cleared. The reaper census logs under `C:\Claude\Projects\*\logs` show no kill of 52576. Why it ended is not established.

**Variant run 2** (13:53, `variant-run2-*`):

```
13:55:19.403    vitest-main pid=59972 STILL ALIVE 6 s after the kill
13:55:19.433    fork pid=63504 STILL ALIVE 6 s after the kill
13:55:19.468    other-child pid=66628 STILL ALIVE 6 s after the kill
13:55:19.492    fork pid=37524 STILL ALIVE 6 s after the kill
13:55:32.799    dry: 801 processes, 1 would-reap root(s)
13:55:32.866    dry candidate rootPid=59972 node.exe reasons=orphaned-unreachable allMine=true members=59972,63504,66628,37524
13:55:38.826    kill: killed=[59972] failed=[] refused=[] refusedByGuard=[]
13:55:41.651    after census kill, Get-Process on pre-kill pids: ''
13:55:46.089  FINAL: Get-Process -Id <all 23 seen pids> returned 0 process(es):
```

The call was `runCensus({ kill: true, killReasons: ['orphaned-unreachable'] })` from this worktree's script, about 25 s after the parent kill (the dry run took 12 s of that). Two additions for safety: a `killFn` wrapper that refuses any root this run did not start (it refused nothing), and a wrapper around the real process snapshot that tracks which PIDs descend from mine. Full output: `variant-run2-census-kill.json`.

So the manual reaper call does reap a real orphaned vitest tree. Whether this variant satisfies the row's intent is a decision for the row's owner.

## (3) "With a tiny `CASTWRIGHT_RUN_TIMEOUT_MIN`, start a real multi-step `npm run verify` ..." : PASS

Command, with `CASTWRIGHT_RUN_TIMEOUT_MIN=3`, no step override (default step floor 45 min):

```
npm run verify -- --no-cache
```

Console (`bullet3-console-markers.log`), complete list of step markers:

```
[run] check:register-citations (unconditional)
[pass] check:register-citations (took 24.9s)
[run] check:plan-numbers (unconditional)
[pass] check:plan-numbers (took 4.2s)
[contention] 5 sibling vitest/verify-cache process(es) already running — likely another worktree's test battery.
[contention] Throttling test concurrency (LOW_CONCURRENCY=1). Set SKIP_CONTENTION_CHECK=1 to disable.
[run] lint
[timeout] lint (exceeded budget after 178.8s)
```

Exit code 1 after 280.8 s wall-clock. No later step started.

That it was the **run** budget: a `git ls-files` from the start of the step loop was sampled at 13:27:37.195, the timeout's pre-kill snapshot started at 13:30:37.188 (180 s later), then `taskkill /PID 67296 /T /F` at 13:30:40.667. `lint` had started only at 13:27:47 and had a 45 min step floor (no `.verify-cache.json` baseline existed), so without the run budget it would not have been stopped there. The longer-budget control (the same command running to completion) was not run.

Tree afterwards (`bullet3-own-tree.txt`): `own tree after recycled-pid filtering: 36 processes; alive now (same pid and start): 0`. The box-wide probe returned 0 matches.

**Instrument fault in this run, corrected:** the sampler then followed dead PIDs that Windows had reused, and adopted 55 processes belonging to other lanes. The `FINAL: processes ever seen=91 ... SURVIVOR pid=35224` lines in `bullet3-events.log` are from that fault: 35224 is a `sleep.exe` whose parent PID 16868 was by then a fork in `wt-analyzer-endpoint-url-unload-detect`. The 36-process figure was rebuilt from the raw samples with a parent-lifetime check; the unfiltered list is not committed. The same check found no adopted rows in the bullet 1 or first two bullet 2 runs, and the sampler was fixed before the variant runs. `bullet3-samples-tail.log` also shows 35224.

## Cleanup

`final-process-check.log`: `152 process records across the six saved runs ...; still alive (same pid and start time): 0`, and 0 processes naming this worktree. No `.verify-cache.json` was left. The git-ignored `logs/reaper-census.jsonl` grew by this run's census entries.

## Observations for the supervise and fold runs (no bug filed)

None of these contradicts a stated E105 criterion, so no issue was filed.

1. **The timeout path no longer makes the call the row describes.** `runStepProcess` passes `restrictTo: <pre-kill tree>` to `runCensus` (the #4222 scoping). A chain that broke **before** the timeout is outside that tree, and variant run 1 shows it being left running. The docstring above `runStepProcess` still says the sweep catches a fork whose parent link died before the `/T` walk.
2. **Bullet 2 needs rewording or retiring.** As written it cannot be produced with vitest 5.1.1 on this box. A break one level higher does produce an orphan.
3. **A running battery from another worktree was listed as `orphaned-unreachable`.** It was started through Git Bash, and its CPU time rose from 30.3 s at 13:16:28 to 34.8 s at 13:16:37. An unfiltered `runCensus({ kill: true, killReasons: ['orphaned-unreachable'] })` at that moment would have targeted it. Pre-push has further guards; the row's manual call does not.
4. **The run budget starts late.** The two unconditional checks and the contention probes ran before the run deadline was set, about 87 s here.

**Row verdict: KEEP — still owed: (2) orphan blind spot reproduced and runCensus kill reaps the survivor (NOT RUN: a vitest fork died within 52 ms of its immediate parent in both attempts, so no survivor could be produced as written; the one-level-higher variant is supplementary only)**

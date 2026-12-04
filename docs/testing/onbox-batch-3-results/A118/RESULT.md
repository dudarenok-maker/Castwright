# A118 · Endpoint reasoning styles take effect on llama-swap (#3084, wave 5a): on-box result

- **Run date:** 2026-12-04, 12:05 to 14:18 local (UTC+11; 01:05 to 03:18 UTC). Ticket #4942, parent #4926. Server log times are local; proxy and API times are UTC.
- **Lane:** `claude`. Two runs of this lane: the first (claimed 00:54 UTC) set up the probe, ran the four analyses and Test run 1, then ended without writing a result; the resumed run (02:40 UTC) read its raw files, ran the Test control and Test run 2, and wrote this file.
- **Hardware used:** one RTX 4070 Laptop, 8188 MiB, driver 621.01, Windows (WDDM). No second card.
- **Versions:** commit `95b175f9` on `chore/ops-onbox-batch-3`, server run from source (`npm run dev`). llama-swap v251 (`4ec3175`), llama.cpp `llama-server` build 10615 (`f280b2698`).
- **Model:** `Qwen3.6-35B-A3B-UD-Q2_K_XL.gguf` (12,290,628,576 bytes), downloaded into the first run's scratch directory. Flags in `llama-swap-config.yaml.txt` (`-c 32768 -np 1 -fa on -ctk q8_0 -ctv q8_0 --device CUDA0 -sm none --jinja`).
- **Ports:** server 8210, frontend 5303, own llama-swap 18290, its llama-server 18291, logging proxy 18292. The queue's llama-swap on 8090 was not touched.
- **Settings:** the server used a scratch user-settings file. Endpoint `probe-llamaswap` pointed at the proxy, `structuredOutput: schema`, `contextTokens: 32768`, request ceiling 1800000 ms.
- **Chapter:** an excerpt of the Coalfall fixture, 52 words / 293 characters (`chapter.md.txt`). The same text was used for all four paired analyses.
- **GPU:** the first run's idle baseline reading was not saved. After every process of this ticket was stopped (14:18): **0 MiB used / 7948 MiB free**, no compute process with a memory figure (`steam.exe` listed without one), `ollama /api/ps` empty. During Test run 2 another lane's `pytest` sidecar run also held the card (7825 MiB used at 13:56, back to 6058 MiB by 14:06), so that run's token rate is not clean.

## How the evidence was taken

`proxy.mjs.txt` is a pass-through between the server and llama-swap. For each chat request it logs the reasoning fields the server sent and counts the streamed `reasoning_content` and `content` deltas (`proxy.jsonl.txt`). `reasoningSeen` is internal to the server and is not in the analysis stream, so the app-side evidence is the route heartbeat (`heartbeats.txt`). The server log (`server-excerpt.txt`) does not print the reasoning level or delta counts; its lines show each run starting and finishing.

## Owed bullets

### 1. "`reasoning_effort` endpoint. At `none`, a Qwen3.6 model streams no `reasoning_content` deltas…": **PASS**

Analysis at `none` (manuscript `mns_28MCp-qk5F`), proxy requests 8 to 10, each sent `"reasoning_effort":"none"`:

| id | schema | reasoningDeltas | contentDeltas | finish |
|---|---|---|---|---|
| 8 | `1-ch1` | 0 | 446 | stop |
| 9 | `2-ch1` | 0 | 378 | stop |
| 10 | `escalation-ch1-w0` | 0 | 38 | stop |

Requests 1 to 7, from two earlier `none` analyses on longer text that were not used for the pairing, also show `reasoningDeltas: 0`.

Analysis at `high` (`mns_fz2-kwAEvz`), requests 11 to 14, each sent `"reasoning_effort":"high"`:

| id | schema | reasoningDeltas | contentDeltas | first reasoning / first content (ms) |
|---|---|---|---|---|
| 11 | `1-ch1` | 4892 | 564 | 3904 / 270465 |
| 12 | `2-ch1` | 2626 | 381 | 6450 / 261025 |
| 13 | `escalation-ch1-w0` | 318 | 14 | 1014 / 11787 |
| 14 | `nonstory-ch1` | 245 | 6 | 1657 / 9838 |

Route heartbeat: at `high`, 132 phase-0 and 109 phase-1 heartbeats had `"receivedBytes":0` while the stream was live (last phase-0 one: `"elapsedMs":270275,"sinceLastChunkMs":85`). At `none`, no heartbeat had `receivedBytes: 0`.

Server log: `12:39:14.790 [analysis] request received manuscript="mns_28MCp-qk5F"` … `12:40:56.248 … Attributed 5 sentences across 1 chapter`; `12:41:14.180 [analysis] request received manuscript="mns_fz2-kwAEvz"` … `12:52:32.097 … Attributed 6 sentences across 1 chapter`.

### 2. "`enable_thinking` endpoint. `off` and `on` show the same split.": **PASS**

`off` (`mns_yoxBV8CNBm`), requests 15 to 17, each sent `"chat_template_kwargs":{"enable_thinking":false}`: `reasoningDeltas` **0, 0, 0** (content 415, 383, 16; all `finish: stop`).

`on` (`mns_4laKkxSi3P`), requests 18 to 20, each sent `{"enable_thinking":true}`: `reasoningDeltas` **4137, 4474, 1882** (content 447, 376, 14; all `finish: stop`). On request 18 the first reasoning delta arrived at 3729 ms and the first content at 597760 ms.

Route heartbeat: at `on`, 259 phase-0 and 85 phase-1 heartbeats had `receivedBytes: 0`; at `off`, none.

Server log: `12:52:58.449 [analysis] request received manuscript="mns_yoxBV8CNBm"` and `12:53:46.243 [analysis] request received manuscript="mns_4laKkxSi3P"`, with their done lines in `server-excerpt.txt`.

### 3. "Schema probe. At `on`, the Test records the structured-output probe `enforced` or `ignored`…": **FAIL** (filed: #5048)

**Real server, 2 Tests, no verdict recorded either time** (`POST /api/analyzer/models/test`, `scope: configured`, reasoning `on`; bodies in `test-responses.txt`):

- Run 1: `http=502 t=1120.97`, `The schema check … was inconclusive (finish=length). Nothing was recorded…`. Proxy request 23: 216 reasoning deltas, 27639 content deltas, `finish: length`.
- Run 2: `http=502 t=1823.66`, `… inconclusive (openai qwen36-35b-a3b-q2 request exceeded its time ceiling after 1800006 ms.)`. Proxy request 31: 216 reasoning deltas, 25703 content deltas.
- Server log: `13:27:34.946 [analyzer-models] test of openai:probe-llamaswap::qwen36-35b-a3b-q2 inconclusive: ModelTestInconclusiveError` and the same line at `14:16:04.246`.

In both runs the probe output repeats one array entry (`{"characters":[{"id": "],","name":"placeholder",…`) and never reaches the marker key (`probe-run2-output.txt`). The reasoning text was identical across the two runs, and the content was identical up to the length of the shorter one. Run 1 ended on the output cap, not on the time ceiling.

So whether this server's `enforced` / `ignored` verdict at `on` matches its behaviour is **not established**: the app recorded neither.

**The label half behaved as the row says, shown with a stand-in server.** For one Test the proxy removed `response_format` from the schema request, standing in for a server that accepts the field and ignores it. This is a control of the app, not an observation of llama-swap.

- Response: `"structuredOutput":{"schema":{"on":"ignored"}},"reasoning":{"on":"accepted"}`; proxy request 28 has `"stripped_response_format":true`, reply `{"ok": true}`.
- Catalog and UI at `on`: `"label":"schema (not enforced)","outcome":"ignored"`; Model manager shows `Probe llama-swap · qwen36-35b-a3b-q2 · schema (not enforced)` (`a118-label-on-ignored.png`).
- Same record, endpoint set to `off` (no `ignored` verdict for that level): label `schema` (`a118-label-off.png`, `catalog-labels.txt`).
- Run 2's inconclusive result left that record in place, as its message says. The `ignored` record in `catalog-labels.txt` therefore comes from the stand-in, not from llama-swap.

The `enforced` side of the label rule was not seen, because no Test recorded `enforced`.

For the screenshots, the browser rewrote `/api/setup/readiness` to `ready: true` to get past the first-run wizard (this worktree has no voice engine running). Nothing else in the page was altered.

An earlier attempt at the control hung because the proxy forwarded the original `content-length` with the shortened body; it was cancelled at 100 s (proxy request 26, `socket hang up`), recorded nothing, and the proxy was fixed. `proxy.mjs.txt` is the fixed version.

## Differences from the brief and cleanup

- No disagreement between the brief and the register row.
- Stopped at 14:18: the `npm run dev` tree, the probe llama-swap and its llama-server (model unloaded first), the proxy and the browser. Ports 8210, 5303, 9130, 18290, 18291 and 18292 had no listener afterwards.
- The downloaded GGUF is still in `%TEMP%\open-engine-scratch\claude-4942-20261204-005431\gguf\` and can be deleted.

**Row verdict: KEEP — still owed: (3) Schema probe at `on` (FAIL, #5048: both real Tests ended inconclusive, so no `enforced` / `ignored` verdict was recorded from llama-swap)**

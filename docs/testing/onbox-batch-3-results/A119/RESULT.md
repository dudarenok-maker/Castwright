# A119 · Custom payload on real servers (#3084, wave 5b): on-box result

- **Run date:** 2026-12-04, about 14:20 to 15:05 local (UTC+11). Ticket #4943, parent #4926. Server log times are local; proxy and capture times are UTC.
- **Lane:** `claude`.
- **Hardware used:** one RTX 4070 Laptop, 8188 MiB, driver 621.01, Windows (WDDM). No second card.
- **Versions:** commit `0a0d8dcd` on `chore/ops-onbox-batch-3`, server run from source. llama-swap v251 (`4ec3175`), llama.cpp `llama-server` build `b10615-f280b2698`, Ollama 0.40.5, node v24.22.3.
- **Models:**
  - llama-swap: `unsloth/Qwen3.5-4B-GGUF`, `Qwen3.5-4B-Q4_K_M.gguf` (2,740,937,888 bytes, sha256 `00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4`), downloaded into this run's scratch directory and fully offloaded (33/33 layers). The local Ollama blob of `qwen3.5:4b` does not load in llama.cpp (`key qwen35.rope.dimension_sections has wrong array length; expected 4, got 3`).
  - Ollama: `qwen3.5:4b`, digest `2a654d98e6fb`, 3.4 GB.
- **Ports:** server 8210, frontend 5303, own llama-swap 18290 (llama-server 18291 upward), logging proxy in front of Ollama 18292. The queue's llama-swap on 8090 was not touched.
- **Settings:** a scratch user-settings file (`USER_SETTINGS_FILE`). Endpoint `probe-llamaswap` pointed straight at the own llama-swap: `structuredOutput: schema`, `contextTokens: 24576`, `maxOutputTokens: 8192`, `reasoningStyle: enable_thinking`; reasoning `off` for bullets 1 and 2, `on` for bullet 3.
- **llama-swap config:** `llama-swap-config.yaml.txt` (`logRequests: true`, `captureBuffer: 20`, `-lv 5`). Three entries on the same GGUF: `qwen35-4b` (plain), `qwen35-4b-reject` (bullet 2), `qwen35-4b-ncap` (`-n 128`, bullet 3 `null`).
- **Chapter:** the first 62 lines of the Coalfall fixture (title block and Chapter One), 3,535 bytes; the import reports 657 words in 2 chapters (38 and 3,445 characters).
- **GPU:** baseline before the run **0 MiB used**, no compute process with a memory figure (`steam.exe` listed without one). After everything was stopped: **0 MiB used / 7948 MiB free**, `ollama ps` empty.

## Owed bullets

### 1. "Endpoint payload. `{"top_k": 20, "min_p": 0.05, "presence_penalty": 1.5}` completes a chapter…": **PASS**

**llama-swap, chapter completes.** `POST /api/manuscripts/mns_AFgfcmMWxk/analysis`, `http=200 t=100.6`, ending in `"kind":"result"`. Server output (`server-excerpt-payload-api.txt`):

```
14:27:09.479 [analysis] request received manuscript="mns_AFgfcmMWxk" model="openai:probe-llamaswap::qwen35-4b" fresh=true
14:28:49.815 [analysis] mns=mns_AFgfcmMWxk phase=1 Attributed 57 sentences across 2 chapters
14:28:50.097 [analysis] main run drained manuscript=mns_AFgfcmMWxk
```

A second run through the UI (book "A119 Redaction", `mns_VIRbXaq5Qd`) also completed and reached cast confirmation: `14:53:39.016 … Attributed 43 sentences across 2 chapters` (`server-log-ui-redaction-and-payload.txt`).

**llama-swap's request log shows the fields.** Request bodies read from llama-swap's capture log (`GET /api/captures/{id}`), `captures-payload-api.jsonl.txt`, captures 10 to 14, all five of the API run:

```
{"capture":10,"path":"/v1/chat/completions","model":"qwen35-4b","top_k":20,"min_p":0.05,"presence_penalty":1.5,"max_tokens":8192,"temperature":0.2,"chat_template_kwargs":{"enable_thinking":false},"response_format":"json_schema","schema":"1-ch1","stream":true}
```

The llama-server lines in llama-swap's own log show the values applied (`llama-swap-log-excerpt.txt`):

```
top_k = 20, top_p = 0.950, min_p = 0.050, … temp = 0.200
repeat_last_n = 64, repeat_penalty = 1.000, frequency_penalty = 0.000, presence_penalty = 1.500
[INFO] Request 127.0.0.1 "POST /v1/chat/completions HTTP/1.1" 200 67052 "castwright-analyzer" 5.3027006s
```

**Run label.** Analysing view, both phase chips: `Probe llama-swap · qwen35-4b · schema · + custom params` (`a119-payload-run-label.png`). Catalog: `"requestControlLabelParts":["+ custom params"]`.

**Ollama, chapter completes.** Custom payload `{"options":{"min_p":0.05}}`, model `qwen3.5:4b`, `mns_KWDTRtlqmV`, `http=200 t=85.0`, ending in `"kind":"result"`. The pass-through proxy (`proxy.mjs.txt`, `ollama-proxy.jsonl.txt`, requests 1 to 6) shows each chat request carrying it:

```
{"kind":"request","id":1,"path":"/api/chat","model":"qwen3.5:4b","options":{"temperature":0.2,"num_ctx":32768,"num_gpu":999,"num_predict":-1,"min_p":0.05},"think":false,"keep_alive":30}
```

Server log (`server-log-ollama-payload.txt`): `14:56:13.777 … phase=1 Attributed 42 sentences across 2 chapters`, `14:56:14.630 [analysis] main run drained manuscript=mns_KWDTRtlqmV`.

### 2. "Redaction. A value the server rejects (`castwright-onbox-probe-value`) fails with `[redacted]`…": **PASS**

**How the rejection was produced. Read this before relying on the verdict.** Neither server, as shipped, gave an error that repeats a value for a field Castwright lets a payload set:

- llama-server accepted `{"grammar_note": …}`, the run sheet's first example, with HTTP 200. It does not reject unknown fields.
- llama-server's errors that do repeat the value (`Unknown reasoning format: …`, `Invalid tool_choice: …`) are on keys Castwright refuses at save (`These keys are controlled by Castwright and cannot be set here: reasoning_format.`). The other fields tried either returned 200, gave a type or template error without the value, or did not answer within the probe's time limit. On Ollama, `keep_alive` is rejected with the value quoted, but Castwright refuses that key too.
- Ollama's rejection of `{"options":{"num_keep": …}}`, the sheet's second example, does not repeat the value (below).

So the entry `qwen35-4b-reject` is the same real `llama-server` and model started with `--chat-template-file`: the model's own template with one line in front (`reject-template-prefix.txt`) that rejects `chat_template_kwargs.castwright_note` and quotes it. The template is this run's own; the HTTP 500 is llama-server's, relayed by llama-swap. Direct request without the app: `500 … Jinja Exception: castwright_note: unsupported value castwright-onbox-probe-value`; the same request without the field: 200.

Payload saved on the endpoint: `{"chat_template_kwargs":{"castwright_note":"castwright-onbox-probe-value"}}`. The capture log confirms it was sent (`captures-redaction-and-payload-ui.jsonl.txt`, captures 3 to 11).

**On screen** (analysing view, `mns_VIRbXaq5Qd`, `a119-redaction-screen.png`):

```
Probe llama-swap (qwen35-4b-reject) returned HTTP 500: {"code":500,"message":"…Error: Jinja Exception: castwright_note: unsupported value [redacted]","type":"server_error"}
```

Page text: `[redacted]` 2 hits, raw value **0**. Page HTML: raw value **0**.

**`logs/server.log`.** For this part the server was started with `npm --prefix server run dev >> logs\server.log 2>> logs\server.err.log` (`npm run dev` alone does not write that file; the production launcher, which does, was not used).

```
2026-12-04 14:49:52.139 [analysis] mns=mns_VIRbXaq5Qd phase=0 ❌ Chapter 2/2 cast FAILED — Chapter One — The Knock: Probe llama-swap (qwen35-4b-reject) returned HTTP 500: {"code":500,"message":"\n------------\nWhile executing CallExpression at line 1, column 56 in source:\n...ht_note is defined %}{{- raise_exception('castwright_note: unsupported value ' ~...\n                                           ^\nError: Jinja Exception: castwright_note: unsupported value [redacted]","type":"server_error"}
```

Raw value in the whole of `logs/server.log`: **0** hits; in `logs/server.err.log`: **0**. Files under the worktree's workspace changed in the previous 15 minutes: **0** contain it.

**API stream** (an earlier run, `mns_SC_JsdFdUV`, `sse-redaction-api.txt`): `[redacted]` 4 hits, raw value 0.

llama-server's own log and the capture and proxy files in this folder do contain the probe string: they record what was sent to the server. It is not a secret.

**Ollama, as the sheet writes it** (`mns_LLvMN31_Pf`, `server-log-ollama-rejected.txt`): payload `{"options":{"num_keep":"castwright-onbox-probe-value"}}` was sent (proxy requests 8 and 9) and both chapters failed:

```
Ollama http://127.0.0.1:18292 returned 500 Internal Server Error: {"error":"option \"num_keep\" must be of type integer"}
```

Raw value in the API stream 0, in the new `server.log` lines 0, `[redacted]` 0. Ollama never repeated the value, so there was nothing to redact; this case alone could not show the positive.

### 3. "Output cap. With a payload cap, the endpoint's Max output tokens is read-only…": **PASS**

**Read-only field, note, stored value** (headless Playwright, own Chromium, Model manager → endpoint editor), payload `{"max_tokens": 64}` (`a119-cap64-editor.png`) and again with `{"max_tokens": null}` (`a119-capnull-editor.png`), same output both times apart from the payload:

```
stored before {"maxOutputTokens":8192,"extraParams":{"max_tokens":64}}
field {"value":"8192","readonlyAttr":"","editable":false,"note":"Ignored while custom parameters set the output cap.", …}
after typing 999 {"value":"8192", … "editable":false, …}
stored after UI save {"maxOutputTokens":8192,"extraParams":{"max_tokens":64}}
```

Default-model label there: `Probe llama-swap · qwen35-4b · schema · + custom params · max output set by custom params`.

**`{"max_tokens": 64}`**, model `qwen35-4b`, thinking on, `mns_mYgMXtRuW_` (`sse-cap64-error.txt`, `server-log-cap64.txt`). Capture: `"max_tokens":64`, `finish: length`, 64 reasoning deltas, 0 content deltas. llama-server: `stopped by limit, n_gen = 64, n_predict = 64`.

- Code: `analyzer-reasoning-overflow`; message `Probe llama-swap (qwen35-4b) spent its whole output budget reasoning on chapter "Chapter One — The Knock" and returned no answer, so the analysis stopped.`
- Remediation includes: `Raise the custom parameter "max_tokens" in the "Probe llama-swap" endpoint's custom parameters: it sets this request's output cap, so this endpoint's Max output tokens field has no effect while it is there.`
- Fixes, in order: `Raise the custom parameter "max_tokens" in the "Probe llama-swap" endpoint's custom parameters` · `Lower Probe llama-swap's context size` · `Shrink Stage 1 chunks` · `Shrink Stage 2 chunks` · `Lower Probe llama-swap's reasoning level` · `Read: Custom payload` · `Read: When a model thinks past its output limit`. No `Lower Probe llama-swap's max output tokens`.
- Server log: `14:57:46.897 [analysis] start manuscript="mns_mYgMXtRuW_" engine=openai …`, `14:57:53.910 [analysis] main run drained manuscript=mns_mYgMXtRuW_`. The log has no line naming the overflow; the code and wording come from the analysis stream.

**`{"max_tokens": null}`**, model `qwen35-4b-ncap`, `mns_n-tyoygR8c` (`sse-capnull-error.txt`, `server-log-capnull.txt`). With the key removed, something else has to end the reply: this entry's server-side limit `-n 128`. Capture: no `max_tokens` and no `max_completion_tokens` in the request, `finish: length`, 128 reasoning deltas, 0 content deltas.

- Code: `analyzer-reasoning-overflow`.
- Remediation includes: `Set a value for the custom parameter "max_tokens" in the "Probe llama-swap" endpoint's custom parameters: it sets this request's output cap, …`
- Fixes: first `Set a value for the custom parameter "max_tokens" in the "Probe llama-swap" endpoint's custom parameters`, then the same six as above. No `Lower … max output tokens`.
- Server log: `14:59:02.712 [analysis] main run drained manuscript=mns_n-tyoygR8c`.

A first `null` attempt (`mns_Q46TFe2NYC`) failed with `upstream command exited prematurely` because this run's Ollama proxy was holding the port llama-swap gave that entry. The proxy was stopped and the attempt repeated; only the repeat counts.

## Observation outside the criteria (no bug filed)

On both endpoint overflows the remediation also carries advice for other engines (`Give the model more room: for Gemini, if you set 'Gemini max output tokens' … for Ollama, if you set 'Ollama num_predict' …`). It does not contradict the row's criteria.

## Differences from the brief and cleanup

- No disagreement between the brief and the register row. Where the run sheet's two redaction examples could not show `[redacted]` on these servers, see bullet 2.
- For the UI runs the browser answered `/api/setup/readiness` with a ready stub, to get past the first-run wizard (this worktree has no voice engine running). Nothing else was altered.
- Stopped afterwards: the server and frontend trees, the own llama-swap and its llama-server (model unloaded first), the Ollama proxy, `qwen3.5:4b` in Ollama, and each headless browser. No listener left on 8210, 5303, 9130 or 18290 to 18293. The downloaded GGUF and the "Castwright Probe" book this run created in the worktree workspace were deleted.

**Row verdict: DISCHARGE**

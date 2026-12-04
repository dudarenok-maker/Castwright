# A136 on-box evidence: analyzer endpoint unload on a real card (2026-11-29)

Register row: A136 (discharged 2026-12-04, removed from the register) in [`onbox-acceptance-register.md`](onbox-acceptance-register.md). Issues [#4980](https://github.com/dudarenok-maker/Castwright/issues/4980), [#4993](https://github.com/dudarenok-maker/Castwright/issues/4993), [#4995](https://github.com/dudarenok-maker/Castwright/issues/4995).

**Run by / date / SHA:** Claude, at the owner's request, 2026-11-29, branch `feat/server-lmstudio-endpoint-unload` @ `160836ea`.

## What was run

- **Box:** RTX 4070 Laptop 8 GB, single card (eGPU not attached). Real sidecar (v1.15.0).
- **Servers:** llama-server CUDA build b12823 in router mode (`--models-preset`, llama3.1 8B Q4_K_M, n-gpu-layers 99, ctx 40960); LM Studio 0.4.29 (llama-3.2-3b-instruct Q4_K_M, GPU).
- **Driver:** Castwright's `evictEndpointsOnDevice` was called directly, from a `tsx` script importing the branch's module, with the model supplied as on record. It was **not** triggered by a voice job (see "Not observed").

## Observations

| Case | Unload URL | Castwright log | Outcome | Card / server |
|---|---|---|---|---|
| llama-server router, model loaded | `http://127.0.0.1:9931/models/unload` | `no longer holds testmodel (HTTP 200)` | freed 1 | `nvidia-smi` memory.used 3789 MiB to 116 MiB; `GET /v1/models` status `loaded` to `unloaded` |
| llama-server router, mistyped route, model reloaded first | `http://127.0.0.1:9931/models/unloadx` | `unload request … returned 404: {"error":{"message":"File Not Found","type":"not_found_error","code":404}}` | failed 1; model still on record | `nvidia-smi` 7825 MiB to 7825 MiB; status still `loaded` |
| LM Studio, model loaded with `lms load --gpu max` | `http://127.0.0.1:18082/api/v1/models/unload` (server on port 18082 for the run) | `wants instance_id to unload llama-3.2-3b-instruct; retrying in that form`, then `no longer holds llama-3.2-3b-instruct (HTTP 200)`; no warning for the first 400 | freed | `nvidia-smi` 3157 MiB to 123 MiB; `lms ps` "No models are currently loaded"; `loaded_instances` 0 |
| LM Studio, model loaded by a chat request (`lms unload --all`, then `POST /v1/chat/completions`; `lms ps` showed IDENTIFIER `llama-3.2-3b-instruct` equal to the model id, TTL 60m) | same | the same two log lines | freed | `nvidia-smi` 3041 MiB to 8 MiB; `lms ps` "No models are currently loaded" |

## Not observed: the trigger

With llama-server holding the card (`nvidia-smi` 7887 MiB used, 62 MiB free) the sidecar's `/capacity` reported `freeMb` 7068 of 8187. `POST /api/sidecar/load` for Coqui (200 `ready`, 24 s), Qwen 0.6B and Kokoro all succeeded with no capacity refusal and no unload POST, and the endpoint's model stayed `loaded`. The sidecar's free-VRAM reading on this Windows box counts only its own allocations, so no voice job could be made to need the card's memory. Filed as [#4995](https://github.com/dudarenok-maker/Castwright/issues/4995) (decision owed: how a card's true free memory is learned on Windows). The Vulkan build of llama-server (the winget package) showed the same.

Update: #4995 was answered by plan 296 (`docs/features/296-driver-wide-free-vram.md`): the sidecar now also reports the driver-wide `driverFreeMb`, and a voice load that finds the card full by that figure sends the Unload URL first. The trigger is now observable, and row A136 described what to run (discharged 2026-12-04, removed from the register).

Update 2026-12-04: the trigger was run from a voice job (`POST /api/sidecar/load {"engine":"coqui"}`) for all three cases (router llama-server frees the card, a mistyped route is reported and the load still succeeds, LM Studio's `instance_id` retry), and all three passed. See [`a138-a116-a136-onbox-2026-12-04.md`](a138-a116-a136-onbox-2026-12-04.md); row A136 was discharged and removed from the register.

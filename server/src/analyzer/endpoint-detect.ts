/* On-demand served-context detection for a user-run llama.cpp / llama-swap
   server (#3084 decision 3b). Called ONLY when the user clicks Detect — nothing
   probes an endpoint automatically. Reads `default_generation_settings.n_ctx`
   (llama.cpp per-slot served context), never `n_ctx_train`. A router-mode
   llama-server (#4980) answers n_ctx 0 until a model is named, which loads it,
   so that case waits for the user's confirmation. A local-machine
   surface: no mock counterpart (CLAUDE.md "Mocks behind VITE_USE_MOCKS"). */

import { Agent, fetch as undiciFetch } from 'undici';
import { redactKnownSecrets } from './redact.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';

/* headers/body timeouts off: llama-swap's /props?model= blocks while it loads
   the model. The absolute bound is the per-flavor AbortSignal.timeout below. */
const DETECT_DISPATCHER = new Agent({ headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 10_000 } });

export const DETECT_TIMEOUT_MS = { 'llama.cpp': 15_000, 'llama-swap': 300_000 } as const;

/** #4980 — Ollama, LiteLLM, LM Studio, OpenRouter and vLLM have no llama.cpp /props. Appended only to the two
    shapes that mean that: a 404 on the plain llama.cpp read, and a 200 with neither n_ctx nor a role. A 401,
    a 503 while loading, any llama-swap failure and the router retry's own failures keep the neutral text. */
const NO_PROPS_ADVICE = "Detect reads llama.cpp's /props, which other servers do not have, so type the context size by hand.";

export type DetectResult =
  | { ok: true; contextTokens: number; source: 'llama.cpp /props' | 'llama-swap /props' }
  | {
      ok: false;
      error: string;
      upstreamStatus?: number;
      /** #4980 — a router-mode llama-server needs a model chosen (`model-required`) and the user's OK to load it
          (`model-load-confirmation-required`) before its context can be read. The route answers these as 400. */
      code?: 'model-required' | 'model-load-confirmation-required';
    };

/** #3084 P25 — `/props` sits at the server's root, which behind a reverse proxy is
    the base URL's own path prefix: `https://host/llm/v1` → `https://host/llm/props`.
    A trailing `/v1` is removed and any prefix is kept; `new URL('/props', base)`
    would drop the prefix and ask the proxy's own root. */
export function propsUrl(baseUrl: string): URL {
  const url = new URL(baseUrl);
  const prefix = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
  url.pathname = `${prefix}/props`;
  url.search = '';
  url.hash = '';
  return url;
}

export async function detectServedContext(input: {
  baseUrl: string;
  flavor: 'llama.cpp' | 'llama-swap';
  model?: string;
  /** #4980 — the user confirmed that Detect may load the model; read by the llama.cpp router retry. */
  allowModelLoad?: boolean;
  apiKey: string | null;
  /** #3084 P22 — every saved analyzer secret; the typed or stored `apiKey` is always redacted too. */
  secrets?: readonly string[];
  timeoutMs?: number;
  dispatcher?: Agent;
}): Promise<DetectResult> {
  /* #3084 P22 — redacted where the error text is built. An invalid header value
     (a key with a line break) makes undici throw an error embedding the whole
     `Bearer <key>` value, and that message is what `why` reads. */
  const redact = (text: string) => redactKnownSecrets(text, [input.apiKey, ...(input.secrets ?? [])]);
  const url = propsUrl(input.baseUrl);
  if (input.flavor === 'llama-swap' && input.model) url.searchParams.set('model', input.model);
  const fetchProps = async (target: URL, timeoutMs: number): Promise<{ ok: true; response: Awaited<ReturnType<typeof undiciFetch>> } | { ok: false; result: DetectResult }> => {
    try {
      const response = await undiciFetch(target, {
        method: 'GET',
        headers: input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {},
        dispatcher: input.dispatcher ?? DETECT_DISPATCHER,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { ok: true, response };
    } catch (err) {
      const e = err as { name?: string; message?: string; cause?: { code?: string } };
      const why = e.name === 'TimeoutError' ? 'timed out' : (e.cause?.code ?? e.message ?? 'unknown error');
      return { ok: false, result: { ok: false, error: requestFailureMessageFs(err, redact(`Could not reach ${target.origin} (${why}).`)) } };
    }
  };
  const readProps = async (target: URL, timeoutMs: number, plainRead: boolean): Promise<{ fail: DetectResult } | { nCtx: unknown; role: unknown }> => {
    const got = await fetchProps(target, timeoutMs);
    if (!got.ok) return { fail: got.result };
    const { response } = got;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const advice = response.status === 404 && plainRead && input.flavor === 'llama.cpp' ? ` ${NO_PROPS_ADVICE}` : '';
      return { fail: { ok: false, error: redact(`${target.origin}${target.pathname} returned ${response.status}.${advice}`), upstreamStatus: response.status } };
    }
    const body = (await response.json().catch(() => null)) as {
      role?: unknown;
      default_generation_settings?: { n_ctx?: unknown };
    } | null;
    return { nCtx: body?.default_generation_settings?.n_ctx, role: body?.role };
  };
  const source = input.flavor === 'llama-swap' ? 'llama-swap /props' : 'llama.cpp /props';
  const isUsable = (nCtx: unknown): nCtx is number => typeof nCtx === 'number' && Number.isInteger(nCtx) && nCtx > 0;

  let props = await readProps(url, input.timeoutMs ?? DETECT_TIMEOUT_MS[input.flavor], true);
  if ('fail' in props) return props.fail;
  /* #4980 — router-mode llama-server answers /props with role "router" and n_ctx 0 until a model is named
     (?model=<model>, which LOADS it). Never load one the user did not confirm: name no model → say one must be
     chosen; name one → ask for the confirmation first; only a confirmed one is retried, once. */
  if (input.flavor === 'llama.cpp' && (props.role === 'router' || props.nCtx === 0)) {
    if (!input.model) {
      return { ok: false, code: 'model-required', error: 'This server runs several models (router mode), so choose a model first, then Detect again.' };
    }
    if (input.allowModelLoad !== true) {
      return {
        ok: false,
        code: 'model-load-confirmation-required',
        error: `This server runs several models, so reading the context size loads ${input.model} on it. Confirm to continue.`,
      };
    }
    const retryUrl = new URL(url);
    retryUrl.searchParams.set('model', input.model);
    /* The retry loads the model, so it gets llama-swap's load-length bound, not the 15 s a plain read gets. */
    props = await readProps(retryUrl, input.timeoutMs ?? DETECT_TIMEOUT_MS['llama-swap'], false);
    if ('fail' in props) return props.fail;
    if (!isUsable(props.nCtx)) {
      return { ok: false, error: `${retryUrl.origin}${retryUrl.pathname} did not report default_generation_settings.n_ctx for ${input.model}.` };
    }
    return { ok: true, contextTokens: props.nCtx, source };
  }
  if (!isUsable(props.nCtx)) {
    const advice = input.flavor === 'llama.cpp' && props.role === undefined ? ` ${NO_PROPS_ADVICE}` : '';
    return { ok: false, error: `${url.origin}${url.pathname} did not report default_generation_settings.n_ctx.${advice}` };
  }
  return { ok: true, contextTokens: props.nCtx, source };
}

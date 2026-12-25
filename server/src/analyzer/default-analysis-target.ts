/* #6222 — which engine and model analyse a book when nobody names one. selectAnalyzer()
   turns a refusal into its error; the preflight takes only a target. Imports only the
   three modules below: more would close an import cycle. */
import {
  chosenLocalModelUnderGemini,
  getResolvedGeminiAnalysisModel,
  getResolvedOllamaModel,
} from '../config/ollama-resolved.js';
import {
  getCachedUserSettings,
  getResolvedAnalysisEngine,
  getResolvedGeminiApiKey,
} from '../workspace/user-settings.js';
import { parseEndpointModelId } from './model-id.js';

export type DefaultAnalysisTarget =
  | { engine: 'local'; model: string }
  | { engine: 'gemini'; model: string }
  | { engine: 'openai'; modelId: string; endpointId: string; model: string }
  | { engine: null; refusal: 'no-gemini-key' }
  | { engine: null; refusal: 'endpoint'; endpointId: string; reason: 'none-chosen' | 'not-saved' | 'not-an-endpoint' | 'engine-mismatch' };

export function resolveDefaultAnalysisTarget(): DefaultAnalysisTarget {
  /* #5127 — a local model picked under the Gemini engine runs locally. */
  const localPick = chosenLocalModelUnderGemini();
  if (localPick) return { engine: 'local', model: localPick };

  const engine = getResolvedAnalysisEngine();
  const settings = getCachedUserSettings();
  const saved = settings.defaultAnalysisModel;
  const isSaved = (endpointId: string) => settings.analyzerEndpoints.some((e) => e.id === endpointId);

  if (engine === 'openai') {
    /* #5127 — there is no default endpoint, so "nothing chosen" is a refusal of its own. */
    if (saved === null) return { engine: null, refusal: 'endpoint', endpointId: '', reason: 'none-chosen' };
    const parsed = parseEndpointModelId(saved);
    if (!parsed) return { engine: null, refusal: 'endpoint', endpointId: saved, reason: 'not-an-endpoint' };
    if (!isSaved(parsed.endpointId)) {
      return { engine: null, refusal: 'endpoint', endpointId: parsed.endpointId, reason: 'not-saved' };
    }
    return { engine: 'openai', modelId: saved, endpointId: parsed.endpointId, model: parsed.model };
  }

  if (engine === 'local') {
    /* #3084 P23 — a saved endpoint default is refused, not swapped silently for the Ollama default. */
    const savedEndpoint = typeof saved === 'string' ? parseEndpointModelId(saved) : null;
    if (savedEndpoint) {
      const { endpointId } = savedEndpoint;
      return { engine: null, refusal: 'endpoint', endpointId, reason: isSaved(endpointId) ? 'engine-mismatch' : 'not-saved' };
    }
    return { engine: 'local', model: getResolvedOllamaModel() };
  }

  if (!getResolvedGeminiApiKey()) return { engine: null, refusal: 'no-gemini-key' };
  return { engine: 'gemini', model: getResolvedGeminiAnalysisModel() };
}

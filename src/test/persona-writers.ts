/* #6222 — personaWriter values as the server reports them, for the places that name the writer. */
import type { UserSettings } from '../lib/types';

export const localWriter: NonNullable<UserSettings['personaWriter']> = {
  engine: 'local',
  label: 'Ollama, qwen3.5:4b',
  problem: null,
  choice: 'automatic',
  lockedByEnv: false,
  sendsChapterTextOnFallback: false,
};

export const noWriter: NonNullable<UserSettings['personaWriter']> = {
  ...localWriter,
  engine: null,
  label: null,
  problem:
    'No model is set up to write voice descriptions. Add a Gemini key or choose a default analysis model in Model Manager.',
};

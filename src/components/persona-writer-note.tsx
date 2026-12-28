/* #6222 — the note under the Gemini key field (first-run setup and Model Manager): who writes the
   short description behind each designed voice, and what is sent to Google. The writer is the one
   the server reports; the browser never works it out. The note never disables anything. */

import type { UserSettings } from '../lib/types';

export function PersonaWriterNote({
  writer,
  keySaved,
  analysisNotReady,
  ollamaHasNoModel,
}: {
  writer: UserSettings['personaWriter'];
  keySaved: boolean;
  /* About the analysis model, so it applies only while the writer is automatic. */
  analysisNotReady: boolean;
  /* Ollama is reachable and lists no installed model. */
  ollamaHasNoModel: boolean;
}) {
  if (!writer) return null;
  return (
    <div
      data-testid="persona-writer-note"
      className="mt-2 space-y-1 text-xs text-ink/60 wrap-break-word"
    >
      <p>{mainText(writer, keySaved, analysisNotReady, ollamaHasNoModel)}</p>
      {writer.sendsChapterTextOnFallback && (
        <p>
          If the local model or endpoint cannot be reached during analysis, chapter text is sent to
          Google too. You can turn that off under Analyzer fallback in Advanced settings.
        </p>
      )}
    </div>
  );
}

/* The first state that applies (design section 5). */
function mainText(
  writer: NonNullable<UserSettings['personaWriter']>,
  keySaved: boolean,
  analysisNotReady: boolean,
  ollamaHasNoModel: boolean,
): string | null {
  if (writer.engine === null && writer.choice === 'chosen') return writer.problem;
  if (keySaved && writer.engine === 'gemini') {
    const sent =
      "With this key, Gemini writes the short description behind each designed voice. For that, the character's name, profile and up to six of their lines are sent to Google, even if your books are analysed by a local model. To change this, set Persona generation engine in Advanced settings.";
    return writer.lockedByEnv
      ? `${sent} If that setting is locked by server/.env, remove the line with Clean up, then restart Castwright.`
      : sent;
  }
  if (writer.engine === 'local' && writer.choice === 'chosen' && ollamaHasNoModel) {
    return `Voice descriptions are set to ${writer.label}, but Ollama has no model installed. Until it does, Castwright cannot write descriptions.`;
  }
  if (keySaved) {
    return writer.engine === null
      ? writer.problem
      : `Voice descriptions are written by ${writer.label}, not Gemini.`;
  }
  if (writer.engine !== null && writer.choice === 'chosen') {
    const written = `Voice descriptions are written by ${writer.label}, as set in Advanced settings. You can add a Gemini key at any time.`;
    return writer.lockedByEnv
      ? `${written} If that setting is locked by server/.env, change or remove the line there, then restart Castwright.`
      : written;
  }
  if (writer.engine === null || analysisNotReady) {
    return 'Without a Gemini key, the model you set up for analysis also writes the short description behind each designed voice. Until one works, Castwright cannot write descriptions.';
  }
  return `Without a Gemini key, ${writer.label} also writes the short description behind each designed voice. You can add a key at any time.`;
}

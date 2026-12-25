/* #6222 — the note under the Gemini key field: who writes the voice descriptions. */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PersonaWriterNote } from './persona-writer-note';
import type { UserSettings } from '../lib/types';

type Writer = NonNullable<UserSettings['personaWriter']>;

const writer = (over: Partial<Writer> = {}): Writer => ({
  engine: 'local',
  label: 'Ollama, qwen3.5:4b',
  problem: null,
  choice: 'automatic',
  lockedByEnv: false,
  sendsChapterTextOnFallback: false,
  ...over,
});

const PROBLEM =
  'Voice descriptions are set to Gemini, but there is no Gemini key. Add one in Model Manager, or change Persona generation engine in Advanced settings.';
const NO_WRITER =
  'No model is set up to write voice descriptions. Add a Gemini key or choose a default analysis model in Model Manager.';
const KEY_SAVED =
  "With this key, Gemini writes the short description behind each designed voice. For that, the character's name, profile and up to six of their lines are sent to Google, even if your books are analysed by a local model. To change this, set Persona generation engine in Advanced settings.";
const LOCK =
  'If that setting is locked by server/.env, remove the line with Clean up, then restart Castwright.';
const ALSO =
  'Without a Gemini key, Ollama, qwen3.5:4b also writes the short description behind each designed voice. You can add a key at any time.';
const NOT_SET_UP =
  'Without a Gemini key, the model you set up for analysis also writes the short description behind each designed voice. Until one works, Castwright cannot write descriptions.';
const FALLBACK =
  'If the local model or endpoint cannot be reached during analysis, chapter text is sent to Google too. You can turn that off under Analyzer fallback in Advanced settings.';

const CHOSEN =
  'Voice descriptions are written by Lab, m0, as set in Advanced settings. You can add a Gemini key at any time.';
const CHOSEN_LOCK =
  'If that setting is locked by server/.env, change or remove the line there, then restart Castwright.';
const NO_MODEL =
  'Voice descriptions are set to Ollama, qwen3.5:4b, but Ollama has no model installed. Until it does, Castwright cannot write descriptions.';
const lab = (over: Partial<Writer> = {}) =>
  writer({ engine: 'openai:lab::m0', label: 'Lab, m0', choice: 'chosen', ...over });

function show(
  w: Writer | undefined,
  keySaved = false,
  analysisNotReady = false,
  ollamaHasNoModel = false,
) {
  return render(
    <PersonaWriterNote
      writer={w}
      keySaved={keySaved}
      analysisNotReady={analysisNotReady}
      ollamaHasNoModel={ollamaHasNoModel}
    />,
  );
}
const note = () => screen.getByTestId('persona-writer-note');

describe('PersonaWriterNote', () => {
  it('renders nothing until the server has reported a writer', () => {
    const { container } = show(undefined);
    expect(container).toBeEmptyDOMElement();
  });

  it('state 1: a chosen engine that cannot write shows its problem, even when analysis is not ready', () => {
    show(writer({ engine: null, label: null, problem: PROBLEM, choice: 'chosen' }), false, true);
    expect(note().textContent).toBe(PROBLEM);
  });

  it('state 2: key saved and Gemini writes', () => {
    show(writer({ engine: 'gemini', label: 'Gemini' }), true);
    expect(note().textContent).toBe(KEY_SAVED);
  });

  it('state 2: adds the lock sentence when the setting is locked by the environment', () => {
    show(writer({ engine: 'gemini', label: 'Gemini', lockedByEnv: true }), true);
    expect(screen.getByText(`${KEY_SAVED} ${LOCK}`)).toBeInTheDocument();
  });

  it('state 3: key saved, another engine picked', () => {
    show(writer({ choice: 'chosen' }), true);
    expect(note().textContent).toBe(
      'Voice descriptions are written by Ollama, qwen3.5:4b, not Gemini.',
    );
  });

  it('state 3: key saved, chosen Ollama with no installed model: it cannot write yet', () => {
    show(writer({ choice: 'chosen' }), true, false, true);
    expect(note().textContent).toBe(NO_MODEL);
  });

  it('state 3: key saved, a chosen endpoint is not affected by an empty Ollama', () => {
    show(lab(), true, false, true);
    expect(note().textContent).toBe('Voice descriptions are written by Lab, m0, not Gemini.');
  });

  it('state 3: key saved with no writer at all shows the problem', () => {
    show(writer({ engine: null, label: null, problem: NO_WRITER }), true);
    expect(note().textContent).toBe(NO_WRITER);
  });

  it('state 4: no key and no writer is "not set up yet"', () => {
    show(writer({ engine: null, label: null, problem: NO_WRITER }));
    expect(note().textContent).toBe(NOT_SET_UP);
  });

  it('state 4: no key and analysis not ready is "not set up yet"', () => {
    show(writer(), false, true);
    expect(note().textContent).toBe(NOT_SET_UP);
  });

  it('state 5: no key, the analysis model also writes', () => {
    show(writer());
    expect(note().textContent).toBe(ALSO);
  });

  it('no key, a chosen writer: says it writes, whatever the analyzer check says', () => {
    show(lab(), false, true, true);
    expect(note().textContent).toBe(CHOSEN);
  });

  it('no key, a chosen writer locked by the environment: says how to change it', () => {
    show(lab({ lockedByEnv: true }));
    expect(note().textContent).toBe(`${CHOSEN} ${CHOSEN_LOCK}`);
  });

  it('no key, chosen Ollama with no installed model: it cannot write yet', () => {
    show(writer({ choice: 'chosen' }), false, false, true);
    expect(note().textContent).toBe(NO_MODEL);
  });

  it('no key, chosen Ollama with a model installed: says it writes', () => {
    show(writer({ choice: 'chosen' }), false, true, false);
    expect(note().textContent).toBe(
      'Voice descriptions are written by Ollama, qwen3.5:4b, as set in Advanced settings. You can add a Gemini key at any time.',
    );
  });

  it('adds the fallback sentence only when chapter text can fall back to Google', () => {
    const { unmount } = show(writer({ engine: 'gemini', label: 'Gemini' }), true);
    expect(screen.queryByText(FALLBACK)).not.toBeInTheDocument();
    unmount();
    show(writer({ engine: 'gemini', label: 'Gemini', sendsChapterTextOnFallback: true }), true);
    expect(screen.getByText(FALLBACK)).toBeInTheDocument();
  });

  it('is no fainter than text-ink/60', () => {
    show(writer());
    expect(note().className).toContain('text-ink/60');
  });
});

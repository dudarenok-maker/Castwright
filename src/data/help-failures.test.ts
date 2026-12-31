import { describe, expect, it } from 'vitest';
import { HELP_FAILURE_ENTRIES } from './help-failures';
import { HELP_TOPICS } from './help-topics';

describe('help content (fe-29)', () => {
  it('has one troubleshooting entry per FailureCode, each with title/userMessage/remediation', () => {
    for (const e of HELP_FAILURE_ENTRIES) {
      expect(e.code.length).toBeGreaterThan(0);
      expect(e.title.length).toBeGreaterThan(0);
      expect(e.userMessage.length).toBeGreaterThan(0);
      expect(e.remediation.length).toBeGreaterThan(0);
    }
    expect(HELP_FAILURE_ENTRIES.length).toBe(33);
  });
  /* #6868 -- "Restore from backup" (Account) brings back state.json only. The cast and the voices are in
     the full backup, and this is the label of the library's import button. */
  it.each(['saved-voices-damaged', 'cast-unreadable'])('the %s entry sends the user to the full backup', (code) => {
    const entry = HELP_FAILURE_ENTRIES.find((e) => e.code === code)!;
    expect(entry.remediation).toContain('full backup (.zip)');
    expect(entry.remediation).toContain('"Import portable bundle" in the library');
    expect(entry.remediation).not.toMatch(/restore/i);
  });
  it('the endpoint-missing entry is titled "cannot be used" and no longer says "yet" now that endpoints are selectable (#3084 PR 3b review pass 2, #3710 F2)', () => {
    const e = HELP_FAILURE_ENTRIES.find((x) => x.code === 'analyzer-endpoint-missing')!;
    for (const text of [e.title, e.userMessage, e.remediation]) {
      expect(text).not.toMatch(/ yet/);
    }
    expect(e.title).toMatch(/cannot be used/i);
  });
  it('the endpoint-missing entry covers every cause the code fires for (#3710 review pass 2 F)', () => {
    const e = HELP_FAILURE_ENTRIES.find((x) => x.code === 'analyzer-endpoint-missing')!;
    expect(e.userMessage).toMatch(/not configured/); // not saved / deleted
    expect(e.userMessage).toMatch(/engine is not set to OpenAI-compatible/); // saved endpoint, wrong engine
    expect(e.userMessage).toMatch(/not an endpoint model/); // OpenAI-compatible engine, a non-endpoint model
    expect(e.remediation).toMatch(/OpenAI-compatible/);
    expect(e.remediation).toMatch(/default analysis model/);
  });
  it('the auth entry is source-neutral: it is no longer a Gemini-TTS-only entry (#3084 PR 3b review pass 2)', () => {
    const e = HELP_FAILURE_ENTRIES.find((x) => x.code === 'auth')!;
    expect(e.title).not.toMatch(/Gemini/);
    expect(e.userMessage).not.toMatch(/Gemini TTS/);
    expect(e.remediation).toMatch(/Ollama/);
    expect(e.remediation).toMatch(/endpoint/i);
    expect(e.remediation).toMatch(/Settings/);
  });
  it('the analyzer-unreachable entry Help renders covers a Gemini 500/503 outage, and keeps the Ollama advice (#4718)', () => {
    const e = HELP_FAILURE_ENTRIES.find((x) => x.code === 'analyzer-unreachable')!;
    const guidance = `${e.remediation} ${e.helpDetail ?? ''}`;
    expect(guidance).toMatch(/Gemini/);
    expect(guidance).toMatch(/outage|Google/i);
    expect(guidance).toMatch(/retry|resume/i);
    expect(e.remediation).toMatch(/ollama serve/);
  });
  it('curated topics each have a title and body', () => {
    expect(HELP_TOPICS.length).toBeGreaterThanOrEqual(5);
    for (const t of HELP_TOPICS) {
      expect(t.title.length).toBeGreaterThan(0);
      expect(t.body.length).toBeGreaterThan(0);
    }
  });
});

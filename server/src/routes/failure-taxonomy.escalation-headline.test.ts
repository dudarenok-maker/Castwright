import { describe, it, expect, beforeEach } from 'vitest';
import { classifyAnalysisFailure } from './failure-taxonomy.js';
import { AnalyzerReasoningOverflowError, markServedBy, servedByOf } from '../analyzer/errors.js';
import { _resetUserSettingsCache } from '../workspace/user-settings.js';

beforeEach(() => _resetUserSettingsCache());

const mk = () => new AnalyzerReasoningOverflowError('gemini', 'gemini-3.5-flash-lite', 8100);
const CH = { chapter: { id: 1, title: 'Chapter One' } };
const UNTAGGED = 'Gemini 3.6 Flash spent its whole output budget reasoning on chapter "Chapter One" and returned no answer, so the analysis stopped.';

describe('escalation serving tag (#5703)', () => {
  it('(a) round-trips; untagged is undefined; a non-object does not throw', () => {
    const a = mk();
    const b = mk();
    markServedBy(a, 'escalation');
    expect(servedByOf(a)).toBe('escalation');
    expect(servedByOf(b)).toBeUndefined();
    expect(() => markServedBy('a string', 'escalation')).not.toThrow();
  });
});

describe('reasoning-overflow headline from the escalation tag (#5703)', () => {
  it('(b) untagged text is unchanged', () => {
    expect(classifyAnalysisFailure(mk(), 'Gemini 3.6 Flash', CH).userMessage).toBe(UNTAGGED);
  });

  it('(c) tagged escalation names the escalation model; detail, remediation and fixes are untouched', () => {
    const untagged = classifyAnalysisFailure(mk(), 'Gemini 3.6 Flash', CH);
    const err = mk();
    markServedBy(err, 'escalation');
    const f = classifyAnalysisFailure(err, 'Gemini 3.6 Flash', CH);
    expect(f.userMessage).toBe(
      'Gemini 3.6 Flash escalated to Gemini (gemini-3.5-flash-lite), which spent its whole output budget reasoning on chapter "Chapter One" and returned no answer, so the analysis stopped.',
    );
    expect(f.detail).toContain('transport=gemini model=gemini-3.5-flash-lite chapterId=1');
    expect(f.code).toBe('analyzer-reasoning-overflow');
    expect(f.remediation).toEqual(untagged.remediation);
    expect(f.fixes).toEqual(untagged.fixes);
  });

  it("(d) 'primary' and 'fallback' tags give the untagged text", () => {
    const label = 'Ollama (qwen3.5:4b)';
    const base = classifyAnalysisFailure(new AnalyzerReasoningOverflowError('ollama', 'qwen3.5:4b', 400), label, CH).userMessage;
    for (const side of ['primary', 'fallback'] as const) {
      const err = new AnalyzerReasoningOverflowError('ollama', 'qwen3.5:4b', 400);
      markServedBy(err, side);
      const msg = classifyAnalysisFailure(err, label, CH).userMessage;
      expect(msg).toBe(base);
      expect(msg).not.toContain('escalated to');
    }
  });

  it('(e) no chapter in ctx reads "a chapter"', () => {
    const err = mk();
    markServedBy(err, 'escalation');
    expect(classifyAnalysisFailure(err, 'Gemini 3.6 Flash').userMessage).toContain('reasoning on a chapter and');
  });
});

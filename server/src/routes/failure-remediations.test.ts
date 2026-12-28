import { describe, it, expect } from 'vitest';
import { FAILURE_REMEDIATIONS } from './failure-remediations.js';

/* #1979 — the Help view's static 'cloned-voice-broken' remediation used to
   list re-upload / restore consent / switch engine / reassign, and never
   mentioned re-running the clone and checking the sidecar log — the remedy
   #1978 added for 'derive-failed'. The live render path short-circuits to
   UnresolvableClonedVoiceError's own message (generation.ts), so this static
   copy is the fallback the offline Help view shows; it must not omit the
   fix for the failure a user is most likely to open Help about. */
describe('FAILURE_REMEDIATIONS.cloned-voice-broken (#1979)', () => {
  it('names re-running the clone and checking the sidecar log', () => {
    const { remediation } = FAILURE_REMEDIATIONS['cloned-voice-broken'];
    expect(remediation).toMatch(/re-run the clone/i);
    expect(remediation).toMatch(/sidecar log/i);
  });

  it('still carries every pre-existing remedy — the addition does not replace them', () => {
    const { remediation } = FAILURE_REMEDIATIONS['cloned-voice-broken'];
    expect(remediation).toMatch(/re-upload/i);
    expect(remediation).toMatch(/restore consent/i);
    expect(remediation).toMatch(/switch the book/i);
    expect(remediation).toMatch(/reassign the character/i);
  });
});

describe('FAILURE_REMEDIATIONS.attribution-ungrounded (#5197)', () => {
  it('says one neutral sentence that holds on a first analysis and on a re-analysis', () => {
    const { userMessage } = FAILURE_REMEDIATIONS['attribution-ungrounded'];
    expect(userMessage).toBe(
      'The analysis returned text that is not in this chapter, so it was not saved, and nothing for this chapter was changed.',
    );
    expect(userMessage).not.toMatch(/had before/i);
  });
});

/* ANALYZER env var was retired as the engine selector on 2026-07-15; engine
   selection moved to per-account settings in Model Manager. Remediation text
   must not reference the dead ANALYZER= path. */
describe('FAILURE_REMEDIATIONS — no ANALYZER= references', () => {
  it('no remediation text contains ANALYZER= or set ANALYZER', () => {
    for (const [key, remedy] of Object.entries(FAILURE_REMEDIATIONS)) {
      const text = `${remedy.userMessage}\n${remedy.remediation}\n${
        'helpDetail' in remedy && remedy.helpDetail ? remedy.helpDetail : ''
      }`;
      expect(text, `${key} remediation`).not.toMatch(/ANALYZER=/);
      expect(text, `${key} remediation`).not.toMatch(/set ANALYZER/i);
    }
  });
});

/* The Model Manager "Cloud fallback" switch is gone; Advanced settings → Analyzer fallback replaced it. */
describe('FAILURE_REMEDIATIONS — the retired Cloud fallback switch', () => {
  it('sends nobody to it', () => {
    const text = JSON.stringify(FAILURE_REMEDIATIONS);
    expect(text).not.toMatch(/cloud fallback/i);
    expect(FAILURE_REMEDIATIONS['analyzer-unreachable'].helpDetail).toContain('Analyzer fallback');
  });
});

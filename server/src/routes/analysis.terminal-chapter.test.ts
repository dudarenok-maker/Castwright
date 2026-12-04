/* #5145 review fix -- which chapter the terminal failure names. */
import { describe, it, expect } from 'vitest';
import type { AnalysisJob } from './analysis.js';
import { terminalFailureChapter } from './analysis.js';
import { UngroundedAttributionError } from './failure-taxonomy.js';

const jobWith = (overflow?: { id: number; title?: string }): AnalysisJob =>
  ({ reasoningOverflowChapter: overflow }) as unknown as AnalysisJob;

describe('terminalFailureChapter', () => {
  it("names the ungrounded error's own chapter even when another chapter's reasoning overflow was noted", () => {
    const err = new UngroundedAttributionError({ id: 7, title: 'Seven' });
    expect(terminalFailureChapter(jobWith({ id: 2, title: 'Two' }), err)).toEqual({ id: 7, title: 'Seven' });
  });

  it("falls back to the reasoning overflow's chapter for any other error", () => {
    expect(terminalFailureChapter(jobWith({ id: 2, title: 'Two' }), new Error('boom'))).toEqual({ id: 2, title: 'Two' });
  });

  it('names the ungrounded error chapter when no overflow was noted', () => {
    const err = new UngroundedAttributionError({ id: 7 });
    expect(terminalFailureChapter(jobWith(), err)).toEqual({ id: 7 });
  });
});

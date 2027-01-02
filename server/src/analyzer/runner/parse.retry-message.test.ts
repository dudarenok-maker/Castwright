/* #5881 pass 2 (finding B, owner decision 2026-12-15) — buildRetryMessage lists at most RETRY_MESSAGE_MAX_ISSUES zod
   issues, each bounded, then one count line, so the correction a replayed retry carries is a real bound the cloud
   stage-1 reserve can price. The issues are built by parseAndValidate on stage1ChapterSchema, which the reply check follows. */

import { describe, it, expect } from 'vitest';
import { parseAndValidate, buildRetryMessage, RETRY_MESSAGE_MAX_ISSUES, RETRY_MESSAGE_MAX_ISSUE_CHARS } from './parse.js';
import { stage1ChapterSchema, stage2Schema } from '../../handoff/schemas.js';
import { charsPerTokenForText } from '../token-budget.js';
import { STAGE1_CLOUD_RETRY_REPLAY_TOKENS, STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS } from '../stage1-chunk.js';

/* `characters` characters, each missing `role` and `color`: 2 issues per character. */
const failureWithIssues = (issueCount: number) => {
  const characters = Array.from({ length: Math.ceil(issueCount / 2) }, (_, i) => ({ id: `p-${i}`, name: 'Антон Городецкий', evidence: [{ quote: 'q' }] }));
  const r = parseAndValidate(JSON.stringify({ characters }), stage1ChapterSchema);
  if (r.ok || r.kind !== 'schema-validation') throw new Error('expected a schema failure');
  const detail = (r.detail as unknown[]).slice(0, issueCount);
  return { ...r, detail };
};
const correctionTokens = (m: string) => m.length / charsPerTokenForText(m);
/* The wording the message had before the cap, rebuilt here so the 1-2 issue output is pinned byte for byte. */
const legacy = (detail: unknown) =>
  `Your previous response failed schema validation. Fix the following issues and resend the corrected JSON. Return ONLY the JSON object — no prose, no code fences.\n\n${JSON.stringify(detail, null, 2)}`;

describe('buildRetryMessage — the issue list is capped', () => {
  it.each([1, 2])('%i issue(s): the message is byte-for-byte the uncapped one', (n) => {
    const f = failureWithIssues(n);
    expect(f.detail).toHaveLength(n);
    expect(buildRetryMessage(f as never)).toBe(legacy(f.detail));
  });

  it.each([12, 30])('%i issues: lists the first N, then the count of the rest, under the allowance', (n) => {
    const f = failureWithIssues(n);
    const m = buildRetryMessage(f as never);
    expect(m).toContain(JSON.stringify((f.detail as unknown[]).slice(0, RETRY_MESSAGE_MAX_ISSUES), null, 2));
    expect(m).toContain(`…and ${n - RETRY_MESSAGE_MAX_ISSUES} more problems`);
    expect(m.match(/"code"/g)).toHaveLength(RETRY_MESSAGE_MAX_ISSUES);
    expect(correctionTokens(m)).toBeLessThanOrEqual(STAGE1_CLOUD_RETRY_REPLAY_TOKENS - STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS);
  });

  it('the count line is grammatical and claims nothing about the unlisted issues', () => {
    const f = failureWithIssues(RETRY_MESSAGE_MAX_ISSUES + 1);
    const m = buildRetryMessage(f as never);
    expect(m.endsWith('\n\n…and 1 more problem')).toBe(true);
    expect(m).not.toContain('same kind');
    expect(buildRetryMessage(failureWithIssues(RETRY_MESSAGE_MAX_ISSUES + 2) as never).endsWith('\n\n…and 2 more problems')).toBe(true);
  });

  it('a real invalid_value issue (pretty 274+ chars) goes out as compact JSON, uncut and with no ellipsis', () => {
    const sentences = Array.from({ length: 42 }, (_, i) => ({ id: i + 1, chapterId: 1, characterId: 'n', text: 't', ...(i === 41 ? { emotion: 'fearful' } : {}) }));
    const r = parseAndValidate(JSON.stringify({ sentences }), stage2Schema);
    if (r.ok || r.kind !== 'schema-validation') throw new Error('expected a schema failure');
    const issue = (r.detail as unknown[])[0];
    expect(JSON.stringify(issue, null, 2).length).toBeGreaterThan(RETRY_MESSAGE_MAX_ISSUE_CHARS);
    expect(JSON.stringify(issue).length).toBeLessThanOrEqual(RETRY_MESSAGE_MAX_ISSUE_CHARS);
    const m = buildRetryMessage({ ...r, detail: [issue] } as never);
    expect(m.endsWith(`\n\n[\n  ${JSON.stringify(issue)}\n]`)).toBe(true);
    expect(m).not.toContain('…');
  });

  it('only text actually cut ends in an ellipsis', () => {
    const huge = { code: 'custom', path: ['x'], message: 'y'.repeat(400) };
    const m = buildRetryMessage({ ok: false, kind: 'schema-validation', detail: [huge] } as never);
    expect(m).toContain('…\n]');
  });

  it('exactly N issues carry no count line', () => {
    const f = failureWithIssues(RETRY_MESSAGE_MAX_ISSUES);
    expect(buildRetryMessage(f as never)).toBe(legacy(f.detail));
  });

  it('one huge issue cannot blow the cap: each listed issue is bounded, Cyrillic keys included', () => {
    const huge = { code: 'unrecognized_keys', keys: Array.from({ length: 80 }, (_, i) => `ключ-${i}`), path: ['characters', 0], message: 'Unrecognized keys: ' + 'ключ, '.repeat(60) };
    const f = { ok: false as const, kind: 'schema-validation' as const, detail: [huge, huge, huge, huge] };
    const m = buildRetryMessage(f as never);
    const budget = STAGE1_CLOUD_RETRY_REPLAY_TOKENS - STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS;
    expect(correctionTokens(m)).toBeLessThanOrEqual(budget);
    expect(m.length).toBeLessThan(RETRY_MESSAGE_MAX_ISSUES * (RETRY_MESSAGE_MAX_ISSUE_CHARS + 20) + 600);
  });

  it('invalid-json and a non-array detail are unchanged', () => {
    const bad = { ok: false as const, kind: 'invalid-json' as const, detail: 'Unexpected token' };
    expect(buildRetryMessage(bad)).toContain('Unexpected token');
    const odd = { ok: false as const, kind: 'schema-validation' as const, detail: { message: 'x' } };
    expect(buildRetryMessage(odd as never)).toBe(legacy(odd.detail));
  });
});

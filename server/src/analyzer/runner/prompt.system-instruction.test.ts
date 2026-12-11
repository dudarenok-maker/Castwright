/* #2366 (plan 298 task 5) — the system wrapper around a skill. The snapshots were
   taken before it became skill-aware. */

import { describe, it, expect } from 'vitest';
import { buildSystemInstruction } from './prompt.js';

describe('buildSystemInstruction for every skill but the units one', () => {
  it.each([
    undefined,
    'whole_book_stage1',
    'per_chapter_stage1',
    'per_chapter_stage2',
    'emotion_annotation',
    'script_review',
    'instruct_annotation',
    'non_story_classification',
  ])('is byte-identical for %s', (skillName) => {
    expect(buildSystemInstruction('SKILL BODY', 'en', skillName)).toMatchSnapshot('en');
    expect(buildSystemInstruction('SKILL BODY', 'ru', skillName)).toMatchSnapshot('ru');
  });
});

describe('buildSystemInstruction for the units skill', () => {
  it('takes its field-name example from the units reply, with no chapterId', () => {
    const system = buildSystemInstruction('SKILL BODY', 'en', 'per_chapter_stage2_units');
    expect(system).not.toContain('chapterId');
    expect(system).toContain('(e.g. `u`, not `units`; `who`, not `speaker`)');
    expect(system).toContain('# SKILL\n\nSKILL BODY');
  });
});

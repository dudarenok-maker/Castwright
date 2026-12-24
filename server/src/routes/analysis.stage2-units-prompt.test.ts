/* #2366 (plan 298 task 5) — the stage-2 inbox builders. The snapshots were taken
   from the builders before they gained a units variant. */

import { describe, it, expect } from 'vitest';
import type { Stage1Output } from '../handoff/schemas.js';
import { buildStage2ChapterInbox, buildStage2ChunkInbox } from './analysis.js';

const stage1 = {
  characters: [
    { id: 'narrator', name: 'Narrator', role: 'Narrator' },
    { id: 'wren', name: 'Wren', role: 'Pilot', aliases: ['the pilot'] },
  ],
} as unknown as Stage1Output;
const chapter = { id: 3, title: 'The Crossing', body: '"Cast off," said Wren.\n\nThe rope fell.' };
const subBody = '"Hold the line," said Wren.';
const context = 'The tide turned before noon.\n\nWren watched it from the rail.';

const chapterInbox = (firstPersonId: string | null) =>
  buildStage2ChapterInbox('m-1', 'Synthetic Book', stage1, chapter, firstPersonId);

const chunkInbox = (
  precedingContext: string | null,
  firstPersonId: string | null,
  lastSpeakerId: string | null,
) =>
  buildStage2ChunkInbox(
    'm-1',
    'Synthetic Book',
    stage1,
    chapter,
    subBody,
    precedingContext,
    firstPersonId,
    lastSpeakerId,
  );

describe('stage-2 inbox builders without unit lines', () => {
  it('builds the chapter inbox byte-identically', () => {
    expect(chapterInbox(null)).toMatchSnapshot();
    expect(chapterInbox('wren')).toMatchSnapshot();
  });

  it('builds the chunk inbox byte-identically', () => {
    expect(chunkInbox(null, null, null)).toMatchSnapshot();
    expect(chunkInbox(context, 'wren', 'wren')).toMatchSnapshot();
  });
});

describe('stage-2 inbox builders with unit lines', () => {
  const unitLines = '1: "Hold fast,"\n2: said Wren.';
  const variants = [
    {
      name: 'chapter',
      body: chapter.body,
      heading: '## Chapter 3 — The Crossing',
      prompt: buildStage2ChapterInbox('m-1', 'Synthetic Book', stage1, chapter, null, unitLines),
    },
    {
      name: 'chunk',
      body: subBody,
      heading: '## Section to attribute (Chapter 3 — The Crossing)',
      prompt: buildStage2ChunkInbox(
        'm-1',
        'Synthetic Book',
        stage1,
        chapter,
        subBody,
        context,
        null,
        null,
        unitLines,
      ),
    },
  ];

  it.each(variants)('$name: ends on the numbered lines, not the raw body', (variant) => {
    expect(variant.prompt.endsWith(`${variant.heading}\n\n${unitLines}\n`)).toBe(true);
    expect(variant.prompt).not.toContain(variant.body);
  });

  it.each(variants)('$name: asks for one entry per unit in the units shape', ({ prompt }) => {
    const flat = prompt.replace(/\s+/g, ' ');
    expect(flat).toContain('Return one entry for each numbered unit');
    expect(flat).toContain('numbered-units shape');
    expect(flat).toContain("`w` echoes that line's first word");
    expect(flat).toContain('{"u":[[n,w,who],…]}');
    expect(flat).not.toContain('For every sentence in the');
    expect(flat).not.toContain('All `chapterId` values');
    expect(prompt).toContain('\nchapterId: 3\n');
  });

  it('leaves the preceding context of a chunk un-numbered', () => {
    expect(variants[1].prompt).toContain(
      `Do NOT emit any sentences for this text.\n\n${context}\n\n## Section to attribute`,
    );
  });
});

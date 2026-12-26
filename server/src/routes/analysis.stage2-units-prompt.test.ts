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

  /* #6294 — the wording and blank lines are the ones measured; keep them byte for byte. */
  it.each(variants)('$name: gives the text as prose, then the numbered lines', (variant) => {
    const block = `First the text as the book prints it. Read it to learn who is present and who speaks:

<text>
${variant.body}
</text>

The same text again, split into the numbered lines to answer:

${unitLines}`;
    expect(variant.prompt.endsWith(`${variant.heading}\n\n${block}\n`)).toBe(true);
  });

  it('gives a chunk its own text, not the whole chapter', () => {
    expect(variants[1].prompt).not.toContain('The rope fell.');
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

describe('stage-2 roster order in the units prompt (#6294)', () => {
  const cast = {
    characters: [
      { id: 'narrator', name: 'Narrator', role: 'Narrator' },
      { id: 'quill', name: 'Quill', role: 'Cook' },
      { id: 'bliss', name: 'Bliss', role: 'Clerk' },
      { id: 'marcus', name: 'Marcus', role: 'Pilot' },
    ],
  } as unknown as Stage1Output;
  /* Marcus, listed last, is named far more often than anyone. */
  const section = '"Marcus?" said Bliss. Marcus ran. Marcus fell. Marcus rose.';
  const whole = { ...chapter, body: section };
  const rosterOf = (prompt: string) => [...prompt.matchAll(/"id": "([^"]+)"/g)].map((m) => m[1]);
  const inCastOrder = ['narrator', 'quill', 'bliss', 'marcus'];

  it('keeps the cast order in a chapter units prompt', () => {
    const prompt = buildStage2ChapterInbox('m-1', 'Synthetic Book', cast, whole, null, '1: x');
    expect(rosterOf(prompt)).toEqual(inCastOrder);
  });

  it('keeps the cast order in a chunk units prompt', () => {
    const prompt = buildStage2ChunkInbox(
      'm-1',
      'Synthetic Book',
      cast,
      whole,
      section,
      null,
      null,
      null,
      '1: x',
    );
    expect(rosterOf(prompt)).toEqual(inCastOrder);
  });
});

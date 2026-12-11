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

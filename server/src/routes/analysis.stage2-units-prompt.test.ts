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

describe('stage-2 roster order in the units prompt (#2366)', () => {
  const cast = {
    characters: [
      { id: 'narrator', name: 'Narrator', role: 'Narrator' },
      { id: 'quill', name: 'Quill', role: 'Cook' },
      { id: 'bliss', name: 'Bliss', role: 'Clerk' },
      { id: 'marcus', name: 'Marcus', role: 'Pilot' },
    ],
  } as unknown as Stage1Output;
  /* Marcus leads the chapter as a whole; Bliss leads the section. */
  const section = '"Bliss?" said Bliss. Marcus waited.';
  const whole = { ...chapter, body: `${section}\n\nMarcus ran. Marcus fell. Marcus rose.` };
  const rosterOf = (prompt: string) => [...prompt.matchAll(/"id": "([^"]+)"/g)].map((m) => m[1]);
  const chapterPrompt = (unitLines?: string) =>
    buildStage2ChapterInbox('m-1', 'Synthetic Book', cast, whole, null, unitLines);
  const chunkPrompt = (unitLines?: string) =>
    buildStage2ChunkInbox(
      'm-1',
      'Synthetic Book',
      cast,
      whole,
      section,
      null,
      null,
      null,
      unitLines,
    );

  it('orders a chapter units prompt by the chapter text', () => {
    expect(rosterOf(chapterPrompt('1: x'))).toEqual(['narrator', 'marcus', 'bliss', 'quill']);
  });

  it('orders a chunk units prompt by that chunk text, not the whole chapter', () => {
    expect(rosterOf(chunkPrompt('1: x'))).toEqual(['narrator', 'bliss', 'marcus', 'quill']);
  });

  it('keeps the cast order in both full-text prompts', () => {
    const inCastOrder = ['narrator', 'quill', 'bliss', 'marcus'];
    expect(rosterOf(chapterPrompt())).toEqual(inCastOrder);
    const marcusSection = buildStage2ChunkInbox(
      'm-1',
      'Synthetic Book',
      cast,
      whole,
      'Marcus ran. Marcus fell.',
      null,
      null,
      null,
    );
    expect(rosterOf(marcusSection)).toEqual(inCastOrder);
    expect(rosterOf(chunkPrompt())).toEqual(inCastOrder);
  });
});

describe('stage-2 units prompt echo wording by language (#6180)', () => {
  const unitLines = '1: x';
  const builders = [
    {
      name: 'chapter',
      build: (language?: string) =>
        buildStage2ChapterInbox(
          'm-1',
          'Synthetic Book',
          stage1,
          chapter,
          null,
          unitLines,
          language,
        ),
    },
    {
      name: 'chunk',
      build: (language?: string) =>
        buildStage2ChunkInbox(
          'm-1',
          'Synthetic Book',
          stage1,
          chapter,
          subBody,
          null,
          null,
          null,
          unitLines,
          language,
        ),
    },
  ];

  it.each(builders)('$name: the en units prompt is byte-identical', ({ build }) => {
    expect(build('en')).toMatchSnapshot();
  });

  it.each(builders)('$name: every other spaced language gets the en wording', ({ build }) => {
    for (const language of [undefined, 'de', 'ru', 'es', 'fr']) {
      expect(build(language)).toBe(build('en'));
    }
  });

  it.each(builders)('$name: asks zh and ja to echo two characters', ({ build }) => {
    for (const language of ['zh', 'zh-CN', 'ja', 'ja-JP']) {
      const flat = build(language).replace(/\s+/g, ' ');
      expect(flat).toContain("`w` echoes that line's first two characters");
      expect(flat).not.toContain("echoes that line's first word");
    }
  });

  it.each(builders)('$name: words split.start in characters for zh and ja only', ({ build }) => {
    for (const language of ['zh', 'zh-CN', 'ja', 'ja-JP']) {
      const flat = build(language).replace(/\s+/g, ' ');
      expect(flat).toContain('`split.start` is the first six characters of the second part');
    }
    for (const language of [undefined, 'en', 'de', 'ru', 'es', 'fr']) {
      expect(build(language)).not.toContain('split.start');
    }
  });
});

describe('stage-2 roster order in a zh or ja units prompt (#6180)', () => {
  const cast = {
    characters: [
      { id: 'bei', name: '贝林', role: 'Mason' },
      { id: 'bu', name: '布兰', role: 'Mason' },
    ],
  } as unknown as Stage1Output;
  const body = '然后布兰说，布兰走了。';
  const rosterOf = (prompt: string) => [...prompt.matchAll(/"id": "([^"]+)"/g)].map((m) => m[1]);

  it.each(['zh', 'ja'])('finds names inside unspaced %s text', (language) => {
    const whole = buildStage2ChapterInbox(
      'm-1',
      'Synthetic Book',
      cast,
      { ...chapter, body },
      null,
      '1: x',
      language,
    );
    const section = buildStage2ChunkInbox(
      'm-1',
      'Synthetic Book',
      cast,
      chapter,
      body,
      null,
      null,
      null,
      '1: x',
      language,
    );
    expect(rosterOf(whole)).toEqual(['bu', 'bei']);
    expect(rosterOf(section)).toEqual(['bu', 'bei']);
  });
});

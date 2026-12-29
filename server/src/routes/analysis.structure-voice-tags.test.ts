/* #6708 — the importer writes inline voice tags (`AUDIO_TAGS`) into the stored
   chapter text. The dialogue-structure engine reads that text and matches the
   model's sentences, which mostly come back without the tags, so every tag has to
   be left out on both sides. All text here is invented for this test. */

import { describe, expect, it } from 'vitest';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import { conventionsFor } from '../analyzer/dialogue-structure/lang/index.js';
import { crossExamine } from '../analyzer/dialogue-structure/cross-examine.js';
import { buildStructureEvidence } from '../analyzer/dialogue-structure/evidence.js';
import { escalateFlaggedWindows } from '../analyzer/dialogue-structure/escalation.js';
import { structureText } from '../analyzer/wrapped-lines.js';
import { computeAttributionMeasurement } from '../store/attribution-health.js';
import type { SentenceOutput, Stage1Output } from '../handoff/schemas.js';
import { runStructureEngine } from './analysis.js';

const EN = conventionsFor('en')!;

const ROSTER: Stage1Output['characters'] = [
  { id: 'tom', name: 'Tom', role: 'lead', color: '#111111', gender: 'male' },
  { id: 'mara', name: 'Mara', role: 'lead', color: '#222222', gender: 'female' },
];
const STAGE1: Stage1Output = { characters: ROSTER, chapters: [{ id: 1, title: 'One' }] };

/* Tags after an opening quote, mid-quote, at the end of a quote, with no space, on
   a line of their own and before narration. `[sic]` is the author's own. */
const TAGGED = [
  '"[emphatic] Never again," said Tom.',
  '"We should [sighs] go home now," said Mara.',
  '"It is far too late [hesitant]" said Tom.',
  '"[shouting]Stop right there!" said Mara.',
  '[emphatic]',
  'The sign read [sic] in red paint.',
  '[laughs] "Then we wait."',
].join('\n');

const PLAIN = [
  '"Never again," said Tom.',
  '"We should go home now," said Mara.',
  '"It is far too late" said Tom.',
  '"Stop right there!" said Mara.',
  'The sign read [sic] in red paint.',
  '"Then we wait."',
].join('\n');

const TEXTS: Array<[string, string]> = [
  ['mara', '"Never again,"'],
  ['narrator', 'said Tom.'],
  ['mara', '"We should go home now,"'],
  ['narrator', 'said Mara.'],
  ['tom', '"It is far too late"'],
  ['narrator', 'said Tom.'],
  ['mara', '"Stop right there!"'],
  ['narrator', 'said Mara.'],
  ['narrator', 'The sign read [sic] in red paint.'],
  ['tom', '"Then we wait."'],
];

const sentences = (texts: Array<[string, string]> = TEXTS): SentenceOutput[] =>
  texts.map(([characterId, text], i) => ({ id: i + 1, chapterId: 1, characterId, text }));

/* The same sentences as a model that copied the tags through would return them. */
const TAGGED_TEXTS: Array<[string, string]> = TEXTS.map(([who, text]) => [
  who,
  text
    .replace('"Never', '"[emphatic] Never')
    .replace('should go', 'should [sighs] go')
    .replace('late"', 'late [hesitant]"')
    .replace('"Stop', '"[shouting]Stop')
    .replace('"Then', '[laughs] "Then'),
]);

const run = (body: string, list: SentenceOutput[] = sentences()) =>
  runStructureEngine({ sentences: list, body, stage1: STAGE1, conventions: EN });

const verdicts = (r: ReturnType<typeof run>) =>
  r.examined.sentences.map((s) => [s.characterId, s.confidence]);

describe('#6708 voice tags and the structure engine', () => {
  it('matches every sentence of a tagged chapter, with or without the tags', () => {
    const plain = run(PLAIN);
    expect(plain.alignment.alignedPct).toBe(100);
    for (const texts of [TEXTS, TAGGED_TEXTS]) {
      const tagged = run(TAGGED, sentences(texts));
      expect(tagged.alignment.alignedPct).toBe(100);
      expect(tagged.examined.report).toEqual(plain.examined.report);
      expect(verdicts(tagged)).toEqual(verdicts(plain));
    }
    // The engine's sentences are the model's: a kept tag stays on the sentence.
    expect(run(TAGGED, sentences(TAGGED_TEXTS)).examined.sentences[0].text).toBe(
      '"[emphatic] Never again,"',
    );
  });

  it('gives offsets into the text it returns, which is the chapter without its tags', () => {
    const tagged = run(TAGGED);
    expect(tagged.body).toBe(PLAIN);
    expect(tagged.paras).toEqual(run(PLAIN).paras);
    const spoken = tagged.paras.flatMap((p) =>
      p.spans.filter((s) => s.kind === 'speech').map((s) => tagged.body.slice(s.start, s.end)),
    );
    expect(spoken[1]).toContain('We should go home now');
    expect(spoken.at(-1)).toContain('Then we wait');
  });

  it('leaves a chapter without tags, and an author’s bracketed words, as they are', () => {
    expect(run(PLAIN).body).toBe(PLAIN);
    expect(structureText(PLAIN, EN).body).toBe(PLAIN);
    const author = '"Read the [note] first," said Tom.';
    expect(structureText(author, EN).body).toBe(author);
  });

  it('reads a dash marker behind a kept tag as the start of speech', () => {
    const [sentence] = sentences([['tom', '[emphatic] — Бежим.']]);
    const examined = crossExamine(
      {
        aligned: [{ sentence, spans: [{ kind: 'narration', start: 0, end: 8 }], lumped: false }],
        alignedPct: 100,
      },
      {
        rosterIds: new Set(['tom']),
        unknownBucketIds: new Set<string>(),
        alignmentFloorPct: 80,
        dialogueOpen: conventionsFor('ru')!.dialogueOpen,
      },
    );
    expect(examined.sentences[0].characterId).toBe('tom');
  });

  it('quotes the right words to the escalation model', async () => {
    const body = [
      '"[emphatic] Ready?" said Anton.',
      '"[sighs] Ready," said Olga.',
      '"Con[emphatic] firmed," said Boris.',
      '[hesitant] "Then let us go."',
      '"After [laughs] you."',
    ].join('\n');
    const stage1: Stage1Output = {
      characters: ['anton', 'olga', 'boris'].map((id) => ({
        id,
        name: id[0].toUpperCase() + id.slice(1),
        role: 'lead',
        color: '#111111',
      })),
      chapters: STAGE1.chapters,
    };
    const list = sentences([
      ['anton', 'Ready?'],
      ['olga', 'Ready,'],
      ['boris', 'Confirmed,'],
      ['narrator', 'Then let us go.'],
      ['narrator', 'After you.'],
    ]);
    const engine = runStructureEngine({ sentences: list, body, stage1, conventions: EN });
    const prompts: string[] = [];
    await escalateFlaggedWindows({
      sentences: engine.examined.sentences,
      flags: engine.examined.flags,
      paras: engine.paras,
      body: engine.body,
      analyzer: {
        runAttributionEscalation: (_m: string, _c: number, _w: number, prompt: string) => {
          prompts.push(prompt);
          return Promise.resolve(null);
        },
      } as unknown as Analyzer,
      manuscriptId: 'm1',
      chapterId: 1,
      stageCall: { language: 'en' } as StageCall,
      rosterIds: engine.rosterIds,
      budget: { remainingWindows: 5 },
      maxWindowsPerChapter: 5,
    });
    const prompt = prompts.join('\n');
    expect(prompt).toContain('>>4<< "Then let us go."');
    expect(prompt).toContain('>>5<< "After you."');
    expect(prompt).not.toMatch(/\[(?:emphatic|sighs|hesitant|laughs)\]/);
  });

  it('puts the script-review evidence on the right sentences', () => {
    const roster = ROSTER.map(({ id, name, gender }) => ({ id, name, gender }));
    const plain = buildStructureEvidence(PLAIN, sentences(), roster, 'en');
    expect(plain.get(1)).toBe('[structure: speech, structure names Tom]');
    expect(buildStructureEvidence(TAGGED, sentences(), roster, 'en')).toEqual(plain);
  });

  it('measures a tagged chapter the same as an untagged one', () => {
    const measure = (body: string) =>
      computeAttributionMeasurement({
        language: 'en',
        languageSource: 'declared',
        bodies: { 1: body },
        sentences: sentences(),
        roster: ROSTER,
        cast: [{ id: 'narrator' }, { id: 'tom' }, { id: 'mara' }],
        cacheHasOriginField: true,
      });
    expect(measure(TAGGED)).toEqual(measure(PLAIN));
    expect(measure(TAGGED).unattributedSpeech).toBe(0);
  });

  it('joins wrapped lines the same way with tags in them', () => {
    const wrapped = [
      'the old lighthouse keeper walked down to the',
      'harbour every morning and counted all of the',
      'boats that had come home during the night and',
      'wrote their names into a large book that had',
      'belonged to his father before him and to his',
      'grandfather before that, and nobody else was',
      'ever allowed to touch it or to read from it.',
    ];
    const tagged = [...wrapped];
    tagged[1] = tagged[1].replace('and counted', 'and [emphatic] counted');
    tagged[3] = `[sighs] ${tagged[3]}`;
    tagged.splice(5, 0, '[emphatic]');
    const plain = structureText(wrapped.join('\n'), EN);
    expect(plain.body).toBe(wrapped.join(' '));
    expect(structureText(tagged.join('\n'), EN)).toEqual(plain);
  });
});

describe('#6708 a tag with the source’s own space beside it', () => {
  const NARRATION = [
    'The tide was low that morning.',
    'Gulls picked over the weed.',
    'Nothing moved on the road.',
    'The boats lay on their sides.',
  ];

  it('keeps the two words apart, so the tag still names the speaker', () => {
    const body = [
      '“We should leave before the tide turns,” said[emphatic]  Mara.',
      ...NARRATION,
    ].join('\n\n');
    const list = sentences(
      ['“We should leave before the tide turns,”', 'said Mara.', ...NARRATION].map((text) => [
        'narrator',
        text,
      ]),
    );
    const engine = run(body, list);
    expect(engine.alignment.alignedPct).toBe(100);
    expect(engine.examined.sentences[0].characterId).toBe('mara');
  });
});

describe('#6708 a sentence saved with a space where its tag stood, inside any quote marks', () => {
  const OPENING: Array<[string, string]> = [
    ['«', '»'],
    ['‘', '’'],
    ["'", "'"],
    ['»', '«'],
    ['"', '"'],
  ];
  it.each(OPENING)('matches %s Run!%s', (open, close) => {
    const body = Array(4).fill(`${open}[excited] Run!${close} said Tom.`).join('\n\n');
    const saved = sentences(
      Array.from({ length: 4 }).flatMap((): Array<[string, string]> => [
        ['mara', `${open} Run!${close}`],
        ['narrator', 'said Tom.'],
      ]),
    );
    expect(run(body, saved).alignment.alignedPct).toBe(100);
  });

  const CLOSING: Array<[string, string]> = [
    ['“', '”'],
    ['"', '"'],
    ['‘', '’'],
    ["'", "'"],
    ['«', '»'],
    ['»', '«'],
    ['„', '“'],
  ];
  it.each(CLOSING)('matches %sI know %s', (open, close) => {
    const body = Array(4).fill(`${open}I know [sighs]${close} said Tom.`).join('\n\n');
    const saved = sentences(
      Array.from({ length: 4 }).flatMap((): Array<[string, string]> => [
        ['mara', `${open}I know ${close}`],
        ['narrator', 'said Tom.'],
      ]),
    );
    expect(run(body, saved).alignment.alignedPct).toBe(100);
  });
});

describe('#6708 a sentence saved whole, with the space before its closing quote', () => {
  it.each(['"', '“'])('matches %sI know " said Tom.', (open) => {
    const close = open === '"' ? '"' : '”';
    const body = Array(4).fill(`${open}I know [sighs]${close} said Tom.`).join('\n\n');
    const saved = sentences(
      Array(4).fill(['narrator', `${open}I know ${close} said Tom.`] as [string, string]),
    );
    expect(run(body, saved).alignment.alignedPct).toBe(100);
  });
});

/* One case for each spelling `sentenceSearchText` tries: each matches by that one only. */
describe('#6708 which side of a saved sentence loses its space', () => {
  it.each([
    ['the opening side', '“[hesitant] Well . . . ”', '“ Well . . . ”'],
    ['the closing side', '“ . . . Well [sighs]”', '“ . . . Well ”'],
    ['both, opening first', 'Tom said “[excited] Run [sighs]” now.', 'Tom said “ Run ” now.'],
    ['both, closing first', '"[excited] Run [sighs]" said Tom.', '" Run " said Tom.'],
  ])('matches %s', (_side, stored, saved) => {
    const body = Array(4).fill(stored).join('\n\n');
    const list = sentences(Array(4).fill(['narrator', saved] as [string, string]));
    expect(run(body, list).alignment.alignedPct).toBe(100);
  });
});

describe('#6708 a sentence saved as `“ Run!”`, where the chapter reads `“Run!”`', () => {
  const body = Array(5).fill('“[excited] Run!” said Tom.').join('\n\n');
  const saved = sentences(
    Array.from({ length: 5 }).flatMap((): Array<[string, string]> => [
      ['mara', '“ Run!”'],
      ['narrator', 'said Tom.'],
    ]),
  );

  it('still matches the chapter', () => {
    expect(run(body, saved.map((s) => ({ ...s }))).alignment.alignedPct).toBe(100);
    const health = computeAttributionMeasurement({
      language: 'en',
      languageSource: 'declared',
      bodies: { 1: body },
      sentences: saved,
      roster: ROSTER,
      cast: [{ id: 'narrator' }, { id: 'tom' }, { id: 'mara' }],
      cacheHasOriginField: true,
    });
    expect(health.unattributedSpeech).toBe(0);
    const roster = ROSTER.map(({ id, name, gender }) => ({ id, name, gender }));
    expect(buildStructureEvidence(body, saved, roster, 'en').size).toBe(5);
  });

  it('leaves a chapter that prints the space itself alone', () => {
    const french = '« Oui. » dit Tom.';
    const list = sentences([
      ['tom', '« Oui. »'],
      ['narrator', 'dit Tom.'],
    ]);
    expect(run(french, list).alignment.alignedPct).toBe(100);
  });
});

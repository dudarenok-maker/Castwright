/* #6491 — which speech a tag names when a Chinese paragraph holds tags on both sides of
   a speech, and that no other language changed, through the parser and the structure
   engine. Sentences here are invented. */

import { describe, expect, it } from 'vitest';
import { conventionsFor } from '../analyzer/dialogue-structure/lang/index.js';
import { buildNameIndex } from '../analyzer/dialogue-structure/name-matcher.js';
import { parseChapterStructure } from '../analyzer/dialogue-structure/parser.js';
import { foldMinorCast } from '../analyzer/fold-minor-cast.js';
import { runStructureEngine } from './analysis.js';

const CASTS: Record<string, Record<string, string>> = {
  en: { tom: 'Tom', anne: 'Anne' },
  de: { tom: 'Tom', anne: 'Anna' },
  fr: { tom: 'Paul', anne: 'Anne' },
  zh: { tom: '王明', anne: '李华' },
};

/** [name, language, paragraph, the speaker the tags name for each speech (null: none)] */
type Case = [string, string, string, Array<string | null>];

const CASES: Case[] = [
  // Chinese: a tag ending in a colon names the speech after it, and keeps one
  // in front of it that ends in a comma.
  ['joined tag after', 'zh', '王明等着回答：“不，”李华说道。', ['anne']],
  ['beat after', 'zh', '王明说道：“好。”李华点头。', ['tom']],
  ['aside after', 'zh', '王明说道：“好。”李华知道了。', ['tom']],
  ['both tags', 'zh', '“走吧，”王明说道，李华答道：“好。”', ['tom', 'anne']],
  ['joined colon tag', 'zh', '“你来了，”王明说道：“坐吧。”', ['tom', 'tom']],
  ['an earlier tag', 'zh', '王明说道：“停。”一片寂静。“什么？”李华答道：“没有。”', ['tom', null, 'anne']],
  // A comma does not take a speech from the colon tag that introduces it, and the
  // speech before hears the first clause only.
  ['comma behind a colon', 'zh', '王明说道：“好，”李华答道：“是。”', ['tom', 'anne']],
  ['first clause only', 'zh', '“走吧，”他说道，李华答道：“好。”', [null, 'anne']],
  ['behind a colon, no verb', 'zh', '王明：“好，”李华答道：“是。”', [null, 'anne']],
  ['dash in front of the clause', 'zh', '“走吧，”——王明说道：“快。”', ['tom', 'tom']],
  // A gap ending in a colon stops an earlier tag, with or without a listed verb.
  ['unlisted verb', 'zh', '王明問道：「好嗎？」李华曰：「好。」', ['tom', null]],
  ['no verb', 'zh', '王明说道：“走吧。”李华：“好。”', ['tom', null]],
  ['no colon', 'zh', '王明说道：“走吧。”天很黑。“快。”', ['tom', 'tom']],
  // Every other language has no colon rule: the answers below are the ones from
  // before #6491, right or not.
  ['unchanged', 'en', 'Tom waited for the answer: "No," said Anne.', ['anne']],
  ['unchanged', 'en', 'Tom waited for the answer: "No!" Anne said.', ['anne']],
  ['unchanged', 'de', 'Tom fragte noch einmal, doch wieder rief es: „Nein“, sagte Anna.', ['anne']],
  ['unchanged', 'en', '"Stop," said Tom, and Anne replied: "No."', ['tom', 'tom']],
  ['unchanged', 'de', '„Halt!“ rief Tom und Anna antwortete: „Nein.“', ['tom', 'tom']],
  [
    'unchanged',
    'en',
    'Anne called: "Stop." It was quiet. "What?" asked Tom, and she answered: "Nothing."',
    ['anne', 'tom', 'tom'],
  ],
  ['unchanged', 'en', '"Go," said Anne. "Wait." He turned away: "Now."', ['anne', 'anne', 'anne']],
  ['unchanged', 'fr', '« Viens. » Anne répondit : « Non. »', ['anne', 'anne']],
];

describe('speech tags on both sides of a speech (#6491)', () => {
  it.each(CASES)('%s (%s): %s', (_name, language, body, expected) => {
    const conventions = conventionsFor(language)!;
    const characters = Object.entries(CASTS[language]).map(([id, name]) => ({
      id,
      name,
      role: '',
      color: '#111111',
      gender: 'neutral' as const,
    }));
    const speech = parseChapterStructure(body, buildNameIndex(characters, conventions)).flatMap(
      (p) => p.spans.filter((s) => s.kind === 'speech'),
    );
    expect(speech.map((s) => s.speaker?.characterId ?? null)).toEqual(expected);

    /* The model answers `narrator` where the tags name somebody, so only the tag can
       name the speaker; where they name nobody it answers `anne`. */
    const answers = expected.map((id) => (id === null ? 'anne' : 'narrator'));
    const sentences = speech.map((s, i) => ({
      id: i + 1,
      chapterId: 1,
      characterId: answers[i],
      confidence: 0.9,
      text: body.slice(s.start, s.end),
    }));
    const out = runStructureEngine({
      sentences,
      body,
      stage1: { characters, chapters: [{ id: 1, title: 'One' }] },
      conventions,
    }).examined.sentences;
    expect(out.map((s) => s.characterId)).toEqual(expected.map((id) => id ?? 'anne'));
  });
});

/* #6492 — the fold after the engine exempts only `narrator` from the minor-speaker
   buckets, so the engine writes that id for narration a model gave to `char-narrator`. */
describe('narration a model gave to char-narrator, through the fold (#6492)', () => {
  it('stays with the narrator, not with an unknown bucket', () => {
    const conventions = conventionsFor('en')!;
    const characters = [
      ['char-narrator', 'Narrator'],
      ['tom', 'Tom'],
      ['anne', 'Anne'],
    ].map(([id, name]) => ({
      id,
      name,
      role: '',
      color: '#111111',
      gender: 'neutral' as const,
    }));
    const lines: Array<[string, string]> = [
      ['char-narrator', 'The rain fell all night.'],
      ...['One', 'Two', 'Three'].flatMap((word): Array<[string, string]> => [
        ['tom', `"${word}," said Tom.`],
        ['anne', `"${word}," said Anne.`],
      ]),
      ['char-narrator', 'The road was empty.'],
    ];
    const body = lines.map(([, line]) => line).join('\n\n');
    const sentences = lines.map(([characterId, line], i) => ({
      id: i + 1,
      chapterId: 1,
      characterId,
      confidence: 0.9,
      text: line.startsWith('"') ? line.split('"')[1] : line,
    }));
    const examined = runStructureEngine({
      sentences,
      body,
      stage1: { characters, chapters: [{ id: 1, title: 'One' }] },
      conventions,
    }).examined.sentences;
    const folded = foldMinorCast(characters, examined, { language: 'en' });
    expect([folded.sentences[0], folded.sentences[7]].map((s) => s.characterId)).toEqual([
      'narrator',
      'narrator',
    ]);
  });
});

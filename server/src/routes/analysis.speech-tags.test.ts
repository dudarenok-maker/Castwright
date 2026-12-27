/* #6491 — which speech a tag names when one paragraph holds tags on both sides of a
   speech, through the parser and the structure engine. Sentences here are invented. */

import { describe, expect, it } from 'vitest';
import { conventionsFor } from '../analyzer/dialogue-structure/lang/index.js';
import { buildNameIndex } from '../analyzer/dialogue-structure/name-matcher.js';
import { parseChapterStructure } from '../analyzer/dialogue-structure/parser.js';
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
  // A speech verb behind the speech beats a colon tag in front of it.
  ['joined tag after', 'en', 'Tom waited for the answer: "No," said Anne.', ['anne']],
  ['unjoined tag after', 'en', 'Tom waited for the answer: "No!" Anne said.', ['anne']],
  ['joined tag after', 'de', 'Tom fragte noch einmal, doch wieder rief es: „Nein“, sagte Anna.', ['anne']],
  ['unjoined tag after', 'fr', 'Paul attendait la réponse : « Non ! » Anne répondit.', ['anne']],
  ['joined tag after', 'zh', '王明等着回答：“不，”李华说道。', ['anne']],
  // A beat behind the speech does not.
  ['beat after', 'en', 'Anne said: "No." Tom nodded.', ['anne']],
  ['beat after', 'zh', '王明说道：“好。”李华点头。', ['tom']],
  // Only the sentence right behind the speech is its tag, not a later one.
  [
    'later sentence',
    'en',
    'Anne said: "No!" The room went cold. Nobody answered Tom.',
    ['anne'],
  ],
  [
    'later sentence',
    'fr',
    'Anne dit : « Non ! » La pièce était froide. Paul ne répondit rien, puis il dit : « Bon. »',
    ['anne', 'tom'],
  ],
  // Chinese: a speech verb further on does not count (知道 holds 道), a comma does.
  ['aside after', 'zh', '王明说道：“好。”李华知道了。', ['tom']],
  ['comma behind the mark', 'zh', '王明等着回答：“不”，李华说道。', ['anne']],
  // The words in front of the last clause are a tag only with a verb of their own.
  ['name, no verb, comma', 'en', '"No," turning to Tom, Anne said: "Never."', ['anne', 'anne']],
  ['verb, one person', 'en', '"Go!" Tom frowned, then added: "Now."', ['tom', 'tom']],
  // One gap holds the tag of the speech before it and the tag of the speech after it.
  ['both tags', 'en', '"Stop," said Tom, and Anne replied: "No."', ['tom', 'anne']],
  ['both tags', 'fr', '« Non », dit Paul, et Anne répondit : « Si. »', ['tom', 'anne']],
  ['both tags', 'zh', '“走吧，”王明说道，李华答道：“好。”', ['tom', 'anne']],
  ['beat, then tag', 'en', '"Go." Tom frowned. Anne replied: "No."', ['tom', 'anne']],
  ['added', 'en', '"No," said Anne, and added: "Never."', ['anne', 'anne']],
  ['turning to', 'en', '"Stop," said Tom, turning to Anne: "Go."', ['tom', 'tom']],
  ['name behind the verb', 'de', '„Ja“, sagte Tom, und er fragte Anna: „Und?“', ['tom', 'tom']],
  ['verb first after !', 'de', '„Halt!“ rief Tom und Anna antwortete: „Nein.“', ['tom', 'tom']],
  [
    'an earlier tag',
    'en',
    'Anne called: "Stop." It was quiet. "What?" asked Tom, and she answered: "Nothing."',
    ['anne', 'tom', 'tom'],
  ],
  [
    'an earlier tag, unjoined',
    'en',
    'Anne called: "Stop." It was quiet. "What?" Tom turned and answered: "Nothing."',
    ['anne', null, 'tom'],
  ],
  [
    'an earlier tag, unjoined',
    'de',
    'Anna rief: „Halt.“ Es war still. „Was?“ Tom drehte sich um und antwortete: „Nichts.“',
    ['anne', null, 'tom'],
  ],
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

    /* The model answers as the tags read; where they name nobody it answers `tom`. */
    const answers = expected.map((id) => id ?? 'tom');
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
    expect(out.map((s) => s.characterId)).toEqual(answers);
  });
});

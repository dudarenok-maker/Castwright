/* #6321 — an English chapter whose dialogue is printed in straight single marks, through
   the real importer and structure engine. `'` is also the apostrophe, so the pair is read
   only where the chapter clearly prints its speech in it. */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SentenceOutput } from '../handoff/schemas.js';
import { conventionsFor } from '../analyzer/dialogue-structure/lang/index.js';
import { buildStructureEvidence } from '../analyzer/dialogue-structure/evidence.js';
import { buildNameIndex } from '../analyzer/dialogue-structure/name-matcher.js';
import { parseChapterStructure } from '../analyzer/dialogue-structure/parser.js';
import { applyNarratorDefault } from '../analyzer/narrator-default.js';
import {
  mayHoldUnreadStraightSingle,
  usesStraightSingleQuotes,
} from '../analyzer/dialogue-structure/straight-single.js';
import { buildStage2Units } from '../analyzer/stage2-units.js';
import { joinWrappedLines, structureText } from '../analyzer/wrapped-lines.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { parseText } from '../parsers/text.js';
import { runStructureEngine } from './analysis.js';

const en = conventionsFor('en')!;
const COALFALL = readFileSync(
  new URL('../__fixtures__/the-coalfall-commission.md', import.meta.url),
  'utf8',
);
const CHARACTERS = ['Marlow', 'Bliss', 'Keiko'].map((name) => ({
  id: name.toLowerCase(),
  name,
  role: '',
  color: '#111111',
  gender: 'neutral' as const,
}));
const STAGE1 = { characters: CHARACTERS, chapters: [{ id: 1, title: 'One' }] };

/* The title page is a few words. */
const chaptersOf = (markdown: string) =>
  parseText(markdown, {
    format: 'markdown',
    extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
  }).chapters.filter((c) => c.body.length > 2000);

const engine = (body: string, sentences: SentenceOutput[]) =>
  runStructureEngine({ sentences, body, stage1: STAGE1, conventions: en });
const speakers = (body: string, sentences: SentenceOutput[]) =>
  engine(body, sentences).examined.sentences.map((s) => s.characterId);
const s = (id: number, characterId: string, text: string): SentenceOutput => ({
  id,
  chapterId: 1,
  characterId,
  confidence: 0.9,
  text,
});
/** The text of every speech span the structure finds, line by line. */
const speech = (body: string) =>
  parseChapterStructure(body, buildNameIndex(CHARACTERS, en)).flatMap((p) =>
    p.spans.filter((x) => x.kind === 'speech').map((x) => body.slice(x.start, x.end)),
  );

/** Straight double marks become straight single ones. */
const single = (text: string) => text.replaceAll('"', "'");

/** What a model that gets everything right answers for the double-quoted text. */
function rightReply(body: string): Array<SentenceOutput & { kind: string }> {
  let last = 'marlow';
  return buildStage2Units(body, CHARACTERS, en).map((u, i) => {
    if (u.kind === 'speech') last = u.evidence ?? last;
    return {
      ...s(
        i + 1,
        u.kind === 'speech' ? last : 'narrator',
        body.slice(u.start, u.end).replace(/\s+/g, ' '),
      ),
      kind: u.kind,
    };
  });
}

describe('Coalfall in straight single marks (#6321)', () => {
  const double = chaptersOf(COALFALL);
  const converted = chaptersOf(single(COALFALL));

  it('keeps every speaker of a correct reply and notes no spoken line as narration', () => {
    expect(converted).toHaveLength(double.length);
    let spoken = 0;
    converted.forEach(({ body }, i) => {
      const reply = rightReply(double[i].body).map(({ kind, ...x }) => ({
        kind,
        x: { ...x, text: single(x.text) },
      }));
      const sentences = reply.map((r) => r.x);
      expect(speakers(body, sentences)).toEqual(sentences.map((x) => x.characterId));
      const notes = buildStructureEvidence(body, sentences, CHARACTERS, 'en');
      expect(
        reply.filter((r) => r.kind === 'speech' && notes.get(r.x.id) === '[structure: narration]'),
      ).toEqual([]);
      spoken += reply.filter((r) => r.kind === 'speech').length;
    });
    expect(spoken).toBeGreaterThan(150);
  });

  it('still puts narration given to a character right', () => {
    const reply = rightReply(double[0].body).map(({ kind: _k, ...x }) => ({
      ...x,
      text: single(x.text),
    }));
    const wrong = reply.map((x) => ({
      ...x,
      characterId: x.characterId === 'narrator' ? 'bliss' : x.characterId,
    }));
    expect(speakers(converted[0].body, wrong)).toEqual(reply.map((x) => x.characterId));
  });
});

/* Invented. Three spoken lines, so that the chapter's marks are clear. */
const LEAD = ["'Good night,' said Bliss.", "'Is it?' said Marlow.", "'It is,' said Keiko."];
const spokenAfterLead = (line: string) => speech([...LEAD, line].join('\n')).slice(3);

describe('the apostrophe inside straight single marks (#6321)', () => {
  it.each([
    ['a dropped letter opening the speech', "''Tis late,' said Marlow.", ["'Tis late,"]],
    ['a dropped letter inside the speech', "'Get 'em out,' said Marlow.", ["Get 'em out,"]],
    [
      'a plural possessive',
      "'The dogs' boat has gone,' said Marlow.",
      ["The dogs' boat has gone,"],
    ],
    ['a dropped g', "'I was goin' home,' said Marlow.", ["I was goin' home,"]],
    ['a decade', "'It was the '90s then,' said Marlow.", ["It was the '90s then,"]],
    ['contractions', "'I don't think it's Bliss's,' said Marlow.", ["I don't think it's Bliss's,"]],
    [
      'a nested quotation',
      `'She said "come back," and left,' said Marlow.`,
      ['She said "come back," and left,'],
    ],
    ['a speech without punctuation', "Marlow said 'yes' to that.", ['yes']],
    [
      'a dropped letter behind an inserted tag',
      "'[excited] 'Tis late!' said Marlow.",
      ["[excited] 'Tis late!"],
    ],
  ])('reads %s', (_name, line, expected) => {
    expect(spokenAfterLead(line)).toEqual(expected);
  });

  it.each([
    ['a dropped letter', "He told 'em all about it and went, didn't he."],
    ['a decade', "It was in the '90s, and that was that."],
    ['a plural possessive', "The dogs' boat lay in the harbour."],
    ['a dropped letter before a real quotation', "He told 'em, 'Go,' and left.", ['Go,']],
  ])('opens no quotation at %s in narration', (_name, line, expected: string[] = []) => {
    expect(spokenAfterLead(line)).toEqual(expected);
  });

  /* As some PDFs and EPUBs have it: a space lost or added around a mark. */
  it.each([
    ['a speech cut off by a dash', "'I thought—'.", ['I thought—']],
    ['a space lost before a speech', "He turned.'Go,' said Marlow.", ['Go,']],
    ['a space lost between two speeches', "'Come here.''No.'", ['Come here.', 'No.']],
    ['a space added before the closing mark', "'Perhaps… ' said Marlow.", ['Perhaps… ']],
    [
      'a speech starting with an ellipsis',
      "'...and so I left,' said Marlow.",
      ['...and so I left,'],
    ],
  ])('reads %s', (_name, line, expected) => {
    expect(spokenAfterLead(line)).toEqual(expected);
  });

  it.each([
    ["'t", "It was done, 't was said, and 'T were long to tell."],
    ["'neath", "They lay 'neath the wall."],
    ["'t before a possessive", "It was, 't was said, the dogs' wall."],
    ["'neath before a possessive", "They lay 'neath the dogs' wall."],
    ['a mark with a space before it', "Marlow wrote 'and then ' on the slate."],
  ])('opens no quotation at %s in narration', (_name, line) => {
    expect(spokenAfterLead(line)).toEqual([]);
  });

  it('does not carry a mark that is never closed into the next quotation', () => {
    expect(spokenAfterLead("He spoke of the 'hulk and went. 'Yes,' said Marlow.")).toEqual([
      'Yes,',
    ]);
  });

  it('is not hidden by a stray double mark in an earlier paragraph', () => {
    expect(speech(['A sign read "No entry.', '', ...LEAD].join('\n'))).toHaveLength(3);
  });

  it('finds no speech in a paragraph whose quotation runs on, and all of it where it closes', () => {
    const body = [
      ...LEAD,
      "'I waited by the steps until it was dark.",
      "'Then I went home,' said Marlow.",
    ].join('\n');
    expect(speech(body).slice(3)).toEqual(['Then I went home,']);
  });
});

describe('a chapter that does not print its speech in straight single marks (#6321)', () => {
  const unchanged = (lines: string[], expected: string[]) =>
    expect(speech(lines.join('\n'))).toEqual(expected);

  it('double marks, many apostrophes and single marks in narration', () => {
    unchanged(
      [
        '"Good night," said Bliss. It was the boys\' boat and the dogs\' too.',
        "She called it 'the hulk,' and he called it 'the wreck,' and I called it 'home.'",
        '"Is it?" said Marlow, and didn\'t move.',
      ],
      ['Good night,', 'Is it?'],
    );
  });

  it('double marks around single ones, over several paragraphs', () => {
    unchanged(
      [
        "\"I asked him. 'Why?' said I. 'Why not?' said he. 'Go,' said I.",
        "\"'Never,' said he. 'Never,' said I. 'Well,' said he.",
        "He called it 'the hulk' afterwards.",
      ],
      [],
    );
  });

  it('too many curly marks beside the straight single ones', () => {
    unchanged([...LEAD, '“Go,” said Marlow.', '“Stay,” said Bliss.'], ['Go,', 'Stay,']);
    unchanged([...LEAD, '‘Go,’ said Marlow.', '‘Stay,’ said Bliss.'], ['Go,', 'Stay,']);
  });

  it('no more single marks than a few nested ones beside the double marks', () => {
    unchanged(
      [
        '"Stop," said Bliss.',
        '"Why?" said Marlow.',
        "The sign said 'Keep out,' and the gate said 'Private,' and the door said 'Closed.'",
      ],
      ['Stop,', 'Why?'],
    );
  });

  it('two single-marked phrases are not enough', () => {
    unchanged(["He called it 'the hulk,' and then 'the wreck.'"], []);
  });

  it('single marks without punctuation inside, as around names and terms', () => {
    unchanged(["He read 'Emma' and 'Persuasion' and 'Sanditon' that winter."], []);
  });
});

/* Invented. Every paragraph wrapped at a steady width, no blank lines. */
function wrap(paragraphs: string[], widths: number[]): string {
  let n = 0;
  return paragraphs
    .map((para) => {
      const lines = [''];
      for (const word of para.split(' ')) {
        const last = lines[lines.length - 1];
        if (last && `${last} ${word}`.length > widths[n % widths.length]) {
          lines.push(word);
          n++;
        } else lines[lines.length - 1] = last ? `${last} ${word}` : word;
      }
      return lines.join('\n');
    })
    .join('\n');
}

describe('a wrapped chapter in straight single marks (#6321)', () => {
  const double = chaptersOf(COALFALL);

  it.each([55, 60, 66, 72, 85])(
    'keeps every speaker where the lines are joined, at width %i',
    (width) => {
      double.forEach(({ body: intact }) => {
        const reply = rightReply(intact).map(({ kind: _k, ...x }) => ({
          ...x,
          text: single(x.text),
        }));
        const body = wrap(single(intact).split(/\n+/), [width]);
        expect(structureText(body, en).body).not.toBe(body);
        expect(speakers(body, reply)).toEqual(reply.map((x) => x.characterId));
      });
    },
  );

  /* Invented prose at a column of about 40, with three certain wraps and more. */
  const PROSE = [
    "'Good night,' said Bliss.",
    "'Is it?' said Marlow.",
    "'It is,' said Keiko.",
    'The lamp in the harbour office had been\nburning since four, and nobody had come\nto put it out.',
    'Marta set the ledger on the desk and ran\na finger down the column of names until\nshe found the one she wanted.',
  ];
  const joinedAfterProse = (extra: string) => {
    const r = joinWrappedLines([...PROSE, extra].join('\n'), en);
    return 'text' in r ? r.text.split('\n\n').slice(PROSE.length) : r.reason;
  };

  it('does not take a possessive at a line end for the closing mark', () => {
    const extra =
      "'We saw the dogs' boat leave the harbour.\nThen we all went home again, because it\nwas late.'";
    expect(joinedAfterProse(extra)).toEqual([extra.replaceAll('\n', ' ')]);
  });

  it('keeps the break before a mark that opens a speech after a colon', () => {
    expect(
      joinedAfterProse(
        "Marta turned to him and said quietly:\n'Go home, and do not come back again.'",
      ),
    ).toEqual(['Marta turned to him and said quietly:', "'Go home, and do not come back again.'"]);
  });

  /* Two lines are cut short, so the join rule refuses the chapter. */
  const REFUSED = [
    "'Good night,' said Bliss.",
    "'Is it?' said Marlow.",
    "'It is,' said Keiko.",
    'The lamp in the harbour office had been',
    'burning since four that morning, and no',
    'one had come to put',
    'it out before the evening watch went to',
    'bed.',
    "'I waited for you by the steps until it",
    "was quite dark,' said Marlow. 'Then I",
    'went home, because',
    "it was raining and I had no coat.'",
    'Bliss shut the door behind her and put',
    'the lamp back on its hook by the window',
    'without a word.',
  ].join('\n');

  it('keeps the speaker of a split quotation where the lines are not joined', () => {
    expect(structureText(REFUSED, en).wrapped).toBe(true);
    const { examined } = engine(REFUSED, [
      s(1, 'marlow', 'I waited for you by the steps until it was quite dark,'),
    ]);
    expect(examined.reasons[0].reason).toBe('wrapped-unproven:marlow');
  });

  it('keeps it when the end of the quotation shares a tag span, in the engine and in script review', () => {
    /* The second quotation closes on the line, so the text before it reads as a tag. */
    const body = REFUSED.replace(
      "said Marlow. 'Then I",
      "said Marlow. 'Now go,' said Bliss. 'Then I",
    );
    const sentences = [s(1, 'marlow', "was quite dark,' said Marlow.")];
    expect(engine(body, sentences).examined.reasons[0].reason).toBe('wrapped-unproven:marlow');
    expect([...buildStructureEvidence(body, sentences, CHARACTERS, 'en')]).toEqual([]);
  });

  /* A double mark that is never closed keeps the line out of the fallback, so only the
     look at the tag span's own marks is left. */
  it.each([
    ['a tag span', "was quite dark,' said Marlow."],
    ['a tag span with a character of two code units', "was quite \u{1F311} dark,'"],
  ])('proves nothing from %s that holds a stray single mark', (_name, rest) => {
    const body = REFUSED.replace(
      "was quite dark,' said Marlow. 'Then I",
      `"'Now go,' said Bliss to them; ${rest}`,
    );
    const sentences = [s(1, 'marlow', rest)];
    expect(engine(body, sentences).examined.reasons[0].reason).toBe('wrapped-unproven:marlow');
  });

  it('keeps no break for a single mark in another language', () => {
    const extra = "Marta turned to him and said quietly:\n'Go home, and do not come back again.'";
    const r = joinWrappedLines([...PROSE, extra].join('\n'), conventionsFor('de')!);
    expect('text' in r && r.text.split('\n\n').slice(PROSE.length)).toEqual([
      extra.replace('\n', ' '),
    ]);
  });
});

describe('the narrator default with the structure engine off (#6321)', () => {
  const lines = ["'Good night,'", "'Is it?'", "'It is,'", 'she said.'];

  it('leaves speech in straight single marks to the character', () => {
    const out = applyNarratorDefault(
      lines.map((t, i) => s(i + 1, 'bliss', t)),
      en,
    );
    expect(out.map((x) => x.characterId)).toEqual(['bliss', 'bliss', 'bliss', 'narrator']);
  });

  it('does not read an apostrophe as speech in a double-quoted chapter', () => {
    const out = applyNarratorDefault(
      [
        '"Go."',
        "It didn't matter, and it wasn't theirs.",
        "She called it 'the hulk' that day.",
      ].map((t, i) => s(i + 1, 'bliss', t)),
      en,
    );
    expect(out.map((x) => x.characterId)).toEqual(['bliss', 'narrator', 'narrator']);
  });
});

/* The fallback: where the pair is not read, a mark of it on a line means that "no
   quotation found" proves nothing. The model's speaker stays; nothing is added. */
describe('a line whose straight single quotation is not read (#6321)', () => {
  const TWO = [
    "'Good night,' said Bliss.",
    'The lamp went out.',
    "'Is it?' said Marlow.",
    'The street was quiet.',
  ].join('\n');
  const REPLY = [
    s(1, 'bliss', "'Good night,' said Bliss."),
    s(2, 'bliss', 'The lamp went out.'),
    s(3, 'marlow', "'Is it?' said Marlow."),
    s(4, 'narrator', 'The street was quiet.'),
  ];

  const markedLines = (lines: string[], conventions = en) => {
    const body = lines.join('\n');
    return parseChapterStructure(body, buildNameIndex(CHARACTERS, conventions))
      .filter((p) => p.spans.some((x) => x.maybeSpeech))
      .map((p) => body.slice(p.start, p.end));
  };

  it('keeps the speaker where a chapter has too few lines to be read, and only there', () => {
    expect(speech(TWO)).toEqual([]);
    expect(speakers(TWO, REPLY)).toEqual(['bliss', 'narrator', 'marlow', 'narrator']);
    const { sentences, reasons } = engine(TWO, REPLY).examined;
    expect(reasons[0].reason).toBe('single-unproven:bliss');
    expect(sentences[0].confidence).toBeLessThan(0.75);
    const notes = buildStructureEvidence(TWO, REPLY, CHARACTERS, 'en');
    expect(notes.get(1)).toBeUndefined();
    expect(notes.get(2)).toBe('[structure: narration]');
  });

  it('adds no speaker to a line the reply gave to the narrator', () => {
    const narrated = REPLY.map((x) => ({ ...x, characterId: 'narrator' }));
    expect(speakers(TWO, narrated)).toEqual(['narrator', 'narrator', 'narrator', 'narrator']);
  });

  it('keeps the speaker where a read chapter has a quotation that does not parse', () => {
    const line = "' Not today,' said Marlow.";
    const body = [...LEAD, line].join('\n');
    expect(spokenAfterLead(line)).toEqual([]);
    const reply = [s(1, 'marlow', line)];
    expect(speakers(body, reply)).toEqual(['marlow']);
  });

  it.each([
    [
      'a phrase in single marks on a narration line of a double-quoted chapter',
      ['"Good night," said Bliss.', "They called it 'progress,' and went home.", '"Is it?"'],
    ],
    [
      'a single quotation inside double marks',
      ['"Good night," said Bliss.', `The note read "'Come at dawn,' and no more."`],
    ],
    [
      'a chapter in curly marks',
      [
        '“Good night,” said Bliss.',
        '“Is it?” said Marlow.',
        '“It is.”',
        "They called it 'progress,' and 'reform,' again.",
      ],
    ],
    ['one phrase in single marks', ["They called it 'progress,' and went home."]],
    [
      'fewer single marks than double ones',
      [
        '"Good night," said Bliss.',
        '"Is it?" said Marlow.',
        '"It is."',
        "They called it 'progress,' and 'reform,' again.",
      ],
    ],
    ['apostrophes only', ["Bliss didn't go to the dogs' home in the '90s."]],
  ])('changes nothing for %s', (_name, lines) => {
    expect(markedLines(lines)).toEqual([]);
  });

  it('marks as many single marks as double ones, where nesting hides the pair', () => {
    const phrases = "They called it 'progress,' and 'reform,' again.";
    expect(markedLines(['"Good night," said Bliss.', '"Is it?"', phrases])).toEqual([phrases]);
  });

  it('marks only the line with the mark, and not one that keeps it in double marks', () => {
    const lines = [...TWO.split('\n'), `The note read "'Come at dawn,' and no more."`];
    expect(markedLines(lines)).toEqual([lines[0], lines[2]]);
  });

  it('marks nothing in a read chapter whose quotations all parse', () => {
    expect(markedLines([...LEAD, "'The dogs' boat,' said Marlow."])).toEqual([]);
  });

  it('marks a line that only opens a quotation', () => {
    const lines = [...TWO.split('\n'), "'Wait for me"];
    expect(markedLines(lines)).toContain("'Wait for me");
  });

  it('reads no speech in the pair in another language, however many lines', () => {
    const de = conventionsFor('de')!;
    const spans = parseChapterStructure(LEAD.join('\n'), buildNameIndex(CHARACTERS, de)).flatMap(
      (p) => p.spans,
    );
    expect(spans.filter((x) => x.kind === 'speech')).toEqual([]);
    const out = applyNarratorDefault(
      LEAD.map((line, i) => s(i + 1, 'bliss', line)),
      de,
    );
    expect(out.map((x) => x.characterId)).toEqual(Array(3).fill('narrator'));
  });

  it('marks nothing in another language', () => {
    const de = conventionsFor('de')!;
    expect(markedLines(TWO.split('\n'), de)).toEqual([]);
    expect(applyNarratorDefault(REPLY, de).map((x) => x.characterId)).toEqual(
      Array(4).fill('narrator'),
    );
  });

  it('keeps the speaker with the structure engine off', () => {
    const out = applyNarratorDefault(REPLY, en).map((x) => x.characterId);
    expect(out).toEqual(['bliss', 'narrator', 'marlow', 'narrator']);
  });
});

describe('a stray curly or angle mark (#6389)', () => {
  const said = (n: number) => Array<string>(n).fill("'Good night,' said Bliss.");
  const chapter = (...lines: string[]) => lines.join('\n');
  const stray = (mark: string) => `The lid had a ${mark} scratched on it.`;
  const MARKS = ['“', '‘', '«'];

  it.each(MARKS)('does not stop the speech being read: %s', (mark) => {
    const body = chapter(stray(mark), ...said(3));
    expect(usesStraightSingleQuotes(body)).toBe(true);
    expect(speech(body)).toEqual(Array(3).fill('Good night,'));
  });

  it.each(MARKS)('counts as an opening double mark does, up to two to one: %s', (mark) => {
    expect(usesStraightSingleQuotes(chapter(stray(mark), stray(mark), ...said(4)))).toBe(true);
    expect(
      usesStraightSingleQuotes(chapter(stray(mark), stray(mark), stray(mark), ...said(4))),
    ).toBe(false);
  });

  it.each(MARKS)('counts for the fallback tier at one to one: %s', (mark) => {
    expect(mayHoldUnreadStraightSingle(chapter(stray(mark), stray(mark), ...said(2)))).toBe(true);
    expect(
      mayHoldUnreadStraightSingle(chapter(stray(mark), stray(mark), stray(mark), ...said(2))),
    ).toBe(false);
  });

  it.each([
    ['“', '”'],
    ['«', '»'],
    ['"', '"'],
  ])('reads no chapter that nests single marks in %s', (open, close) => {
    const body = chapter(
      ...Array<string>(5).fill(`${open}I told him, 'Go home,' twice,${close} she said.`),
    );
    expect(usesStraightSingleQuotes(body)).toBe(false);
    expect(mayHoldUnreadStraightSingle(body)).toBe(false);
  });

  it.each([
    ['“', '”'],
    ['«', '»'],
  ])('hides nothing behind a %s that is not closed on its line', (open, close) => {
    const inline = Array<string>(3).fill(`A ${open} mark. 'Good night,' said Bliss.`);
    expect(mayHoldUnreadStraightSingle(chapter(...inline))).toBe(true);
    const closedLater = chapter(stray(open), ...said(3), `It ended ${close} there.`);
    expect(usesStraightSingleQuotes(closedLater)).toBe(true);
  });

  it('skips every closed pair, also after a mark whose partner stood lines further on', () => {
    const inside = "I wrote 'Go,' and 'Stay,' and 'Run,' there";
    const [curly, angled] = [`“${inside},” she said.`, `«${inside},» she said.`];
    const body = chapter(stray('“'), stray('«'), angled, curly, angled, curly);
    expect(mayHoldUnreadStraightSingle(body)).toBe(false);
  });

  it('looks for no partner of a ‘', () => {
    const inline = Array<string>(3).fill("A ‘ mark. 'Good night,' said Bliss. »");
    expect(mayHoldUnreadStraightSingle(chapter(...inline))).toBe(true);
  });
});

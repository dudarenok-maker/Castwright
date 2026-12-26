/* #6303 — a chapter with line breaks inside its paragraphs, through the real structure
   engine. A correct reply must keep its speakers: a quotation that runs over a line
   end is not found on the stored lines, and that is not proof of narration. */

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import type { SentenceOutput, Stage1Output } from '../handoff/schemas.js';
import { conventionsFor } from '../analyzer/dialogue-structure/lang/index.js';
import { buildStructureEvidence } from '../analyzer/dialogue-structure/evidence.js';
import { buildStage2Units } from '../analyzer/stage2-units.js';
import { hasWrappedLines, structureText } from '../analyzer/wrapped-lines.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { parseText } from '../parsers/text.js';
import { attributeChapterStage2, runStructureEngine } from './analysis.js';

const en = conventionsFor('en')!;
const COALFALL = readFileSync(new URL('../__fixtures__/the-coalfall-commission.md', import.meta.url), 'utf8');
const NAMES = ['Marlow', 'Bliss', 'Keiko'];
const CHARACTERS = NAMES.map((name) => ({
  id: name.toLowerCase(),
  name,
  role: '',
  color: '#111111',
  gender: 'neutral' as const,
}));
const STAGE1: Stage1Output = { characters: CHARACTERS, chapters: [{ id: 1, title: 'One' }] };

/** Every paragraph of the manuscript wrapped, the column taken from `widths` in turn. */
function wrap(markdown: string, widths: number[]): string {
  let n = 0;
  return markdown
    .split(/\n\s*\n/)
    .map((para) => {
      if (para.startsWith('#')) return para;
      const lines: string[] = [];
      let line = '';
      for (const word of para.split(/\s+/)) {
        if (line && `${line} ${word}`.length > widths[n % widths.length]) {
          lines.push(line);
          line = word;
          n++;
        } else line = line ? `${line} ${word}` : word;
      }
      return [...lines, line].join('\n');
    })
    .join('\n\n');
}

/* The title page is a few words; nothing in it can wrap. */
const chaptersOf = (markdown: string) =>
  parseText(markdown, {
    format: 'markdown',
    extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
  }).chapters.filter((c) => c.body.length > 2000);

const INTACT = chaptersOf(COALFALL);
const FIXED = chaptersOf(wrap(COALFALL, [72]));
/* A width that is not steady enough for the join rule. */
const UNEVEN = chaptersOf(wrap(COALFALL, [72, 72, 40, 72, 68]));

/** What a model that gets everything right answers: whole sentences of the intact text.
    A spoken line goes to the character its tag names, otherwise to the last speaker. */
function rightReply(body: string): Array<SentenceOutput & { kind: string }> {
  let last = 'marlow';
  return buildStage2Units(body, CHARACTERS, en).map((u, i) => {
    if (u.kind === 'speech') last = u.evidence ?? last;
    return {
      id: i + 1,
      chapterId: 1,
      characterId: u.kind === 'speech' ? last : 'narrator',
      confidence: 0.9,
      text: body.slice(u.start, u.end).replace(/\s+/g, ' '),
      kind: u.kind,
    };
  });
}
const toOutput = (reply: Array<SentenceOutput & { kind: string }>): SentenceOutput[] =>
  reply.map(({ kind: _kind, ...s }) => s);

const engine = (body: string, sentences: SentenceOutput[], language = 'en') =>
  runStructureEngine({ sentences, body, stage1: STAGE1, conventions: conventionsFor(language)! });

beforeEach(() => {
  vi.stubEnv('STRUCTURE_ENGINE', 'true');
  vi.stubEnv('ATTRIBUTION_ESCALATION', 'off');
  /* One call per chapter, so the fake model can answer with the whole of it. */
  vi.stubEnv('STAGE2_CHUNK_CHAR_BUDGET', '1000000');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Coalfall with wrapped lines (#6303)', () => {
  it.each([
    ['at a fixed width, joined', FIXED, false],
    ['at an unsteady width, not joined', UNEVEN, true],
  ])('is imported as wrapped %s', (_name, chapters, refused) => {
    expect(chapters).toHaveLength(INTACT.length);
    for (const { body } of chapters) {
      expect(hasWrappedLines(body)).toBe(true);
      expect(structureText(body, en).wrapped).toBe(refused);
    }
  });

  it.each([
    ['joined', FIXED],
    ['not joined', UNEVEN],
  ])('keeps every speaker of a correct reply: %s', async (_name, chapters) => {
    let spoken = 0;
    for (const [i, chapter] of chapters.entries()) {
      const reply = rightReply(INTACT[i].body);
      const prompts: string[] = [];
      const analyzer = {
        runStage2Chapter: async (_m: string, _c: number, prompt: string) => {
          prompts.push(prompt);
          return { sentences: toOutput(reply) };
        },
      } as unknown as Analyzer;
      const result = await attributeChapterStage2({
        analyzer,
        manuscriptId: 'm1',
        title: 'The Coalfall Commission',
        stage1: STAGE1,
        chapter: { id: 1, title: 'One', body: chapter.body },
        stageCall: { language: 'en' } as StageCall,
      });
      expect(result.sentences.map((s) => s.characterId)).toEqual(reply.map((s) => s.characterId));
      spoken += reply.filter((s) => s.kind === 'speech').length;
      /* The model still reads the stored text. */
      expect(prompts[0]).toContain(chapter.body);
    }
    expect(spoken).toBeGreaterThan(150);
  });

  it.each([
    ['‘', '’'],
    ['"', '"'],
  ])('keeps every speaker in %s…%s, whatever separates the paragraphs', (open, close) => {
    const restyle = (text: string) => text.replaceAll('“', open).replaceAll('”', close);
    /* No blank lines, as in a PDF: only the text tells where a paragraph ends. */
    for (const width of [55, 60, 66, 72, 85]) {
      for (const { body: intact } of INTACT) {
        const curly = intact.replace(/"([^"]*)"/g, '“$1”').replace(/(\p{L})'/gu, '$1’');
        const reply = rightReply(curly).map((x) => ({ ...x, text: restyle(x.text) }));
        for (const separator of ['\n', '\n\n']) {
          const body = wrap(restyle(curly).replace(/\n+/g, '\n\n'), [width]).replace(/\n\n/g, separator);
          expect(structureText(body, en).body).not.toBe(body);
          expect(engine(body, toOutput(reply)).examined.sentences.map((x) => x.characterId)).toEqual(
            reply.map((x) => x.characterId),
          );
        }
      }
    }
  });

  it('still puts narration given to a character right where the lines were joined', () => {
    const reply = rightReply(INTACT[0].body);
    const wrong = toOutput(reply).map((s) => ({ ...s, characterId: s.characterId === 'narrator' ? 'bliss' : s.characterId }));
    const { examined } = engine(FIXED[0].body, wrong);
    expect(examined.sentences.map((s) => s.characterId)).toEqual(reply.map((s) => s.characterId));
  });

  it('gives script review no narration note on a spoken line, joined or not', () => {
    for (const chapters of [FIXED, UNEVEN]) {
      chapters.forEach((chapter, i) => {
        const reply = rightReply(INTACT[i].body);
        const notes = buildStructureEvidence(chapter.body, toOutput(reply), CHARACTERS, 'en');
        const noted = reply.filter((s) => s.kind === 'speech' && notes.get(s.id) === '[structure: narration]');
        expect(noted).toEqual([]);
      });
    }
  });
});

/* Invented. Two lines are cut short, so the join rule refuses the chapter. */
const REFUSED = [
  'The lamp in the harbour office had been',
  'burning since four that morning, and no',
  'one had come to put',
  'it out before the evening watch went to',
  'bed.',
  '“I waited for you by the steps until it',
  'was quite dark,” said Marlow. “Then I',
  'went home, because',
  'it was raining and I had no coat.”',
  'Bliss shut the door behind her and put',
  'the lamp back on its hook by the window',
  'without a word.',
].join('\n');
const SPLIT = 'Then I went home, because it was raining and I had no coat.';
const s = (id: number, characterId: string, text: string): SentenceOutput => ({
  id,
  chapterId: 1,
  characterId,
  confidence: 0.9,
  text,
});

describe('a wrapped chapter the join rule refuses (#6303)', () => {
  const outcome = (sentences: SentenceOutput[], body = REFUSED) => {
    const { examined } = engine(body, sentences);
    return examined.sentences.map((x, i) => [x.characterId, examined.reasons[i].reason]);
  };

  it('is refused', () => {
    expect(structureText(REFUSED, en)).toEqual({ body: REFUSED, wrapped: true });
  });

  it('keeps the speaker of a quotation that runs over a line end, flagged as unproven', () => {
    const { examined } = engine(REFUSED, [s(1, 'marlow', SPLIT)]);
    expect(examined.sentences[0]).toMatchObject({ characterId: 'marlow', confidence: 0.65 });
    expect(examined.sentences[0].priorCharacterId).toBeUndefined();
    expect(examined.reasons[0]).toMatchObject({ reason: 'wrapped-unproven:marlow', bucket: 'unresolved' });
    expect(examined.flags).toHaveLength(1);
  });

  it('keeps it when the end of the quotation shares a tag span', () => {
    /* `was quite dark,” said Marlow.` reads as one tag: the opening mark is a line up. */
    expect(outcome([s(1, 'marlow', 'I waited for you by the steps until it was quite dark,')])).toEqual([
      ['marlow', 'wrapped-unproven:marlow'],
    ]);
  });

  it('keeps it in an unknown-speaker bucket too', () => {
    expect(outcome([s(1, 'unknown-male', SPLIT)])).toEqual([['unknown-male', 'wrapped-unproven:unknown-male']]);
  });

  it('keeps it below the alignment floor', () => {
    const strays = Array.from({ length: 5 }, (_, i) => s(i + 2, 'narrator', `Not in this chapter at all, line ${i}.`));
    const { examined } = engine(REFUSED, [s(1, 'marlow', SPLIT), ...strays]);
    expect(examined.report.flagOnly).toBe(true);
    expect(examined.sentences[0].characterId).toBe('marlow');
  });

  it('still demotes an id that is not in the cast', () => {
    expect(outcome([s(1, 'nobody', SPLIT)])[0][0]).toBe('narrator');
  });

  it('still corrects by a closed quotation with a named tag, and still demotes that tag', () => {
    const body = `${REFUSED}\n“Good night,” said Bliss.`;
    const { examined } = engine(body, [s(1, 'marlow', 'Good night,'), s(2, 'marlow', 'said Bliss.')]);
    expect(examined.sentences.map((x) => x.characterId)).toEqual(['bliss', 'narrator']);
  });

  it('does not take an apostrophe in the tag for a stray quotation mark', () => {
    const body = `${REFUSED}\n“Good night,” said Bliss, who hadn’t moved.`;
    expect(outcome([s(1, 'marlow', 'said Bliss, who hadn’t moved.')], body)[0][0]).toBe('narrator');
  });

  it('gives script review no narration note there, but still names a tagged speaker', () => {
    const body = `${REFUSED}\n“Good night,” said Bliss.`;
    const notes = buildStructureEvidence(
      body,
      [s(1, 'marlow', SPLIT), s(2, 'marlow', 'Good night,'), s(3, 'marlow', 'said Bliss.')],
      CHARACTERS,
      'en',
    );
    expect([...notes]).toEqual([
      [2, '[structure: speech, tag→Bliss]'],
      [3, '[structure: narration]'],
    ]);
  });
});

/* Invented. `quote` is the spoken paragraph, `narration` one the model gave to Marlow. */
const LANGUAGES = [
  {
    language: 'en',
    space: ' ',
    /* No steady column: a wrapped English chapter must be one that is not joined. */
    column: [32, 32, 32, 18, 32],
    quote: '“I waited for you by the steps until the whole harbour was dark and nobody else came down.”',
    narration: 'Marta set the ledger on the desk and ran a finger down the names until she found the one.',
    /* A letter and a list: whole paragraphs that end without a full stop. */
    rest: [
      'The lamp in the harbour office had been burning since four, and nobody had come to put it out before the evening watch went home.',
      'My dear Marta,',
      'and to the boy,',
      'with my love,',
      'Outside, the tide had turned, and the boats were knocking softly against the old wall of the quay where nobody had worked since winter.',
      'two coils of rope,',
      'and a tin of oil,',
      'She counted the ships that had gone out in the morning and were not back yet, and wrote each name slowly in the last column.',
      'In the end only one name was left, and everybody in the harbour knew it, though no one had said it aloud since the accident.',
    ],
  },
  {
    language: 'de',
    space: ' ',
    column: 44,
    quote: '„Ich habe an der Treppe auf dich gewartet, bis es im ganzen Hafen dunkel war und keiner mehr kam.“',
    narration: 'Marta legte das Buch auf den Tisch und suchte mit dem Finger, bis sie den Namen fand.',
    /* A quotation closes with `“` in German, which hasWrappedLines does not take for an end. */
    rest: [
      'Die Lampe im Hafenamt hatte seit vier Uhr gebrannt, und niemand war gekommen, um sie zu löschen, bevor die Abendwache nach Hause ging.',
      '„Komm herein.“',
      '„Ist das Buch schon da?“',
      '„Nein.“',
      'Draußen war die Flut gekommen, und die Boote schlugen leise gegen die Mauer am alten Kai, wo seit dem Winter niemand mehr gearbeitet hatte.',
      '„Dann warten wir.“',
      '„Wie lange denn noch?“',
      '„Bis es hell wird.“',
      'Sie zählte die Schiffe, die am Morgen hinausgefahren und noch nicht wieder da waren, und schrieb jeden Namen langsam in die letzte Spalte.',
      '„Gut.“',
      '„Gute Nacht.“',
      'Am Ende blieb nur ein Name übrig, und den kannte im ganzen Hafen jeder, auch wenn ihn seit dem Unglück keiner mehr laut gesagt hatte.',
    ],
  },
  {
    language: 'ja',
    space: '',
    column: 10,
    quote: '「わたしは暗くなるまで階段のところでずっとあなたを待っていましたよ」',
    narration: '彼女は帳簿を机の上に置いて指で名前の列をゆっくりとたどっていった。',
    rest: [
      '港の事務所の灯りは四時からともっていて消しに来る者は誰もいなかった。',
      '外では潮が変わって小さな船が岸壁に静かにぶつかる音がしていた。',
      '雨。',
      '時計が二度目に鳴るまで誰もひとことも話そうとはしなかった。',
      '朝に出ていった船のうちまだ戻らないものを彼女は数えた。',
      '風はない。',
      '最後に残った名前はこの港の者なら誰でも知っている名前だった。',
      '夜。',
      '彼は出た。',
    ],
  },
  {
    language: 'zh',
    space: '',
    column: 10,
    quote: '“我在台阶那里一直等你等到天完全黑下来以后才一个人慢慢走回家去。”',
    narration: '她把账本放在桌子上用手指沿着那一列名字慢慢地往下找了很久。',
    rest: [
      '港口办公室的灯从四点钟起就一直亮着没有一个人过来把它熄掉。',
      '外面的潮水已经转了小船轻轻地碰着码头边上那道旧石墙。',
      '下雨了。',
      '直到钟楼上的钟敲了第二遍屋子里也没有一个人开口说话。',
      '她数了数早晨开出去到现在还没有回来的那些船一共有几条。',
      '没有风。',
      '最后只剩下一个名字而这个名字港口里的每一个人都认得。',
      '夜里。',
      '他走了。',
    ],
  },
];

describe.each(LANGUAGES)('a chapter in $language (#6303)', ({ language, space, column, quote, narration, rest }) => {
  const paragraphs = [...rest.slice(0, 5), quote, narration, ...rest.slice(5)];
  const intact = paragraphs.join('\n');
  const widths = [column].flat();
  const wrapped = paragraphs
    .map((p) => {
      const lines = [''];
      for (const piece of space ? p.split(space) : p) {
        const last = lines[lines.length - 1];
        const longer = last && space ? last + space + piece : last + piece;
        if (last && longer.length > widths[(lines.length - 1) % widths.length]) lines.push(piece);
        else lines[lines.length - 1] = longer;
      }
      return lines.join('\n');
    })
    .join('\n');
  const reply = [s(1, 'marlow', quote), s(2, 'marlow', narration)];
  const speakers = (body: string) => engine(body, reply, language).examined.sentences.map((x) => x.characterId);
  const notes = (body: string) => [...buildStructureEvidence(body, reply, CHARACTERS, language)];

  it('with one whole paragraph per line keeps its corrections, though hasWrappedLines is true', () => {
    expect(hasWrappedLines(intact)).toBe(true);
    expect(structureText(intact, conventionsFor(language)!)).toEqual({ body: intact, wrapped: false });
    expect(speakers(intact)).toEqual(['marlow', 'narrator']);
    expect(notes(intact)).toContainEqual([2, '[structure: narration]']);
  });

  it('with wrapped lines keeps the speakers of the reply', () => {
    expect(structureText(wrapped, conventionsFor(language)!)).toEqual({ body: wrapped, wrapped: true });
    expect(speakers(wrapped)).toEqual(['marlow', 'marlow']);
    expect(notes(wrapped)).toEqual([]);
  });
});

describe('a chapter without wrapped lines (#6303)', () => {
  const body = 'The lamp in the harbour office had been burning since four.\n\nBliss shut the door behind her.';
  it('still gives narration to the narrator', () => {
    const { examined } = engine(body, [s(1, 'bliss', 'Bliss shut the door behind her.')]);
    expect(examined.sentences[0]).toMatchObject({ characterId: 'narrator', priorCharacterId: 'bliss' });
    expect(examined.reasons[0].reason).toBe('narration-demote:first');
  });
  it('still notes it in script review', () => {
    expect([...buildStructureEvidence(body, [s(1, 'bliss', 'Bliss shut the door behind her.')], CHARACTERS, 'en')]).toEqual([
      [1, '[structure: narration]'],
    ]);
  });
});

describe('the second pass on a joined chapter (#6303)', () => {
  it('shows the model whole paragraphs, marked at the right one', async () => {
    vi.stubEnv('ATTRIBUTION_ESCALATION', 'local');
    const body = [
      'The lamp in the harbour office had been',
      'burning since four, and nobody had come',
      'to put it out before the evening watch',
      'went home.',
      '“You are late again,” said Marlow, and he',
      'shut the ledger.',
      '“The road was under water all the way to',
      'the bridge, and nobody would take me.”',
    ].join('\n');
    const reply = [
      s(1, 'narrator', 'The lamp in the harbour office had been burning since four, and nobody had come to put it out before the evening watch went home.'),
      s(2, 'marlow', '“You are late again,”'),
      s(3, 'narrator', 'said Marlow, and he shut the ledger.'),
      s(4, 'narrator', '“The road was under water all the way to the bridge, and nobody would take me.”'),
    ];
    const prompts: string[] = [];
    const analyzer = {
      runStage2Chapter: async () => ({ sentences: reply }),
      runAttributionEscalation: async (_m: string, _c: number, _w: number, prompt: string) => {
        prompts.push(prompt);
        return { assignments: [{ line: 4, characterId: 'bliss' }] };
      },
    } as unknown as Analyzer;
    const result = await attributeChapterStage2({
      analyzer,
      manuscriptId: 'm1',
      title: 'T',
      stage1: STAGE1,
      chapter: { id: 1, title: 'One', body },
      stageCall: { language: 'en' } as StageCall,
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0].slice(prompts[0].indexOf('[marlow]'))).toBe(
      '[marlow] “You are late again,” said Marlow, and he shut the ledger.\n' +
        '>>4<< “The road was under water all the way to the bridge, and nobody would take me.”',
    );
    expect(result.sentences.map((x) => x.characterId)).toEqual(['narrator', 'marlow', 'narrator', 'bliss']);
  });
});

describe('a quotation inside one in single marks, at a line start (#6303)', () => {
  it('keeps the speaker of the whole outer quotation', () => {
    const body = [
      'The lamp in the harbour office had been',
      'burning since four, and nobody had come',
      'to put it out.',
      'Marta set the ledger on the desk and ran',
      'a finger down the column of names until',
      'she found the one she wanted.',
      '‘I went to see him. He looked up and said,',
      '“Come back later,” and so I went home. I',
      'was not pleased at all.’',
    ].join('\n');
    const reply = [
      s(1, 'narrator', 'The lamp in the harbour office had been burning since four, and nobody had come to put it out.'),
      s(2, 'narrator', 'Marta set the ledger on the desk and ran a finger down the column of names until she found the one she wanted.'),
      s(3, 'marlow', '‘I went to see him.'),
      s(4, 'marlow', 'He looked up and said, “Come back later,” and so I went home.'),
      s(5, 'marlow', 'I was not pleased at all.’'),
    ];
    expect(engine(body, reply).examined.sentences.map((x) => x.characterId)).toEqual(reply.map((x) => x.characterId));
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { breaksAreWraps, hasWrappedLines, joinWrappedLines, structureText } from './wrapped-lines.js';
import { conventionsFor } from './dialogue-structure/lang/index.js';
import { parsePdf } from '../parsers/pdf.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { wrapLines } from '../test-utils/wrap-lines.js';

const en = conventionsFor('en')!;

/* Invented prose at a column of about 40, three certain wraps and more. */
const P1 =
  'The lamp in the harbour office had been\nburning since four, and nobody had come\nto put it out.';
const P2 =
  'Marta set the ledger on the desk and ran\na finger down the column of names until\nshe found the one she wanted.';
const P3 =
  'Outside, the tide had turned, and boats\nwere knocking softly against the wall of\nthe quay.';
const BASE = [P1, P2, P3];
const flat = (p: string) => p.replace(/\n/g, ' ');

/** The joined paragraphs, or the reason. */
function join(body: string): string[] | string {
  const r = joinWrappedLines(body, en);
  return 'reason' in r ? r.reason : r.text.split('\n\n');
}
/** The paragraphs that follow P1 to P3, single newlines throughout. */
function after(extra: string): string[] | string {
  const r = join([...BASE, extra].join('\n'));
  if (typeof r === 'string') return r;
  expect(r.slice(0, 3)).toEqual(BASE.map(flat));
  return r.slice(3);
}

describe('joinWrappedLines', () => {
  it.each([
    ['blank lines between paragraphs', BASE.join('\n\n')],
    ['no blank lines', BASE.join('\n')],
    ['indented first lines', BASE.map((p) => '    ' + p).join('\n')],
    ['a page end inside a sentence', BASE.join('\n').replace('boats\n', 'boats\n\n')],
  ])('finds the same paragraphs with %s', (_name, body) => {
    expect(hasWrappedLines(body)).toBe(true);
    expect(join(body)).toEqual(BASE.map(flat));
  });

  const TWO = 'He looked at the clock over the mantel.\nThen he looked at the door again and at\nthe rain.';

  it('keeps the break after a full line that ends a sentence, when no blank lines tell', () => {
    expect(after(TWO)).toEqual([
      'He looked at the clock over the mantel.',
      'Then he looked at the door again and at the rain.',
    ]);
  });

  it('joins the same break inside a block when blank lines separate paragraphs', () => {
    expect(join([...BASE, TWO].join('\n\n'))).toEqual([...BASE, TWO].map(flat));
  });

  it('joins inside an open quotation', () => {
    expect(
      after('“I waited for you by the harbour steps.\nThen I went home, because it was raining\nand dark.”'),
    ).toEqual(['“I waited for you by the harbour steps. Then I went home, because it was raining and dark.”']);
  });

  it.each([
    ['‘', '’'],
    ['"', '"'],
  ])('joins inside an open quotation that %s opened', (open, close) => {
    const said = `${open}I waited for you by the harbour steps.\nThen I went home, because it was raining\nand dark.${close}`;
    expect(after(said)).toEqual([flat(said)]);
  });

  it('takes no apostrophe for the end of a quotation in single marks', () => {
    const said = '‘I don’t know who took ’em off the boat.\nThen I went home, because it was raining\nand dark.’';
    expect(after(said)).toEqual([flat(said)]);
  });

  it('takes no dropped letter at a line start for the end of a quotation', () => {
    const said = '‘I do not know for certain who had taken\n’em off the boat in the dark of morning.\nThen I went home.’';
    expect(after(said)).toEqual([flat(said)]);
  });

  it('follows a quotation that ‘ opens after a dash', () => {
    const said = 'Marta said—‘I waited at the harbour steps.\nThen I went home, because it was raining\nand dark.’';
    expect(after(said)).toEqual([flat(said)]);
  });

  it('joins a line that opens a quotation inside one in single marks', () => {
    const said = '‘I went to see him. He looked up and said,\n“Come back later,” and so I went home. I\nwas not pleased at all.’';
    expect(after(said)).toEqual([flat(said)]);
  });

  it.each([
    ['“', '”'],
    ['‘', '’'],
    ['"', '"'],
  ])('ends a quotation that %s opened where %s closes it', (open, close) => {
    const said = `${open}Come in,${close} said Marta from behind the desk.`;
    expect(after(`${said}\nThe tide had turned again by then and it\nwas late.`)).toEqual([
      said,
      'The tide had turned again by then and it was late.',
    ]);
  });

  it('keeps the outer quotation open when the one inside it closes', () => {
    const british = '‘She said “no” to me, Marta, and she left.\nThen I went home, because it was raining\nand dark.’';
    const american = '“She said ‘no’ to me, Marta, and she left.\nThen I went home, because it was raining\nand dark.”';
    expect(after(british)).toEqual([flat(british)]);
    expect(after(american)).toEqual([flat(american)]);
  });

  it('closes what is left open inside a quotation together with it', () => {
    const said = '“‘Tis late, Marta,” he said at the window.';
    expect(after(`${said}\nThe tide had turned again by then and it\nwas late.`)).toEqual([
      said,
      'The tide had turned again by then and it was late.',
    ]);
  });

  it.each(['It‘s late, he told her from the window.', '“It is late,”‘ he told her at the window.'])(
    'takes no ‘ for an opening mark right after a letter or another mark: %s',
    (line) => {
      expect(after(`${line}\nThe tide had turned again by then and it\nwas late.`)).toEqual([
        line,
        'The tide had turned again by then and it was late.',
      ]);
    },
  );

  it.each([
    '“She took ‘im along, and she talks about\n‘Arry all day, and so does her sister at\nhome.”',
    '“She took ‘im along with her on the boat.\n‘Arry was glad, and so was her sister at\nhome.”',
    '‘She took ’em along, and she talks about\n‘Arry all day, and so does her sister at\nhome.’',
  ])('does not break a quotation before a dropped letter: %s', (said) => {
    expect(after(said)).toEqual([flat(said)]);
  });

  it.each(['“', '‘', '"'])('starts a new paragraph where %s opens the quotation again', (open) => {
    const first = `${open}I waited for you by the harbour steps.`;
    expect(after(`${first}\n${open}Then I went home, because it was rainy\nand dark.`)).toEqual([
      first,
      `${open}Then I went home, because it was rainy and dark.`,
    ]);
  });

  it.each(['“', '‘', '"'])('lets a %s that is never closed reach no further than the next kept break', (open) => {
    expect(
      after(`${open}Come in at once.\nHe looked at the clock over the mantel.\nThen he looked at the door again and at\nthe rain.`),
    ).toEqual([
      `${open}Come in at once.`,
      'He looked at the clock over the mantel.',
      'Then he looked at the door again and at the rain.',
    ]);
  });

  it('keeps each speaker in a paragraph of their own', () => {
    expect(
      after('“You are late,” said Marta, and she shut\nthe ledger.\n“The road was flooded.”\n“All of it?”'),
    ).toEqual(['“You are late,” said Marta, and she shut the ledger.', '“The road was flooded.”', '“All of it?”']);
    expect(after('He looked at the clock over the mantel.\n“Is that the time?” he said.')).toEqual([
      'He looked at the clock over the mantel.',
      '“Is that the time?” he said.',
    ]);
  });

  it.each(['“', '‘'])('keeps the break before %s after a full line that ends in a colon or a dash', (open) => {
    const close = open === '“' ? '”' : '’';
    const said = `${open}The boat is in.${close}`;
    expect(after(`Tom put his head around the door to say:\n${said}`)).toEqual([
      'Tom put his head around the door to say:',
      said,
    ]);
    expect(after(`She turned round to him and began again—\n${said}`)).toEqual([
      'She turned round to him and began again—',
      said,
    ]);
  });

  it.each([
    ['a sentence end, also before a lowercase letter', 'He looked at the clock over the mantel.', '“and what then?” he said.'],
    ['an open quotation, also after a comma', '“I will wait for you by the old steps,', '“Then I will go home.”'],
  ])('starts a new paragraph at a double mark after %s', (_name, line, next) => {
    expect(after(`${line}\n${next}`)).toEqual([line, next]);
  });

  it('joins a quoted lowercase word to the lead-in before it', () => {
    const sign = 'The sign on the office door had one word:\n“closed” and nothing more.';
    expect(after(sign)).toEqual([flat(sign)]);
  });

  it('keeps the break before an indented line', () => {
    const indented = TWO.replace('\n', '\n    ');
    expect(join([...BASE, indented].join('\n\n'))).toEqual([
      ...BASE.map(flat),
      'He looked at the clock over the mantel.',
      'Then he looked at the door again and at the rain.',
    ]);
  });

  it('joins a lowercase line to the quotation that ends before it', () => {
    const said = '“Is that the time by the office clock?”\nhe asked at the window.';
    expect(after(said)).toEqual([flat(said)]);
  });

  it('does not take the full stop of an abbreviation or an initial for a sentence end', () => {
    expect(after('She had written twice to the office of Mr.\nHallam and had no reply.')).toEqual([
      'She had written twice to the office of Mr. Hallam and had no reply.',
    ]);
    expect(after('She had written twice to the office of J.\nHallam and had no reply.')).toEqual([
      'She had written twice to the office of J. Hallam and had no reply.',
    ]);
  });

  it('decides a hyphen at a line end by how the chapter prints the word', () => {
    expect(after('The harbour master was a well-\nknown man on that part of the old coast\nroad.')).toEqual([
      'The harbour master was a well-known man on that part of the old coast road.',
    ]);
    expect(after('It was only then that Marta saw the har-\nbour lights, and she took a lamp to look\nout.')).toEqual([
      'It was only then that Marta saw the harbour lights, and she took a lamp to look out.',
    ]);
    expect(after('It was only then that Marta saw the gar\u00ad\nden gate, and she took the lamp to look\nout.')).toEqual([
      'It was only then that Marta saw the garden gate, and she took the lamp to look out.',
    ]);
  });

  /* `harbour` broken at a line end and printed whole in P1: this chapter breaks words. */
  const BREAKS_WORDS = 'It was only then that Marta saw the har-\nbour lights.';
  it.each([
    ['drops the hyphen of a broken word', 'She came back up the steps with the lan-\ntern lit.', 'lantern'],
    [
      'drops it from a word printed whole, though both halves are words',
      'Tom went out with her, not without a sigh.\nShe never went down to the boats with-\nout a lamp.',
      'boats without',
    ],
    [
      'keeps it between two words of the chapter',
      'The master was old and fashioned of oak.\nHe had a good coat, but it was an old-\nfashioned one.',
      'an old-fashioned',
    ],
    [
      'keeps it where the chapter prints the compound with U+2010',
      'She took one more look at the wet har-\nbour wall.\nIt was an old‐fashioned lamp of dull brass.\nShe had put it by the window with an old‐\nfashioned key.',
      'an old‐fashioned key',
    ],
    ['keeps it before a capital', 'He had learned to read it in the Anglo-\nSaxon school.', 'Anglo-Saxon'],
    ['keeps it between numbers', 'The office was shut for the winter 1914-\n15 only.', '1914-15'],
  ])('in a chapter that breaks words, %s', (_name, extra, printed) => {
    expect(flat([after(`${BREAKS_WORDS}\n${extra}`)].flat().join('\n'))).toContain(printed);
  });

  it('never joins a line without a letter or digit', () => {
    const bell = 'Marta set her hand on the old brass bell';
    expect(after(`${bell}\n* * *\nAnd rang.`)).toEqual([bell, '* * *', 'And rang.']);
  });

  it('never joins a header that comes back at page ends', () => {
    const head = (n: number) => `\n\nTHE HARBOUR OFFICE ${n}\n\n`;
    const bell = 'Marta set her hand on the old brass bell';
    const body =
      `${P1}\n${P2}${head(12)}${P3}\n${bell}${head(13)}` +
      `and rang it twice before anybody came to\nthe door.\n${P1}${head(14)}${P2}`;
    expect(join(body)).toEqual([
      flat(P1),
      flat(P2),
      'THE HARBOUR OFFICE 12',
      flat(P3),
      bell,
      'THE HARBOUR OFFICE 13',
      'and rang it twice before anybody came to the door.',
      flat(P1),
      'THE HARBOUR OFFICE 14',
      flat(P2),
    ]);
  });

  it.each([
    ['no-evidence', 'The lamp in the harbour office had been\nburning since four and nobody at all had\nput it out.'],
    [
      'uneven-width',
      [...BASE, 'He took\nthe lamp\nand went\nout to\nthe quay with\nit in\nhis hand.'].join('\n'),
    ],
    [
      'verse',
      [
        ...BASE,
        'Low burns the lantern on the narrow quay\nLong is the road and colder is the sea\nDark is the window and the door is shut\nNobody waits there now to lift the latch\nYet every night I pass along that way\nAnd turn my collar up against the rain\nAnd go on home',
      ].join('\n'),
    ],
    [
      'still-wrapped',
      Array.from(
        { length: 8 },
        (_, i) =>
          `The lamp in office number ${i} had been lit\nsince four, and nobody at all had come\n\n` +
          `THE HARBOUR OFFICE ${i + 1}\n\nto put it out before the last of the men\nwent home.`,
      ).join('\n'),
    ],
  ])('leaves a chapter alone: %s', (reason, body) => {
    expect(join(body)).toBe(reason);
  });

  it('changes only whitespace and line-end hyphens, and joins nothing more a second time', () => {
    const body = [...BASE, TWO, 'The harbour master was a well-\nknown man.'].join('\n');
    const r = joinWrappedLines(body, en);
    if ('reason' in r) throw new Error(r.reason);
    const bare = (s: string) => s.replace(/[\s-]/g, '');
    expect(bare(r.text)).toBe(bare(body));
    expect(hasWrappedLines(r.text)).toBe(false);
  });

  it('gives the recorded answer for each chapter of the PDF fixtures', async () => {
    const dir = new URL('../parsers/__fixtures__/', import.meta.url);
    const got: Record<string, string> = {};
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.pdf')).sort()) {
      const m = await parsePdf(readFileSync(new URL(name, dir)), {
        fileName: name,
        extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
      });
      got[name] = m.chapters
        .map(({ body }) => {
          if (!hasWrappedLines(body)) return 'clean';
          const r = joinWrappedLines(body, en);
          return 'reason' in r ? r.reason : 'joined';
        })
        .join(' ');
    }
    expect(got).toMatchInlineSnapshot(`
      {
        "folio-header-roman.pdf": "clean joined joined still-wrapped joined joined joined",
        "gutenberg-alice-bare-numeral.pdf": "joined joined joined joined",
        "outline-sample.pdf": "clean",
        "structure-outline-notes.pdf": "joined joined joined joined",
        "structure-outline-one-numbered.pdf": "joined joined joined joined joined joined joined joined joined joined",
        "structure-outline-parts.pdf": "joined joined joined joined joined joined",
        "structure-outline-prefixed.pdf": "joined joined joined joined joined joined joined",
        "structure-outline-sections.pdf": "joined joined joined joined",
        "structure-typo-notes.pdf": "joined",
        "structure-typo-sections.pdf": "still-wrapped",
        "structure-typography-chapters.pdf": "joined joined joined joined joined joined joined joined",
        "structure-typography-dropcap-roman.pdf": "clean joined joined joined joined joined joined joined joined",
        "structure-typography-dropcap.pdf": "clean joined joined joined joined joined joined joined joined",
        "structure-typography-midpage.pdf": "joined joined joined joined joined joined joined joined joined",
      }
    `);
  });
});

describe('structureText', () => {
  const REFUSED = [...BASE, ...BASE, 'He took\nthe lamp\nand went\nout to\nthe quay with\nit in\nhis hand.'].join('\n');

  it('is the stored body, with reliable lines, for a chapter without wrapped lines', () => {
    const body = BASE.map(flat).join('\n\n');
    expect(structureText(body, en)).toEqual({ body, wrapped: false });
  });
  it('is the joined text for an English chapter the rule accepts', () => {
    expect(structureText(BASE.join('\n'), en)).toEqual({ body: BASE.map(flat).join('\n\n'), wrapped: false });
  });
  it('is the stored body, marked wrapped only when the breaks are wraps, for a refused chapter', () => {
    expect(structureText(REFUSED, en)).toEqual({ body: REFUSED, wrapped: true });
    /* Whole paragraphs and a list, one per line: hasWrappedLines is true, the breaks are short. */
    const list = ['one lamp,', 'two coils of rope,', 'a tin of oil,', 'one bell,', 'no flag'];
    const intact = [...BASE.map(flat), ...list, ...list].join('\n');
    expect(hasWrappedLines(intact)).toBe(true);
    expect(structureText(intact, en)).toEqual({ body: intact, wrapped: false });
  });
  it('is the stored body in any other language, marked wrapped only when the breaks are wraps', () => {
    const de = conventionsFor('de')!;
    const body = [...BASE, ...BASE].join('\n');
    expect(structureText(body, de)).toEqual({ body, wrapped: true });
    /* Three certain wraps are enough for hasWrappedLines, not for breaksAreWraps. */
    const few = BASE.join('\n');
    expect(hasWrappedLines(few)).toBe(true);
    expect(structureText(few, de)).toEqual({ body: few, wrapped: false });
  });
});

describe('breaksAreWraps', () => {
  const full = 'and the boats were knocking softly there';
  const short = 'and the boats';
  const chapter = (atColumn: number, before: number) =>
    [...Array(atColumn).fill(full), ...Array(before).fill(short), `${full}.`].join('\n');

  it('needs eight unended lines', () => {
    expect(breaksAreWraps(chapter(7, 0))).toBe(false);
    expect(breaksAreWraps(chapter(8, 0))).toBe(true);
  });
  it('needs six in ten of them to reach the column', () => {
    expect(breaksAreWraps(chapter(6, 4))).toBe(true);
    expect(breaksAreWraps(chapter(5, 5))).toBe(false);
  });
  it.each(['。', '！', '」', '』', '）'])('takes a line that closes with %s as ended', (mark) => {
    expect(breaksAreWraps(Array(12).fill(`潮が変わった${mark}`).join('\n'))).toBe(false);
  });
  it('does not count a line before a blank line', () => {
    expect(breaksAreWraps(Array(12).fill(full).join('\n\n'))).toBe(false);
  });
});

describe('joinWrappedLines: a misprinted closing mark (#6388)', () => {
  it.each(['“', '‘'])('takes no wrap for the line end: %s set apart there still opens', (mark) => {
    const close = mark === '“' ? '”' : '’';
    const first = `He let out a low whistle and read it. ${mark}`;
    const rest = `Observe the teachings hidden here today.${close}`;
    expect(after(`${first}\n${rest}`)).toEqual([`${first} ${rest}`]);
  });

  it('sees the closing mark of an opening one several lines on', () => {
    const said = [
      '“He would end it by saying to the whole room—“',
      'Nobody would sail before the harbour',
      'was clear of ice, and there it ended.”',
    ];
    expect(after(said.join('\n'))).toEqual([said.join(' ')]);
  });

  it.each([
    '‘I have waited long enough.‘ Marta rose.',
    '“I have waited long enough.“ Marta rose.',
  ])('ends the quotation at it: %s', (line) => {
    expect(after(`${line}\nThe tide had turned again by then and it\nwas late.`)).toEqual([
      line,
      'The tide had turned again by then and it was late.',
    ]);
  });
});

/* #6301 — Markdown reaches the rule with its block marks: none may be glued to a paragraph. */
describe('joinWrappedLines: headings, lists and tables', () => {
  const LIST = [
    '- every cask the master had counted and\nwritten down.',
    '- every coil of rope that was lying on\nthe quay.',
  ];
  it.each([
    ['a heading that fills its line', ['## What the master wrote that winter']],
    ['dashed list items', ['- every cask the master counted that day', '- every coil of rope upon the old quay']],
    ['starred list items', ['* every cask the master counted that day', '+ every coil of rope upon the old quay']],
    ['numbered list items', ['1. every cask the master counted that day', '2) every coil of rope upon the old quay']],
    ['table rows', ['| one  | salt fish packed in autumn |', '| two  | lamp oil from the chandler |']],
  ])('keeps %s on lines of their own, with blank lines or without', (_name, block) => {
    for (const body of [
      [...BASE, ...block, P1].join('\n'),
      [...BASE, block.join('\n'), P1].join('\n\n'),
    ]) {
      const paragraphs = join(body) as string[];
      expect(paragraphs.slice(0, 3)).toEqual(BASE.map(flat));
      expect(paragraphs[3]).toBe(block[0]);
      expect(paragraphs[4]?.startsWith(block[1] ?? flat(P1))).toBe(true);
    }
  });

  it('starts a list item on its own line after an item that wraps', () => {
    const paragraphs = join([...BASE, ...LIST].join('\n\n').replace(/\n\n- every coil/, '\n- every coil'));
    expect((paragraphs as string[]).slice(3)).toEqual(LIST.map(flat));
  });

  it('still joins a wrapped line that starts with a spaced dash inside a sentence', () => {
    expect(after('The harbour master had only one rule\n- and it was not one that he kept.')).toEqual([
      'The harbour master had only one rule - and it was not one that he kept.',
    ]);
  });

  it('still joins a wrapped line that starts with a year', () => {
    expect(after('The harbour wall had been rebuilt in\n1914. Nobody on the quay remembered it.')).toEqual([
      'The harbour wall had been rebuilt in 1914. Nobody on the quay remembered it.',
    ]);
  });
});

/* #6301 — a row of stars or dashes is an omission or a scene break, not a list. */
describe('joinWrappedLines: marks that are no list', () => {
  it.each(['* * *', '- - -'])('reads %s before a word as text, not as a list item', (marks) => {
    expect(
      after(`“I had only one rule in all my years.\n${marks} It was not one that I kept.”`),
    ).toEqual([`“I had only one rule in all my years. ${marks} It was not one that I kept.”`]);
  });

  it.each(['* * *', '- - -', '- *'])('turns no list on after a row of %s', (row) => {
    expect(
      after(`${P1}\n${row}\nThe harbour master had only one rule\n- and it was not one that he kept.`),
    ).toEqual([flat(P1), row, 'The harbour master had only one rule - and it was not one that he kept.']);
  });

  it.each([
    ['bold', '**Casks**', '**Coils**'],
    ['italics', '*Casks*', '*Coils*'],
  ])('keeps starred list items that start in %s apart', (_name, first, second) => {
    const top = `* ${first} of salt fish packed in the autumn`;
    const next = `* ${second} of rope upon the old stone quay`;
    const paragraphs = join([...BASE, top, next, P1].join('\n')) as string[];
    expect(paragraphs[3]).toBe(top);
    expect(paragraphs[4]?.startsWith(next)).toBe(true);
  });

  it('joins a list item with a hanging indent', () => {
    const body = [...BASE, '- every cask the master had counted and\n  written down.', P1].join('\n');
    expect((join(body) as string[])[3]).toBe('- every cask the master had counted and written down.');
  });
});

describe('hasWrappedLines: Chinese and Japanese line ends (#6180)', () => {
  /* One finished paragraph per line. Each row ends every line on one mark, so
     dropping that mark from the list turns its row red. */
  it.each([
    ['ja', '。', (n: number) => `${n}番目の窓は朝から開いていた。`],
    ['ja', '！', (n: number) => `${n}番目の鐘がもう鳴っている！`],
    ['ja', '？', (n: number) => `${n}番目の鍵はどこに置いたのか？`],
    ['ja', '」', (n: number) => `「${n}番目の舟で帰ります」`],
    ['ja', '』', (n: number) => `『${n}番目の庭の物語』`],
    ['zh', '。', (n: number) => `第${n}扇窗从早上起就开着。`],
    ['zh', '！', (n: number) => `第${n}口钟已经响了！`],
    ['zh', '？', (n: number) => `第${n}把钥匙放在哪里了？`],
    ['zh', '）', (n: number) => `他数了数灯（一共${n}盏）`],
    ['zh', '】', (n: number) => `【第${n}号通知】`],
    ['zh', '》', (n: number) => `她昨晚读完了《第${n}座桥》`],
  ])('is false for %s lines that end on %s', (_language, mark, line) => {
    const lines = Array.from({ length: 12 }, (_, i) => line(i + 1));
    expect(lines.every((text) => text.endsWith(mark))).toBe(true);
    expect(hasWrappedLines(lines.join('\n'))).toBe(false);
  });

  it('is true for a ja paragraph hard-wrapped mid-sentence', () => {
    const lines = [
      '朝の早いうちに港へ出かけた老人は、古い',
      '舟の底にたまった水を一杯ずつ汲み出しな',
      'がら、向こう岸に住んでいる孫のことを考',
      'えていたのだが、そのうちに風が強くなっ',
      'て波が高くなり、舟をつないでいた綱がき',
      'しむ音を立てはじめたので、仕方なく道具',
      'を片づけて小屋へ戻ることにしたのであり',
      'しかし戸口まで来たところで、帽子を舟の',
      '中に置き忘れてきたことに気がついて、も',
      'う一度だけ坂道を下りていくと、そこには',
      '見知らぬ犬が一匹、帽子のそばに座って静',
      'かにこちらを見上げていた。',
    ];
    expect(hasWrappedLines(lines.join('\n'))).toBe(true);
  });
});

/* #6682 — `“` and `«` close German dialogue. In English `“` opens it. */
describe('a German line that ends in a closing mark', () => {
  const de = conventionsFor('de')!;
  const marks: [string, string][] = [
    ['„', '“'],
    ['»', '«'],
  ];
  const dialogue = (open: string, close: string, behind = '') =>
    Array.from(
      { length: 12 },
      (_, i) => `${behind}${open}Die Lampe Nummer ${10 + i} brennt noch.${close}${behind}`,
    ).join('\n');

  it.each(marks)('is finished with `de`: %s…%s', (open, close) => {
    for (const body of [dialogue(open, close), dialogue(open, close, '_')]) {
      expect(hasWrappedLines(body, 'de')).toBe(false);
      expect(breaksAreWraps(body, 'de')).toBe(false);
    }
  });

  it.each(marks)('stays unended without a language and in English: %s…%s', (open, close) => {
    for (const body of [dialogue(open, close), dialogue(open, close, '_')]) {
      for (const language of [undefined, 'en']) {
        expect(hasWrappedLines(body, language)).toBe(true);
        expect(breaksAreWraps(body, language)).toBe(true);
      }
    }
  });

  it('leaves German text broken in mid-sentence wrapped', () => {
    const body = Array(14).fill('und die Boote schlugen leise gegen die').join('\n');
    expect(hasWrappedLines(body, 'de')).toBe(true);
    expect(breaksAreWraps(body, 'de')).toBe(true);
    expect(structureText(body, de)).toEqual({ body, wrapped: true });
  });

  it.each(marks)('is not wrapped for structureText: %s…%s', (open, close) => {
    const body = dialogue(open, close);
    expect(structureText(body, de)).toEqual({ body, wrapped: false });
  });

  it('finds the wraps among many short replies, so structureText marks the chapter wrapped', () => {
    const narration = [
      'Die Lampe im Hafenamt hatte seit vier Uhr gebrannt, und niemand war gekommen, um sie vor der Abendwache zu löschen.',
      'Draußen war die Flut gekommen, und die Boote schlugen leise gegen die Mauer am alten Kai, wo seit dem Winter keiner gearbeitet hatte.',
      'Marta legte das Buch auf den Tisch und suchte mit dem Finger, bis sie den Namen gefunden hatte, den sie seit dem Morgen suchte.',
      'Sie zählte die Schiffe, die am Morgen hinausgefahren waren, und schrieb jeden Namen langsam und sorgfältig in die letzte Spalte.',
      'Am Ende blieb nur ein Name übrig, und den kannte im ganzen Hafen jeder, auch wenn ihn seit dem Unglück keiner mehr laut gesagt hatte.',
      'Der Wind hatte nachgelassen, und über den Dächern stand der Rauch aus den Schornsteinen gerade in der kalten Luft des Abends.',
    ];
    const replies = ['„Nein.“', '„Gut.“', '„Ja.“', '„Und?“', '„Bald.“', '„Wann?“', '„Still.“', '„Komm.“'];
    const spoken = '„Ich habe an der Treppe auf dich gewartet, bis es im ganzen Hafen dunkel war.“';
    const paragraphs = narration.flatMap((p) => [p, ...replies]);
    const body = wrapLines([...paragraphs, spoken].join('\n\n'), [60], '\n');
    expect(structureText(body, de)).toEqual({ body, wrapped: true });
  });

  it('keeps an English line that ends in an opening mark unended', () => {
    const body = Array(12).fill('Then Marta said to the man at the desk, “').join('\n');
    expect(hasWrappedLines(body, 'en')).toBe(true);
    expect(breaksAreWraps(body, 'en')).toBe(true);
  });
});

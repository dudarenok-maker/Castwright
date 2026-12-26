import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { breaksAreWraps, hasWrappedLines, joinWrappedLines, structureText } from './wrapped-lines.js';
import { conventionsFor } from './dialogue-structure/lang/index.js';
import { parsePdf } from '../parsers/pdf.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';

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

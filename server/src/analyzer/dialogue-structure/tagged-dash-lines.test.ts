import { describe, expect, it } from 'vitest';
import { isSpokenLine } from '../narrator-default.js';
import { classifyDialogueLine } from '../stage2-coverage.js';
import { buildNameIndex } from './name-matcher.js';
import { conventionsFor } from './lang/index.js';
import { countTurnOpeners, measureChapterLegibility } from './legibility.js';
import { splitEvidencedInteriorTurns } from './paragraph-recovery.js';
import { parseChapterStructure } from './parser.js';

/* #6593 — the importer puts its tag in front of the dash where a whole line is set in
   italics (`[emphatic] – Привет`). Every reader of a dash line sees through it. */

const LINES: Array<[string, string, string]> = [
  ['ru', '— Привет, — сказала Ana.', '— сказала Ana.'],
  ['es', '—Hola —dijo Ana.', '—dijo Ana.'],
  ['fr', '— Salut, dit Ana.', '— dit Ana.'],
];
const TAGS = ['[emphatic] ', '  [excited] ', '[emphatic] [excited] ', '[emphatic]'];

describe.each(LINES)('a dash line behind an importer tag (#6593): %s', (lang, line, tagLine) => {
  const conv = conventionsFor(lang)!;
  const index = buildNameIndex([{ id: 'ana', name: 'Ana' }], conv);
  const shape = (body: string) =>
    parseChapterStructure(body, index).map((p) => ({
      kind: p.kind,
      spans: p.spans.map(({ start, end, ...rest }) => ({ ...rest, text: body.slice(start, end) })),
    }));

  it.each(TAGS)('parses as the bare line does, behind %j', (tag) => {
    expect(shape(tag + line)).toEqual(shape(line));
    expect(shape(line)[0].kind).toBe('dialogue');
    expect(shape(tag + tagLine)).toEqual(shape(tagLine));
  });

  it.each(TAGS)('is spoken, and speech or tag as the bare line is, behind %j', (tag) => {
    expect(isSpokenLine(tag + line, conv)).toBe(true);
    expect(classifyDialogueLine(tag + line, conv.dialogueOpen!)).toBe('speech');
    expect(classifyDialogueLine(tag + tagLine, conv.dialogueOpen!)).toBe('tag');
  });

  it('reads the case behind a tag that follows the dash', () => {
    expect(classifyDialogueLine('— [emphatic] Ana', conv.dialogueOpen!)).toBe('speech');
  });

  it('takes no other bracket for a tag, and no tag for a dash', () => {
    expect(isSpokenLine('[1] — Ana', conv)).toBe(false);
    expect(isSpokenLine('[emphatic] Ana', conv)).toBe(false);
  });
});

describe('turns inside a paragraph behind an importer tag (#6593)', () => {
  const ru = conventionsFor('ru')!;

  it('recovers the turn, its tag with it, and keeps the length', () => {
    const index = buildNameIndex([{ id: 'vera', name: 'Вера' }], ru);
    const body = 'Дверь скрипнула. [excited] — Снег, — сказала Вера.';
    expect(splitEvidencedInteriorTurns(body, index)).toBe(
      'Дверь скрипнула.\n[excited] — Снег, — сказала Вера.',
    );
  });

  it.each(['Скрип. [excited] — Снег!', 'Скрип. — [excited] Снег!'])('counts the merged turn: %s', (body) => {
    expect(measureChapterLegibility(body, ru)).toBe(1);
    expect(countTurnOpeners(body)).toBe(1);
  });
});

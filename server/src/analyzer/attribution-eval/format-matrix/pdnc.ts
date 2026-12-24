/* The Project Dialogism Novel Corpus (CC-BY 4.0) as labelled text for the stage-2
   format test (plan 308, "English: 120 passages" and task 4). Its files are data:
   they are parsed and never run. Reachable from nothing in the app. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { prepareText, setQuoteStyle, textOffset, type QuoteStyle } from './text.js';

export const PDNC_COMMIT = 'e507a27b89a85c1e9710a897ad0b3f5a9ad73dc4';
const BASE = `https://raw.githubusercontent.com/Priya22/project-dialogism-novel-corpus/${PDNC_COMMIT}/data`;
const FILES = ['novel_text.txt', 'quotation_info.csv', 'character_info.csv'] as const;

/* The 18 of its 28 novels that kept their apostrophes. */
export const PDNC_NOVELS = [
  'AHandfulOfDust',
  'APassageToIndia',
  'ARoomWithAView',
  'AlicesAdventuresInWonderland',
  'AnneOfGreenGables',
  'Emma',
  'HardTimes',
  'MansfieldPark',
  'OliverTwist',
  'Persuasion',
  'PrideAndPrejudice',
  'TheAgeOfInnocence',
  'TheAwakening',
  'TheManWhoWasThursday',
  'TheMysteriousAffairAtStyles',
  'TheSportOfTheGods',
  'TheSunAlsoRises',
  'WinnieThePooh',
] as const;

/** Downloads the files not yet in `dir`, one folder per novel. */
export async function fetchPdnc(
  dir: string,
  fetchFn: (url: string) => Promise<Response> = fetch,
): Promise<void> {
  for (const novel of PDNC_NOVELS) {
    mkdirSync(join(dir, novel), { recursive: true });
    for (const file of FILES) {
      const path = join(dir, novel, file);
      if (existsSync(path)) continue;
      const url = `${BASE}/${novel}/${file}`;
      const response = await fetchFn(url);
      if (!response.ok) throw new Error(`${response.status} for ${url}`);
      writeFileSync(path, Buffer.from(await response.arrayBuffer()));
    }
  }
}

/** A chapter text with each labelled span at its offsets. */
export const SpanLabelledChapterSchema = z
  .object({
    chapterText: z.string(),
    lines: z.array(
      z.object({
        quoteId: z.string(),
        speakerId: z.string(),
        text: z.string(),
        start: z.number().int().nonnegative(),
        end: z.number().int().positive(),
      }),
    ),
  })
  .refine(
    (c) => c.lines.every((l) => l.start < l.end && c.chapterText.slice(l.start, l.end) === l.text),
    { message: 'a line does not match the text at its offsets' },
  );

export type SpanLabelledChapter = z.infer<typeof SpanLabelledChapterSchema>;

export interface PdncCharacter {
  id: string;
  name: string;
  aliases: string[];
}

export interface PdncImport {
  /** The whole novel, unwrapped, with its labels. */
  chapter: SpanLabelledChapter;
  characters: PdncCharacter[];
  quotations: number;
  /** Quotations whose spans all hold their text. The others are refused. */
  matched: number;
  /** Matched quotations left unlabelled, by the speaker name nobody defines. */
  unresolved: Record<string, number>;
}

/* RFC 4180: quoted cells may hold commas, line breaks and doubled quotes. */
export function parseCsv(source: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  for (const m of source.matchAll(/("(?:[^"]|"")*"|[^",\r\n]*)(,|\r?\n|$)/g)) {
    const [, cell, separator] = m;
    if (!cell && !separator && !row.length) continue;
    row.push(cell.startsWith('"') ? cell.slice(1, -1).replaceAll('""', '"') : cell);
    if (separator !== ',') {
      rows.push(row);
      row = [];
    }
  }
  const [header, ...body] = rows;
  return body.map((cells) => Object.fromEntries(header.map((key, i) => [key, cells[i] ?? ''])));
}

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' };

/* The strings in a Python list or set literal, such as "{'Ada', \"Ada's\"}". */
export function pythonStrings(literal: string): string[] {
  return [...literal.matchAll(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g)].map((m) =>
    (m[1] ?? m[2]).replace(/\\(.)/g, (_, c: string) => ESCAPES[c] ?? c),
  );
}

const SpansSchema = z.array(z.tuple([z.number().int(), z.number().int()]));

/* Compared on letters and digits only. A span with none ("?...") is compared on
   its marks, so that it cannot match just any other such text. */
function comparable(s: string): string {
  return s.replace(/[^\p{L}\p{N}]/gu, '') || s.replace(/\s/gu, '');
}

export function importPdncNovel(
  files: { text: string; quotations: string; characters: string },
  style: QuoteStyle = 'straight',
): PdncImport {
  const characters = parseCsv(files.characters).map((row) => ({
    id: row['Character ID'],
    name: row['Main Name'],
    aliases: pythonStrings(row['Aliases']),
  }));
  /* A main name wins over an alias; an alias of two characters resolves to none. */
  const speakers = new Map<string, string | null>();
  for (const c of characters) {
    for (const alias of c.aliases) {
      const known = speakers.get(alias);
      speakers.set(alias, known === undefined || known === c.id ? c.id : null);
    }
  }
  for (const c of characters) speakers.set(c.name, c.id);

  const prepared = prepareText(files.text, 'en');
  const chapterText = setQuoteStyle(prepared.text, style);

  const rows = parseCsv(files.quotations);
  const unresolved: Record<string, number> = {};
  const lines: SpanLabelledChapter['lines'] = [];
  let matched = 0;
  for (const row of rows) {
    const spans = SpansSchema.parse(JSON.parse(row.quoteByteSpans));
    const texts = pythonStrings(row.subQuotationList);
    const holds =
      spans.length > 0 &&
      spans.length === texts.length &&
      spans.every(
        ([start, end], i) =>
          start < end && comparable(files.text.slice(start, end)) === comparable(texts[i]),
      );
    if (!holds) continue;
    matched++;
    const speakerId = speakers.get(row.speaker);
    if (!speakerId) {
      unresolved[row.speaker] = (unresolved[row.speaker] ?? 0) + 1;
      continue;
    }
    for (const [from, to] of spans) {
      const start = textOffset(prepared, from);
      const end = textOffset(prepared, to);
      const text = chapterText.slice(start, end);
      lines.push({ quoteId: row.quoteID, speakerId, text, start, end });
    }
  }
  lines.sort((a, b) => a.start - b.start);

  return {
    chapter: SpanLabelledChapterSchema.parse({ chapterText, lines }),
    characters,
    quotations: rows.length,
    matched,
    unresolved,
  };
}

export function loadPdncNovel(dir: string, novel: string, style?: QuoteStyle): PdncImport {
  const [text, quotations, characters] = FILES.map((f) =>
    readFileSync(join(dir, novel, f), 'utf8'),
  );
  return importPdncNovel({ text, quotations, characters }, style);
}

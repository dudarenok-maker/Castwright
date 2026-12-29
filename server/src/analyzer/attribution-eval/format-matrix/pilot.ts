/* The pilot of the stage-2 format test (plan 308, task 10): two passages a
   language that are not in the manifest, one of each length, and the stage-1
   rosters for passages that have none. Reachable from nothing in the app. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CharacterOutput } from '../../../handoff/schemas.js';
import type { RosterSnapshot } from '../roster-schema.js';
import { seeded, type LabelledSpan } from './score.js';
import { sha256, type Passage } from './runner.js';
import { pdncBooks, usable } from './sample.js';
import { OTHER_BOOKS, OTHER_LANGUAGES, otherCandidates } from './sample-other.js';
import { setQuoteStyle } from './text.js';

interface Span {
  bookId: string;
  start: number;
  end: number;
}

/** One standard and one long candidate, from two different books, neither
    overlapping a passage of the manifest. Books are tried in a seeded order. */
export function pickPilot<T extends Span & { long: boolean }>(
  books: { bookId: string; candidates: () => T[] }[],
  taken: Span[],
  seed: number,
): T[] {
  const random = seeded(seed);
  const order = books
    .map((book) => ({ book, key: random() }))
    .sort((a, b) => a.key - b.key)
    .map((x) => x.book);
  const picked: T[] = [];
  for (const long of [false, true]) {
    for (const book of order) {
      if (picked.some((p) => p.bookId === book.bookId)) continue;
      const open = book
        .candidates()
        .filter(
          (c) =>
            c.long === long &&
            !taken.some((t) => t.bookId === c.bookId && c.start < t.end && t.start < c.end),
        );
      if (!open.length) continue;
      picked.push(open[Math.floor(random() * open.length)]);
      break;
    }
  }
  if (picked.length < 2) throw new Error('not enough unused passages for the pilot');
  return picked;
}

/** Writes the pilot's texts, the English labels and `pilot.json`. English keeps
    the novel's own roster, whose ids the labels use. */
export function writePilot(
  corpus: string,
  booksDir: string,
  lists: string,
  manifest: Passage[],
  seed: number,
): Passage[] {
  const taken = manifest as unknown as Span[];
  const out: Array<Passage & Record<string, unknown>> = [];
  for (const folder of ['passages', 'labels']) mkdirSync(join(corpus, folder), { recursive: true });
  const add = (
    c: Span & { long: boolean },
    text: string,
    group: 'en' | 'other',
    language: string,
    roster?: string,
  ) => {
    const id = `pilot-${c.bookId}-${c.long ? 'long' : 'std'}`;
    writeFileSync(join(corpus, 'passages', `${id}.txt`), text, 'utf8');
    out.push({
      id,
      group,
      language,
      bookId: c.bookId,
      sha256: sha256(text),
      roster: roster ?? id,
      start: c.start,
      end: c.end,
      long: c.long,
    });
    return id;
  };

  const english = pdncBooks(corpus).map((b) => ({
    bookId: b.pool.bookId,
    candidates: () => b.pool.candidates.filter(usable),
  }));
  for (const c of pickPilot(english, taken, seed)) {
    const style = c.long ? 'curly' : 'straight';
    const id = add(c, setQuoteStyle(c.text, style), 'en', 'en', c.bookId);
    writeFileSync(join(corpus, 'labels', `${id}.json`), JSON.stringify(c.lines as LabelledSpan[]), 'utf8');
  }
  for (const language of OTHER_LANGUAGES) {
    const books = OTHER_BOOKS[language]
      .filter((b) => !b.modern)
      .map((b) => {
        const bookId = `${language}-${b.id}`;
        const read = () => readFileSync(join(booksDir, language, `${b.id}.txt`), 'utf8');
        return { bookId, candidates: () => otherCandidates(read(), bookId, language) };
      });
    for (const c of pickPilot(books, taken, seed)) add(c, c.text, 'other', language);
  }

  const passages = out.map((p) => `    ${JSON.stringify(p)}`).join(',\n');
  writeFileSync(join(lists, 'pilot.json'), `{\n  "passages": [\n${passages}\n  ]\n}\n`, 'utf8');
  return out;
}

const GENDERS = new Set(['male', 'female', 'neutral']);

/** A stage-1 answer as the runner's roster file, with a narrator. */
export function toRoster(characters: CharacterOutput[]): RosterSnapshot {
  const out: RosterSnapshot['characters'] = characters.map((c) => ({
    id: c.id,
    name: c.name,
    ...(c.gender && GENDERS.has(c.gender) ? { gender: c.gender as 'male' | 'female' | 'neutral' } : {}),
    ...(c.aliases?.length ? { aliases: c.aliases } : {}),
  }));
  if (!out.some((c) => c.id === 'narrator')) out.unshift({ id: 'narrator', name: 'Narrator' });
  return { characters: out };
}

/** Makes the missing roster files, one per roster name, from every passage that
    names it. A file that exists is frozen, so a restart continues. */
export async function makeRosters(opts: {
  dir: string;
  passages: Passage[];
  detect: (passages: Passage[]) => Promise<CharacterOutput[]>;
  maxMinutes: number;
  now?: () => number;
  log?: (line: string) => void;
}): Promise<{ made: number; left: number }> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? console.log;
  const start = now();
  const missing = new Map<string, Passage[]>();
  for (const p of opts.passages) {
    if (existsSync(join(opts.dir, `${p.roster}.json`))) continue;
    missing.set(p.roster, [...(missing.get(p.roster) ?? []), p]);
  }
  mkdirSync(opts.dir, { recursive: true });
  let made = 0;
  for (const [name, passages] of missing) {
    if (now() - start >= opts.maxMinutes * 60_000) break;
    const started = now();
    const roster = toRoster(await opts.detect(passages));
    writeFileSync(join(opts.dir, `${name}.json`), JSON.stringify(roster, null, 2), 'utf8');
    made++;
    log(
      `[format-matrix] roster ${name}: ${roster.characters.length} characters from ` +
        `${passages.length} passages in ${Math.round((now() - started) / 1000)} s`,
    );
  }
  return { made, left: missing.size - made };
}

/* #6658 — a units reply that is not valid JSON, read by its entries. */

import { stage2UnitsSchema, type Stage2UnitsOutput } from '../../handoff/schemas.js';
import { stripCodeFences, stripThink } from './parse.js';
import { CLEAN_ID_RE } from './units-lines.js';

/* All below are sticky: each matches at the cursor or not at all. */
const HEAD_RE = /\{\s*"u"\s*:/y;
/* What may stand between entries unread: nothing that can hold content. */
const JUNK_RE = /[[\]{}",\s]*/y;
const NUMBER_RE = /[1-9]\d*/y;
const COMMA_RE = /\s*,\s*/y;
const STRING_RE = /"(?:[^"\\]|\\.)*"/y;
/* A first word whose opening quote was lost: one bare word, with the closing quote and the
   speaker's opening quote right after it. */
const BARE_WORD_RE = /[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*(?="\s*,\s*")/uy;
/* The comma and opening brace of an extras object: its first key is a word, where a slipped
   next entry has its number. */
const EXTRAS_RE = /\s*,\s*(?=\{\s*"[A-Za-z_])/y;

/* A tone object, short or written out: its keys, sorted. */
const TONE_SHAPES: Record<string, string> = { t: 'a,e,p,w', tone: 'authority,emotion,pace,warmth' };

/** The balanced `{…}` that starts at `from`, braces inside strings aside. */
function objectAt(text: string, from: number): string | null {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === '"') {
      STRING_RE.lastIndex = i;
      if (!STRING_RE.exec(text)) return null;
      i = STRING_RE.lastIndex - 1;
    } else if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(from, i + 1);
  }
  return null;
}

/** An extras object without its tone, which a valid reply loses too (an unknown key). */
function readExtras(source: string): unknown {
  const value = JSON.parse(source) as Record<string, unknown>;
  for (const [key, shape] of Object.entries(TONE_SHAPES)) {
    const tone = value[key];
    if (tone === undefined) continue;
    if (typeof tone !== 'object' || tone === null || Object.keys(tone).sort().join() !== shape) return null;
    if (!Object.values(tone).every((n) => typeof n === 'number')) return null;
    delete value[key];
  }
  return value;
}

/** The reply, when its entries are numbered 1..N in order (N the lines of `unitLines`), each
    with a first word and a clean speaker, and every other character is a bracket, brace,
    comma, quote or space; else null. Nothing is guessed. A reply that stops short of a
    closing bracket is cut off and is never read. */
export function readSlippedUnits(raw: string, unitLines: string): Stage2UnitsOutput | null {
  const count = [...unitLines.matchAll(/^\d+: /gm)].length;
  const text = stripCodeFences(stripThink(raw).text).trim();
  if (!count || !/[\]}]$/.test(text)) return null;
  let at = 0;
  const take = (re: RegExp): string | null => {
    re.lastIndex = at;
    const found = re.exec(text);
    if (found) at = re.lastIndex;
    return found ? found[0] : null;
  };
  const string = (): string => JSON.parse(take(STRING_RE) ?? '') as string;

  if (take(HEAD_RE) === null) return null;
  const u: unknown[] = [];
  try {
    for (;;) {
      const junk = take(JUNK_RE)!;
      if (at === text.length) break;
      const n = u.length + 1;
      if (!/[[{]/.test(junk) || (n > 1 && !junk.includes(','))) return null;
      if (take(NUMBER_RE) !== String(n)) return null;
      if (junk.endsWith('"') && text[at] === '"') at++; /* the number was put in quotes */
      if (take(COMMA_RE) === null) return null;
      let word: string;
      if (text[at] === '"') {
        word = string();
      } else {
        const bare = take(BARE_WORD_RE);
        if (bare === null) return null;
        word = bare;
        at++; /* its closing quote */
      }
      if (take(COMMA_RE) === null) return null;
      const who = string();
      const entry: unknown[] = [n, word, who];
      if (take(EXTRAS_RE) !== null) {
        const object = objectAt(text, at);
        if (object === null) return null;
        at += object.length;
        entry.push(readExtras(object));
      }
      u.push(entry);
    }
  } catch {
    return null; /* a string or an object that is not JSON */
  }
  if (u.length !== count) return null;
  const parsed = stage2UnitsSchema.safeParse({ u });
  if (!parsed.success) return null;
  const clean = parsed.data.u.every((entry) =>
    [entry[2], entry[3]?.split?.who ?? entry[2]].every((id) => CLEAN_ID_RE.test(id)),
  );
  return clean ? parsed.data : null;
}

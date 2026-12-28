/* #6490 — a units reply whose JSON is broken, read one line at a time. */

import { stage2UnitsSchema, type Stage2UnitsOutput } from '../../handoff/schemas.js';
import { orderUnitEntries } from '../stage2-units.js';
import { stripCodeFences, stripThink } from './parse.js';

/* Where a line's tuple opens: a bracket, or the brace written for it, before its number. */
const TUPLE_OPEN_RE = /[[{](?=\s*\d+\s*,)/g;
export const CLEAN_ID_RE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_'’.-]*$/u;

const STRING = String.raw`"(?:[^"\\]|\\.)*"`;
/* A string (kept), or a bracket or space outside one (dropped). */
const BRACKET_RE = new RegExp(String.raw`(${STRING})|[\[\]{}\s]`, 'g');
const PAIRS = String.raw`((?:,"[ec]":(?:${STRING}|[\d.]+))*)`;
/* One line without its brackets: number, echo, speaker, extras, split. Nothing else may be left. */
const LINE_RE = new RegExp(
  String.raw`^(\d+),(${STRING}),(${STRING})${PAIRS}(?:,"split":,?"start":(${STRING}),"who":(${STRING})${PAIRS})?,*$`,
);

/* A split object whose braces are right, with the brace that closes the extras. */
const SPLIT_OBJECT_RE = new RegExp(String.raw`"split"\s*:\s*\{(?:${STRING}|[^"{}\[\]])*\}\s*\}`);
const OWN_KEY_RE = /"[ec]"\s*:/;

/* A delivery or confidence after `split` is the split's only inside its braces: after them
   it is the line's own, and with wrong braces nothing says whose it is. The bracket-free
   reading would give it to the split either way. */
function inSplitBraces(chunk: string): boolean {
  const object = SPLIT_OBJECT_RE.exec(chunk);
  return !!object && !OWN_KEY_RE.test(chunk.slice(object.index + object[0].length));
}

type Entry = Stage2UnitsOutput['u'][number];

/** One line's tuple, read whatever its brackets are. */
function readEntry(chunk: string): Entry | null {
  const line = LINE_RE.exec(chunk.replace(BRACKET_RE, '$1'));
  if (!line) return null;
  const [, n, echo, who, own, start, splitWho, splitOwn] = line;
  if (splitOwn && !inSplitBraces(chunk)) return null;
  const split = start && `"split":{"start":${start},"who":${splitWho}${splitOwn}}`;
  const extras = [own.slice(1), split].filter(Boolean).join();
  try {
    const value: unknown = JSON.parse(`[${n},${echo},${who}${extras && `,{${extras}}`}]`);
    const parsed = stage2UnitsSchema.safeParse({ u: [value] });
    return parsed.success ? parsed.data.u[0] : null;
  } catch {
    return null;
  }
}

/** The reply, when every line of `unitLines` (the call's numbered lines) is read
    exactly once and every speaker id is clean; else null. A reply that stops
    short of a closing bracket is cut off and is never read. */
export function readUnitsLineByLine(raw: string, unitLines: string): Stage2UnitsOutput | null {
  const count = [...unitLines.matchAll(/^\d+: /gm)].length;
  const text = stripCodeFences(stripThink(raw).text).trim();
  if (!count || !/[\]}]$/.test(text)) return null;
  const starts = [...text.matchAll(TUPLE_OPEN_RE)].map((m) => m.index);
  const u: Entry[] = [];
  for (const [i, at] of starts.entries()) {
    const entry = readEntry(text.slice(at + 1, starts[i + 1]));
    if (!entry) return null;
    const ids = [entry[2], entry[3]?.split?.who ?? entry[2]];
    if (!ids.every((id) => CLEAN_ID_RE.test(id))) return null;
    u.push(entry);
  }
  return orderUnitEntries(count, { u }).ok ? { u } : null;
}

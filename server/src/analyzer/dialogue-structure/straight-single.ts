/* #6321 — dialogue in straight single marks ('like this'). The pair is in no language
   table, because `'` is also the apostrophe (#2279). It is read only in an English
   chapter that clearly prints its speech in it, so that every other chapter parses as
   before. Rule and figures: plan 298, "Straight single quotation marks (#6321)". Pure. */

/* What an opening mark stands behind: the line start, a space, a dash, a bracket, an
   ellipsis, emphasis or a double mark. */
const BEFORE_OPENER_RE = /[\s([{\]—–\-…*_"]/u;
/* What may follow it: not a space, and no punctuation that only follows a closing mark
   (`thought-'.`). A speech may start with an ellipsis. */
const AFTER_OPENER = String.raw`(?=\.\.|[^\s,.;:!?)\]}])`;
/* A dropped letter or a decade (`'tis`, `'em`, `'n'`, `'90s`). Lower case only: `'Tis`
   can start a speech. */
const ELIDED = String.raw`(?!(?:(?:tis|twas|twere|twill|twould|twixt|em|im|er|ere|cause|til|till|n|[Tt]|neath|gainst|mongst|gan|mid|midst)|\d\ds?)(?![\p{L}\p{N}]))`;
const OPENS_HERE_RE = new RegExp(AFTER_OPENER + ELIDED, 'uy');
/* A closing mark with punctuation before it is never a possessive or a dropped letter. */
const PUNCTUATED_RE = /[,.!?…:;—–\-)\]*_"]/u;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

export function opensStraightSingle(text: string, i: number): boolean {
  if (text[i] !== "'" || !(i === 0 || BEFORE_OPENER_RE.test(text[i - 1]))) return false;
  OPENS_HERE_RE.lastIndex = i + 1;
  return OPENS_HERE_RE.test(text);
}

export function closesStraightSingle(text: string, i: number): boolean {
  return (
    text[i] === "'" && i > 0 && !/\s/u.test(text[i - 1]) && !WORD_CHAR_RE.test(text[i + 1] ?? '')
  );
}

/* A lost space, as some PDFs and EPUBs have it: a capital straight after a sentence
   mark (`said.'He`), or after a closing mark (`guy.''At`). Such a mark closes an open
   quotation, and otherwise opens one. */
function isGlued(text: string, i: number): boolean {
  if (text[i] !== "'" || !/[\p{Lu}[]/u.test(text[i + 1] ?? '')) return false;
  const before = text[i - 1] === "'" ? text[i - 2] : text[i - 1];
  return /[,.!?…]/u.test(before ?? '');
}

/* A closing mark set apart from its sentence (`perhaps… ' he`). */
function isSpacedCloser(text: string, i: number): boolean {
  return (
    text[i] === "'" &&
    /[,.!?…—–]\s+$/u.test(text.slice(Math.max(0, i - 4), i)) &&
    !/\S/u.test(text[i + 1] ?? '')
  );
}

export function isPunctuatedCloser(text: string, i: number): boolean {
  return closesStraightSingle(text, i) && PUNCTUATED_RE.test(text[i - 1]);
}

/** The quotations in straight single marks on one line. A run ends before the next
    opening mark; inside that window a closer behind punctuation wins over an earlier
    bare one (`the dogs' boat,'`). */
export function straightSingleRuns(
  line: string,
): Array<{ start: number; end: number; openLen: number; closeLen: number }> {
  const runs: Array<{ start: number; end: number; openLen: number; closeLen: number }> = [];
  for (let start = 0; start < line.length; start++) {
    if (!opensStraightSingle(line, start) && !isGlued(line, start)) continue;
    let bare = -1;
    let close = -1;
    for (let i = start + 1; i < line.length && !opensStraightSingle(line, i); i++) {
      const glued = isGlued(line, i);
      const spaced = isSpacedCloser(line, i);
      if (!glued && !spaced && !closesStraightSingle(line, i)) continue;
      if (glued || spaced || isPunctuatedCloser(line, i)) {
        close = i;
        break;
      }
      if (bare < 0) bare = i;
    }
    if (close < 0) close = bare;
    if (close < 0) continue;
    runs.push({ start, end: close + 1, openLen: 1, closeLen: 1 });
    start = close;
  }
  return runs;
}

/* A chapter needs this many opening and punctuated closing marks, and twice as many as
   it has opening double marks. */
const MIN_MARKS = 3;
const PER_DOUBLE = 2;

/** Whether a chapter prints its speech in straight single marks. No curly or angle
    opening mark anywhere, and enough single marks outside double quotations: a
    double-quoted chapter nests its single ones inside. Line breaks do not matter. */
export function usesStraightSingleQuotes(body: string): boolean {
  if (/[“‘«]/u.test(body)) return false;
  let inDouble = false;
  let doubles = 0;
  let opens = 0;
  let closes = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"') {
      if ((i === 0 || /[\s([{—–-]/u.test(body[i - 1])) && /\S/u.test(body[i + 1] ?? '')) {
        inDouble = true;
        doubles++;
      } else inDouble = false;
    } else if (c === '\n') {
      /* A quotation that goes on into a new paragraph opens again there, so a blank
         line ends what a stray mark would otherwise hide. */
      if (body[i + 1] === '\n') inDouble = false;
    } else if (c === "'" && !inDouble) {
      if (opensStraightSingle(body, i)) opens++;
      else if (isPunctuatedCloser(body, i)) closes++;
    }
  }
  const marks = Math.min(opens, closes);
  return marks >= MIN_MARKS && marks >= PER_DOUBLE * doubles;
}

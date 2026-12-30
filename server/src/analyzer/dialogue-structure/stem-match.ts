/* How one verb stem is matched, for the parser and the name matcher. A leaf: it imports
   nothing. */

/* A stem ending in `$` is the whole word (`rassura$` is not "rassurant"). Built once
   per stem. */
const wordStartRes = new Map<string, RegExp>();
export function wordStartRe(stem: string): RegExp {
  let re = wordStartRes.get(stem);
  if (!re) {
    const body = stem.endsWith('$') ? `${stem.slice(0, -1)}(?!\\p{L})` : stem;
    re = new RegExp(`(?<!\\p{L})${body}`, 'u');
    wordStartRes.set(stem, re);
  }
  return re;
}

/** Whether a word, letters only, opens with the stem. */
export function tokenHasStem(tok: string, stem: string): boolean {
  return wordStartRe(stem).test(tok);
}

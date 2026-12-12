/* The one Latin sentence boundary: sentence-ending punctuation (.!?) plus an
   optional closing quote or bracket, followed by whitespace. A leaf module with
   no imports, so no consumer gains an import edge. No `g` flag: a shared global
   regex keeps `lastIndex` state. Deliberately not widened (the wider variant
   over-split on ellipses, plan 298). */
export const SENTENCE_SPLIT_RE = /(?<=[.!?]["')\]]?)\s+/;

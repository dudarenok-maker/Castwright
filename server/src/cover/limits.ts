/* Leaf module (#4013): the cover size cap, importable by the parser layer
   without pulling in the cover store's lock graph. No imports. */

/** Largest cover image accepted from a provider or out of an EPUB. */
export const MAX_COVER_BYTES = 5 * 1024 * 1024;

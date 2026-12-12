/* The builder lives next to the parser (mobi-library-patch.ts probes the
   library with it); tests keep importing it from here. */
export { buildMinimalMobi } from '../parsers/minimal-mobi.js';

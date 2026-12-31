/* #7030 -- the ONE list of manuscript types, for the parser, the routes that store a
   manuscript and the library scan. A leaf: it imports nothing. */

type Format = 'markdown' | 'plaintext' | 'pdf' | 'epub' | 'mobi';

export const EXT_TO_FORMAT = {
  md: 'markdown',
  markdown: 'markdown',
  txt: 'plaintext',
  text: 'plaintext',
  pdf: 'pdf',
  epub: 'epub',
  mobi: 'mobi',
  azw3: 'mobi',
} as const satisfies Record<string, Format>;

type Ext = keyof typeof EXT_TO_FORMAT;

const EXT_BY_FORMAT: Record<Format, Ext> = {
  markdown: 'md',
  plaintext: 'txt',
  epub: 'epub',
  pdf: 'pdf',
  mobi: 'mobi',
};

/** The name a manuscript is stored under. MOBI and AZW3 are one format, but the reader
    is picked by the name (parsers/mobi.ts), so `.azw3` is kept. */
export function storedManuscriptName(
  format: Format,
  originalFileName?: string | null,
): `manuscript.${Ext}` {
  const azw3 = format === 'mobi' && originalFileName?.toLowerCase().endsWith('.azw3');
  return `manuscript.${azw3 ? 'azw3' : EXT_BY_FORMAT[format]}`;
}

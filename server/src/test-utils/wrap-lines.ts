/** `text` with every paragraph hard-wrapped, the column taken from `widths` in turn and
    `between` separating the paragraphs. Markdown headings stay on one line. */
export function wrapLines(text: string, widths = [72], between = '\n\n'): string {
  let n = 0;
  return text
    .split(/\n\s*\n/)
    .map((para) => {
      if (para.startsWith('#')) return para;
      const lines: string[] = [];
      let line = '';
      for (const word of para.split(/\s+/)) {
        if (line && `${line} ${word}`.length > widths[n % widths.length]) {
          lines.push(line);
          line = word;
          n++;
        } else line = line ? `${line} ${word}` : word;
      }
      return [...lines, line].join('\n');
    })
    .join(between);
}

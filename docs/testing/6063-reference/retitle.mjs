// Append a standard PDF incremental update that replaces outline item titles. No dependency.
import { readFileSync, writeFileSync } from 'node:fs';
export function retitleOutline(buf, map) {
  const src = buf.toString('latin1');
  const prev = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(src)[1]);
  const trailer = /trailer\s*<<([\s\S]*?)>>\s*startxref\s+\d+\s+%%EOF\s*$/.exec(src)[1];
  let out = src.endsWith('\n') ? src : src + '\n';
  const at = [];
  for (const m of src.matchAll(/(?:^|\n)(\d+) 0 obj\s*<<((?:(?!endobj)[\s\S])*?)>>\s*endobj/g)) {
    const t = /\/Title \(((?:\\.|[^\\)])*)\)/.exec(m[2]);
    if (!t || !/\/Dest|\/Parent/.test(m[2])) continue;
    const next = map(t[1]);
    if (next === t[1]) continue;
    at.push([Number(m[1]), out.length]);
    out += `${m[1]} 0 obj\n<<${m[2].replace(t[0], () => `/Title (${next})`)}>>\nendobj\n`;
  }
  const xref = out.length;
  out += 'xref\n' + at.map(([n, o]) => `${n} 1\n${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<<${trailer.replace(/\/Prev \d+/, '')}/Prev ${prev}>>\nstartxref\n${xref}\n%%EOF\n`;
  return { bytes: Buffer.from(out, 'latin1'), changed: at.length };
}
const [, , inp, outp] = process.argv; let k = 0;
const r = retitleOutline(readFileSync(inp), (t) => (/^\d+\. /.test(t) ? `${++k === 1 ? '' : k + '. '}${t}` : t));
writeFileSync(outp, r.bytes); console.log('retitled', r.changed);

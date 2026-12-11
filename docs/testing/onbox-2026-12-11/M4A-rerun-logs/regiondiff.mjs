// node regiondiff.mjs <a.m4a> <b.m4a> <b.segments.json>  -> per-segment RMS of (b-a) relative to RMS(a)
import { execFileSync } from 'node:child_process'; import fs from 'node:fs';
const [a, b, segf] = process.argv.slice(2);
const dec = f => { const buf = execFileSync('ffmpeg', ['-v','error','-i',f,'-f','s16le','-ac','1','-ar','24000','-'], { maxBuffer: 1<<30 }); return new Int16Array(buf.buffer, buf.byteOffset, buf.length/2); };
const A = dec(a), B = dec(b); const segs = JSON.parse(fs.readFileSync(segf,'utf8')).segments;
console.log(`samples A=${A.length} (${(A.length/24000).toFixed(3)} s) B=${B.length} (${(B.length/24000).toFixed(3)} s)`);
console.log('idx\tchar\tstart-end\trelDiff');
for (let i=0;i<segs.length;i++){ const s=segs[i]; const i0=Math.round(s.startSec*24000), i1=Math.min(Math.round(s.endSec*24000),A.length,B.length); let e=0,d=0; for(let k=i0;k<i1;k++){e+=A[k]*A[k]; const x=B[k]-A[k]; d+=x*x;} console.log(`${i}\t${s.characterId}\t${s.startSec.toFixed(2)}-${s.endSec.toFixed(2)}\t${(Math.sqrt(d/Math.max(e,1))).toFixed(3)}`); }

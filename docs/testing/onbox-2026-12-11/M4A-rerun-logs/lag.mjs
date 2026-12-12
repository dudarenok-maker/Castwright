// node lag.mjs <a> <b> <t1,t2,...>  best lag of b vs a (samples @24k) on 1 s windows, then relDiff after alignment
import { execFileSync } from 'node:child_process';
const [a,b,ts] = process.argv.slice(2);
const dec = f => { const buf = execFileSync('ffmpeg', ['-v','error','-i',f,'-f','s16le','-ac','1','-ar','24000','-'], { maxBuffer: 1<<30 }); return new Int16Array(buf.buffer, buf.byteOffset, buf.length/2); };
const A=dec(a), B=dec(b);
for (const t of ts.split(',').map(Number)) { const i0=Math.round(t*24000), n=24000; let best=-Infinity, bl=0;
  for (let L=-12000; L<=12000; L+=1){ let s=0; for(let k=0;k<n;k+=4){ const j=i0+k+L; if(j<0||j>=B.length) continue; s+=A[i0+k]*B[j]; } if(s>best){best=s;bl=L;} }
  let e=0,d=0; for(let k=0;k<n;k++){ const x=B[i0+k+bl]-A[i0+k]; e+=A[i0+k]**2; d+=x*x; }
  console.log(`t=${t}s lag=${bl} samples (${(bl/24).toFixed(2)} ms) relDiffAligned=${Math.sqrt(d/e).toFixed(3)}`); }

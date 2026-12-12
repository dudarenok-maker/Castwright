// node segcmp.mjs <before.segments.json> <after.segments.json>
import fs from 'node:fs';
const [a,b]=process.argv.slice(2).map(f=>JSON.parse(fs.readFileSync(f,'utf8')));
const A=a.segments,B=b.segments; let changed=[],other=0,maxOtherLenDelta=0,zero=0,overlap=0;
for(let i=0;i<B.length;i++){const x=A[i],y=B[i];const dl=(y.endSec-y.startSec)-(x.endSec-x.startSec);if(!(y.endSec>y.startSec))zero++;if(i&&y.startSec<B[i-1].endSec-1e-6)overlap++;
 if(Math.abs(dl)>0.005) changed.push(`${i} ${y.characterId} ${x.startSec.toFixed(2)}-${x.endSec.toFixed(2)} (${(x.endSec-x.startSec).toFixed(2)}s) -> ${y.startSec.toFixed(2)}-${y.endSec.toFixed(2)} (${(y.endSec-y.startSec).toFixed(2)}s) d=${dl.toFixed(2)}`); else {other++;maxOtherLenDelta=Math.max(maxOtherLenDelta,Math.abs(dl));}}
const distinctStarts=new Set(B.map(s=>s.startSec)).size;
console.log(`before durationSec=${a.durationSec.toFixed(3)} n=${A.length} | after durationSec=${b.durationSec.toFixed(3)} n=${B.length} | delta=${(b.durationSec-a.durationSec).toFixed(3)} s`);
console.log(`after: zero-length segments=${zero}, overlaps=${overlap}, distinct startSec=${distinctStarts}/${B.length}, last=${B.at(-1).startSec.toFixed(2)}-${B.at(-1).endSec.toFixed(2)}`);
console.log(`segments whose length changed: ${changed.length}; unchanged-length segments: ${other} (max |len delta| ${maxOtherLenDelta.toFixed(3)} s)`);
console.log(changed.join('\n'));

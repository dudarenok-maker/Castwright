// usage: node sse.mjs <url> <jsonBody> <outFile>
import fs from 'node:fs';
const [url, body, out] = process.argv.slice(2);
const f = fs.createWriteStream(out);
const t0 = Date.now();
const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body });
f.write(`# ${new Date().toISOString()} POST ${url} ${body} -> HTTP ${res.status}\n`);
const dec = new TextDecoder();
for await (const chunk of res.body) {
  const s = dec.decode(chunk);
  f.write(s);
}
f.write(`\n# end ${new Date().toISOString()} (${((Date.now()-t0)/1000).toFixed(1)} s)\n`);
f.end();

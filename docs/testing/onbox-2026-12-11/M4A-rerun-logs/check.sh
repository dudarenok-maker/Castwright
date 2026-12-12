# usage: check.sh <slug-prefix e.g. 03-chapter-one-the-knock> <label>
A="/c/Claude/Projects/castwright-workspace-m4a-rerun/books/Castwright/Standalones/The Coalfall Commission/audio"
f="$A/$1.m4a"
echo "== $2 $(date +%H:%M:%S) $1"
ls -la "$A" | awk 'NR>3{print "  ", $5, $9}'
echo "  md5 $(md5sum "$f" | cut -d' ' -f1)  bytes $(stat -c%s "$f")"
echo "  ffprobe duration $(ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "$f")"
E=$(ffmpeg -hide_banner -v error -i "$f" -f null - 2>&1); echo "  file-decode 'ffmpeg -v error -i <f> -f null -' lines=$(printf '%s' "$E" | grep -c .) first='$(printf '%s' "$E" | head -2 | tr '\n' '|')'"
P=$(cat "$f" | ffmpeg -hide_banner -v error -i pipe:0 -f s16le -ac 1 -ar 24000 pipe:1 2>/dev/null | wc -c); echo "  pipe-decode pcm_bytes=$P sec=$(node -e "console.log(($P/48000).toFixed(3))")"
node -e "const s=require(process.argv[1]);const g=s.segments;const z=g.filter(x=>!(x.endSec>x.startSec)).length;let mono=1;for(let i=1;i<g.length;i++)if(g[i].startSec<g[i-1].endSec-1e-6)mono=0;console.log('  segments.json durationSec',s.durationSec,'n',g.length,'zeroLen',z,'monotonic',!!mono,'first',g[0].startSec+'-'+g[0].endSec,'last',g.at(-1).startSec+'-'+g.at(-1).endSec,'takeId',s.takeId)" "$A/$1.segments.json"

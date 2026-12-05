/* Offline replay of the compact stage-2 rebuild over stored full-text replies
   (#2366, plan 298 task 2). No model call. Opens the handoff files for reading
   only; the one file it writes is --out.

     npx tsx server/scripts/stage2-compact-replay.ts --handoff <dir> [--words 4] [--out <file>]

   How to read the result: docs/testing/2366-stage2-compact-replay.md */
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  formatReplayReport,
  readHandoffCalls,
  replayCalls,
} from '../src/analyzer/stage2-compact-replay.js';

const USAGE = 'usage: stage2-compact-replay.ts --handoff <dir> [--words 4] [--out <file>]';

const { values } = parseArgs({
  options: {
    handoff: { type: 'string' },
    words: { type: 'string', default: '4' },
    out: { type: 'string' },
  },
});

const anchorWords = Number(values.words);
if (!values.handoff || !Number.isInteger(anchorWords) || anchorWords < 1) {
  console.error(USAGE);
  process.exit(1);
}

const markdown = formatReplayReport(
  replayCalls(await readHandoffCalls(values.handoff), anchorWords),
);
if (values.out) await writeFile(values.out, markdown, 'utf8');
else process.stdout.write(markdown);

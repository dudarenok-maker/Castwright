/* Go-bar aggregation and run proof for the stage-2 numbered-units shadow runs
   (#2366, plan 298 task 12). No model call. Reads files; it writes only the two
   keys, in the first `--shadow` directory, when there is something to read: bar 5's
   `lost-speakers-key.json` and `differing-units-key.json`. Do not open a key before
   its cases are read. Each run draws a new bar 5 order and rewrites that key, so
   keep the report that goes with it; the differing units repeat from run to run.

     npx tsx server/scripts/stage2-units-aggregate.ts --shadow <dir> [--shadow <dir> ...]
     npx tsx server/scripts/stage2-units-aggregate.ts --check-calls <inboxDir> --chapters <ids> --run-start <iso> [--mode shadow|compact] */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  aggregateShadowRecords,
  blindLostSpeakers,
  checkRunCalls,
  formatAggregateReport,
  formatRunCallsReport,
  parseAggregateArgs,
  pickDifferingUnits,
  readShadowRecords,
} from '../src/analyzer/stage2-units-aggregate.js';

const USAGE =
  'usage: stage2-units-aggregate.ts --shadow <dir> [--shadow <dir> ...] | --check-calls <inboxDir> --chapters <ids> --run-start <iso> [--mode shadow|compact]';

function fail(): never {
  console.error(USAGE);
  process.exit(1);
}

const values = parseAggregateArgs(process.argv.slice(2));

if (values.shadow?.length && !values['check-calls']) {
  const { records, files, invalid, duplicates } = readShadowRecords(values.shadow);
  const aggregate = aggregateShadowRecords(records, files);
  const lost = blindLostSpeakers(aggregate.lostSpeakers);
  const keyPath = join(values.shadow[0], 'lost-speakers-key.json');
  if (lost.key.length > 0) writeFileSync(keyPath, `${JSON.stringify(lost.key, null, 2)}\n`, 'utf8');
  const picked = pickDifferingUnits(aggregate.speechDiffs);
  const diffKeyPath = join(values.shadow[0], 'differing-units-key.json');
  if (picked.key.length > 0) {
    writeFileSync(diffKeyPath, `${JSON.stringify(picked.key, null, 2)}\n`, 'utf8');
  }
  process.stdout.write(
    formatAggregateReport(aggregate, invalid, duplicates, lost, keyPath, diffKeyPath),
  );
} else if (values['check-calls'] && !values.shadow?.length) {
  const ids = (values.chapters ?? '').split(',').map((s) => Number(s.trim()));
  const runStart = new Date(values['run-start'] ?? '');
  if (
    ids.length === 0 ||
    ids.some((n) => !Number.isInteger(n) || n < 0) ||
    Number.isNaN(runStart.getTime()) ||
    (values.mode !== 'full' && values.mode !== 'shadow' && values.mode !== 'compact')
  ) {
    fail();
  }
  const report = checkRunCalls(values['check-calls'], runStart, ids, values.mode);
  process.stdout.write(formatRunCallsReport(report));
  if (!report.pass) process.exit(1);
} else {
  fail();
}

/* Go-bar aggregation and run proof for the stage-2 numbered-units shadow runs
   (#2366, plan 298 task 12). No model call. Reads files; the one file it writes is
   bar 5's `lost-speakers-key.json`, in the first `--shadow` directory, when there is
   a case to read. Do not open it before the cases are read; each run draws a new
   order and rewrites it, so keep the report that goes with it.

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
  process.stdout.write(formatAggregateReport(aggregate, invalid, duplicates, lost, keyPath));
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

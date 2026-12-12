/* Go-bar aggregation and run proof for the stage-2 numbered-units shadow runs
   (#2366, plan 298 task 12). No model call; reads files only.

     npx tsx server/scripts/stage2-units-aggregate.ts --shadow <dir> [--shadow <dir> ...]
     npx tsx server/scripts/stage2-units-aggregate.ts --check-calls <inboxDir> --chapters <ids> --run-start <iso> [--mode shadow] */
import { parseArgs } from 'node:util';
import {
  aggregateShadowRecords,
  checkRunCalls,
  formatAggregateReport,
  formatRunCallsReport,
  readShadowRecords,
} from '../src/analyzer/stage2-units-aggregate.js';

const USAGE =
  'usage: stage2-units-aggregate.ts --shadow <dir> [--shadow <dir> ...] | --check-calls <inboxDir> --chapters <ids> --run-start <iso> [--mode shadow]';

function fail(): never {
  console.error(USAGE);
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    shadow: { type: 'string', multiple: true },
    'check-calls': { type: 'string' },
    chapters: { type: 'string' },
    'run-start': { type: 'string' },
    mode: { type: 'string', default: 'full' },
  },
});

if (values.shadow?.length && !values['check-calls']) {
  const { records, files, invalid } = readShadowRecords(values.shadow);
  process.stdout.write(formatAggregateReport(aggregateShadowRecords(records, files), invalid));
} else if (values['check-calls'] && !values.shadow?.length) {
  const ids = (values.chapters ?? '').split(',').map((s) => Number(s.trim()));
  const runStart = new Date(values['run-start'] ?? '');
  if (
    ids.length === 0 ||
    ids.some((n) => !Number.isInteger(n) || n < 0) ||
    Number.isNaN(runStart.getTime()) ||
    (values.mode !== 'full' && values.mode !== 'shadow')
  ) {
    fail();
  }
  const report = checkRunCalls(values['check-calls'], runStart, ids, values.mode);
  process.stdout.write(formatRunCallsReport(report));
  if (!report.pass) process.exit(1);
} else {
  fail();
}

/* Offline replay of the compact rebuild (#2366, plan 298 task 2).

   Takes the full-text stage-2 replies a server already left in its handoff
   directory, derives the compact reply each one would have been (`toCompact`),
   rebuilds it against the body the model was given, and counts what each rule
   rejects. No model call. The only I/O is `readHandoffCalls`, which reads. */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stage2Schema } from '../handoff/schemas.js';
import { parseAndValidate } from './runner/parse.js';
import { rehydrateCompactStage2, toCompact, type CompactRejectReason } from './stage2-compact.js';

/** V1 to V8, in rule order. */
export const REJECT_RULES: ReadonlyArray<readonly [string, CompactRejectReason]> = [
  ['V1', 'empty-anchor'],
  ['V2', 'anchor-not-found'],
  ['V3', 'anchor-mid-word'],
  ['V4', 'anchor-ambiguous'],
  ['V5', 'leading-gap'],
  ['V6', 'segment-spans-lines'],
  ['V7', 'end-missing'],
  ['V8', 'too-few-segments'],
];

const EXAMPLES_PER_RULE = 5;
const EXCERPT_CHARS = 200;

/* The full-text stage-2 reply names only (`handoff/protocol.ts`): not the cast,
   emotion or escalation passes, and not the `.errors.json` beside a reply. */
const REPLY_NAME = /^(.+)-stage2-ch(\d+)(?:-c\d+)?\.json$/;

/* The heading that opens the body in each of the two stage-2 prompt builders. */
const BODY_HEADING = /^## (?:Chapter \d+ — |Section to attribute \().*\r?\n\r?\n/gm;

/** One stored call. `prompt` is null when the inbox holds no file for the reply. */
export interface HandoffCall {
  name: string;
  manuscriptId: string;
  chapterId: number;
  prompt: string | null;
  reply: string;
}

/** The body the model was given: everything after the prompt's last body
    heading, without the newline the builder appends. */
export function extractPromptBody(prompt: string): string | null {
  const heading = [...prompt.matchAll(BODY_HEADING)].at(-1);
  if (!heading) return null;
  return prompt.slice(heading.index + heading[0].length).replace(/\r?\n$/, '');
}

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

/** Pair each full-text stage-2 reply in `<dir>/outbox` with its prompt in
    `<dir>/inbox`. Reads only. A directory with no `outbox` throws. */
export async function readHandoffCalls(dir: string): Promise<HandoffCall[]> {
  const names = (await readdir(join(dir, 'outbox'))).sort((a, b) =>
    a.localeCompare(b, 'en', { numeric: true }),
  );
  const calls: HandoffCall[] = [];
  for (const file of names) {
    const match = REPLY_NAME.exec(file);
    if (!match) continue;
    const name = file.slice(0, -'.json'.length);
    const prompt = await readFile(join(dir, 'inbox', `${name}.md`), 'utf8').catch((err) => {
      if (isMissing(err)) return null;
      throw err;
    });
    calls.push({
      name,
      manuscriptId: match[1],
      chapterId: Number(match[2]),
      prompt,
      reply: await readFile(join(dir, 'outbox', file), 'utf8'),
    });
  }
  return calls;
}

export interface Tally {
  replayed: number;
  skipped: number;
  accepted: number;
  rejected: Record<CompactRejectReason, number>;
}

export interface TallySet {
  manuscripts: Map<string, Tally>;
  total: Tally;
}

export interface RejectExample {
  name: string;
  reason: CompactRejectReason;
  detail: string;
  excerpt: string;
}

export interface ReplayReport {
  anchorWords: number;
  /** Both repairs on: the figures the gate reads. */
  main: TallySet;
  noTagSkipping: TallySet;
  noBoundaryRule: TallySet;
  /** Calls accepted with and without the boundary rule whose sentences differ.
      The rule only moves a boundary over non-words, so it cannot change which
      calls are rejected; this is where its effect shows. */
  boundaryRuleChangedCalls: number;
  skippedUnparseable: number;
  skippedNoPrompt: number;
  examples: RejectExample[];
}

const emptyTally = (): Tally => ({
  replayed: 0,
  skipped: 0,
  accepted: 0,
  rejected: Object.fromEntries(REJECT_RULES.map(([, reason]) => [reason, 0])) as Tally['rejected'],
});

const emptyTallySet = (): TallySet => ({ manuscripts: new Map(), total: emptyTally() });

/** Count one call against its manuscript and against the total. */
function count(
  set: TallySet,
  manuscriptId: string,
  outcome: 'skipped' | 'accepted' | CompactRejectReason,
) {
  let own = set.manuscripts.get(manuscriptId);
  if (!own) set.manuscripts.set(manuscriptId, (own = emptyTally()));
  for (const tally of [own, set.total]) {
    if (outcome === 'skipped') {
      tally.skipped += 1;
      continue;
    }
    tally.replayed += 1;
    if (outcome === 'accepted') tally.accepted += 1;
    else tally.rejected[outcome] += 1;
  }
}

/** Up to 200 characters of `body` centred on `at`. */
function excerptAround(body: string, at: number): string {
  const from = Math.max(0, Math.min(at - EXCERPT_CHARS / 2, body.length - EXCERPT_CHARS));
  return body.slice(from, from + EXCERPT_CHARS);
}

export function replayCalls(calls: readonly HandoffCall[], anchorWords: number): ReplayReport {
  const report: ReplayReport = {
    anchorWords,
    main: emptyTallySet(),
    noTagSkipping: emptyTallySet(),
    noBoundaryRule: emptyTallySet(),
    boundaryRuleChangedCalls: 0,
    skippedUnparseable: 0,
    skippedNoPrompt: 0,
    examples: [],
  };
  const sets = [report.main, report.noTagSkipping, report.noBoundaryRule];

  for (const call of calls) {
    const body = call.prompt === null ? null : extractPromptBody(call.prompt);
    /* The server's own tolerant parse, so a fenced or repaired reply it accepted
       is replayed rather than skipped. */
    const parsed = parseAndValidate(call.reply, stage2Schema);
    if (body === null || !parsed.ok) {
      if (body === null) report.skippedNoPrompt += 1;
      else report.skippedUnparseable += 1;
      for (const set of sets) count(set, call.manuscriptId, 'skipped');
      continue;
    }

    const compact = toCompact(parsed.value, anchorWords);
    const main = rehydrateCompactStage2(body, call.chapterId, compact);
    const noTags = rehydrateCompactStage2(body, call.chapterId, compact, { skipTags: false });
    const noBoundary = rehydrateCompactStage2(body, call.chapterId, compact, {
      boundaryRule: false,
    });
    count(report.main, call.manuscriptId, main.ok ? 'accepted' : main.reason);
    count(report.noTagSkipping, call.manuscriptId, noTags.ok ? 'accepted' : noTags.reason);
    count(report.noBoundaryRule, call.manuscriptId, noBoundary.ok ? 'accepted' : noBoundary.reason);
    if (main.ok && noBoundary.ok) {
      if (JSON.stringify(main.sentences) !== JSON.stringify(noBoundary.sentences)) {
        report.boundaryRuleChangedCalls += 1;
      }
    }
    if (!main.ok) {
      const seen = report.examples.filter((e) => e.reason === main.reason).length;
      if (seen < EXAMPLES_PER_RULE) {
        report.examples.push({
          name: call.name,
          reason: main.reason,
          detail: main.detail.slice(0, EXCERPT_CHARS),
          excerpt: excerptAround(body, main.at),
        });
      }
    }
  }
  return report;
}

/* Rates are of the calls replayed: a skipped call is neither accepted nor rejected. */
const share = (n: number, of: number) => (n === 0 ? '0' : `${n} (${((100 * n) / of).toFixed(1)}%)`);

function table(set: TallySet): string {
  const row = (label: string, t: Tally) =>
    `| ${[
      label,
      t.replayed,
      t.skipped,
      t.accepted,
      share(t.replayed - t.accepted, t.replayed),
      ...REJECT_RULES.map(([, reason]) => share(t.rejected[reason], t.replayed)),
    ].join(' | ')} |`;
  const head = [
    'Manuscript',
    'Replayed',
    'Skipped',
    'Accepted',
    'Rejected',
    ...REJECT_RULES.map(([rule, reason]) => `${rule} ${reason}`),
  ];
  return [
    `| ${head.join(' | ')} |`,
    `|${head.map(() => '---').join('|')}|`,
    ...[...set.manuscripts].map(([id, tally]) => row(id, tally)),
    row('**Total**', set.total),
  ].join('\n');
}

export function formatReplayReport(report: ReplayReport): string {
  const examples = REJECT_RULES.flatMap(([rule, reason]) => {
    const own = report.examples.filter((e) => e.reason === reason);
    if (own.length === 0) return [];
    return [
      `### ${rule} ${reason}`,
      ...own.map(
        (e) =>
          `\`${e.name}\`\n\n    detail: ${JSON.stringify(e.detail)}\n    around: ${JSON.stringify(e.excerpt)}`,
      ),
    ];
  });
  return `${[
    '# Stage-2 compact rebuild: offline replay',
    `Anchor length: ${report.anchorWords} words. Skipped: ${report.skippedUnparseable} reply not parseable as full-text stage 2, ${report.skippedNoPrompt} no matching prompt.`,
    '## Both repairs on (the gate reads this table)',
    table(report.main),
    '## Tag-skipping off',
    table(report.noTagSkipping),
    '## Boundary rule off',
    table(report.noBoundaryRule),
    `Calls accepted both ways whose rebuilt sentences differ without the boundary rule: ${report.boundaryRuleChangedCalls}.`,
    '## First rejects of each rule (book text: do not commit this section)',
    ...(examples.length > 0 ? examples : ['None.']),
  ].join('\n\n')}\n`;
}

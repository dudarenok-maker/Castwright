/* Plan 298 task 2 (#2366): the offline replay of the compact rebuild. Prompts
   come from the real builders and bodies from the real parser. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { stage2Schema, type Stage1Output, type Stage2Output } from '../handoff/schemas.js';
import { parseText } from '../parsers/text.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { buildStage2ChapterInbox, buildStage2ChunkInbox } from '../routes/analysis.js';
import {
  extractPromptBody,
  formatReplayReport,
  readHandoffCalls,
  replayCalls,
} from './stage2-compact-replay.js';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

const coalfall = parseText(read('../__fixtures__/the-coalfall-commission.md'), {
  format: 'markdown',
  extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
}).chapters.find((c) => c.title.startsWith('Chapter One'))!;
const chapter = { id: 1, title: coalfall.title, body: coalfall.body };

const coalfallFull = stage2Schema.parse(
  JSON.parse(read('./__fixtures__/stage2-compact/coalfall-ch1.full.json')),
);

const stage1 = {
  characters: [...new Set(coalfallFull.sentences.map((s) => s.characterId))].map((id) => ({
    id,
    name: id,
    role: 'Character',
  })),
} as unknown as Stage1Output;

const chapterPrompt = (body: string) =>
  buildStage2ChapterInbox('m', 'Title', stage1, { ...chapter, body }, null);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stage2-compact-replay-'));
  mkdirSync(join(dir, 'inbox'));
  mkdirSync(join(dir, 'outbox'));
});

afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

function store(name: string, prompt: string | null, reply: string) {
  if (prompt !== null) writeFileSync(join(dir, 'inbox', `${name}.md`), prompt, 'utf8');
  writeFileSync(join(dir, 'outbox', `${name}.json`), reply, 'utf8');
}

const replay = async () => replayCalls(await readHandoffCalls(dir), 4);

const damaged = (): Stage2Output => ({
  sentences: coalfallFull.sentences.map((s, i) =>
    i === 3 ? { ...s, text: 'Words this chapter never held anywhere.' } : s,
  ),
});

describe('extractPromptBody', () => {
  it('returns the body the chapter builder was given', () => {
    expect(extractPromptBody(chapterPrompt(chapter.body))).toBe(chapter.body);
  });

  it('returns the section the chunk builder was given, past a heading in the context', () => {
    const section = chapter.body.split('\n\n').slice(2, 5).join('\n\n');
    const prompt = buildStage2ChunkInbox(
      'm',
      'Title',
      stage1,
      chapter,
      section,
      '## Chapter 1 — a line of the previous section\n\nIt ended here.',
      null,
      'narrator',
    );
    expect(extractPromptBody(prompt)).toBe(section);
  });

  it('returns null for a prompt with no body heading', () => {
    expect(extractPromptBody('# Stage 1\n\n## Manuscript\n\ntext\n')).toBeNull();
  });
});

describe('replay over a handoff directory', () => {
  it('accepts the Coalfall chapter: 1 call, 0 skipped, 0 rejected', async () => {
    store('mns_a-stage2-ch1', chapterPrompt(chapter.body), JSON.stringify(coalfallFull));
    const report = await replay();
    expect(report.main.total).toMatchObject({ replayed: 1, skipped: 0, accepted: 1 });
    expect(Object.values(report.main.total.rejected).filter((n) => n > 0)).toEqual([]);
    expect(formatReplayReport(report)).toContain('| mns_a | 1 | 0 | 1 | 0 |');
  });

  it('reports the rule a damaged reply breaks, with the body around it', async () => {
    store('mns_a-stage2-ch1', chapterPrompt(chapter.body), JSON.stringify(damaged()));
    const report = await replay();
    expect(report.main.total).toMatchObject({ replayed: 1, skipped: 0, accepted: 0 });
    expect(report.main.total.rejected['anchor-not-found']).toBe(1);
    expect(report.examples).toHaveLength(1);
    expect(report.examples[0].excerpt).toHaveLength(200);
    expect(report.examples[0].excerpt).toContain(coalfallFull.sentences[2].text.slice(-12));
    const markdown = formatReplayReport(report);
    expect(markdown).toContain('| mns_a | 1 | 0 | 0 | 1 (100.0%) | 0 | 1 (100.0%) |');
    expect(markdown).toContain('### V2 anchor-not-found');
  });

  it('skips a reply that is not JSON, and does not count it as rejected', async () => {
    store('mns_a-stage2-ch1', chapterPrompt(chapter.body), 'I could not do that.');
    const report = await replay();
    expect(report.main.total).toMatchObject({ replayed: 0, skipped: 1, accepted: 0 });
    expect(Object.values(report.main.total.rejected).filter((n) => n > 0)).toEqual([]);
    expect(report.skippedUnparseable).toBe(1);
  });

  it('skips a reply with no prompt, and replays a fenced one', async () => {
    store('mns_a-stage2-ch1', null, JSON.stringify(coalfallFull));
    store(
      'mns_b-stage2-ch1-c2',
      chapterPrompt(chapter.body),
      `\`\`\`json\n${JSON.stringify(coalfallFull)}\n\`\`\``,
    );
    const report = await replay();
    expect(report.main.total).toMatchObject({ replayed: 1, skipped: 1, accepted: 1 });
    expect(report.main.manuscripts.get('mns_a')).toMatchObject({ replayed: 0, skipped: 1 });
    expect(report.main.manuscripts.get('mns_b')).toMatchObject({ replayed: 1, accepted: 1 });
    expect(report.skippedNoPrompt).toBe(1);
  });

  it('ignores the other passes and the files beside a reply', async () => {
    for (const name of [
      'mns_a-stage1-ch1',
      'mns_a-stageemotion-ch1',
      'mns_a-stage2-ch1.errors',
      'mns_a-stageescalation-ch1-w1',
    ]) {
      store(name, null, '{}');
    }
    expect(await readHandoffCalls(dir)).toEqual([]);
  });

  it('keeps at most five examples of a rule', async () => {
    for (let i = 1; i <= 7; i++) {
      store(`mns_a-stage2-ch${i}`, chapterPrompt(chapter.body), JSON.stringify(damaged()));
    }
    const report = await replay();
    expect(report.main.total.rejected['anchor-not-found']).toBe(7);
    expect(report.examples.map((e) => e.name)).toEqual(
      [1, 2, 3, 4, 5].map((i) => `mns_a-stage2-ch${i}`),
    );
  });

  it('tallies the run with tag-skipping off beside the main one', async () => {
    store('mns_a-stage2-ch1', chapterPrompt(chapter.body), JSON.stringify(coalfallFull));
    const report = await replay();
    expect(report.noTagSkipping.total).toMatchObject({ replayed: 1, accepted: 0 });
    expect(report.noTagSkipping.total.rejected['anchor-not-found']).toBe(1);
    expect(report.noBoundaryRule.total).toMatchObject({ replayed: 1, accepted: 1 });
  });

  it('shows the boundary rule in the changed-sentences count, not in the rejects', async () => {
    const body = 'Он ждал долго.\n\n— Идём, — сказала она тихо и ровно.';
    const dashless: Stage2Output = {
      sentences: [
        { id: 1, chapterId: 1, characterId: 'narrator', text: 'Он ждал долго.' },
        { id: 2, chapterId: 1, characterId: 'a', text: 'Идём,' },
        { id: 3, chapterId: 1, characterId: 'narrator', text: 'сказала она тихо и ровно.' },
      ],
    };
    store('mns_a-stage2-ch1', chapterPrompt(body), JSON.stringify(dashless));
    const report = await replay();
    expect(report.noBoundaryRule.total).toEqual(report.main.total);
    expect(report.main.total.accepted).toBe(1);
    expect(report.boundaryRuleChangedCalls).toBe(1);
  });

  it('writes nothing into the handoff directory', async () => {
    store('mns_a-stage2-ch1', chapterPrompt(chapter.body), JSON.stringify(damaged()));
    formatReplayReport(await replay());
    expect(readdirSync(dir, { recursive: true }).length).toBe(4);
  });
});

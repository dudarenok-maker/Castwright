/* #2366 (plan 298 task 5) — the disk-only stage-2 units skill. */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stage2UnitsSchema } from '../../handoff/schemas.js';

const SKILLS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../skills');
const read = (name: string): string => readFileSync(join(SKILLS_DIR, name), 'utf8');
const full = read('audiobook-sentence-attribution.md');
const units = read('audiobook-sentence-attribution-units.md');

/** The `## <title>` section of a skill, heading included, up to the next one. */
function section(skill: string, title: string): string {
  const found = skill.split(/^(?=## )/m).find((part) => part.split(/\r?\n/)[0] === `## ${title}`);
  if (!found) throw new Error(`no "## ${title}" section`);
  return found;
}

const beforeLastBullet = (text: string): string => text.slice(0, text.lastIndexOf('\n- '));

const produce = (): string => section(units, 'What to produce').replace(/\s+/g, ' ');

/** The lines of the one ```json block. */
function exampleLines(): string[] {
  const blocks = [...units.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)];
  expect(blocks).toHaveLength(1);
  return blocks[0][1].split(/\r?\n/);
}

describe('units skill — what it shares with the full-text skill', () => {
  it.each(['Attribution heuristics', 'Splitting dialogue from narrative tags'])(
    'keeps "%s" word for word',
    (title) => {
      expect(section(units, title)).toBe(section(full, title));
    },
  );

  it('keeps "Emotion delivery (fs-25)" except its last bullet, the tag rule', () => {
    const mine = section(units, 'Emotion delivery (fs-25)');
    const theirs = section(full, 'Emotion delivery (fs-25)');
    expect(beforeLastBullet(mine)).toBe(beforeLastBullet(theirs));
    expect(mine).not.toBe(theirs);
  });
});

describe('units skill — the reply it asks for', () => {
  it('shows an example on one minified line that parses under stage2UnitsSchema', () => {
    const lines = exampleLines();
    expect(lines).toHaveLength(1);
    const reply: unknown = JSON.parse(lines[0]);
    expect(lines[0]).toBe(JSON.stringify(reply));
    expect(stage2UnitsSchema.safeParse(reply).error).toBeUndefined();
  });

  it('numbers the example entries 1 to 5', () => {
    const reply = stage2UnitsSchema.parse(JSON.parse(exampleLines()[0]));
    expect(reply.u.map(([n]) => n)).toEqual([1, 2, 3, 4, 5]);
  });

  it('never asks for the sentence text or a chapter id', () => {
    expect(units).not.toContain('`text`');
    expect(units).not.toContain('"text"');
    expect(units).not.toContain('chapterId');
  });

  it.each([
    'one tuple per numbered line, in the same order',
    "`n`, is the line's number, exactly as shown",
    'on one line, minified, with no spaces or indentation',
    "Element 1, `w`, is a copy of the line's first word, skipping a leading `[tag]` and punctuation",
    'Every line has one',
    '`split.start` is the first three words of the second part, copied from inside that line',
  ])('says: %s', (sentence) => {
    expect(produce()).toContain(sentence);
  });

  it('says how a `[tag]` in a line maps to the emotion', () => {
    const rule = section(units, 'Emotion delivery (fs-25)').replace(/\s+/g, ' ');
    expect(rule).toContain('`[shouting]`→`angry`');
    expect(rule).toContain('`[excited]`→`excited`');
    expect(rule).toContain('`[whispers]`→`whisper`');
    expect(rule).toContain('`"e"`');
  });
});

describe('units skill — loading', () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    tmpDir = undefined;
    delete process.env.USER_SETTINGS_FILE;
    delete process.env.CASTWRIGHT_PROMPTS_DIR;
    vi.resetModules();
  });

  it('loads the file, also while the sentence attribution prompt is forked', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'cw-units-skill-test-'));
    process.env.USER_SETTINGS_FILE = join(tmpDir, 'user-settings.json');
    process.env.CASTWRIGHT_PROMPTS_DIR = join(tmpDir, 'prompts');
    const settings = await import('../../workspace/user-settings.js');
    settings._resetUserSettingsCache();
    vi.resetModules();
    const { loadSkill } = await import('./prompt.js');
    const { writeForkedPrompt } = await import('../../config/prompts.js');
    const { allKnobs } = await import('../../config/registry.js');

    expect(await loadSkill('per_chapter_stage2_units')).toBe(units);

    await writeForkedPrompt('prompt.sentenceAttribution', 'MY CUSTOM PROMPT');
    expect(await loadSkill('per_chapter_stage2')).toBe('MY CUSTOM PROMPT');
    expect(await loadSkill('per_chapter_stage2_units')).toBe(units);
    /* Disk-only: the units skill added no forkable prompt. */
    expect(
      allKnobs().filter((k) => k.default === 'skills/audiobook-sentence-attribution-units.md'),
    ).toEqual([]);
  });
});

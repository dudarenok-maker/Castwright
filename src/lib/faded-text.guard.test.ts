// @vitest-environment node
/* #5997 — faded text below WCAG AA (4.5:1) must not spread in the frontend.

   The owner decision (2026-12-17, superseding 2026-12-16): text never goes below
   `text-ink/60`. The muted-text colour tokens in src/styles.css do not change;
   `text-ink/30`-`/55` stay allowed only for icons, dividers/separators and pure
   decoration. The hierarchy is `/60` muted, `/70` secondary, full ink primary.
   https://github.com/dudarenok-maker/Castwright/issues/5997

   Owner ruling on the disabled/inactive exception (2026-12-17):
   https://github.com/dudarenok-maker/Castwright/issues/6027#issuecomment-7803259519
   Text on a disabled or aria-disabled control, and text dimmed with `opacity-*` to
   show a disabled or inactive state, may stay below `text-ink/60`. Every other
   faded text is held to `/60`. WCAG 1.4.3 exempts inactive components, but the
   exception is the owner's to grant and rests on that ruling alone.

   Contrast of `text-ink/NN` against --canvas (#fffdfb), --canvas-warm (#fcded7)
   and the dark-theme canvas (#14110f):

     class         canvas   canvas-warm   dark
     text-ink/50   3.60     3.42          4.81
     text-ink/55   4.24     3.99          5.58
     text-ink/60   5.04     4.68          6.43

   What is scanned: every .ts and .tsx file under src/, except names containing
   `.test.` or `.spec.` and everything in src/test/. Occurrences of
   `text-ink/30`, `/35`, `/40`, `/45`, `/50` and `/55` are counted per file,
   including behind a variant prefix (`hover:`, `placeholder:` and so on), and
   compared with the committed baseline, src/lib/faded-text-allowlist.json.
   The scan is textual, so a match in a comment counts too.
   Not scanned: src/styles.css, other colours and other opacity utilities.

   The classification rule, for every such occurrence (including ones behind
   `hover:`, `group-hover:`, `placeholder:`, `disabled:`, `sm:` and so on):
   1. Icon only. The element renders no text, only an icon or SVG (for example
      `<IconX className="w-4 h-4 text-ink/40" />`). Text-contrast rules do not
      apply. Keep it unchanged; it counts as kept.
   2. Disabled or inactive state, per the owner ruling above. The class sits on a
      disabled or aria-disabled control (including a `disabled:` variant), or on
      text whose state is signalled by `opacity-*` dimming. Keep it. Text that is
      merely secondary, unfocused or low-priority is not a disabled state: rule 4.
   3. Pure decoration. The element contains nothing but a separator or ornament
      glyph (`·`, `•`, `—`, `/`, `|`). Keep the class and add
      `aria-hidden="true"` to that element if it does not already have it. Never
      add `aria-hidden` to an element that contains a control or any word.
   4. Everything else is essential: labels, values, counts, timestamps, help and
      hint text, status and error text, empty-state messages, placeholders,
      captions, button and link text, and text that repeats something shown
      elsewhere. When in doubt, it is essential. Change the opacity to `/60` and
      keep any prefix: `text-ink/50` becomes `text-ink/60`,
      `placeholder:text-ink/40` becomes `placeholder:text-ink/60`,
      `hover:text-ink/55` becomes `hover:text-ink/60`.

   Updating the baseline: after editing a file, set its entry in
   src/lib/faded-text-allowlist.json to the number of matches this guard now
   finds there, and delete the entry when that number is 0. Keys stay sorted,
   2-space indent. Only raise an entry for an icon-only, disabled/inactive-state
   or pure-decoration use (rules 1-3).

   CI selection: on a diff touching only .tsx files, the `--changed`-scoped Ubuntu
   leg (verify.yml, frontend-tests) does not select this file, because it reads the
   sources with readFileSync and no import edge leads to it. The unscoped Windows
   `npm test` leg (windows-tests) runs it. This is why no forceRerunTriggers entry
   was added to vitest.config.ts. */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(LIB_DIR, '..');
const ROOT_DIR = join(SRC_DIR, '..');
const TEST_SUPPORT_DIR = join(SRC_DIR, 'test');
const ALLOWLIST_PATH = join(LIB_DIR, 'faded-text-allowlist.json');

const FADED_TEXT = /\btext-ink\/(?:30|35|40|45|50|55)\b/g;

function countFaded(source: string): number {
  return source.match(FADED_TEXT)?.length ?? 0;
}

/** One problem per file whose real count differs from its allowlist entry. */
function compareToAllowlist(
  actual: Record<string, number>,
  allowed: Record<string, number>,
): string[] {
  const problems: string[] = [];
  const files = [...new Set([...Object.keys(actual), ...Object.keys(allowed)])].sort();
  for (const file of files) {
    const found = actual[file] ?? 0;
    const permitted = allowed[file] ?? 0;
    if (found === 0 && file in allowed) {
      problems.push(
        `${file}: allowlist says ${permitted} but no matches remain (or the file is gone); remove the entry`,
      );
    } else if (found > permitted) {
      problems.push(
        `${file}: ${found} faded-text matches below AA, allowlist permits ${permitted}. ` +
          'Raise essential text to text-ink/60 (see the rule above); only raise the allowlist ' +
          'for an icon-only, disabled/inactive-state or pure-decoration use.',
      );
    } else if (found < permitted) {
      problems.push(
        `${file}: allowlist says ${permitted} but only ${found} remain; lower the entry to ${found}`,
      );
    }
  }
  return problems;
}

/** Matches per file (repo-relative posix path), files with none omitted. */
function scan(dir: string = SRC_DIR, out: Record<string, number> = {}): Record<string, number> {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (full !== TEST_SUPPORT_DIR) scan(full, out);
    } else if (/\.tsx?$/.test(name) && !/\.(?:test|spec)\./.test(name)) {
      const count = countFaded(readFileSync(full, 'utf8'));
      if (count > 0)
        out[
          relative(ROOT_DIR, full)
            .split(/[/\\]+/)
            .join('/')
        ] = count;
    }
  }
  return out;
}

const realTree = scan();
const totals = `${Object.values(realTree).reduce((sum, n) => sum + n, 0)} matches in ${
  Object.keys(realTree).length
} files`;

describe('faded-text guard', () => {
  it('counts faded classes, with or without a variant prefix, and nothing else', () => {
    const fixture =
      'text-ink/50 hover:text-ink/40 placeholder:text-ink/55 text-ink/60 text-ink/5 bg-ink/50';
    expect(countFaded(fixture)).toBe(3);
  });

  it('reports a file over its allowance and a file missing from the allowlist', () => {
    const problems = compareToAllowlist({ 'src/a.tsx': 3, 'src/new.tsx': 1 }, { 'src/a.tsx': 2 });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('src/a.tsx: 3 faded-text matches below AA, allowlist permits 2.');
    expect(problems[1]).toContain(
      'src/new.tsx: 1 faded-text matches below AA, allowlist permits 0.',
    );
  });

  it('reports a file under its allowance, naming the new number', () => {
    expect(compareToAllowlist({ 'src/a.tsx': 1 }, { 'src/a.tsx': 4 })).toEqual([
      'src/a.tsx: allowlist says 4 but only 1 remain; lower the entry to 1',
    ]);
  });

  it('reports a stale entry', () => {
    const problems = compareToAllowlist({}, { 'src/gone.tsx': 2 });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('src/gone.tsx');
    expect(problems[0]).toContain('remove the entry');
  });

  it(`matches the baseline on the real tree (${totals})`, () => {
    console.log(`faded-text guard: ${totals}`);
    const allowlist = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8')) as Record<string, number>;
    const problems = compareToAllowlist(realTree, allowlist);
    expect(problems, problems.join('\n')).toEqual([]);
  });
});

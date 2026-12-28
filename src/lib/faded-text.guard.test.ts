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
   `.test.` or `.spec.` and everything in src/test/. Two things are counted per file,
   including behind a variant prefix (`hover:`, `placeholder:`, `sm:` and so on), and
   compared with the committed baseline, src/lib/faded-text-allowlist.json:
   - every `text-<token>/<n>` with n below 60, however faint (`/25`, `/10`, `/5`), and
     bracketed values below 0.60 or 60% (`text-ink/[0.45]`, `text-cream/[45%]`). A
     bracketed value the guard cannot read as a number, or a v4 `(--var)` value
     (`text-ink/(--fade)`), counts as faded. The tokens are
     the theme text colours of src/styles.css: `ink`, `ink-soft`, `ink-mute`, `canvas`,
     `canvas-warm`, `canvas-mute`, `cream` (text on dark surfaces), `magenta`,
     `magenta-on-dark`, `purple-deep` and `peach-ink`. The cream and canvas floors
     were raised to /60 in #5997 (fb5725bf), so they are scanned too.
   - every `opacity-<n>` with n from 1 to 99, and bracketed values in the same range
     (`opacity-[0.4]`, `opacity-[85%]`), on any element. An opacity fade dims the
     element's text, so it is held to the same floor: full-ink text at opacity-60 lands
     on `/60`, anything fainter does not, and an opacity above 60 can compound with a
     text fade (`opacity-80 text-ink/60` is `/48`). Not counted: `opacity-0` and
     `opacity-100` (show/hide, no fade); an opacity above 60 behind a hover, focus or
     press variant (`hover:`, `focus:`, `focus-visible:`, `focus-within:`, `active:`,
     `group-` / `peer-` forms of those; `hover:opacity-90` is transient nuance); and
     `bg-opacity-*` / `text-opacity-*`. An opacity that is not a number (`opacity-[var(--x)]`,
     the v4 `opacity-(--fade)`) is counted.
     An opacity whose FINAL variant is exactly `disabled`, `aria-disabled`,
     `group-disabled` or `peer-disabled` (for example `disabled:opacity-50`,
     `hover:disabled:opacity-50`) is not counted: that is the owner's disabled-state
     ruling applied in the scan, so it needs no allowlist entry. Any other variant that
     merely contains the word (`not-disabled:`, `data-[disabled=false]:`, `disabled:hover:`)
     fades an enabled control and is counted.
     A conditional class that applies the same fade (`readOnly ? 'opacity-40' : ''`)
     is a bare `opacity-*`, so it is counted and allowlisted under rule 2.
   The scan is textual, so a match in a comment counts too.
   Not scanned: src/styles.css, and Tailwind palette colours that are not theme tokens
   (`text-red-600/50`, `text-amber-800/70`, `text-white/50`).

   The classification rule, for every such occurrence (including ones behind
   `hover:`, `group-hover:`, `placeholder:`, `disabled:`, `sm:` and so on):
   1. Icon only. The element renders no text, only an icon or SVG (for example
      `<IconX className="w-4 h-4 text-ink/40" />`). Text-contrast rules do not
      apply. Keep it unchanged; it counts as kept.
   2. Disabled or inactive state, per the owner ruling above. The class sits on a
      disabled or aria-disabled control (including a `disabled:` variant), or on
      text whose state is signalled by `opacity-*` dimming (read-only or busy
      controls, excluded or silent items, the source card of a drag). Keep it. Text that is
      merely secondary, unfocused or low-priority is not a disabled state: rule 4.
   3. Pure decoration. The element contains nothing but a separator or ornament
      glyph (`·`, `•`, `—`, `/`, `|`), or is an SVG pattern or gradient wash faded
      with `opacity-*`. Keep the class and add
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
   `npm test` leg (windows-frontend) runs it. This is why no forceRerunTriggers entry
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

/* `text-<token>/<n>` and `[<value>]` (0.45 or 45%), for the theme text tokens in src/styles.css
   (`--color-*`): ink, canvas and cream (text on dark surfaces), magenta, magenta-on-dark,
   purple-deep, peach-ink and their -soft/-mute/-warm variants. Tailwind palette colours
   (`text-red-600/50`, `text-white/50`) are not theme tokens and are not scanned.
   Anything that does not parse as a number (a `[…]` it cannot read, or a Tailwind v4
   `(--var)` shorthand) is counted: an arbitrary value this guard cannot read is not shown
   to be >= 0.60. */
const TEXT_TOKEN_FADE =
  /\btext-(?:ink(?:-soft|-mute)?|canvas(?:-warm|-mute)?|cream|magenta(?:-on-dark)?|purple-deep|peach-ink)\/(\[[^\]\s]*\]|\([^)\s]*\)|\d+(?:\.\d+)?)(?![\w.%[\]()/-])/g;
/* `opacity-<n>` / `opacity-[<value>]` / `opacity-(<var>)` with its variant prefix. `bg-opacity-*`
   and `text-opacity-*` are not matched (the lookbehind rejects a preceding `-`). */
const OPACITY_FADE =
  /(?<![\w-])((?:[\w\-[\]=.]+:)*)opacity-(\[[^\]\s]*\]|\([^)\s]*\)|\d+(?:\.\d+)?)(?![\w.%[\]()/-])/g;
const FLOOR_PERCENT = 60;
/* The only final variants that mark a disabled or inactive control (the owner ruling). A
   variant that merely contains the word (`not-disabled:`, `data-[disabled=false]:`) fades an
   enabled control and is counted. */
const DISABLED_VARIANTS = new Set(['disabled', 'aria-disabled', 'group-disabled', 'peer-disabled']);
/* Interaction variants whose opacity is a transient hover/press/focus nuance. */
const INTERACTION_VARIANT =
  /^(?:(?:group|peer)-)?(?:hover|focus|focus-visible|focus-within|active)$/;

/** `55` -> 55, `[0.45]` -> 45, `[45%]` -> 45, anything unreadable (incl. `(--v)`) -> NaN. */
function toPercent(value: string): number {
  if (!value.startsWith('[')) return Number(value);
  const inner = value.slice(1, -1);
  return inner.endsWith('%') ? Number(inner.slice(0, -1)) : Number(inner) * 100;
}

function countFaded(source: string): number {
  let count = 0;
  for (const m of source.matchAll(TEXT_TOKEN_FADE)) {
    const percent = toPercent(m[1]);
    if (!(percent >= FLOOR_PERCENT)) count++;
  }
  for (const m of source.matchAll(OPACITY_FADE)) {
    const percent = toPercent(m[2]);
    const variants = m[1].split(':').filter(Boolean);
    // A final `disabled`-type variant is the owner's disabled-state ruling.
    if (DISABLED_VARIANTS.has(variants[variants.length - 1] ?? '')) continue;
    if (!Number.isNaN(percent)) {
      // opacity-0 hides, and opacity-100 is no fade.
      if (percent <= 0 || percent >= 100) continue;
      // Above the floor only a bare fade counts (it can compound with a `text-ink/60`);
      // a hover, focus or press prefix is a transient nuance.
      if (percent > FLOOR_PERCENT && variants.some((v) => INTERACTION_VARIANT.test(v))) continue;
    }
    count++;
  }
  return count;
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
          'Raise essential text to text-ink/60 and drop opacity fades (see the rule above); only raise the allowlist ' +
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
  it('counts text-ink fades below /60, with or without a variant prefix, and nothing else', () => {
    const fixture =
      'text-ink/50 hover:text-ink/40 placeholder:text-ink/55 text-ink/60 text-ink/70 text-ink bg-ink/50';
    expect(countFaded(fixture)).toBe(3);
  });

  it('fails the faintest steps, not just /30-/55 (/25, /20, /10, /5)', () => {
    expect(countFaded('<p className="text-xs text-ink/25">Last saved 3 min ago</p>')).toBe(1);
    expect(countFaded('text-ink/20 text-ink/10 text-ink/5 text-ink/0')).toBe(4);
    expect(countFaded('text-ink/59')).toBe(1);
    expect(countFaded('text-ink/100 text-ink/65 text-ink/80')).toBe(0);
  });

  it('fails bracketed arbitrary text-ink values below 0.60 / 60%', () => {
    expect(countFaded('text-ink/[0.45]')).toBe(1);
    expect(countFaded('text-ink/[45%]')).toBe(1);
    expect(countFaded('hover:text-ink/[.3]')).toBe(1);
    expect(countFaded('text-ink/[0.6] text-ink/[60%] text-ink/[0.75]')).toBe(0);
  });

  it('fails text dimmed with an opacity-* utility', () => {
    expect(countFaded("inaudible ? 'opacity-50 text-ink/60 bg-ink/5' : ''")).toBe(1);
    expect(countFaded('<p className="opacity-30">Direction</p>')).toBe(1);
    expect(countFaded('opacity-[0.4] opacity-[45%]')).toBe(2);
    expect(countFaded('md:opacity-40')).toBe(1);
  });

  it('leaves show/hide, hover fades, high opacities and non-opacity utilities alone', () => {
    expect(
      countFaded(
        'opacity-0 group-hover:opacity-100 opacity-100 hover:opacity-90 hover:opacity-70 focus:opacity-[0.8] bg-opacity-50 text-opacity-40',
      ),
    ).toBe(0);
  });

  it('counts a bare opacity from 61 to 99 (it can compound with a text fade), not a hover/focus/active one', () => {
    expect(countFaded('opacity-80 text-ink/60')).toBe(1);
    expect(countFaded('opacity-70 opacity-[0.8] opacity-[85%] md:opacity-90')).toBe(4);
    expect(
      countFaded(
        'hover:opacity-80 focus:opacity-80 focus-visible:opacity-80 active:opacity-80 group-hover:opacity-80 group-focus:opacity-80 peer-hover:opacity-80',
      ),
    ).toBe(0);
  });

  it('counts a Tailwind v4 (--var) shorthand as unreadable', () => {
    expect(countFaded('text-ink/(--fade)')).toBe(1);
    expect(countFaded('hover:text-cream/(--fade)')).toBe(1);
    expect(countFaded('opacity-(--fade)')).toBe(1);
    expect(countFaded('md:opacity-(--fade)')).toBe(1);
  });

  it('counts a decimal step (Tailwind v4 compiles text-ink/42.5 and opacity-42.5) like an integer one', () => {
    expect(countFaded('text-ink/42.5')).toBe(1);
    expect(countFaded('text-ink/5.5')).toBe(1);
    expect(countFaded('opacity-42.5')).toBe(1);
    expect(countFaded('opacity-55.5 hover:opacity-42.5')).toBe(2);
    expect(countFaded('text-ink/60.5 opacity-100.5 hover:opacity-70.5')).toBe(0);
  });

  it('fails cream and canvas text fades below /60, prefixed or bracketed, like text-ink', () => {
    expect(countFaded('text-cream/40')).toBe(1);
    expect(countFaded('text-canvas/[0.3]')).toBe(1);
    expect(countFaded('placeholder:text-cream/50 hover:text-canvas/[45%]')).toBe(2);
    expect(countFaded('text-cream/60 text-canvas/70 text-cream text-canvas bg-cream/20')).toBe(0);
  });

  it('fails the other opacity-modulated theme text tokens too', () => {
    expect(countFaded('text-magenta/50 text-magenta-on-dark/40 text-purple-deep/30')).toBe(3);
    expect(countFaded('text-magenta/60 text-purple-deep/80 text-red-600/50')).toBe(0);
  });

  it('passes an allowlisted cream icon and fails the same file once text is faded', () => {
    const icon = '<Icon className="w-4 h-4 text-cream/40" />';
    const actual = { 'src/components/icon-case.tsx': countFaded(icon) };
    expect(compareToAllowlist(actual, { 'src/components/icon-case.tsx': 1 })).toEqual([]);
    const grown = {
      'src/components/icon-case.tsx': countFaded(`${icon}<p className="text-canvas/[0.3]">x</p>`),
    };
    expect(compareToAllowlist(grown, { 'src/components/icon-case.tsx': 1 })).toHaveLength(1);
  });

  it('exempts disabled: opacity (the owner disabled-state ruling), but not a bare opacity', () => {
    expect(countFaded('disabled:opacity-50 disabled:opacity-40 group-disabled:opacity-30')).toBe(0);
    expect(countFaded('aria-disabled:opacity-40 peer-disabled:opacity-40')).toBe(0);
    expect(countFaded('hover:disabled:opacity-40 md:disabled:opacity-[0.4]')).toBe(0);
    // Only a final variant that is exactly a disabled one is exempt: these fade an ENABLED control.
    expect(countFaded('not-disabled:opacity-40')).toBe(1);
    expect(countFaded('data-[disabled=false]:opacity-40')).toBe(1);
    expect(countFaded('disabled:hover:opacity-40')).toBe(1);
    expect(countFaded('enabled:opacity-40 not-aria-disabled:opacity-40')).toBe(2);
    // A disabled-state fade applied by a conditional class is a bare opacity-*: allowlisted
    // per file, not exempted by the scan.
    expect(countFaded("readOnly ? 'opacity-40 cursor-not-allowed' : ''")).toBe(1);
  });

  it('passes an allowlisted disabled-state file and fails the same file once it grows', () => {
    const source = "className={`px-3 ${readOnly ? 'opacity-40 cursor-not-allowed' : ''}`}";
    const actual = { 'src/views/disabled-case.tsx': countFaded(source) };
    expect(compareToAllowlist(actual, { 'src/views/disabled-case.tsx': 1 })).toEqual([]);
    const grown = { 'src/views/disabled-case.tsx': countFaded(`${source} text-ink/25`) };
    expect(compareToAllowlist(grown, { 'src/views/disabled-case.tsx': 1 })).toHaveLength(1);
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

/* Regression coverage for the dark-mode token overrides in
   `src/styles.css`. The dark theme repaints a handful of Tailwind
   utilities via `[data-theme='dark']` selectors instead of migrating
   every component over to design tokens; that fan-out makes the file
   the actual contract for "every utility used as a surface has a
   dark counterpart." If a future edit drops one of those overrides
   the bug surfaces as low-contrast text on a near-white pill — the
   exact regression that put the streaming-state ConnPill on
   `bg-white/70` with `text-emerald-700` text on top, which on the
   dark canvas painted light-emerald-on-cream and was unreadable.

   Asserting the parsed rule is brittler than a computed-
   style check, but jsdom doesn't apply external stylesheets so
   `getComputedStyle()` in Vitest can't catch the bug. Playwright
   visual baselines for `analysing-dark.png` cover the pre-start
   state only — the streaming pill never appears in the screenshot.
   This unit closes the gap until an e2e visual lands for the
   streaming state. */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const stylesPath = resolve(__dirname, '..', 'styles.css');
const css = readFileSync(stylesPath, 'utf8');

/* Innermost rule blocks as (selector list, declarations), comments removed
   first so prose naming a selector never counts as a rule. */
const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
  ([, prelude, body]) => ({
    selectors: prelude
      .split(';')
      .at(-1)!
      .split(',')
      .map((s) => s.trim().replace(/\s+/g, ' ')),
    declarations: body.split(';').map((d) => {
      const [name, ...value] = d.split(':');
      return { name: name.trim(), value: value.join(':').trim() };
    }),
  }),
);

/* `text-*` utilities paint `color`, `border-*` paint `border-color`; `bg-*`
   and the bespoke surface classes paint `background-color`. */
function propertyFor(selector: string) {
  const family = /^\.(?:hover\\:)?(text|border)-/.exec(selector)?.[1];
  if (family === 'text') return 'color';
  if (family === 'border') return 'border-color';
  return 'background-color';
}

/* What the dark theme sets on exactly this selector, last rule winning. */
function darkValue(selector: string) {
  const property = propertyFor(selector);
  return rules
    .filter((r) => r.selectors.includes(`[data-theme='dark'] ${selector}`))
    .flatMap((r) => r.declarations)
    .filter((d) => d.name === property)
    .at(-1)?.value;
}

describe('dark-mode CSS overrides (styles.css)', () => {
  it.each([
    /* Each entry is a Tailwind utility that's used in component code
       as a surface (background) or hovered surface. If the dark
       theme doesn't repaint it, light-mode pales (white, near-white,
       pastel pills) bleed through and break the contrast contract
       documented in docs/features/archive/42-dark-mode.md "Contrast
       invariants". */
    { selector: '.bg-white', label: 'solid white surface' },
    { selector: '.bg-white\\/40', label: 'translucent /40 surface (drawer engine tabs)' },
    { selector: '.bg-white\\/60', label: 'translucent /60 surface' },
    { selector: '.bg-white\\/70', label: 'translucent /70 surface' },
    { selector: '.bg-white\\/95', label: 'translucent /95 surface (drawer sticky header)' },
    { selector: '.hover\\:bg-white:hover', label: 'hover solid white' },
    { selector: '.hover\\:bg-white\\/60:hover', label: 'hover /60' },
    { selector: '.hover\\:bg-white\\/70:hover', label: 'hover /70' },
    /* Plan-42 follow-up (2026-05-18): the analysing-view error panel
       and the top-bar Halted pill paint -800/-900 red/rose text on
       pale red/rose fills. Without a dark override they bleed
       dark-on-dark — the exact bug the user hit in the screenshot
       that opened this round. */
    { selector: '.text-rose-800', label: 'rose-800 pill text' },
    { selector: '.text-rose-600', label: 'rose-600 muted text' },
    /* Model-install error body (`coqui-install.tsx`, `qwen-install.tsx`,
       `kokoro-install.tsx`, `whisper-install.tsx`, `venv-bootstrap.tsx` all
       paint the failure detail as `text-rose-900/80`). The bare `.text-rose-900`
       and its `/85` / `/70` alphas had dark overrides but `/80` was missed, so
       the pip-install error read dark-maroon-on-dark-maroon in dark mode — the
       exact "Coqui install failed" illegibility this fix closes. */
    { selector: '.text-rose-900\\/80', label: 'rose-900 /80 install-error body text' },
    { selector: '.text-red-800', label: 'red-800 error body text' },
    { selector: '.text-red-900', label: 'red-900 error header text' },
    { selector: '.text-red-600', label: 'red-600 modal-action text' },
    { selector: '.text-red-700\\/70', label: 'red-700 /70 caption text' },
    { selector: '.text-red-800\\/90', label: 'red-800 /90 body text' },
    { selector: '.text-red-900\\/80', label: 'red-900 /80 label text' },
    { selector: '.bg-red-100', label: 'red-100 fill' },
    { selector: '.bg-red-100\\/60', label: 'red-100 /60 fill (details pre)' },
    { selector: '.hover\\:bg-rose-100:hover', label: 'hover rose-100' },
    { selector: '.hover\\:bg-rose-200:hover', label: 'hover rose-200 (Halted pill)' },
    { selector: '.hover\\:bg-red-50:hover', label: 'hover red-50' },
    { selector: '.border-red-200', label: 'red-200 panel border' },
    { selector: '.border-red-300\\/60', label: 'red-300 /60 select border' },
    /* Voice-drift banner palette (cast view, `src/views/cast.tsx`).
       Uses `bg-amber-50/60` as base + `hover:bg-amber-50` on hover, plus
       `text-amber-700` / `bg-amber-100` / `border-amber-200`. The translucent
       /60 variant and the hover form each need their own selector overrides
       — Tailwind compiles them separately from the bare `.bg-amber-50` rule. */
    { selector: '.bg-amber-50', label: 'amber-50 status fill', value: 'rgba(245, 158, 11, 0.1)' },
    { selector: '.bg-amber-50\\/60', label: 'amber-50 /60 (drift banner base)', value: 'rgba(245, 158, 11, 0.07)' },
    /* The /50 (status popover section) and /70 (advisory boxes with
       `text-amber-900`) alphas are their own selectors too. */
    { selector: '.bg-amber-50\\/50', label: 'amber-50 /50 (status popover section)', value: 'rgba(245, 158, 11, 0.07)' },
    { selector: '.bg-amber-50\\/70', label: 'amber-50 /70 (advisory boxes)', value: 'rgba(245, 158, 11, 0.07)' },
    { selector: '.bg-amber-100', label: 'amber-100 icon bubble', value: 'rgba(245, 158, 11, 0.18)' },
    { selector: '.hover\\:bg-amber-50:hover', label: 'amber-50 hover (drift banner)', value: 'rgba(245, 158, 11, 0.14)' },
    { selector: '.text-amber-700', label: 'amber-700 status text', value: '#fbbf24' },
    { selector: '.border-amber-200', label: 'amber-200 panel border' },
    /* Failed-cast-detection retry panel (`src/views/analysing.tsx:1471–1538`):
       body copy `text-amber-800/80`, "What to do:" line `text-amber-900/90`,
       inner Chapter card `border-amber-200/70`. Each alpha variant compiles to
       its own selector the bare rules can't reach — without these the panel read
       dark-brown-on-dark in dark mode, the exact low-contrast bug this closes. */
    { selector: '.text-amber-800\\/80', label: 'amber-800 /80 (retry panel body)', value: '#fbbf24' },
    { selector: '.text-amber-900\\/90', label: 'amber-900 /90 (retry panel remediation)', value: '#fcd34d' },
    { selector: '.border-amber-200\\/70', label: 'amber-200 /70 (retry panel card border)' },
    /* Amber hover fills and text alphas, each its own selector. */
    { selector: '.hover\\:bg-amber-100:hover', label: 'hover amber-100 (dismiss, ffmpeg buttons)', value: 'rgba(245, 158, 11, 0.18)' },
    { selector: '.hover\\:bg-amber-200:hover', label: 'hover amber-200 (amber pills)', value: 'rgba(245, 158, 11, 0.22)' },
    { selector: '.text-amber-700\\/70', label: 'amber-700 /70 (TTS notice dismiss)', value: '#fbbf24' },
    { selector: '.text-green-700', label: 'green-700 trend mark (admin)', value: '#4ade80' },
    { selector: '.text-amber-700\\/60', label: 'amber-700 /60 (prosody hint dismiss)', value: '#fbbf24' },
    { selector: '.text-amber-700\\/80', label: 'amber-700 /80 (status popover diagnosis)', value: '#fbbf24' },
    { selector: '.text-amber-800\\/90', label: 'amber-800 /90 (stall and drift banner body)', value: '#fbbf24' },
    { selector: '.text-amber-900\\/70', label: 'amber-900 /70 (install panel notes)', value: '#fcd34d' },
    { selector: '.text-amber-900\\/80', label: 'amber-900 /80 (runtime rebuild note)', value: '#fcd34d' },
    { selector: '.text-amber-900\\/85', label: 'amber-900 /85 (Ollama install detail)', value: '#fcd34d' },
    { selector: '.hover\\:text-amber-800:hover', label: 'amber-800 hover (dismiss buttons)', value: '#fde68a' },
    { selector: '.hover\\:text-amber-950:hover', label: 'amber-950 hover (Model Manager link)', value: '#fde68a' },
    /* Unlayered rest-state dark rules beat layered `hover:` utilities, so
       these hovers need their own dark rule. */
    { selector: '.hover\\:bg-amber-950:hover', label: 'amber-950 hover fill (stale-audio Regenerate)', value: 'rgba(245, 158, 11, 0.4)' },
    { selector: '.hover\\:text-magenta:hover:not(:disabled)', label: 'magenta hover (Re-record icon)', value: 'var(--magenta)' },
    /* `floating-pill-inverse` is a bespoke utility for the cast-view
       selection bar at `src/views/cast.tsx:439`. The bar wants to read as
       a dark capsule in BOTH modes — using `bg-ink text-canvas` was a
       coincidence that broke under token inversion. The new utility pins
       the colours explicitly per mode. Asserted here so a future deletion
       doesn't silently re-introduce the cream-on-cream invisibility. */
    { selector: '.floating-pill-inverse', label: 'floating pill inverse (selection bar)' },
    /* Generation-view "Done" chapter card tint + companion progress-bar
       shades. `.bg-emerald-50/50` is the outer card wash in
       `src/views/generation.tsx` (stateConfig.done.tint); without the
       override it paints 50% opacity of the near-white `#ecfdf5` over
       the dark canvas → muddy cream wash instead of a green "done" cue.
       The -200/-400/-500 shades are the ChapterProgressBar track/fill
       and the CharStatusBar fullyDone pip — without overrides they hold
       up but read oversaturated next to the new soft card tint. */
    { selector: '.bg-emerald-50\\/50', label: 'emerald-50 /50 (Done chapter card tint)' },
    { selector: '.bg-emerald-200', label: 'emerald-200 (Done progress-bar track)' },
    { selector: '.bg-emerald-400', label: 'emerald-400 (CharStatusBar fullyDone pip)' },
    { selector: '.bg-emerald-500', label: 'emerald-500 (Done progress-bar fill)' },
    /* Install-status banners (`ollama-install.tsx`, `qwen-install.tsx`)
       paint emerald-900 heading + emerald-900/70 version line on the
       emerald-50 fill. Without these the banner read as green-on-green
       on the dark canvas — the original bug this round fixed. The /70
       alpha modifier compiles to its own selector. */
    { selector: '.text-emerald-900', label: 'emerald-900 banner heading text' },
    { selector: '.text-emerald-900\\/70', label: 'emerald-900 /70 banner subtext' },
    /* Cast-view VRAM-eviction banner (`src/views/cast.tsx:401–409`):
       `bg-emerald-50/70` base + `text-emerald-700/60` dismiss button +
       `hover:text-emerald-700`. Each `/N` / hover form compiles to its
       own selector the bare rules don't reach — without these the banner
       painted a cream wash with light-on-light body text and a dark-green
       dismiss control. */
    { selector: '.bg-emerald-50\\/70', label: 'emerald-50 /70 (eviction banner base)' },
    /* Analysing-view PhaseModelChip done/streaming pill
       (`src/components/analysing/phase-model-chip.tsx`): `bg-emerald-100/70`
       fill under `text-emerald-700` model-name text (e.g. "Gemini 3.1 Flash
       Lite"). The bare `.bg-emerald-100` has a dark override but the `/70`
       alpha variant compiles to its own selector that rule can't reach —
       without this the pill painted near-white emerald-100 at 70% alpha over
       the dark canvas, washing the light-green text out to low contrast. */
    { selector: '.bg-emerald-100\\/70', label: 'emerald-100 /70 (phase-model-chip pill)' },
    { selector: '.text-emerald-700\\/60', label: 'emerald-700 /60 (dismiss button)' },
    { selector: '.hover\\:text-emerald-700:hover', label: 'emerald-700 hover (dismiss)' },
    /* Floating reassign picker (CharacterSearchPicker) — `bg-white` alone
       only redirects to #1f1b19, which sat at nearly the same hue as
       --canvas (#14110f) and made the popover read as if it had no
       background over the manuscript view. `.picker-surface` lifts it
       one more elevation step (#2a2520) and strengthens the border. */
    { selector: '.picker-surface', label: 'floating picker surface (reassign popover)' },
  ])('repaints $label ($selector) under [data-theme=\'dark\']', ({ selector, value }) => {
    if (value) expect(darkValue(selector)).toBe(value);
    else expect(darkValue(selector)).toBeDefined();
  });

  /* The player bar is `bg-ink`, which turns cream in dark mode, so its amber
     issue buttons need a DARK amber there. Scoped to the buttons: `text-amber-300`
     elsewhere sits on the dark canvas and must stay light. */
  it('darkens the mini-player issue buttons under [data-theme=\'dark\']', () => {
    const color = rules
      .filter((r) => r.selectors.includes(`[data-theme='dark'] .mini-player-issue-button`))
      .flatMap((r) => r.declarations)
      .filter((d) => d.name === 'color')
      .at(-1)?.value;
    expect(color).toBe('#92400e');
    expect(darkValue('.text-amber-300')).toBeUndefined();
  });

  /* Same bar, same reason, for the playback error and "Cancel timer" (#6455). */
  it('darkens the mini-player alert text under [data-theme=\'dark\']', () => {
    const color = rules
      .filter((r) => r.selectors.includes(`[data-theme='dark'] .mini-player-alert-text`))
      .flatMap((r) => r.declarations)
      .filter((d) => d.name === 'color')
      .at(-1)?.value;
    expect(color).toBe('#881337');
  });
});

/* #6455 — a Tailwind palette text class keeps its light-theme shade unless
   styles.css gives it a `[data-theme='dark']` rule, so on a surface that turns
   dark it can be unreadable (`text-slate-700`: 1.65:1). This scans every
   non-test .ts/.tsx under src/ for such classes, behind any variant prefix.

   Not covered: `text-white` / `text-black`, whose failures are on fills that turn
   LIGHT in the dark theme (`bg-ink`, `bg-magenta` and `bg-purple-deep` have their own check below), and theme tokens
   (`text-ink`), which flip by themselves.

   A new hit needs a theme token or a dark rule. Allowlist it only if it measures
   4.5:1 on the dark card, its surface keeps its colour, or it paints only an icon
   (3:1).

   On a diff touching only .tsx files the `--changed`-scoped leg does not select
   this file (no import edge); the unscoped Windows `npm test` leg runs it. */
const SRC_DIR = resolve(__dirname, '..');

const PALETTE_TEXT =
  /(?<![\w:-])((?:[\w-]+:)*)text-((?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d+)?)(?![\w./-])/g;

/* Keyed by class (fine wherever it is used) or by `file class`. */
const NO_DARK_RULE_NEEDED: Record<string, string> = {
  'components/mini-player.tsx text-amber-300': 'ruled by .mini-player-issue-button',
  'components/setup/step-voice.tsx text-sky-800': 'on bg-sky-100, which stays light',
  'components/stale-audio-banner.tsx text-amber-50': 'on bg-amber-900, dark in the dark theme',
  'views/voices.tsx text-amber-50': 'on .floating-pill-inverse, always dark',
  'views/voices.tsx text-emerald-100': 'on .floating-pill-inverse, always dark',
  'components/listen/listen-player-region.tsx hover:text-rose-500': '× icon button, 4.18:1',
  'modals/profile-drawer.tsx hover:text-red-600': 'icon button, 3.43:1',
};

/** The dark rule a class needs: `hover:x` compiles to `.hover\:x:hover`. */
function hasDarkTextRule(variants: string, utility: string) {
  const name = `${variants}text-${utility}`.replace(/[:/]/g, '\\$&');
  const pseudo = variants === 'hover:' ? ':hover' : '';
  return darkValue(`.${name}${pseudo}`) !== undefined;
}

/** Every non-test .ts/.tsx under src/, as [path relative to src, contents]. */
const sources = readdirSync(SRC_DIR, { recursive: true, encoding: 'utf8' })
  .map((entry) => entry.replace(/\\/g, '/'))
  .filter((f) => /\.tsx?$/.test(f) && !/\.(test|spec)\./.test(f) && !f.startsWith('test/'))
  .map((f) => [f, readFileSync(join(SRC_DIR, f), 'utf8')] as const);

describe('palette text classes in the dark theme', () => {
  const unruled: string[] = [];
  for (const [file, source] of sources) {
    for (const [, variants, utility] of source.matchAll(PALETTE_TEXT)) {
      if (!hasDarkTextRule(variants, utility)) unruled.push(`${file} ${variants}text-${utility}`);
    }
  }
  const allows = (hit: string, key: string) => hit === key || hit.split(' ')[1] === key;

  it('gives every one a dark rule, or a stated reason it needs none', () => {
    const keys = Object.keys(NO_DARK_RULE_NEEDED);
    const problems = [...new Set(unruled)].filter((hit) => !keys.some((key) => allows(hit, key)));
    expect(problems.sort()).toEqual([]);
  });

  it('has no stale allowlist entry', () => {
    const stale = Object.keys(NO_DARK_RULE_NEEDED).filter(
      (key) => !unruled.some((hit) => allows(hit, key)),
    );
    expect(stale).toEqual([]);
  });
});

/* `--ink`, `--magenta` and `--purple-deep` turn light in the dark theme, so
   white on a fill of one fades there (ink about 1.1:1, the others under 2.5:1);
   `text-canvas` flips with the fill. This reads one string literal at a time, so
   it does not see white set on a child element. Fills fainter than /40 are not
   matched: they stay dark enough over the dark page, but over a coloured surface
   they lighten it, so an overlay there takes `bg-black`. */
const STRING_LITERAL = /"[^"\n]*"|'[^'\n]*'|`[^`]*`/g;
const solidFill = (tokens: string) =>
  new RegExp(`(?<![\\w-])bg-(?:${tokens})(?:\\/(?:[4-9]\\d|100))?(?![\\w/-])`);
const INK_TOKENS = 'ink(?:-soft|-mute)?';
const INK_FILL = solidFill(INK_TOKENS);
const FLIPPING_FILL = solidFill(`${INK_TOKENS}|magenta|purple-deep`);
const WHITE_INK = /(?<![\w-])(?:text|fill|stroke)-white(?![\w-])/;
const whiteOnFlippingFill = (source: string) =>
  (source.match(STRING_LITERAL) ?? []).filter((s) => FLIPPING_FILL.test(s) && WHITE_INK.test(s));

describe('white text on an ink, magenta or purple fill', () => {
  it('matches the pair however the classes are prefixed or faded', () => {
    expect(
      whiteOnFlippingFill(
        `"bg-ink text-white" 'hover:bg-ink/60 text-white/70' \`x \${y} disabled:bg-ink-soft fill-white\``,
      ),
    ).toHaveLength(3);
    expect(whiteOnFlippingFill(`"bg-ink text-canvas" "bg-ink/10 text-white"`)).toEqual([]);
  });

  it.each([
    ['solid', '"bg-magenta text-white"'],
    ['faded to /90', '"bg-magenta/90 text-white"'],
    ['behind hover:', '"hover:bg-magenta text-white"'],
    ['purple', '"bg-purple-deep text-white"'],
  ])('catches white on a magenta or purple fill: %s', (_, source) => {
    expect(whiteOnFlippingFill(source)).toHaveLength(1);
  });

  it.each(['"bg-magenta/10 text-white"', '"bg-magenta text-canvas"'])('allows %s', (source) => {
    expect(whiteOnFlippingFill(source)).toEqual([]);
  });

  it('appears nowhere under src/', () => {
    const hits = sources.flatMap(([file, source]) =>
      whiteOnFlippingFill(source).map((s) => `${file} ${s}`),
    );
    expect(hits).toEqual([]);
  });
});

/* `--peach` is the same on both themes, but `--ink` turns cream on the dark one
   and white is 2.1:1 on it, so text on a solid peach fill takes `--on-peach`.
   Fills at /40 or fainter let the page through and keep the theme's ink. This
   does not see a colour set on a child element. */
const SOLID_PEACH = /(?<![\w-])((?:[\w-]+:)*)bg-peach(?:\/(?:4[1-9]|[5-9]\d|100))?(?![\w/-])/g;
const INK_OR_WHITE =
  /(?<![\w:-])((?:[\w-]+:)*)(?:text|fill|stroke)-(?:white|ink(?:-soft|-mute)?)(?![\w-])/g;

/* One candidate class list per quoted string, and per template literal: its
   fixed text joined with each quoted branch in turn, so that the two branches
   of a ternary are never read as one. */
function classLists(source: string) {
  const quoted = /"[^"\n]*"|'[^'\n]*'/g;
  return (source.match(STRING_LITERAL) ?? []).flatMap((literal) => {
    if (!literal.startsWith('`')) return [literal];
    const fixed = literal.replace(/\$\{[^{}]*\}/g, ' ');
    return [fixed, ...(literal.match(quoted) ?? []).map((branch) => `${fixed} ${branch}`)];
  });
}

/* Unprefixed ink is allowed where peach only appears behind variants that each
   set their own `text-on-peach` (the Add-book tile rests on white). */
function inkOrWhiteOnPeach(classes: string) {
  const fills = [...classes.matchAll(SOLID_PEACH)].map((m) => m[1]);
  if (fills.length === 0) return false;
  /* Whole class names: `hover:` must not be found inside `group-hover:`. */
  const names = classes.split(/[\s"'`]+/);
  const restingInkIsReplaced = fills.every(
    (variant) => variant !== '' && names.includes(`${variant}text-on-peach`),
  );
  return [...classes.matchAll(INK_OR_WHITE)].some(
    ([, variant]) => variant !== '' || !restingInkIsReplaced,
  );
}
const inkOrWhiteOnPeachIn = (source: string) => classLists(source).filter(inkOrWhiteOnPeach);

describe('ink or white text on a solid peach fill', () => {
  it.each([
    ['ink', '"bg-peach text-ink"'],
    ['white', '"bg-peach text-white"'],
    ['faded to /90', '"bg-peach/90 text-ink"'],
    ['behind hover:', '"hover:bg-peach text-ink"'],
    ['white behind group-hover:', '"text-ink group-hover:bg-peach group-hover:text-white"'],
    ['one branch of a template', "`px-2 ${on ? 'bg-peach text-ink' : 'bg-ink/4'}`"],
    ['ink outside the branch', "`text-ink ${on ? 'bg-peach' : ''}`"],
    ['on-peach only behind a longer variant', '"text-ink hover:bg-peach group-hover:text-on-peach"'],
  ])('catches it: %s', (_, source) => {
    expect(inkOrWhiteOnPeachIn(source).length).toBeGreaterThan(0);
  });

  it.each([
    '"bg-peach text-on-peach hover:bg-peach/90"',
    '"bg-peach/40 text-ink"',
    '"bg-peach/15 text-ink"',
    '"text-ink group-hover:bg-peach group-hover:text-on-peach"',
    "`px-2 ${on ? 'bg-peach text-on-peach' : 'bg-ink/4 text-ink'}`",
  ])('allows %s', (source) => {
    expect(inkOrWhiteOnPeachIn(source)).toEqual([]);
  });

  it('appears nowhere under src/', () => {
    const hits = sources.flatMap(([file, source]) =>
      inkOrWhiteOnPeachIn(source).map((s) => `${file} ${s}`),
    );
    expect(hits).toEqual([]);
  });
});

/* A light palette shade on an ink fill vanishes when the fill turns cream, and
   the dark rule its class may have makes that worse. In a file that paints an
   ink fill, such a class needs a `.mini-player-*` class of its own beside it, or
   a reason here why it is not on that fill. */
const LIGHT_PALETTE_TEXT = new RegExp(
  `text-(?:${PALETTE_TEXT.source.match(/slate\|[a-z|]+/)![0]})-(?:50|100|200|300|400)(?![\\w-])`,
);
const DARKENED_ON_INK = /mini-player-(?:issue-button|alert-text)/;
const NOT_ON_THE_INK_FILL: Record<string, string> = {
  'views/voices.tsx': 'on .floating-pill-inverse, always dark',
};

describe('light palette text in a file with an ink fill', () => {
  it('is darkened for the dark theme, or is not on the fill', () => {
    const hits = sources
      .filter(([file, source]) => INK_FILL.test(source) && !(file in NOT_ON_THE_INK_FILL))
      .flatMap(([file, source]) =>
        source
          .split('\n')
          .filter((line) => LIGHT_PALETTE_TEXT.test(line) && !DARKENED_ON_INK.test(line))
          .map((line) => `${file}: ${line.trim()}`),
      );
    expect(hits).toEqual([]);
  });
});

/* #6455 — `dark:` follows the computer's colour scheme, not the app theme. */
const DARK_VARIANT = /(?<![\w-])dark:[\w[!(*-]/;
const darkVariants = (source: string) =>
  (source.replace(/\/\*[\s\S]*?\*\//g, '').match(STRING_LITERAL) ?? []).filter((s) =>
    DARK_VARIANT.test(s),
  );

describe('the `dark:` variant', () => {
  it('is told apart from object keys and prose', () => {
    expect(darkVariants(`'text-white dark:text-ink' "md:dark:bg-slate-900"`)).toHaveLength(2);
    expect(darkVariants(`{ dark: 'bg-ink', label: 'Theme: Dark' } /* \`dark:x\` */`)).toEqual([]);
  });

  it('appears nowhere under src/', () => {
    const hits = sources.flatMap(([file, source]) =>
      darkVariants(source).map((s) => `${file} ${s}`),
    );
    expect(hits).toEqual([]);
  });
});

/* #6806 — selected text sits on peach, which does not follow the theme. */
describe('selected text', () => {
  it('is drawn in the on-peach colour', () => {
    const [rule] = rules.filter((r) => r.selectors.includes('::selection'));
    expect(rule.declarations).toContainEqual({ name: 'color', value: 'var(--on-peach)' });
  });
});

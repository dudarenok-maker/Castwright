// Pairs with docs/features/archive/08-audio-tag-auto-detection.md (audio-tag detection layer).

import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APOS,
  AUDIO_TAGS,
  tagShoutingDialog as shoutingAt,
  tagExcitedDialog as excitedAt,
  tagHesitantDialog as hesitantAt,
  tagMarkdownEmphasis,
  tagHtmlEmphasis as htmlEmphasisAt,
  stripAudioTagsKeepingLines,
} from './audio-tags.js';
import { stripHtml } from './html-utils.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from './version.js';

/* The quote detectors and tagHtmlEmphasis take the book's extractor version
   (#5563/#5564 changed them at version 3, see `version.ts`). Cases that do not
   name a version run at the current one. */
const V = MANUSCRIPT_EXTRACTOR_VERSION;
const tagShoutingDialog = (t: string) => shoutingAt(t, V);
const tagExcitedDialog = (t: string) => excitedAt(t, V);
const tagHesitantDialog = (t: string) => hesitantAt(t, V);
const tagHtmlEmphasis = (t: string) => htmlEmphasisAt(t, V);

describe('AUDIO_TAGS (cross-package drift guard)', () => {
  it('matches the frontend mirror literal (src/lib/audio-tags.ts)', () => {
    /* The staleness diff strips these tags on BOTH sides before hashing
       (server: synthesise-chapter stamps textHashForStale(stripAudioTags(group.text));
       frontend: isChapterTextEditedSinceRender hashes stripAudioTags(liveText)). If a
       tag is added here but not mirrored to src/lib/audio-tags.ts, the frontend stops
       stripping it and the "Sentences reassigned" false positive resurfaces for the new
       tag — silently, since each side pins only its own list. Pinning BOTH lists to the
       SAME literal (this test + src/lib/audio-tags.test.ts) makes a one-sided change
       break a test, forcing the mirror. Keep the two literals identical. */
    expect([...AUDIO_TAGS]).toEqual([
      'emphatic',
      'shouting',
      'whispers',
      'laughs',
      'sighs',
      'excited',
      'hesitant',
    ]);
  });
});

describe('tagShoutingDialog', () => {
  it('tags long all-caps dialogue and title-cases the run', () => {
    const out = tagShoutingDialog('She yelled "GET OUT NOW".');
    expect(out).toBe('She yelled "[shouting] Get Out Now".');
  });

  it('tags short all-caps dialogue when it ends in !', () => {
    const out = tagShoutingDialog('"NO!" he cried.');
    expect(out).toBe('"[shouting] No!" he cried.');
  });

  it('does not tag short all-caps without ! (avoids OK / AC false-positives)', () => {
    expect(tagShoutingDialog('"OK" she said.')).toBe('"OK" she said.');
    expect(tagShoutingDialog('"AC" he replied.')).toBe('"AC" he replied.');
  });

  it('leaves mixed-case quotes alone', () => {
    expect(tagShoutingDialog('"Hello there!" she said.')).toBe('"Hello there!" she said.');
  });

  it('is idempotent — does not double-tag an already-tagged quote', () => {
    const once = tagShoutingDialog('"GET OUT!"');
    const twice = tagShoutingDialog(once);
    expect(twice).toBe(once);
  });

  it('handles smart quotes', () => {
    const out = tagShoutingDialog('She yelled “GET OUT”.');
    expect(out).toBe('She yelled “[shouting] Get Out”.');
  });

  it('preserves text outside quotes verbatim', () => {
    const out = tagShoutingDialog('Before "HELLO THERE" after.');
    expect(out).toBe('Before "[shouting] Hello There" after.');
  });
});

describe('tagExcitedDialog', () => {
  it('tags dialogue containing !', () => {
    expect(tagExcitedDialog('"Watch out!" he said.')).toBe('"[excited] Watch out!" he said.');
  });

  it('does not tag dialogue without !', () => {
    expect(tagExcitedDialog('"Just a quiet thought."')).toBe('"Just a quiet thought."');
  });

  it('cedes to shouting precedence — does not stack on top of a shouting tag', () => {
    const shouted = tagShoutingDialog('"GET OUT!"');
    expect(tagExcitedDialog(shouted)).toBe(shouted);
  });

  it('skips pure full-caps shouts even before tagShoutingDialog runs', () => {
    // Precedence is in-detector: tagExcitedDialog itself checks isShoutingRun
    // and bails before adding a tag, so a yet-untagged shout doesn't
    // accidentally become [excited].
    expect(tagExcitedDialog('"NO!"')).toBe('"NO!"');
  });

  it('is idempotent', () => {
    const once = tagExcitedDialog('"Hey!"');
    expect(tagExcitedDialog(once)).toBe(once);
  });
});

describe('tagHesitantDialog', () => {
  it('tags dialogue starting with an ellipsis', () => {
    expect(tagHesitantDialog('"… I suppose."')).toBe('"[hesitant] … I suppose."');
  });

  it('tags dialogue ending in two-dot ellipsis', () => {
    expect(tagHesitantDialog('"I suppose.."')).toBe('"[hesitant] I suppose.."');
  });

  it('tags dialogue ending in three-dot ellipsis', () => {
    expect(tagHesitantDialog('"Maybe..."')).toBe('"[hesitant] Maybe..."');
  });

  it('leaves dialogue without leading or trailing ellipsis alone', () => {
    expect(tagHesitantDialog('"I am sure."')).toBe('"I am sure."');
  });

  it('is idempotent', () => {
    const once = tagHesitantDialog('"… maybe."');
    expect(tagHesitantDialog(once)).toBe(once);
  });
});

describe('tagMarkdownEmphasis', () => {
  it('converts *foo* to [emphatic] foo', () => {
    expect(tagMarkdownEmphasis('this is *important* news')).toBe(
      'this is [emphatic] important news',
    );
  });

  it('converts _foo_ to [emphatic] foo', () => {
    expect(tagMarkdownEmphasis('this is _stressed_ syllable')).toBe(
      'this is [emphatic] stressed syllable',
    );
  });

  it('converts **bold** to [emphatic] bold (no double tag)', () => {
    expect(tagMarkdownEmphasis('a **strong** point')).toBe('a [emphatic] strong point');
  });

  it('converts __bold__ to [emphatic] bold', () => {
    expect(tagMarkdownEmphasis('a __strong__ point')).toBe('a [emphatic] strong point');
  });

  it('leaves lone asterisks alone', () => {
    expect(tagMarkdownEmphasis('a * stray')).toBe('a * stray');
  });

  it('leaves whitespace-only emphasis alone', () => {
    expect(tagMarkdownEmphasis('a *  * stray')).toBe('a *  * stray');
  });
});

describe('tagHtmlEmphasis', () => {
  it('converts <em> tags to [emphatic]', () => {
    expect(tagHtmlEmphasis('this is <em>vital</em>.')).toBe('this is [emphatic] vital.');
  });

  it('converts <i>, <strong>, <b> tags', () => {
    expect(tagHtmlEmphasis('<i>x</i> <strong>y</strong> <b>z</b>')).toBe(
      '[emphatic] x [emphatic] y [emphatic] z',
    );
  });

  it('case-insensitive on tag name', () => {
    expect(tagHtmlEmphasis('<EM>loud</EM>')).toBe('[emphatic] loud');
  });

  it('passes through unrelated tags', () => {
    expect(tagHtmlEmphasis('<p>hi</p>')).toBe('<p>hi</p>');
  });

  it('keeps the tag before a word when the element opens mid-word (#5563)', () => {
    expect(tagHtmlEmphasis('<span class="dropcaps">Q</span><em>UINCE went home.</em>')).toBe(
      '<span class="dropcaps">[emphatic] Q</span>UINCE went home.',
    );
    expect(tagHtmlEmphasis('un<em>believable</em> tale')).toBe('[emphatic] unbelievable tale');
  });

  it('puts the tag after leading punctuation and its space (#5563)', () => {
    expect(tagHtmlEmphasis('herself<em>, that is it</em>')).toBe('herself, [emphatic] that is it');
  });

  it('emits no tag when the body is only punctuation (#5563)', () => {
    expect(tagHtmlEmphasis('worst<em>?</em>\u201d')).toBe('worst?\u201d');
  });

  it('still tags a normal leading emphasis followed by punctuation (#5563)', () => {
    expect(tagHtmlEmphasis('<em>Wow</em>, she said.')).toBe('[emphatic] Wow, she said.');
  });

  it('leaves a leading elision or ellipsis whole when no word is glued in front (#5563)', () => {
    expect(tagHtmlEmphasis('<em>’Twas brillig</em>')).toBe('[emphatic] ’Twas brillig');
    expect(tagHtmlEmphasis('<em>…and then</em>')).toBe('[emphatic] …and then');
  });

  /* #5662: every unterminated / unclosed shape stays linear at EVERY extractor
     version (a pinned book re-runs the tagger on each hydrate). Inputs are sized
     so the quadratic form takes seconds; the budget is wide and a linear scan
     takes milliseconds. */
  const LINEAR_BUDGET_MS = 500;
  it.each([
    ['unterminated `<i` run', '<i'.repeat(40000), '<i'.repeat(40000)],
    ['`<i` run closed only by a stray </i>', `${'<i'.repeat(40000)} </i>`, `${'<i'.repeat(40000)} </i>`],
    ['unclosed `<i>x` run', '<i>x'.repeat(40000), '<i>x'.repeat(40000)],
    ['issue repro `<a` run then `>`', `${'<a'.repeat(20000)}>…`, `${'<a'.repeat(20000)}>…`],
    ['word-glued `<span ` run', 'x<span '.repeat(20000), 'x<span '.repeat(20000)],
  ])('stays linear on a %s at every extractor version (#5662)', (_name, input, expected) => {
    for (const v of [1, 2, 3]) {
      const t0 = performance.now();
      const out = htmlEmphasisAt(input, v);
      const ms = performance.now() - t0;
      expect(out).toBe(expected);
      expect(ms, `v${v}`).toBeLessThan(LINEAR_BUDGET_MS);
    }
  });

  it('stays linear when the leading-punctuation body is an unterminated `<` run at v3 (#5662)', () => {
    const input = `x<em>, ${'<'.repeat(40000)}</em>`;
    const t0 = performance.now();
    expect(htmlEmphasisAt(input, 3)).toBe(`x, ${'<'.repeat(40000)}`);
    expect(performance.now() - t0).toBeLessThan(LINEAR_BUDGET_MS);
  });

  /* The linear form must not change a pinned book's output: an emphasis tag
     missing its `>` still ends at the next `>` (the generic strip does the
     same), so no word is dropped from the text. */
  it.each([
    ['<p><i <b>bold</b> text</i></p>', '<p>[emphatic] bold</b> text</p>', '[emphatic] bold text'],
    [
      '<p>A <em class="x" <strong>loud</strong> word</em> end.</p>',
      '<p>A [emphatic] loud</strong> word end.</p>',
      'A [emphatic] loud word end.',
    ],
    [
      '<p>Start <b <i>soft</i> middle</b> finish.</p>',
      '<p>Start [emphatic] soft</i> middle finish.</p>',
      'Start [emphatic] soft middle finish.',
    ],
  ])('keeps the words of an emphasis tag missing its `>` (%j) at every version (#5662)', (html, tagged, stripped) => {
    for (const v of [1, 2, 3]) {
      expect(htmlEmphasisAt(html, v)).toBe(tagged);
      expect(stripHtml(html, v)).toBe(stripped);
    }
  });

  it('rejoins a word with apostrophes or digits as one token (#5563)', () => {
    expect(tagHtmlEmphasis('it’s<em>not</em> fair')).toBe('[emphatic] it’snot fair');
    expect(tagHtmlEmphasis("the O'Brien<em>s</em> came")).toBe("the [emphatic] O'Briens came");
    expect(tagHtmlEmphasis('the 10<em>th</em> day')).toBe('the [emphatic] 10th day');
    expect(tagHtmlEmphasis('it<em>’s</em> fair')).toBe('[emphatic] it’s fair');
  });

  it.each([
    ['it&rsquo;s<em>not</em>', 'it’snot'],
    ['it&#8217;s<em>not</em>', 'it’snot'],
    ['it&#x2019;s<em>not</em>', 'it’snot'],
    ['it&#X2019;s<em>not</em>', 'it’snot'],
    ['don&apos;t<em>go</em>', "don'tgo"],
    ['it&#39;s<em>not</em>', "it'snot"],
    ['it<em>&rsquo;s</em>', 'it’s'],
  ])('rejoins an entity-encoded apostrophe word: %s (#5563)', (html, word) => {
    expect(stripHtml(`<p>${html} fair</p>`, V)).toBe(`[emphatic] ${word} fair`);
  });

  it('keeps entity apostrophes untouched at extractor version 2', () => {
    expect(htmlEmphasisAt('it&rsquo;s<em>not</em>', 2)).toBe('it&rsquo;s[emphatic] not');
  });

  it('decodes uppercase-X hex references at v3 only', () => {
    expect(stripHtml('A&#X2019;B', 3)).toBe('A’B');
    expect(stripHtml('&#X41;', 3)).toBe('A');
    expect(stripHtml('A&#X2019;B', 2)).toBe('A&#X2019;B');
  });

  it('processes a long apostrophe chain in linear time (#5563)', () => {
    const cases = [
      "a'".repeat(20_000) + '<em>x</em>',
      'a’'.repeat(10_000) + '<em>x</em>',
      'a&rsquo;'.repeat(5_000) + '<em>x</em>',
      "a'".repeat(20_000) + ' no emphasis',
    ];
    for (const c of cases) {
      const t0 = performance.now();
      tagHtmlEmphasis(c);
      expect(performance.now() - t0).toBeLessThan(200);
    }
    // heads unchanged: the whole chain rejoins as one word
    expect(tagHtmlEmphasis("a'a'a<em>x</em>")).toBe("[emphatic] a'a'ax");
    expect(tagHtmlEmphasis('a&rsquo;a<em>x</em>')).toBe('[emphatic] a&rsquo;ax');
  });

  it('never rejoins a word across a block boundary (#5563)', () => {
    for (const gap of ['</p><p>', '</div>', '<br/>', '</li>', '</h2>']) {
      expect(tagHtmlEmphasis(`word${gap}<em>Next</em>`)).toBe(`word${gap}[emphatic] Next`);
    }
  });

  it('keeps the pre-#5563 output at extractor version 2', () => {
    expect(htmlEmphasisAt('<span class="dropcaps">Q</span><em>UINCE went.</em>', 2)).toBe(
      '<span class="dropcaps">Q</span>[emphatic] UINCE went.',
    );
    expect(htmlEmphasisAt('herself<em>, that is it</em>', 2)).toBe(
      'herself[emphatic] , that is it',
    );
    expect(htmlEmphasisAt('worst<em>?</em>', 2)).toBe('worst[emphatic] ?');
  });
});

describe('rewriteQuoteSpans pairing resets per paragraph (#5564)', () => {
  it('a stray ASCII quote does not invert pairing on the next paragraph', () => {
    expect(
      tagExcitedDialog('Stray " quote here.\n\nHe saw "glimmers", as sick men do! Then left.'),
    ).toBe('Stray " quote here.\n\nHe saw "glimmers", as sick men do! Then left.');
  });

  it('still pairs a quote in the paragraph after a stray one', () => {
    expect(tagExcitedDialog('Stray " here.\n\nHe said "Go now!" and left.')).toBe(
      'Stray " here.\n\nHe said "[excited] Go now!" and left.',
    );
  });

  it('treats a whitespace-only line as a paragraph break', () => {
    expect(tagExcitedDialog('Stray " here.\n  \nHe said "Go now!" and left.')).toBe(
      'Stray " here.\n  \nHe said "[excited] Go now!" and left.',
    );
  });

  it('pairs a balanced ASCII quote across a soft line wrap', () => {
    const text =
      '"I tell you it is true," cried the old man, "and you will see it\n' +
      'with your own eyes!" He struck the table. The cups jumped! "Now go."';
    expect(tagExcitedDialog(text)).toBe(
      '"I tell you it is true," cried the old man, "[excited] and you will see it\n' +
        'with your own eyes!" He struck the table. The cups jumped! "Now go."',
    );
  });

  it('pairs a German low-high quote across a soft line wrap', () => {
    const text = 'Er sagte „Komm sofort\nnach Hause!“ Dann ging er. Ja! „Gut.“';
    expect(tagExcitedDialog(text)).toBe(
      'Er sagte „[excited] Komm sofort\nnach Hause!“ Dann ging er. Ja! „Gut.“',
    );
  });

  it('pairs a quote broken by <br> through stripHtml', () => {
    const text = stripHtml('<p>"Roses are red,<br/>I love you!" she sang. He laughed!</p>', V);
    expect(tagExcitedDialog(text)).toBe(
      '"[excited] Roses are red,\nI love you!" she sang. He laughed!',
    );
  });

  it('keeps the pre-#5564 chapter-wide pairing at extractor version 2', () => {
    expect(excitedAt('Stray " quote here.\n\nHe saw "glimmers", as sick men do! Then.', 2)).toBe(
      'Stray " quote here.\n\nHe saw "glimmers"[excited] , as sick men do! Then.',
    );
  });
});

describe('audio-tags — non-English quotes + Unicode case (seam 3c)', () => {
  it('tags shouting inside German „…" quotes (umlaut caps)', () => {
    // „SCHNELL!" — German low/high quotes, all-caps incl. no umlaut here but Unicode-cap path
    const out = tagShoutingDialog('Er rief „SCHNELL!"');
    expect(out).toContain('[shouting]');
    expect(out).not.toContain('SCHNELL'); // denormalised to Schnell
  });
  it('tags shouting inside Russian «…» quotes (Cyrillic caps) — previously a silent miss', () => {
    const out = tagShoutingDialog('Он крикнул «БЫСТРО!»');
    expect(out).toContain('[shouting]');
  });
  it('tags excited dialogue inside Spanish «…!» quotes', () => {
    const out = tagExcitedDialog('Ella dijo «¡Cuidado!»');
    expect(out).toContain('[excited]');
  });
  it('leaves English smart-quote behaviour unchanged', () => {
    expect(tagShoutingDialog('She yelled "GET OUT".')).toBe('She yelled "[shouting] Get Out".');
  });

  it('tags excited dialogue inside CJK corner-bracket 「…」 quotes (fs-59 W3)', () => {
    // 「Watch out!」 — corner brackets wrap the ASCII-cue dialogue the way
    // 「」 wrap dialogue in zh/ja manuscripts. Without 「』 in QUOTE_OPENS/
    // QUOTE_CLOSES the scanner never treats this as a quote span, so the
    // `!` cue inside is never seen and no [excited] tag is added.
    const out = tagExcitedDialog('「Watch out!」');
    expect(out).toBe('「[excited] Watch out!」');
  });

  it('tags shouting dialogue inside CJK double corner-bracket 『…』 quotes (fs-59 W3)', () => {
    const out = tagShoutingDialog('『GET OUT!』');
    expect(out).toBe('『[shouting] Get Out!』');
  });
});

/* #5662 — tagHtmlEmphasis was a regex until the linear matcher replaced it, and
   the regex was its own specification. The two original expressions are kept
   here, verbatim, as an oracle: the matcher must return exactly what they did at
   every extractor version (v1/v2 share the headless expression, v3 rejoins a
   word). */
describe('tagHtmlEmphasis equals the original regexes (#5662)', () => {
  const L = '\\p{L}\\p{M}\\p{N}';
  const V12_RE = /<(em|i|strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
  const V3_RE = new RegExp(
    `((?<![${L}]|[${L}]${APOS})[${L}]+(?:${APOS}[${L}]+)*(?:<\\/?(?:span|a|small|abbr|sup|sub|u|font|big)\\b[^>]*>)*)?<(em|i|strong|b)\\b[^>]*>([\\s\\S]*?)<\\/\\2\\s*>`,
    'giu',
  );
  const BODY_JOIN_RE = new RegExp(`^${APOS}?[${L}]`, 'iu');
  const LEADING_PUNCT_RE =
    /^(?:<[^>]*>|\s)*[.,?!;:\u201d\u2019\u00bb\u300d\u300f\u2026)\]]+(?:<[^>]*>|\s)*/;
  function oracle(html: string, v: number): string {
    if (v < 3) {
      return html.replace(V12_RE, (_m, _tag, body: string) => (body.trim() ? `[emphatic] ${body}` : body));
    }
    return html.replace(V3_RE, (_m, lead: string | undefined, _tag, body: string) => {
      const head = lead ?? '';
      if (!body.trim()) return head + body;
      if (!head) return `[emphatic] ${body}`;
      if (BODY_JOIN_RE.test(body.replace(/^(?:<[^>]*>)+/, ''))) return `[emphatic] ${head}${body}`;
      const punct = LEADING_PUNCT_RE.exec(body);
      if (punct) {
        const rest = body.slice(punct[0].length);
        if (!/[\p{L}\p{N}]/u.test(rest.replace(/<[^>]*>/g, ''))) return head + body;
        return `${head}${punct[0]}[emphatic] ${rest}`;
      }
      return `${head}[emphatic] ${body}`;
    });
  }

  // The review's one-line mutants, each with the input that tells it from the regex.
  it.each([
    ['an opener that never closes does not block the other tags', '<p><i>never closed <b>bold</b> end</p>', [1, 2, 3]],
    ['an out-of-order dead mark is keyed on the opener, not the word', 'w<span <i><i </i>>', [3]],
    ['U+017F matches the `s` of `strong` at v3', '<\u017ftrong>x</strong>', [3]],
    ['the leading-punctuation scan stops at the last `>`', 'w<em>, -<x></em>', [3]],
    ['a long unclosed tag run with one closer run stays memoised', `x${'<a y'.repeat(6000)}>${'</a>'.repeat(6000)}`, [3]],
  ] as [string, string, number[]][])('%s', (name, input, versions) => {
    for (const v of versions) {
      const t0 = performance.now();
      const out = htmlEmphasisAt(input, v);
      const ms = performance.now() - t0;
      expect(out, `v${v}`).toBe(oracle(input, v));
      if (!name.includes('memoised')) expect(out, `v${v} rewrites`).not.toBe(input);
      expect(ms, `v${v}`).toBeLessThan(500);
    }
  });

  it('pins the literal outputs of the two inputs whose result is least obvious', () => {
    expect(htmlEmphasisAt('w<span <i><i </i>>', 3)).toBe('w<span [emphatic] <i >');
    expect(htmlEmphasisAt('w<em>, -<x></em>', 3)).toBe('w, -<x>');
  });

  /* A unicode-mode `lastIndex` that points inside a surrogate pair is moved back
     to the pair's start, so advancing by one code unit past an astral character
     finds the same candidate for ever. A synchronous loop never yields to the test
     timeout, so this runs in a child process that can be killed. */
  it('advances past an astral character instead of looping on it', () => {
    const audioTags = pathToFileURL(fileURLToPath(new URL('./audio-tags.ts', import.meta.url))).href;
    const code = `import { tagHtmlEmphasis as t } from ${JSON.stringify(audioTags)};
      console.log(JSON.stringify([1, 2, 3].map((v) => t('\\u{1d400}<x> \\u{1d400}<i>a</i>', v))));`;
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    });
    expect(r.error, 'timed out (looping)').toBeUndefined();
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(
      [1, 2, 3].map((v) => oracle('\u{1d400}<x> \u{1d400}<i>a</i>', v)),
    );
  });

  describe('seeded differential', () => {
    // mulberry32: deterministic, so a failure names a reproducible case.
    function rng(seed: number): () => number {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const EMPH = ['em', 'i', 'b', 'strong', 'EM', 'I', 'B', 'Strong', '\u017ftrong', 'eM'];
    const INLINE = ['span', 'a', 'small', 'abbr', 'sup', 'sub', 'u', 'font', 'big', 'SPAN', 'A'];
    const OTHER = ['p', 'div', 'br', 'img', 'emx', 'span2', 'i-x', 'h1'];
    const ATTRS = ['', ' ', ' class="x"', ' title="a>b"', ' title="a<b"', ' x=<i>', ' <b', ' <i ', '/', ' \n', ' title="</i>"', ' <em>'];
    const WORDS = ['a', 'Q', 'it', 'He', '10', '\u00e9', '\u6f22', '\u0434\u0430', 'UINCE', '\u0301'];
    const APOSES = ["'", '\u2019', '&rsquo;', '&#39;', '&#x2019;'];
    const PUNCT = [',', '.', '?', '!', ';', '\u2026', ')', '\u201d', ', ', '. ', '-', '"'];
    const WS = [' ', '\n', '\r\n', '\t', '  '];
    const SOUP = ['<', '>', '</', '/', '<>', '< i>', '<!-- i -->', '&', '"'];

    // BMP only: an astral character is the one input that can hang a broken matcher,
    // so those run in the killable child process above, never in this one.
    function generate(r: () => number): string {
      const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)];
      const chance = (p: number) => r() < p;
      const word = () => {
        let w = pick(WORDS);
        while (chance(0.3)) w += pick(APOSES) + pick(WORDS);
        return w;
      };
      const open = (n: string) => `<${n}${pick(ATTRS)}${chance(0.9) ? '>' : ''}`;
      const close = (n: string) =>
        chance(0.1) ? '' : `</${chance(0.1) ? pick(EMPH) : n}${chance(0.2) ? pick(WS) : ''}${chance(0.95) ? '>' : ''}`;
      const tree = (depth: number): string => {
        let s = '';
        for (let k = Math.floor(r() * 4); k >= 0; k--) {
          const c = r();
          if (c < 0.3 || depth > 3) s += word() + pick(WS);
          else if (c < 0.4) s += pick(PUNCT);
          else {
            const n = pick(c < 0.75 ? EMPH : c < 0.9 ? INLINE : OTHER);
            s += open(n) + tree(depth + 1) + close(n);
          }
        }
        return s;
      };
      switch (Math.floor(r() * 5)) {
        case 0: {
          let s = '';
          for (let k = 2 + Math.floor(r() * 20); k > 0; k--) {
            const c = r();
            s += c < 0.3 ? pick(SOUP) : c < 0.5 ? open(pick(EMPH)) : c < 0.7 ? close(pick(EMPH)) : word();
          }
          return s;
        }
        case 1:
          return tree(0);
        case 2: {
          // a word plus inline closers whose attributes hide openers and closers
          let s = word();
          for (let k = Math.floor(r() * 4); k >= 0; k--) {
            const n = pick(INLINE);
            s += chance(0.5) ? `</${n}${pick(ATTRS)}>` : `<${n}${pick(ATTRS)}>`;
          }
          return s + open(pick(EMPH)) + tree(2) + close(pick(EMPH));
        }
        case 3: {
          const base = `<p>${word()}${open(pick(EMPH))}${pick(PUNCT)}${word()}${close(pick(EMPH))} ${word()}</p>`;
          let s = base;
          for (let k = Math.floor(r() * 4); k > 0; k--) {
            const at = Math.floor(r() * (s.length + 1));
            s = s.slice(0, at) + (chance(0.5) ? pick(SOUP) : '') + s.slice(chance(0.4) ? at + 1 : at);
          }
          return s;
        }
        default: {
          let s = '';
          for (let k = 3 + Math.floor(r() * 25); k > 0; k--) {
            s += pick(['<', '>', '/', 'i', 'em', 'b', 'strong', '\u017ftrong', ' ', '\r\n', 'w', '</i>', '<i>', '</b>']);
          }
          return s;
        }
      }
    }

    it.each([1, 2, 3])('matches the regex on 4000 generated inputs at v%i', (v) => {
      const r = rng(5662 * v);
      let rewritten = 0;
      for (let k = 0; k < 4000; k++) {
        const input = generate(r);
        const want = oracle(input, v);
        if (want !== input) rewritten++;
        expect(htmlEmphasisAt(input, v), JSON.stringify(input)).toBe(want);
      }
      // the generators must reach real rewrites, not only pass-through
      expect(rewritten).toBeGreaterThan(500);
    });
  });
});

/* #5662 — stripHtml ran two regexes that end at a `>` over the whole text, so a
   `<` run with no `>` after it (a chapter's last paragraph: `</p>` is rewritten
   and `</body>` is gone) was scanned to the end from every `<`. */
describe('stripHtml stays linear on an unterminated `<` run in the last paragraph (#5662)', () => {
  it.each([
    ['`<i` x 40000', '<i'.repeat(40000)],
    ['`<` x 40000', '<'.repeat(40000)],
    ['`<hr` x 13334', '<hr'.repeat(13334)],
  ])('%s, at every extractor version', (_name, run) => {
    for (const v of [1, 2, 3]) {
      const t0 = performance.now();
      const out = stripHtml(`<p>He said ${run}`, v);
      const ms = performance.now() - t0;
      expect(out, `v${v}`).toBe(`He said ${run}`);
      expect(ms, `v${v}`).toBeLessThan(500);
    }
  });

  it('keeps stripping exactly what it did: hr, reconstructed tags, the tail after the last `>`', () => {
    for (const v of [1, 2, 3]) {
      expect(stripHtml('<p>a</p><hr/><p>b <i<b>c</p><p>d <', v), `v${v}`).toBe('a\n\n* * *\n\nb c\n\nd <');
      expect(stripHtml('x <hr <b>y', v), `v${v}`).toBe('x\n\n* * *\n\ny');
      expect(stripHtml('<<b>i>z<', v), `v${v}`).toBe('i>z<');
    }
  });

  it('strips an unterminated `<hr` before the `</p>` rewrite, so the `</p>` is consumed with it', () => {
    for (const v of [1, 2, 3]) {
      expect(stripHtml('<p>a <hr b</p>', v), `v${v}`).toBe('a\n\n* * *');
    }
  });
});

describe('emotion tags on speech in straight single marks (#6321)', () => {
  const tag = (text: string, v: number) => hesitantAt(excitedAt(shoutingAt(text, v), v), v);
  const SINGLE = [
    "'Stop!' said Bliss.",
    'He read the "Gazette!" twice.',
    "'HELP ME!' cried Marlow.",
    "'I thought...' said Keiko, and didn't go on.",
  ].join('\n');

  it('tags it from version 10, and leaves a version 9 book as it was', () => {
    expect(tag(SINGLE, 10)).toBe(
      [
        "'[excited] Stop!' said Bliss.",
        'He read the "[excited] Gazette!" twice.',
        "'[shouting] Help Me!' cried Marlow.",
        "'[hesitant] I thought...' said Keiko, and didn't go on.",
      ].join('\n'),
    );
    expect(tag(SINGLE, 9)).toBe(SINGLE.replace('"Gazette!"', '"[excited] Gazette!"'));
  });

  it.each([
    [
      'double marks around single ones and apostrophes',
      `"He shouted 'run!' at me!" said Bliss.\n"The dogs' boat... isn't it?"\n'Stop!'`,
    ],
    ['curly marks', `“Stop!” said Bliss.\n'Stop!' 'Go!' 'No!'`],
    ['too few single-marked lines', "'Stop!' said Bliss.\n'Go!' said Marlow."],
  ])('gives the same text as version 9 for %s', (_name, text) => {
    expect(tag(text, 10)).toBe(tag(text, 9));
  });

  /* Three lines, so that the text prints its speech in single marks; then the line under test. */
  const after = (line: string) =>
    tag(
      ["'Good night,' said Bliss.", "'Is it?' said Marlow.", "'It is,' said Keiko.", line].join(
        '\n\n',
      ),
      10,
    )
      .split('\n\n')
      .at(-1);

  it.each([
    [
      'a single phrase inside a double quotation that is followed by narration',
      `He read "the 'Gazette' aloud" to them all. What a day it was! 'Go,' said Bliss.`,
      `He read "the 'Gazette' aloud" to them all. What a day it was! 'Go,' said Bliss.`,
    ],
    [
      'a single quotation inside a double one',
      `Marlow read out "I said 'no' to him!" and sat down.`,
      `Marlow read out "[excited] I said 'no' to him!" and sat down.`,
    ],
    [
      'a speech that opens with a dropped letter',
      "''Tis he!' cried Marlow.",
      "'[excited] 'Tis he!' cried Marlow.",
    ],
    [
      'one that both of the later detectors would take',
      "''Tis a shame! I thought...' said Marlow.",
      "'[excited] 'Tis a shame! I thought...' said Marlow.",
    ],
    [
      'speech after a double mark that is never closed',
      `He scratched " on the lid. 'Stop!' said Bliss.`,
      `He scratched " on the lid. '[excited] Stop!' said Bliss.`,
    ],
  ])('tags %s as the parser reads it', (_name, line, expected) => {
    expect(after(line)).toBe(expected);
  });

  it('is not hidden by a stray double mark on an earlier line', () => {
    const text = [
      "'Good night,' said Bliss.",
      "'Is it?' said Marlow.",
      "'It is,' said Keiko.",
      'The lid had a " scratched on it.',
      "'Stop!' said Bliss.",
      `'No!' said Marlow, and "Hush!" said Keiko.`,
    ].join('\n');
    expect(tag(text, 10).split('\n').slice(3)).toEqual([
      'The lid had a " scratched on it.',
      "'[excited] Stop!' said Bliss.",
      `'[excited] No!' said Marlow, and "[excited] Hush!" said Keiko.`,
    ]);
  });

  /* A chapter that prints its speech in single marks by a wide margin. */
  const inSingles = (...lines: string[]) =>
    tag([...Array<string>(9).fill("'Good night,' said Bliss."), ...lines].join('\n'), 10)
      .split('\n')
      .slice(9);

  it('does not open a quotation at the closing mark of one that holds a single one', () => {
    expect(
      inSingles(
        `The sign read "Mind the 'Gap' at`,
        `all times" in red. What a day it was! "Hush!" said Bliss.`,
      ),
    ).toEqual([
      `The sign read "Mind the 'Gap' at`,
      `all times" in red. What a day it was! "[excited] Hush!" said Bliss.`,
    ]);
  });

  it('does not either when that closing mark stands right behind the single one', () => {
    expect(
      inSingles(
        'The sign read "Mind the',
        `'Gap'" in red. What a day it was! "Hush!" said Bliss.`,
      ),
    ).toEqual([
      'The sign read "Mind the',
      `'Gap'" in red. What a day it was! "[excited] Hush!" said Bliss.`,
    ]);
  });

  it('takes no quotation to open at a mark glued to what is before it', () => {
    const line = `'Over here!" She waved her arms! "Hush!" said Bliss.`;
    expect(inSingles(line)).toEqual([
      `'Over here!" She waved her arms! "[excited] Hush!" said Bliss.`,
    ]);
  });

  it('keeps the tag of another kind of mark glued to a word', () => {
    expect(inSingles('他大喊「快走!」')).toEqual(['他大喊「[excited] 快走!」']);
  });

  it('keeps the tag of a double quotation that opens the text', () => {
    const text = ['"Stop!" said Bliss.', ...Array<string>(9).fill("'Good night,' said Bliss.")];
    expect(tag(text.join('\n'), 10).split('\n')[0]).toBe('"[excited] Stop!" said Bliss.');
  });

  it('keeps the tag of a double quotation that runs over a line end', () => {
    expect(inSingles('She read "Hush now and', 'go away!" from the wall.')).toEqual([
      'She read "[excited] Hush now and',
      'go away!" from the wall.',
    ]);
  });

  it.each(['“', '‘', '«'])(
    'reads past a stray %s from version 11, and not at version 10 (#6389)',
    (mark) => {
      const text = [
        `The lid had a ${mark} scratched on it.`,
        ...Array<string>(3).fill("'Stop!' said Bliss."),
      ].join('\n');
      expect(tag(text, 10)).toBe(tag(text, 9));
      expect(tag(text, 10).split('\n')[1]).toBe("'Stop!' said Bliss.");
      expect(tag(text, 11).split('\n')[1]).toBe("'[excited] Stop!' said Bliss.");
    },
  );

  it('is the current extraction', () => {
    expect(MANUSCRIPT_EXTRACTOR_VERSION).toBe(13);
  });
});

describe('stripAudioTagsKeepingLines (#6708)', () => {
  it('removes a tag and the space behind it, never a line break of the text', () => {
    expect(stripAudioTagsKeepingLines('"[shouting]Stop!" [emphatic] now [sighs]\n\n[Laughs] Next.')).toBe(
      '"Stop!" now \n\nNext.',
    );
  });

  it('takes a line of tags away whole, so that no paragraph break appears', () => {
    expect(stripAudioTagsKeepingLines('one\r\n[emphatic] \r\ntwo\n  [sighs] [laughs]\nthree')).toBe(
      'one\r\ntwo\nthree',
    );
  });

  it('keeps bracketed text that is not one of the tags', () => {
    expect(stripAudioTagsKeepingLines('Read the [sic] [note] [whisper].')).toBe(
      'Read the [sic] [note] [whisper].',
    );
  });
});

describe('stripAudioTagsKeepingLines — the space a tag takes with it (#6708)', () => {
  it.each([
    ['He was[emphatic]  very tired of it.', 'He was very tired of it.'],
    ['said[emphatic]  Mara.', 'said Mara.'],
    ['[emphatic]  very tired', ' very tired'],
    ['so [sighs] [laughs] it goes', 'so it goes'],
    ['“I know [sighs]” said Tom.', '“I know” said Tom.'],
    ['said. [sighs]"Then we wait."', 'said. "Then we wait."'],
    ['Tom said [hesitant]“…well, no.”', 'Tom said “…well, no.”'],
    ['Tom said [hesitant]"...well, no."', 'Tom said "...well, no."'],
    ['“I know [sighs]”, said Tom.', '“I know”, said Tom.'],
    ['“I know [sighs]”. “Run [sighs]”—and go.', '“I know”. “Run”—and go.'],
  ])('reads %j as %j', (stored, read) => {
    expect(stripAudioTagsKeepingLines(stored)).toBe(read);
  });
});

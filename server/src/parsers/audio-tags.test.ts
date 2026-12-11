// Pairs with docs/features/archive/08-audio-tag-auto-detection.md (audio-tag detection layer).

import { describe, expect, it } from 'vitest';
import {
  AUDIO_TAGS,
  tagShoutingDialog as shoutingAt,
  tagExcitedDialog as excitedAt,
  tagHesitantDialog as hesitantAt,
  tagMarkdownEmphasis,
  tagHtmlEmphasis as htmlEmphasisAt,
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

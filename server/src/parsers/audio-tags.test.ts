// Pairs with docs/features/archive/08-audio-tag-auto-detection.md (audio-tag detection layer).

import { describe, expect, it } from 'vitest';
import {
  AUDIO_TAGS,
  tagShoutingDialog,
  tagExcitedDialog,
  tagHesitantDialog,
  tagMarkdownEmphasis,
  tagHtmlEmphasis,
} from './audio-tags.js';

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
});

describe('rewriteQuoteSpans pairing resets per line (#5564)', () => {
  it('a stray ASCII quote does not invert pairing on the next paragraph', () => {
    expect(
      tagExcitedDialog('Stray " quote here.\nHe saw "glimmers", as sick men do! Then left.'),
    ).toBe('Stray " quote here.\nHe saw "glimmers", as sick men do! Then left.');
  });

  it('still pairs a quote on the line after a stray one', () => {
    expect(tagExcitedDialog('Stray " here.\nHe said "Go now!" and left.')).toBe(
      'Stray " here.\nHe said "[excited] Go now!" and left.',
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

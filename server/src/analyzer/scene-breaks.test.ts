import { describe, it, expect, vi, beforeEach } from 'vitest';
import { annotateSceneBreaks } from './scene-breaks.js';
import { locateSentenceOffsets } from './dialogue-structure/aligner.js';
import type { SentenceOutput } from '../handoff/schemas.js';

// #2601 rework (#2604): spy on locateSentenceOffsets so we can prove the
// dashIsDialogueMarker gate is actually threaded through the call site, rather
// than inferred from the sceneBreakBefore flag. The spy delegates to the real
// implementation so every existing marker-anchored test keeps its real behaviour:
// only the call-arguments become observable.
vi.mock('./dialogue-structure/aligner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./dialogue-structure/aligner.js')>();
  return { ...actual, locateSentenceOffsets: vi.fn(actual.locateSentenceOffsets) };
});

function sents(...texts: string[]): SentenceOutput[] {
  return texts.map((text, i) => ({ id: i + 1, chapterId: 1, characterId: 'narrator', text }));
}

describe('annotateSceneBreaks (#1679, marker-anchored binding)', () => {
  it('flags the first sentence after a mid-chapter * * * and nothing else', () => {
    const body = 'Scene one ends here.\n\n* * *\n\nScene two starts here.';
    const s = sents('Scene one ends here.', 'Scene two starts here.');
    annotateSceneBreaks(s, body);
    expect(s[0].sceneBreakBefore).toBeUndefined();
    expect(s[1].sceneBreakBefore).toBe(true);
  });

  it('collapses consecutive separators to a single flag on the next real sentence', () => {
    const body = 'One.\n\n* * *\n\n* * *\n\nTwo.';
    const s = sents('One.', 'Two.');
    annotateSceneBreaks(s, body);
    expect(s[1].sceneBreakBefore).toBe(true);
    expect(s.filter((x) => x.sceneBreakBefore).length).toBe(1);
  });

  it('does NOT treat a page-number-only unit as a separator', () => {
    const body = 'One.\n\n42\n\nTwo.';
    const s = sents('One.', '42', 'Two.');
    annotateSceneBreaks(s, body);
    expect(s.every((x) => !x.sceneBreakBefore)).toBe(true);
  });

  it('recognizes a dinkus and a dash rule as separators', () => {
    for (const glyph of ['⁂', '---', '―']) {
      const body = `One.\n\n${glyph}\n\nTwo.`;
      const s = sents('One.', 'Two.');
      annotateSceneBreaks(s, body);
      expect(s[1].sceneBreakBefore).toBe(true);
    }
  });

  it('a leading separator (before any located prose) sets no flag and does not throw', () => {
    const body = '* * *\n\nOnly scene.';
    const s = sents('Only scene.');
    annotateSceneBreaks(s, body);
    expect(s[0].sceneBreakBefore).toBeUndefined();
  });

  // HARDENING BEHAVIOUR — the whole point of the marker-anchored rule:
  it('binds to the best-guess opener even when the opener text does NOT locate (restructured/paraphrased)', () => {
    const body = 'One.\n\n* * *\n\nTwo verbatim.';
    // The model emitted a restructured opener that is NOT verbatim in the body.
    // Old rule would DROP; the hardened rule anchors on the marker + the last
    // located-before sentence ("One.") and flags the next sentence in order.
    const s = sents('One.', 'Two, but restructured differently.');
    expect(() => annotateSceneBreaks(s, body)).not.toThrow();
    expect(s[1].sceneBreakBefore).toBe(true);
    expect(s[0].sceneBreakBefore).toBeUndefined();
  });

  it('avoids the far-overshoot: binds to the sentence immediately after the marker, not a distant later match', () => {
    // A locates before the break; B and C (the real post-break scene) do NOT locate;
    // D locates far downstream. Old rule would jump to D (far overshoot). Hardened
    // rule flags B (immediately after the last located-before sentence).
    const body = 'A locates here.\n\n* * *\n\nB. C. And later D locates here.';
    const s = sents('A locates here.', 'B unmatched.', 'C unmatched.', 'D locates here.');
    annotateSceneBreaks(s, body);
    expect(s[1].sceneBreakBefore).toBe(true); // B — immediately after the marker
    expect(s[3].sceneBreakBefore).toBeUndefined(); // D — NOT the far match
    expect(s.filter((x) => x.sceneBreakBefore).length).toBe(1);
  });

  it('does not mutate text, characterId, id, or order', () => {
    const body = 'One.\n\n* * *\n\nTwo.';
    const s = sents('One.', 'Two.');
    const before = JSON.parse(JSON.stringify(s.map(({ sceneBreakBefore: _sceneBreakBefore, ...rest }) => rest)));
    annotateSceneBreaks(s, body);
    const after = s.map(({ sceneBreakBefore: _sceneBreakBefore, ...rest }) => rest);
    expect(after).toEqual(before);
  });
});

describe('annotateSceneBreaks — separator captured as its own sentence (#1679 shipped-fix)', () => {
  it('flags the TRUE opener, not the dinkus sentence, when * * * is its own sentence', () => {
    const body = 'Scene one.\n\n* * *\n\nScene two.';
    // Analyzer emits the dinkus line as id2, a real (word-free) sentence.
    const s = sents('Scene one.', '* * *', 'Scene two.');
    annotateSceneBreaks(s, body);
    expect(s[0].sceneBreakBefore).toBeUndefined();
    expect(s[1].sceneBreakBefore).toBeUndefined(); // the dinkus sentence is NOT flagged
    expect(s[2].sceneBreakBefore).toBe(true); // the true opener IS
  });

  it('skips a run of consecutive separator sentences to the first attributable opener', () => {
    const body = 'One.\n\n* * *\n\n⁂\n\nTwo.';
    const s = sents('One.', '* * *', '⁂', 'Two.');
    annotateSceneBreaks(s, body);
    expect(s[3].sceneBreakBefore).toBe(true);
    expect(s.filter((x) => x.sceneBreakBefore).length).toBe(1);
  });

  it('Russian-style: opener text does not locate but separator sentence present → still flags opener by index', () => {
    const body = 'Первая сцена.\n\n* * *\n\nВторая сцена.';
    // The model re-emitted the opener as restructured text absent from the body,
    // but the dinkus sentence is present; skipping it still lands on the opener.
    const s = sents('Первая сцена.', '* * *', 'Совсем другой несовпадающий текст.');
    annotateSceneBreaks(s, body);
    expect(s[1].sceneBreakBefore).toBeUndefined();
    expect(s[2].sceneBreakBefore).toBe(true);
  });

  it('a separator sentence at chapter top (leading) flags nothing', () => {
    const body = '* * *\n\nOnly scene.';
    const s = sents('* * *', 'Only scene.');
    annotateSceneBreaks(s, body);
    expect(s.every((x) => !x.sceneBreakBefore)).toBe(true);
  });
});

describe('annotateSceneBreaks — dashIsDialogueMarker gate (#2537/#2540)', () => {
  it('with gate=true, a dash-led scene-opening sentence is flagged when its cached text lacks the dash', () => {
    const body = 'Prior sentence.\n\n* * *\n\n- Second scene dialogue.\n\nLater sentence.';
    const s = sents('Prior sentence.', 'Second scene dialogue.', 'Later sentence.');
    annotateSceneBreaks(s, body, true);
    expect(s[1].sceneBreakBefore).toBe(true);
    expect(s[0].sceneBreakBefore).toBeUndefined();
  });

  it('with gate=true, a dash-led scene-opening sentence is flagged when its cached text includes the dash', () => {
    const body = 'Prior sentence.\n\n* * *\n\n- Second scene dialogue.\n\nLater sentence.';
    const s = sents('Prior sentence.', '- Second scene dialogue.', 'Later sentence.');
    annotateSceneBreaks(s, body, true);
    expect(s[1].sceneBreakBefore).toBe(true);
    expect(s[0].sceneBreakBefore).toBeUndefined();
  });

  it('with gate=false, existing 2-arg behaviour is unchanged', () => {
    const body = 'One.\n\n* * *\n\nTwo.';
    const s = sents('One.', 'Two.');
    annotateSceneBreaks(s, body, false);
    expect(s[1].sceneBreakBefore).toBe(true);
  });
});
describe('annotateSceneBreaks — locateSentenceOffsets gate wiring (#2601 rework)', () => {
  const mocked = vi.mocked(locateSentenceOffsets);

  beforeEach(() => {
    mocked.mockClear();
  });

  it('passes dashIsDialogueMarker=true through to locateSentenceOffsets as its third argument', () => {
    const body = 'One.\n\n* * *\n\nTwo.';
    const s = sents('One.', 'Two.');
    annotateSceneBreaks(s, body, true);
    // The gate must be delivered to the call site as a real third argument —
    // proves it threads through rather than being dropped or wired backwards.
    expect(mocked).toHaveBeenCalledTimes(1);
    expect(mocked.mock.calls[0].length).toBe(3);
    expect(mocked.mock.calls[0][2]).toBe(true);
  });

  it('passes dashIsDialogueMarker=false through to locateSentenceOffsets as its third argument', () => {
    const body = 'One.\n\n* * *\n\nTwo.';
    const s = sents('One.', 'Two.');
    annotateSceneBreaks(s, body, false);
    expect(mocked).toHaveBeenCalledTimes(1);
    expect(mocked.mock.calls[0][2]).toBe(false);
  });
});

describe('annotateSceneBreaks — voice tags (#6708)', () => {
  const PLAIN = 'He looked up.\n\n“Run!” he cried.\n\n* * *\n\nMorning came.';
  const TAGGED = PLAIN.replace('“Run', '“[excited] Run');
  const TEXTS = ['He looked up.', '“Run!” he cried.', '* * *', 'Morning came.'];
  const KEPT = TEXTS.map((t) => t.replace('“Run', '“[excited] Run'));

  const flagged = (body: string, texts: string[] = TEXTS) => {
    const s = sents(...texts);
    annotateSceneBreaks(s, body);
    return s.filter((x) => x.sceneBreakBefore).map((x) => x.text);
  };

  it('flags the same sentence with no tag, a tag in the body only, or on both sides', () => {
    expect(flagged(PLAIN)).toEqual(['Morning came.']);
    expect(flagged(TAGGED)).toEqual(['Morning came.']);
    expect(flagged(TAGGED, KEPT)).toEqual(['Morning came.']);
  });

  it('leaves the sentence texts as they are', () => {
    const s = sents(...KEPT);
    annotateSceneBreaks(s, TAGGED);
    expect(s.map((x) => x.text)).toEqual(KEPT);
  });

  it.each([
    ['above', '[emphatic]\n* * *'],
    ['below', '* * *\n[sighs]'],
  ])('finds a separator with a line that holds only a tag %s it', (_where, separator) => {
    expect(flagged(PLAIN.replace('* * *', separator))).toEqual(['Morning came.']);
  });
});

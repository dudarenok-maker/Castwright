/**
 * srv-36 Task 10 — audition-centroid tests (redesigned per
 * docs/superpowers/specs/2026-07-07-srv36-audition-centroid-reference-design.md).
 *
 * All network calls are replaced via injected synthFn + embedFn so the sidecar
 * is never required.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  auditionCentroid,
  AUDITION_POOL_TARGET_N,
  AUDITION_POOL_MARGIN,
} from './audition-centroid.js';
import type { AuditionCharacter } from './audition-centroid.js';
import type { TtsModelKey, SynthesizeOutput } from '../../tts/index.js';
import { MIN_DURATION_SEC } from './constants.js';

// ── Fixture helpers ───────────────────────────────────────────────────────────

const SAMPLE_RATE = 24000;
const BYTES_PER_SAMPLE = 2; // 16-bit mono

/** Build a PCM Buffer that corresponds to exactly `durationSec` seconds. */
function makePcm(durationSec: number): Buffer {
  const bytes = Math.ceil(durationSec * SAMPLE_RATE * BYTES_PER_SAMPLE);
  return Buffer.alloc(bytes, 0);
}

/** PCM buffer that is clearly above the MIN_DURATION_SEC floor. */
const ABOVE_FLOOR_PCM = makePcm(MIN_DURATION_SEC + 1.0);

/** PCM buffer that is clearly below the MIN_DURATION_SEC floor. */
const BELOW_FLOOR_PCM = makePcm(MIN_DURATION_SEC * 0.5);

/** Make a trivial SynthesizeOutput. */
function makeSynthOut(pcm: Buffer): SynthesizeOutput {
  return { pcm, sampleRate: SAMPLE_RATE, mimeType: 'audio/L16' };
}

/** Minimal character fixture — no evidence, so buildSampleText's canned
 *  fallback line is the only text available. */
const CHARACTER: AuditionCharacter = {
  voiceName: 'af_sarah',
  modelKey: 'coqui-xtts-v2' as TtsModelKey,
  voice: { id: 'hero', character: 'Hero', attributes: ['brave'] },
};

/** Character with 3 distinct evidence quotes (for retry + cycling tests). */
const CHARACTER_WITH_EVIDENCE: AuditionCharacter = {
  ...CHARACTER,
  hint: {
    evidence: [
      'A second evidence quote that is definitely longer and used as the primary text here.',
      'A fairly long second line from the manuscript for the retry extension.',
      'Short one.',
    ],
  },
};

// A unit vector in a given axis direction, dim=8, with tiny deterministic jitter
// on the next axis over so a cluster isn't a single repeated point. Mirrors the
// proven bimodal fixture in centroid.test.ts (orthogonal directions reliably
// clear BIMODAL_GAP_THRESHOLD regardless of pool size).
function axisVec(axis: number, i: number, dim = 8): Float32Array {
  const dir = new Array(dim).fill(0);
  dir[axis] = 1;
  dir[(axis + 1) % dim] = (i % 3) * 0.005;
  let norm = 0;
  for (const v of dir) norm += v * v;
  norm = Math.sqrt(norm);
  return Float32Array.from(dir.map((v) => v / norm));
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('auditionCentroid', () => {
  it('exports the target/margin constants at their spec\'d values', () => {
    expect(AUDITION_POOL_TARGET_N).toBe(6);
    expect(AUDITION_POOL_MARGIN).toBe(2);
  });

  it('zero anchors, all renders succeed → stops early at exactly targetN synth calls', async () => {
    const synthCalls: string[] = [];
    const synthFn = async (input: { text: string }): Promise<SynthesizeOutput> => {
      synthCalls.push(input.text);
      return makeSynthOut(ABOVE_FLOOR_PCM);
    };
    let callIdx = 0;
    const embedFn = async (): Promise<Float32Array> => axisVec(0, callIdx++);

    const result = await auditionCentroid(CHARACTER, { synthFn, embedFn, targetN: 3, margin: 1 });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('audition');
    // Stops as soon as the pool reaches target — doesn't burn the margin
    // when nothing fails the floor.
    expect(synthCalls.length).toBe(3);
    expect(result!.embeddings.length).toBe(3);
  });

  it('zero anchors, one under-floor render with no evidence (no retry) → margin absorbs it, still reaches target', async () => {
    let callIdx = 0;
    const synthFn = async (): Promise<SynthesizeOutput> => {
      const isFirst = callIdx === 0;
      callIdx++;
      return makeSynthOut(isFirst ? BELOW_FLOOR_PCM : ABOVE_FLOOR_PCM);
    };
    let embedIdx = 0;
    const embedFn = async (): Promise<Float32Array> => axisVec(0, embedIdx++);

    const result = await auditionCentroid(CHARACTER, { synthFn, embedFn, targetN: 3, margin: 1 });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('audition');
    // Slot 0 fails the floor (no evidence → no retry), slots 1-3 succeed:
    // 4 synth calls total, using the full deficit(3)+margin(1) budget.
    expect(callIdx).toBe(4);
    expect(result!.embeddings.length).toBe(3);
  });

  it('zero anchors, budget exhausted before reaching target → too-short', async () => {
    let callIdx = 0;
    const synthFn = async (): Promise<SynthesizeOutput> => {
      // First 2 of 4 attempts fail the floor; only 2 succeed — short of target(3).
      const isBelow = callIdx < 2;
      callIdx++;
      return makeSynthOut(isBelow ? BELOW_FLOOR_PCM : ABOVE_FLOOR_PCM);
    };
    const embedFn = async (): Promise<Float32Array> => axisVec(0, 0);

    const result = await auditionCentroid(CHARACTER, { synthFn, embedFn, targetN: 3, margin: 1 });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('too-short');
    expect(callIdx).toBe(4); // budget (deficit 3 + margin 1) fully consumed
  });

  it('anchors alone already meet target → zero new renders', async () => {
    const synthCalls: number[] = [];
    const synthFn = async (): Promise<SynthesizeOutput> => {
      synthCalls.push(1);
      return makeSynthOut(ABOVE_FLOOR_PCM);
    };
    const embedFn = async (): Promise<Float32Array> => axisVec(0, 0);

    const existingAnchors = [axisVec(0, 0), axisVec(0, 1), axisVec(0, 2)];
    const result = await auditionCentroid(CHARACTER, {
      synthFn,
      embedFn,
      targetN: 3,
      margin: 1,
      existingAnchors,
    });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('audition');
    expect(synthCalls.length).toBe(0);
    expect(result!.embeddings.length).toBe(3);
  });

  it('partial anchors → tops up only the deficit, not the full margin', async () => {
    const synthCalls: number[] = [];
    const synthFn = async (): Promise<SynthesizeOutput> => {
      synthCalls.push(1);
      return makeSynthOut(ABOVE_FLOOR_PCM);
    };
    let embedIdx = 0;
    const embedFn = async (): Promise<Float32Array> => axisVec(0, embedIdx++);

    const existingAnchors = [axisVec(0, 0)];
    const result = await auditionCentroid(CHARACTER, {
      synthFn,
      embedFn,
      targetN: 3,
      margin: 1,
      existingAnchors,
    });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('audition');
    // deficit = 2 (target 3 - 1 anchor); all succeed → stops at 2, not the
    // deficit+margin=3 ceiling.
    expect(synthCalls.length).toBe(2);
    expect(result!.embeddings.length).toBe(3); // 1 anchor + 2 new
  });

  it('retries an under-floor render by appending the NEXT distinct evidence quote', async () => {
    const synthCallTexts: string[] = [];
    // cleaned quotes are sorted longest-first; slot 0's text is cleaned[0].
    // The retry for slot 0 appends cleaned[1] (the next quote in the cycle).
    const cleaned = [...CHARACTER_WITH_EVIDENCE.hint!.evidence!].sort((a, b) => b.length - a.length);
    const primaryText = cleaned[0];
    const expectedRetryText = `${primaryText} ${cleaned[1]}`;

    const synthFn = async (input: { text: string }): Promise<SynthesizeOutput> => {
      synthCallTexts.push(input.text);
      return makeSynthOut(input.text === primaryText ? BELOW_FLOOR_PCM : ABOVE_FLOOR_PCM);
    };
    const embedFn = async (): Promise<Float32Array> => axisVec(0, 0);

    const result = await auditionCentroid(CHARACTER_WITH_EVIDENCE, {
      synthFn,
      embedFn,
      targetN: 1,
      margin: 0,
    });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('audition');
    expect(synthCallTexts).toEqual([primaryText, expectedRetryText]);
  });

  it('no retry when there is no evidence at all (canned fallback, cleaned.length===0)', async () => {
    let callIdx = 0;
    const synthFn = async (): Promise<SynthesizeOutput> => {
      callIdx++;
      return makeSynthOut(BELOW_FLOOR_PCM);
    };
    const embedFn = async (): Promise<Float32Array> => axisVec(0, 0);

    const result = await auditionCentroid(CHARACTER, { synthFn, embedFn, targetN: 2, margin: 0 });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('too-short');
    // No retries attempted — exactly 2 primary calls (targetN + margin=2), not 4.
    expect(callIdx).toBe(2);
  });

  it('no retry when there is exactly one distinct evidence quote (cleaned.length===1)', async () => {
    const oneQuoteCharacter: AuditionCharacter = {
      ...CHARACTER,
      hint: { evidence: ['The only quote this character has.'] },
    };
    let callIdx = 0;
    const synthFn = async (): Promise<SynthesizeOutput> => {
      callIdx++;
      return makeSynthOut(BELOW_FLOOR_PCM);
    };
    const embedFn = async (): Promise<Float32Array> => axisVec(0, 0);

    const result = await auditionCentroid(oneQuoteCharacter, { synthFn, embedFn, targetN: 2, margin: 0 });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('too-short');
    expect(callIdx).toBe(2); // no doubled retry calls
  });

  it('cycles through fewer-than-target distinct evidence quotes', async () => {
    const synthCallTexts: string[] = [];
    const synthFn = async (input: { text: string }): Promise<SynthesizeOutput> => {
      synthCallTexts.push(input.text);
      return makeSynthOut(ABOVE_FLOOR_PCM);
    };
    let embedIdx = 0;
    const embedFn = async (): Promise<Float32Array> => axisVec(0, embedIdx++);

    await auditionCentroid(CHARACTER_WITH_EVIDENCE, { synthFn, embedFn, targetN: 5, margin: 0 });

    const cleaned = [...CHARACTER_WITH_EVIDENCE.hint!.evidence!].sort((a, b) => b.length - a.length);
    // 5 slots cycling through 3 distinct quotes: q0, q1, q2, q0, q1.
    expect(synthCallTexts).toEqual([cleaned[0], cleaned[1], cleaned[2], cleaned[0], cleaned[1]]);
  });

  it('falls back to the canned buildSampleText line when there is no evidence at all', async () => {
    const synthCallTexts: string[] = [];
    const synthFn = async (input: { text: string }): Promise<SynthesizeOutput> => {
      synthCallTexts.push(input.text);
      return makeSynthOut(ABOVE_FLOOR_PCM);
    };
    const embedFn = async (): Promise<Float32Array> => axisVec(0, 0);

    await auditionCentroid(CHARACTER, { synthFn, embedFn, targetN: 2, margin: 0 });

    expect(synthCallTexts.length).toBe(2);
    expect(synthCallTexts[0]).toBe(synthCallTexts[1]);
    expect(synthCallTexts[0].length).toBeGreaterThan(0);
  });

  it('returns null when synthFn throws (sidecar unavailable)', async () => {
    const synthFn = async (): Promise<SynthesizeOutput> => {
      throw new Error('sidecar down');
    };
    const embedFn = async (): Promise<Float32Array> => axisVec(0, 0);

    const result = await auditionCentroid(CHARACTER, { synthFn, embedFn });

    expect(result).toBeNull();
  });

  it('returns null when embedFn throws mid-loop (sidecar unavailable)', async () => {
    const synthFn = async (): Promise<SynthesizeOutput> => makeSynthOut(ABOVE_FLOOR_PCM);
    let embedCallCount = 0;
    const embedFn = async (): Promise<Float32Array> => {
      embedCallCount++;
      if (embedCallCount === 3) throw new Error('sidecar embed unavailable');
      return axisVec(0, embedCallCount);
    };

    const result = await auditionCentroid(CHARACTER, { synthFn, embedFn, targetN: 5, margin: 0 });

    expect(result).toBeNull();
  });

  it('bimodal blend discards anchors and tops up the ALREADY-RENDERED synthetics within the shared 8-render cap (round-2 cost-blowup regression)', async () => {
    let callIdx = 0;
    const synthFn = async (): Promise<SynthesizeOutput> => {
      callIdx++;
      return makeSynthOut(ABOVE_FLOOR_PCM);
    };
    let embedIdx = 0;
    // Every synthetic render embeds into axis-1's cluster — orthogonal to the
    // axis-0 anchor below, guaranteed to trip BIMODAL_GAP_THRESHOLD. A 1
    // anchor : 3 synthetic split is deliberately ASYMMETRIC — an even split
    // (e.g. 2:2) can leave the weighted centroid equidistant from both
    // clusters, producing near-identical cosines-to-centroid on both sides
    // and no detectable gap. The proven fixture this mirrors (centroid.test.ts,
    // "detects bimodality when two clear clusters are present") is itself
    // asymmetric (12 vs 8) for the same reason.
    const embedFn = async (): Promise<Float32Array> => axisVec(1, embedIdx++);

    const existingAnchors = [axisVec(0, 0)]; // 1 anchor, axis 0
    const result = await auditionCentroid(CHARACTER, {
      synthFn,
      embedFn,
      targetN: 4,
      margin: 2, // budget = 6
      existingAnchors,
    });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('audition');
    // Phase A: deficit=3 (target 4 - 1 anchor), reaches target at 3 synth
    // calls (1 anchor + 3 synthetics = 4 = target). Blend comes back bimodal
    // (1:3 split) → anchor dropped, phase B tops up the 3 already-rendered
    // synthetics with 1 more (3+1=4=target). Total 4 synth calls — well
    // inside the 6-call cap, and the regression invariant: NEVER exceeds
    // targetN+margin.
    expect(callIdx).toBe(4);
    expect(callIdx).toBeLessThanOrEqual(6);
    expect(result!.embeddings.length).toBe(4);
  });

  it('a resulting synthetic-only pool is used as-is with no second bimodal check (documented, pre-existing limitation)', async () => {
    // Same setup as the regression test above — the fallback pool built from
    // ONLY axis-1 synthetics is internally uniform (not bimodal), so this
    // just confirms the call succeeds and returns 'audition' without a
    // second buildCentroid-on-the-fallback bimodal branch to fall into.
    let embedIdx = 0;
    const synthFn = async (): Promise<SynthesizeOutput> => makeSynthOut(ABOVE_FLOOR_PCM);
    const embedFn = async (): Promise<Float32Array> => axisVec(1, embedIdx++);
    const existingAnchors = [axisVec(0, 0)];

    const result = await auditionCentroid(CHARACTER, {
      synthFn,
      embedFn,
      targetN: 4,
      margin: 2,
      existingAnchors,
    });

    expect(result!.kind).toBe('audition');
  });

  it('bimodal fallback that still falls short after exhausting the shared cap → too-short, cap never exceeded (round-3 regression)', async () => {
    let callIdx = 0;
    const synthFn = async (): Promise<SynthesizeOutput> => {
      callIdx++;
      // Calls 1-2 fail the floor (phase A), 3-4 succeed (phase A), 5-7
      // succeed (phase B top-up), call 8 fails (phase B) — leaving the
      // fallback pool 1 short of target once the 8-call cap is hit.
      const isBelow = callIdx <= 2 || callIdx === 8;
      return makeSynthOut(isBelow ? BELOW_FLOOR_PCM : ABOVE_FLOOR_PCM);
    };
    let embedIdx = 0;
    const embedFn = async (): Promise<Float32Array> => axisVec(1, embedIdx++);

    const existingAnchors = [axisVec(0, 0), axisVec(0, 1), axisVec(0, 2), axisVec(0, 3)]; // 4 anchors
    const result = await auditionCentroid(CHARACTER, {
      synthFn,
      embedFn,
      targetN: 6,
      margin: 2, // budget = 8
      existingAnchors,
    });

    expect(result).not.toBeNull();
    expect(result!.kind).toBe('too-short');
    // Exactly the 8-call cap — never exceeded chasing the unreachable target.
    expect(callIdx).toBe(8);
  });

  // ── A36 — syntheticOnly discriminator ──────────────────────────────────────
  // The structural marker aggregate.ts keys the synthetic-only severity band
  // off (score.ts's SYNTHETIC_ONLY_CUTOFFS): true iff the RETURNED pool
  // contains no real in-book anchors, regardless of which phase produced it.

  it('syntheticOnly=false when real anchors alone already meet target (no new renders)', async () => {
    const synthFn = async (): Promise<SynthesizeOutput> => makeSynthOut(ABOVE_FLOOR_PCM);
    const embedFn = async (): Promise<Float32Array> => axisVec(0, 0);
    const existingAnchors = [axisVec(0, 0), axisVec(0, 1), axisVec(0, 2)];

    const result = await auditionCentroid(CHARACTER, { synthFn, embedFn, targetN: 3, margin: 1, existingAnchors });

    expect(result!.syntheticOnly).toBe(false);
  });

  it('syntheticOnly=false when real anchors are blended with new synthetic top-up renders', async () => {
    const synthFn = async (): Promise<SynthesizeOutput> => makeSynthOut(ABOVE_FLOOR_PCM);
    let embedIdx = 0;
    const embedFn = async (): Promise<Float32Array> => axisVec(0, embedIdx++);
    const existingAnchors = [axisVec(0, 0)]; // partial — tops up with new renders

    const result = await auditionCentroid(CHARACTER, { synthFn, embedFn, targetN: 3, margin: 1, existingAnchors });

    expect(result!.kind).toBe('audition');
    expect(result!.syntheticOnly).toBe(false);
  });

  it('syntheticOnly=true when there are zero anchors to begin with (Phase A, pool is entirely new renders)', async () => {
    const synthFn = async (): Promise<SynthesizeOutput> => makeSynthOut(ABOVE_FLOOR_PCM);
    let embedIdx = 0;
    const embedFn = async (): Promise<Float32Array> => axisVec(0, embedIdx++);

    const result = await auditionCentroid(CHARACTER, { synthFn, embedFn, targetN: 3, margin: 1 });

    expect(result!.kind).toBe('audition');
    expect(result!.syntheticOnly).toBe(true);
  });

  it('syntheticOnly=true on a too-short outcome with zero anchors', async () => {
    const synthFn = async (): Promise<SynthesizeOutput> => makeSynthOut(BELOW_FLOOR_PCM);
    const embedFn = async (): Promise<Float32Array> => axisVec(0, 0);

    const result = await auditionCentroid(CHARACTER, { synthFn, embedFn, targetN: 2, margin: 0 });

    expect(result!.kind).toBe('too-short');
    expect(result!.syntheticOnly).toBe(true);
  });

  it('syntheticOnly=true after a Phase B bimodal blend drops the real anchors (the register\'s own A36 shape)', async () => {
    const synthFn = async (): Promise<SynthesizeOutput> => makeSynthOut(ABOVE_FLOOR_PCM);
    let embedIdx = 0;
    const embedFn = async (): Promise<Float32Array> => axisVec(1, embedIdx++);
    const existingAnchors = [axisVec(0, 0)]; // 1 anchor, dropped once bimodal trips

    const result = await auditionCentroid(CHARACTER, {
      synthFn,
      embedFn,
      targetN: 4,
      margin: 2,
      existingAnchors,
    });

    expect(result!.kind).toBe('audition');
    // Phase B's fallback pool is synthetics only — the anchor was discarded.
    expect(result!.syntheticOnly).toBe(true);
  });

  it('respects targetN/margin overrides — a wider margin absorbs more floor failures before giving up', async () => {
    let callIdx = 0;
    const synthFn = async (): Promise<SynthesizeOutput> => {
      const isFirst = callIdx === 0;
      callIdx++;
      return makeSynthOut(isFirst ? BELOW_FLOOR_PCM : ABOVE_FLOOR_PCM);
    };
    let embedIdx = 0;
    const embedFn = async (): Promise<Float32Array> => axisVec(0, embedIdx++);

    // targetN=2, margin=1: slot 0 fails, slots 1-2 succeed → reaches target
    // using the full deficit(2)+margin(1)=3 budget.
    const result = await auditionCentroid(CHARACTER, { synthFn, embedFn, targetN: 2, margin: 1 });

    expect(result!.kind).toBe('audition');
    expect(callIdx).toBe(3);
  });

  /* #1951 (M4, seam 2) — the reference must be rendered under the same
     language the chapter was, or a cloned Qwen voice's English-manifest
     audition becomes a false-drift generator for every non-English book. */
  describe('#1951 — language/cloned reach every synth call', () => {
    type SynthArgs = { language?: string; cloned?: boolean };

    async function capture(character: AuditionCharacter, pcm = ABOVE_FLOOR_PCM) {
      const calls: SynthArgs[] = [];
      const synthFn = async (input: SynthArgs): Promise<SynthesizeOutput> => {
        calls.push({ language: input.language, cloned: input.cloned });
        return makeSynthOut(pcm);
      };
      let i = 0;
      const embedFn = async (): Promise<Float32Array> => axisVec(0, i++);
      await auditionCentroid(character, { synthFn, embedFn, targetN: 2, margin: 0 });
      return calls;
    }

    it('stamps the book language and cloned flag on the primary render', async () => {
      const calls = await capture({ ...CHARACTER, language: 'de', cloned: true });
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) {
        expect(c.language).toBe('de');
        expect(c.cloned).toBe(true);
      }
    });

    /* The duration-floor retry is a SECOND synth call. Missing the pair there
       would render half a too-short character's pool in the wrong language —
       precisely the mixed pool that corrupts a centroid. */
    it('stamps them on the duration-floor retry render too', async () => {
      const calls = await capture(
        { ...CHARACTER_WITH_EVIDENCE, language: 'de', cloned: true },
        BELOW_FLOOR_PCM,
      );
      // Under-floor renders trigger the at-most-once retry per slot.
      expect(calls.length).toBeGreaterThan(2);
      for (const c of calls) {
        expect(c.language).toBe('de');
        expect(c.cloned).toBe(true);
      }
    });

    /* Never a guessed default: an unknown book language must leave the key
       ABSENT so `resolveWireLanguage` short-circuits and the voice's own
       manifest language stands — byte-identical to pre-#1951 behaviour. */
    it('omits the keys entirely when the character carries neither', async () => {
      const calls = await capture(CHARACTER);
      for (const c of calls) {
        expect(c.language).toBeUndefined();
        expect(c.cloned).toBeUndefined();
      }
    });
  });
});

describe('the audition renders name themselves in the server log (#5532)', () => {
  let order: string[];
  let lines: string[];
  let synthCalls: number;
  let embedIdx: number;
  let logSpy: ReturnType<typeof vi.spyOn>;

  const synthFn = async (): Promise<SynthesizeOutput> => {
    order.push('synth');
    synthCalls++;
    return makeSynthOut(ABOVE_FLOOR_PCM);
  };
  const embedFn = async (): Promise<Float32Array> => axisVec(0, embedIdx++);
  const referenceLines = () => lines.filter((l) => l.includes('speaker-check reference'));

  beforeEach(() => {
    order = [];
    lines = [];
    synthCalls = 0;
    embedIdx = 0;
    logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      order.push('log');
      lines.push(args.join(' '));
    });
  });
  afterEach(() => {
    logSpy.mockRestore();
  });

  it('names voice, tier and budget before the first render when there are no anchors', async () => {
    await auditionCentroid(CHARACTER, { synthFn, embedFn });

    expect(referenceLines()).toHaveLength(1);
    const [line] = referenceLines();
    expect(line).toContain('[render-integrity] speaker-check reference');
    expect(line).toContain(`up to ${AUDITION_POOL_TARGET_N + AUDITION_POOL_MARGIN} audition clip(s)`);
    expect(line).toContain('voice af_sarah');
    expect(line).toContain('coqui-xtts-v2');
    expect(line).toContain('0 real anchor(s) from the book used');
    expect(line).not.toContain('in total if the blend');
    expect(order[0]).toBe('log');
  });

  it('counts the real anchors and shrinks the stated budget by them', async () => {
    const existingAnchors = [axisVec(0, 0), axisVec(0, 1)];

    await auditionCentroid(CHARACTER, { synthFn, embedFn, existingAnchors });

    expect(referenceLines()).toHaveLength(1);
    expect(referenceLines()[0]).toContain(
      "up to 6 audition clip(s) of voice af_sarah on coqui-xtts-v2 (2 real anchor(s) from the book used; 8 in total if the blend with the book's lines splits).",
    );
  });

  it('states the total ceiling that a split blend can render up to', async () => {
    const existingAnchors = Array.from({ length: 4 }, (_, i) => axisVec(0, i));
    const splitEmbedFn = async (): Promise<Float32Array> => axisVec(1, embedIdx++);

    await auditionCentroid(CHARACTER, { synthFn, embedFn: splitEmbedFn, existingAnchors });

    expect(synthCalls).toBe(6);
    expect(referenceLines()).toHaveLength(1);
    expect(referenceLines()[0]).toContain('up to 4 audition clip(s) of voice');
    expect(referenceLines()[0]).toContain('; 8 in total if the blend');
    expect(synthCalls).toBeLessThanOrEqual(AUDITION_POOL_TARGET_N + AUDITION_POOL_MARGIN);
  });

  describe('with evidence quotes, an under-floor clip is retried (a second /synthesize call)', () => {
    const withQuotes: AuditionCharacter = { ...CHARACTER, hint: { evidence: ['No.', 'Yes, sir.', 'Go on.'] } };
    const statedCalls = (line: string): number => Number(/up to (\d+) \/synthesize calls/.exec(line)?.[1]);

    it('states a /synthesize bound that holds when every clip retries and clears the floor', async () => {
      let n = 0;
      const shortThenLong = async (): Promise<SynthesizeOutput> => {
        synthCalls++;
        return makeSynthOut(n++ % 2 === 0 ? BELOW_FLOOR_PCM : ABOVE_FLOOR_PCM);
      };

      await auditionCentroid(withQuotes, { synthFn: shortThenLong, embedFn });

      expect(referenceLines()).toHaveLength(1);
      expect(referenceLines()[0]).toContain('retried once with a longer line');
      expect(synthCalls).toBeGreaterThan(AUDITION_POOL_TARGET_N + AUDITION_POOL_MARGIN - 1);
      expect(synthCalls).toBeLessThanOrEqual(statedCalls(referenceLines()[0]));
    });

    it('states a /synthesize bound that holds when nothing ever clears the floor', async () => {
      const alwaysShort = async (): Promise<SynthesizeOutput> => {
        synthCalls++;
        return makeSynthOut(BELOW_FLOOR_PCM);
      };

      await auditionCentroid(withQuotes, { synthFn: alwaysShort, embedFn });

      expect(synthCalls).toBe(16);
      expect(synthCalls).toBeLessThanOrEqual(statedCalls(referenceLines()[0]));
    });

    it('states the bound for the blend that splits too', async () => {
      // 2 anchors on axis 0, renders on axis 1: the blend splits, so phase B runs.
      // The first two clips never clear the floor (4 calls), the rest retry once
      // and clear it, so phase A spends its whole 6 clips (12 calls) and phase B
      // tops up 2 more (4 calls): 16, past the 12 a phase-A-only bound would state.
      const existingAnchors = [axisVec(0, 0), axisVec(0, 1)];
      let n = 0;
      const splitEmbedFn = async (): Promise<Float32Array> => axisVec(1, embedIdx++);
      const failTwiceThenShortLong = async (): Promise<SynthesizeOutput> => {
        const call = synthCalls++;
        return makeSynthOut(call >= 4 && n++ % 2 === 1 ? ABOVE_FLOOR_PCM : BELOW_FLOOR_PCM);
      };

      const result = await auditionCentroid(withQuotes, {
        synthFn: failTwiceThenShortLong,
        embedFn: splitEmbedFn,
        existingAnchors,
      });

      expect(result?.syntheticOnly).toBe(true);
      expect(referenceLines()).toHaveLength(1);
      expect(synthCalls).toBe(16);
      expect(statedCalls(referenceLines()[0])).toBe(16);
    });

    it('states the bound on the phase B line a split full anchor pool starts', async () => {
      const existingAnchors = Array.from({ length: 9 }, (_, i) => axisVec(i < 5 ? 0 : 3, i));

      await auditionCentroid(withQuotes, { synthFn, embedFn, existingAnchors });

      expect(referenceLines()).toHaveLength(1);
      expect(referenceLines()[0]).toContain('split two ways');
      expect(statedCalls(referenceLines()[0])).toBe(2 * (AUDITION_POOL_TARGET_N + AUDITION_POOL_MARGIN));
    });

    it('adds no retry note when there is no second quote to retry with', async () => {
      await auditionCentroid(CHARACTER, { synthFn, embedFn });
      expect(referenceLines()[0]).not.toContain('/synthesize');
    });

    it('adds no retry note for a single quote, which can never retry', async () => {
      const oneQuote: AuditionCharacter = { ...CHARACTER, hint: { evidence: ['Yes, sir.'] } };
      const splitAnchors = Array.from({ length: 9 }, (_, i) => axisVec(i < 5 ? 0 : 3, i));

      await auditionCentroid(oneQuote, { synthFn, embedFn });
      await auditionCentroid(oneQuote, { synthFn, embedFn, existingAnchors: splitAnchors });

      expect(referenceLines()).toHaveLength(2);
      for (const line of referenceLines()) expect(line).not.toContain('/synthesize');
    });
  });

  it('says nothing when the pool is already full and nothing renders', async () => {
    const existingAnchors = Array.from({ length: AUDITION_POOL_TARGET_N }, (_, i) => axisVec(0, i));

    await auditionCentroid(CHARACTER, { synthFn, embedFn, existingAnchors });

    expect(referenceLines()).toHaveLength(0);
    expect(synthCalls).toBe(0);
  });

  it('names the renders a split full anchor pool starts, before the first one', async () => {
    const existingAnchors = Array.from({ length: 9 }, (_, i) => axisVec(i < 5 ? 0 : 3, i));

    await auditionCentroid(CHARACTER, { synthFn, embedFn, existingAnchors });

    expect(synthCalls).toBe(6);
    expect(referenceLines()).toHaveLength(1);
    expect(referenceLines()[0]).toContain('up to 8 audition clip(s)');
    expect(referenceLines()[0]).toContain('9 real anchor(s)');
    expect(order[0]).toBe('log');
  });
});

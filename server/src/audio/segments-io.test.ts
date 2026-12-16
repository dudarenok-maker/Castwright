/* Unit tests for the segments-file readers — focused on the fe-16
   `collectRenderedFallbackEngines` aggregator (Qwen → Kokoro render-time
   fallback, surfaced as the cast Status "Fallback (Kokoro)" pill). */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isAdmittedSegmentsFile,
  collectOrphanedCharacterFallbacks,
  collectRenderedFallbackEngines,
  collectRenderedInstructHashesByChapter,
  collectRenderedQwenVoiceNames,
  collectRenderedSpeakerMaps,
  collectRenderedTextHashesByChapter,
  renderedSegmentVoices,
  textHashForStale,
} from './segments-io.js';
import type { CastIdHistory } from '../store/cast-id-history.js';

let bookDir: string;

const chapters = [
  { id: 1, slug: '01-one' },
  { id: 2, slug: '02-two' },
];

function writeSegments(slug: string, characterSnapshots: Record<string, object>) {
  writeFileSync(
    join(bookDir, 'audio', `${slug}.segments.json`),
    JSON.stringify({ chapterId: Number(slug.slice(0, 2)), characterSnapshots }),
  );
}

/** #2023 — write a segments.json with a raw `segments[]` array (rather than
    `characterSnapshots`), for the orphaned-characterId aggregator, which
    reads per-SEGMENT fields, not the per-character snapshot map. */
function writeSegmentsArray(slug: string, segments: Array<Record<string, unknown>>) {
  writeFileSync(
    join(bookDir, 'audio', `${slug}.segments.json`),
    JSON.stringify({ chapterId: Number(slug.slice(0, 2)), segments }),
  );
}

/** #2129 — the same shape as `writeSegmentsArray`, plus the render-time
    `castHistorySeq` stamp `isAudioCurrent` compares against the id-history
    markers. `undefined` (the default) omits the field entirely from the
    written JSON, mirroring a pre-#2128 render that predates the stamp. */
function writeSegmentsArrayWithSeq(
  slug: string,
  castHistorySeq: number | undefined,
  segments: Array<Record<string, unknown>>,
) {
  writeFileSync(
    join(bookDir, 'audio', `${slug}.segments.json`),
    JSON.stringify({ chapterId: Number(slug.slice(0, 2)), castHistorySeq, segments }),
  );
}

beforeEach(() => {
  bookDir = mkdtempSync(join(tmpdir(), 'segments-io-test-'));
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
});

afterEach(() => {
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('collectRenderedFallbackEngines (fe-16)', () => {
  it('maps a character to kokoro when any rendered chapter stamped the fallback', async () => {
    writeSegments('01-one', {
      wren: { voiceEngine: 'kokoro', renderedFallbackEngine: 'kokoro' },
      marlow: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-marlow' },
    });
    await expect(collectRenderedFallbackEngines(bookDir, chapters)).resolves.toEqual({
      wren: 'kokoro',
    });
  });

  it('wins "any chapter fell back" over a clean render in another chapter', async () => {
    writeSegments('01-one', {
      wren: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-wren' },
    });
    writeSegments('02-two', {
      wren: { voiceEngine: 'kokoro', renderedFallbackEngine: 'kokoro' },
    });
    await expect(collectRenderedFallbackEngines(bookDir, chapters)).resolves.toEqual({
      wren: 'kokoro',
    });
  });

  it('returns an empty map when nothing fell back', async () => {
    writeSegments('01-one', {
      marlow: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-marlow' },
    });
    await expect(collectRenderedFallbackEngines(bookDir, chapters)).resolves.toEqual({});
  });

  it('returns an empty map when no audio dir / segments exist', async () => {
    rmSync(join(bookDir, 'audio'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await expect(collectRenderedFallbackEngines(bookDir, chapters)).resolves.toEqual({});
  });

  it('does not interfere with the Qwen voice-name aggregator', async () => {
    writeSegments('01-one', {
      marlow: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-marlow' },
      wren: { voiceEngine: 'kokoro', renderedFallbackEngine: 'kokoro' },
    });
    await expect(collectRenderedQwenVoiceNames(bookDir, chapters)).resolves.toEqual(
      new Set(['qwen-marlow']),
    );
  });
});

describe('collectRenderedQwenVoiceNames per-line voices (#3362)', () => {
  function writeChapter(snapshots: Record<string, object>, segments?: Array<Record<string, unknown>>) {
    writeFileSync(
      join(bookDir, 'audio', '01-one.segments.json'),
      JSON.stringify({ chapterId: 1, characterSnapshots: snapshots, segments }),
    );
  }
  const qwenSnap = { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-new' };

  it('keeps BOTH voices of a mixed-voice chapter (partial re-record after a voice change)', async () => {
    /* The snapshot is last-wins: it names only the NEW voice while the lines
       that were not re-recorded are still in the OLD one. */
    writeChapter({ wren: qwenSnap }, [
      { characterId: 'wren', resolvedCharacterId: 'wren', voiceName: 'qwen-old' },
      { characterId: 'wren', resolvedCharacterId: 'wren', voiceName: 'qwen-new' },
    ]);
    await expect(collectRenderedQwenVoiceNames(bookDir, chapters)).resolves.toEqual(
      new Set(['qwen-old', 'qwen-new']),
    );
  });

  it('falls back to the snapshot voice when no line carries a stamp (legacy chapter)', async () => {
    writeChapter({ wren: qwenSnap }, [{ characterId: 'wren', sentenceIds: [1] }]);
    await expect(collectRenderedQwenVoiceNames(bookDir, chapters)).resolves.toEqual(
      new Set(['qwen-new']),
    );
  });

  it('ignores Kokoro-fallback lines and lines of other characters', async () => {
    /* Marlow's snapshot is Qwen too but carries no stamped line of its own
       under wren's key; wren's result must not absorb marlow's voice. */
    writeChapter({ wren: qwenSnap, marlow: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-marlow' } }, [
      { characterId: 'wren', voiceName: 'af_fallback', renderedFallbackEngine: 'kokoro' },
      { characterId: 'wren', voiceName: 'qwen-new' },
    ]);
    await expect(collectRenderedQwenVoiceNames(bookDir, chapters)).resolves.toEqual(
      new Set(['qwen-new', 'qwen-marlow']),
    );
  });

  it('keeps a Qwen voice still on stamped lines after the character switched to Kokoro (#3362 pass 11)', async () => {
    /* Qwen -> Kokoro switch, then ONE of three lines re-recorded: the snapshot
       is last-wins ({kokoro, af_bella}) but two lines are still in qwen-wrenA.
       The old snapshot-engine gate dropped them, so the Qwen card read
       "Designed" with two thirds of the chapter audible in that voice. */
    writeChapter({ wren: { voiceEngine: 'kokoro', resolvedVoiceName: 'af_bella' } }, [
      { characterId: 'wren', resolvedCharacterId: 'wren', voiceName: 'qwen-wrenA' },
      { characterId: 'wren', resolvedCharacterId: 'wren', voiceName: 'qwen-wrenA' },
      { characterId: 'wren', resolvedCharacterId: 'wren', voiceName: 'af_bella' },
    ]);
    const names = await collectRenderedQwenVoiceNames(bookDir, chapters);
    expect(names.has('qwen-wrenA')).toBe(true);
  });

  it('does not use a non-Qwen snapshot voice on the legacy fallback', async () => {
    writeChapter({ wren: { voiceEngine: 'kokoro', resolvedVoiceName: 'af_bella' } }, [
      { characterId: 'wren', sentenceIds: [1] },
    ]);
    await expect(collectRenderedQwenVoiceNames(bookDir, chapters)).resolves.toEqual(new Set());
  });
});

describe('renderedSegmentVoices voice-name preference (#1972)', () => {
  it('prefers baseVoiceName (pre-emotion-variant) over voiceName', () => {
    expect(
      renderedSegmentVoices(
        [{ characterId: 'wren', voiceName: 'qwen-wren__angry', baseVoiceName: 'qwen-wren' }],
        'wren',
      ),
    ).toEqual(['qwen-wren']);
  });

  it('falls back to voiceName when baseVoiceName is absent', () => {
    expect(
      renderedSegmentVoices([{ characterId: 'wren', voiceName: 'qwen-wren' }], 'wren'),
    ).toEqual(['qwen-wren']);
  });
});

describe('collectOrphanedCharacterFallbacks (#2023 Piece 1, widened #2040 Wave 3 task 16, #2092/#2089 task 3)', () => {
  const liveCast = [{ id: 'narrator' }, { id: 'mairin' }];

  /* Small helper mirroring cast-resolve.test.ts's `h` — this collector now
     takes the WHOLE loaded `CastIdHistory` shape (#2092/#2089 task 3) rather
     than a bare supersededBy map plus a separately-threaded rejected array.
     #2129 — widened to the FULL `CastIdHistory` type (including `schema`),
     matching the collector's own Task 7 widening; every test in this
     describe block resolves through `resolution`/`rejectedAgainst` only
     (never `isAudioCurrent`'s seq/history markers), so omitting
     `seq`/`recordedAtSeq` here is fine — those tests read `'unknown'`/
     `false` off the predicate's early branches, same as before this task. */
  function h(
    supersededBy: Record<string, string> = {},
    extra?: { rejected?: string[]; rejectedPairs?: Array<{ from: string; to: string }> },
  ): CastIdHistory {
    return { schema: 1, supersededBy, ...extra };
  }

  it('maps an orphaned characterId to who actually rendered it + the voice used, tagged unresolved', async () => {
    writeSegmentsArray('01-one', [
      {
        characterId: 'mayrin',
        sentenceIds: [1],
        renderedFallbackCharacterId: 'narrator',
        voiceName: 'qwen-oduvan',
        baseVoiceName: 'qwen-oduvan',
      },
      { characterId: 'narrator', sentenceIds: [2], voiceName: 'qwen-oduvan' },
    ]);
    // 'mayrin' has no cast entry, no history entry, and doesn't normalise-match
    // 'mairin' (letters differ, not just separators) — genuinely unresolved.
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, liveCast, h()),
    ).resolves.toEqual({
      mayrin: {
        characterId: 'narrator',
        voiceName: 'qwen-oduvan',
        resolution: 'unresolved',
        resolvedCharacterId: undefined,
        segments: 1,
        audioCurrent: false,
        rejectedAgainst: undefined,
      },
    });
  });

  it('omits voiceName when the render recorded none', async () => {
    writeSegmentsArray('01-one', [
      { characterId: 'coalfall', sentenceIds: [1], renderedFallbackCharacterId: 'narrator' },
    ]);
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, liveCast, h()),
    ).resolves.toEqual({
      coalfall: {
        characterId: 'narrator',
        voiceName: undefined,
        resolution: 'unresolved',
        resolvedCharacterId: undefined,
        segments: 1,
        audioCurrent: false,
        rejectedAgainst: undefined,
      },
    });
  });

  it('returns an empty map when nothing was substituted', async () => {
    writeSegmentsArray('01-one', [
      { characterId: 'narrator', sentenceIds: [1], voiceName: 'qwen-oduvan' },
    ]);
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, liveCast, h()),
    ).resolves.toEqual({});
  });

  it('returns an empty map when no audio dir / segments exist', async () => {
    rmSync(join(bookDir, 'audio'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, liveCast, h()),
    ).resolves.toEqual({});
  });

  it('does not collide with collectRenderedFallbackEngines\'s cast-id keyspace', async () => {
    // Same chapter renders BOTH a real cast character's Qwen→Kokoro engine
    // fallback (keyed by its own cast id, in characterSnapshots) and an
    // orphaned-id substitution (keyed by the orphaned id, in segments[]) —
    // the two aggregators must read their own disjoint parts and never clash.
    writeFileSync(
      join(bookDir, 'audio', '01-one.segments.json'),
      JSON.stringify({
        chapterId: 1,
        characterSnapshots: { wren: { voiceEngine: 'kokoro', renderedFallbackEngine: 'kokoro' } },
        segments: [
          { characterId: 'ghost-character', sentenceIds: [1], renderedFallbackCharacterId: 'narrator' },
        ],
      }),
    );
    await expect(collectRenderedFallbackEngines(bookDir, chapters)).resolves.toEqual({
      wren: 'kokoro',
    });
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, liveCast, h()),
    ).resolves.toEqual({
      'ghost-character': {
        characterId: 'narrator',
        voiceName: undefined,
        resolution: 'unresolved',
        resolvedCharacterId: undefined,
        segments: 1,
        audioCurrent: false,
        rejectedAgainst: undefined,
      },
    });
  });

  it('reports a segment with no renderedFallbackCharacterId stamp at all (pre-#2023 render, the 188-segment case)', async () => {
    // Measured across all 20 books: 188 orphaned segments, 0 carrying the
    // #2023 stamp. The old gate (`!s.renderedFallbackCharacterId`) skipped
    // every one of them. This is the case the widening exists to fix.
    writeSegmentsArray('01-one', [{ characterId: 'timkin', sentenceIds: [1] }]);
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, liveCast, h()),
    ).resolves.toEqual({
      timkin: {
        characterId: undefined,
        voiceName: undefined,
        resolution: 'unresolved',
        resolvedCharacterId: undefined,
        segments: 1,
        audioCurrent: false,
        rejectedAgainst: undefined,
      },
    });
  });

  it('tags a segment resolved through the id-history side-table as alias', async () => {
    // 'mayrin' was retired in favour of the live 'mairin' row.
    writeSegmentsArray('01-one', [{ characterId: 'mayrin', sentenceIds: [1] }]);
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, liveCast, h({ mayrin: 'mairin' })),
    ).resolves.toEqual({
      mayrin: {
        characterId: undefined,
        voiceName: undefined,
        resolution: 'alias',
        resolvedCharacterId: 'mairin',
        segments: 1,
        audioCurrent: 'unknown',
        rejectedAgainst: undefined,
      },
    });
  });

  it('tags a segment resolved only through separator/case normalisation as normalised', async () => {
    // 'the_mairin' normalises to the same key as the live 'the-mairin' row —
    // no history entry involved.
    writeSegmentsArray('01-one', [{ characterId: 'the_mairin', sentenceIds: [1] }]);
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, [{ id: 'the-mairin' }], h()),
    ).resolves.toEqual({
      the_mairin: {
        characterId: undefined,
        voiceName: undefined,
        resolution: 'normalised',
        resolvedCharacterId: 'the-mairin',
        segments: 1,
        audioCurrent: 'unknown',
        rejectedAgainst: undefined,
      },
    });
  });

  it('tier 3 (live normalised id) beats tier 4 (unrelated normalised history entry) — CRITICAL repro', async () => {
    // #2040 Wave 3 review round 1 CRITICAL. 'the-mairin' is a live cast id
    // (tier 3, normalised). A DIFFERENT, unrelated history entry
    // ('the_Mairin' -> 'wren') also normalises to the same key (tier 4). The
    // resolver's own precedence must pick tier 3 — the collector must tag
    // this 'normalised' resolving onto 'the-mairin', NOT 'alias' resolving
    // onto 'wren' via the coincidentally-matching history entry.
    const cast = [{ id: 'wren' }, { id: 'the-mairin' }];
    writeSegmentsArray('01-one', [{ characterId: 'the-Mairin', sentenceIds: [1] }]);
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, cast, h({ the_Mairin: 'wren' })),
    ).resolves.toEqual({
      'the-Mairin': {
        characterId: undefined,
        voiceName: undefined,
        resolution: 'normalised',
        resolvedCharacterId: 'the-mairin',
        segments: 1,
        audioCurrent: 'unknown',
        rejectedAgainst: undefined,
      },
    });
  });

  it('never reports a segment whose characterId is an exact live cast id', async () => {
    writeSegmentsArray('01-one', [{ characterId: 'mairin', sentenceIds: [1] }]);
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, liveCast, h()),
    ).resolves.toEqual({});
  });

  it('an alias whose history target is no longer live does not resolve, and is unresolved', async () => {
    // The history entry points at 'deleted-char', which isn't in liveCast —
    // buildCastResolver drops history entries with a dead target, so this
    // must fall through to unresolved rather than being reported as an alias.
    writeSegmentsArray('01-one', [{ characterId: 'ghost', sentenceIds: [1] }]);
    await expect(
      collectOrphanedCharacterFallbacks(
        bookDir,
        chapters,
        liveCast,
        h({ ghost: 'deleted-char' }),
      ),
    ).resolves.toEqual({
      ghost: {
        characterId: undefined,
        voiceName: undefined,
        resolution: 'unresolved',
        resolvedCharacterId: undefined,
        segments: 1,
        audioCurrent: false,
        rejectedAgainst: undefined,
      },
    });
  });

  it('reports a rejected id (legacy id-wide `rejected`) as unresolved even though its history entry would otherwise resolve it (#2040 Task 17)', async () => {
    // 'mayrin' is retired to the live 'mairin' row (would tag 'alias' per the
    // dedicated test above) — but the user has rejected this exact
    // reconciliation, so the collector must report it unresolved on the very
    // next hydrate rather than continuing to show the match the user said was
    // wrong.
    writeSegmentsArray('01-one', [{ characterId: 'mayrin', sentenceIds: [1] }]);
    await expect(
      collectOrphanedCharacterFallbacks(
        bookDir,
        chapters,
        liveCast,
        h({ mayrin: 'mairin' }, { rejected: ['mayrin'] }),
      ),
    ).resolves.toEqual({
      mayrin: {
        characterId: undefined,
        voiceName: undefined,
        resolution: 'unresolved',
        resolvedCharacterId: undefined,
        segments: 1,
        audioCurrent: false,
        rejectedAgainst: undefined,
      },
    });
  });

  it('does not reject an id absent from the legacy `rejected` list, even when other ids are rejected', async () => {
    writeSegmentsArray('01-one', [{ characterId: 'mayrin', sentenceIds: [1] }]);
    await expect(
      collectOrphanedCharacterFallbacks(
        bookDir,
        chapters,
        liveCast,
        h({ mayrin: 'mairin' }, { rejected: ['some-other-id'] }),
      ),
    ).resolves.toEqual({
      mayrin: {
        characterId: undefined,
        voiceName: undefined,
        resolution: 'alias',
        resolvedCharacterId: 'mairin',
        segments: 1,
        audioCurrent: 'unknown',
        rejectedAgainst: undefined,
      },
    });
  });

  describe('rejectedPairs / rejectedAgainst (#2092/#2089 D1/D2/D4)', () => {
    it('reports a pair-rejected id as unresolved, mirroring the legacy `rejected` case', async () => {
      writeSegmentsArray('01-one', [{ characterId: 'mayrin', sentenceIds: [1] }]);
      await expect(
        collectOrphanedCharacterFallbacks(
          bookDir,
          chapters,
          liveCast,
          h({ mayrin: 'mairin' }, { rejectedPairs: [{ from: 'mayrin', to: 'mairin' }] }),
        ),
      ).resolves.toEqual({
        mayrin: {
          characterId: undefined,
          voiceName: undefined,
          resolution: 'unresolved',
          resolvedCharacterId: undefined,
          segments: 1,
          audioCurrent: false,
          rejectedAgainst: ['mairin'],
        },
      });
    });

    it('D1 pair scope: a DIFFERENT target for the same rejected `from` still resolves, and the row still carries rejectedAgainst', async () => {
      const cast = [{ id: 'mr-marrow' }, { id: 'mairin' }];
      writeSegmentsArray('01-one', [{ characterId: 'mayrin', sentenceIds: [1] }]);
      await expect(
        collectOrphanedCharacterFallbacks(
          bookDir,
          chapters,
          cast,
          h({ mayrin: 'mairin' }, { rejectedPairs: [{ from: 'mayrin', to: 'mr-marrow' }] }),
        ),
      ).resolves.toEqual({
        mayrin: {
          characterId: undefined,
          voiceName: undefined,
          resolution: 'alias',
          resolvedCharacterId: 'mairin',
          segments: 1,
          audioCurrent: 'unknown',
          rejectedAgainst: ['mr-marrow'],
        },
      });
    });

    it('does not affect an id whose pair names a different `from`', async () => {
      writeSegmentsArray('01-one', [{ characterId: 'mayrin', sentenceIds: [1] }]);
      await expect(
        collectOrphanedCharacterFallbacks(
          bookDir,
          chapters,
          liveCast,
          h({ mayrin: 'mairin' }, { rejectedPairs: [{ from: 'some-other-id', to: 'mairin' }] }),
        ),
      ).resolves.toEqual({
        mayrin: {
          characterId: undefined,
          voiceName: undefined,
          resolution: 'alias',
          resolvedCharacterId: 'mairin',
          segments: 1,
          audioCurrent: 'unknown',
          rejectedAgainst: undefined,
        },
      });
    });

    it('trap 9 — a rejected id is still reported, not filtered out of the map, with resolution unresolved and rejectedAgainst populated', async () => {
      // This test IS the trap-9 pin: "do not filter rejected ids out of the
      // banner map as a tidy-up" — asserted by checking the key is PRESENT
      // (not merely that its shape looks right once present).
      writeSegmentsArray('01-one', [{ characterId: 'mayrin', sentenceIds: [1] }]);
      const result = await collectOrphanedCharacterFallbacks(
        bookDir,
        chapters,
        liveCast,
        h({ mayrin: 'mairin' }, { rejectedPairs: [{ from: 'mayrin', to: 'mairin' }] }),
      );
      expect(Object.keys(result)).toContain('mayrin');
      expect(result.mayrin.resolution).toBe('unresolved');
      expect(result.mayrin.rejectedAgainst).toEqual(['mairin']);
    });

    it('accumulates multiple rejected targets for the same orphaned id', async () => {
      writeSegmentsArray('01-one', [{ characterId: 'mayrin', sentenceIds: [1] }]);
      const result = await collectOrphanedCharacterFallbacks(
        bookDir,
        chapters,
        liveCast,
        h(
          {},
          {
            rejectedPairs: [
              { from: 'mayrin', to: 'mairin' },
              { from: 'mayrin', to: 'narrator' },
            ],
          },
        ),
      );
      expect(result.mayrin.rejectedAgainst).toEqual(['mairin', 'narrator']);
    });

    it('I3 (review round 1): a DIFFERENT raw spelling that normalises the same as the rejected `from` still carries rejectedAgainst', async () => {
      // The repo's own real drift shape: 'the_torment'/'The-Torment' both
      // normalise to 'the-torment'. Rejecting the hyphen/capitalised
      // spelling must still populate rejectedAgainst for the underscore
      // spelling, since the REAL resolver blocks it too (via the
      // normalised-id tier) — a raw-only lookup here would silently
      // disagree with what `resolution` already reports.
      const cast = [{ id: 'the-torment' }];
      writeSegmentsArray('01-one', [{ characterId: 'the_torment', sentenceIds: [1] }]);
      const result = await collectOrphanedCharacterFallbacks(
        bookDir,
        chapters,
        cast,
        h({}, { rejectedPairs: [{ from: 'The-Torment', to: 'the-torment' }] }),
      );
      expect(result.the_torment.resolution).toBe('unresolved');
      expect(result.the_torment.rejectedAgainst).toEqual(['the-torment']);
    });

    it('I3: an id that normalises DIFFERENTLY from the rejected `from` is unaffected', async () => {
      const cast = [{ id: 'the-torment' }];
      writeSegmentsArray('01-one', [{ characterId: 'the_torment', sentenceIds: [1] }]);
      const result = await collectOrphanedCharacterFallbacks(
        bookDir,
        chapters,
        cast,
        h({}, { rejectedPairs: [{ from: 'unrelated-id', to: 'the-torment' }] }),
      );
      expect(result.the_torment.resolution).toBe('normalised');
      expect(result.the_torment.rejectedAgainst).toBeUndefined();
    });

    it('Important 1 (review round 2) — a tier-2 (raw supersededBy) resolution does NOT pick up a chip from an unrelated pair that only matches after normalising a DIFFERENT raw spelling', async () => {
      // Verified-by-probe regression from round 1's plain union: 'the_torment'
      // has its OWN supersededBy entry (raw-keyed, tier 2) pointing at the
      // live 'the-torment' — a clean, unblocked reconciliation, since the
      // rejected pair's raw `from` ('The-Torment') is a DIFFERENT string and
      // tier 2 is raw-only. The old union-based fix also checked the
      // NORMALISED keyspace regardless of which tier was actually resolving
      // this id, so 'The-Torment' (which normalises the same as
      // 'the_torment') incorrectly matched and put a chip on a row nothing
      // ever blocked.
      const cast = [{ id: 'the-torment' }];
      writeSegmentsArray('01-one', [{ characterId: 'the_torment', sentenceIds: [1] }]);
      const result = await collectOrphanedCharacterFallbacks(
        bookDir,
        chapters,
        cast,
        h({ the_torment: 'the-torment' }, { rejectedPairs: [{ from: 'The-Torment', to: 'the-torment' }] }),
      );
      // Resolves cleanly via tier 2 (history) — genuinely NOT blocked.
      expect(result.the_torment.resolution).toBe('alias');
      expect(result.the_torment.resolvedCharacterId).toBe('the-torment');
      // And carries NO chip — nothing here was ever rejected under this
      // raw spelling, and the tier that resolved it never even consults
      // the normalised keyspace.
      expect(result.the_torment.rejectedAgainst).toBeUndefined();
    });

    it('I-A (review round 3) — two DISTINCT governing pairs targeting the SAME live character produce ONE deduped rejectedAgainst entry, not two', async () => {
      // Verified-by-probe regression (review round 3): `rejectedPairsGoverning`
      // correctly returns TWO distinct RejectedPair objects here (rule 1: raw
      // `from` === 'the_torment'; rule 2: 'The-Torment' normalises the same,
      // and the id resolves via the normalised-id tier) — that part is
      // correct and untouched. Round 1's `unionRejectedAgainst` deduped the
      // resulting `to` values via a `Set`; round 2's replacement dropped that
      // Set, so `.map(p => p.to)` on the two pairs (both targeting
      // 'the-torment') carried the SAME target twice:
      //   rejectedAgainst: ["the-torment", "the-torment"]
      // `OrphanRejectedChips` (src/views/cast.tsx) renders one <span> per
      // `rejectedAgainst` entry, keyed on the target id — two identical
      // entries means two chips with the same React key AND the same
      // data-testid, a duplicate-key warning and a `getByTestId` collision.
      const cast = [{ id: 'the-torment' }];
      writeSegmentsArray('01-one', [{ characterId: 'the_torment', sentenceIds: [1] }]);
      const result = await collectOrphanedCharacterFallbacks(
        bookDir,
        chapters,
        cast,
        h(
          {},
          {
            rejectedPairs: [
              { from: 'the_torment', to: 'the-torment' },
              { from: 'The-Torment', to: 'the-torment' },
            ],
          },
        ),
      );
      expect(result.the_torment.resolution).toBe('unresolved');
      expect(result.the_torment.rejectedAgainst).toEqual(['the-torment']);
    });
  });

  it('accumulates the segment count across multiple rendered chapters for the same orphaned id', async () => {
    writeSegmentsArray('01-one', [
      { characterId: 'timkin', sentenceIds: [1], renderedFallbackCharacterId: 'narrator' },
    ]);
    writeSegmentsArray('02-two', [{ characterId: 'timkin', sentenceIds: [4] }]);
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, liveCast, h()),
    ).resolves.toEqual({
      timkin: {
        characterId: 'narrator',
        voiceName: undefined,
        resolution: 'unresolved',
        resolvedCharacterId: undefined,
        segments: 2,
        audioCurrent: false,
        rejectedAgainst: undefined,
      },
    });
  });

  it('forward-fills voiceName from an earlier chapter when a later occurrence carries none', async () => {
    // #2040 Wave 3 review round 1 IMPORTANT — the same forward-fill pattern
    // as characterId above (line ~370's `?? existing?.characterId`), but for
    // `voiceName` (`?? existing?.voiceName`). The characterId case was
    // already covered by the accumulation test above; this pins voiceName's
    // sibling branch, which every other multi-occurrence fixture in this
    // file leaves unexercised (baseVoiceName unset on both segments).
    writeSegmentsArray('01-one', [
      { characterId: 'timkin', sentenceIds: [1], baseVoiceName: 'qwen-oduvan' },
    ]);
    writeSegmentsArray('02-two', [{ characterId: 'timkin', sentenceIds: [4] }]);
    await expect(
      collectOrphanedCharacterFallbacks(bookDir, chapters, liveCast, h()),
    ).resolves.toEqual({
      timkin: {
        characterId: undefined,
        voiceName: 'qwen-oduvan',
        resolution: 'unresolved',
        resolvedCharacterId: undefined,
        segments: 2,
        audioCurrent: false,
        rejectedAgainst: undefined,
      },
    });
  });
});

describe('collectOrphanedCharacterFallbacks — audioCurrent (#2129)', () => {
  /* Real `CastIdHistory` fixtures — `h()` above (declared inside the parent
     describe) omits `schema`/`seq`/`recordedAtSeq`, which is fine for the
     resolution-only tests but `isAudioCurrent` needs the real shape, so
     these are built inline per test instead of reusing `h`. */
  const aliasCast = [{ id: 'mairin' }];

  it('reports an alias-resolved id whose render predates its marker as NOT current', async () => {
    // 'mayrin' resolves via the history side-table (tier 2, 'alias') onto the
    // live 'mairin'. The marker recorded when that alias was ESTABLISHED is
    // seq 3; this chapter rendered at seq 1 — BEFORE the marker — so the
    // rendered bytes predate the alias and must not read as current.
    writeSegmentsArrayWithSeq('01-one', 1, [{ characterId: 'mayrin', sentenceIds: [1] }]);
    const out = await collectOrphanedCharacterFallbacks(bookDir, chapters, aliasCast, {
      schema: 1,
      supersededBy: { mayrin: 'mairin' },
      seq: 4,
      recordedAtSeq: { mayrin: 3 },
    });
    expect(out.mayrin.resolution).toBe('alias'); // unchanged axis
    expect(out.mayrin.audioCurrent).toBe(false); // new axis
  });

  it('reports an alias-resolved id re-rendered above its marker as current', async () => {
    // Same alias, but this chapter rendered at seq 5 — AFTER the seq-3
    // marker — so the rendered bytes reflect the current target.
    writeSegmentsArrayWithSeq('01-one', 5, [{ characterId: 'mayrin', sentenceIds: [1] }]);
    const out = await collectOrphanedCharacterFallbacks(bookDir, chapters, aliasCast, {
      schema: 1,
      supersededBy: { mayrin: 'mairin' },
      seq: 5,
      recordedAtSeq: { mayrin: 3 },
    });
    expect(out.mayrin.audioCurrent).toBe(true);
  });

  it('reports unknown for a render with no stamp at all (pre-#2128 render)', async () => {
    writeSegmentsArrayWithSeq('01-one', undefined, [{ characterId: 'mayrin', sentenceIds: [1] }]);
    const out = await collectOrphanedCharacterFallbacks(bookDir, chapters, aliasCast, {
      schema: 1,
      supersededBy: { mayrin: 'mairin' },
      seq: 4,
      recordedAtSeq: { mayrin: 3 },
    });
    expect(out.mayrin.audioCurrent).toBe('unknown');
  });

  it('aggregates across chapters — stale in ANY chapter is not current', async () => {
    // ch1 rendered above the marker (current); ch2 rendered below it (stale).
    // The aggregate for the id must be `false`, not "mostly fine".
    writeSegmentsArrayWithSeq('01-one', 5, [{ characterId: 'mayrin', sentenceIds: [1] }]);
    writeSegmentsArrayWithSeq('02-two', 1, [{ characterId: 'mayrin', sentenceIds: [1] }]);
    const out = await collectOrphanedCharacterFallbacks(bookDir, chapters, aliasCast, {
      schema: 1,
      supersededBy: { mayrin: 'mairin' },
      seq: 5,
      recordedAtSeq: { mayrin: 3 },
    });
    expect(out.mayrin.segments).toBe(2);
    expect(out.mayrin.audioCurrent).toBe(false);
  });

  it('leaves resolution and rejectedAgainst untouched (#2092/#2089 axis pinned against the split)', async () => {
    // 'mayrin' does not resolve at all here (empty supersededBy, and
    // 'mayrin'/'mairin' differ by more than separator/case, so no
    // normalised-tier match) — genuinely unresolved, same as before this
    // task. The rejectedPairs chip is independent of resolution/currency.
    writeSegmentsArrayWithSeq('01-one', undefined, [{ characterId: 'mayrin', sentenceIds: [1] }]);
    const out = await collectOrphanedCharacterFallbacks(bookDir, chapters, aliasCast, {
      schema: 1,
      supersededBy: {},
      rejectedPairs: [{ from: 'mayrin', to: 'mairin' }],
    });
    expect(out.mayrin.resolution).toBe('unresolved');
    expect(out.mayrin.rejectedAgainst).toEqual(['mairin']);
  });
});

describe('collectRenderedSpeakerMaps (#650)', () => {
  function writeSegmentsWithBody(
    slug: string,
    segments: Array<{ characterId?: string; sentenceIds?: number[]; kind?: string }>,
  ) {
    writeFileSync(
      join(bookDir, 'audio', `${slug}.segments.json`),
      JSON.stringify({ chapterId: Number(slug.slice(0, 2)), segments }),
    );
  }

  it('inverts per-character segments into a sentenceId→characterId map per chapter', async () => {
    writeSegmentsWithBody('01-one', [
      { characterId: 'narrator', sentenceIds: [1, 3] },
      { characterId: 'marlow', sentenceIds: [2] },
    ]);
    writeSegmentsWithBody('02-two', [{ characterId: 'wren', sentenceIds: [4, 5] }]);
    await expect(collectRenderedSpeakerMaps(bookDir, chapters)).resolves.toEqual({
      1: { 1: 'narrator', 2: 'marlow', 3: 'narrator' },
      2: { 4: 'wren', 5: 'wren' },
    });
  });

  it('skips title/empty segments and omits a chapter with no per-sentence data', async () => {
    writeSegmentsWithBody('01-one', [
      { characterId: 'narrator', sentenceIds: [], kind: 'title' },
      { characterId: 'narrator', sentenceIds: [1] },
    ]);
    /* Legacy file with no `segments` array at all → omitted entirely (so the
       client doesn't read it as "every sentence reassigned"). */
    writeSegments('02-two', { wren: { voiceEngine: 'kokoro' } });
    await expect(collectRenderedSpeakerMaps(bookDir, chapters)).resolves.toEqual({
      1: { 1: 'narrator' },
    });
  });

  it('returns an empty map when no audio dir exists', async () => {
    rmSync(join(bookDir, 'audio'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await expect(collectRenderedSpeakerMaps(bookDir, chapters)).resolves.toEqual({});
  });
});

describe('textHashForStale (#1105)', () => {
  it('is deterministic and differs on a text change', () => {
    expect(textHashForStale('Hello there.')).toBe(textHashForStale('Hello there.'));
    expect(textHashForStale('Hello there.')).not.toBe(textHashForStale('Hello there!'));
  });

  it('matches the frontend djb2-base36 vector (cross-package contract)', () => {
    /* MUST equal src/lib/stale-chapters.ts textHashForStale for the same input —
       the frontend staleness diff compares this server-stamped hash against a
       client-computed one. Same vector pinned in both test files. */
    expect(textHashForStale('"Stop," she said.')).toBe('2rq6ja');
  });
});

describe('collectRenderedTextHashesByChapter (#1105)', () => {
  function writeSegmentsWithText(
    slug: string,
    segments: Array<{ characterId?: string; sentenceIds?: number[]; textHash?: string; kind?: string }>,
  ) {
    writeFileSync(
      join(bookDir, 'audio', `${slug}.segments.json`),
      JSON.stringify({ chapterId: Number(slug.slice(0, 2)), segments }),
    );
  }

  it('maps each rendered sentenceId to its segment textHash per chapter', async () => {
    writeSegmentsWithText('01-one', [
      { characterId: 'narrator', sentenceIds: [1], textHash: textHashForStale('The fire caught.') },
      { characterId: 'marlow', sentenceIds: [2], textHash: textHashForStale('"Run," she said.') },
    ]);
    writeSegmentsWithText('02-two', [
      { characterId: 'wren', sentenceIds: [4], textHash: textHashForStale('No one moved.') },
    ]);
    await expect(collectRenderedTextHashesByChapter(bookDir, chapters)).resolves.toEqual({
      1: { 1: textHashForStale('The fire caught.'), 2: textHashForStale('"Run," she said.') },
      2: { 4: textHashForStale('No one moved.') },
    });
  });

  it('skips segments missing a textHash and omits a chapter with no hashes (pre-#1105 render)', async () => {
    writeSegmentsWithText('01-one', [
      { characterId: 'narrator', sentenceIds: [1], kind: 'title' }, // no textHash
      { characterId: 'narrator', sentenceIds: [2], textHash: textHashForStale('Body line.') },
    ]);
    /* A whole chapter rendered before #1105 carries no textHash on any segment →
       omitted entirely, so the client treats it as "can't tell" rather than "all
       sentences edited". */
    writeSegmentsWithText('02-two', [{ characterId: 'wren', sentenceIds: [4] }]);
    await expect(collectRenderedTextHashesByChapter(bookDir, chapters)).resolves.toEqual({
      1: { 2: textHashForStale('Body line.') },
    });
  });

  it('returns an empty map when no audio dir exists', async () => {
    rmSync(join(bookDir, 'audio'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await expect(collectRenderedTextHashesByChapter(bookDir, chapters)).resolves.toEqual({});
  });
});

describe('collectRenderedInstructHashesByChapter (fs-58)', () => {
  /* Mirrors the textHash collector's describe-private fixture writer, adding the
     fs-58 `instructHash` field (stamped only on the per-group 1.7b liveInstruct
     path). The chapterId is derived from the slug's numeric prefix. */
  function writeSegmentsWithInstruct(
    slug: string,
    segments: Array<{
      characterId?: string;
      sentenceIds?: number[];
      instructHash?: string;
      kind?: string;
    }>,
  ) {
    writeFileSync(
      join(bookDir, 'audio', `${slug}.segments.json`),
      JSON.stringify({ chapterId: Number(slug.slice(0, 2)), segments }),
    );
  }

  it('inverts per-segment instructHash to {chapterId:{sentenceId:hash}}, omitting empty chapters', async () => {
    /* ch1 has a stamped instructHash on sentence 5; ch2 has none (non-liveInstruct
       render) → omitted entirely so the client reads it as "can't tell". */
    writeSegmentsWithInstruct('01-one', [
      { characterId: 'mira', sentenceIds: [5], instructHash: textHashForStale('a tired sigh') },
    ]);
    writeSegmentsWithInstruct('02-two', [{ characterId: 'wren', sentenceIds: [4] }]);
    await expect(collectRenderedInstructHashesByChapter(bookDir, chapters)).resolves.toEqual({
      1: { 5: textHashForStale('a tired sigh') },
    });
  });

  it('skips segments missing an instructHash and omits a wholly-unstamped chapter', async () => {
    writeSegmentsWithInstruct('01-one', [
      { characterId: 'narrator', sentenceIds: [1], kind: 'title' }, // no instructHash
      { characterId: 'mira', sentenceIds: [2], instructHash: textHashForStale('a calm tone') },
    ]);
    writeSegmentsWithInstruct('02-two', [{ characterId: 'wren', sentenceIds: [4] }]);
    await expect(collectRenderedInstructHashesByChapter(bookDir, chapters)).resolves.toEqual({
      1: { 2: textHashForStale('a calm tone') },
    });
  });

  it('returns an empty map when no audio dir exists', async () => {
    rmSync(join(bookDir, 'audio'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await expect(collectRenderedInstructHashesByChapter(bookDir, chapters)).resolves.toEqual({});
  });
});

describe('isAdmittedSegmentsFile (#4321 B7) — the loadSegmentsFiles admission rule', () => {
  const path = join('book', 'audio', 'one.segments.json');
  const names = new Set(['one.segments.json']);

  it('admits a listed file with a numeric chapterId', () => {
    expect(isAdmittedSegmentsFile(path, names, { chapterId: 0 })).toBe(true);
  });

  it('rejects a name the listing spells only in another case', () => {
    expect(isAdmittedSegmentsFile(path, new Set(['One.segments.json']), { chapterId: 1 })).toBe(false);
  });

  it('rejects a missing or non-numeric chapterId, and an unparsed file', () => {
    expect(isAdmittedSegmentsFile(path, names, {})).toBe(false);
    expect(isAdmittedSegmentsFile(path, names, { chapterId: '1' })).toBe(false);
    expect(isAdmittedSegmentsFile(path, names, null)).toBe(false);
  });
});

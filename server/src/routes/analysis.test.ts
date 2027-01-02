import { describe, it, expect, expectTypeOf, vi, afterEach } from 'vitest';
import {
  sortEvidence,
  normaliseForMatch,
  verifyEvidenceAgainstSource,
  mergeRosterChapter,
  chapterEstFromObserved,
  clampStageEstMs,
  durationsForEngine,
  engineFallbackMsPerChar,
  localFallbackMsPerChar,
  projectChapterEstMsFromOutput,
  refineCastChapterEstMs,
  projectRemainingMs,
  clearFailedChapterId,
  recordFailedChapter,
  castFailedChapterIds,
  promoteCastRecordToAttribution,
  dropEvidencelessCast,
  isPhase0aCoverageComplete,
  reconcileSentenceCharacterIds,
  remapCjkHonorificIds,
  attributionDriftExceeded,
  stage1ShrinkRefused,
  buildStage1ChapterInbox,
  readPriorCastForMerge,
  recordRetirements,
  bookIdForRetirementCleanup,
  sameBookDeclinePredicate,
  trackForReplay,
  replayCatchUp,
  castInFlightEntryToLiveChapter,
  resolveBookAuthorForManuscript,
  dedupAndPrepare,
  runMainAnalyzerJob,
  runSubsetAnalyzerJob,
  aggregateStructureReports,
  aggregateMaxMergedTurns,
  buildStage2ChapterInbox,
  buildStage2ChunkInbox,
  STAGE2_ATTRIBUTION_RULES,
  STAGE2_ATTRIBUTION_RULES_CHUNK,
  selectStage2FailureCode,
  attributeChapterStage2,
  type AnalysisJob,
} from './analysis.js';
import { EMPTY_DEDUP_CONSTRAINTS } from '../analyzer/roster-dedup.js';
import { FAILURE_REMEDIATIONS } from './failure-remediations.js';
import {
  ANALYSIS_DISK_FULL_MESSAGE,
  ANALYSIS_DISK_FULL_REMEDIATION,
  ANALYSIS_PERMANENT_FS_REMEDIATION,
} from './failure-taxonomy.js';
import { FS_PERMANENT_FAILURE_REQUEST_ERROR } from '../workspace/file-lock.js';
import type { Stage2CoverageVerdict } from '../analyzer/stage2-coverage.js';
import type { CharacterOutput, SentenceOutput, Stage1ChapterOutput, Stage1Output, Stage2ChapterOutput } from '../handoff/schemas.js';
import type { EngineReport } from '../analyzer/dialogue-structure/types.js';
import type { BookStateJson } from '../workspace/scan.js';
import { GeminiContentBlockedError, AnalysisAbortedError, LocalUnreachableError } from '../analyzer/errors.js';
import { FallbackAnalyzer, RunFallbackSwitch } from '../analyzer/index.js';
import { dropBylineAuthorFromChapter } from '../analyzer/byline-author-guard.js';
import { normaliseNameKey } from '../util/safe-id.js';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Analyzer, AnalyzerSelection, StageCall } from '../analyzer/index.js';
import {
  clearAnalysisCache,
  saveAnalysisCache,
  loadAnalysisCache,
  hasCurrentTake,
  analysisCompleteFor,
  reachedConfirm,
} from '../store/analysis-cache.js';
import { putManuscript, removeManuscript, getManuscript, type ChapterHint } from '../store/manuscripts.js';
import {
  castJsonPath,
  manuscriptEditsJsonPath,
  castMergesJsonPath,
  castMergeSuggestionsJsonPath,
  castReuseCarryoverJsonPath,
} from '../workspace/paths.js';
import { loadCastIdHistory, retireCharacterId, castIdHistoryPath } from '../store/cast-id-history.js';
import { loadSuggestions } from '../store/cast-merge-suggestions.js';
import { withCastLock } from '../workspace/cast-lock.js';

/* endJob persists its paused/halted snapshot and last-outcome on DETACHED
   promises (`void persistTerminalSnapshot`), so a run that ends in `error`
   returns before those writes have landed, and a test that then removes the
   book dir races them (ENOTEMPTY). The snapshot write runs inside
   `withVerifiedBookDir`, entered synchronously when endJob fires, so the mock
   below records each call's promise and `settleDetachedWrites` awaits them.
   It does NOT cover the last-outcome write (`writeAnalysisLastOutcome`, via
   `tryResolveVerifiedBookDir`, for a registered main job): that one is not
   awaited here, and the tests using this helper run unregistered jobs.
   Waiting on the snapshot file instead cannot work: a write that is dropped
   (stale book dir) or fails (EPERM on rename) never lands. */
const inFlightGuarded = new Set<Promise<unknown>>();
vi.mock('../workspace/book-dir-guard.js', async () => {
  const actual = await vi.importActual<typeof import('../workspace/book-dir-guard.js')>(
    '../workspace/book-dir-guard.js',
  );
  return {
    ...actual,
    withVerifiedBookDir: ((...args: Parameters<typeof actual.withVerifiedBookDir>) => {
      const p = actual.withVerifiedBookDir(...args);
      inFlightGuarded.add(p);
      const drop = () => void inFlightGuarded.delete(p);
      p.then(drop, drop);
      return p;
    }) as typeof actual.withVerifiedBookDir,
  };
});

async function settleDetachedWrites(): Promise<void> {
  while (inFlightGuarded.size > 0) await Promise.allSettled([...inFlightGuarded]);
}

/* W2.6 — Node cross-charge/cross-evict guards: the analyzer's confirmed
   GPU/CPU placement must be cached wherever detectOllamaDevice() actually
   runs. Mock its two call-site dependencies so the test below can assert
   the wiring without touching real Ollama / real GPU-cost state. */
const { detectOllamaDeviceMock, setLastKnownAnalyzerDeviceMock, unloadResidentOllamaMock } = vi.hoisted(() => ({
  detectOllamaDeviceMock: vi.fn(async (): Promise<'cuda' | 'cpu' | 'unknown'> => 'cuda'),
  setLastKnownAnalyzerDeviceMock: vi.fn(),
  unloadResidentOllamaMock: vi.fn(async () => {}),
}));
vi.mock('./ollama-health.js', () => ({ detectOllamaDevice: detectOllamaDeviceMock, unloadResidentOllama: unloadResidentOllamaMock }));
vi.mock('../gpu/analyzer-device-state.js', () => ({
  setLastKnownAnalyzerDevice: setLastKnownAnalyzerDeviceMock,
  /* ollama-transport.ts reads this on every chat() call; the #3004 rejoin test
     lets a real run reach it, so a missing export throws mid-run. */
  getLastKnownAnalyzerDevice: () => 'unknown',
}));

/* Counts every undici request (the Ollama transport's fetch) so a test can
   assert it never reached the network. Pass-through otherwise. */
vi.mock('undici', async () => {
  const actual = await vi.importActual<typeof import('undici')>('undici');
  return {
    ...actual,
    fetch: ((...args: Parameters<typeof actual.fetch>) => {
      const g = globalThis as unknown as Record<string, number>;
      g.__analysis_test_undici_calls = (g.__analysis_test_undici_calls ?? 0) + 1;
      return actual.fetch(...args);
    }) as typeof actual.fetch,
  };
});

/* Controls the Phase-1 analyzer selection `runMainAnalyzerJob` resolves —
   mirrors the pattern in analysis.phase-model.test.ts / analysis-pipelining.test.ts. */
vi.mock('../analyzer/select-analyzer.js', async () => {
  const actual = await vi.importActual<typeof import('../analyzer/select-analyzer.js')>(
    '../analyzer/select-analyzer.js',
  );
  return {
    ...actual,
    selectAnalyzerForPhase: (opts: { phase: 'phase0' | 'phase1' }) => {
      const g = globalThis as Record<string, unknown>;
      if (opts.phase === 'phase1' && g.__analyzer_device_test_phase1_selection) {
        return g.__analyzer_device_test_phase1_selection;
      }
      /* Phase 0 hook for the #3004 rejoin test: a real run must never reach a
         live analyzer (a local Ollama request pins the model in VRAM). */
      if (opts.phase === 'phase0' && g.__analysis_test_phase0_selection) {
        return g.__analysis_test_phase0_selection;
      }
      return actual.selectAnalyzerForPhase(
        opts as Parameters<typeof actual.selectAnalyzerForPhase>[0],
      );
    },
    isPerPhaseModelSelectionActive: () =>
      (globalThis as Record<string, unknown>).__analysis_test_pipelined === true,
  };
});

/* #2267 — `resolveBookLanguageForManuscript` (analysis.ts) resolves a book's
   language via `findBookByManuscriptId`, which scans the on-disk
   `BOOKS_ROOT` tree — a tmpdir-based test book (as every provenance test
   below uses) is never found there, so it always falls through to the 'en'
   default (see the existing "writes analysisProvenance..." test's comment).
   That's fine for tests that don't care about language, but the
   fully-cached-book §4 test below needs a language WITH a paragraph-dash
   convention (ru) to get a non-`undefined` legibility reading. Mirrors the
   `__analyzer_device_test_phase1_selection` global-hook pattern above rather
   than writing a book into BOOKS_ROOT or a
   file-wide behavior change (every other test keeps the real 'en' fallback
   since the override only fires when the hook is set for that manuscriptId). */
vi.mock('../workspace/scan.js', async () => {
  const actual = await vi.importActual<typeof import('../workspace/scan.js')>('../workspace/scan.js');
  return {
    ...actual,
    findBookByManuscriptId: async (manuscriptId: string) => {
      const g = globalThis as Record<string, unknown>;
      const override = g.__analysis_test_book_language_override as
        | { manuscriptId: string; language: string }
        | undefined;
      if (override && override.manuscriptId === manuscriptId) {
        return {
          bookDir: '/test-language-override',
          author: 'A',
          series: 'S',
          title: 'T',
          /* manuscriptFile points at a file that does not exist so a POST that
             sails through the language gate then hits getOrHydrateManuscript's
             workspace fallback cleanly returns undefined (no abort, no heavy
             loop) — exactly how the pre-existing 'en' fallback behaved for an
             unknown book. The direct runMainAnalyzerJob tests never call
             getOrHydrateManuscript, so this extra field is inert for them. */
          state: {
            manuscriptId,
            language: override.language,
            manuscriptFile: 'nonexistent-manuscript.txt',
          } as unknown as BookStateJson,
        };
      }
      /* Task 6c — override the *located-but-unset* case (a book EXISTS on disk
         but never declared a language), so tests can drive the 409 gate and the
         in-loop `language_unset` SSE error without touching a real BOOKS_ROOT
         tree. Mirrors the __analysis_test_book_language_override hook above:
         it fires only for the manuscriptIds listed, leaving every other test on
         the real 'en' fallback. */
      const unset = g.__analysis_test_book_language_unset as string[] | undefined;
      if (unset && unset.includes(manuscriptId)) {
        return {
          bookDir: '/test-language-override',
          author: 'A',
          series: 'S',
          title: 'T',
          state: {
            manuscriptId,
            language: undefined,
            manuscriptFile: 'nonexistent-manuscript.txt',
          } as unknown as BookStateJson,
        };
      }
      return actual.findBookByManuscriptId(manuscriptId);
    },
  };
});

/* plan 287 T5 — a case sets `__p286_save_hook` to observe every cache save
   (what the cache held at that moment). Pass-through otherwise. */
vi.mock('../store/analysis-cache.js', async () => {
  const actual = await vi.importActual<typeof import('../store/analysis-cache.js')>(
    '../store/analysis-cache.js',
  );
  return {
    ...actual,
    saveAnalysisCache: async (...args: Parameters<typeof actual.saveAnalysisCache>) => {
      const hook = (globalThis as Record<string, unknown>).__p286_save_hook as
        | ((c: (typeof args)[1]) => void)
        | undefined;
      hook?.(structuredClone(args[1]));
      return actual.saveAnalysisCache(...args);
    },
    /* #4031 Task 19 - the main job saves through field-scoped patches; the hook sees
       the cache a patch wrote (after the write, since the patch is applied inside the
       cache op), exactly as it saw a whole save's cache before. */
    mutateAnalysisCache: async (...args: Parameters<typeof actual.mutateAnalysisCache>) => {
      /* #5197 — a case sets `__analysis_test_overlay_write_throws` to `{ count, code }` to make the
         run-start overlay's cache write (`rebuildCacheFromEdits`'s) fail with that node fs code
         (a plain Error when `code` is empty), as a full or read-only disk would. */
      const g = globalThis as Record<string, unknown>;
      const fault = g.__analysis_test_overlay_write_throws as { count: number; code: string } | undefined;
      if (fault && fault.count > 0 && new Error().stack?.includes('rebuildCacheFromEdits')) {
        fault.count -= 1;
        throw fault.code
          ? Object.assign(new Error(`${fault.code}: injected overlay write fault`), {
              code: fault.code,
              syscall: 'write',
            })
          : new Error('injected non-fs overlay write fault');
      }
      const written = await actual.mutateAnalysisCache(...args);
      const hook = (globalThis as Record<string, unknown>).__p286_save_hook as
        | ((c: NonNullable<typeof written>) => void)
        | undefined;
      if (written) hook?.(structuredClone(written));
      return written;
    },
  };
});

/* plan 287 T5 — a case sets this to make the analysis persist's state.json
   write throw, so the persist block's `catch (persistErr)` swallows it.
   Pass-through otherwise. */
vi.mock('../workspace/state-io.js', async () => {
  const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
    '../workspace/state-io.js',
  );
  /* Hooked at `writeJsonAtomic` for state.json paths: the persist now writes
     through `updateStateJsonLocked`, which reaches `writeStateJsonAtomic` by its
     own module binding, so only the primitive under it can be intercepted. */
  return {
    ...actual,
    writeJsonAtomic: async (...args: Parameters<typeof actual.writeJsonAtomic>) => {
      if (
        (globalThis as Record<string, unknown>).__analysis_test_state_write_throws === true &&
        /[\\/]state\.json$/.test(String(args[0]))
      ) {
        throw new Error('EPERM: state.json write failed');
      }
      return actual.writeJsonAtomic(...args);
    },
    /* #5197 — a case sets `__analysis_test_state_read_throws` to a count of the run-start overlay's
       state.json reads (`copySavedEditsIntoCache`'s; other readers retry or swallow) that throw, as a
       transient EBUSY would. Pass-through otherwise. */
    readJsonWithRecovery: async (...args: Parameters<typeof actual.readJsonWithRecovery>) => {
      const g = globalThis as Record<string, unknown>;
      if (
        typeof g.__analysis_test_state_read_throws === 'number' &&
        g.__analysis_test_state_read_throws > 0 &&
        /[\\/]state\.json$/.test(String(args[0])) &&
        new Error().stack?.includes('copySavedEditsIntoCache')
      ) {
        g.__analysis_test_state_read_throws -= 1;
        const code = typeof g.__analysis_test_state_read_code === 'string' ? g.__analysis_test_state_read_code : 'EBUSY';
        throw Object.assign(new Error(`${code}: injected state.json read fault`), { code, syscall: 'open' });
      }
      return actual.readJsonWithRecovery(...args);
    },
    /* #5197 — a case sets `__analysis_test_overlay_edits_read_throws` to a count of reads of
       manuscript-edits.json by `refreshCacheFromSavedEdits` that throw. Since #6933 the run hands it the
       value it read at its start, so such a fault must find no read to hit. Pass-through otherwise. */
    readJson: async (...args: Parameters<typeof actual.readJson>) => {
      const g = globalThis as Record<string, unknown>;
      if (
        typeof g.__analysis_test_overlay_edits_read_throws === 'number' &&
        g.__analysis_test_overlay_edits_read_throws > 0 &&
        /manuscript-edits\.json$/.test(String(args[0])) &&
        new Error().stack?.includes('refreshCacheFromSavedEdits')
      ) {
        g.__analysis_test_overlay_edits_read_throws -= 1;
        throw new Error('EBUSY: resource busy or locked');
      }
      /* #5437 — likewise `refreshCacheFromEdits`'s read, also gone since #6933. */
      if (
        typeof g.__analysis_test_overlay_second_read_throws === 'number' &&
        g.__analysis_test_overlay_second_read_throws > 0 &&
        /manuscript-edits\.json$/.test(String(args[0])) &&
        new Error().stack?.includes('refreshCacheFromEdits')
      ) {
        g.__analysis_test_overlay_second_read_throws -= 1;
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY', syscall: 'open' });
      }
      return actual.readJson(...args);
    },
  };
});

/* #5197 — a case sets `__analysis_test_edits_unreadable` to a count of reads of
   manuscript-edits.json (the run's own) that answer `unreadable`, as a transient EBUSY
   would. Pass-through otherwise. */
vi.mock('../workspace/hints-proof-io.js', async () => {
  const actual = await vi.importActual<typeof import('../workspace/hints-proof-io.js')>(
    '../workspace/hints-proof-io.js',
  );
  return {
    ...actual,
    readEditsForHintsCheck: async (...args: Parameters<typeof actual.readEditsForHintsCheck>) => {
      const g = globalThis as Record<string, unknown>;
      if (typeof g.__analysis_test_edits_unreadable === 'number' && g.__analysis_test_edits_unreadable > 0) {
        g.__analysis_test_edits_unreadable -= 1;
        return { kind: 'unreadable' as const, error: new Error('EBUSY: resource busy or locked') };
      }
      return actual.readEditsForHintsCheck(...args);
    },
  };
});

describe('sortEvidence', () => {
  it("sorts each character's evidence by quote length descending", () => {
    const chars: CharacterOutput[] = [
      {
        id: 'a',
        name: 'A',
        role: 'r',
        color: 'c',
        evidence: [
          { quote: 'short' }, // 5
          { quote: 'this is a much longer evidence quote' }, // 36
          { quote: 'medium length quote here' }, // 24
        ],
      },
    ];

    sortEvidence(chars);

    const lengths = chars[0].evidence!.map((e) => e.quote.length);
    expect(lengths).toEqual([36, 24, 5]);
  });

  it('preserves note and other fields when sorting', () => {
    const chars: CharacterOutput[] = [
      {
        id: 'a',
        name: 'A',
        role: 'r',
        color: 'c',
        evidence: [
          { quote: 'shortie', note: 'tag-short' },
          { quote: 'a notably longer one', note: 'tag-long' },
        ],
      },
    ];

    sortEvidence(chars);

    expect(chars[0].evidence).toEqual([
      { quote: 'a notably longer one', note: 'tag-long' },
      { quote: 'shortie', note: 'tag-short' },
    ]);
  });

  it('is a no-op when evidence is missing or length ≤ 1', () => {
    const chars: CharacterOutput[] = [
      { id: 'a', name: 'A', role: 'r', color: 'c' },
      { id: 'b', name: 'B', role: 'r', color: 'c', evidence: [] },
      { id: 'c', name: 'C', role: 'r', color: 'c', evidence: [{ quote: 'solo' }] },
    ];

    expect(() => sortEvidence(chars)).not.toThrow();
    expect(chars[1].evidence).toEqual([]);
    expect(chars[2].evidence).toEqual([{ quote: 'solo' }]);
  });

  it('warns when a character has fewer than 3 evidence entries', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const chars: CharacterOutput[] = [
      {
        id: 'thin',
        name: 'Thin',
        role: 'r',
        color: 'c',
        evidence: [{ quote: 'one' }, { quote: 'two' }],
      },
      {
        id: 'rich',
        name: 'Rich',
        role: 'r',
        color: 'c',
        evidence: [{ quote: 'one' }, { quote: 'two' }, { quote: 'three' }],
      },
    ];

    sortEvidence(chars);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('thin');
    expect(warn.mock.calls[0][0]).toContain('2');
    warn.mockRestore();
  });
});

describe('normaliseForMatch', () => {
  it('lower-cases, folds smart punctuation, and collapses whitespace', () => {
    const input = '  “Hello — world…”\n  Line two.  ';
    const output = normaliseForMatch(input);
    /* Smart quotes folded to straight; em-dash → hyphen; ellipsis → "...";
       outer quote-marks + whitespace stripped (the leading `“` after the
       leading whitespace is on the boundary so it goes too); internal
       whitespace collapsed. The closing `”` lands mid-string after the
       fold and stays — only OUTER quote marks are stripped, by design. */
    expect(output).toBe('hello - world..." line two.');
  });

  it('is a no-op for already-normalised lower-case ASCII', () => {
    expect(normaliseForMatch('hello, world')).toBe('hello, world');
  });
});

describe('verifyEvidenceAgainstSource', () => {
  /* A tiny manuscript with three discontiguous utterances. The "stitched"
     fabrication test combines two of them with extra glue text that is
     NOT in the source — the verifier should drop it. */
  const SOURCE = `
    Chapter 1.

    "Hard to starboard," Halloran said, watching the gulls scatter.

    Hours later, by the binnacle, he muttered: "Cold supper it is, then."

    Marcus shrugged. "Aye."
  `;

  it('keeps quotes that appear verbatim in the source', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.fn();
    const chars: CharacterOutput[] = [
      {
        id: 'halloran',
        name: 'Halloran',
        role: 'captain',
        color: 'halloran',
        evidence: [{ quote: 'Hard to starboard' }, { quote: 'Cold supper it is, then.' }],
      },
    ];

    const result = verifyEvidenceAgainstSource(chars, SOURCE, log);

    expect(result.totalDropped).toBe(0);
    expect(chars[0].evidence).toHaveLength(2);
    expect(log).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('keeps quotes whose only difference from the source is typography (smart quotes, em-dashes, whitespace)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const src = 'He thought: "It is a long road — perhaps the longest." She nodded.';
    const chars: CharacterOutput[] = [
      {
        id: 'narrator',
        name: 'Narrator',
        role: 'narrator',
        color: 'narrator',
        evidence: [
          /* Smart quotes + em-dash + extra whitespace runs — should still match. */
          { quote: '“It is a long road —   perhaps the longest.”' },
        ],
      },
    ];
    const result = verifyEvidenceAgainstSource(chars, src, () => {});
    expect(result.totalDropped).toBe(0);
    expect(chars[0].evidence).toHaveLength(1);
    warn.mockRestore();
  });

  it('keeps stitched same-speaker quotes via the segment tier when every segment is in source', () => {
    /* Regression for the Hollow Tide false-positive class: the model joins two
       consecutive same-speaker utterances and drops the narration tag
       between them. The pure-substring check used to drop these; the
       three-tier match now keeps them as `segments`. */
    const log = vi.fn();
    const chars: CharacterOutput[] = [
      {
        id: 'halloran',
        name: 'Halloran',
        role: 'captain',
        color: 'halloran',
        evidence: [
          /* "Hard to starboard" and "Cold supper it is, then" are two
           separate utterances in SOURCE. The 3-char "aye." segment
           gets filtered by the ≥ 8-char rule so isn't required. */
          { quote: 'Hard to starboard. Cold supper it is, then. Aye.' },
        ],
      },
    ];

    const result = verifyEvidenceAgainstSource(chars, SOURCE, log);

    expect(result.totalDropped).toBe(0);
    expect(chars[0].evidence).toHaveLength(1);
    /* The aggregate match-tier log line fires when the looser tiers
       actually carried a quote. */
    expect(
      log.mock.calls.some((call) => /Quote-match tiers:.*segments=1/.test(String(call[0]))),
    ).toBe(true);
  });

  it('keeps quotes whose only difference is terminal-punct drift (period for comma before a dialogue tag)', () => {
    /* The other half of the Hollow Tide false-positive class. Source punctuates
       the utterance with `,` because a dialogue tag follows; the model
       emits `.` because it treats the line as a complete sentence. */
    const src = '"Mammoths are extinct," she interrupted. The dog barked.';
    const chars: CharacterOutput[] = [
      {
        id: 'wren',
        name: 'Wren',
        role: 'protagonist',
        color: 'wren',
        evidence: [{ quote: 'Mammoths are extinct.' }],
      },
    ];
    const log = vi.fn();
    const result = verifyEvidenceAgainstSource(chars, src, log);

    expect(result.totalDropped).toBe(0);
    expect(chars[0].evidence).toHaveLength(1);
    expect(log.mock.calls.some((call) => /terminal-punct=1/.test(String(call[0])))).toBe(true);
  });

  it('drops stitched quotes when at least one segment is genuinely fabricated', () => {
    /* "Cold supper it is, then" is in source, but "He winked" is NOT —
       so the segment tier must NOT accept the joined form. */
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.fn();
    const chars: CharacterOutput[] = [
      {
        id: 'halloran',
        name: 'Halloran',
        role: 'captain',
        color: 'halloran',
        evidence: [{ quote: 'Cold supper it is, then. He winked at the parrot.' }],
      },
    ];

    const result = verifyEvidenceAgainstSource(chars, SOURCE, log);

    expect(result.totalDropped).toBe(1);
    expect(result.affectedCharacters).toBe(1);
    expect(chars[0].evidence).toHaveLength(0);
    expect(log.mock.calls[0][0]).toContain('halloran');
    expect(log.mock.calls[0][0]).toMatch(/fabricated quote/i);
    warn.mockRestore();
  });

  it('does not keep a quote when only one segment survives the ≥ 8-char filter', () => {
    /* A single long segment that wasn't matched by tier 1 or 2 cannot
       be rescued by tier 3 — segment-tier requires ≥ 2 surviving
       segments so it can't degenerate into "any substring matches". */
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const chars: CharacterOutput[] = [
      {
        id: 'halloran',
        name: 'Halloran',
        role: 'captain',
        color: 'halloran',
        evidence: [
          /* Two halves, but only one is ≥ 8 chars after stripping. The
           short "No." segment is filtered out so we're left with a
           single segment — tier 3 must refuse it. */
          { quote: 'A fabricated long sentence never in the source. No.' },
        ],
      },
    ];

    const result = verifyEvidenceAgainstSource(chars, SOURCE, () => {});

    expect(result.totalDropped).toBe(1);
    expect(chars[0].evidence).toHaveLength(0);
    warn.mockRestore();
  });

  it('leaves a character with empty evidence (no error) when every quote was fabricated', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const chars: CharacterOutput[] = [
      {
        id: 'ghost',
        name: 'Ghost',
        role: 'spectre',
        color: 'c',
        evidence: [{ quote: 'I never said this in the book.' }, { quote: 'Or this either.' }],
      },
    ];

    const result = verifyEvidenceAgainstSource(chars, SOURCE, () => {});

    expect(result.totalDropped).toBe(2);
    expect(chars[0].evidence).toEqual([]);
    warn.mockRestore();
  });

  it('handles characters with no evidence array at all without throwing', () => {
    const chars: CharacterOutput[] = [
      { id: 'a', name: 'A', role: 'r', color: 'c' },
      { id: 'b', name: 'B', role: 'r', color: 'c', evidence: [] },
    ];
    expect(() => verifyEvidenceAgainstSource(chars, SOURCE, () => {})).not.toThrow();
  });

  it('returns entries[] empty when nothing was dropped', () => {
    const chars: CharacterOutput[] = [
      {
        id: 'halloran',
        name: 'Halloran',
        role: 'captain',
        color: 'c',
        evidence: [{ quote: 'Hard to starboard' }],
      },
    ];
    const result = verifyEvidenceAgainstSource(chars, SOURCE, () => {});
    expect(result.entries).toEqual([]);
  });

  it('returns one dropped entry per fabricated quote with characterName captured at drop-time', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const chars: CharacterOutput[] = [
      {
        id: 'halloran',
        name: 'Halloran',
        role: 'captain',
        color: 'c',
        evidence: [
          /* Genuine fabrication (one segment is invented) — drops at all
           three tiers, preserves the note in the ledger entry. */
          { quote: 'Cold supper it is, then. The kraken danced a jig.', note: 'stitched' },
          { quote: 'Halloran said something profound.' },
        ],
      },
    ];
    const result = verifyEvidenceAgainstSource(chars, SOURCE, () => {});
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toMatchObject({
      characterId: 'halloran',
      characterName: 'Halloran',
      reason: 'not_in_source',
      truncated: false,
      note: 'stitched',
    });
    expect(result.entries[1].note).toBeUndefined();
    warn.mockRestore();
  });

  it('tags empty-after-normalisation drops with the distinct reason', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const chars: CharacterOutput[] = [
      {
        id: 'voiceless',
        name: 'Voiceless',
        role: 'r',
        color: 'c',
        evidence: [
          /* Only quote marks + whitespace — normaliseForMatch strips
           these to '' so the verifier sees an empty needle. */
          { quote: '   "  "   ' },
        ],
      },
    ];
    const result = verifyEvidenceAgainstSource(chars, SOURCE, () => {});
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].reason).toBe('empty_after_normalisation');
    warn.mockRestore();
  });

  it('truncates dropped quotes that exceed the 2000-char cap and flags truncated:true', async () => {
    const { MAX_QUOTE_CHARS } = await import('../store/dropped-quotes.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const huge = 'a'.repeat(MAX_QUOTE_CHARS + 500); // not in source
    const chars: CharacterOutput[] = [
      {
        id: 'verbose',
        name: 'Verbose',
        role: 'r',
        color: 'c',
        evidence: [{ quote: huge }],
      },
    ];
    const result = verifyEvidenceAgainstSource(chars, SOURCE, () => {});
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].quote.length).toBe(MAX_QUOTE_CHARS);
    expect(result.entries[0].truncated).toBe(true);
    warn.mockRestore();
  });
});

describe('mergeRosterChapter — Phase 0a roster merging', () => {
  it('appends new characters to an empty roster in incoming order', () => {
    const roster = new Map<string, CharacterOutput>();
    mergeRosterChapter(roster, [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      { id: 'wren', name: 'Wren', role: 'protagonist', color: 'orange' },
    ]);
    expect(Array.from(roster.keys())).toEqual(['narrator', 'wren']);
  });

  it('merges evidence quotes into an existing entry, deduping on normalised quote text', () => {
    const roster = new Map<string, CharacterOutput>();
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'protagonist',
        color: 'orange',
        evidence: [{ quote: 'Hello world.' }],
      },
    ]);
    /* Same quote with smart-quote variation should NOT add a duplicate. */
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'protagonist',
        color: 'orange',
        evidence: [{ quote: '“Hello world.”' }, { quote: 'Different line.' }],
      },
    ]);
    const wren = roster.get('wren')!;
    expect(wren.evidence).toHaveLength(2);
    expect(wren.evidence!.map((e) => e.quote)).toEqual(['Hello world.', 'Different line.']);
  });

  it('keeps the longer description when a later chapter offers a richer one', () => {
    const roster = new Map<string, CharacterOutput>();
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'protagonist',
        color: 'orange',
        description: 'A girl.',
      },
    ]);
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'protagonist',
        color: 'orange',
        description: 'A telepathic girl with green eyes who has just discovered the Lost Cities.',
      },
    ]);
    expect(roster.get('wren')!.description).toContain('telepathic');
  });

  it('keeps the shorter description if a later chapter is shorter (longest-wins, not latest-wins)', () => {
    const roster = new Map<string, CharacterOutput>();
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'protagonist',
        color: 'orange',
        description: 'A telepathic girl with green eyes who has just discovered the Lost Cities.',
      },
    ]);
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'protagonist',
        color: 'orange',
        description: 'A girl.',
      },
    ]);
    expect(roster.get('wren')!.description).toContain('telepathic');
  });

  it('latest-wins for tone fields when both chapters provide them', () => {
    const roster = new Map<string, CharacterOutput>();
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'p',
        color: 'orange',
        tone: { warmth: 30, pace: 50 },
      },
    ]);
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'p',
        color: 'orange',
        tone: { warmth: 80 } /* pace not provided this round */,
      },
    ]);
    /* warmth updated; pace preserved (don't blank out a known value). */
    expect(roster.get('wren')!.tone).toEqual({ warmth: 80, pace: 50 });
  });

  it('attributes union without duplicates', () => {
    const roster = new Map<string, CharacterOutput>();
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'p',
        color: 'orange',
        attributes: ['curious', 'wry'],
      },
    ]);
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'p',
        color: 'orange',
        attributes: ['wry', 'brave'] /* 'wry' is a duplicate */,
      },
    ]);
    expect(roster.get('wren')!.attributes).toEqual(['curious', 'wry', 'brave']);
  });

  it('first-detection wins for identity fields (gender / ageRange)', () => {
    const roster = new Map<string, CharacterOutput>();
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'p',
        color: 'orange',
        gender: 'female',
        ageRange: 'teen',
      },
    ]);
    /* A later chapter says the model thinks she's male — ignored. The
       model would only flip gender via a hallucination; trust the first
       confident pass. */
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'p',
        color: 'orange',
        gender: 'male',
      },
    ]);
    expect(roster.get('wren')!.gender).toBe('female');
    expect(roster.get('wren')!.ageRange).toBe('teen');
  });

  it('records a divergent same-id name form as an alias instead of dropping it', () => {
    /* The model emits the same id with a fuller name in a later chapter
       (e.g. «Антон» then «Антон Городецкий»). First-detection wins for the
       display name, but the divergent form must be preserved as an alias
       so cast review can surface it — not silently discarded. */
    const roster = new Map<string, CharacterOutput>();
    mergeRosterChapter(roster, [{ id: 'anton', name: 'Антон', role: 'Иной', color: 'blue' }]);
    mergeRosterChapter(roster, [
      { id: 'anton', name: 'Антон Городецкий', role: 'Иной', color: 'blue' },
    ]);
    const anton = roster.get('anton')!;
    expect(anton.name).toBe('Антон');
    expect(anton.aliases).toEqual(['Антон Городецкий']);
  });

  it('does not alias an identical name, and never adds the entry’s own name', () => {
    const roster = new Map<string, CharacterOutput>();
    mergeRosterChapter(roster, [{ id: 'wren', name: 'Wren', role: 'p', color: 'orange' }]);
    mergeRosterChapter(roster, [{ id: 'wren', name: 'Wren', role: 'p', color: 'orange' }]);
    expect(roster.get('wren')!.aliases ?? []).toEqual([]);
  });

  it('unions incoming aliases, deduping case-insensitively and excluding the display name', () => {
    const roster = new Map<string, CharacterOutput>();
    mergeRosterChapter(roster, [
      { id: 'wren', name: 'Wren', role: 'p', color: 'orange', aliases: ['Wren Sparrow'] },
    ]);
    mergeRosterChapter(roster, [
      {
        id: 'wren',
        name: 'Sparrow',
        role: 'p',
        color: 'orange',
        aliases: ['wren sparrow', 'Wren'] /* dup of alias (case) + dup of display name */,
      },
    ]);
    /* 'Sparrow' (divergent name) added; 'Wren Sparrow' kept once (case dedup);
       'Wren' never added because it is the display name. */
    expect(roster.get('wren')!.aliases).toEqual(['Wren Sparrow', 'Sparrow']);
  });

  it('does not mutate the incoming chapter outputs (defensive clone)', () => {
    const roster = new Map<string, CharacterOutput>();
    const incoming: CharacterOutput[] = [
      {
        id: 'wren',
        name: 'Wren',
        role: 'p',
        color: 'orange',
        attributes: ['curious'],
        evidence: [{ quote: 'a' }],
        tone: { warmth: 30 },
      },
    ];
    mergeRosterChapter(roster, incoming);
    /* Mutate the merged copy. */
    roster.get('wren')!.attributes!.push('wry');
    roster.get('wren')!.evidence!.push({ quote: 'b' });
    roster.get('wren')!.tone!.warmth = 80;
    /* Incoming is unchanged. */
    expect(incoming[0].attributes).toEqual(['curious']);
    expect(incoming[0].evidence).toEqual([{ quote: 'a' }]);
    expect(incoming[0].tone).toEqual({ warmth: 30 });
  });
});

/* Regression for the "Chapter 18/59 · 1:16 of ~0:40 · over budget" screenshot —
   the old Phase 0a formula was `30s baseline + 0.5ms × chars`, which gave ~0:40
   for a 20k-char chapter on local Ollama that was actually taking 2-4 minutes
   per chapter. Once any prior chapter has run, the estimate must come from the
   observed rate, not the static formula. */
describe('clampStageEstMs (whole-stage estimate — floor only, no 10-min cap)', () => {
  it('floors a tiny estimate at MIN_EST_MS', () => {
    expect(clampStageEstMs(100)).toBe(3000);
  });
  it('does NOT cap a large aggregate at 10 minutes (regression: local-model ETA pinned at ~10m)', () => {
    /* A 9-chapter book on local qwen3.5:4b can run ~90 min; the old clamp
       pinned the aggregate at 600_000 ms and the per-chapter ticker divided
       that down to absurd values. */
    expect(clampStageEstMs(90 * 60 * 1000)).toBe(90 * 60 * 1000);
  });
  it('rounds fractional milliseconds', () => {
    expect(clampStageEstMs(123_456.7)).toBe(123_457);
  });
});

describe('durationsForEngine (model-switch ETA staleness guard)', () => {
  it('seeds the cached durations when the engine matches', () => {
    const d = { 1: 30_000, 2: 45_000 };
    expect(durationsForEngine(d, 'local', 'local')).toBe(d);
  });
  it('discards durations produced by a different engine (Gemini cache → Qwen run)', () => {
    const d = { 1: 5_000 }; // Gemini-paced — would mis-seed a local run ~10x
    expect(durationsForEngine(d, 'gemini', 'local')).toEqual({});
  });
  it('discards untagged legacy durations (no stored engine)', () => {
    expect(durationsForEngine({ 1: 5_000 }, undefined, 'local')).toEqual({});
  });
  it('returns an empty map when there are no cached durations', () => {
    expect(durationsForEngine(undefined, 'local', 'local')).toEqual({});
  });
});

describe('engine/device-aware first-chapter fallback rate', () => {
  it('uses the fast CUDA rate for local on GPU', () => {
    expect(localFallbackMsPerChar('cuda')).toBe(1.2);
  });
  it('uses the ~10x slower rate for local on CPU', () => {
    expect(localFallbackMsPerChar('cpu')).toBe(12);
  });
  it('defaults unknown-device local to the GPU rate (the app target box)', () => {
    expect(localFallbackMsPerChar('unknown')).toBe(1.2);
  });
  it('keeps the Gemini rate for cloud regardless of device', () => {
    expect(engineFallbackMsPerChar('gemini', 'cpu')).toBe(0.5);
    expect(engineFallbackMsPerChar('gemini', 'cuda')).toBe(0.5);
  });
  it('routes local through the device-aware resolver', () => {
    expect(engineFallbackMsPerChar('local', 'cpu')).toBe(12);
    expect(engineFallbackMsPerChar('local', 'cuda')).toBe(1.2);
  });
});

describe('projectChapterEstMsFromOutput (mid-chapter live ETA refinement)', () => {
  it('returns null before enough time has elapsed', () => {
    expect(projectChapterEstMsFromOutput(5_000, 10_000, 100_000, 1.2)).toBeNull();
  });
  it('returns null with too few output bytes', () => {
    expect(projectChapterEstMsFromOutput(20_000, 500, 100_000, 1.2)).toBeNull();
  });
  it('projects total time from throughput once the signal is strong', () => {
    /* 100k input × 1.2 ratio = 120k expected output bytes. 30k received in
       60s → 25% done → ~240s total. */
    const out = projectChapterEstMsFromOutput(60_000, 30_000, 100_000, 1.2);
    expect(out).toBe(240_000);
  });
  it('caps apparent completion at 95% so a near-done chapter does not under-shoot', () => {
    // received >> expected → frac clamps to 0.95, not >1.
    const out = projectChapterEstMsFromOutput(60_000, 1_000_000, 100_000, 1.2);
    expect(out).toBe(Math.round(60_000 / 0.95));
  });
  it('returns null on a degenerate ratio or input', () => {
    expect(projectChapterEstMsFromOutput(60_000, 30_000, 0, 1.2)).toBeNull();
    expect(projectChapterEstMsFromOutput(60_000, 30_000, 100_000, 0)).toBeNull();
  });
});

describe('refineCastChapterEstMs (Phase-0a live ETA — section-progress + no-over-budget floor)', () => {
  it('projects total from section progress once ≥1 section is done', () => {
    // 1 of 4 sections done in 60s → ~240s total (dwarfs the 30s base).
    expect(refineCastChapterEstMs(60_000, 30_000, 1, 4)).toBe(240_000);
    // 3 of 4 done in 300s → ~400s total.
    expect(refineCastChapterEstMs(300_000, 30_000, 3, 4)).toBe(400_000);
  });

  it('never reads "over budget": estimate always sits above elapsed', () => {
    // A too-low base (the first-chapter lie) + no section data → floor wins.
    const est = refineCastChapterEstMs(120_000, 5_000, 0, 1);
    expect(est).toBeGreaterThan(120_000);
    expect(est).toBe(Math.round(120_000 * 1.1) + 3000);
  });

  it('keeps the base estimate early when it is comfortably ahead', () => {
    // Single-section chapter, 10s elapsed, 120s base → base wins (ahead of floor).
    expect(refineCastChapterEstMs(10_000, 120_000, 0, 1)).toBe(120_000);
  });

  it('the section projection still floors above elapsed near the end', () => {
    // Last section running long: done=3/4, elapsed 390s → proj 520s (still ahead).
    expect(refineCastChapterEstMs(390_000, 30_000, 3, 4)).toBe(520_000);
  });
});

describe('chapterEstFromObserved', () => {
  it('falls back to the supplied baseline before any samples exist', () => {
    expect(chapterEstFromObserved(20_111, 0, 0, 40_000)).toBe(40_000);
  });

  it('uses observed ms-per-char once at least one chapter has completed', () => {
    /* 4 chapters at the rates from the bug screenshot: 30+45+56+64 = 195s
       across 6507+7909+13614+18296 = 46326 chars → ~4.21 ms/char. A new
       20,111-char chapter projects to ~85s, not ~40s. */
    const observed = chapterEstFromObserved(20_111, 195_000, 46_326, 40_000);
    expect(observed).toBeGreaterThan(80_000);
    expect(observed).toBeLessThan(90_000);
  });

  it('floors at 2s so micro-chapters do not teleport through the live ticker', () => {
    expect(chapterEstFromObserved(50, 195_000, 46_326, 40_000)).toBe(2000);
  });

  it('grows the estimate when the model proves much slower than the baseline', () => {
    /* Local Ollama at ~10ms/char (≈100 chars/sec, matching the screenshot's
       heartbeat). For a 20k-char chapter we want ~200s, not the
       baseline's ~40s. */
    const observed = chapterEstFromObserved(20_000, 50_000, 5_000, 40_000);
    expect(observed).toBeGreaterThanOrEqual(195_000);
  });
});

describe('projectRemainingMs', () => {
  it('returns the static fallbacks when nothing has been observed yet', () => {
    const r = projectRemainingMs({
      phase0WallClockMs: 0,
      phase0CharsDone: 0,
      phase0CharsRemaining: 100_000,
      phase1WallClockMs: 0,
      phase1CharsDone: 0,
      phase1CharsRemaining: 100_000,
      fallbackPhase0Ms: 60_000,
      fallbackPhase1Ms: 300_000,
    });
    expect(r).toBe(360_000);
  });

  it('uses wall-clock-per-char (concurrency-aware) once Phase 0a has samples', () => {
    /* 100k chars done in 200s wall-clock (under concurrency-2 these
       chapters' per-chapter sum-of-ms would be ~400s, but the user's
       wall-clock experience is 200s). Remaining 100k cast chars at the
       same rate = another 200s. Phase 1 over the same 100k chars at
       STAGE2_STRETCH (5×) the rate = ~1000s. Total ≈ 1200s. */
    const r = projectRemainingMs({
      phase0WallClockMs: 200_000,
      phase0CharsDone: 100_000,
      phase0CharsRemaining: 100_000,
      phase1WallClockMs: 0,
      phase1CharsDone: 0,
      phase1CharsRemaining: 100_000,
      fallbackPhase0Ms: 60_000,
      fallbackPhase1Ms: 60_000,
    });
    /* 200s phase-0-remaining + 1000s phase-1-projection = 1.2M ms. */
    expect(r).toBeGreaterThan(1_100_000);
    expect(r).toBeLessThan(1_300_000);
  });

  it('prefers Phase 1 wall-clock when Phase 1 has its own samples', () => {
    /* Phase 0 averaged 2ms/char wall-clock (would project Phase 1 at
       10ms/char via STAGE2_STRETCH), but Phase 1's own samples show
       it's actually faster — 8ms/char. Prefer Phase 1's number. */
    const r = projectRemainingMs({
      phase0WallClockMs: 200_000,
      phase0CharsDone: 100_000,
      phase0CharsRemaining: 0,
      phase1WallClockMs: 80_000,
      phase1CharsDone: 10_000,
      phase1CharsRemaining: 50_000,
      fallbackPhase0Ms: 0,
      fallbackPhase1Ms: 999_000,
    });
    /* 50k × 8ms/char = 400,000ms — not 50k × 10ms/char and not the fallback. */
    expect(r).toBe(400_000);
  });
});

/* Regression for the second screenshot — "25 of 59 chapters already cached"
   but the heading still showed "~38 minutes" and the per-chapter budget
   reverted to the static formula. The cache must surface its persisted
   durations and the route must use them. */
describe('AnalysisCache schema — persisted durations', () => {
  it('round-trips castDurations and stage2Durations through load/save', async () => {
    const { loadAnalysisCache, saveAnalysisCache, clearAnalysisCache } =
      await import('../store/analysis-cache.js');
    const id = `test-durations-${Date.now()}`;
    try {
      await saveAnalysisCache(id, {
        chapters: {},
        castDurations: { 1: 30_000, 2: 45_000 },
        stage2Durations: { 1: 120_000 },
      });
      const loaded = await loadAnalysisCache(id);
      expect(loaded.castDurations).toEqual({ 1: 30_000, 2: 45_000 });
      expect(loaded.stage2Durations).toEqual({ 1: 120_000 });
    } finally {
      await clearAnalysisCache(id);
    }
  });

  it('returns undefined duration fields when the cache predates the feature', async () => {
    const { loadAnalysisCache, saveAnalysisCache, clearAnalysisCache } =
      await import('../store/analysis-cache.js');
    const id = `test-legacy-cache-${Date.now()}`;
    try {
      /* Simulate an older cache file that only has chapters{} — no
         durations field. The route's seeding loop must tolerate this
         and start from 0 trackers without throwing. */
      await saveAnalysisCache(id, { chapters: {} });
      const loaded = await loadAnalysisCache(id);
      expect(loaded.castDurations).toBeUndefined();
      expect(loaded.stage2Durations).toBeUndefined();
    } finally {
      await clearAnalysisCache(id);
    }
  });

  /* failedChapterIds backs the analysing view's per-chapter Retry buttons
     and the full-route's resume-with-retry behaviour. The cache must keep
     it across save/load, AND legacy caches written before the field
     existed must still load without exploding — otherwise `npm run dev`
     against an existing partial book breaks on the first resume. */
  it('round-trips failedChapterIds through load/save', async () => {
    const { loadAnalysisCache, saveAnalysisCache, clearAnalysisCache } =
      await import('../store/analysis-cache.js');
    const id = `test-failedchapterids-${Date.now()}`;
    try {
      await saveAnalysisCache(id, {
        chapters: {},
        failedChapterIds: [44, 49],
      });
      const loaded = await loadAnalysisCache(id);
      expect(loaded.failedChapterIds).toEqual([44, 49]);
    } finally {
      await clearAnalysisCache(id);
    }
  });

  it('returns undefined failedChapterIds for caches that predate the field', async () => {
    const { loadAnalysisCache, saveAnalysisCache, clearAnalysisCache } =
      await import('../store/analysis-cache.js');
    const id = `test-legacy-failed-${Date.now()}`;
    try {
      await saveAnalysisCache(id, { chapters: {} });
      const loaded = await loadAnalysisCache(id);
      expect(loaded.failedChapterIds).toBeUndefined();
    } finally {
      await clearAnalysisCache(id);
    }
  });
});

/* clearFailedChapterId centralises the "did a previously-failed chapter
   just recover?" check used by both the full /analysis/stream route
   (Phase 0a re-queue success path) and the subset /analysis/chapters
   route. The two routes were duplicating the check inline, and they
   drifted: the full route's clear was wrapped in a truthy-length
   guard that re-saved a defined `failedChapterIds: []` even when the
   id wasn't actually in the list, while the subset route's path missed
   the SSE emission entirely. Promoting it to a tested helper keeps the
   emit-on-recovery invariant ("chapter-resolved fires iff the id was
   in the list") on a single line that both routes share. */
describe('clearFailedChapterId — recovery detection helper', () => {
  it('returns true and removes the id when it was in the list', () => {
    const cache = { failedChapterIds: [44, 49] };
    expect(clearFailedChapterId(cache, 44)).toBe(true);
    expect(cache.failedChapterIds).toEqual([49]);
  });

  it('returns false and leaves the list intact when the id was not present', () => {
    const cache = { failedChapterIds: [44, 49] };
    expect(clearFailedChapterId(cache, 999)).toBe(false);
    expect(cache.failedChapterIds).toEqual([44, 49]);
  });

  it('returns false when the field is undefined (legacy cache); does not initialise it', () => {
    const cache: { failedChapterIds?: number[] } = {};
    expect(clearFailedChapterId(cache, 44)).toBe(false);
    expect(cache.failedChapterIds).toBeUndefined();
  });

  it('returns false when the field is an empty array; does not flip the empty array', () => {
    const cache = { failedChapterIds: [] as number[] };
    expect(clearFailedChapterId(cache, 44)).toBe(false);
    expect(cache.failedChapterIds).toEqual([]);
  });

  it('is idempotent — a second call for the same id returns false (no double-emit)', () => {
    /* The route emits chapter-resolved on a true return. A double-call
       (e.g. retry-of-already-recovered-chapter) must not double-fire
       the event or the FE would see the row "resolve twice" and could
       race the panel state with a chapter-failed re-add. */
    const cache = { failedChapterIds: [44] };
    expect(clearFailedChapterId(cache, 44)).toBe(true);
    expect(clearFailedChapterId(cache, 44)).toBe(false);
    expect(cache.failedChapterIds).toEqual([]);
  });

  /* #3435 M8 — a phase argument makes the clear conditional: a Phase-1
     completion clears an attribution record only, never a cast one. */
  it('with a phase, clears only a record of that phase', () => {
    const rec = (phase: 'cast' | 'attribution') => ({ code: 'c', message: 'm', remediation: 'r', phase });
    const castCache = { failedChapterIds: [44], failedChapterErrors: { '44': rec('cast') } };
    expect(clearFailedChapterId(castCache, 44, 'attribution')).toBe(false);
    expect(castCache.failedChapterIds).toEqual([44]);
    expect(castCache.failedChapterErrors['44']).toBeDefined();

    const attrCache = { failedChapterIds: [44], failedChapterErrors: { '44': rec('attribution') } };
    expect(clearFailedChapterId(attrCache, 44, 'attribution')).toBe(true);
    expect(attrCache.failedChapterIds).toEqual([]);
    expect(attrCache.failedChapterErrors).toEqual({});
  });
});

describe('failedChapterErrors records (spec A4)', () => {
  it('recordFailedChapter writes id + error record', () => {
    const cache: {
      failedChapterIds?: number[];
      failedChapterErrors?: Record<string, { code: string; message: string; remediation: string }>;
    } = {};
    recordFailedChapter(
      cache,
      7,
      {
        code: 'analyzer-unreachable',
        userMessage: 'msg',
        remediation: 'fix',
      },
      'cast',
    );
    expect(cache.failedChapterIds).toEqual([7]);
    expect(cache.failedChapterErrors?.['7']).toEqual({
      code: 'analyzer-unreachable',
      message: 'msg',
      remediation: 'fix',
      phase: 'cast',
    });
  });
  it('recordFailedChapter: attribution write onto a cast record is a no-op and returns the cast record', () => {
    const cache: {
      failedChapterIds?: number[];
      failedChapterErrors?: Record<
        string,
        { code: string; message: string; remediation: string; phase?: 'cast' | 'attribution' }
      >;
    } = {};
    recordFailedChapter(
      cache,
      7,
      { code: 'analyzer-unreachable', userMessage: 'cast msg', remediation: 'cast fix' },
      'cast',
    );
    const effective = recordFailedChapter(
      cache,
      7,
      { code: 'attribution-incomplete', userMessage: 'attr msg', remediation: 'attr fix' },
      'attribution',
    );
    const expected = {
      code: 'analyzer-unreachable',
      message: 'cast msg',
      remediation: 'cast fix',
      phase: 'cast',
    };
    expect(effective).toEqual(expected);
    /* #3435 — the returned record always carries its phase (typecheck-pinned). */
    expectTypeOf(effective.phase).toEqualTypeOf<'cast' | 'attribution'>();
    expect(cache.failedChapterErrors?.['7']).toEqual(expected);
    expect(cache.failedChapterIds).toEqual([7]);
  });
  it('clearFailedChapterId clears the record alongside the id', () => {
    const cache = {
      failedChapterIds: [7],
      failedChapterErrors: { '7': { code: 'unknown', message: 'm', remediation: 'r' } },
    };
    expect(clearFailedChapterId(cache, 7)).toBe(true);
    expect(cache.failedChapterIds).toEqual([]);
    expect(cache.failedChapterErrors['7']).toBeUndefined();
  });
});

describe('chapter-failed replay map (spec A4 — reconnect carries code/remediation)', () => {
  function makeJob() {
    return {
      replay: { failedByChapterId: new Map(), logs: [], warnings: new Map() },
    } as unknown as Parameters<typeof trackForReplay>[0];
  }
  it('stores code + remediation off a chapter-failed event', () => {
    const job = makeJob();
    trackForReplay(job, {
      kind: 'chapter-failed',
      chapterId: 3,
      message: 'analyzer down',
      code: 'analyzer-unreachable',
      remediation: 'start ollama',
      phase: 'cast',
    });
    expect(
      (job as { replay: { failedByChapterId: Map<number, unknown> } }).replay.failedByChapterId.get(
        3,
      ),
    ).toEqual({
      kind: 'chapter-failed',
      chapterId: 3,
      message: 'analyzer down',
      code: 'analyzer-unreachable',
      remediation: 'start ollama',
      phase: 'cast',
    });
  });
  it('chapter-resolved drops the entry', () => {
    const job = makeJob();
    trackForReplay(job, { kind: 'chapter-failed', chapterId: 3, message: 'm' });
    trackForReplay(job, { kind: 'chapter-resolved', chapterId: 3 });
    expect(
      (job as { replay: { failedByChapterId: Map<number, unknown> } }).replay.failedByChapterId
        .size,
    ).toBe(0);
  });
});

describe('warning replay (#2015 — an advisory survives a disconnect)', () => {
  function makeJob(): AnalysisJob {
    return {
      controller: new AbortController(),
      subscribers: new Set(),
      manuscriptId: 'm1',
      kind: 'main',
      bookDir: null,
      engine: 'gemini',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
      lastDiskWriteAt: 0,
    } as unknown as AnalysisJob;
  }

  it('replays a warning emitted while nobody was listening', () => {
    const job = makeJob();
    trackForReplay(job, {
      kind: 'warning',
      code: 'example-warning',
      message: 'Another change landed.',
    });

    const sent: unknown[] = [];
    replayCatchUp(job, (ev) => sent.push(ev));

    expect(sent).toContainEqual({
      kind: 'warning',
      code: 'example-warning',
      message: 'Another change landed.',
    });
  });

  it('dedupes by code — five sites conflicting once replay ONE advisory, not five', () => {
    const job = makeJob();
    for (let i = 0; i < 5; i++) {
      trackForReplay(job, {
        kind: 'warning',
        code: 'example-warning',
        message: `attempt ${i}`,
      });
    }
    const sent: unknown[] = [];
    replayCatchUp(job, (ev) => sent.push(ev));
    expect(sent.filter((e) => (e as { kind?: string }).kind === 'warning')).toHaveLength(1);
  });

  it('ignores a malformed warning rather than storing an undefined key', () => {
    const job = makeJob();
    trackForReplay(job, { kind: 'warning' });
    trackForReplay(job, { kind: 'warning', code: 'x' });
    trackForReplay(job, { kind: 'warning', message: 'no code' });
    const sent: unknown[] = [];
    replayCatchUp(job, (ev) => sent.push(ev));
    expect(sent).toHaveLength(0);
  });
});

/* Bug-3 diagnosis (Task B4): a page reload re-subscribes to the sticky job and
   the server replays `job.replay.lastPhase` verbatim via replayCatchUp. The
   live elapsed/sentence rows survive a reload IFF that snapshot is kept fresh.
   `send` (analysis.ts) routes EVERY payload through trackForReplay, and every
   `sendLiveTick` emits a `kind:'phase'` event — so trackForReplay overwrites
   `lastPhase` with the latest `live` snapshot on every tick. This pins the
   forwarding half of that contract: whatever `live.chapters` (incl. elapsedMs)
   `lastPhase` holds at reconnect is exactly what replayCatchUp re-emits. */
describe('replayCatchUp forwards live chapter rows on reconnect (bug 3 buffer)', () => {
  function makeJob(lastPhase: unknown) {
    return {
      replay: {
        lastPhase,
        logs: [],
        failedByChapterId: new Map(),
        warnings: new Map(),
      },
    } as unknown as Parameters<typeof replayCatchUp>[0];
  }

  it('re-emits the live chapter with its elapsedMs held in lastPhase', () => {
    const livePhase = {
      kind: 'phase',
      phaseId: 1,
      progress: 0.4,
      label: 'Casting voices',
      live: {
        totalChapters: 3,
        chapters: [
          {
            chapterIndex: 1,
            chapterTitle: 'Chapter One',
            elapsedMs: 302000,
            estMs: 400000,
            sectionsDone: 2,
            sectionsTotal: 5,
          },
        ],
      },
    };
    const job = makeJob(livePhase);
    const captured: unknown[] = [];
    replayCatchUp(job, (ev) => captured.push(ev));

    const phaseEv = captured.find(
      (e) => (e as { kind?: string }).kind === 'phase',
    ) as typeof livePhase | undefined;
    expect(phaseEv).toBeDefined();
    expect(phaseEv!.live?.chapters).toHaveLength(1);
    expect(phaseEv!.live?.chapters[0]).toMatchObject({
      chapterIndex: 1,
      elapsedMs: 302000,
    });
  });

  it('a live tick refreshes lastPhase so reconnect replays the latest elapsed', () => {
    // Simulate two successive live ticks landing in the replay buffer via the
    // same trackForReplay path `send` uses, then a reconnect replay.
    const job = makeJob(undefined);
    const tick = (elapsedMs: number) =>
      trackForReplay(job, {
        kind: 'phase',
        phaseId: 1,
        progress: 0.5,
        label: 'Casting voices',
        live: { totalChapters: 1, chapters: [{ chapterIndex: 1, elapsedMs }] },
      });
    tick(120000);
    tick(305000); // newest tick wins

    const captured: unknown[] = [];
    replayCatchUp(job, (ev) => captured.push(ev));
    const phaseEv = captured.find(
      (e) => (e as { kind?: string }).kind === 'phase',
    ) as { live?: { chapters: { elapsedMs: number }[] } } | undefined;
    expect(phaseEv?.live?.chapters[0].elapsedMs).toBe(305000);
  });
});

/* isPhase0aCoverageComplete gates stage1 finalisation in the subset-retry
   path. Without it, a sparse chapterCast (only some chapters run) plus
   failedChapterIds=[] would let rebuildRoster() write a partial roster
   over an existing richer one — see the regression on "The Floodmark" cited
   in the helper's comment. */
describe('isPhase0aCoverageComplete — Phase 0a coverage gate for stage1 finalisation', () => {
  const makeChar = (id: string): CharacterOutput => ({
    id,
    name: id,
    role: 'character',
    color: 'unset',
    evidence: [{ quote: `${id}'s quote, long enough to look real.` }],
  });

  it('returns complete when every non-excluded chapter has a non-empty chapterCast entry', () => {
    const chapterCast: Record<number, CharacterOutput[]> = {
      1: [makeChar('narrator'), makeChar('wren')],
      2: [makeChar('wren'), makeChar('marlow')],
      3: [makeChar('narrator')],
    };
    const result = isPhase0aCoverageComplete(chapterCast, [{ id: 1 }, { id: 2 }, { id: 3 }], []);
    expect(result).toEqual({ complete: true, missingChapterIds: [], totalRequired: 3 });
  });

  it('flags missing chapters when chapterCast is sparse (The Floodmark-style regression)', () => {
    /* 5 chapters required, only 2 covered. */
    const chapterCast: Record<number, CharacterOutput[]> = {
      1: [makeChar('narrator')],
      3: [makeChar('narrator')],
    };
    const result = isPhase0aCoverageComplete(chapterCast, [
      { id: 1 },
      { id: 2 },
      { id: 3 },
      { id: 4 },
      { id: 5 },
    ], []);
    expect(result.complete).toBe(false);
    expect(result.missingChapterIds).toEqual([2, 4, 5]);
    expect(result.totalRequired).toBe(5);
  });

  it('treats an empty-array entry as missing only when the chapter is in the cast-failed ids (#3435: [] marks a failure only with a cast record)', () => {
    const chapterCast: Record<number, CharacterOutput[]> = {
      1: [makeChar('narrator')],
      2: [], // failure marker
      3: [makeChar('narrator')],
    };
    const result = isPhase0aCoverageComplete(chapterCast, [{ id: 1 }, { id: 2 }, { id: 3 }], [2]);
    expect(result.complete).toBe(false);
    expect(result.missingChapterIds).toEqual([2]);
    expect(result.totalRequired).toBe(3);
  });

  it('an empty-array entry with no cast record is a narration-only chapter and counts as covered (P-theta)', () => {
    const chapterCast: Record<number, CharacterOutput[]> = {
      1: [makeChar('narrator')],
      2: [],
      3: [makeChar('narrator')],
    };
    const result = isPhase0aCoverageComplete(chapterCast, [{ id: 1 }, { id: 2 }, { id: 3 }], []);
    expect(result).toEqual({ complete: true, missingChapterIds: [], totalRequired: 3 });
  });

  it('a chapter with no chapterCast key at all is still missing', () => {
    const result = isPhase0aCoverageComplete({ 1: [makeChar('narrator')] }, [{ id: 1 }, { id: 2 }], []);
    expect(result.missingChapterIds).toEqual([2]);
  });

  it('excluded chapters do not count toward coverage', () => {
    /* Chapter 2 is excluded (Dedication / front matter the user opted out
       of narrating). It must NOT be required for stage1 finalisation —
       Phase 0a deliberately skips excluded chapters. */
    const chapterCast: Record<number, CharacterOutput[]> = {
      1: [makeChar('narrator')],
      3: [makeChar('narrator')],
    };
    const result = isPhase0aCoverageComplete(chapterCast, [
      { id: 1 },
      { id: 2, excluded: true },
      { id: 3 },
    ], []);
    expect(result).toEqual({ complete: true, missingChapterIds: [], totalRequired: 2 });
  });

  it('zero non-excluded chapters trivially complete (nothing to require)', () => {
    /* An entirely-excluded book is degenerate but shouldn't crash. */
    const result = isPhase0aCoverageComplete({}, [
      { id: 1, excluded: true },
      { id: 2, excluded: true },
    ], []);
    expect(result).toEqual({ complete: true, missingChapterIds: [], totalRequired: 0 });
  });

  it('empty chapter hints returns complete (degenerate; caller is responsible for upstream validation)', () => {
    const result = isPhase0aCoverageComplete({}, [], []);
    expect(result).toEqual({ complete: true, missingChapterIds: [], totalRequired: 0 });
  });
});

/* #3435 (plan 287 spec 2.1) — the phase-aware readers of the failure record
   that need no pending set. */
describe('castFailedChapterIds / promoteCastRecordToAttribution', () => {
  const rec = (phase: 'cast' | 'attribution') => ({ code: 'x', message: 'm', remediation: 'r', phase });

  it('lists only non-excluded ids whose record is a cast failure', () => {
    const cache = {
      failedChapterIds: [1, 2, 3, 4],
      failedChapterErrors: { '1': rec('cast'), '2': rec('attribution'), '3': rec('cast'), '4': rec('cast') },
    };
    const hints = [{ id: 1 }, { id: 2 }, { id: 3, excluded: true }, { id: 4 }];
    expect(castFailedChapterIds(cache, hints)).toEqual([1, 4]);
  });

  it('an empty or absent failure list gives no ids', () => {
    expect(castFailedChapterIds({}, [{ id: 1 }])).toEqual([]);
  });

  it('promotes a cast record to attribution and reports whether it did', () => {
    const cache = {
      failedChapterIds: [1, 2],
      failedChapterErrors: { '1': rec('cast'), '2': rec('attribution') },
    };
    expect(promoteCastRecordToAttribution(cache, 1)).toBe(true);
    expect(cache.failedChapterErrors['1'].phase).toBe('attribution');
    expect(promoteCastRecordToAttribution(cache, 2)).toBe(false);
    expect(promoteCastRecordToAttribution(cache, 9)).toBe(false);
    expect(cache.failedChapterIds).toEqual([1, 2]);
  });
});

/* reconcileSentenceCharacterIds is the Phase 1 disk-write safety net for
   orphan characterIds. Without it, manuscript-edits.json can carry IDs
   that don't exist in cast.json — exactly what we found on "The Floodmark"
   where 153 sentences referenced marlow/oduvan/maerin/linnet/wren after
   cast.json had been collapsed to Narrator-only by the partial-cache bug
   fixed in A1. */
describe('reconcileSentenceCharacterIds — Phase 1 orphan id demoter', () => {
  const makeSentence = (
    id: number,
    chapterId: number,
    characterId: string,
    text = `s${id}`,
  ): SentenceOutput => ({
    id,
    chapterId,
    characterId,
    text,
  });

  it('passes through sentences whose characterId is in validIds (no-op)', () => {
    const sentences = [
      makeSentence(1, 1, 'narrator'),
      makeSentence(2, 1, 'wren'),
      makeSentence(3, 2, 'marlow'),
    ];
    const result = reconcileSentenceCharacterIds(
      sentences,
      new Set(['narrator', 'wren', 'marlow']),
    );
    expect(result.demotedCount).toBe(0);
    expect(result.sentences).toEqual(sentences);
    expect(result.demotedByOriginalId.size).toBe(0);
  });

  it('demotes sentences whose characterId is missing from validIds to narrator (default fallback)', () => {
    /* The Floodmark-style regression: stage1 has [narrator] only, but Phase 1
       attributed to marlow/oduvan/maerin. Those ids become narrator at
       write time, preserving the rest of the sentence shape. */
    const sentences = [
      makeSentence(1, 1, 'narrator', 'Wren hailed me.'),
      makeSentence(2, 1, 'marlow', 'Hey, Foster.'),
      makeSentence(3, 2, 'oduvan', 'Yeti pee, fascinating.'),
      makeSentence(4, 2, 'narrator', 'Oduvan sighed.'),
    ];
    const result = reconcileSentenceCharacterIds(sentences, new Set(['narrator']));
    expect(result.demotedCount).toBe(2);
    expect(result.sentences.map((s) => s.characterId)).toEqual([
      'narrator',
      'narrator',
      'narrator',
      'narrator',
    ]);
    /* Non-characterId fields preserved verbatim. */
    expect(result.sentences[1].id).toBe(2);
    expect(result.sentences[1].text).toBe('Hey, Foster.');
    expect(result.sentences[2].chapterId).toBe(2);
    expect(result.sentences[2].text).toBe('Yeti pee, fascinating.');
    /* Per-original-id breakdown lets the caller surface a useful log line. */
    expect(result.demotedByOriginalId.get('marlow')).toBe(1);
    expect(result.demotedByOriginalId.get('oduvan')).toBe(1);
  });

  it('honours a custom fallbackId (caller can route to "unknown" instead of narrator)', () => {
    const sentences = [makeSentence(1, 1, 'marlow')];
    const result = reconcileSentenceCharacterIds(sentences, new Set(['narrator']), {
      fallbackId: 'unknown',
    });
    expect(result.sentences[0].characterId).toBe('unknown');
  });

  it('invokes onDemote for each orphan sentence with the original id intact', () => {
    const sentences = [
      makeSentence(1, 1, 'narrator'),
      makeSentence(2, 1, 'marlow'),
      makeSentence(3, 2, 'marlow'),
    ];
    const demotions: Array<{ sentenceId: number; originalId: string }> = [];
    reconcileSentenceCharacterIds(sentences, new Set(['narrator']), {
      onDemote: ({ sentence, originalId }) => {
        demotions.push({ sentenceId: sentence.id, originalId });
      },
    });
    expect(demotions).toEqual([
      { sentenceId: 2, originalId: 'marlow' },
      { sentenceId: 3, originalId: 'marlow' },
    ]);
  });

  it('returns a fresh array — caller-provided input is not mutated', () => {
    const sentences = [makeSentence(1, 1, 'marlow')];
    const before = JSON.stringify(sentences);
    reconcileSentenceCharacterIds(sentences, new Set(['narrator']));
    expect(JSON.stringify(sentences)).toBe(before);
  });

  // #1984 D18 — this is the site that matters: it runs by default,
  // knob-independently, and is the #1984 incident's own mechanism
  // (a roster-shrink demotion). `priorCharacterId` must record the id it
  // overwrote so the attribution-health metric can tell "engine demoted this"
  // apart from "the model said narrator".
  it('records the roster-shrink demotion, which is the #1984 incident mechanism', () => {
    const r = reconcileSentenceCharacterIds(
      [makeSentence(1, 1, 'dropped-char', '— Никого здесь не было.')],
      new Set(['egor', 'narrator']),
    );
    expect(r.sentences[0].characterId).toBe('narrator');
    expect(r.sentences[0].priorCharacterId).toBe('dropped-char');
    expect(r.demotedCount).toBe(1);
  });

  it('a sentence that is not demoted carries no priorCharacterId', () => {
    const r = reconcileSentenceCharacterIds(
      [makeSentence(1, 1, 'egor')],
      new Set(['egor', 'narrator']),
    );
    expect(r.sentences[0].priorCharacterId).toBeUndefined();
  });

  it('empty input is a no-op (zero counts, empty output)', () => {
    const result = reconcileSentenceCharacterIds([], new Set(['narrator']));
    expect(result.demotedCount).toBe(0);
    expect(result.sentences).toEqual([]);
    expect(result.demotedByOriginalId.size).toBe(0);
  });
});

describe('remapCjkHonorificIds — CJK title-variant rescue before demotion', () => {
  const makeSentence = (
    id: number,
    chapterId: number,
    characterId: string,
    text = `s${id}`,
  ): SentenceOutput => ({ id, chapterId, characterId, text });

  it('remaps honorific-fused orphan ids to their roster id on a zh book', () => {
    /* The observed failure: roster id is the bare "奥杜万"; Phase-1 attributed
       some lines to the fused "奥杜万师傅" (Master Oduvan). Strict equality
       would demote them → false drift. Here they resolve back to the roster. */
    const roster = [
      { id: 'narrator', name: 'Narrator' },
      { id: '奥杜万', name: '奥杜万' },
      { id: '玛俐恩', name: '玛俐恩' },
    ];
    const validIds = new Set(roster.map((c) => c.id));
    const sentences = [
      makeSentence(1, 2, 'narrator'),
      makeSentence(2, 2, '奥杜万师傅'), // Master Oduvan → 奥杜万
      makeSentence(3, 2, '地保玛俐恩'), // Constable Maerin → 玛俐恩
      makeSentence(4, 2, '奥杜万'), // already valid — untouched
    ];
    const result = remapCjkHonorificIds(sentences, roster, validIds, { bookLanguage: 'zh' });
    expect(result.remappedCount).toBe(2);
    expect(result.sentences.map((s) => s.characterId)).toEqual([
      'narrator',
      '奥杜万',
      '玛俐恩',
      '奥杜万',
    ]);
    // A subsequent reconcile now demotes nothing.
    const reconciled = reconcileSentenceCharacterIds(result.sentences, validIds);
    expect(reconciled.demotedCount).toBe(0);
  });

  it('leaves a genuinely-missed speaker to be demoted (no roster match)', () => {
    const roster = [
      { id: 'narrator', name: 'Narrator' },
      { id: '奥杜万', name: '奥杜万' },
    ];
    const validIds = new Set(roster.map((c) => c.id));
    // 烧炭人哈特 (Hart the charcoal-burner) was never rostered by Phase-0.
    const sentences = [makeSentence(1, 3, '烧炭人哈特')];
    const result = remapCjkHonorificIds(sentences, roster, validIds, { bookLanguage: 'zh' });
    expect(result.remappedCount).toBe(0);
    expect(result.sentences[0].characterId).toBe('烧炭人哈特'); // untouched → reconcile demotes it
    const reconciled = reconcileSentenceCharacterIds(result.sentences, validIds);
    expect(reconciled.demotedCount).toBe(1);
  });

  it('does NOT over-strip a familiar-prefix orphan into a wrong voice — it stays demoted', () => {
    /* The silent WRONG-remap vector: 小雀 (Sparrow) must NOT strip to 雀 and
       mis-map to a DIFFERENT roster character 雀. 小 is not an affix, so the
       orphan finds no match and is demoted — correct, and safer than a wrong
       voice. */
    const roster = [
      { id: 'narrator', name: 'Narrator' },
      { id: '雀', name: '雀' }, // a distinct character
    ];
    const validIds = new Set(roster.map((c) => c.id));
    const sentences = [makeSentence(1, 1, '小雀')];
    const result = remapCjkHonorificIds(sentences, roster, validIds, { bookLanguage: 'zh' });
    expect(result.remappedCount).toBe(0);
    expect(result.sentences[0].characterId).toBe('小雀');
    const reconciled = reconcileSentenceCharacterIds(result.sentences, validIds);
    expect(reconciled.demotedCount).toBe(1); // demoted to narrator, NOT mis-mapped to 雀
  });

  it('does NOT over-strip a ja-honorific-shaped zh name (丽君 stays, not → 丽)', () => {
    // Per-language gating: the ja list (君) never runs on a zh book.
    const roster = [
      { id: 'narrator', name: 'Narrator' },
      { id: '丽', name: '丽' },
    ];
    const validIds = new Set(roster.map((c) => c.id));
    const sentences = [makeSentence(1, 1, '丽君')];
    const result = remapCjkHonorificIds(sentences, roster, validIds, { bookLanguage: 'zh' });
    expect(result.remappedCount).toBe(0);
    expect(result.sentences[0].characterId).toBe('丽君');
  });

  it('does not remap when the stripped form is ambiguous (>1 roster entry)', () => {
    const roster = [
      { id: 'a', name: '王先生' },
      { id: 'b', name: '王夫人' },
    ];
    const validIds = new Set(['a', 'b']);
    const sentences = [makeSentence(1, 1, '王')];
    const result = remapCjkHonorificIds(sentences, roster, validIds, { bookLanguage: 'zh' });
    expect(result.remappedCount).toBe(0);
    expect(result.sentences[0].characterId).toBe('王');
  });

  it('is a byte-identical no-op for a non-CJK book (bookLanguage not zh/ja)', () => {
    const roster = [{ id: 'oduvan', name: 'Oduvan' }];
    const validIds = new Set(['oduvan', 'narrator']);
    const sentences = [
      makeSentence(1, 1, 'narrator'),
      makeSentence(2, 1, 'master-oduvan'), // an orphan, but non-CJK book → untouched
    ];
    const result = remapCjkHonorificIds(sentences, roster, validIds, { bookLanguage: 'en' });
    expect(result.remappedCount).toBe(0);
    expect(result.sentences).toBe(sentences); // same reference — no allocation
  });

  it('reports per-original-id counts and fires onRemap', () => {
    const roster = [{ id: '奥杜万', name: '奥杜万' }];
    const validIds = new Set(['奥杜万']);
    const sentences = [
      makeSentence(1, 2, '奥杜万师傅'),
      makeSentence(2, 2, '奥杜万师傅'),
    ];
    const seen: string[] = [];
    const result = remapCjkHonorificIds(sentences, roster, validIds, {
      bookLanguage: 'zh',
      onRemap: ({ originalId, toId }) => seen.push(`${originalId}->${toId}`),
    });
    expect(result.remappedCount).toBe(2);
    expect(result.remappedByOriginalId.get('奥杜万师傅')).toBe(2);
    expect(seen).toEqual(['奥杜万师傅->奥杜万', '奥杜万师傅->奥杜万']);
  });
});

describe('attributionDriftExceeded — threshold gate for blocking confirm advance', () => {
  it('returns false on small samples regardless of demotion rate (avoids false positives on micro-chapters)', () => {
    /* 99-sentence sample with 99 demotions — 100% demotion — is still
       below the 100-sentence minimum check, so the gate stays open.
       This is intentional: small first-chapter calls during a debug
       run shouldn't trip a route-wide error. */
    expect(attributionDriftExceeded(99, 99)).toBe(false);
  });

  it('returns false when demotion rate is below threshold on a large enough sample', () => {
    /* Default threshold is 5%; 4% should stay quiet. */
    expect(attributionDriftExceeded(20, 500)).toBe(false);
  });

  it('returns true when demotion rate exceeds threshold on a large enough sample', () => {
    /* Default threshold 5%, minimum 100. 10% on 500 trips it. */
    expect(attributionDriftExceeded(50, 500)).toBe(true);
  });

  it('honours a custom thresholdRatio + minSentencesForCheck', () => {
    /* Strict run: 1% threshold, 50-sentence minimum. 2 of 100 trips it. */
    expect(attributionDriftExceeded(2, 100, 0.01, 50)).toBe(true);
    expect(attributionDriftExceeded(1, 100, 0.01, 50)).toBe(false);
    /* Below custom minimum stays false. */
    expect(attributionDriftExceeded(99, 49, 0.01, 50)).toBe(false);
  });

  it('The Floodmark-shaped sample (153 demoted of 4192) stays below 5% — handled by demotion, no escalation', () => {
    /* The real regression numbers: marlow(134) + oduvan(9) + maerin(8) +
       linnet(1) + wren(1) = 153 orphan attributions out of 4192 total
       sentences. 153/4192 ≈ 3.65%. Demotion runs but the route still
       advances to confirm — this is the right call: a single-voice
       audiobook of 4039 narrator + 153 demoted-to-narrator is a degraded
       but coherent result that beats hard-stopping. */
    expect(attributionDriftExceeded(153, 4192)).toBe(false);
  });

  it('exactly-at-threshold is NOT exceeded (strict greater-than)', () => {
    /* 5.0% should not trip; 5.000001% should. */
    expect(attributionDriftExceeded(50, 1000)).toBe(false);
    expect(attributionDriftExceeded(51, 1000)).toBe(true);
  });
});

/* stage1ShrinkRefused is the data-loss guard for stage1 rewrites. When a
   well-populated existing roster would be replaced by a much smaller new
   roster, the route refuses the write and surfaces the choice to the
   user via `stage1_shrink_refused`. Without this guard The Floodmark
   regression (6 characters silently → 1) happens with no warning. */
describe('stage1ShrinkRefused — data-loss guard for stage1 rewrites', () => {
  it('refuses when next is less than half of prev on a non-trivial prior roster', () => {
    /* The Floodmark regression: prior had 6 characters, new run produces 1.
       1 < 6 * 0.5 = 3 → refused. */
    expect(stage1ShrinkRefused(6, 1)).toBe(true);
    expect(stage1ShrinkRefused(6, 2)).toBe(true);
  });

  it('allows shrinks that stay above the half threshold', () => {
    /* 6 → 3 is exactly half; default ratio is strict less-than (next < prev*0.5)
       so 3 (= 3.0) is NOT refused. The verifier might legitimately drop one
       or two evidenceless characters from a 6-character cast; that's fine. */
    expect(stage1ShrinkRefused(6, 3)).toBe(false);
    expect(stage1ShrinkRefused(6, 4)).toBe(false);
    expect(stage1ShrinkRefused(6, 5)).toBe(false);
    expect(stage1ShrinkRefused(6, 6)).toBe(false);
  });

  it('allows growth (next > prev) and equal counts', () => {
    expect(stage1ShrinkRefused(6, 10)).toBe(false);
    expect(stage1ShrinkRefused(3, 3)).toBe(false);
  });

  it('does not trigger when the prior roster is below minPrevForGate (default 3)', () => {
    /* A book that legitimately had 1-2 characters (a short story with
       a single narrator + one named speaker) shouldn't trip the gate
       when re-analysis collapses to a single narrator — the gate is
       for non-trivial casts. */
    expect(stage1ShrinkRefused(0, 0)).toBe(false);
    expect(stage1ShrinkRefused(1, 0)).toBe(false);
    expect(stage1ShrinkRefused(2, 0)).toBe(false);
    expect(stage1ShrinkRefused(2, 1)).toBe(false);
  });

  it('honours custom thresholdRatio + minPrevForGate', () => {
    /* Stricter run: 80% threshold (i.e. refuse any drop more than 20%), gate active from 2. */
    expect(stage1ShrinkRefused(5, 4, { thresholdRatio: 0.8, minPrevForGate: 2 })).toBe(false);
    expect(stage1ShrinkRefused(5, 3, { thresholdRatio: 0.8, minPrevForGate: 2 })).toBe(true);
    /* prev=2 now hits the gate. */
    expect(stage1ShrinkRefused(2, 1, { thresholdRatio: 0.8, minPrevForGate: 2 })).toBe(true);
  });

  it('first-run case (no prior stage1) never triggers — prev=0', () => {
    /* The main route's Phase 0b finalisation only enters when
       cache.stage1 was unset; prev=0, gate stays open. */
    expect(stage1ShrinkRefused(0, 5)).toBe(false);
    expect(stage1ShrinkRefused(0, 1)).toBe(false);
  });
});

/* The per-chapter inbox template feeds the detection skill. Verify it
   broadcasts the broadened inclusion rules so journal/registry/log
   chapters get the right guidance — without these, Gemini collapses
   The Floodmark-style first-person chapters to Narrator-only. */
describe('buildStage1ChapterInbox — Phase 0a per-chapter prompt', () => {
  it('includes manuscript metadata + chapter body verbatim', () => {
    const inbox = buildStage1ChapterInbox(
      'mns_test',
      'The Floodmark',
      {
        id: 7,
        title: "Oduvan's Medical Log",
        body: "I'd just settled into bed when Wren hailed me.",
      },
      [],
    );
    expect(inbox).toContain('manuscriptId: mns_test');
    expect(inbox).toContain('Title: The Floodmark');
    expect(inbox).toContain("Chapter: 7 — Oduvan's Medical Log");
    expect(inbox).toContain("I'd just settled into bed when Wren hailed me.");
  });

  /* #2313 — `name`/`aliases` were the one part of a non-English roster nothing
     bound to the manuscript's script, so they drifted: a Russian book came back
     59% Latin-named with the same weights and the same prompt. */
  it('binds name/aliases to the prose\'s own script, unconditionally', () => {
    /* Unconditional is the point. The rule takes no language argument, because
       `resolveBookLanguageForManuscript` returns 'en' on a miss and
       `normaliseBookLanguage` is `primary || 'en'` — so a language-gated rule
       would go silent (or assert English) on exactly the books that drift:
       those imported before fs-2 and those left undecided at the confirm
       screen. Those books also get an EMPTY `languagePreamble`, so this block
       is their only protection. */
    const inbox = buildStage1ChapterInbox(
      'mns_test',
      'Untitled',
      { id: 1, title: 'Chapter 1', body: 'Body.' },
      [],
    );
    expect(inbox).toMatch(/use the manuscript's own script/i);
    expect(inbox).toMatch(/exactly as this chapter'?s\s+prose spells them/i);
    expect(inbox).toMatch(/never\s+transliterate, romanise, or translate/i);
    /* No language is asserted ANYWHERE — stating one would be a guess. Pinning
       a single spelling (`^- Language:`) would let `- Book language: en` or
       `- Language (detected): en` reintroduce the defect untouched, so this
       checks for any `<label>: ` language assertion in the prompt. Verified no
       existing prompt text trips it. */
    expect(inbox).not.toMatch(/\blanguage\s*:/i);
  });

  it('carves `id` OUT of the script rule so ids stay ASCII kebab-case', () => {
    /* Regression for the other half of the same defect: the 2026-08-06 run
       emitted `борис-игнатьевич` as an *id*. A rule that said only "use the
       book's script" would bless that and break ids as stable join keys. */
    const inbox = buildStage1ChapterInbox(
      'mns_test',
      'Ночной дозор',
      { id: 1, title: 'Глава 1', body: 'Тело главы.' },
      [],
    );
    expect(inbox).toMatch(/`id` is the ONE exception/);
    expect(inbox).toMatch(/stays ASCII kebab-case/i);
    expect(inbox).toContain('Антон Городецкий` → `anton-gorodetsky');
  });

  it('does NOT let the id rule override reuse-the-roster-id-verbatim', () => {
    /* The transliterate-for-the-id sentence renders ABOVE the running-roster and
       series-prior blocks, both of which require reusing an existing id
       verbatim. Without the carve-back, a model correctly repairing a drifted
       `"Anton Gorodovsky"` back to `"Антон Городецкий"` would then derive
       `anton-gorodetsky` alongside the roster's existing `anton-gorodovsky`.
       `mergeRosterChapter` merges by id, so that splits one character into two
       roster rows, two voice profiles and two sets of lines — and it arrives
       past retireCharacterId/buildCastResolver, which watch for an id that
       CHANGED, not for a second one being minted. */
    const inbox = buildStage1ChapterInbox(
      'mns_test',
      'Ночной дозор',
      { id: 3, title: 'Глава 3', body: 'Тело главы.' },
      [
        {
          id: 'anton-gorodovsky',
          name: 'Anton Gorodovsky',
          role: 'Protagonist',
          color: '#c94f7c',
        },
      ],
    );
    /* The drifted id must be offered back verbatim, not "corrected". */
    expect(inbox).toContain('"id": "anton-gorodovsky"');
    expect(inbox).toMatch(/already appears in the running roster below/i);
    /* whitespace-tolerant: the block is hard-wrapped, so a reflow must not
       read as a missing rule */
    expect(inbox).toMatch(/reuse that `id` exactly as\s+written\s+there/i);
    expect(inbox).toMatch(/even when you are\s+correcting their `name`/i);
    /* The carve-back must sit INSIDE the same `## Names` block as the id rule —
       a structural check rather than a character budget, so rewording the
       paragraph cannot break a test that is not about wording. */
    const namesAt = inbox.indexOf("## Names — use the manuscript's own script");
    const nextHeadingAt = inbox.indexOf('\n## ', namesAt + 1);
    const idRuleAt = inbox.indexOf('`id` is the ONE exception');
    const carveAt = inbox.indexOf('already appears in the running roster');
    expect(namesAt).toBeGreaterThan(-1);
    expect(nextHeadingAt).toBeGreaterThan(namesAt);
    expect(idRuleAt).toBeGreaterThan(namesAt);
    expect(carveAt).toBeGreaterThan(idRuleAt);
    expect(carveAt).toBeLessThan(nextHeadingAt);
  });

  it('carries the name-fidelity + no-spurious-merge guardrails (2026-06-16 Russian surname-smear / Игорь↔Илья)', () => {
    const inbox = buildStage1ChapterInbox(
      'mns_test',
      'Night Watch',
      { id: 1, title: 'Chapter 1', body: 'Body.' },
      [],
    );
    // #1 name fidelity — no invented/copied surnames.
    expect(inbox).toMatch(/Name fidelity/i);
    expect(inbox).toMatch(/never copy another character'?s surname/i);
    // #3 no spurious merge of distinct names.
    expect(inbox).toMatch(/Do not merge distinct characters/i);
    expect(inbox).toMatch(/explicitly equates them/i);
  });

  it('renders the broadened first-person guidance so journal/registry chapters detect their author (regression for The Floodmark)', () => {
    const inbox = buildStage1ChapterInbox(
      'mns_test',
      'The Floodmark',
      { id: 7, title: "Oduvan's Medical Log", body: 'Body text.' },
      [],
    );
    /* The broadened rule names the document formats explicitly so the
       model knows to treat the chapter's prose as the author's evidence
       rather than collapsing to Narrator. */
    expect(inbox).toMatch(
      /journal entry|medical log|registry file|diary|letter|transcript|bio page/,
    );
    /* And it must call out that narrator is RESERVED for omniscient
       prose, not the default fallback for first-person content. */
    expect(inbox).toMatch(/reserved for omniscient/i);
  });

  it('renders the running-roster section with the supplied ids when non-empty', () => {
    const inbox = buildStage1ChapterInbox(
      'mns_test',
      'The Floodmark',
      { id: 7, title: 'X', body: 'Y.' },
      [
        {
          id: 'narrator',
          name: 'Narrator',
          role: 'Omniscient',
          color: 'narrator',
          evidence: [{ quote: 'q1' }],
        },
        {
          id: 'wren',
          name: 'Wren',
          role: 'Protagonist',
          color: 'unset',
          evidence: [{ quote: 'q2' }],
        },
      ],
    );
    expect(inbox).toContain('Running roster');
    expect(inbox).toContain('"id": "narrator"');
    expect(inbox).toContain('"id": "wren"');
    expect(inbox).toContain('"role": "Protagonist"');
  });

  it('renders the empty-roster fallback line when no characters have been detected yet (first chapter)', () => {
    const inbox = buildStage1ChapterInbox(
      'mns_test',
      'The Floodmark',
      { id: 1, title: 'Chapter 1', body: 'Body.' },
      [],
    );
    expect(inbox).toMatch(/first chapter being processed/i);
  });

  it('renders the series-cast prior section when sibling-book characters are supplied (C2 carry-over)', () => {
    /* The Floodmark-shaped regression motivator: the Hollow Tide + Bonus Marlow
       between them have Wren / Marlow / Oduvan already confirmed.
       Carrying them into The Floodmark's per-chapter prompt means the
       detector recognises them by name rather than inventing new ids. */
    const inbox = buildStage1ChapterInbox(
      'mns_unlocked',
      'The Floodmark',
      { id: 1, title: 'Chapter 1', body: 'I settled into bed.' },
      [],
      [
        {
          id: 'wren',
          name: 'Wren',
          aliases: ['Foster'],
          /* Deduped roster: Wren appears in two prior books, so the
             array carries both titles. */
          fromBookTitles: ['The Hollow Tide', 'The Ebb'],
        },
        { id: 'marlow', name: 'Marlow', fromBookTitles: ['the Coalfall Commission'] },
        {
          id: 'oduvan',
          name: 'Oduvan',
          description: 'A medical professional',
          fromBookTitles: ['The Hollow Tide'],
        },
      ],
    );
    expect(inbox).toContain('## Known characters from prior books in this series');
    /* All three names + their provenance render so the model can
       disambiguate same-name carry-overs across sibling books. */
    expect(inbox).toContain('"id": "wren"');
    expect(inbox).toContain('"id": "marlow"');
    expect(inbox).toContain('"id": "oduvan"');
    expect(inbox).toContain('The Hollow Tide');
    expect(inbox).toContain('the Coalfall Commission');
    /* The plural fromBookTitles renders as an array — important so the
       model sees that Wren spans two volumes, not just one. */
    expect(inbox).toMatch(/"fromBookTitles":\s*\[\s*"The Hollow Tide",\s*"The Ebb"\s*\]/);
    /* Singular legacy field must NOT appear in the rendered JSON. */
    expect(inbox).not.toMatch(/"fromBookTitle":/);
    /* And the reuse-verbatim guidance is rendered so the model knows
       NOT to invent a new id when a chapter speaker matches. */
    expect(inbox).toMatch(/reuse their `id` \*\*verbatim\*\*/i);
  });

  it('omits the series-cast prior section entirely when the prior list is empty (standalones / first-in-series)', () => {
    /* Default seriesPrior = [] should keep the prompt clean for
       standalones and the first book in a series -- no point in
       rendering an empty section. */
    const inbox = buildStage1ChapterInbox(
      'mns_standalone',
      'Standalone Book',
      { id: 1, title: 'Chapter 1', body: 'Body.' },
      [],
      [],
    );
    expect(inbox).not.toContain('Known characters from prior books');
  });

  it('compact prior rendering: aliases omitted from the JSON when the array is empty (saves prompt tokens)', () => {
    const inbox = buildStage1ChapterInbox(
      'mns_test',
      'Book',
      { id: 1, title: 'Chapter 1', body: 'Body.' },
      [],
      [{ id: 'lone-wolf', name: 'Lone Wolf', aliases: [], fromBookTitles: ['Earlier Book'] }],
    );
    /* The JSON.stringify-with-undefined trick: empty aliases array maps
       to undefined and disappears from the serialized JSON. Keeps the
       per-chapter prompt small on long series. */
    expect(inbox).toContain('"id": "lone-wolf"');
    expect(inbox).not.toContain('"aliases"');
    /* Single-entry fromBookTitles still renders as a one-element array,
       not unwrapped — the model handles either shape but the schema
       stays consistent for downstream prompt-stability tests. */
    expect(inbox).toMatch(/"fromBookTitles":\s*\[\s*"Earlier Book"\s*\]/);
  });
});

describe('buildStage1ChapterInbox — #938 byline-author guidance', () => {
  const chapter = { id: 1, title: 'Chapter 1', body: 'Эскалатор полз медленно.' };

  it('renders a "book author is not a character" block when an author is provided', () => {
    const md = buildStage1ChapterInbox('m1', 'Ночной дозор', chapter, [], [], 'Сергей Лукьяненко');
    expect(md).toMatch(/Сергей Лукьяненко/);
    expect(md).toMatch(/not a character/i);
  });

  it('omits the block when no author is provided (back-compat)', () => {
    const md = buildStage1ChapterInbox('m1', 'Ночной дозор', chapter, [], []);
    expect(md).not.toMatch(/not a character/i);
  });

  it('narrows the first-person-document rule to framed embedded documents', () => {
    const md = buildStage1ChapterInbox('m1', 'X', chapter, [], [], 'Author');
    expect(md).toMatch(/first-person novel is NOT/i);
  });
});

/* Phase 0b finalise drops non-narrator characters whose verifier
   killed every attributed quote — they failed the Stage-1 skill's
   own inclusion test ("can you copy a verbatim sentence … that is
   dialogue the entity speaks?"). Without this catch-net, pets +
   non-speakers that the model invented quotes for survive all the
   way to the cast view. */
describe('dropEvidencelessCast — Phase 0b drop of characters with no verifiable dialogue', () => {
  const makeChar = (
    id: string,
    name: string,
    evidence?: Array<{ quote: string }>,
  ): CharacterOutput => ({
    id,
    name,
    role: 'character',
    color: 'unset',
    evidence,
  });

  it('drops non-narrator characters left with zero evidence after the verifier ran', () => {
    const logs: string[] = [];
    const chars: CharacterOutput[] = [
      makeChar('narrator', 'Narrator', []), // narrator is exempt
      makeChar('wren', 'Wren', [{ quote: 'Real line' }]), // kept
      makeChar('pib', 'Pib', []), // pet — verifier killed everything
      makeChar('rescuer', 'Rescuer'), // never had evidence
    ];

    const kept = dropEvidencelessCast(chars, (msg) => logs.push(msg));

    expect(kept.map((c) => c.id)).toEqual(['narrator', 'wren']);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('Dropped 2 characters');
    expect(logs[0]).toContain('Pib');
    expect(logs[0]).toContain('Rescuer');
  });

  it('is a no-op (no log) when every non-narrator character has surviving evidence', () => {
    const logs: string[] = [];
    const chars: CharacterOutput[] = [
      makeChar('narrator', 'Narrator'),
      makeChar('wren', 'Wren', [{ quote: 'Line' }]),
      makeChar('marlow', 'Marlow', [{ quote: 'Line' }]),
    ];

    const kept = dropEvidencelessCast(chars, (msg) => logs.push(msg));

    expect(kept.map((c) => c.id)).toEqual(['narrator', 'wren', 'marlow']);
    expect(logs).toEqual([]);
  });

  it('NEVER drops the narrator even when it has zero evidence (narrator lines are prose, not dialogue)', () => {
    const chars: CharacterOutput[] = [
      makeChar('narrator', 'Narrator'), // no evidence
      makeChar('wren', 'Wren', [{ quote: 'Hi.' }]),
    ];

    const kept = dropEvidencelessCast(chars, () => {});
    expect(kept.map((c) => c.id)).toEqual(['narrator', 'wren']);
  });

  it('singularises the log message when exactly one character is dropped', () => {
    const logs: string[] = [];
    dropEvidencelessCast(
      [{ id: 'lone', name: 'Lone', role: 'r', color: 'c', evidence: [] }],
      (msg) => logs.push(msg),
    );
    expect(logs[0]).toContain('Dropped 1 character ');
    expect(logs[0]).not.toContain('Dropped 1 characters');
  });

  /* Defense-in-depth (Coalfall / Master Oduvan, 2026-06-09): the verifier can
     kill every quote of a REAL speaker when the source-vs-quote match is
     fragile (an encoding quirk, an LLM paraphrase). The roster-coverage guard
     that exists to never lose a tagged speaker runs during detection — BEFORE
     this prune — so it can't protect against the prune. Cross-check the prose:
     an evidenceless character the source still tags as a speaker is kept. */
  it('keeps an evidenceless character the source tags as a speaker, drops one with no tags', () => {
    const logs: string[] = [];
    const source =
      '"Leave it," said Master Oduvan, without looking up. "Whoever it is can knock." ' +
      '"If I douse the fire," Oduvan said, "I lose the weld I have been nursing." ' +
      'The cat watched from the rafters and did not speak.';
    const chars: CharacterOutput[] = [
      makeChar('narrator', 'Narrator', []),
      makeChar('wren', 'Wren', [{ quote: 'Real line' }]),
      makeChar('master-oduvan', 'Master Oduvan', []), // verifier killed all his quotes — but he's tagged
      makeChar('pib', 'Pib', []), // pet — never tagged as a speaker in the prose
    ];

    const kept = dropEvidencelessCast(chars, (msg) => logs.push(msg), source);

    expect(kept.map((c) => c.id)).toEqual(['narrator', 'wren', 'master-oduvan']);
    expect(logs.some((l) => /[Kk]ept 1 .*tag/.test(l))).toBe(true); // rescue logged
    expect(logs.some((l) => l.includes('Dropped 1 character') && l.includes('Pib'))).toBe(true);
  });

  it('drops a tagged-name character when no source text is supplied (back-compat)', () => {
    /* Without source text there's no tag signal — the prune behaves exactly
       as before, so the two-arg call sites and tests are unaffected. */
    const kept = dropEvidencelessCast(
      [makeChar('narrator', 'Narrator', []), makeChar('oduvan', 'Oduvan', [])],
      () => {},
    );
    expect(kept.map((c) => c.id)).toEqual(['narrator']);
  });
});

/* B1 — sticky analysis: in-flight job map + /pause endpoint.
   The full multi-subscriber + catch-up replay flow needs a mocked
   analyzer that can be paused mid-call; for now we exercise the
   most contract-critical surfaces:
     - POST /analysis/pause with no job is an idempotent no-op
       (returns paused:false, 200) — same shape as
       /generation/pause for symmetry.
     - isAnalysisJobRunning() returns false when nothing's running.
   The deeper integration tests (subscribe to existing job + replay,
   fresh: true displaces, server restart drops the map) are tracked
   for the B2/B3 commits where the frontend changes pull on them. */
describe('sticky analysis — in-flight job map + /pause endpoint', () => {
  it('isAnalysisJobRunning returns false when nothing is in flight', async () => {
    const { isAnalysisJobRunning } = await import('./analysis.js');
    expect(isAnalysisJobRunning('m_does_not_exist')).toBe(false);
  });

  it('POST /analysis/pause is an idempotent no-op when no job exists (200, paused:false)', async () => {
    /* Mirrors the generation /pause idempotency contract — middleware
       fires pause blindly on setPaused(true), so a double-click or a
       pause-after-completion must not 404. */
    const express = (await import('express')).default;
    const supertest = (await import('supertest')).default;
    const { analysisRouter } = await import('./analysis.js');

    const app = express();
    app.use(express.json());
    app.use('/api/manuscripts', analysisRouter);

    const res = await supertest(app).post('/api/manuscripts/m_no_job/analysis/pause').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, paused: false });
  });
});

/* D1 — sticky subset retry: the second in-flight slot keyed by
   manuscriptId.

   We assert the contract-critical surfaces: snapshotInFlightAnalysis
   carries `kind` + `subsetChapterIds` only when subset state lives in
   the map, isAnalysisJobRunning reads from both slots, and pause is
   still a no-op when neither slot has a job.

   The deeper integration tests (subscribe-vs-start dispatch on the
   subset POST, multi-subscriber catch-up replay, mid-flight pause
   broadcasting endJob's paused snapshot to every subscriber) need a
   mocked analyzer that can park mid-call — same blocker the B1 sticky
   tests already noted for the main route. Tracked under plan 32 D1
   regression doc. */
describe('sticky subset retry — second in-flight slot (plan 32 D1)', () => {
  it('snapshotInFlightAnalysis returns null when neither main nor subset is live', async () => {
    const { snapshotInFlightAnalysis } = await import('./analysis.js');
    expect(snapshotInFlightAnalysis('m_nope')).toBeNull();
  });

  it('isAnalysisJobRunning returns false when both slots are empty', async () => {
    /* Sanity dual of the existing main-only check — confirms the
       OR-merge across both maps doesn't accidentally return true on
       a fresh manuscript id. */
    const { isAnalysisJobRunning } = await import('./analysis.js');
    expect(isAnalysisJobRunning('m_nope_either')).toBe(false);
  });

  it('POST /analysis/pause still no-ops when both slots are empty', async () => {
    /* Pause now aborts BOTH a main run AND a subset retry; the idempotent
       no-op behaviour from B1 carries through unchanged. */
    const express = (await import('express')).default;
    const supertest = (await import('supertest')).default;
    const { analysisRouter } = await import('./analysis.js');
    const app = express();
    app.use(express.json());
    app.use('/api/manuscripts', analysisRouter);
    const res = await supertest(app).post('/api/manuscripts/m_no_subset/analysis/pause').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, paused: false });
  });
});

describe('readPriorCastForMerge (srv-13 carryover fallback)', () => {
  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-prior-cast-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }
  const castPath = (dir: string) => join(dir, '.audiobook', 'cast.json');
  const carryPath = (dir: string) => join(dir, '.audiobook', 'cast-reuse-carryover.json');

  it('prefers cast.json when present', async () => {
    const dir = makeBookDir();
    try {
      writeFileSync(
        castPath(dir),
        JSON.stringify({ characters: [{ id: 'live', voiceId: 'live' }] }),
      );
      writeFileSync(
        carryPath(dir),
        JSON.stringify({ characters: [{ id: 'stale', voiceId: 'stale' }] }),
      );
      const prior = await readPriorCastForMerge(dir);
      expect(prior.rows.map((c) => c.id)).toEqual(['live']);
      expect(prior.source).toBe('cast');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('falls back to the carryover when cast.json is absent (post-reparse window)', async () => {
    const dir = makeBookDir();
    try {
      writeFileSync(
        carryPath(dir),
        JSON.stringify({
          characters: [
            { id: 'wren', voiceId: 'wren', voiceState: 'reused', matchedFrom: { bookId: 'b0' } },
          ],
        }),
      );
      const prior = await readPriorCastForMerge(dir);
      expect(prior.rows).toHaveLength(1);
      expect(prior.rows[0]).toMatchObject({ id: 'wren', voiceId: 'wren', voiceState: 'reused' });
      expect(prior.source).toBe('carryover');
      /* Design §1a — carryover rows describe bytes cast.json never held, so
         there is no compare-and-set available. `null` says "I cannot check",
         which is the honest answer and is what disables detection for the run
         rather than producing a wrong verdict. */
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('returns no rows when neither file exists', async () => {
    const dir = makeBookDir();
    try {
      const prior = await readPriorCastForMerge(dir);
      expect(prior.rows).toEqual([]);
      expect(prior.source).toBe('none');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('#4031: an unparseable cast.json rejects instead of falling back to a stale carryover', async () => {
    const dir = makeBookDir();
    try {
      writeFileSync(castPath(dir), '{"characters": [');
      writeFileSync(carryPath(dir), JSON.stringify({ characters: [{ id: 'stale' }] }));
      await expect(readPriorCastForMerge(dir)).rejects.toMatchObject({
        name: 'PriorCastUnreadableError',
        reason: 'corrupt',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('#4031: a cast.json that parses but has no characters array is corrupt too', async () => {
    const dir = makeBookDir();
    try {
      writeFileSync(castPath(dir), '{"other":1}');
      writeFileSync(carryPath(dir), JSON.stringify({ characters: [{ id: 'stale' }] }));
      await expect(readPriorCastForMerge(dir)).rejects.toMatchObject({ reason: 'corrupt' });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('an EMPTY characters[] in cast.json still falls through to the carryover', async () => {
    const dir = makeBookDir();
    try {
      writeFileSync(castPath(dir), JSON.stringify({ characters: [] }));
      writeFileSync(carryPath(dir), JSON.stringify({ characters: [{ id: 'wren' }] }));
      const prior = await readPriorCastForMerge(dir);
      expect(prior.rows.map((c) => c.id)).toEqual(['wren']);
      expect(prior.source).toBe('carryover');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('recordRetirements clears a dropped self-loop notLinkedTo edge (#2133)', () => {
  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-record-retirements-selfloop-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  /* A reject's two writes (the `rejectedPairs` entry on cast-id-history.json
     and the one-sided `notLinkedTo` edge on cast.json) are created together
     and must be destroyed together (#2133). This mirrors the exact
     `retireCharacterId` self-loop shape `cast-id-history.test.ts`'s M2 test
     already pins (`rejectOrphanedPair(dir, 'mayrin', 'mairin')` then
     `retireCharacterId(dir, 'mairin', 'mayrin')` drops `{from: mayrin, to:
     mayrin}`) — seeded here with the matching `notLinkedTo` edge ALSO present
     on cast.json's `mayrin` row, the shape `seedReuseGuardsFromPriorCast`
     (merge-analysis-cast.ts, deleted by plan 291) produced when a fresh analysis remints an
     orphaned, previously-rejected id as a live character (the module's own
     "an orphaned id is very often the character's own name" case). */
  it('removes the notLinkedTo edge naming the dropped pair\'s `from` id from cast.json', async () => {
    const dir = makeBookDir();
    const bookId = 'b_record_retirements_selfloop_test';
    try {
      writeFileSync(
        join(dir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            {
              id: 'mayrin',
              name: 'Mayrin',
              notLinkedTo: [{ bookId, characterId: 'mayrin' }],
            },
          ],
        }),
      );
      const { rejectOrphanedPair } = await import('../store/cast-id-history.js');
      await rejectOrphanedPair(dir, 'mayrin', 'mairin');

      await recordRetirements(dir, bookId, [{ from: 'mairin', to: 'mayrin' }], null, () => {}, 'analyzer');

      const history = await loadCastIdHistory(dir);
      expect(history.rejectedPairs ?? []).toEqual([]);

      const cast = JSON.parse(
        readFileSync(join(dir, '.audiobook', 'cast.json'), 'utf8'),
      ) as { characters: Array<{ id: string; notLinkedTo?: Array<{ bookId: string; characterId: string }> }> };
      expect(cast.characters.find((c) => c.id === 'mayrin')!.notLinkedTo ?? []).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('leaves an UNRELATED notLinkedTo edge on the same character untouched', async () => {
    // Same self-loop drop as above, but the row also carries an edge for a
    // different orphaned id — proves the cleanup is scoped to the dropped
    // pair's own `from`, not a blanket clear of the character's notLinkedTo.
    const dir = makeBookDir();
    const bookId = 'b_record_retirements_selfloop_unrelated_test';
    try {
      writeFileSync(
        join(dir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            {
              id: 'mayrin',
              name: 'Mayrin',
              notLinkedTo: [
                { bookId, characterId: 'mayrin' },
                { bookId, characterId: 'someone-else' },
              ],
            },
          ],
        }),
      );
      const { rejectOrphanedPair } = await import('../store/cast-id-history.js');
      await rejectOrphanedPair(dir, 'mayrin', 'mairin');

      await recordRetirements(dir, bookId, [{ from: 'mairin', to: 'mayrin' }], null, () => {}, 'analyzer');

      const cast = JSON.parse(
        readFileSync(join(dir, '.audiobook', 'cast.json'), 'utf8'),
      ) as { characters: Array<{ id: string; notLinkedTo?: Array<{ bookId: string; characterId: string }> }> };
      expect(cast.characters.find((c) => c.id === 'mayrin')!.notLinkedTo).toEqual([
        { bookId, characterId: 'someone-else' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('bookIdForRetirementCleanup — M6 (fix round, #2163)', () => {
  /* recordRetirements' `bookId` param exists ONLY to key
     clearNotLinkedEdgesForDroppedRejections' lookup against `notLinkedTo`
     edges keyed with the workspace `makeBookId` shape. The old call sites
     fell back to `record.bookId ?? bookIdFromTitle(record.title)` —
     `bookIdFromTitle` produces a completely different (title-only kebab
     slug) shape, so that fallback can never match a real edge; it fails
     OPEN by proceeding with a value that looks like a book id without
     being the one anything else uses. */
  it('returns record.bookId unchanged when present', () => {
    expect(bookIdForRetirementCleanup({ bookId: 'author__series__title', title: 'Some Title' })).toBe(
      'author__series__title',
    );
  });

  it('returns undefined (never a title-derived id) and warns when bookId is absent', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = bookIdForRetirementCleanup({ title: 'Some Title' });
      expect(result).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain('Some Title');
      expect(warnSpy.mock.calls[0][0]).toContain('skipping notLinkedTo cleanup');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('treats an empty-string bookId the same as absent (falls through to the warn+undefined path)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = bookIdForRetirementCleanup({ bookId: '', title: 'Some Title' });
      expect(result).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

/* F8 (fix round 2, #2163) — the three unit tests above only pin the helper
   in isolation; they prove nothing about whether all FOUR real call sites
   (two in runMainAnalyzerJob's dedup + persist blocks, two in
   runSubsetAnalyzerJob's own dedup + persist blocks) actually call it,
   rather than still hand-rolling `record.bookId ?? bookIdFromTitle(record.title)`
   inline. "Mutate every entry point" is the rule this wave kept being
   bitten by — reverting ANY ONE of the four call sites back to the old
   inline fallback must turn at least one of the two tests below red.

   Neither test needs a real retirement to fire: `bookIdForRetirementCleanup`
   is called (and warns, since `record.bookId` is never set by the raw
   `putManuscript` fixture these tests use — the production-only path,
   `loadManuscriptForBook`, is what actually populates it) once PER SITE,
   independent of whether that site's retirement list ends up empty. Each
   job's two sites are made to fire in the SAME run — the dedup site needs
   only `priorCastForMerge.length > 1` (main) / is unconditional (subset),
   the persist site needs only a normal completing run — so the warn COUNT
   is the number of sites in that job still wired to the real helper. */
describe('bookIdForRetirementCleanup wired into every real call site (F8, #2163)', () => {
  function bookIdAbsentWarnings(warnSpy: { mock: { calls: unknown[][] } }): string[] {
    return warnSpy.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((m: string) => m.includes('record.bookId is absent'));
  }

  function buildTrivialAnalyzer(roster: CharacterOutput[], sentences: SentenceOutput[]): {
    phase0: Analyzer;
    phase1: Analyzer;
  } {
    return {
      phase0: {
        runStage1: () => Promise.reject(new Error('not used')),
        async runStage1Chapter(): Promise<Stage1ChapterOutput> {
          return { characters: roster };
        },
        runStage2Chapter: () =>
          Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
        runEmotionChapter: () => Promise.reject(new Error('not used')),
        runScriptReviewChapter: () => Promise.reject(new Error('not used')),
        runStage3Chapter: () => Promise.reject(new Error('not used')),
        runAttributionEscalation: () => Promise.reject(new Error('not used')),
      },
      phase1: {
        runStage1: () => Promise.reject(new Error('not used')),
        runStage1Chapter: () =>
          Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
        async runStage2Chapter(): Promise<Stage2ChapterOutput> {
          return { sentences };
        },
        runEmotionChapter: () => Promise.reject(new Error('not used')),
        runScriptReviewChapter: () => Promise.reject(new Error('not used')),
        runStage3Chapter: () => Promise.reject(new Error('not used')),
        runAttributionEscalation: () =>
          Promise.reject(new Error('no flagged windows — escalation should never be called')),
      },
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function setPhase1Selection(sel: AnalyzerSelection): void {
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = sel;
  }
  function clearPhase1Selection(): void {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  }

  afterEach(() => {
    clearPhase1Selection();
  });

  it(
    'runMainAnalyzerJob — dedup site + persist site both call it (warn fires exactly twice)',
    async () => {
      const manuscriptId = `test-f8-main-${Date.now()}-${Math.random()}`;
      const bookDir = mkdtempSync(join(tmpdir(), 'audiobook-f8-main-e2e-test-'));
      mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';

      const CHAPTER_BODY = '“Are you sure this will work,” Anton asked.\n\nOlga nodded and looked away.';
      writeFileSync(
        join(bookDir, '.audiobook', 'state.json'),
        JSON.stringify({
          bookId: 'b_f8_main_e2e_test',
          manuscriptId,
          title: 'F8 Main E2E Test Book',
          author: 'Test Author',
          series: 'Standalones',
          seriesPosition: null,
          isStandalone: true,
          manuscriptFile: 'manuscript.md',
          castConfirmed: false,
          chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
          coverGradient: ['#000', '#fff'],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      );
      const chapterHints: ChapterHint[] = [{ id: 1, title: 'Chapter One', body: CHAPTER_BODY }];
      // Deliberately NO `bookId` field here — mirrors the raw putManuscript
      // fixture pattern every other e2e-style test in this file already
      // uses (the production-only loadManuscriptForBook path is what
      // actually populates it), so `record.bookId` is genuinely falsy.
      putManuscript({
        manuscriptId,
        format: 'plaintext',
        title: 'F8 Main E2E Test Book',
        wordCount: 100,
        byteSize: 1000,
        uploadedAt: new Date().toISOString(),
        sourceText: CHAPTER_BODY,
        chapterHints,
        bookDir,
      });

      // 2 prior characters -> priorCastForMerge.length > 1 -> reaches the
      // MAIN job's dedup call site regardless of whether either name
      // actually collides with anything.
      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            { id: 'filler-a', name: 'Filler A' },
            { id: 'filler-b', name: 'Filler B' },
          ],
        }),
      );

      const roster: CharacterOutput[] = [
        { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
        {
          id: 'anton',
          name: 'Anton',
          role: 'lead',
          color: '#111111',
          gender: 'male',
          evidence: [{ quote: 'Anton asked' }],
        },
      ];
      const sentences: SentenceOutput[] = [
        { id: 101, chapterId: 1, characterId: 'anton', confidence: 0.9, text: 'Are you sure this will work' },
      ];
      const { phase0, phase1 } = buildTrivialAnalyzer(roster, sentences);
      const phase0Selection = buildSelection(phase0, 'phase0-model');
      const phase1Selection = buildSelection(phase1, 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');
        // Sanity check on the fixture itself, not the fix: this run's
        // record genuinely has no bookId, so both call sites below are
        // exercising the warn path, not silently no-op-ing on a truthy one.
        expect(recordRef.bookId).toBeFalsy();

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: false,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        // One from the dedup site (priorCastForMerge.length > 1 above), one
        // from the final authoritative persist. If EITHER call site reverts
        // to the old inline fallback, this drops from 2 to 1.
        expect(bookIdAbsentWarnings(warnSpy)).toHaveLength(2);
      } finally {
        warnSpy.mockRestore();
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );

  it(
    'runSubsetAnalyzerJob — dedup site + persist site both call it (warn fires exactly twice)',
    async () => {
      const manuscriptId = `test-f8-subset-${Date.now()}-${Math.random()}`;
      const bookDir = mkdtempSync(join(tmpdir(), 'audiobook-f8-subset-e2e-test-'));
      mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';

      const CHAPTER_BODY = '“Are you sure this will work,” Anton asked.\n\nOlga nodded and looked away.';
      writeFileSync(
        join(bookDir, '.audiobook', 'state.json'),
        JSON.stringify({
          bookId: 'b_f8_subset_e2e_test',
          manuscriptId,
          title: 'F8 Subset E2E Test Book',
          author: 'Test Author',
          series: 'Standalones',
          seriesPosition: null,
          isStandalone: true,
          manuscriptFile: 'manuscript.md',
          castConfirmed: false,
          chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
          coverGradient: ['#000', '#fff'],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      );
      const chapterHints: ChapterHint[] = [{ id: 1, title: 'Chapter One', body: CHAPTER_BODY }];
      // Same deliberate omission as the main-job test above.
      putManuscript({
        manuscriptId,
        format: 'plaintext',
        title: 'F8 Subset E2E Test Book',
        wordCount: 100,
        byteSize: 1000,
        uploadedAt: new Date().toISOString(),
        sourceText: CHAPTER_BODY,
        chapterHints,
        bookDir,
      });

      const roster: CharacterOutput[] = [
        { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
        {
          id: 'anton',
          name: 'Anton',
          role: 'lead',
          color: '#111111',
          gender: 'male',
          evidence: [{ quote: 'Anton asked' }],
        },
      ];
      const sentences: SentenceOutput[] = [
        { id: 101, chapterId: 1, characterId: 'anton', confidence: 0.9, text: 'Are you sure this will work' },
      ];
      const { phase0, phase1 } = buildTrivialAnalyzer(roster, sentences);
      const phase0Selection = buildSelection(phase0, 'phase0-model-subset');
      const phase1Selection = buildSelection(phase1, 'phase1-model-subset');

      // stage1Existed === true, so the subset route actually reaches Phase 1
      // / the persist block the F8 persist site lives in, rather than
      // stopping after cast-update.
      await saveAnalysisCache(manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        chapters: {},
        stage1: {
          characters: roster,
          chapters: chapterHints.map((c) => ({ id: c.id, title: c.title })),
        },
      });

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'subset',
        subsetChapterIds: chapterHints.map((c) => c.id),
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');
        expect(recordRef.bookId).toBeFalsy();

        await runSubsetAnalyzerJob(
          job,
          recordRef as never,
          phase0Selection,
          phase1Selection,
          recordRef.chapterHints,
          true,
        );

        // One from the subset dedup site (unconditional — always reached),
        // one from the subset final authoritative persist. If EITHER call
        // site reverts to the old inline fallback, this drops from 2 to 1.
        expect(bookIdAbsentWarnings(warnSpy)).toHaveLength(2);
      } finally {
        warnSpy.mockRestore();
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
});

describe('castInFlightEntryToLiveChapter — live tick chapter map (Phase-0a cast)', () => {
  it('live tick chapters carry section counts', () => {
    /* A chapter chunked into 4 sections with 2 done — the live tick entry
       must expose sectionsDone and sectionsTotal so the frontend can render
       section-level progress. */
    const entry = {
      chapterIndex: 0,
      chapterTitle: 'Chapter One',
      baseEstMs: 60_000,
      startedAt: Date.now() - 30_000,
      sectionsDone: 2,
      sectionsTotal: 4,
    };
    const result = castInFlightEntryToLiveChapter(entry, Date.now());
    expect(result.sectionsDone).toBe(2);
    expect(result.sectionsTotal).toBe(4);
  });

  it('preserves existing chapterIndex / chapterTitle / elapsedMs / estMs fields', () => {
    const now = Date.now();
    const entry = {
      chapterIndex: 2,
      chapterTitle: 'Chapter Three',
      baseEstMs: 30_000,
      startedAt: now - 10_000,
      sectionsDone: 0,
      sectionsTotal: 1,
    };
    const result = castInFlightEntryToLiveChapter(entry, now);
    expect(result.chapterIndex).toBe(3); // 0-based → 1-based
    expect(result.chapterTitle).toBe('Chapter Three');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(typeof result.estMs).toBe('number');
  });
});

describe('resolveBookAuthorForManuscript', () => {
  it('returns "" for an unknown manuscript (no throw)', async () => {
    await expect(resolveBookAuthorForManuscript('mns_does_not_exist')).resolves.toBe('');
  });
});

/* #938 regression — byline-author exclusion on the CACHED roster path.
   The adversarial-review insight: the guard sits on the roster-BUILD
   (read) path inside rebuildRoster(), so it must drop the author even
   when chapterCast came from cache (a resume / already-analyzed book),
   not only for freshly-detected chapters.

   We cannot import rebuildRoster() (it is a closure inside the route),
   so we exercise the EXACT wiring Task 5 added:
     chapterCast → dropBylineAuthorFromChapter → mergeRosterChapter
   This is the composition that both entrypoints share and is the precise
   seam Task 5 introduced. The test FAILS without the guard. */
describe('#938 byline-author exclusion — cached roster path integration', () => {
  const BOOK_AUTHOR = 'Сергей Лукьяненко';

  /* Simulate a chapterCast record that came from CACHE (a prior
     completed analysis run). Chapter 1 is a story chapter; the
     stage-1 model mistakenly included the byline author. */
  const cachedChapterCast: Record<number, CharacterOutput[]> = {
    1: [
      {
        id: 'narrator',
        name: 'Narrator',
        role: 'Omniscient narrator',
        color: 'narrator',
        evidence: [{ quote: 'Эскалатор вниз полз медленно.' }],
      },
      {
        /* The bug: stage-1 detected the book's author as a character. */
        id: 'sergey-lukyanenko',
        name: 'Сергей Лукьяненко',
        role: 'Protagonist',
        color: 'unset',
        evidence: [{ quote: 'Я — Иной.' }],
      },
      {
        id: 'anton',
        name: 'Антон',
        role: 'Protagonist',
        color: 'unset',
        evidence: [{ quote: 'Поехали.' }],
      },
    ],
  };

  /* Inline the same logic rebuildRoster() uses in analysis.ts
     (both the main-route and subset-route closures do exactly this). */
  function rebuildRosterInline(
    chapterCast: Record<number, CharacterOutput[]>,
    chapterHints: Array<{ id: number; title?: string }>,
    author: string,
  ): Map<string, CharacterOutput> {
    const r = new Map<string, CharacterOutput>();
    for (const ch of chapterHints) {
      const cast = chapterCast[ch.id];
      if (cast?.length) {
        const guarded = dropBylineAuthorFromChapter(cast, {
          author,
          chapterTitle: ch.title,
        });
        mergeRosterChapter(r, guarded.characters);
      }
    }
    return r;
  }

  it('excludes the byline author from the final roster when chapterCast came from cache', () => {
    const chapterHints = [{ id: 1, title: 'Пролог' }];

    const finalRoster = rebuildRosterInline(cachedChapterCast, chapterHints, BOOK_AUTHOR);
    const rosterArray = Array.from(finalRoster.values());

    /* The real protagonist and narrator must survive. */
    expect(rosterArray.some((c) => c.id === 'anton')).toBe(true);
    expect(rosterArray.some((c) => c.id === 'narrator')).toBe(true);

    /* The byline author must NOT appear in the final roster (match
       case-insensitively via normaliseNameKey, same as the guard uses). */
    const authorKey = normaliseNameKey(BOOK_AUTHOR);
    const authorEntry = rosterArray.find((c) => normaliseNameKey(c.name) === authorKey);
    expect(authorEntry).toBeUndefined();
  });

  it('would include the byline author if the guard were absent (confirms the test is meaningful)', () => {
    /* Simulate rebuildRoster WITHOUT the guard — raw mergeRosterChapter
       from cache. If the guard is removed, the author leaks through. */
    const r = new Map<string, CharacterOutput>();
    mergeRosterChapter(r, cachedChapterCast[1]!);
    const rosterArray = Array.from(r.values());

    const authorKey = normaliseNameKey(BOOK_AUTHOR);
    const authorEntry = rosterArray.find((c) => normaliseNameKey(c.name) === authorKey);

    /* Without the guard the author IS in the roster — this confirms the
       test above is a meaningful regression (the guard is the diff). */
    expect(authorEntry).toBeDefined();
  });

});

describe('dedupAndPrepare — dedup BEFORE fold, sentence rewrite + capture for journal', () => {
  const char = (over: Partial<CharacterOutput> & { id: string; name: string }): CharacterOutput =>
    ({
      role: 'supporting',
      attributes: [],
      evidence: [],
      lines: 0,
      scenes: 0,
      ...over,
    }) as CharacterOutput;

  const sentence = (over: Partial<SentenceOutput> & { id: number; characterId: string }): SentenceOutput =>
    ({ chapterId: 1, text: 'x', ...over }) as SentenceOutput;

  it('collapses two same-name characters to one canonical id and rewrites all their sentences', () => {
    const characters: CharacterOutput[] = [
      char({ id: 'olga', name: 'Ольга', gender: 'female' }),
      char({ id: 'ольга', name: 'Ольга', gender: 'female' }),
    ];
    const sentences: SentenceOutput[] = [
      sentence({ id: 1, characterId: 'olga' }),
      sentence({ id: 2, characterId: 'ольга' }),
      sentence({ id: 3, characterId: 'narrator' }),
    ];

    const dd = dedupAndPrepare(characters, sentences, 'ru', EMPTY_DEDUP_CONSTRAINTS);

    // ONE Ольга survives, under the lowest member id (#4031: was the safeId-derived 'ольга').
    const olgas = dd.characters.filter((c) => c.name === 'Ольга');
    expect(olgas).toHaveLength(1);
    const canonical = olgas[0].id;
    expect(canonical).toBe('olga');

    // Every sentence that was attributed to either source now points at the canonical id.
    expect(dd.sentences.find((s) => s.id === 1)!.characterId).toBe(canonical);
    expect(dd.sentences.find((s) => s.id === 2)!.characterId).toBe(canonical);
    // Untouched sentences keep their attribution.
    expect(dd.sentences.find((s) => s.id === 3)!.characterId).toBe('narrator');

    // A non-empty rewrites map drove the collapse.
    expect(Object.keys(dd.rewrites).length).toBeGreaterThan(0);
    expect(dd.rewrites['ольга']).toBe(canonical);

    // preDedupSentences captured the ORIGINAL ids (pre-rewrite) for the journal.
    expect(dd.preDedupSentences.find((s) => s.id === 1)!.characterId).toBe('olga');
    expect(dd.preDedupSentences.find((s) => s.id === 2)!.characterId).toBe('ольга');

    // preDedupRoster captured the pre-dedup names (for journal sourceName lookup).
    expect(dd.preDedupRoster.some((r) => r.id === 'olga' && r.name === 'Ольга')).toBe(true);
  });

  it('is a no-op (empty rewrites) when the roster has no name collisions', () => {
    const characters: CharacterOutput[] = [
      char({ id: 'anton', name: 'Антон', gender: 'male' }),
      char({ id: 'olga', name: 'Ольга', gender: 'female' }),
    ];
    const sentences: SentenceOutput[] = [
      sentence({ id: 1, characterId: 'anton' }),
      sentence({ id: 2, characterId: 'olga' }),
    ];

    const dd = dedupAndPrepare(characters, sentences, 'ru', EMPTY_DEDUP_CONSTRAINTS);

    expect(dd.characters).toHaveLength(2);
    expect(Object.keys(dd.rewrites)).toHaveLength(0);
    // Sentences pass through unchanged.
    expect(dd.sentences.find((s) => s.id === 1)!.characterId).toBe('anton');
    expect(dd.sentences.find((s) => s.id === 2)!.characterId).toBe('olga');
  });
});

describe('runMainAnalyzerJob — analyzer device cache wiring (W2.6)', () => {
  function buildSpyPhase0Analyzer(): Analyzer {
    return {
      async runStage1(): Promise<Stage1Output> {
        throw new Error('runStage1 not used in this suite');
      },
      async runStage1Chapter(_manuscriptId: string, chapterId: number): Promise<Stage1ChapterOutput> {
        return {
          characters: [
            {
              id: 'narrator',
              name: 'Narrator',
              role: 'narrator',
              color: 'narrator',
              evidence: [
                { quote: 'lorem ipsum dolor sit amet' },
                { quote: 'lorem ipsum dolor sit amet' },
                { quote: 'lorem ipsum dolor sit amet' },
              ],
            },
            {
              id: `ch${chapterId}-char`,
              name: `Character_ch${chapterId}`,
              role: 'character',
              color: 'unset',
              evidence: [
                { quote: 'lorem ipsum dolor sit amet' },
                { quote: 'lorem ipsum dolor sit amet' },
                { quote: 'lorem ipsum dolor sit amet' },
              ],
            },
          ],
        };
      },
      async runStage2Chapter(): Promise<Stage2ChapterOutput> {
        throw new Error('Phase-0 analyzer does not run Phase-1 calls');
      },
      async runEmotionChapter() {
        throw new Error('Phase-0 analyzer does not run emotion calls');
      },
      async runScriptReviewChapter() {
        throw new Error('Phase-0 analyzer does not run script review calls');
      },
      async runStage3Chapter() {
        throw new Error('Phase-0 analyzer does not run instruct-annotation calls');
      },
      async runAttributionEscalation() {
        throw new Error('Phase-0 analyzer does not run escalation calls');
      },
    };
  }

  function buildSpyPhase1Analyzer(): Analyzer {
    return {
      async runStage1(): Promise<Stage1Output> {
        throw new Error('runStage1 not used in this suite');
      },
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        throw new Error('Phase-1 analyzer does not run Phase-0 calls');
      },
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return {
          sentences: [
            {
              id: chapterId * 100 + 1,
              chapterId,
              characterId: 'narrator',
              text: 'lorem ipsum dolor sit amet.',
            },
          ],
        };
      },
      async runEmotionChapter() {
        throw new Error('Phase-1 analyzer does not run emotion calls');
      },
      async runScriptReviewChapter() {
        throw new Error('Phase-1 analyzer does not run script review calls');
      },
      async runStage3Chapter() {
        throw new Error('Phase-1 analyzer does not run instruct-annotation calls');
      },
      async runAttributionEscalation() {
        throw new Error('Phase-1 analyzer does not run escalation calls');
      },
    };
  }

  function buildSelection(analyzer: Analyzer, model: string, engine: 'local' | 'gemini'): AnalyzerSelection {
    return { analyzer, engine, model, fallbackModel: null, fallbackEngine: null };
  }

  function buildStubJob(manuscriptId: string): AnalysisJob {
    return {
      controller: new AbortController(),
      subscribers: new Set(),
      manuscriptId,
      kind: 'main',
      bookDir: null,
      engine: 'gemini',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
      lastDiskWriteAt: 0,
    } as unknown as AnalysisJob;
  }

  function buildStubChapters(count: number): ChapterHint[] {
    return Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      title: `Chapter ${i + 1}`,
      body: `Chapter ${i + 1} body. ` + 'lorem ipsum dolor sit amet '.repeat(50),
    }));
  }

  function registerStubManuscript(id: string, count: number): void {
    const chapterHints = buildStubChapters(count);
    putManuscript({
      manuscriptId: id,
      format: 'plaintext',
      title: `Stub ${id}`,
      wordCount: chapterHints.length * 100,
      byteSize: 100_000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
    });
  }

  function setPhase1Selection(sel: AnalyzerSelection): void {
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = sel;
  }

  function clearPhase1Selection(): void {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  }

  const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;

  afterEach(() => {
    clearPhase1Selection();
    detectOllamaDeviceMock.mockClear();
    setLastKnownAnalyzerDeviceMock.mockClear();
    if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
  });

  async function runJobWith(engine0: 'local' | 'gemini', engine1: 'local' | 'gemini'): Promise<void> {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const manuscriptId = `test-analyzer-device-${engine0}-${engine1}-${Date.now()}-${Math.random()}`;
    registerStubManuscript(manuscriptId, 1);

    const phase0Selection = buildSelection(buildSpyPhase0Analyzer(), 'phase0-model', engine0);
    const phase1Selection = buildSelection(buildSpyPhase1Analyzer(), 'phase1-model', engine1);
    setPhase1Selection(phase1Selection);

    const job = buildStubJob(manuscriptId);

    try {
      const recordRef = getManuscript(manuscriptId);
      if (!recordRef) throw new Error('stub manuscript not found');

      await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  }

  it(
    'cloud engine (both phases): does NOT probe Ollama and does NOT touch the global cache',
    async () => {
      /* A cloud-only job has nothing new to report about the local Ollama
         analyzer's placement — it must leave whatever a concurrent/prior
         local job's cache write established untouched, not clobber it with
         'unknown' (a real regression under concurrent multi-book use: see
         docs/features/236-multi-gpu-per-model-safety.md). */
      await runJobWith('gemini', 'gemini');

      expect(detectOllamaDeviceMock).not.toHaveBeenCalled();
      expect(setLastKnownAnalyzerDeviceMock).not.toHaveBeenCalled();
    },
    60_000,
  );

  it(
    'local engine (phase 0): setLastKnownAnalyzerDevice gets the resolved detectOllamaDevice() value',
    async () => {
      detectOllamaDeviceMock.mockResolvedValueOnce('cpu');

      await runJobWith('local', 'gemini');

      expect(detectOllamaDeviceMock).toHaveBeenCalled();
      expect(setLastKnownAnalyzerDeviceMock).toHaveBeenCalledWith('cpu');
    },
    60_000,
  );

  it(
    'a concurrent cloud-engine job does not clobber a prior local job\'s cached device (concurrent multi-book regression)',
    async () => {
      /* Simulates: Book A's local-engine job confirms 'cpu' (setLastKnownAnalyzerDevice
         is a single process-wide global — Book A and Book B share it). Book B's
         cloud-engine job must not overwrite that with 'unknown', or the W2.6
         cross-charge guard silently reverts to full-weight charging for the rest
         of the process. */
      detectOllamaDeviceMock.mockResolvedValueOnce('cpu');
      await runJobWith('local', 'gemini');
      expect(setLastKnownAnalyzerDeviceMock).toHaveBeenCalledWith('cpu');

      setLastKnownAnalyzerDeviceMock.mockClear();
      detectOllamaDeviceMock.mockClear();

      await runJobWith('gemini', 'gemini');
      expect(detectOllamaDeviceMock).not.toHaveBeenCalled();
      expect(setLastKnownAnalyzerDeviceMock).not.toHaveBeenCalled();
    },
    60_000,
  );
});

describe('selectStage2FailureCode (#2342 item 2 — collapse vs. incomplete)', () => {
  /* A dialogue collapse (every spoken line handed to the narrator, or the
     dialogue markers lost outright) covered EVERY sentence — there is no gap
     to fill, so `attribution-incomplete`'s copy ("did not cover every
     sentence… retry usually fills the gaps") is false on every count for
     this shape. `attribution-collapse` is the code that tells the truth: the
     cast was ignored. A verdict that ALSO fails on coverage/duplication
     keeps `attribution-incomplete` — missing prose is the more serious
     problem, and that code's remediation (retry to fill the gap) is the one
     that actually helps. */
  function baseVerdict(): Stage2CoverageVerdict {
    return {
      ok: false,
      coverageRatio: 1,
      endingPresent: true,
      duplicatedBlock: null,
      narratedSpeech: null,
      noSentences: false,
      truncated: false,
      excess: false,
      markersLost: false,
      ungrounded: false,
      issues: [],
    };
  }

  it('markersLost alone (no coverage/duplication failure) -> attribution-collapse', () => {
    const v = { ...baseVerdict(), markersLost: true };
    expect(selectStage2FailureCode(v)).toBe('attribution-collapse');
  });

  it('a narratedSpeech collapse breach alone -> attribution-collapse', () => {
    const v: Stage2CoverageVerdict = {
      ...baseVerdict(),
      narratedSpeech: { speechHalves: 30, narrated: 25, pct: (25 / 30) * 100, evaluable: true },
    };
    expect(selectStage2FailureCode(v)).toBe('attribution-collapse');
  });

  it('an UN-evaluable narratedSpeech reading (too little dialogue) is not a collapse', () => {
    /* evaluable: false — too few speech halves to judge; must not misread as
       a breach. Deliberately NO other failing gate (no truncated/excess/
       duplicatedBlock/noSentences) — `isIncomplete` must stay false here too,
       or this assertion would pass via that branch regardless of whether the
       evaluable gate is respected, proving nothing about it. */
    const v: Stage2CoverageVerdict = {
      ...baseVerdict(),
      narratedSpeech: { speechHalves: 2, narrated: 2, pct: 100, evaluable: false },
    };
    expect(selectStage2FailureCode(v)).toBe('attribution-incomplete');
  });

  it('truncated coverage failure alone -> attribution-incomplete', () => {
    const v = { ...baseVerdict(), truncated: true };
    expect(selectStage2FailureCode(v)).toBe('attribution-incomplete');
  });

  it('excess coverage (repeat-loop) alone -> attribution-incomplete', () => {
    const v = { ...baseVerdict(), excess: true };
    expect(selectStage2FailureCode(v)).toBe('attribution-incomplete');
  });

  it('a duplicated block alone -> attribution-incomplete', () => {
    const v: Stage2CoverageVerdict = {
      ...baseVerdict(),
      duplicatedBlock: { startIndex: 4, length: 3, offset: 5 },
    };
    expect(selectStage2FailureCode(v)).toBe('attribution-incomplete');
  });

  it('noSentences alone -> attribution-incomplete', () => {
    const v = { ...baseVerdict(), noSentences: true };
    expect(selectStage2FailureCode(v)).toBe('attribution-incomplete');
  });

  it('BOTH a coverage failure AND a collapse -> prefers attribution-incomplete (missing prose is worse)', () => {
    const v: Stage2CoverageVerdict = {
      ...baseVerdict(),
      truncated: true,
      markersLost: true,
    };
    expect(selectStage2FailureCode(v)).toBe('attribution-incomplete');
  });

  it('a duplicated block AND a narratedSpeech collapse breach -> prefers attribution-incomplete', () => {
    const v: Stage2CoverageVerdict = {
      ...baseVerdict(),
      duplicatedBlock: { startIndex: 4, length: 3, offset: 5 },
      narratedSpeech: { speechHalves: 30, narrated: 25, pct: (25 / 30) * 100, evaluable: true },
    };
    expect(selectStage2FailureCode(v)).toBe('attribution-incomplete');
  });

  /* Review round 3 — `markersLost` is gated `!truncated && !excess` only, NOT
     `!duplicatedBlock`, so a repeat-loop CAN also lose its dialogue markers
     (see stage2-coverage.test.ts's own regression for a real
     validateStage2Coverage take that produces exactly this combination).
     This function's precedence — `isIncomplete` wins — must still hold, the
     same as the collapse-breach overlap case above. */
  it('a duplicated block AND markersLost -> prefers attribution-incomplete', () => {
    const v: Stage2CoverageVerdict = {
      ...baseVerdict(),
      duplicatedBlock: { startIndex: 4, length: 3, offset: 5 },
      markersLost: true,
    };
    expect(selectStage2FailureCode(v)).toBe('attribution-incomplete');
  });
});

describe('aggregateStructureReports (srv-59 Task 11 — provenance report aggregation)', () => {
  function makeReport(overrides: Partial<EngineReport>): EngineReport {
    return {
      language: 'en',
      alignedPct: 100,
      confirmed: 0,
      corrected: 0,
      flagged: 0,
      unresolved: 0,
      lumped: 0,
      escalated: 0,
      escalationAccepted: 0,
      flagOnly: false,
      ...overrides,
    };
  }

  it('returns undefined for an empty list (engine off / every chapter served from cache)', () => {
    expect(aggregateStructureReports([])).toBeUndefined();
  });

  it('sums confirmed/corrected/flagged/escalated/escalationAccepted across chapters', () => {
    const result = aggregateStructureReports([
      makeReport({ confirmed: 2, corrected: 1, flagged: 0, escalated: 0, escalationAccepted: 0 }),
      makeReport({ confirmed: 1, corrected: 0, flagged: 1, escalated: 1, escalationAccepted: 1 }),
    ]);
    expect(result).toEqual({
      alignedPct: 100,
      confirmed: 3,
      corrected: 1,
      flagged: 1,
      unresolved: 0,
      escalated: 1,
      escalationAccepted: 1,
    });
  });

  it('weights alignedPct by each chapter\'s sentence count (confirmed+corrected+flagged+lumped), not a flat average', () => {
    /* Chapter A: 1 sentence at 0% aligned. Chapter B: 9 sentences at 100%
       aligned. A flat average would read 50%; the sentence-count-weighted
       mean reads 90% — the honest picture given B did 9x A's work. */
    const chapterA = makeReport({ alignedPct: 0, flagged: 1 });
    const chapterB = makeReport({ alignedPct: 100, confirmed: 9 });
    const result = aggregateStructureReports([chapterA, chapterB]);
    expect(result?.alignedPct).toBe(90);
  });

  it('omits alignedPct (rather than reporting 0) when every chapter classified zero sentences', () => {
    // confirmed/corrected/flagged/lumped all 0 -> totalWeight is 0. A 0%
    // here would misrepresent "nothing was classified" as "0% aligned".
    const emptyChapter = makeReport({ alignedPct: 0 });
    const result = aggregateStructureReports([emptyChapter]);
    expect(result?.alignedPct).toBeUndefined();
    expect(result).toEqual({
      confirmed: 0,
      corrected: 0,
      flagged: 0,
      unresolved: 0,
      escalated: 0,
      escalationAccepted: 0,
    });
  });

  it('#2253 — sums unresolved and counts it toward the alignedPct weight', () => {
    // Chapter A: 100 classified sentences, 90 of them unresolved, 100% aligned.
    // Chapter B: 10 classified sentences, all confirmed, 0% aligned.
    // If `unresolved` is left out of the weight, A weighs 10 instead of 100 and
    // the book reads ~9% aligned instead of ~91% — an inverted headline number.
    const chapterA = makeReport({ alignedPct: 100, confirmed: 10, unresolved: 90 });
    const chapterB = makeReport({ alignedPct: 0, confirmed: 10, flagOnly: true });
    const result = aggregateStructureReports([chapterA, chapterB]);
    expect(result?.unresolved).toBe(90);
    expect(result?.alignedPct).toBeCloseTo((100 * 100 + 0 * 10) / 110, 5);
  });
});

describe('aggregateMaxMergedTurns (#2267 — cross-chapter fold)', () => {
  it('reports the MAXIMUM across chapters, never the sum', () => {
    // A book whose chapters yield 3 and 11 reports 11, not 14 (Global
    // Constraint: Math.max over paragraphs/chapters, never a sum).
    expect(aggregateMaxMergedTurns([3, 11])).toBe(11);
  });

  it('is order-independent', () => {
    expect(aggregateMaxMergedTurns([11, 3])).toBe(11);
  });

  it('skips a chapter that contributed undefined rather than treating it as 0', () => {
    expect(aggregateMaxMergedTurns([undefined, 5])).toBe(5);
  });

  it('returns undefined when no chapter in this pass contributed a reading', () => {
    expect(aggregateMaxMergedTurns([])).toBeUndefined();
    expect(aggregateMaxMergedTurns([undefined, undefined])).toBeUndefined();
  });
});

describe('runMainAnalyzerJob / runSubsetAnalyzerJob — analysisProvenance persistence (srv-59 Task 11)', () => {
  /* English tag-anchored dialogue fixture (mirrors the proven shape in
     parser.test.ts's "en quotes" case: “…,” Name verb.). Paragraph 1 is a
     tag-anchored speech span (tag-name -> anton). Paragraph 2 is pure
     narration (no quotes at all). The mock Phase-1 analyzer misattributes
     the speech line to 'olga' (proven wrong by the "Anton asked" tag) and
     correctly calls the narration line 'narrator' — same fixture shape
     analysis.structure-engine.test.ts already exercises for 'ru', here in
     'en' (the language `resolveBookLanguageForManuscript` actually resolves
     to for a manuscript with no matching on-disk book — see that function's
     'en' fallback). Both test chapters reuse this exact body so each
     produces an identical per-chapter EngineReport, making the aggregated
     total (2x every counter) trivial to assert without re-deriving the
     dialogue-structure engine's own arithmetic. */
  const CHAPTER_BODY = '“Are you sure this will work,” Anton asked.\n\nOlga nodded and looked away.';

  function stage1Roster(): CharacterOutput[] {
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: 'anton',
        name: 'Anton',
        role: 'lead',
        color: '#111111',
        gender: 'male',
        evidence: [{ quote: 'Anton asked' }],
      },
      {
        id: 'olga',
        name: 'Olga',
        role: 'lead',
        color: '#222222',
        gender: 'female',
        evidence: [{ quote: 'Olga nodded' }],
      },
    ];
  }

  function mockAttributionSentences(chapterId: number): SentenceOutput[] {
    return [
      {
        id: chapterId * 100 + 1,
        chapterId,
        characterId: 'olga', // wrong — the tag proves 'anton'
        confidence: 0.42,
        text: 'Are you sure this will work',
      },
      {
        id: chapterId * 100 + 2,
        chapterId,
        characterId: 'narrator',
        confidence: 0.33,
        text: 'Olga nodded and looked away',
      },
    ];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        return { characters: stage1Roster() };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return { sentences: mockAttributionSentences(chapterId) };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function setPhase1Selection(sel: AnalyzerSelection): void {
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = sel;
  }
  function clearPhase1Selection(): void {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  }

  afterEach(() => {
    clearPhase1Selection();
  });

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-provenance-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(
    bookDir: string,
    manuscriptId: string,
    extra: Record<string, unknown> = {},
  ): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_provenance_test',
        manuscriptId,
        title: 'Provenance Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
          { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...extra,
      }),
    );
  }

  function buildStubChapters(): ChapterHint[] {
    return [
      { id: 1, title: 'Chapter One', body: CHAPTER_BODY },
      { id: 2, title: 'Chapter Two', body: CHAPTER_BODY },
    ];
  }

  function registerManuscript(manuscriptId: string, bookDir: string): ChapterHint[] {
    const chapterHints = buildStubChapters();
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Provenance Test Book',
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
    return chapterHints;
  }

  function readState(bookDir: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
  }

  function readCast(bookDir: string): {
    characters: Array<{ id: string; name: string; aliases?: string[]; voiceStyle?: string }>;
  } {
    return JSON.parse(readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'));
  }

  const EXPECTED_REPORT = {
    alignedPct: 100,
    confirmed: 2,
    /* #6492 — the model named a cast member against the tag: flagged, not corrected. */
    corrected: 0,
    flagged: 2,
    unresolved: 0,
    escalated: 0,
    escalationAccepted: 0,
  };

  it(
    'main route: writes analysisProvenance with the aggregated structure-engine report after a full run',
    async () => {
      const manuscriptId = `test-provenance-main-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      registerManuscript(manuscriptId, bookDir);

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: true,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        const stateAfter = readState(bookDir);
        const provenance = stateAfter.analysisProvenance as {
          engine: string;
          model: string;
          at: string;
          structureEngineVersion: number;
          report?: unknown;
          scope?: string;
          chaptersCovered?: number;
        };
        expect(provenance).toBeDefined();
        expect(provenance.engine).toBe('gemini');
        expect(provenance.model).toBe('phase1-model');
        expect(provenance.structureEngineVersion).toBe(1);
        expect(typeof provenance.at).toBe('string');
        expect(new Date(provenance.at).toString()).not.toBe('Invalid Date');
        expect(provenance.report).toEqual(EXPECTED_REPORT);
        // srv-59 Task 11 (review follow-up) — the main whole-book route
        // marks its own report distinctly from a subset retry's.
        expect(provenance.scope).toBe('book');
        expect(provenance.chaptersCovered).toBe(2);
        // Narrator identity is seeded into the persisted cast (both jobs). The
        // raw stage1Roster narrator has no aliases/voiceStyle, so their presence
        // proves applyNarratorIdentity ran on the persist path. Language resolves
        // to 'en' here (tmpdir book), so the name stays the English default;
        // per-language localization is unit-covered in narrator-identity.test.ts.
        const narr = readCast(bookDir).characters.find((c) => c.id === 'narrator')!;
        expect(narr.name).toBe('Narrator');
        expect(narr.aliases).toContain('Narrator');
        expect(narr.voiceStyle).toContain('folkloric warmth');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );

  it(
    '#2267 spec §4 — main route STILL persists maxMergedTurnsInParagraph when EVERY chapter is served from ' +
      'cache (the fully-cached-book case: zero fresh EngineReports this pass)',
    async () => {
      /* This is the scenario spec §4 exists to protect: a re-run of an
         already-analysed book where every chapter's sentences come back from
         the stage-2 cache, so attributeChapterStage2 (and therefore
         crossExamine / the EngineReport it produces) never runs at all this
         pass. structureReports stays empty and aggregateStructureReports
         returns undefined either way — the metric under test must not
         vanish along with it, because it needs only chapter text + the
         book's resolved language, neither of which requires the engine to
         have run. `phase1Analyzer.runStage2Chapter` is wired to THROW below
         so this test fails loudly (not silently) if the cache-seeding here
         ever stops actually skipping fresh attribution. */
      const manuscriptId = `test-provenance-cached-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      // Chapter 1's single paragraph has 2 merged turns (mirrors Task 1's
      // legibility.test.ts fixture); chapter 2 is clean narration.
      const chapterHints: ChapterHint[] = [
        { id: 1, title: 'Chapter One', body: 'Он кивнул. - Привет. - Как дела?' },
        { id: 2, title: 'Chapter Two', body: 'Тихо было.' },
      ];
      seedStateJson(bookDir, manuscriptId, { language: 'ru' });
      // `resolveBookLanguageForManuscript` scans the real BOOKS_ROOT tree, which
      // this tmpdir-based test book is never part of — route it through the
      // `../workspace/scan.js` mock's override hook (see that mock's own
      // comment above) instead, so `bookLanguage` actually resolves to 'ru'.
      (globalThis as Record<string, unknown>).__analysis_test_book_language_override = {
        manuscriptId,
        language: 'ru',
      };
      putManuscript({
        manuscriptId,
        format: 'plaintext',
        title: 'Provenance Test Book',
        wordCount: 100,
        byteSize: 1000,
        uploadedAt: new Date().toISOString(),
        sourceText: chapterHints.map((c) => c.body).join('\n\n'),
        chapterHints,
        bookDir,
      });
      // Pre-seed the Phase-1 attribution cache for BOTH chapters, so the
      // cached-chapter replay loop (analysis.ts, "Replay cached chapters
      // synchronously up front") picks them up and skips
      // attributeChapterStage2WithEval entirely for this run.
      await saveAnalysisCache(manuscriptId, { version: 2,
        chapters: {
          1: [{ id: 101, chapterId: 1, characterId: 'narrator', confidence: 1, text: 'Он кивнул.' }],
          2: [{ id: 201, chapterId: 2, characterId: 'narrator', confidence: 1, text: 'Тихо было.' }],
        },
      });

      function buildPhase1AnalyzerThatMustNotRun(): Analyzer {
        return {
          runStage1: () => Promise.reject(new Error('not used')),
          runStage1Chapter: () =>
            Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
          runStage2Chapter: () =>
            Promise.reject(
              new Error(
                'fully-cached-book test: Phase-1 attribution must NOT run when every chapter is cached',
              ),
            ),
          runEmotionChapter: () => Promise.reject(new Error('not used')),
          runScriptReviewChapter: () => Promise.reject(new Error('not used')),
          runStage3Chapter: () => Promise.reject(new Error('not used')),
          runAttributionEscalation: () => Promise.reject(new Error('not used')),
        };
      }

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1AnalyzerThatMustNotRun(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        // requestedFresh: false — a resumed run, NOT "Start fresh" (which
        // would discard the cache we just seeded and defeat the test).
        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: false,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        const stateAfter = readState(bookDir);
        // #2275 C3 — maxMergedTurnsInParagraph is a SIBLING of `report`, not
        // nested inside it (report stays absent here: the engine never ran,
        // every chapter was cached).
        const provenance = stateAfter.analysisProvenance as {
          report?: unknown;
          maxMergedTurnsInParagraph?: number;
        };
        expect(provenance.report).toBeUndefined();
        expect(provenance.maxMergedTurnsInParagraph).toBe(2);
      } finally {
        delete (globalThis as Record<string, unknown>).__analysis_test_book_language_override;
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
    60_000,
  );

  it(
    'fresh re-analysis PRESERVES designed voices AND reuse continuity (voice-strip incident 2026-07-14; plan 291 rule 8)',
    async () => {
      /* Regression: a `fresh: true` re-analysis used to set priorCastForMerge=[]
         and so overwrote cast.json with a voiceless roster, destroying every
         designed Qwen voice (the 2026-07-14 Coalfall incident). "Start fresh"
         must NEVER discard the user's bespoke designed voices. Plan 291 rule 8
         (#4031): it no longer discards reuse continuity (matchedFrom / voiceId /
         library links) either - those are the user's decisions. */
      const manuscriptId = `test-fresh-preserve-voice-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      seedStateJson(bookDir, manuscriptId, { castConfirmed: true });
      // Pre-seed a cast.json where 'narrator' (the character with a stable id
      // across this fixture's fold) carries BOTH a designed Qwen voice (must
      // survive) and a reuse link (must survive too, since plan 291 rule 8).
      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            {
              id: 'narrator',
              name: 'Narrator',
              voiceUuid: 'U-narr',
              ttsEngine: 'qwen',
              overrideTtsVoices: {
                qwen: {
                  name: 'qwen-U-narr',
                  variants: { excited: { name: 'qwen-U-narr__excited' } },
                },
              },
              voiceId: 'some-library-voice',
              voiceState: 'reused',
              matchedFrom: { bookId: 'prior', characterId: 'narrator', confidence: 0.9 },
            },
          ],
        }),
      );
      registerManuscript(manuscriptId, bookDir);

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      setPhase1Selection(buildSelection(buildPhase1Analyzer(), 'phase1-model'));

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: true,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        const narr = readCast(bookDir).characters.find((c) => c.id === 'narrator') as
          | (Record<string, unknown> & { id: string })
          | undefined;
        expect(narr).toBeDefined();
        // Designed voice SURVIVES the fresh run.
        expect(narr!.overrideTtsVoices).toEqual({
          qwen: {
            name: 'qwen-U-narr',
            variants: { excited: { name: 'qwen-U-narr__excited' } },
          },
        });
        expect(narr!.voiceUuid).toBe('U-narr');
        expect(narr!.ttsEngine).toBe('qwen');
        // Reuse continuity SURVIVES the fresh run too (rule 8). Both were
        // `toBeUndefined()` before.
        expect(narr!.matchedFrom).toEqual({ bookId: 'prior', characterId: 'narrator', confidence: 0.9 });
        expect(narr!.voiceId).toBe('some-library-voice');
        expect(narr!.voiceState).toBe('reused');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
    60_000,
  );

  it(
    "subset retry route: REWRITES analysisProvenance with a fresh `at` + recomputed report, superseding the prior run's",
    async () => {
      const manuscriptId = `test-provenance-subset-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      const staleAt = '2020-01-01T00:00:00.000Z';
      seedStateJson(bookDir, manuscriptId, {
        analysisProvenance: {
          engine: 'local',
          model: 'stale-model',
          at: staleAt,
          structureEngineVersion: 1,
          report: {
            alignedPct: 50,
            confirmed: 1,
            corrected: 0,
            flagged: 1,
            escalated: 0,
            escalationAccepted: 0,
          },
        },
      });
      const chapterHints = registerManuscript(manuscriptId, bookDir);

      /* Pre-seed cache.stage1 so the subset route takes the "book already
         fully analysed" branch (stage1Existed === true) instead of the
         cast-detection-retry branch that defers Phase 1 to the main route
         (see the comment on `stage1Existed` in runSubsetAnalyzerJob). */
      const stage1: Stage1Output = {
        characters: stage1Roster(),
        chapters: chapterHints.map((c) => ({ id: c.id, title: c.title })),
      };
      await saveAnalysisCache(manuscriptId, { version: 2, chapters: {}, stage1 });

      const selection = buildSelection(buildPhase0Analyzer(), 'phase0-model-subset');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model-subset');

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'subset',
        subsetChapterIds: chapterHints.map((c) => c.id),
        bookDir,
        engine: selection.engine,
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runSubsetAnalyzerJob(
          job,
          recordRef as never,
          selection,
          phase1Selection,
          recordRef.chapterHints,
          false,
        );

        const stateAfter = readState(bookDir);
        const provenance = stateAfter.analysisProvenance as {
          engine: string;
          model: string;
          at: string;
          structureEngineVersion: number;
          report?: unknown;
          scope?: string;
          chaptersCovered?: number;
        };
        expect(provenance).toBeDefined();
        expect(provenance.at).not.toBe(staleAt);
        expect(new Date(provenance.at).toString()).not.toBe('Invalid Date');
        expect(provenance.model).toBe('phase1-model-subset');
        expect(provenance.report).toEqual(EXPECTED_REPORT);
        // srv-59 Task 11 (review follow-up) — a subset (chapter-retry) run
        // marks its report distinctly from a whole-book one, since it only
        // covers the retried chapters (here: both, so scope alone is the
        // distinguishing assertion vs. the main-route test above).
        expect(provenance.scope).toBe('subset');
        expect(provenance.chaptersCovered).toBe(2);
        // Narrator identity is seeded into the persisted cast (both jobs). The
        // raw stage1Roster narrator has no aliases/voiceStyle, so their presence
        // proves applyNarratorIdentity ran on the persist path. Language resolves
        // to 'en' here (tmpdir book), so the name stays the English default;
        // per-language localization is unit-covered in narrator-identity.test.ts.
        const narr = readCast(bookDir).characters.find((c) => c.id === 'narrator')!;
        expect(narr.name).toBe('Narrator');
        expect(narr.aliases).toContain('Narrator');
        expect(narr.voiceStyle).toContain('folkloric warmth');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );

  it(
    'C2 — subset route computes maxMergedTurnsInParagraph over every non-excluded chapter, ' +
      "not just the chapters this pass re-attributes (`toRun`)",
    async () => {
      /* Regression for #2275 C2: re-analysing a single CLEAN chapter used to
         recompute the book-level max over `toRun` alone, so a subset retry
         that only touches a clean chapter silently overwrote a HIGH reading
         left by every OTHER chapter with that chapter's own low reading.
         Chapter 1 here is a 21-turn merged paragraph (reads 20 — the exact
         fixture from legibility.test.ts's C1 case) and is deliberately left
         OUT of `toRun`; only chapter 2 (a single clean narration sentence,
         reads 0) is retried. The persisted book-level reading must still be
         20 — it must come from `record.chapterHints`, not `toRun`. */
      const manuscriptId = `test-provenance-subset-scope-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';

      const mergedTurns = Array.from({ length: 21 }, (_, i) => `Реплика ${i}`);
      const chapter1Body = mergedTurns.join('. - ') + '.';
      const chapter2Body = 'Тихо было.';

      seedStateJson(bookDir, manuscriptId, { language: 'ru' });
      (globalThis as Record<string, unknown>).__analysis_test_book_language_override = {
        manuscriptId,
        language: 'ru',
      };

      const chapterHints: ChapterHint[] = [
        { id: 1, title: 'Chapter One', body: chapter1Body },
        { id: 2, title: 'Chapter Two', body: chapter2Body },
      ];
      putManuscript({
        manuscriptId,
        format: 'plaintext',
        title: 'Provenance Subset-Scope Test Book',
        wordCount: 100,
        byteSize: 1000,
        uploadedAt: new Date().toISOString(),
        sourceText: chapterHints.map((c) => c.body).join('\n\n'),
        chapterHints,
        bookDir,
      });

      const stage1: Stage1Output = {
        characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }],
        chapters: chapterHints.map((c) => ({ id: c.id, title: c.title })),
      };
      const narratorCast: CharacterOutput[] = [
        { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      ];
      // isPhase0aCoverageComplete requires a non-empty chapterCast entry for
      // EVERY non-excluded chapter (including chapter 1, which this test
      // never re-runs Phase 0a for) or the subset job defers cast
      // finalisation and returns before ever reaching Phase 1 / persist.
      // #3435 S14 — chapter 1 carries a current take: on a book that has not
      // reached Confirm, the subset result gate ends `resume_required` (no
      // persist) while any chapter outside `toRun` lacks one.
      await saveAnalysisCache(manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        chapters: {
          1: [{ id: 101, chapterId: 1, characterId: 'narrator', confidence: 1, text: 'Реплика 0' }],
        },
        stage1,
        chapterCast: { 1: narratorCast, 2: narratorCast },
      });

      function buildSubsetOnlyPhase1Analyzer(): Analyzer {
        return {
          runStage1: () => Promise.reject(new Error('not used')),
          runStage1Chapter: () =>
            Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
          async runStage2Chapter(): Promise<Stage2ChapterOutput> {
            return {
              sentences: [
                { id: 201, chapterId: 2, characterId: 'narrator', confidence: 1, text: 'Тихо было' },
              ],
            };
          },
          runEmotionChapter: () => Promise.reject(new Error('not used')),
          runScriptReviewChapter: () => Promise.reject(new Error('not used')),
          runStage3Chapter: () => Promise.reject(new Error('not used')),
          runAttributionEscalation: () => Promise.reject(new Error('not used')),
        };
      }

      const selection = buildSelection(buildPhase0Analyzer(), 'phase0-model-subset-scope');
      const phase1Selection = buildSelection(
        buildSubsetOnlyPhase1Analyzer(),
        'phase1-model-subset-scope',
      );

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'subset',
        subsetChapterIds: [2],
        bookDir,
        engine: selection.engine,
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        // toRun = ONLY chapter 2 — chapter 1 (the merged mega-paragraph) is
        // never re-attributed this pass.
        const toRun = recordRef.chapterHints.filter((c) => c.id === 2);

        await runSubsetAnalyzerJob(job, recordRef as never, selection, phase1Selection, toRun, false);

        const stateAfter = readState(bookDir);
        // #2275 C3 — maxMergedTurnsInParagraph is a SIBLING of `report`, not
        // nested inside it.
        const provenance = stateAfter.analysisProvenance as {
          maxMergedTurnsInParagraph?: number;
        };
        expect(provenance.maxMergedTurnsInParagraph).toBe(20);
      } finally {
        delete (globalThis as Record<string, unknown>).__analysis_test_book_language_override;
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
  describe('#6266 — a fallback switch is recorded on analysisProvenance', () => {
    const TARGET = { engine: 'local', model: 'qwen3.5:4b' };

    /* A selection with a fallback target whose doubles report the switch through
       the call's onFallback, once per entry of `reasons` on every call. */
    function switching(analyzer: Analyzer, model: string, reasons: string[]): AnalyzerSelection {
      const report = (call: StageCall) => reasons.forEach((reason) => call.onFallback?.({ reason }));
      return {
        ...buildSelection(
          {
            ...analyzer,
            runStage1Chapter: (...a) => {
              report(a[3]);
              return analyzer.runStage1Chapter(...a);
            },
            runStage2Chapter: (...a) => {
              report(a[3]);
              return analyzer.runStage2Chapter(...a);
            },
          },
          model,
        ),
        fallbackEngine: 'local',
        fallbackModel: TARGET.model,
      };
    }

    function jobFor(manuscriptId: string, bookDir: string, kind: 'main' | 'subset'): AnalysisJob {
      return {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind,
        ...(kind === 'subset' ? { subsetChapterIds: [1, 2] } : {}),
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;
    }

    async function withBook(
      run: (book: {
        manuscriptId: string;
        main: (phase0: AnalyzerSelection, phase1: AnalyzerSelection) => Promise<void>;
        subset: (phase0: AnalyzerSelection, phase1: AnalyzerSelection) => Promise<void>;
        provenance: () => NonNullable<BookStateJson['analysisProvenance']>;
      }) => Promise<void>,
    ): Promise<void> {
      const manuscriptId = `test-provenance-fallback-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      vi.stubEnv('STAGE2_COVERAGE_RETRIES', '0');
      vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
      seedStateJson(bookDir, manuscriptId);
      const chapterHints = registerManuscript(manuscriptId, bookDir);
      try {
        await run({
          manuscriptId,
          main: async (phase0, phase1) => {
            setPhase1Selection(phase1);
            await runMainAnalyzerJob(jobFor(manuscriptId, bookDir, 'main'), getManuscript(manuscriptId) as never, phase0, {
              requestedFresh: true,
              allowStage1Shrink: true,
              requestedModel: undefined,
            });
          },
          subset: async (phase0, phase1) => {
            await saveAnalysisCache(manuscriptId, {
              version: 2,
              chapters: {},
              stage1: { characters: stage1Roster(), chapters: chapterHints.map(({ id, title }) => ({ id, title })) },
            });
            await runSubsetAnalyzerJob(
              jobFor(manuscriptId, bookDir, 'subset'),
              getManuscript(manuscriptId) as never,
              phase0,
              phase1,
              chapterHints,
              false,
            );
          },
          provenance: () => readState(bookDir).analysisProvenance as NonNullable<BookStateJson['analysisProvenance']>,
        });
      } finally {
        vi.unstubAllEnvs();
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }

    const quiet0 = () => buildSelection(buildPhase0Analyzer(), 'phase0-model');
    const quiet1 = () => buildSelection(buildPhase1Analyzer(), 'phase1-model');

    it('main job, only phase 1 switches: one entry naming the target, engine/model still the configured ones', async () => {
      await withBook(async ({ main, provenance }) => {
        await main(quiet0(), switching(buildPhase1Analyzer(), 'phase1-model', ['primary 1 unreachable']));
        expect(provenance().engine).toBe('gemini');
        expect(provenance().model).toBe('phase1-model');
        expect(provenance().fallbacks).toEqual([{ phase: 1, ...TARGET, reason: 'primary 1 unreachable' }]);
      });
    }, 60_000);

    it('main job, both phases switch: one entry per phase, the first reason wins, phase 0 first', async () => {
      await withBook(async ({ main, provenance }) => {
        await main(
          switching(buildPhase0Analyzer(), 'phase0-model', ['cast first', 'cast again']),
          switching(buildPhase1Analyzer(), 'phase1-model', ['sentences first']),
        );
        expect(provenance().fallbacks).toEqual([
          { phase: 0, ...TARGET, reason: 'cast first' },
          { phase: 1, ...TARGET, reason: 'sentences first' },
        ]);
      });
    }, 60_000);

    it('subset job, a switch: one entry', async () => {
      await withBook(async ({ subset, provenance }) => {
        await subset(quiet0(), switching(buildPhase1Analyzer(), 'phase1-model', ['subset primary unreachable']));
        expect(provenance().scope).toBe('subset');
        expect(provenance().model).toBe('phase1-model');
        expect(provenance().fallbacks).toEqual([{ phase: 1, ...TARGET, reason: 'subset primary unreachable' }]);
      });
    }, 60_000);

    it('a run without a switch drops the fallbacks an earlier run recorded', async () => {
      await withBook(async ({ main, provenance }) => {
        await main(quiet0(), switching(buildPhase1Analyzer(), 'phase1-model', ['earlier run']));
        expect(provenance().fallbacks).toHaveLength(1);
        await main(quiet0(), quiet1());
        expect(provenance()).toBeDefined();
        expect(provenance()).not.toHaveProperty('fallbacks');
      });
    }, 60_000);

    it('subset job, cast detection switches: one phase 0 entry', async () => {
      await withBook(async ({ subset, provenance }) => {
        await subset(switching(buildPhase0Analyzer(), 'phase0-model', ['cast unreachable']), quiet1());
        expect(provenance().fallbacks).toEqual([{ phase: 0, ...TARGET, reason: 'cast unreachable' }]);
      });
    }, 60_000);

    it('pipelined main job, phase 1 switches before phase 0 does: phase 0 is still listed first', async () => {
      let sentencesSwitched!: () => void;
      const sentencesFirst = new Promise<void>((resolve) => (sentencesSwitched = resolve));
      const phase0 = buildPhase0Analyzer();
      const phase1 = buildPhase1Analyzer();
      const late: Analyzer = {
        ...phase0,
        runStage1Chapter: async (...a) => {
          if (a[1] === 2) {
            await sentencesFirst;
            a[3].onFallback?.({ reason: 'cast second' });
          }
          return phase0.runStage1Chapter(...a);
        },
      };
      const early: Analyzer = {
        ...phase1,
        runStage2Chapter: (...a) => {
          a[3].onFallback?.({ reason: 'sentences first' });
          sentencesSwitched();
          return phase1.runStage2Chapter(...a);
        },
      };
      vi.stubEnv('ANALYZER_PHASE1_MIN_LAG_CHAPTERS', '0');
      (globalThis as Record<string, unknown>).__analysis_test_pipelined = true;
      try {
        await withBook(async ({ main, provenance }) => {
          await main(switching(late, 'phase0-model', []), switching(early, 'phase1-model', []));
          expect(provenance().fallbacks).toEqual([
            { phase: 0, ...TARGET, reason: 'cast second' },
            { phase: 1, ...TARGET, reason: 'sentences first' },
          ]);
        });
      } finally {
        delete (globalThis as Record<string, unknown>).__analysis_test_pipelined;
      }
    }, 60_000);

    /* The front-matter check (#1447) runs for Boris: one line, in chapter 1, named in no chapter body. */
    describe.each(['main', 'subset'] as const)('%s job, the front-matter check', (kind) => {
      const boris: CharacterOutput = {
        id: 'boris',
        name: 'Boris Vane',
        role: 'minor',
        color: '#333333',
        gender: 'male',
        evidence: [{ quote: 'Olga nodded' }],
      };

      /* Both phases share one run switch, as two local selections do. `down` names the call
         whose primary is unreachable; `checks` counts the front-matter checks served. */
      async function runWithDead(down: 'runStage2Chapter' | 'runNonStoryClassification') {
        const checks = vi.fn(async () => ({ nonStory: false }));
        const cast = buildPhase0Analyzer();
        const phase0: Analyzer = {
          ...cast,
          runStage1Chapter: async (...a) => ({
            characters: [...(await cast.runStage1Chapter(...a)).characters, boris],
          }),
          runNonStoryClassification: checks,
        };
        const sentences = buildPhase1Analyzer();
        const phase1: Analyzer = {
          ...sentences,
          runStage2Chapter: async (...a) => {
            const out = await sentences.runStage2Chapter(...a);
            if (a[1] === 1)
              out.sentences.push({ id: 103, chapterId: 1, characterId: 'boris', confidence: 0.9, text: 'Are you sure?' });
            return out;
          },
        };
        const run = new RunFallbackSwitch();
        const selection = (analyzer: Analyzer, model: string): AnalyzerSelection => {
          const primary: Analyzer = {
            ...analyzer,
            [down]: () => Promise.reject(new LocalUnreachableError('ECONNREFUSED')),
          };
          return {
            ...buildSelection(
              new FallbackAnalyzer(primary, analyzer, { primary: model, target: TARGET.model }, undefined, {
                switch: run,
                key: 'local',
              }),
              model,
            ),
            fallbackEngine: 'local',
            fallbackModel: TARGET.model,
          };
        };
        let fallbacks: unknown;
        let written = false;
        await withBook(async (book) => {
          await book[kind](selection(phase0, 'phase0-model'), selection(phase1, 'phase1-model'));
          written = 'at' in book.provenance();
          fallbacks = book.provenance().fallbacks;
        });
        expect(written).toBe(true);
        expect(checks).toHaveBeenCalled();
        return fallbacks;
      }

      it('phase 1 has switched when it runs: only a phase 1 entry', async () => {
        expect(await runWithDead('runStage2Chapter')).toEqual([
          expect.objectContaining({ phase: 1, ...TARGET }),
        ]);
      }, 60_000);

      it('only the check meets a dead primary: no fallbacks key', async () => {
        expect(await runWithDead('runNonStoryClassification')).toBeUndefined();
      }, 60_000);
    });
  });
});

/* C4 on-box acceptance row (#2325/#2342) asks an operator to "record the
   actual percentages" on a healthy dash-convention book, and to observe "the
   source's dash-opening count and the attributed speech-half count... for at
   least one chapter". Neither was ever emitted anywhere except inside the
   `dialogueCollapse`/`markersLost` ISSUE STRINGS, which the job only logs on
   `!coverage.ok` — so the row's own healthy-book case (the one it's chiefly
   about) would discharge on a NULL observation. This pins the fix: a
   `narrated-speech check` log line fires for EVERY chapter whose language has
   a dialogue marker, on a PASSING chapter same as a failing one. */
describe('runMainAnalyzerJob — narrated-speech check log line (#2325/#2342 C4 observability)', () => {
  const SPEECH_HALVES_TOTAL = 22; // > STAGE2_MIN_SPEECH_HALVES (20)
  const NARRATED_COUNT = 6; // 6/22 ≈ 27.3%, well under the 60% collapse threshold
  const CHAPTER_BODY = Array.from(
    { length: SPEECH_HALVES_TOTAL },
    (_, i) => `- Реплика номер ${i} для проверки.`,
  ).join('\n');

  function stage1Roster(): CharacterOutput[] {
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: 'anton',
        name: 'Anton',
        role: 'lead',
        color: '#111111',
        gender: 'male',
        evidence: [{ quote: 'Реплика' }],
      },
    ];
  }

  function mockAttributionSentences(chapterId: number): SentenceOutput[] {
    return Array.from({ length: SPEECH_HALVES_TOTAL }, (_, i) => ({
      id: chapterId * 100 + i + 1,
      chapterId,
      characterId: i < NARRATED_COUNT ? 'narrator' : 'anton',
      confidence: 0.9,
      text: `- Реплика номер ${i} для проверки.`,
    }));
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        return { characters: stage1Roster() };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return { sentences: mockAttributionSentences(chapterId) };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function setPhase1Selection(sel: AnalyzerSelection): void {
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = sel;
  }
  function clearPhase1Selection(): void {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  }

  afterEach(() => {
    clearPhase1Selection();
  });

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-narrated-speech-log-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_narrated_speech_log_test',
        manuscriptId,
        title: 'Narrated Speech Log Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
        language: 'ru',
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  it(
    'logs the narrated-speech measurement for a PASSING chapter, not only a failing one',
    async () => {
      const manuscriptId = `test-narrated-speech-log-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      // The synthetic repeated dash-lines are ambiguous enough to flag windows
      // in the deterministic structure engine, which would then escalate —
      // irrelevant to what this test pins (the coverage-guard log line), and
      // the mock analyzer's `runAttributionEscalation` deliberately throws to
      // catch an unexpected call. Off for this test only.
      const originalEscalation = process.env.ATTRIBUTION_ESCALATION;
      process.env.ATTRIBUTION_ESCALATION = 'off';
      seedStateJson(bookDir, manuscriptId);
      // `resolveBookLanguageForManuscript` scans the real BOOKS_ROOT tree, which
      // this tmpdir-based test book is never part of — route it through the
      // `../workspace/scan.js` mock's override hook instead (same pattern as
      // the #2267 cached-chapter provenance test above).
      (globalThis as Record<string, unknown>).__analysis_test_book_language_override = {
        manuscriptId,
        language: 'ru',
      };
      const chapterHints: ChapterHint[] = [{ id: 1, title: 'Chapter One', body: CHAPTER_BODY }];
      putManuscript({
        manuscriptId,
        format: 'plaintext',
        title: 'Narrated Speech Log Test Book',
        wordCount: 100,
        byteSize: 1000,
        uploadedAt: new Date().toISOString(),
        sourceText: CHAPTER_BODY,
        chapterHints,
        bookDir,
      });

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: true,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        
        const narratedSpeechLog = job.replay.logs.find((l) => l.message.includes('narrated-speech check'));
        expect(narratedSpeechLog, 'no narrated-speech check log line was emitted at all').toBeDefined();
        // The measurement, not merely the fact that SOMETHING logged:
        // 6/22 narrated, the pct, AND the source's own dash-opening count.
        expect(narratedSpeechLog!.message).toContain('6/22');
        expect(narratedSpeechLog!.message).toContain('27.3%');
        expect(narratedSpeechLog!.message).toContain('source has 22 dash-opening speech lines');
        // This chapter is a PASSING one — no `attribution-collapse` failure —
        // proving the line isn't gated on `!coverage.ok`.
        expect(job.replay.failedByChapterId.size).toBe(0);
      } finally {
        delete (globalThis as Record<string, unknown>).__analysis_test_book_language_override;
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
        if (originalEscalation === undefined) delete process.env.ATTRIBUTION_ESCALATION;
        else process.env.ATTRIBUTION_ESCALATION = originalEscalation;
      }
    },
    60_000,
  );
});

/* #2342 review round 3 item 4 — the subset (Retry) job's stage-2 loop used to
   discard `coverage` entirely: `clearFailedChapterId` fires unconditionally
   once Phase 0 (cast detection) succeeds for a chapter, BEFORE Phase 1
   attribution even runs, so a chapter whose Phase 1 attribution collapses
   AGAIN on this very retry came back looking "resolved" with nothing
   re-flagging it. That is exactly the promise the `attribution-collapse`
   remediation copy makes when it tells the user to press Retry — this round
   is what makes it a promise the job can break. */
describe('runSubsetAnalyzerJob — re-reports a coverage failure instead of silently clearing it (#2342 round 3 item 4)', () => {
  const GOOD_CHAPTER_BODY = 'This is a perfectly ordinary paragraph of narration with no dialogue at all.';

  function stage1Roster(): CharacterOutput[] {
    return [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        return { characters: stage1Roster() };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  /* The retry that STILL collapses — the exact shape item 4 is about. An
     EMPTY sentence list is the simplest reliable trigger for `noSentences`
     (→ `attribution-incomplete`), independent of any language's dialogue
     marker, so this test pins the general coverage re-report, not the
     RU-specific narrated-speech path (that path is covered separately by
     the C4 log-line describe block above). */
  function buildPhase1AnalyzerThatStillFails(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(): Promise<Stage2ChapterOutput> {
        return { sentences: [] };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-subset-coverage-reflag-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_subset_coverage_reflag_test',
        manuscriptId,
        title: 'Subset Coverage Reflag Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  it(
    'a chapter that STILL collapses on retry is re-flagged in failedChapterIds and chapter-failed, not silently cleared',
    async () => {
      const manuscriptId = `test-subset-coverage-reflag-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      const chapterHints: ChapterHint[] = [{ id: 1, title: 'Chapter One', body: GOOD_CHAPTER_BODY }];
      putManuscript({
        manuscriptId,
        format: 'plaintext',
        title: 'Subset Coverage Reflag Test Book',
        wordCount: 20,
        byteSize: 200,
        uploadedAt: new Date().toISOString(),
        sourceText: GOOD_CHAPTER_BODY,
        chapterHints,
        bookDir,
      });

      /* Pre-seed cache.stage1 so the subset route takes the "book already
         fully analysed" branch (stage1Existed === true), reaching Phase 1
         attribution directly instead of deferring to the main route — same
         setup as the sibling provenance-persistence subset test above.
         Pre-seed `failedChapterIds` too: this chapter is the one the user
         is retrying BECAUSE it previously failed. */
      await saveAnalysisCache(manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        chapters: {},
        stage1: { characters: stage1Roster(), chapters: [{ id: 1, title: 'Chapter One' }] },
        failedChapterIds: [1],
      });

      const selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1AnalyzerThatStillFails(), 'phase1-model');

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'subset',
        subsetChapterIds: [1],
        bookDir,
        engine: selection.engine,
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runSubsetAnalyzerJob(
          job,
          recordRef as never,
          selection,
          phase1Selection,
          recordRef.chapterHints,
          false,
        );

        // The SSE contract: a live subscriber sees the chapter re-fail.
        expect(job.replay.failedByChapterId.has(1)).toBe(true);
        expect(job.replay.failedByChapterId.get(1)!.code).toBe('attribution-incomplete');
        // The bug this pins: `failedChapterIds` on the PERSISTED cache must
        // still list chapter 1 — the whole defect was that Phase 0's
        // `clearFailedChapterId` call left it looking resolved regardless of
        // what Phase 1 did afterward.
        const persisted = await loadAnalysisCache(manuscriptId);
        expect(persisted.failedChapterIds).toContain(1);
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );

  it(
    'chapter-failed frames carry phase: cast for a Phase-0 failure, attribution for a coverage re-flag',
    async () => {
      async function runSubset(opts: {
        phase0: Analyzer;
        phase1: Analyzer;
        seedStage1: boolean;
      }): Promise<AnalysisJob> {
        const manuscriptId = `test-subset-frame-phase-${Date.now()}-${Math.random()}`;
        const bookDir = makeBookDir();
        const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
        process.env.STAGE2_COVERAGE_RETRIES = '0';
        seedStateJson(bookDir, manuscriptId);
        const chapterHints: ChapterHint[] = [{ id: 1, title: 'Chapter One', body: GOOD_CHAPTER_BODY }];
        putManuscript({
          manuscriptId,
          format: 'plaintext',
          title: 'Subset Coverage Reflag Test Book',
          wordCount: 20,
          byteSize: 200,
          uploadedAt: new Date().toISOString(),
          sourceText: GOOD_CHAPTER_BODY,
          chapterHints,
          bookDir,
        });
        await saveAnalysisCache(manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
          chapters: {},
          ...(opts.seedStage1
            ? { stage1: { characters: stage1Roster(), chapters: [{ id: 1, title: 'Chapter One' }] } }
            : {}),
          failedChapterIds: [1],
        });
        const selection = buildSelection(opts.phase0, 'phase0-model');
        const phase1Selection = buildSelection(opts.phase1, 'phase1-model');
        const job: AnalysisJob = {
          controller: new AbortController(),
          subscribers: new Set(),
          manuscriptId,
          kind: 'subset',
          subsetChapterIds: [1],
          bookDir,
          engine: selection.engine,
          replay: {
            logs: [],
            lastPhase: null,
            lastEta: null,
            lastCastUpdate: null,
            failedByChapterId: new Map(),
            lastSeriesPrior: null,
            warnings: new Map(),
          },
          lastDiskWriteAt: 0,
        } as unknown as AnalysisJob;
        try {
          const recordRef = getManuscript(manuscriptId);
          if (!recordRef) throw new Error('stub manuscript not found');
          /* The cast-failure run may end in a terminal error (no roster); the
             frames were already sent, which is all this test reads. */
          await runSubsetAnalyzerJob(
            job,
            recordRef as never,
            selection,
            phase1Selection,
            recordRef.chapterHints,
            false,
          ).catch(() => undefined);
          await settleDetachedWrites();
          return job;
        } finally {
          removeManuscript(manuscriptId);
          await clearAnalysisCache(manuscriptId);
          rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
          else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
        }
      }

      const castFailing: Analyzer = {
        ...buildPhase0Analyzer(),
        runStage1Chapter: () => Promise.reject(new Error('cast detection down')),
      };
      const castJob = await runSubset({
        phase0: castFailing,
        phase1: buildPhase1AnalyzerThatStillFails(),
        seedStage1: false,
      });
      expect(castJob.replay.failedByChapterId.has(1), 'no chapter-failed frame was sent').toBe(true);
      expect(castJob.replay.failedByChapterId.get(1)?.phase).toBe('cast');

      const attributionJob = await runSubset({
        phase0: buildPhase0Analyzer(),
        phase1: buildPhase1AnalyzerThatStillFails(),
        seedStage1: true,
      });
      expect(attributionJob.replay.failedByChapterId.get(1)?.code).toBe('attribution-incomplete');
      expect(attributionJob.replay.failedByChapterId.get(1)?.phase).toBe('attribution');
    },
    60_000,
  );
});

describe('runMainAnalyzerJob — chapter-failed frames carry phase (plan 287 T1)', () => {
  const BODY = 'This is a perfectly ordinary paragraph of narration with no dialogue at all.';
  const roster = (): CharacterOutput[] => [
    { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
  ];
  const unused = () => Promise.reject(new Error('not used'));

  function analyzer(over: Partial<Analyzer>): Analyzer {
    return {
      runStage1: unused,
      runStage1Chapter: async (): Promise<Stage1ChapterOutput> => ({ characters: roster() }),
      runStage2Chapter: async (): Promise<Stage2ChapterOutput> => ({ sentences: [] }),
      runEmotionChapter: unused,
      runScriptReviewChapter: unused,
      runStage3Chapter: unused,
      runAttributionEscalation: unused,
      ...over,
    };
  }

  async function runMain(over: Partial<Analyzer>): Promise<AnalysisJob> {
    const manuscriptId = `test-main-frame-phase-${Date.now()}-${Math.random()}`;
    const bookDir = mkdtempSync(join(tmpdir(), 'audiobook-main-frame-phase-test-'));
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_main_frame_phase_test',
        manuscriptId,
        title: 'Main Frame Phase Test Book',
        language: 'en',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Main Frame Phase Test Book',
      wordCount: 20,
      byteSize: 200,
      uploadedAt: new Date().toISOString(),
      sourceText: BODY,
      chapterHints: [{ id: 1, title: 'Chapter One', body: BODY }],
      bookDir,
    });
    const selection: AnalyzerSelection = {
      analyzer: analyzer(over),
      engine: 'gemini',
      model: 'm',
      fallbackModel: null, fallbackEngine: null,
    };
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = selection;
    const job = {
      controller: new AbortController(),
      subscribers: new Set(),
      manuscriptId,
      kind: 'main',
      bookDir,
      engine: 'gemini',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
      lastDiskWriteAt: 0,
    } as unknown as AnalysisJob;
    try {
      const recordRef = getManuscript(manuscriptId);
      if (!recordRef) throw new Error('stub manuscript not found');
      /* A cast-failure run may end in a terminal error (no roster); the frames
         were already sent, which is all this test reads. */
      await runMainAnalyzerJob(job, recordRef as never, selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      }).catch(() => undefined);
      await settleDetachedWrites();
      return job;
    } finally {
      delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
      else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
    }
  }

  it(
    'main route: a Phase-0 failure sends chapter-failed with phase cast',
    async () => {
      const job = await runMain({
        runStage1Chapter: () => Promise.reject(new Error('cast detection down')),
      });
      expect(job.replay.failedByChapterId.has(1), 'no chapter-failed frame was sent').toBe(true);
      expect(job.replay.failedByChapterId.get(1)?.phase).toBe('cast');
    },
    60_000,
  );

  it(
    'main route: a coverage re-flag sends chapter-failed with phase attribution',
    async () => {
      const job = await runMain({});
      expect(job.replay.failedByChapterId.get(1)?.code).toBe('attribution-incomplete');
      expect(job.replay.failedByChapterId.get(1)?.phase).toBe('attribution');
    },
    60_000,
  );
});

/* #5145 — the model's one-chapter re-analysis returned five long sentences for a
   38-character chapter that appear nowhere in the manuscript, and they were saved
   as that chapter's sentences. A take whose text is not the chapter's own is now
   not saved: the chapter's earlier sentences stay exactly as they were, and the
   chapter is reported failed with `attribution-ungrounded`. Both jobs, each with a
   paired control that a grounded take of the same chapter IS saved. */
describe('both analysis jobs — a take that is not the chapter’s own text is not saved (#5145)', () => {
  const TINY_BODY = 'Archipelago Wilderness Constantinople.';
  const PRIOR_TEXT = 'The earlier analysis kept this sentence of the chapter safely on disk.';
  const INVENTED_TAKE = [
    'The merchant ships of the northern fleet departed under a pale and silent moon.',
    'Seven bells rang across the water as the captain read the sealed orders aloud.',
    'No survivor was ever found, though the search continued through the whole winter.',
    'The admiralty recorded the loss in a ledger that was later burned in a fire.',
    'Years afterwards a single lantern washed ashore with the ship name still legible.',
  ];
  const unused = () => Promise.reject(new Error('not used'));
  const roster = (): CharacterOutput[] => [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }];
  const sentencesOf = (texts: string[]): SentenceOutput[] =>
    texts.map((text, i) => ({ id: i + 1, chapterId: 1, text, characterId: 'narrator', confidence: 1 }) as SentenceOutput);

  function analyzer(takeTexts: string[]): Analyzer {
    return {
      runStage1: unused,
      runStage1Chapter: async (): Promise<Stage1ChapterOutput> => ({ characters: roster() }),
      runStage2Chapter: async (): Promise<Stage2ChapterOutput> => ({ sentences: sentencesOf(takeTexts) }),
      runEmotionChapter: unused,
      runScriptReviewChapter: unused,
      runStage3Chapter: unused,
      runAttributionEscalation: unused,
    };
  }

  function makeJob(manuscriptId: string, bookDir: string, kind: 'main' | 'subset'): AnalysisJob {
    return {
      controller: new AbortController(),
      subscribers: new Set(),
      manuscriptId,
      kind,
      ...(kind === 'subset' ? { subsetChapterIds: [1] } : {}),
      bookDir,
      engine: 'gemini',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
      lastDiskWriteAt: 0,
    } as unknown as AnalysisJob;
  }

  /* A book with one tiny chapter that already has a saved analysis: the prior sentence in
     the cache's chapter take AND in manuscript-edits.json, as after a successful run. */
  async function seed(kind: 'main' | 'subset', pendingTake = false, editsFile?: string): Promise<{
    manuscriptId: string;
    bookDir: string;
    priorEdits: string;
  }> {
    const manuscriptId = `test-ungrounded-${kind}-${Date.now()}-${Math.random()}`;
    const bookDir = mkdtempSync(join(tmpdir(), 'audiobook-ungrounded-test-'));
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_ungrounded_test',
        manuscriptId,
        title: 'Ungrounded Test Book',
        language: 'en',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    const priorEdits = editsFile ?? JSON.stringify({ sentences: sentencesOf([PRIOR_TEXT]) });
    writeFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), priorEdits);
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Ungrounded Test Book',
      wordCount: 3,
      byteSize: 38,
      uploadedAt: new Date().toISOString(),
      sourceText: TINY_BODY,
      chapterHints: [{ id: 1, title: 'Chapter One', body: TINY_BODY }],
      bookDir,
    });
    await saveAnalysisCache(manuscriptId, {
      version: 2,
      stage1: { characters: roster(), chapters: [{ id: 1, title: 'Chapter One' }] },
      /* The main job (a resumed run) attributes a chapter the cache holds no take of, so the
         prior sentences it must not overwrite are the book's saved edits. The subset job
         re-analyses a chapter that has a take. */
      chapters: kind === 'subset' || pendingTake ? { 1: sentencesOf([PRIOR_TEXT]) } : {},
      /* An ordinary pending take (not a restructure reset): the main run re-attributes it. */
      ...(pendingTake ? { pendingAttributionChapterIds: [1] } : {}),
    });
    return { manuscriptId, bookDir, priorEdits };
  }

  async function run(kind: 'main' | 'subset', takeTexts: string[], pendingTake = false, editsFile?: string) {
    const { manuscriptId, bookDir, priorEdits } = await seed(kind, pendingTake, editsFile);
    const originalRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const selection: AnalyzerSelection = {
      analyzer: analyzer(takeTexts),
      engine: 'gemini',
      model: 'm',
      fallbackModel: null,
      fallbackEngine: null,
    };
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = selection;
    const job = makeJob(manuscriptId, bookDir, kind);
    const events: Array<{ kind: string; code?: string; message?: string; remediation?: string }> = [];
    job.subscribers.add({
      send: (payload: unknown) => {
        events.push(payload as (typeof events)[number]);
      },
      res: { end: () => {} } as unknown as import('express').Response,
      keepAlive: setTimeout(() => {}, 0),
    });
    try {
      const recordRef = getManuscript(manuscriptId);
      if (!recordRef) throw new Error('stub manuscript not found');
      if (kind === 'subset') {
        await runSubsetAnalyzerJob(job, recordRef as never, selection, selection, recordRef.chapterHints, false).catch(
          () => undefined,
        );
      } else {
        await runMainAnalyzerJob(job, recordRef as never, selection, {
          requestedFresh: false,
          allowStage1Shrink: true,
          requestedModel: undefined,
        }).catch(() => undefined);
      }
      await settleDetachedWrites();
      const cache = await loadAnalysisCache(manuscriptId);
      const editsPath = manuscriptEditsJsonPath(bookDir);
      return {
        job,
        events,
        cacheChapter1: cache.chapters?.[1]?.map((s) => s.text),
        edits: existsSync(editsPath) ? readFileSync(editsPath, 'utf8') : null,
        priorEdits,
      };
    } finally {
      delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (originalRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
      else process.env.STAGE2_COVERAGE_RETRIES = originalRetries;
    }
  }

  for (const kind of ['subset', 'main'] as const) {
    it(
      kind === 'subset'
        ? 'subset job: an invented take on a tiny chapter is not saved, the earlier sentences stay, the chapter is reported failed'
        : 'main job: an invented take on a tiny chapter is not saved, nothing of it is kept, the chapter is reported failed',
      async () => {
        const r = await run(kind, INVENTED_TAKE);
        const failed = r.job.replay.failedByChapterId.get(1);
        expect(failed?.code).toBe('attribution-ungrounded');
        expect(failed?.phase).toBe('attribution');
        expect(r.cacheChapter1).toEqual(kind === 'subset' ? [PRIOR_TEXT] : undefined);
        /* #5197 — both runs now finish and rewrite the edits file: the chapter's saved
           sentences are carried through (the failure copy says nothing was changed),
           and nothing of the invented take is added. */
        expect(r.edits).toContain(PRIOR_TEXT);
        if (kind === 'main') {
          const texts = (JSON.parse(r.edits ?? '{}').sentences as Array<{ text: string }>).map((s) => s.text);
          expect(texts).toEqual([PRIOR_TEXT]);
        }
        for (const invented of INVENTED_TAKE) expect(r.edits).not.toContain(invented);
      },
      60_000,
    );

    if (kind === 'main') {
      it(
        "main job: a pending take whose re-attribution is invented keeps the chapter's saved sentences (#5197)",
        async () => {
          const r = await run('main', INVENTED_TAKE, true);
          expect(r.job.replay.failedByChapterId.get(1)?.code).toBe('attribution-ungrounded');
          const texts = (JSON.parse(r.edits ?? '{}').sentences as Array<{ text: string }>).map((s) => s.text);
          expect(texts).toEqual([PRIOR_TEXT]);
        },
        60_000,
      );
    }

    it(
      `${kind} job: the run ends with a result, not an error (#5197)`,
      async () => {
        const r = await run(kind, INVENTED_TAKE);
        expect(r.events.some((e) => e.kind === 'result')).toBe(true);
        expect(r.events.some((e) => e.kind === 'error')).toBe(false);
      },
      60_000,
    );

    for (const [label, flag, count] of [
      ['one unreadable edits read', '__analysis_test_edits_unreadable', 1],
      ['one thrown state.json read', '__analysis_test_state_read_throws', 1],
    ] as const) {
      it(
        `${kind} job: ${label} at run start refuses the run and leaves manuscript-edits.json unchanged (#5197)`,
        async () => {
          (globalThis as Record<string, unknown>)[flag] = count;
          try {
            const r = await run(kind, INVENTED_TAKE);
            const errors = r.events.filter((e) => e.kind === 'error');
            expect(errors).toHaveLength(1);
            expect(errors[0].code).toBe('saved-edits-unreadable');
            expect(errors[0].message).toBe(FAILURE_REMEDIATIONS['saved-edits-unreadable'].userMessage);
            expect(r.events.some((e) => e.kind === 'result')).toBe(false);
            expect(r.edits).toBe(r.priorEdits);
          } finally {
            delete (globalThis as Record<string, unknown>)[flag];
          }
        },
        60_000,
      );
    }

    /* #6933 — the overlay takes the value the run read at its start. A second read could miss a file the
       first one saw, so a fault armed on one finds nothing to hit and the run keeps the saved sentences. */
    for (const [label, flag] of [
      ['the overlay copy', '__analysis_test_overlay_edits_read_throws'],
      ['the overlay rebuild', '__analysis_test_overlay_second_read_throws'],
    ] as const) {
      it(
        `${kind} job: ${label} makes no read of manuscript-edits.json of its own (#6933)`,
        async () => {
          (globalThis as Record<string, unknown>)[flag] = 1;
          try {
            const r = await run(kind, INVENTED_TAKE);
            expect((globalThis as Record<string, unknown>)[flag]).toBe(1);
            expect(r.events.some((e) => e.kind === 'error')).toBe(false);
            expect(r.events.some((e) => e.kind === 'result')).toBe(true);
            expect(r.edits).toContain(PRIOR_TEXT);
          } finally {
            delete (globalThis as Record<string, unknown>)[flag];
          }
        },
        60_000,
      );
    }

    /* #5197 pass 5 — only a fault a retry can clear is "saved edits unreadable, try again": a
       permanent fs fault (a full or read-only disk, a permission refusal) or a non-fs error is
       rethrown so the classifier curates it, and never promises a retry. Either way the run is
       refused and the saved edits are untouched. */
    const g5197 = globalThis as Record<string, unknown>;
    const faultCases = [
      ['EBUSY on the overlay write', '__analysis_test_overlay_write_throws', { count: 1, code: 'EBUSY' }, 'saved-edits-unreadable'],
      ['ENOSPC on the overlay write', '__analysis_test_overlay_write_throws', { count: 1, code: 'ENOSPC' }, 'disk-full'],
      ['EACCES on the overlay write', '__analysis_test_overlay_write_throws', { count: 1, code: 'EACCES' }, 'permanent'],
      ['EROFS on the overlay write', '__analysis_test_overlay_write_throws', { count: 1, code: 'EROFS' }, 'permanent'],
      ['a non-fs error on the overlay write', '__analysis_test_overlay_write_throws', { count: 1, code: '' }, 'other'],
      ['EBUSY on the state.json read', '__analysis_test_state_read_throws', 1, 'saved-edits-unreadable'],
      ['EACCES on the state.json read', '__analysis_test_state_read_throws', 1, 'permanent', 'EACCES'],
      ['ENOSPC on the state.json read', '__analysis_test_state_read_throws', 1, 'disk-full', 'ENOSPC'],
    ] as const;
    for (const [label, flag, value, expected, readCode] of faultCases as ReadonlyArray<
      readonly [string, string, unknown, string, string?]
    >) {
      it(
        `${kind} job: ${label} refuses the run with ${expected === 'saved-edits-unreadable' ? 'the retry copy' : 'its own curated copy, no retry promise'} (#5197)`,
        async () => {
          g5197[flag] = value;
          if (readCode) g5197.__analysis_test_state_read_code = readCode;
          try {
            const r = await run(kind, INVENTED_TAKE);
            const errors = r.events.filter((e) => e.kind === 'error');
            expect(errors).toHaveLength(1);
            expect(r.events.some((e) => e.kind === 'result')).toBe(false);
            expect(r.edits).toBe(r.priorEdits);
            if (expected === 'saved-edits-unreadable') {
              expect(errors[0].code).toBe('saved-edits-unreadable');
              return;
            }
            expect(errors[0].code).not.toBe('saved-edits-unreadable');
            expect(String(errors[0].message)).not.toMatch(/try again/i);
            if (expected === 'disk-full') {
              expect(errors[0].code).toBe('disk-full');
              /* #5438 -- the analysis copy, not generation's "chapter audio ... retry the chapter". */
              expect(errors[0].message).toBe(ANALYSIS_DISK_FULL_MESSAGE);
              expect(errors[0].remediation).toBe(ANALYSIS_DISK_FULL_REMEDIATION);
            }
            if (expected === 'permanent') {
              expect(String(errors[0].message)).toContain(FS_PERMANENT_FAILURE_REQUEST_ERROR);
              /* #5438 -- a permanent fault's "What to do" is the analysis's permanent
                 remediation, never `unknown`'s "Click Retry on this chapter". */
              expect(errors[0].remediation).toBe(ANALYSIS_PERMANENT_FS_REMEDIATION);
              expect(String(errors[0].remediation)).not.toMatch(/retry on this chapter/i);
            }
          } finally {
            delete g5197[flag];
            delete g5197.__analysis_test_state_read_code;
          }
        },
        60_000,
      );
    }

    /* #5437 — a `null` entry in the saved edits' sentences no longer ends the run with a raw
       TypeError ("Cannot read properties of null (reading 'chapterId')"): the file reads as
       carrying the sentences it has, and the run goes on to its normal ending. */
    for (const [label, editsFile] of [
      ['saved edits whose only entry is null do not refuse the run', JSON.stringify({ sentences: [null] })],
      [
        'a null entry beside a real saved sentence does not refuse the run',
        JSON.stringify({ sentences: [null, ...sentencesOf([PRIOR_TEXT])] }),
      ],
      /* An entry with no numeric `chapterId` is no sentence to the overlay, so its `no-edits` is not a
         failed read: the run is not refused with "Try again" (a retry would never clear it). */
      ['saved edits whose only entry is {} do not refuse the run', JSON.stringify({ sentences: [{}] })],
      ['saved edits whose only entry is [] do not refuse the run', JSON.stringify({ sentences: [[]] })],
      [
        'saved edits whose only entry has a string chapterId do not refuse the run',
        JSON.stringify({ sentences: [{ chapterId: '1', text: 'x' }] }),
      ],
    ] as const) {
      it(
        `${kind} job: ${label} (#5437)`,
        async () => {
          const r = await run(kind, [TINY_BODY], false, editsFile);
          const errors = r.events.filter((e) => e.kind === 'error');
          expect(errors.map((e) => e.message)).toEqual([]);
          expect(r.events.some((e) => e.kind === 'error')).toBe(false);
          expect(r.events.some((e) => e.kind === 'result')).toBe(true);
          expect(r.cacheChapter1).toEqual([TINY_BODY]);
          const saved = JSON.parse(r.edits ?? '{}').sentences as unknown[];
          expect(saved.every((s) => typeof s === 'object' && s !== null)).toBe(true);
        },
        60_000,
      );
    }

    it(
      `${kind} job (control): a take that is the chapter's own text is saved`,
      async () => {
        const r = await run(kind, [TINY_BODY]);
        expect(r.job.replay.failedByChapterId.size).toBe(0);
        expect(r.cacheChapter1).toEqual([TINY_BODY]);
        expect(r.edits).toContain(TINY_BODY);
        expect(r.edits).not.toContain(PRIOR_TEXT);
      },
      60_000,
    );
  }
});

describe('runMainAnalyzerJob — cast id history end-to-end guard (#2040 Task 8)', () => {
  /* Plan 291 (#4031): Site 1 below no longer exists - the plan joins fresh rows
     onto prior ids at Phase 0b, so no fresh-side dedup ever rewrites a prior id.
     The tests now pin the plan's join retirement in its place (see each test).

     This is the test that would have caught all three rounds of "green but
     inert": a unit test on a pure function proves it RETURNS a retirement
     list; it proves nothing about whether that list ever reaches
     cast-id-history.json in production. Here we drive the REAL route
     (runMainAnalyzerJob) against a real bookDir with real file I/O — no
     mocked cast-id-history — pre-seed the history with an entry from an
     EARLIER run, and assert after a full analysis that the pre-existing
     entry survived AND two NEW entries were recorded, one per §4.4 site:

     - Site 1 (`applyRewriteToPriorCast`): the prior cast carries a voiced row
       under id `anton-x`. THIS run's own fresh roster introduces two
       same-name rows across chapters (`anton-x` in chapter 1, `anton-a` in
       chapters 2-3, both "Anton Prime" — mirroring the analyzer's documented
       non-determinism) that `dedupeRosterByName`'s Tier-1 collapses to
       the lowest member id (anton-a), producing a real `dd.rewrites` hit. Because the
       prior row's id is a REWRITE KEY (not just a same-run collision that
       never touches the prior cast), `applyRewriteToPriorCast` remaps it —
       exercising the same-run-collision path a unit test can't reach without
       synthesising the rewrite table by hand.
     - Site 2 (`dedupePriorCastByName`): the prior cast ALSO carries two rows
       sharing the (unrelated) name "Legacy Duplicate" — collapsed before the
       chapter loop even starts.

     Fold round 1 review finding: the original version of this guard only
     exercised the (correctly non-recording, per item 4) interim-write path —
     it went red for the wrong reason once that path stopped recording.
     Rewritten to pin the sites §4.4 actually lists. Round-1 fix item 5.

     Coverage note: does not cover the subset route or `performCastMerge`
     (call site 5) — those remain unit-pinned above / in cast-merge.test.ts. */
  const CHAPTER_BODY = '“Are you sure this will work,” Anton asked.\n\nOlga nodded and looked away.';

  /* Chapter 1 introduces 'anton-x'; chapters 2-3 introduce 'anton-a' — same
     name, different id, exactly the drift dedupeRosterByName's Tier-1
     collapses. mergeRosterChapter merges by id, so both survive as distinct
     rows in the whole-book roster dedupAndPrepare receives. Combined lines
     (1 + 2 = 3) clear foldMinorCast's MIN_LINES_DEFAULT so the merged
     survivor isn't folded into the unknown-male bucket before this reaches
     the merge. */
  function stage1RosterForChapter(chapterId: number): CharacterOutput[] {
    const antonId = chapterId === 1 ? 'anton-x' : 'anton-a';
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: antonId,
        name: 'Anton Prime',
        role: 'lead',
        color: '#111111',
        gender: 'male',
        evidence: [{ quote: 'Anton asked' }],
      },
    ];
  }

  function mockAttributionSentencesForChapter(chapterId: number): SentenceOutput[] {
    const antonId = chapterId === 1 ? 'anton-x' : 'anton-a';
    return [
      {
        id: chapterId * 100 + 1,
        chapterId,
        characterId: antonId,
        confidence: 0.9,
        text: 'Are you sure this will work',
      },
    ];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(_manuscriptId: string, chapterId: number): Promise<Stage1ChapterOutput> {
        return { characters: stage1RosterForChapter(chapterId) };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return { sentences: mockAttributionSentencesForChapter(chapterId) };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function setPhase1Selection(sel: AnalyzerSelection): void {
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = sel;
  }
  function clearPhase1Selection(): void {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  }

  afterEach(() => {
    clearPhase1Selection();
  });

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-cast-id-history-e2e-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_cast_id_history_e2e_test',
        manuscriptId,
        title: 'Cast Id History E2E Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
          { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
          { id: 3, title: 'Chapter Three', slug: '03-chapter-three' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  function registerManuscript(manuscriptId: string, bookDir: string): ChapterHint[] {
    // Anton needs >= MIN_LINES_DEFAULT (3) attributed lines or foldMinorCast
    // folds him into the unknown-male bucket before this test's id-drift
    // scenario ever reaches the merge — 3 chapters, 1 anton-fresh line each.
    const chapterHints: ChapterHint[] = [
      { id: 1, title: 'Chapter One', body: CHAPTER_BODY },
      { id: 2, title: 'Chapter Two', body: CHAPTER_BODY },
      { id: 3, title: 'Chapter Three', body: CHAPTER_BODY },
    ];
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Cast Id History E2E Test Book',
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
    return chapterHints;
  }

  it(
    'a full analysis over a book whose history already has an entry: that entry survives AND the heal and the join each record a new one',
    async () => {
      const manuscriptId = `test-cast-id-history-e2e-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      registerManuscript(manuscriptId, bookDir);

      /* Pre-existing history entry from an EARLIER run/repair, unrelated to
         anything this run touches. Must still be there after the run. */
      await retireCharacterId(bookDir, 'old-eliza', 'eliza');

      /* Plan 291 (#4031) re-derivation. Site 1 (`applyRewriteToPriorCast`
         retiring a PRIOR id because the fresh-side dedup collapsed it) is gone by
         construction: the plan joins both fresh rows (`anton-x` by id, `anton-a`
         by name, rule 6) onto the prior row, which keeps its id. What this pins
         now: the pre-existing entry survives, site 2 (the run-start heal) records
         its own entry, and the join records `anton-a -> anton-x` (tagged
         `analyzer`) while the prior id is never retired. The prior row is named
         "Anton Prime" so `anton-a` joins by name (it was "Anton Legacy Voice",
         to keep the old name fallback away from site 1; under the plan that name
         left `anton-a` a separate `new` row whose "Anton asked" lines escalate).

         The original notes, kept for the heal half:
         - 'anton-x': voiced, id matches a key THIS run's own fresh-roster
           dedup (dedupeRosterByName Tier-1) will rewrite — site 1
           (applyRewriteToPriorCast). Its NAME ("Anton Legacy Voice")
           deliberately does NOT match the fresh roster's "Anton Prime"
           (round-2 review fix): if it did,
           `mergeAnalysisResultWithExistingCast`'s own same-name fallback
           (§4.4 site 3, merge-analysis-cast.ts:148-186) could independently
           produce an identical `anton-x -> <canonical>` entry even if
           `applyRewriteToPriorCast`'s retirement bookkeeping were broken —
           masking a regression there. Diverging the names means the ONLY
           way this row's id can be overlaid/retired is via the id-space
           rewrite table (`composeRewrites(dd.rewrites, folded.rewrites)`),
           which is exactly what site 1 is.
         - 'dup-a' / 'dup-b': two prior rows sharing an (unrelated) name —
           site 2 (dedupePriorCastByName), collapsed before the chapter loop
           even starts, independent of anything the analyzer detects. This
           half is already exclusive: "Legacy Duplicate" never appears in
           the fresh roster, so nothing else in the final merge can produce
           `dup-b -> dup-a`. */
      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            {
              id: 'anton-x',
              name: 'Anton Prime',
              voiceUuid: 'U-anton',
              ttsEngine: 'qwen',
              overrideTtsVoices: { qwen: { name: 'qwen-U-anton' } },
            },
            {
              id: 'dup-a',
              name: 'Legacy Duplicate',
              voiceState: 'locked',
              voiceUuid: 'U-dup-a',
            },
            {
              id: 'dup-b',
              name: 'Legacy Duplicate',
              voiceState: 'generated',
            },
            // #2110 — 'eliza' must be genuinely LIVE after this run for the
            // 'old-eliza' -> 'eliza' assertion below to prove what it claims
            // (an entry with a live target surviving untouched); voiced so
            // the carry-forward loop rescues her even though the fresh
            // roster never mentions her this run.
            { id: 'eliza', name: 'Eliza', voiceState: 'reused' },
          ],
        }),
      );

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: false,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        // Both fresh rows joined the prior row, which keeps its id, its voice and
        // every line (#4031; the dedup used to collapse them onto `anton-a` and
        // retire the prior `anton-x`).
        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as { characters: Array<{ id: string; name: string; voiceUuid?: string; lines?: number }> };
        const antonRows = castAfter.characters.filter((c) => c.name === 'Anton Prime');
        expect(antonRows.map((c) => c.id)).toEqual(['anton-x']);
        expect(antonRows[0].voiceUuid).toBe('U-anton');
        expect(antonRows[0].lines).toBe(3);
        expect(castAfter.characters.map((c) => c.id)).not.toContain('anton-a');

        const history = await loadCastIdHistory(bookDir);
        // The pre-existing entry from before this run survived the run.
        expect(history.supersededBy).toHaveProperty('old-eliza', 'eliza');
        // The join's retirement: the raw id the analyzer used for chapters 2-3
        // resolves to the prior row, tagged `analyzer` (not a T1 identity rule).
        expect(history.supersededBy).toHaveProperty('anton-a', 'anton-x');
        expect(history.supersededByKind).toHaveProperty('anton-a', 'analyzer');
        // ...and the prior id itself was never retired.
        expect(history.supersededBy).not.toHaveProperty('anton-x');
        // Site 2 (dedupePriorCastByName): the two "Legacy Duplicate" prior
        // rows collapse, keeping the stronger voiceState's own id.
        expect(history.supersededBy).toHaveProperty('dup-b', 'dup-a');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );

  it(
    'a throwing history write never blocks the authoritative cast.json persist (round 1 fix item 1)',
    async () => {
      /* cast-id-history.json's PATH is occupied by a directory, so every
         retireCharacterId() call's writeJsonAtomic (rename onto an existing
         path) throws EPERM/EEXIST-shaped for real — no mocking. Same fixture
         as the sibling test above (guarantees BOTH §4.4 sites this run
         touches actually attempt a write and throw), so the only variable
         is whether that throw reaches the caller. */
      const manuscriptId = `test-cast-id-history-throw-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      registerManuscript(manuscriptId, bookDir);

      mkdirSync(castIdHistoryPath(bookDir), { recursive: true });

      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            {
              id: 'anton-x',
              name: 'Anton Prime',
              voiceUuid: 'U-anton',
              ttsEngine: 'qwen',
              overrideTtsVoices: { qwen: { name: 'qwen-U-anton' } },
            },
            { id: 'dup-a', name: 'Legacy Duplicate', voiceState: 'locked', voiceUuid: 'U-dup-a' },
            { id: 'dup-b', name: 'Legacy Duplicate', voiceState: 'generated' },
          ],
        }),
      );

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        // Must not reject — a throwing history write is caught and warned,
        // never propagated.
        await expect(
          runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
            requestedFresh: false,
            allowStage1Shrink: true,
            requestedModel: undefined,
          }),
        ).resolves.toBeUndefined();

        // The authoritative cast.json write happened DESPITE every retirement
        // write throwing — this is the actual property under test.
        //
        // NOT a sufficient check on its own (pre-plan-291 rationale: plan 291
        // deleted the per-chapter write and `buildInterimCast`, but the Phase 0b
        // snapshot still writes placeholder counts): the PER-CHAPTER interim write
        // (buildInterimCast -> previewFoldForLiveView -> dedupeRosterByName)
        // ALSO Tier-1-collapsed anton-x/anton-a under a `lines: 0` PLACEHOLDER
        // — so an id-only assertion would pass even if the AUTHORITATIVE
        // final write were skipped entirely by the outer persistErr catch
        // (confirmed by direct experiment: this exact assertion shape passed
        // against the unfixed code, for the wrong reason). The final write is
        // the only one that stamps REAL Phase-1 line counts, so assert on
        // `lines` to actually distinguish "interim placeholder" from
        // "authoritative write completed".
        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as { characters: Array<{ id: string; name: string; lines?: number }> };
        const idsAfter = castAfter.characters.map((c) => c.id);
        // Plan 291 (#4031): both fresh rows join the prior `anton-x`, which keeps
        // its id (the dedup used to retire it onto `anton-a`); the heal still
        // collapses `dup-b`.
        expect(idsAfter).toContain('anton-x');
        expect(idsAfter).not.toContain('anton-a');
        expect(idsAfter).not.toContain('dup-b');
        const antonPrime = castAfter.characters.find((c) => c.name === 'Anton Prime');
        expect(antonPrime?.id).toBe('anton-x');
        // 1 attributed line per chapter x 3 chapters — real Phase-1 output,
        // not the interim write's `lines: 0` placeholder.
        expect(antonPrime!.lines).toBe(3);

        // The history path is still a directory — the throwing writes never
        // got far enough to corrupt anything there either.
        expect(existsSync(castIdHistoryPath(bookDir))).toBe(true);
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );

  it(
    'site 4 (#2040 Task 10 round 3): the convergence-skip records nothing, even though Site 1 records its own entry for the same fresh survivor',
    async () => {
      /* Plan 291 (#4031): `remapFreshToPriorIds` and Site 1 are deleted; the
         note below is the pre-plan-291 rationale, and the re-derived assertions
         are annotated where they run.

         Same roster/attribution shape as the sibling tests above (anton-x
         ch1 / anton-a ch2-3, both "Anton Prime" — Tier-1-deduped to a fresh
         canonical id), but the prior 'anton-x' row's NAME matches "Anton
         Prime" (unlike the FIRST sibling test above, which deliberately
         diverges the name so Site 3/Task 10's name-matcher never even
         attempts the pair) and the history path is a real file, not a
         corrupted directory (unlike the SECOND sibling test, whose every
         write throws and so proves nothing about what got recorded). This
         is the one fixture where remapFreshToPriorIds actually attempts the
         anton-x/CANON pair, finds it already converged via the cumulative
         table Site 1 also consumes, and must record NOTHING for it — a
         spurious entry here would be the same-run-reversal shape
         `retireCharacterId`'s inversion branch (cast-id-history.ts:65-77)
         exists to clean up after, not a case that should arise in the
         first place. */
      const manuscriptId = `test-cast-id-history-e2e-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      registerManuscript(manuscriptId, bookDir);

      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            {
              id: 'anton-x',
              name: 'Anton Prime',
              voiceUuid: 'U-anton',
              ttsEngine: 'qwen',
              overrideTtsVoices: { qwen: { name: 'qwen-U-anton' } },
            },
          ],
        }),
      );

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: false,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as { characters: Array<{ id: string; name: string }> };
        const antonPrime = castAfter.characters.find((c) => c.name === 'Anton Prime');
        expect(antonPrime).toBeDefined();
        const antonPrimeId = antonPrime!.id;
        // Plan 291 (#4031, rule 6): both fresh rows join the prior row by id and
        // by name, so the prior id is kept (the dedup survivor used to replace
        // it, and this asserted the remap skipped rather than reversing that).
        expect(antonPrimeId).toBe('anton-x');
        expect(castAfter.characters.filter((c) => c.name === 'Anton Prime')).toHaveLength(1);

        const history = await loadCastIdHistory(bookDir);
        // The join's retirement - the fresh `anton-a` resolves to the prior row,
        // tagged `analyzer` - is the only entry for this pair (Site 1 recorded
        // `anton-x -> <fresh survivor>` before).
        expect(history.supersededBy).toEqual({ 'anton-a': 'anton-x' });
        expect(history.supersededByKind).toEqual({ 'anton-a': 'analyzer' });
        // #2040 Task 14 review item 4: this assertion no longer isolates the
        // "Task 10's remap recorded nothing" claim it was written for —
        // dropSupersededIdsReclaimedByLiveCast (Task 14) now guarantees a
        // LIVE id (antonPrimeId IS the surviving row actually in cast.json)
        // can never remain a history KEY after this write, regardless of
        // whether the remap ever wrote the reversed entry. It would pass
        // even if that bug came back. The real proof the bug isn't back is
        // the sibling assertion one line up (Site 1's forward entry).
        // Left in place (not deleted) as a secondary check.
        expect(history.supersededBy).not.toHaveProperty(antonPrimeId);
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
});

describe('runMainAnalyzerJob — #2584/#2570 an established ASCII id survives a same-run duplicate (PR #2640 pass-3 review, N7)', () => {
  /* Plan 291 (#4031) deleted `stripEstablishedAsciiRewrites`: the established
     prior row now joins by id/name in `matchFreshToPrior`, so nothing retires
     it. This route-level regression stays, and its assertions are unchanged.

     N7 — the 4 real `stripEstablishedAsciiRewrites` call sites in
     analysis.ts (main route x2, subset route x2) were not covered by a test that
     drives the actual route/orchestration code: reverting all 4 sites to
     the bare `composeRewrites(...)` call (no strip) still left the full
     server suite green. This test drives the REAL runMainAnalyzerJob against
     a real bookDir with real file I/O — no mocked dedup/remap — reproducing
     the exact real-box shape (`docs/testing` / PR #2640 review): the
     analyzer's own non-determinism mints THREE fresh candidate rows across
     three chapters for one character ("Одуван" as `oduvan`, `owdovan`,
     `a_oduvan`), which dedupeRosterByName's Tier-1 exact-name pass collapses
     to `a_oduvan` as its own internal survivor — coincidentally colliding with
     the established prior cast row's stable ASCII id `oduvan`. Without the
     strip at both main-route sites (5615 `cumulativeForRemap` / 5804
     `cumulative`), the established `oduvan` row is wrongly retired in favour
     of the non-canonical `a_oduvan` survivor.

     #4031: the dedup survivor is now the LOWEST member id, so the original
     Cyrillic third id (which sorts after `oduvan`) no longer reproduces the
     collision — `oduvan` would simply win. The third id is `a_oduvan`
     (non-kebab, sorts below `oduvan`), which keeps the #2584 shape: a
     non-ASCII-kebab survivor beating the established kebab id. */
  const CHAPTER_BODY = '“Are you sure this will work,” Одуван asked.\n\nOlga nodded and looked away.';

  // Chapter 1 introduces 'oduvan', chapter 2 'owdovan', chapter 3 'a_oduvan' —
  // all named "Одуван". mergeRosterChapter merges by id, so all three
  // survive as distinct rows in the whole-book roster dedupAndPrepare
  // receives, exactly the same-run duplication dedupeRosterByName's Tier-1
  // collapses onto one of its own choosing.
  function stage1RosterForChapter(chapterId: number): CharacterOutput[] {
    const oduvanId = chapterId === 1 ? 'oduvan' : chapterId === 2 ? 'owdovan' : 'a_oduvan';
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: oduvanId,
        name: 'Одуван',
        role: 'lead',
        color: '#111111',
        gender: 'male',
        evidence: [{ quote: 'Одуван asked' }],
      },
    ];
  }

  function mockAttributionSentencesForChapter(chapterId: number): SentenceOutput[] {
    const oduvanId = chapterId === 1 ? 'oduvan' : chapterId === 2 ? 'owdovan' : 'a_oduvan';
    return [
      {
        id: chapterId * 100 + 1,
        chapterId,
        characterId: oduvanId,
        confidence: 0.9,
        text: 'Are you sure this will work',
      },
    ];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(_manuscriptId: string, chapterId: number): Promise<Stage1ChapterOutput> {
        return { characters: stage1RosterForChapter(chapterId) };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return { sentences: mockAttributionSentencesForChapter(chapterId) };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function setPhase1Selection(sel: AnalyzerSelection): void {
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = sel;
  }
  function clearPhase1Selection(): void {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  }

  afterEach(() => {
    clearPhase1Selection();
  });

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-strip-ascii-rewrites-e2e-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_strip_ascii_rewrites_e2e_test',
        manuscriptId,
        title: 'Strip Ascii Rewrites E2E Test Book',
        author: 'Test Author',
        language: 'ru',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
          { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
          { id: 3, title: 'Chapter Three', slug: '03-chapter-three' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  function registerManuscript(manuscriptId: string, bookDir: string): ChapterHint[] {
    const chapterHints: ChapterHint[] = [
      { id: 1, title: 'Chapter One', body: CHAPTER_BODY },
      { id: 2, title: 'Chapter Two', body: CHAPTER_BODY },
      { id: 3, title: 'Chapter Three', body: CHAPTER_BODY },
    ];
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Strip Ascii Rewrites E2E Test Book',
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
    return chapterHints;
  }

  it(
    'the established ASCII id survives — the fresh Tier-1 survivor cascades onto it, not the reverse',
    async () => {
      const manuscriptId = `test-strip-ascii-rewrites-e2e-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      registerManuscript(manuscriptId, bookDir);

      // Established prior cast row under the STABLE ASCII id, carrying a
      // tuned voice — the identity that must survive this run.
      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            {
              id: 'oduvan',
              name: 'Одуван',
              voiceState: 'tuned',
              voiceUuid: 'U-oduvan',
              ttsEngine: 'qwen',
              overrideTtsVoices: { qwen: { name: 'qwen-U-oduvan' } },
            },
          ],
        }),
      );

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: false,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as {
          characters: Array<{
            id: string;
            name: string;
            voiceState?: string;
            voiceUuid?: string;
            overrideTtsVoices?: unknown;
          }>;
        };

        // Sanity: this run's own fresh-side Tier-1 dedup really did collapse
        // the three-way duplicate onto ITS OWN internal survivor — if this
        // fails the fixture is wrong, not the wiring under test.
        const oduvanRows = castAfter.characters.filter((c) => c.name === 'Одуван');
        expect(oduvanRows).toHaveLength(1);

        // The core N7 assertion: the ESTABLISHED ascii id survived, not the
        // fresh dedup's own non-canonical choice. This is exactly what a
        // revert of either main-route call site (5615/5804) breaks.
        expect(oduvanRows[0].id).toBe('oduvan');
        expect(castAfter.characters.map((c) => c.id)).not.toContain('a_oduvan');
        expect(castAfter.characters.map((c) => c.id)).not.toContain('owdovan');

        // The established voice rode onto the surviving row — proves Site 1
        // never retired 'oduvan' (a retirement would have dropped this row
        // and let the voiceless fresh survivor win instead).
        expect(oduvanRows[0].voiceState).toBe('tuned');
        expect(oduvanRows[0].voiceUuid).toBe('U-oduvan');
        expect(oduvanRows[0].overrideTtsVoices).toEqual({ qwen: { name: 'qwen-U-oduvan' } });

        // cast-id-history: the fresh survivor 'a_oduvan' was retired ONTO the
        // established id (Task 10 early remap, site 4) — but 'oduvan' itself
        // was never retired (Site 1 must not fire on it, since the strip
        // removed it from the composed rewrite table it consumes).
        // Plan 291 (#4031): the plan joins all three fresh rows onto the
        // established `oduvan` at Phase 0b (T1 by id, T2 by name), so no fresh
        // dedup survivor ever competes with it; each drifted raw id is retired
        // onto it as the join's own `analyzer` entry (it was the Task 10 remap's).
        const history = await loadCastIdHistory(bookDir);
        expect(history.supersededBy).toHaveProperty('a_oduvan', 'oduvan');
        expect(history.supersededBy).toHaveProperty('owdovan', 'oduvan');
        expect(history.supersededByKind).toMatchObject({ a_oduvan: 'analyzer', owdovan: 'analyzer' });
        expect(history.supersededBy).not.toHaveProperty('oduvan');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
});

describe('runMainAnalyzerJob — an interim cast.json write cannot swap a persisted character id (srv-87, #2086)', () => {
  /* Clone of the harness at :3148 — real bookDir, real file I/O, no mocked
     cast-id-history. The three interim writes (`analysis.ts:3630`, `:3840`,
     `:5607`) used to call `mergeAnalysisResultWithExistingCast` and discard
     its `.retirements`. When the id-drift name-fallback fired at one of
     those writes, the prior character's id was durably removed from
     cast.json with no history record — if the run then died before the
     authoritative end-of-run write, the swap was never undone.

     This test drives a real mid-run death: chapter 1's Phase-0 stub returns
     a fresh roster that name-matches the pre-seeded prior cast under a
     DIFFERENT id (the drift), so interim write #1 is where the old fix would
     have swapped the id; chapter 2's stub then throws
     GeminiContentBlockedError, which is whole-book-fatal and rethrown at
     `analysis.ts:3523` — the run terminates after the interim write and
     before the authoritative write at `:4880`. No process kill, no timing
     race, no `phase1DriftExceeded` fixture. */
  const CHAPTER_BODY = '“Are you sure this will work,” Anton asked.\n\nOlga nodded and looked away.';

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(_manuscriptId: string, chapterId: number): Promise<Stage1ChapterOutput> {
        if (chapterId === 2) {
          // Deterministic, whole-book-fatal — rethrown at analysis.ts:3523.
          throw new GeminiContentBlockedError('phase0-model', 'RECITATION');
        }
        // Chapter 1 mints 'anton-y' for the same character the pre-seeded
        // cast.json already has voiced under 'anton-x' — the id-drift the
        // name-fallback matches on.
        return {
          characters: [
            { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
            {
              id: 'anton-y',
              name: 'Anton Prime',
              role: 'lead',
              color: '#111111',
              gender: 'male',
              evidence: [{ quote: 'Anton asked' }],
            },
          ],
        };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    // The run dies inside Phase 0 before Phase 1 is ever dispatched for any
    // chapter (default ANALYZER_PHASE1_MIN_LAG_CHAPTERS=10 parks every
    // Phase 1 chapter on the watermark, which never advances past this
    // 2-chapter book's failure). Still required: `phase1Selection` is
    // resolved up-front in `runMainAnalyzerJob`, before the Phase 0 loop
    // even starts, so an unset selection would hit the real
    // `selectAnalyzerForPhase` and fail before this test's fixture ever runs.
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      runStage2Chapter: () => Promise.reject(new Error('Phase 1 should never dispatch in this test')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function setPhase1Selection(sel: AnalyzerSelection): void {
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = sel;
  }
  function clearPhase1Selection(): void {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  }

  afterEach(() => {
    clearPhase1Selection();
  });

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-interim-cast-write-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_interim_cast_write_test',
        manuscriptId,
        title: 'Interim Cast Write Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
          { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  function registerManuscript(manuscriptId: string, bookDir: string): ChapterHint[] {
    const chapterHints: ChapterHint[] = [
      { id: 1, title: 'Chapter One', body: CHAPTER_BODY },
      { id: 2, title: 'Chapter Two', body: CHAPTER_BODY },
    ];
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Interim Cast Write Test Book',
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
    return chapterHints;
  }

  it(
    'a mid-run GeminiContentBlockedError leaves the interim-swapped prior id, its voice, and cast-id-history.json untouched',
    async () => {
      const manuscriptId = `test-interim-cast-write-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      const originalConcurrency = process.env.ANALYZER_OLLAMA_CONCURRENCY;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      // Deterministic chapter dispatch order: chapter 1 (and its interim
      // write) must fully complete before chapter 2 is even dispatched, or
      // the death could race the interim write that is this test's whole
      // point.
      process.env.ANALYZER_OLLAMA_CONCURRENCY = '1';
      seedStateJson(bookDir, manuscriptId);
      registerManuscript(manuscriptId, bookDir);

      // A pre-existing, unrelated history entry — must survive BYTE-IDENTICAL.
      // This is the assertion that catches the refused naive fix: if the
      // interim write's name-fallback match had been recorded, this file
      // would have gained an 'anton-x' key.
      const seededHistory = { schema: 1, supersededBy: { 'alden-old': 'alden' } };
      writeFileSync(castIdHistoryPath(bookDir), JSON.stringify(seededHistory));

      // Prior cast.json: 'anton-x' is voiced ('tuned', with a voiceUuid) —
      // the row an unfixed interim write would durably swap out for the
      // freshly-detected 'anton-y'.
      const seededCastRaw = JSON.stringify({
        characters: [
          {
            id: 'anton-x',
            name: 'Anton Prime',
            voiceUuid: 'U-anton',
            voiceState: 'tuned',
            ttsEngine: 'qwen',
            overrideTtsVoices: { qwen: { name: 'qwen-U-anton' } },
          },
        ],
      });
      writeFileSync(join(bookDir, '.audiobook', 'cast.json'), seededCastRaw);

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        // GeminiContentBlockedError is caught by runMainAnalyzerJob's own
        // outer try/catch and reported via an `error` SSE event — it does
        // NOT reject the returned promise.
        await expect(
          runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
            requestedFresh: false,
            allowStage1Shrink: true,
            requestedModel: undefined,
          }),
        ).resolves.toBeUndefined();

        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as { characters: Array<{ id: string; name: string; voiceUuid?: string }> };
        const idsAfter = castAfter.characters.map((c) => c.id);

        // Assertion 1: the prior voiced row survives, voice intact.
        const antonX = castAfter.characters.find((c) => c.id === 'anton-x');
        expect(antonX).toBeDefined();
        expect(antonX!.voiceUuid).toBe('U-anton');

        // Assertion 2 (plan 291, #4031): Phase 0a writes no cast.json, so a run
        // that dies before Phase 0b leaves cast.json BYTE-IDENTICAL - no raw
        // `anton-y` row ever reaches disk. (The per-chapter interim write used
        // to add it as a mid-run duplicate, by design.)
        expect(idsAfter).not.toContain('anton-y');
        expect(readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8')).toBe(seededCastRaw);

        // Assertion 3: cast-id-history.json is BYTE-IDENTICAL to the seed —
        // no provisional retirement was recorded, and the pre-existing
        // 'alden-old' -> 'alden' entry was not touched. This is the guard
        // that the *naive* "record interim retirements too" fix — refused
        // in the ticket — was not what shipped.
        const historyAfterRaw = readFileSync(castIdHistoryPath(bookDir), 'utf8');
        expect(historyAfterRaw).toBe(JSON.stringify(seededHistory));
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
        if (originalConcurrency === undefined) delete process.env.ANALYZER_OLLAMA_CONCURRENCY;
        else process.env.ANALYZER_OLLAMA_CONCURRENCY = originalConcurrency;
      }
    },
    60_000,
  );
});

describe('runMainAnalyzerJob — early remap pass, main path (#2040 Task 10)', () => {
  /* Plan 291 (#4031): the remap and its unit suite (remap-fresh-to-prior.test.ts)
     are deleted; the plan's join now adopts the prior id (see the annotated
     assertions). The note below is the pre-plan-291 rationale.

     Wiring-level regression for the genuine drift case, distinct from the
     unit suite in remap-fresh-to-prior.test.ts: a re-analysis re-slugs an
     EXISTING, UNAMBIGUOUS character under a fresh id with no same-run dedup
     collision involved at all — this run's own dd.rewrites/folded.rewrites
     table has NO entry for either id, so §11 Q2's convergence-skip must NOT
     fire. Added per the round-2 fix alongside the Task 8 guard test above:
     without this, a change that disabled the remap entirely (e.g. an
     over-eager convergence check that skips unconditionally) would leave the
     Task 8 test green while the actual feature — adopting the prior id at
     all — silently stopped working. */
  // Same dialogue-tag shape as the Task 8 guard fixture above (proven not to
  // trigger the dialogue-structure engine's escalation path) — only the
  // character's name/id changed, to keep this test isolated to the remap.
  const CHAPTER_BODY = '“Are you sure this will work,” Мэйрин asked.\n\nOlga nodded and looked away.';

  function stage1RosterForChapter(): CharacterOutput[] {
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: 'mayrin',
        name: 'Мэйрин',
        role: 'lead',
        color: '#111111',
        gender: 'female',
        evidence: [{ quote: 'Мэйрин asked' }],
      },
    ];
  }

  function mockAttributionSentencesForChapter(chapterId: number): SentenceOutput[] {
    return [
      {
        id: chapterId * 100 + 1,
        chapterId,
        characterId: 'mayrin',
        confidence: 0.9,
        text: 'Are you sure this will work',
      },
    ];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        return { characters: stage1RosterForChapter() };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return { sentences: mockAttributionSentencesForChapter(chapterId) };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function setPhase1Selection(sel: AnalyzerSelection): void {
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = sel;
  }
  function clearPhase1Selection(): void {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  }

  afterEach(() => {
    clearPhase1Selection();
  });

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-early-remap-e2e-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_early_remap_e2e_test',
        manuscriptId,
        title: 'Early Remap E2E Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
          { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
          { id: 3, title: 'Chapter Three', slug: '03-chapter-three' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  function registerManuscript(manuscriptId: string, bookDir: string): ChapterHint[] {
    const chapterHints: ChapterHint[] = [
      { id: 1, title: 'Chapter One', body: CHAPTER_BODY },
      { id: 2, title: 'Chapter Two', body: CHAPTER_BODY },
      { id: 3, title: 'Chapter Three', body: CHAPTER_BODY },
    ];
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Early Remap E2E Test Book',
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
    return chapterHints;
  }

  it(
    'a fresh id with no same-run dedup collision still adopts the prior cast id by name',
    async () => {
      const manuscriptId = `test-early-remap-e2e-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      registerManuscript(manuscriptId, bookDir);

      // Prior cast under a DIFFERENT id but the SAME name as this run's
      // fresh 'mayrin' row — no dedup collision on either side, so
      // dd.rewrites/folded.rewrites carry no entry for either id and §11
      // Q2's convergence-skip must not fire.
      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [{ id: 'mairin', name: 'Мэйрин', voiceState: 'locked', voiceUuid: 'U-mairin' }],
        }),
      );

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: false,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as { characters: Array<{ id: string; name: string }> };
        const idsAfter = castAfter.characters.map((c) => c.id);
        // The remap adopted the prior 'mairin' id — the fresh 'mayrin' id
        // never reaches cast.json.
        expect(idsAfter).not.toContain('mayrin');
        expect(idsAfter).toContain('mairin');

        // Roster and sentences moved together (spec §4.4 point 3): the
        // authoritative manuscript-edits.json attributes to 'mairin', not the
        // orphaned pre-remap 'mayrin' — proof reconcileSentenceCharacterIds
        // never saw 'mayrin' as a candidate id and so never demoted these
        // lines to the narrator.
        const editsFile = JSON.parse(
          readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8'),
        ) as { sentences: Array<{ characterId: string }> };
        const editIds = new Set(editsFile.sentences.map((s) => s.characterId));
        expect(editIds.has('mayrin')).toBe(false);
        expect(editIds.has('mairin')).toBe(true);

        // Site 4 (#2040 Task 10 round 3 — spec §4.4 call site 4): the remap
        // itself is a retirement and must reach cast-id-history.json, not
        // just the roster. This fixture has NO same-run dedup collision (a
        // single fresh 'mayrin' row, no name duplicate to collapse) so
        // dd.rewrites/folded.rewrites are empty — cumulative carries no
        // 'mairin' entry, meaning Site 1 (applyRewriteToPriorCast) cannot
        // produce this retirement. And because Task 10's remap already
        // renamed the roster's 'mayrin' row to 'mairin' before Site 3
        // (mergeAnalysisResultWithExistingCast) runs, Site 3's overlay finds
        // an EXACT id match and never reaches its name-fallback branch — the
        // only place it records anything. This entry can only have come from
        // Task 10's own recording.
        // Plan 291 (#4031): the plan's T2 join (made at Phase 0b, so the remap
        // never sees `mayrin`) is what records this now, tagged `analyzer`.
        const history = await loadCastIdHistory(bookDir);
        expect(history.supersededBy).toHaveProperty('mayrin', 'mairin');
        expect(history.supersededByKind).toHaveProperty('mayrin', 'analyzer');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );

  it(
    "the Step-5 fix: a dedup diminutive suggestion survives a same-run remap (pruneSuggestionsToRoster gets characters0, not the remapped roster)",
    async () => {
      /* task-10-brief.md Step 5, never actually pinned until this fix round:
         dd.suggestions carries ids in the PRE-remap space. Fresh roster this
         run: 'Оля' (diminutive, few lines) + 'Ольга' (full name, more lines)
         — dedupeRosterByName's Tier-2b suggests a merge WITHOUT auto-merging
         (proven pairing, same one roster-dedup.test.ts's own Tier-2b test
         uses). The prior cast holds 'Ольга' under a DIFFERENT id
         ('olga-legacy'), so Task 10's remap fires for 'olga' -> 'olga-legacy'
         — the fresh id the suggestion's targetId still points at. Passing
         the REMAPPED roster (`characters`) to pruneSuggestionsToRoster would
         fail `ids.has('olga')` (no such id anymore) and silently drop the
         suggestion; passing characters0 (this fix) keeps it. */
      const SUGGESTION_CHAPTER_BODY =
        '“Are you sure this will work,” Оля asked.\n\n“I am certain of it,” Ольга replied.\n\n“Let us proceed,” Ольга added.';

      function suggestionStage1Roster(): CharacterOutput[] {
        return [
          { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
          {
            id: 'olya',
            name: 'Оля',
            role: 'supporting',
            color: '#222222',
            gender: 'female',
            evidence: [{ quote: 'Оля asked' }],
          },
          {
            id: 'olga',
            name: 'Ольга',
            role: 'lead',
            color: '#111111',
            gender: 'female',
            evidence: [{ quote: 'Ольга replied' }],
          },
        ];
      }

      function suggestionSentencesForChapter(chapterId: number): SentenceOutput[] {
        return [
          {
            id: chapterId * 100 + 1,
            chapterId,
            characterId: 'olya',
            confidence: 0.9,
            text: 'Are you sure this will work',
          },
          {
            id: chapterId * 100 + 2,
            chapterId,
            characterId: 'olga',
            confidence: 0.9,
            text: 'I am certain of it',
          },
          {
            id: chapterId * 100 + 3,
            chapterId,
            characterId: 'olga',
            confidence: 0.9,
            text: 'Let us proceed',
          },
        ];
      }

      const suggestionPhase0Analyzer: Analyzer = {
        runStage1: () => Promise.reject(new Error('not used')),
        async runStage1Chapter(): Promise<Stage1ChapterOutput> {
          return { characters: suggestionStage1Roster() };
        },
        runStage2Chapter: () =>
          Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
        runEmotionChapter: () => Promise.reject(new Error('not used')),
        runScriptReviewChapter: () => Promise.reject(new Error('not used')),
        runStage3Chapter: () => Promise.reject(new Error('not used')),
        runAttributionEscalation: () => Promise.reject(new Error('not used')),
      };

      const suggestionPhase1Analyzer: Analyzer = {
        runStage1: () => Promise.reject(new Error('not used')),
        runStage1Chapter: () =>
          Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
        async runStage2Chapter(
          _manuscriptId: string,
          chapterId: number,
          _prompt: string,
          _call: StageCall,
        ): Promise<Stage2ChapterOutput> {
          return { sentences: suggestionSentencesForChapter(chapterId) };
        },
        runEmotionChapter: () => Promise.reject(new Error('not used')),
        runScriptReviewChapter: () => Promise.reject(new Error('not used')),
        runStage3Chapter: () => Promise.reject(new Error('not used')),
        runAttributionEscalation: () =>
          Promise.reject(new Error('no flagged windows — escalation should never be called')),
      };

      const manuscriptId = `test-early-remap-suggestions-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);

      const chapterHints: ChapterHint[] = [
        { id: 1, title: 'Chapter One', body: SUGGESTION_CHAPTER_BODY },
        { id: 2, title: 'Chapter Two', body: SUGGESTION_CHAPTER_BODY },
        { id: 3, title: 'Chapter Three', body: SUGGESTION_CHAPTER_BODY },
      ];
      putManuscript({
        manuscriptId,
        format: 'plaintext',
        title: 'Early Remap Suggestions E2E Test Book',
        wordCount: 100,
        byteSize: 1000,
        uploadedAt: new Date().toISOString(),
        sourceText: chapterHints.map((c) => c.body).join('\n\n'),
        chapterHints,
        bookDir,
      });

      // Prior cast holds 'Ольга' under a DIFFERENT id than this run mints —
      // the remap target. No prior entry for 'Оля', so only 'olga' moves.
      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            { id: 'olga-legacy', name: 'Ольга', voiceState: 'locked', voiceUuid: 'U-olga' },
          ],
        }),
      );

      const phase0Selection = buildSelection(suggestionPhase0Analyzer, 'phase0-model');
      const phase1Selection = buildSelection(suggestionPhase1Analyzer, 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: false,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        // Sanity check on the fixture itself: the remap actually fired (the
        // roster carries 'olga-legacy', not the fresh 'olga') — otherwise a
        // green suggestions assertion below would prove nothing about the
        // remap/prune interaction this test targets.
        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as { characters: Array<{ id: string; name: string }> };
        const idsAfter = castAfter.characters.map((c) => c.id);
        expect(idsAfter).not.toContain('olga');
        expect(idsAfter).toContain('olga-legacy');

        // Plan 291 (#4031): the plan joins `olga` to `olga-legacy` at Phase 0b,
        // so the post-stage-2 dedup already speaks prior ids and its diminutive
        // suggestion targets the live `olga-legacy` (it used to name the
        // pre-remap `olga` and survive only because the prune checked
        // characters0). Exactly that suggestion, nothing else.
        const suggestionsFile = await loadSuggestions(bookDir);
        expect(suggestionsFile.suggestions).toEqual([
          expect.objectContaining({ sourceId: 'olya', targetId: 'olga-legacy' }),
        ]);
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
});

describe('runMainAnalyzerJob — a re-minted live id drops its history entry (#2040 Task 14, spec §4.4 closing paragraph)', () => {
  /* The real case §4.4 describes: cast-id-history.json carries a legacy
     entry 'unknown-male' -> 'timkin' from an earlier run/repair (the analyzer
     once folded Timkin's lines into the generic background bucket, then a
     later pass figured out who it actually was and retired the bucket id in
     Timkin's favour). Resolution is exact-id-first (§4.3), so any segment
     still carrying characterId 'unknown-male' would silently reroute to
     whatever THIS run's fresh roster mints under that same id — UNLESS the
     stale entry is dropped, which is what dropSupersededIdsReclaimedByLiveCast
     (cast-id-history.ts) exists to do.

     This test drives the REAL route (runMainAnalyzerJob) with a fresh roster
     that mints a live 'unknown-male' row (no fold needed — foldMinorCast
     skips its own fold logic entirely for a character whose id is ALREADY
     one of its two bucket ids, so a directly-authored stage-1 row of that id
     survives to the merge unchanged). A second, unrelated legacy entry
     ('old-eliza' -> 'eliza') proves the drop is scoped to the reclaimed key,
     not a wholesale history wipe.

     Dialogue-tag shape: same proven-not-to-escalate prose as the Task 8/
     Task 10 fixtures above ("Anton asked") — a pronoun tag ("he muttered")
     was tried first and triggered the dialogue-structure engine's escalation
     path (no named speaker to cross-examine against), which this fixture's
     mocked analyzer doesn't implement. The character is a live 'unknown-male'
     row named "Anton" at Stage 1; foldMinorCast's bucket-id invariant then
     canonicalises the NAME to "Unknown male" while leaving the id untouched
     (see the "Invariant (plan 122)" comment in fold-minor-cast.ts) — this
     test only asserts on the id, so that's inert here.

     #2110 — 'eliza' is given real dialogue (3+ lines, `foldMinorCast`'s
     `MIN_LINES_DEFAULT`) so she survives THIS run's own fresh roster under
     her own id, making her a genuinely LIVE target — needed so the
     'old-eliza' -> 'eliza' assertion below still proves what it claims (an
     entry with a live target surviving untouched) now that the dangling-
     TARGET prune (#2110) runs at the same write as the reclaim drop this
     test pins. Kept out of a prior-cast.json on purpose (this fixture is
     deliberately prior-cast-less, below) — she is simply part of this run's
     own detected cast, same as Anton. */
  const CHAPTER_BODY =
    '“Are you sure this will work,” Anton asked.\n\n“Yes,” Eliza said.\n\n“Let us go,” Eliza added.\n\n“Agreed,” Eliza replied.\n\nOlga nodded and looked away.';

  function stage1RosterForChapter(): CharacterOutput[] {
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: 'unknown-male',
        name: 'Anton',
        role: 'background',
        color: 'narrator',
        gender: 'male',
        evidence: [{ quote: 'Anton asked' }],
      },
      {
        id: 'eliza',
        name: 'Eliza',
        role: 'lead',
        color: '#333333',
        gender: 'female',
        evidence: [{ quote: 'Eliza said' }, { quote: 'Eliza added' }, { quote: 'Eliza replied' }],
      },
    ];
  }

  function mockAttributionSentencesForChapter(chapterId: number): SentenceOutput[] {
    return [
      {
        id: chapterId * 100 + 1,
        chapterId,
        characterId: 'unknown-male',
        confidence: 0.9,
        text: 'Are you sure this will work',
      },
      {
        id: chapterId * 100 + 2,
        chapterId,
        characterId: 'eliza',
        confidence: 0.9,
        text: 'Yes',
      },
      {
        id: chapterId * 100 + 3,
        chapterId,
        characterId: 'eliza',
        confidence: 0.9,
        text: 'Let us go',
      },
      {
        id: chapterId * 100 + 4,
        chapterId,
        characterId: 'eliza',
        confidence: 0.9,
        text: 'Agreed',
      },
    ];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        return { characters: stage1RosterForChapter() };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return { sentences: mockAttributionSentencesForChapter(chapterId) };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function setPhase1Selection(sel: AnalyzerSelection): void {
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = sel;
  }
  function clearPhase1Selection(): void {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  }

  afterEach(() => {
    clearPhase1Selection();
  });

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-reclaimed-id-e2e-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_reclaimed_id_e2e_test',
        manuscriptId,
        title: 'Reclaimed Id E2E Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  function registerManuscript(manuscriptId: string, bookDir: string): ChapterHint[] {
    const chapterHints: ChapterHint[] = [{ id: 1, title: 'Chapter One', body: CHAPTER_BODY }];
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Reclaimed Id E2E Test Book',
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
    return chapterHints;
  }

  it(
    'a fresh fold bucket carrying the superseded "unknown-male" id keeps its own id (R49) and reclaims it: the legacy merge entry is displaced (R53), an unrelated entry survives',
    async () => {
      const manuscriptId = `test-reclaimed-id-e2e-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      registerManuscript(manuscriptId, bookDir);

      // Legacy merge entry keyed on the id this run's fresh 'unknown-male' row carries —
      // written by a real retireCharacterId call (an earlier run/repair
      // once folded these lines into the generic bucket, then figured out
      // they belonged to 'timkin' and retired the bucket id in his favour).
      await retireCharacterId(bookDir, 'unknown-male', 'timkin');
      // Unrelated legacy entry from a different repair — must survive
      // untouched; nothing in this run's roster reclaims 'old-eliza'.
      await retireCharacterId(bookDir, 'old-eliza', 'eliza');

      // The prior cast holds only the merge target, so the entry's target is
      // live (a dead target is #2110's prune, not this test's). PR #4103 pass 1
      // O1: with no prior cast this run used to fail its persist (the plan
      // minted 'unknown-male-n1' while the fold re-created 'unknown-male',
      // "no plan decision") and the old assertions passed against the Phase-0b
      // snapshot; `toContain('unknown-male')` below now proves the persist landed.
      writeFileSync(
        castJsonPath(bookDir),
        JSON.stringify({ characters: [{ id: 'timkin', name: 'Timkin', role: 'minor', color: '#444444', voiceState: 'locked' }] }),
      );

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: false,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        // Plan 291 (#4031) R49 (PR #4103 pass 1 O1): a fold bucket is a shared
        // slot, not a person, so it settles by its own id only. It comes back
        // live as 'unknown-male' (never minted, never joined through the
        // history). R53 (PR #4103 pass 4): a bucket merge is one-shot and the
        // legacy entry is never followed, so the live bucket reclaims its id and
        // the entry is displaced, as on `main`.
        const castAfter = JSON.parse(
          readFileSync(castJsonPath(bookDir), 'utf8'),
        ) as { characters: Array<{ id: string }> };
        expect(castAfter.characters.map((c) => c.id)).toContain('unknown-male');
        expect(castAfter.characters.map((c) => c.id)).not.toContain('unknown-male-n1');

        const history = await loadCastIdHistory(bookDir);
        expect(history.supersededBy).not.toHaveProperty('unknown-male');
        expect(history.displaced ?? {}).toEqual({ 'unknown-male': 'timkin' });
        // The unrelated entry is untouched — no wholesale history wipe.
        expect(history.supersededBy).toHaveProperty('old-eliza', 'eliza');
        // ...and the drop was reported.
        expect(job.replay.logs.some((l) => l.message.includes('Dropped 1 history alias'))).toBe(true);
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
});

describe('runSubsetAnalyzerJob — early remap pass, subset path (#2040 Task 11)', () => {
  /* Plan 291 (#4031): the remap, Site 1 and Site 3 named below are deleted; the
     subset job's plan joins `mayrin` onto the prior `mairin` and records the
     retirement. The notes below are the pre-plan-291 rationale.

     Mirrors "runMainAnalyzerJob — early remap pass, main path (#2040 Task 10)"
     above, driving runSubsetAnalyzerJob instead — the SAME helper wired into
     the second (subset/chapter-retry) call site per spec §4.4's five-entry
     list. cache.stage1 is pre-seeded so the subset route takes the "book
     already fully analysed" branch (stage1Existed === true) and actually
     reaches Phase 1 / the persist block where the remap lives — otherwise it
     ends after cast-update and none of this ever runs. */
  const CHAPTER_BODY = '“Are you sure this will work,” Мэйрин asked.\n\nOlga nodded and looked away.';

  function stage1RosterForChapter(): CharacterOutput[] {
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: 'mayrin',
        name: 'Мэйрин',
        role: 'lead',
        color: '#111111',
        gender: 'female',
        evidence: [{ quote: 'Мэйрин asked' }],
      },
    ];
  }

  function mockAttributionSentencesForChapter(chapterId: number): SentenceOutput[] {
    return [
      {
        id: chapterId * 100 + 1,
        chapterId,
        characterId: 'mayrin',
        confidence: 0.9,
        text: 'Are you sure this will work',
      },
    ];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        return { characters: stage1RosterForChapter() };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return { sentences: mockAttributionSentencesForChapter(chapterId) };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-subset-early-remap-e2e-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_subset_early_remap_e2e_test',
        manuscriptId,
        title: 'Subset Early Remap E2E Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
          { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
          { id: 3, title: 'Chapter Three', slug: '03-chapter-three' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  function registerManuscript(manuscriptId: string, bookDir: string): ChapterHint[] {
    const chapterHints: ChapterHint[] = [
      { id: 1, title: 'Chapter One', body: CHAPTER_BODY },
      { id: 2, title: 'Chapter Two', body: CHAPTER_BODY },
      { id: 3, title: 'Chapter Three', body: CHAPTER_BODY },
    ];
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Subset Early Remap E2E Test Book',
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
    return chapterHints;
  }

  function makeSubsetJob(manuscriptId: string, bookDir: string, chapterIds: number[]): AnalysisJob {
    return {
      controller: new AbortController(),
      subscribers: new Set(),
      manuscriptId,
      kind: 'subset',
      subsetChapterIds: chapterIds,
      bookDir,
      engine: 'gemini',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
      lastDiskWriteAt: 0,
    } as unknown as AnalysisJob;
  }

  it(
    'a fresh id with no same-run dedup collision still adopts the prior cast id by name (mirrors Task 10 main-path test)',
    async () => {
      const manuscriptId = `test-subset-early-remap-e2e-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      const chapterHints = registerManuscript(manuscriptId, bookDir);

      // Prior cast under a DIFFERENT id but the SAME name as this run's fresh
      // 'mayrin' row — no dedup collision on either side (a single fresh
      // roster row merged by id across all 3 chapters, not a name
      // collision), so dd.rewrites/folded.rewrites carry no entry for either
      // id and §11 Q2's convergence-skip must not fire.
      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [{ id: 'mairin', name: 'Мэйрин', voiceState: 'locked', voiceUuid: 'U-mairin' }],
        }),
      );

      // stage1Existed === true so Phase 1 (and the persist block the remap
      // lives in) actually runs this pass.
      await saveAnalysisCache(manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        chapters: {},
        stage1: {
          characters: stage1RosterForChapter(),
          chapters: chapterHints.map((c) => ({ id: c.id, title: c.title })),
        },
      });

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model-subset');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model-subset');
      const job = makeSubsetJob(
        manuscriptId,
        bookDir,
        chapterHints.map((c) => c.id),
      );

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runSubsetAnalyzerJob(
          job,
          recordRef as never,
          phase0Selection,
          phase1Selection,
          recordRef.chapterHints,
          true,
        );

        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as { characters: Array<{ id: string; name: string }> };
        const idsAfter = castAfter.characters.map((c) => c.id);
        // The remap adopted the prior 'mairin' id — the fresh 'mayrin' id
        // never reaches cast.json. Not explainable by Site 3
        // (mergeAnalysisResultWithExistingCast's name-fallback) alone: that
        // mechanism keeps the FRESH row's OWN id and only carries the
        // prior's voice FIELDS onto it, so absent this task's remap
        // 'mayrin' would still be the id in idsAfter.
        // Plan 291 (#4031): the remap and Site 3 were deleted; the plan's T2 join
        // (Phase 0b) is what adopts the prior 'mairin' id now.
        expect(idsAfter).not.toContain('mayrin');
        expect(idsAfter).toContain('mairin');

        // Roster and sentences moved together (spec §4.4 point 3): the
        // authoritative manuscript-edits.json attributes to 'mairin', not
        // the orphaned pre-remap 'mayrin'.
        const editsFile = JSON.parse(
          readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8'),
        ) as { sentences: Array<{ characterId: string }> };
        const editIds = new Set(editsFile.sentences.map((s) => s.characterId));
        expect(editIds.has('mayrin')).toBe(false);
        expect(editIds.has('mairin')).toBe(true);

        // §4.4 call site 4: the remap itself is a retirement and must reach
        // cast-id-history.json. No same-run dedup collision in this fixture
        // (dd.rewrites/folded.rewrites empty), so Site 1
        // (applyRewriteToPriorCast) cannot produce this entry; and because
        // the remap already renamed the roster's 'mayrin' row to 'mairin'
        // before Site 3 (mergeAnalysisResultWithExistingCast) runs, Site 3's
        // overlay finds an EXACT id match and never reaches its
        // name-fallback branch. This entry can only have come from this
        // task's own recording.
        // Plan 291 (#4031): the plan's T2 join records this now, tagged `analyzer`.
        const history = await loadCastIdHistory(bookDir);
        expect(history.supersededBy).toHaveProperty('mayrin', 'mairin');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );

  it(
    'the Step-5 fix on the subset path: a dedup diminutive suggestion survives a same-run remap (pruneSuggestionsToRoster gets the pre-remap roster, not the remapped one)',
    async () => {
      /* Same fixture shape as the main-path Step-5 test: fresh roster this
         run has 'Оля' (diminutive, few lines) + 'Ольга' (full name, more
         lines) — dedupeRosterByName's Tier-2b suggests a merge WITHOUT
         auto-merging. The prior cast holds 'Ольга' under a DIFFERENT id
         ('olga-legacy'), so the remap fires for 'olga' -> 'olga-legacy' — the
         fresh id the suggestion's targetId/sourceId still points at. Passing
         the REMAPPED roster to pruneSuggestionsToRoster would fail
         `ids.has('olga')` and silently drop the suggestion; passing the
         pre-remap roster (this fix) keeps it. */
      const SUGGESTION_CHAPTER_BODY =
        '“Are you sure this will work,” Оля asked.\n\n“I am certain of it,” Ольга replied.\n\n“Let us proceed,” Ольга added.';

      function suggestionStage1Roster(): CharacterOutput[] {
        return [
          { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
          {
            id: 'olya',
            name: 'Оля',
            role: 'supporting',
            color: '#222222',
            gender: 'female',
            evidence: [{ quote: 'Оля asked' }],
          },
          {
            id: 'olga',
            name: 'Ольга',
            role: 'lead',
            color: '#111111',
            gender: 'female',
            evidence: [{ quote: 'Ольга replied' }],
          },
        ];
      }

      function suggestionSentencesForChapter(chapterId: number): SentenceOutput[] {
        return [
          {
            id: chapterId * 100 + 1,
            chapterId,
            characterId: 'olya',
            confidence: 0.9,
            text: 'Are you sure this will work',
          },
          {
            id: chapterId * 100 + 2,
            chapterId,
            characterId: 'olga',
            confidence: 0.9,
            text: 'I am certain of it',
          },
          {
            id: chapterId * 100 + 3,
            chapterId,
            characterId: 'olga',
            confidence: 0.9,
            text: 'Let us proceed',
          },
        ];
      }

      const suggestionPhase0Analyzer: Analyzer = {
        runStage1: () => Promise.reject(new Error('not used')),
        async runStage1Chapter(): Promise<Stage1ChapterOutput> {
          return { characters: suggestionStage1Roster() };
        },
        runStage2Chapter: () =>
          Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
        runEmotionChapter: () => Promise.reject(new Error('not used')),
        runScriptReviewChapter: () => Promise.reject(new Error('not used')),
        runStage3Chapter: () => Promise.reject(new Error('not used')),
        runAttributionEscalation: () => Promise.reject(new Error('not used')),
      };

      const suggestionPhase1Analyzer: Analyzer = {
        runStage1: () => Promise.reject(new Error('not used')),
        runStage1Chapter: () =>
          Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
        async runStage2Chapter(
          _manuscriptId: string,
          chapterId: number,
          _prompt: string,
          _call: StageCall,
        ): Promise<Stage2ChapterOutput> {
          return { sentences: suggestionSentencesForChapter(chapterId) };
        },
        runEmotionChapter: () => Promise.reject(new Error('not used')),
        runScriptReviewChapter: () => Promise.reject(new Error('not used')),
        runStage3Chapter: () => Promise.reject(new Error('not used')),
        runAttributionEscalation: () =>
          Promise.reject(new Error('no flagged windows — escalation should never be called')),
      };

      const manuscriptId = `test-subset-early-remap-suggestions-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);

      const chapterHints: ChapterHint[] = [
        { id: 1, title: 'Chapter One', body: SUGGESTION_CHAPTER_BODY },
        { id: 2, title: 'Chapter Two', body: SUGGESTION_CHAPTER_BODY },
        { id: 3, title: 'Chapter Three', body: SUGGESTION_CHAPTER_BODY },
      ];
      putManuscript({
        manuscriptId,
        format: 'plaintext',
        title: 'Subset Early Remap Suggestions E2E Test Book',
        wordCount: 100,
        byteSize: 1000,
        uploadedAt: new Date().toISOString(),
        sourceText: chapterHints.map((c) => c.body).join('\n\n'),
        chapterHints,
        bookDir,
      });

      // Prior cast holds 'Ольга' under a DIFFERENT id than this run mints —
      // the remap target. No prior entry for 'Оля', so only 'olga' moves.
      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            { id: 'olga-legacy', name: 'Ольга', voiceState: 'locked', voiceUuid: 'U-olga' },
          ],
        }),
      );

      await saveAnalysisCache(manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        chapters: {},
        stage1: {
          characters: suggestionStage1Roster(),
          chapters: chapterHints.map((c) => ({ id: c.id, title: c.title })),
        },
      });

      const phase0Selection = buildSelection(suggestionPhase0Analyzer, 'phase0-model-subset');
      const phase1Selection = buildSelection(suggestionPhase1Analyzer, 'phase1-model-subset');
      const job = makeSubsetJob(
        manuscriptId,
        bookDir,
        chapterHints.map((c) => c.id),
      );

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runSubsetAnalyzerJob(
          job,
          recordRef as never,
          phase0Selection,
          phase1Selection,
          recordRef.chapterHints,
          true,
        );

        // Sanity check on the fixture itself: the remap actually fired.
        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as { characters: Array<{ id: string; name: string }> };
        const idsAfter = castAfter.characters.map((c) => c.id);
        expect(idsAfter).not.toContain('olga');
        expect(idsAfter).toContain('olga-legacy');

        // Plan 291 (#4031, Task 24): as on the main path, the plan joins `olga` to
        // `olga-legacy` at the subset's finalise, so the post-stage-2 dedup already
        // speaks prior ids and its diminutive suggestion targets the live
        // `olga-legacy` (it used to name the pre-remap `olga`). Exactly that
        // suggestion, nothing else.
        const suggestionsFile = await loadSuggestions(bookDir);
        expect(suggestionsFile.suggestions).toEqual([
          expect.objectContaining({ sourceId: 'olya', targetId: 'olga-legacy' }),
        ]);
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );

  it(
    'subset path: two same-name fresh rows both join the prior row - the prior id is kept and only the raw id retires (was: site 4 convergence-skip)',
    async () => {
      /* Same roster/attribution shape as the main-path Task 8 guard fixture:
         chapter 1 introduces 'anton-x', chapters 2-3 introduce 'anton-a' —
         same name "Anton Prime", different id. Before plan 291 the dedup collapsed
         them onto the survivor and the remap had to skip the converged pair; now
         the plan settles both before the dedup runs (assertions below). */
      const CONVERGE_CHAPTER_BODY =
        '“Are you sure this will work,” Anton asked.\n\nOlga nodded and looked away.';

      function convergeStage1RosterForChapter(chapterId: number): CharacterOutput[] {
        const antonId = chapterId === 1 ? 'anton-x' : 'anton-a';
        return [
          { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
          {
            id: antonId,
            name: 'Anton Prime',
            role: 'lead',
            color: '#111111',
            gender: 'male',
            evidence: [{ quote: 'Anton asked' }],
          },
        ];
      }

      function convergeSentencesForChapter(chapterId: number): SentenceOutput[] {
        const antonId = chapterId === 1 ? 'anton-x' : 'anton-a';
        return [
          {
            id: chapterId * 100 + 1,
            chapterId,
            characterId: antonId,
            confidence: 0.9,
            text: 'Are you sure this will work',
          },
        ];
      }

      const convergePhase0Analyzer: Analyzer = {
        runStage1: () => Promise.reject(new Error('not used')),
        async runStage1Chapter(
          _manuscriptId: string,
          chapterId: number,
        ): Promise<Stage1ChapterOutput> {
          return { characters: convergeStage1RosterForChapter(chapterId) };
        },
        runStage2Chapter: () =>
          Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
        runEmotionChapter: () => Promise.reject(new Error('not used')),
        runScriptReviewChapter: () => Promise.reject(new Error('not used')),
        runStage3Chapter: () => Promise.reject(new Error('not used')),
        runAttributionEscalation: () => Promise.reject(new Error('not used')),
      };

      const convergePhase1Analyzer: Analyzer = {
        runStage1: () => Promise.reject(new Error('not used')),
        runStage1Chapter: () =>
          Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
        async runStage2Chapter(
          _manuscriptId: string,
          chapterId: number,
          _prompt: string,
          _call: StageCall,
        ): Promise<Stage2ChapterOutput> {
          return { sentences: convergeSentencesForChapter(chapterId) };
        },
        runEmotionChapter: () => Promise.reject(new Error('not used')),
        runScriptReviewChapter: () => Promise.reject(new Error('not used')),
        runStage3Chapter: () => Promise.reject(new Error('not used')),
        runAttributionEscalation: () =>
          Promise.reject(new Error('no flagged windows — escalation should never be called')),
      };

      const manuscriptId = `test-subset-early-remap-convergence-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);

      const chapterHints: ChapterHint[] = [
        { id: 1, title: 'Chapter One', body: CONVERGE_CHAPTER_BODY },
        { id: 2, title: 'Chapter Two', body: CONVERGE_CHAPTER_BODY },
        { id: 3, title: 'Chapter Three', body: CONVERGE_CHAPTER_BODY },
      ];
      putManuscript({
        manuscriptId,
        format: 'plaintext',
        title: 'Subset Early Remap Convergence E2E Test Book',
        wordCount: 100,
        byteSize: 1000,
        uploadedAt: new Date().toISOString(),
        sourceText: chapterHints.map((c) => c.body).join('\n\n'),
        chapterHints,
        bookDir,
      });

      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            {
              id: 'anton-x',
              name: 'Anton Prime',
              voiceUuid: 'U-anton',
              ttsEngine: 'qwen',
              overrideTtsVoices: { qwen: { name: 'qwen-U-anton' } },
            },
          ],
        }),
      );

      await saveAnalysisCache(manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        chapters: {},
        stage1: {
          characters: convergeStage1RosterForChapter(1),
          chapters: chapterHints.map((c) => ({ id: c.id, title: c.title })),
        },
      });

      const phase0Selection = buildSelection(convergePhase0Analyzer, 'phase0-model-subset');
      const phase1Selection = buildSelection(convergePhase1Analyzer, 'phase1-model-subset');
      const job = makeSubsetJob(
        manuscriptId,
        bookDir,
        chapterHints.map((c) => c.id),
      );

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runSubsetAnalyzerJob(
          job,
          recordRef as never,
          phase0Selection,
          phase1Selection,
          recordRef.chapterHints,
          true,
        );

        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as { characters: Array<{ id: string; name: string }> };
        // Plan 291 (#4031, Task 24) - re-derived as the main path's twin was in Task 16
        // ("a full analysis over a book whose history already has an entry"): the
        // subset's finalise now applies the plan, which joins both fresh rows
        // (`anton-x` by id, `anton-a` by name) to the prior `anton-x`. The prior id is
        // kept - nothing retires it onto a dedup survivor any more - and the join
        // records `anton-a -> anton-x`, tagged analyzer.
        const antonRows = castAfter.characters.filter((c) => c.name === 'Anton Prime');
        expect(antonRows.map((c) => c.id)).toEqual(['anton-x']);
        expect(castAfter.characters.map((c) => c.id)).not.toContain('anton-a');

        const history = await loadCastIdHistory(bookDir);
        expect(history.supersededBy).toHaveProperty('anton-a', 'anton-x');
        expect(history.supersededByKind).toHaveProperty('anton-a', 'analyzer');
        expect(history.supersededBy).not.toHaveProperty('anton-x');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
});

describe('runSubsetAnalyzerJob — #2584/#2570 an established ASCII id survives a same-run duplicate (PR #2640 pass-3 review, N7)', () => {
  /* Plan 291 (#4031): `stripEstablishedAsciiRewrites` and its call sites are
     deleted (see the main twin above); the note below is the pre-plan-291
     rationale.

     Mirrors "runMainAnalyzerJob — #2584/#2570 stripEstablishedAsciiRewrites
     wiring" above, driving runSubsetAnalyzerJob instead — the second pair of
     the 4 real call sites (subset route :7295 `cumulativeForRemap` / :7452
     `cumulative`). Mirrors the reference "Task 11" scaffold above: even on
     the subset (already-analysed) path, Phase 0's `runStage1Chapter` is
     still called per requested chapter (a fresh per-chapter cast probe
     merged with the cache), so it must resolve, not reject — chapter 1
     contributes `oduvan`, chapter 2 `owdovan`, chapter 3 `a_oduvan`, all named
     "Одуван", exactly the same-run duplicate shape as the main-path test. */
  const CHAPTER_BODY = '“Are you sure this will work,” Одуван asked.\n\nOlga nodded and looked away.';

  function stage1RosterForChapter(chapterId: number): CharacterOutput[] {
    const oduvanId = chapterId === 1 ? 'oduvan' : chapterId === 2 ? 'owdovan' : 'a_oduvan';
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: oduvanId,
        name: 'Одуван',
        role: 'lead',
        color: '#111111',
        gender: 'male',
        evidence: [{ quote: 'Одуван asked' }],
      },
    ];
  }

  function mockAttributionSentencesForChapter(chapterId: number): SentenceOutput[] {
    const oduvanId = chapterId === 1 ? 'oduvan' : chapterId === 2 ? 'owdovan' : 'a_oduvan';
    return [
      {
        id: chapterId * 100 + 1,
        chapterId,
        characterId: oduvanId,
        confidence: 0.9,
        text: 'Are you sure this will work',
      },
    ];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(_manuscriptId: string, chapterId: number): Promise<Stage1ChapterOutput> {
        return { characters: stage1RosterForChapter(chapterId) };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return { sentences: mockAttributionSentencesForChapter(chapterId) };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-subset-strip-ascii-rewrites-e2e-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_subset_strip_ascii_rewrites_e2e_test',
        manuscriptId,
        title: 'Subset Strip Ascii Rewrites E2E Test Book',
        author: 'Test Author',
        language: 'ru',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
          { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
          { id: 3, title: 'Chapter Three', slug: '03-chapter-three' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  function registerManuscript(manuscriptId: string, bookDir: string): ChapterHint[] {
    const chapterHints: ChapterHint[] = [
      { id: 1, title: 'Chapter One', body: CHAPTER_BODY },
      { id: 2, title: 'Chapter Two', body: CHAPTER_BODY },
      { id: 3, title: 'Chapter Three', body: CHAPTER_BODY },
    ];
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Subset Strip Ascii Rewrites E2E Test Book',
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
    return chapterHints;
  }

  function makeSubsetJob(manuscriptId: string, bookDir: string, chapterIds: number[]): AnalysisJob {
    return {
      controller: new AbortController(),
      subscribers: new Set(),
      manuscriptId,
      kind: 'subset',
      subsetChapterIds: chapterIds,
      bookDir,
      engine: 'gemini',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
      lastDiskWriteAt: 0,
    } as unknown as AnalysisJob;
  }

  it(
    'the established ASCII id survives on the subset path — the fresh Tier-1 survivor cascades onto it, not the reverse',
    async () => {
      const manuscriptId = `test-subset-strip-ascii-rewrites-e2e-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      const chapterHints = registerManuscript(manuscriptId, bookDir);

      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            {
              id: 'oduvan',
              name: 'Одуван',
              voiceState: 'tuned',
              voiceUuid: 'U-oduvan',
              ttsEngine: 'qwen',
              overrideTtsVoices: { qwen: { name: 'qwen-U-oduvan' } },
            },
          ],
        }),
      );

      // stage1Existed === true so Phase 1 (and the persist block the strip
      // guards) actually runs this pass. The per-chapter runStage1Chapter
      // mock (above) still contributes the owdovan/a_oduvan duplicate rows as
      // each requested chapter runs; this seed only needs to be a valid
      // starting roster so the "already analysed" gate is satisfied.
      await saveAnalysisCache(manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        chapters: {},
        stage1: {
          characters: stage1RosterForChapter(1),
          chapters: chapterHints.map((c) => ({ id: c.id, title: c.title })),
        },
      });

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model-subset');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model-subset');
      const job = makeSubsetJob(
        manuscriptId,
        bookDir,
        chapterHints.map((c) => c.id),
      );

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runSubsetAnalyzerJob(
          job,
          recordRef as never,
          phase0Selection,
          phase1Selection,
          recordRef.chapterHints,
          true,
        );

        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as {
          characters: Array<{
            id: string;
            name: string;
            voiceState?: string;
            voiceUuid?: string;
            overrideTtsVoices?: unknown;
          }>;
        };

        // Sanity: this run's own fresh-side Tier-1 dedup really did collapse
        // the three-way duplicate onto ITS OWN internal survivor.
        const oduvanRows = castAfter.characters.filter((c) => c.name === 'Одуван');
        expect(oduvanRows).toHaveLength(1);

        // Core N7 assertion for the subset-path pair of call sites.
        expect(oduvanRows[0].id).toBe('oduvan');
        expect(castAfter.characters.map((c) => c.id)).not.toContain('a_oduvan');
        expect(castAfter.characters.map((c) => c.id)).not.toContain('owdovan');
        expect(oduvanRows[0].voiceState).toBe('tuned');
        expect(oduvanRows[0].voiceUuid).toBe('U-oduvan');
        expect(oduvanRows[0].overrideTtsVoices).toEqual({ qwen: { name: 'qwen-U-oduvan' } });

        const history = await loadCastIdHistory(bookDir);
        expect(history.supersededBy).toHaveProperty('a_oduvan', 'oduvan');
        expect(history.supersededBy).not.toHaveProperty('oduvan');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
});

describe('runSubsetAnalyzerJob — a re-minted live id drops its history entry (#2040 Task 14 review item 1)', () => {
  /* Mirrors "runMainAnalyzerJob — a re-minted live id drops its history
     entry (#2040 Task 14, spec §4.4 closing paragraph)" above, driving
     runSubsetAnalyzerJob instead — the subset persist block is a SEPARATE
     dropSupersededIdsReclaimedByLiveCast call site (analysis.ts's subset
     branch), and before this test nothing exercised it: deleting that call
     left both test:server and test:server-slow green (the same green-but-
     inert shape the Wave 1 final review's one Important finding was).

     Same fixture pattern as the Task 11 subset describe above:
     cache.stage1 must be pre-seeded so the subset route takes the "book
     already fully analysed" branch (stage1Existed === true) and actually
     reaches Phase 1 / the persist block where the drop lives — otherwise it
     ends after cast-update and none of this ever runs.

     #2110 — 'eliza' is given real dialogue (3+ lines, `foldMinorCast`'s
     `MIN_LINES_DEFAULT`) so she survives this run's own fresh roster under
     her own id, making her a genuinely LIVE target — needed so the
     'old-eliza' -> 'eliza' assertion below still proves what it claims (an
     entry with a live target surviving untouched) now that the
     dangling-TARGET prune (#2110) runs at the same write as the reclaim
     drop this test pins. */
  const CHAPTER_BODY =
    '“Are you sure this will work,” Anton asked.\n\n“Yes,” Eliza said.\n\n“Let us go,” Eliza added.\n\n“Agreed,” Eliza replied.\n\nOlga nodded and looked away.';

  function stage1RosterForChapter(): CharacterOutput[] {
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: 'unknown-male',
        name: 'Anton',
        role: 'background',
        color: 'narrator',
        gender: 'male',
        evidence: [{ quote: 'Anton asked' }],
      },
      {
        id: 'eliza',
        name: 'Eliza',
        role: 'lead',
        color: '#333333',
        gender: 'female',
        evidence: [{ quote: 'Eliza said' }, { quote: 'Eliza added' }, { quote: 'Eliza replied' }],
      },
    ];
  }

  function mockAttributionSentencesForChapter(chapterId: number): SentenceOutput[] {
    return [
      {
        id: chapterId * 100 + 1,
        chapterId,
        characterId: 'unknown-male',
        confidence: 0.9,
        text: 'Are you sure this will work',
      },
      {
        id: chapterId * 100 + 2,
        chapterId,
        characterId: 'eliza',
        confidence: 0.9,
        text: 'Yes',
      },
      {
        id: chapterId * 100 + 3,
        chapterId,
        characterId: 'eliza',
        confidence: 0.9,
        text: 'Let us go',
      },
      {
        id: chapterId * 100 + 4,
        chapterId,
        characterId: 'eliza',
        confidence: 0.9,
        text: 'Agreed',
      },
    ];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        return { characters: stage1RosterForChapter() };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return { sentences: mockAttributionSentencesForChapter(chapterId) };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-subset-reclaimed-id-e2e-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_subset_reclaimed_id_e2e_test',
        manuscriptId,
        title: 'Subset Reclaimed Id E2E Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  function registerManuscript(manuscriptId: string, bookDir: string): ChapterHint[] {
    const chapterHints: ChapterHint[] = [{ id: 1, title: 'Chapter One', body: CHAPTER_BODY }];
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Subset Reclaimed Id E2E Test Book',
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
    return chapterHints;
  }

  function makeSubsetJob(manuscriptId: string, bookDir: string, chapterIds: number[]): AnalysisJob {
    return {
      controller: new AbortController(),
      subscribers: new Set(),
      manuscriptId,
      kind: 'subset',
      subsetChapterIds: chapterIds,
      bookDir,
      engine: 'gemini',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
      lastDiskWriteAt: 0,
    } as unknown as AnalysisJob;
  }

  it(
    'a fresh fold bucket carrying the superseded "unknown-male" id keeps its own id (R49) and reclaims it on the subset path: the legacy merge entry is displaced (R53), an unrelated entry survives',
    async () => {
      const manuscriptId = `test-subset-reclaimed-id-e2e-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      const chapterHints = registerManuscript(manuscriptId, bookDir);

      await retireCharacterId(bookDir, 'unknown-male', 'timkin');
      await retireCharacterId(bookDir, 'old-eliza', 'eliza');
      // The merge target is live (see the main twin above).
      writeFileSync(
        castJsonPath(bookDir),
        JSON.stringify({ characters: [{ id: 'timkin', name: 'Timkin', role: 'minor', color: '#444444', voiceState: 'locked' }] }),
      );

      // stage1Existed === true so Phase 1 (and the persist block the drop
      // lives in) actually runs this pass, same as the Task 11 fixture.
      await saveAnalysisCache(manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        chapters: {},
        stage1: {
          characters: stage1RosterForChapter(),
          chapters: chapterHints.map((c) => ({ id: c.id, title: c.title })),
        },
      });

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model-subset');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model-subset');
      const job = makeSubsetJob(
        manuscriptId,
        bookDir,
        chapterHints.map((c) => c.id),
      );

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runSubsetAnalyzerJob(
          job,
          recordRef as never,
          phase0Selection,
          phase1Selection,
          recordRef.chapterHints,
          true,
        );

        // Plan 291 (#4031, Task 25; mirrors the main twin above): the subset
        // persists through `persistPlannedCast` too. R49 (PR #4103 pass 1 O1): the
        // fold bucket keeps its own id. R53 (PR #4103 pass 4): it reclaims the id,
        // so the legacy merge entry is displaced, as on `main`.
        const castAfter = JSON.parse(
          readFileSync(castJsonPath(bookDir), 'utf8'),
        ) as { characters: Array<{ id: string }> };
        expect(castAfter.characters.map((c) => c.id)).toContain('unknown-male');
        expect(castAfter.characters.map((c) => c.id)).not.toContain('unknown-male-n1');

        const history = await loadCastIdHistory(bookDir);
        expect(history.supersededBy).not.toHaveProperty('unknown-male');
        expect(history.displaced ?? {}).toEqual({ 'unknown-male': 'timkin' });
        // The unrelated entry is untouched — no wholesale history wipe.
        expect(history.supersededBy).toHaveProperty('old-eliza', 'eliza');
        // ...and the drop was reported.
        expect(job.replay.logs.some((l) => l.message.includes('Dropped 1 history alias'))).toBe(true);
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
});

describe('runSubsetAnalyzerJob — a supersededBy entry whose target died is pruned (#2110)', () => {
  /* Mirrors "runSubsetAnalyzerJob — a re-minted live id drops its history
     entry" above, but for the MIRROR-IMAGE drop `dropSupersededTargetsNoLongerLive`
     performs: cast-id-history.json holds `{anton: 'антон'}` from an earlier
     retirement; 'антон' is a live-but-UNVOICED prior character. This run's
     fresh roster never mentions her, so the carry-forward drops her with no
     retirement of her own ever recorded — the entry dangles. Proves the
     SUBSET call site (analysis.ts's subset persist block, a separate call
     from the main path's) is actually wired, the same way the sibling
     "reclaim" describe block above proves its own subset call site. */
  const CHAPTER_BODY = '“Are you sure this will work,” Olga asked.\n\nOlga nodded and looked away.';

  function stage1RosterForChapter(): CharacterOutput[] {
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: 'olga',
        name: 'Olga',
        role: 'lead',
        color: '#222222',
        gender: 'female',
        evidence: [{ quote: 'Olga asked' }],
      },
    ];
  }

  function mockAttributionSentencesForChapter(chapterId: number): SentenceOutput[] {
    return [
      {
        id: chapterId * 100 + 1,
        chapterId,
        characterId: 'olga',
        confidence: 0.9,
        text: 'Are you sure this will work',
      },
    ];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        return { characters: stage1RosterForChapter() };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return { sentences: mockAttributionSentencesForChapter(chapterId) };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-subset-dangling-target-e2e-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_subset_dangling_target_e2e_test',
        manuscriptId,
        title: 'Subset Dangling Target E2E Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  function seedPriorCastWithDyingAntonAndEliza(bookDir: string): void {
    writeFileSync(
      castJsonPath(bookDir),
      JSON.stringify({
        characters: [
          { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
          {
            id: 'антон',
            name: 'Антон',
            role: 'character',
            color: 'unset',
            voiceState: 'generated',
          },
          // Voiced (via `voiceState: 'reused'`), unlike 'антон' above — the
          // carry-forward loop rescues a voiced/reused prior row even when
          // the fresh roster never mentions it, so she stays LIVE after
          // this run. Needed so the 'old-eliza' -> 'eliza' entry has a
          // genuinely live target and the test can prove it survives
          // untouched, not merely that it happens to die along with 'антон'.
          { id: 'eliza', name: 'Eliza', role: 'character', color: 'unset', voiceState: 'reused' },
        ],
      }),
    );
  }

  function registerManuscript(manuscriptId: string, bookDir: string): ChapterHint[] {
    const chapterHints: ChapterHint[] = [{ id: 1, title: 'Chapter One', body: CHAPTER_BODY }];
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Subset Dangling Target E2E Test Book',
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
    return chapterHints;
  }

  function makeSubsetJob(manuscriptId: string, bookDir: string, chapterIds: number[]): AnalysisJob {
    return {
      controller: new AbortController(),
      subscribers: new Set(),
      manuscriptId,
      kind: 'subset',
      subsetChapterIds: chapterIds,
      bookDir,
      engine: 'gemini',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
      },
      lastDiskWriteAt: 0,
    } as unknown as AnalysisJob;
  }

  it(
    'a live-but-unvoiced "антон" the user deletes mid-run prunes the dangling alias keyed to her, on the subset path',
    async () => {
      const manuscriptId = `test-subset-dangling-target-e2e-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      seedPriorCastWithDyingAntonAndEliza(bookDir);
      await retireCharacterId(bookDir, 'anton', 'антон');
      // Unrelated legacy entry with a LIVE target — must survive untouched.
      await retireCharacterId(bookDir, 'old-eliza', 'eliza');
      const chapterHints = registerManuscript(manuscriptId, bookDir);

      // stage1Existed === true so Phase 1 (and the persist block the prune
      // lives in) actually runs this pass.
      await saveAnalysisCache(manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        chapters: {},
        stage1: {
          characters: stage1RosterForChapter(),
          chapters: chapterHints.map((c) => ({ id: c.id, title: c.title })),
        },
      });

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model-subset');
      /* Plan 291 (#4031, Task 25; mirrors the main twin in
         analysis.dangling-superseded-target.e2e.test.ts): the subset persist no
         longer drops the unvoiced 'антон' - rule 1 carries every prior row
         forward. The target now dies the way it still can: the user deletes the
         row while the run is in flight (rule 13: it stays deleted), simulated as
         the cast routes write it - under the cast lock - on the first Phase-1 call. */
      let antonDeleted = false;
      const phase1 = buildPhase1Analyzer();
      const phase1Selection = buildSelection(
        {
          ...phase1,
          runStage2Chapter: async (...a: Parameters<Analyzer['runStage2Chapter']>) => {
            if (!antonDeleted) {
              antonDeleted = true;
              await withCastLock(bookDir, async () => {
                const cast = JSON.parse(readFileSync(castJsonPath(bookDir), 'utf8')) as { characters: Array<{ id: string }> };
                writeFileSync(castJsonPath(bookDir), JSON.stringify({ characters: cast.characters.filter((c) => c.id !== 'антон') }));
              });
            }
            return phase1.runStage2Chapter(...a);
          },
        },
        'phase1-model-subset',
      );
      const job = makeSubsetJob(
        manuscriptId,
        bookDir,
        chapterHints.map((c) => c.id),
      );

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runSubsetAnalyzerJob(
          job,
          recordRef as never,
          phase0Selection,
          phase1Selection,
          recordRef.chapterHints,
          true,
        );

        expect(antonDeleted).toBe(true);
        // Sanity check: 'антон' really vanished (deleted mid-run, never
        // re-added) so the scenario actually fired.
        const castAfter = JSON.parse(
          readFileSync(castJsonPath(bookDir), 'utf8'),
        ) as { characters: Array<{ id: string }> };
        expect(castAfter.characters.map((c) => c.id)).not.toContain('антон');

        const history = await loadCastIdHistory(bookDir);
        expect(history.supersededBy).not.toHaveProperty('anton');
        expect(history.supersededBy).toHaveProperty('old-eliza', 'eliza');
        expect(history.displaced).toEqual({ anton: 'антон' });
        expect(
          job.replay.logs.some(
            (l) =>
              l.message.includes('Dropped 1 history alias') &&
              l.message.includes('anton -> антон') &&
              l.message.includes('target no longer exists'),
          ),
        ).toBe(true);
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
});

describe('#1447 third-party front-matter guard — main-route integration', () => {
  /* Front-matter chapter (index 0, within the guard's default front-region)
     whose title does NOT match Signal 1 (isNonStoryEssayTitle) — the guard
     must fall back to the positional Gate 0 signal instead. A tag-anchored
     quote attributes one line to a real third party, 'Radiy', who is never
     mentioned in any other chapter body. The stubbed analyzer confirms
     Signal 2 (runNonStoryClassification -> { nonStory: true }) since the
     title alone doesn't classify. */
  const ESSAY_CHAPTER_BODY = '“This project was a mistake from the start,” Radiy said.';
  const STORY_CHAPTER_BODY = 'Olga nodded and looked away.';

  function stage1Roster(): CharacterOutput[] {
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: 'radiy',
        name: 'Radiy',
        role: 'minor',
        color: '#333333',
        evidence: [{ quote: 'Radiy said' }],
      },
    ];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        return { characters: stage1Roster() };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
      async runNonStoryClassification() {
        return { nonStory: true };
      },
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        if (chapterId === 1) {
          return {
            sentences: [
              {
                id: 101,
                chapterId,
                characterId: 'radiy',
                confidence: 0.9,
                text: 'This project was a mistake from the start',
              },
            ],
          };
        }
        return {
          sentences: [
            {
              id: chapterId * 100 + 1,
              chapterId,
              characterId: 'narrator',
              confidence: 0.9,
              text: 'Olga nodded and looked away',
            },
          ],
        };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function setPhase1Selection(sel: AnalyzerSelection): void {
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = sel;
  }
  function clearPhase1Selection(): void {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  }

  afterEach(() => {
    clearPhase1Selection();
  });

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-thirdparty-guard-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_thirdparty_guard_test',
        manuscriptId,
        title: 'Third Party Guard Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Foreword', slug: '01-foreword' },
          { id: 2, title: 'Chapter One', slug: '02-chapter-one' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  function buildStubChapters(): ChapterHint[] {
    return [
      { id: 1, title: 'Foreword', body: ESSAY_CHAPTER_BODY },
      { id: 2, title: 'Chapter One', body: STORY_CHAPTER_BODY },
    ];
  }

  function registerManuscript(manuscriptId: string, bookDir: string): ChapterHint[] {
    const chapterHints = buildStubChapters();
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Third Party Guard Test Book',
      wordCount: 50,
      byteSize: 500,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
    return chapterHints;
  }

  it(
    'strips a third-party name confined to a front-matter chapter from the final roster and re-routes its line to narrator',
    async () => {
      const manuscriptId = `test-thirdparty-guard-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      registerManuscript(manuscriptId, bookDir);

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: true,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        const castFile = JSON.parse(readFileSync(castJsonPath(bookDir), 'utf8')) as {
          characters: CharacterOutput[];
        };
        // Third party is gone from the final roster:
        expect(castFile.characters.find((c) => c.name.includes('Radiy'))).toBeUndefined();

        const editsFile = JSON.parse(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8')) as {
          sentences: SentenceOutput[];
        };
        // The essay's sentence survives, re-routed to narrator:
        const essaySentence = editsFile.sentences.find((s) => s.chapterId === 1);
        expect(essaySentence).toBeDefined();
        expect(essaySentence!.characterId).toBe('narrator');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );

  /* Fix #1 (this PR's whole-branch-review pass): a Signal-2 analyzer failure
     (truncation, quota, rate-limit, network) must degrade to "treat as story"
     (Signal-1-only) rather than propagating and failing the whole analysis
     job. Same fixture as the passing-Signal-2 test above, except
     runNonStoryClassification REJECTS instead of resolving. */
  function buildPhase0AnalyzerThrowing(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        return { characters: stage1Roster() };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
      async runNonStoryClassification() {
        throw new Error('analyzer truncation / quota / rate-limit hiccup');
      },
    };
  }

  it(
    'completes the job and keeps the third-party character when Signal 2 rejects (degrades to Signal-1-only)',
    async () => {
      const manuscriptId = `test-thirdparty-guard-throw-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      registerManuscript(manuscriptId, bookDir);

      const phase0Selection = buildSelection(buildPhase0AnalyzerThrowing(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        // Must NOT throw — a Signal-2 hiccup degrades to Signal-1-only,
        // it does not fail the whole analysis job.
        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: true,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        const editsFile = JSON.parse(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8')) as {
          sentences: SentenceOutput[];
        };
        // Title alone doesn't classify and Signal 2 degraded to "story" —
        // the guard did NOT strip Radiy, so its line is NOT re-routed to
        // narrator (the guard's strip action). Radiy only has 1 evidence
        // line, so it's separately (and correctly) folded into the generic
        // background bucket by foldMinorCast (unrelated pre-existing
        // low-line-count rule, not the guard) — the fold target is
        // 'unknown-male', not 'narrator'.
        const essaySentence = editsFile.sentences.find((s) => s.chapterId === 1);
        expect(essaySentence).toBeDefined();
        expect(essaySentence!.characterId).not.toBe('narrator');
        expect(essaySentence!.characterId).toBe('unknown-male');

        const castFile = JSON.parse(readFileSync(castJsonPath(bookDir), 'utf8')) as {
          characters: CharacterOutput[];
        };
        // Radiy survives as an alias of the folded background bucket
        // (rolled in by name, not silently discarded).
        const bucket = castFile.characters.find((c) => c.id === 'unknown-male');
        expect(bucket).toBeDefined();
        expect(bucket!.aliases).toContain('Radiy');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
});

describe('stage-2 prompt first-person anchor (RC3)', () => {
  const stage1 = {
    characters: [
      { id: 'антон', name: 'Антон', role: 'Colleague', aliases: ['Антон Городецкий', 'Я'] },
      { id: 'егор', name: 'Егор', role: 'Protagonist / Observer' },
    ],
  } as any;
  const chapter = { id: 1, title: 'Ch1', body: 'Я кивнул.' };

  it('emits the first-person anchor naming the narrator id when one is provided', () => {
    const prompt = buildStage2ChapterInbox('m', 'Title', stage1, chapter, 'антон');
    expect(prompt).toContain('First-person narrator');
    expect(prompt).toContain('`антон`');
  });

  it('omits the anchor block when firstPersonId is null', () => {
    const prompt = buildStage2ChapterInbox('m', 'Title', stage1, chapter, null);
    expect(prompt).not.toContain('First-person narrator');
  });
});

describe('stage-2 attribution rules block (Target C)', () => {
  const stage1 = {
    characters: [
      { id: 'anton', name: 'Anton', role: 'Colleague' },
      { id: 'egor', name: 'Egor', role: 'Protagonist' },
    ],
  } as any;
  const chapter = { id: 1, title: 'Ch1', body: '"Get out." Anton turned away.' };

  it('renders the rules block in the chapter builder, after the roster and before the body', () => {
    const prompt = buildStage2ChapterInbox('m', 'Title', stage1, chapter, null);
    expect(prompt).toContain('## Attribution rules');
    expect(prompt).toContain('A dialogue tag is decisive');
    expect(prompt).toContain('The addressee is not the speaker');
    // Order: Characters roster → Attribution rules → Chapter body.
    const roster = prompt.indexOf('## Characters (from stage 1)');
    const rules = prompt.indexOf('## Attribution rules');
    const body = prompt.indexOf('## Chapter 1 —');
    expect(roster).toBeGreaterThanOrEqual(0);
    expect(rules).toBeGreaterThan(roster);
    expect(body).toBeGreaterThan(rules);
  });

  it('renders the chunk-variant rules block in the chunk builder (#1758)', () => {
    const prompt = buildStage2ChunkInbox(
      'm', 'Title', stage1, chapter, 'section text', 'prior tail', null, null,
    );
    expect(prompt).toContain('## Attribution rules');
    expect(prompt).toContain('within this section'); // the rule-3 rewrite marker
    // Order: roster → rules → preceding-context → section.
    const characters = prompt.indexOf('## Characters (from stage 1)');
    const rules = prompt.indexOf('## Attribution rules');
    const context = prompt.indexOf('## Preceding context');
    const section = prompt.indexOf('## Section to attribute');
    expect(rules).toBeGreaterThan(characters);
    expect(context).toBeGreaterThan(rules);
    expect(section).toBeGreaterThan(context);
  });

  it('renders the last-speaker seed only when lastSpeakerId is provided (#1758)', () => {
    const seeded = buildStage2ChunkInbox(
      'm', 'Title', stage1, chapter, 'section text', 'prior tail', null, 'egor',
    );
    expect(seeded).toContain('## Speaker at section start');
    expect(seeded).toContain('`egor`');
    // Seed sits after preceding-context and before the section body.
    expect(seeded.indexOf('## Speaker at section start')).toBeGreaterThan(
      seeded.indexOf('## Preceding context'),
    );
    expect(seeded.indexOf('## Section to attribute')).toBeGreaterThan(
      seeded.indexOf('## Speaker at section start'),
    );

    const unseeded = buildStage2ChunkInbox(
      'm', 'Title', stage1, chapter, 'section text', 'prior tail', null, null,
    );
    expect(unseeded).not.toContain('## Speaker at section start');
  });

  it('renders the first-person block after the seed when both apply (#1758)', () => {
    const prompt = buildStage2ChunkInbox(
      'm', 'Title', stage1, chapter, 'section text', 'prior tail', 'anton', 'egor',
    );
    const seed = prompt.indexOf('## Speaker at section start');
    const firstPerson = prompt.indexOf('## First-person narrator');
    expect(seed).toBeGreaterThan(0);
    expect(firstPerson).toBeGreaterThan(seed);
  });

  it('still renders the first-person block after the rules block when a first-person id is present', () => {
    const prompt = buildStage2ChapterInbox('m', 'Title', stage1, chapter, 'anton');
    const rules = prompt.indexOf('## Attribution rules');
    const firstPerson = prompt.indexOf('## First-person narrator');
    expect(rules).toBeGreaterThan(0);
    expect(firstPerson).toBeGreaterThan(rules);
    expect(prompt).toContain('`anton`');
  });
});

describe('chunk-variant attribution rules (#1758)', () => {
  // Extract the numbered rule bodies "N. …" up to the next "\nN. " boundary.
  function rule(block: string, n: number): string {
    const m = block.match(new RegExp(`\\n${n}\\. [\\s\\S]*?(?=\\n\\d\\. |$)`));
    return (m?.[0] ?? '').trim();
  }

  it('shares rules 1, 2, 4, 5 byte-for-byte with the chapter block', () => {
    for (const n of [1, 2, 4, 5]) {
      expect(rule(STAGE2_ATTRIBUTION_RULES_CHUNK, n)).toBe(rule(STAGE2_ATTRIBUTION_RULES, n));
      expect(rule(STAGE2_ATTRIBUTION_RULES_CHUNK, n)).not.toBe(''); // guard: regex actually matched
    }
  });

  it('rewrites rule 3 to scope continuation/alternation within the section', () => {
    const chunk3 = rule(STAGE2_ATTRIBUTION_RULES_CHUNK, 3);
    expect(chunk3).not.toBe(rule(STAGE2_ATTRIBUTION_RULES, 3));
    expect(chunk3).toContain('within this section');
    // No unqualified claim that alternation carries in from before the section.
    expect(chunk3).toContain('Do NOT assume');
  });

  it('both blocks start with the same header, and the full header + lead-in span is byte-identical', () => {
    expect(STAGE2_ATTRIBUTION_RULES_CHUNK.startsWith('## Attribution rules')).toBe(true);
    expect(STAGE2_ATTRIBUTION_RULES.startsWith('## Attribution rules')).toBe(true);

    // The entire span before rule 1 (header + lead-in paragraph) must be
    // byte-identical between the two constants — not just share a prefix.
    const leadIn = (block: string) => block.slice(0, block.indexOf('\n1. '));
    expect(leadIn(STAGE2_ATTRIBUTION_RULES_CHUNK)).toBe(leadIn(STAGE2_ATTRIBUTION_RULES));
  });
});

/* #2324 last gap — `attributeChapterStage2`'s `callForBody` closure
   (analysis.ts, just above `runStage2ChapterChunked`) is the wiring that
   carries the per-call `callSeq` runStage2ChapterChunked generates onto the
   `StageCall.stage2CallSeq` field the two engines' `runStage2Chapter` read
   (see ollama.test.ts / gemini.test.ts "#2342 item 3"). The chunker's own
   callSeq generation is covered in stage2-chunk.test.ts; the engines' READ
   of `call.stage2CallSeq` is covered in ollama.test.ts/gemini.test.ts. This
   is the one link nothing else exercises: the spread
   `{ ...opts.stageCall, stage2CallSeq: callSeq }` vs. plain `opts.stageCall`.
   Reverting that line to plain `opts.stageCall` leaves every other stage-2
   suite green (verified) — this test is written to fail on that revert. */
describe('attributeChapterStage2 — per-call stage2CallSeq wiring (#2324 final gap)', () => {
  const originalCharBudget = process.env.STAGE2_CHUNK_CHAR_BUDGET;
  const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;

  afterEach(() => {
    if (originalCharBudget === undefined) delete process.env.STAGE2_CHUNK_CHAR_BUDGET;
    else process.env.STAGE2_CHUNK_CHAR_BUDGET = originalCharBudget;
    if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
  });

  // 'xx' has no conventions table — a plain pass-through, same as the
  // structure-engine suite's (e) case, so this test stays about the call
  // wiring and not about the dialogue-structure engine's own behaviour.
  const STAGE1: Stage1Output = { characters: [], chapters: [{ id: 1, title: 'Chapter One' }] };

  function fakeAnalyzer(calls: StageCall[]): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () => Promise.reject(new Error('not used')),
      runStage2Chapter: (_manuscriptId, chapterId, _prompt, call) => {
        calls.push(call);
        return Promise.resolve({
          sentences: [
            { id: calls.length, chapterId, characterId: 'narrator', text: 'lorem ipsum dolor sit' },
          ],
        });
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.resolve(null),
    };
  }

  it("a chunked chapter's calls carry distinct stage2CallSeq values on their StageCall", async () => {
    // Coverage retries off: keeps the call count pinned to exactly one call
    // per section regardless of the fake sentences' coverage verdict — the
    // sequencing under test, not coverage scoring, is the point here.
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    // Small enough that two ~60-char paragraphs can't share a chunk.
    process.env.STAGE2_CHUNK_CHAR_BUDGET = '100';
    const calls: StageCall[] = [];
    const body =
      'The old sailor walked slowly along the misty harbor at dawn.\n\n' +
      'Gulls cried overhead as the fishing boats began to stir awake.';

    await attributeChapterStage2({
      analyzer: fakeAnalyzer(calls),
      manuscriptId: 'm1',
      title: 'Test Book',
      stage1: STAGE1,
      chapter: { id: 1, title: 'Chapter One', body },
      stageCall: { language: 'xx' } as StageCall,
    });

    expect(calls).toHaveLength(2); // sanity: the body really did chunk
    expect(calls[0].stage2CallSeq).toBe(1);
    expect(calls[1].stage2CallSeq).toBe(2);
  });

  it("the single-call (unchunked) path's call carries NO stage2CallSeq", async () => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    delete process.env.STAGE2_CHUNK_CHAR_BUDGET; // default 9000 — far over this short body
    const calls: StageCall[] = [];
    const body = 'The old sailor walked slowly along the misty harbor at dawn.';

    await attributeChapterStage2({
      analyzer: fakeAnalyzer(calls),
      manuscriptId: 'm1',
      title: 'Test Book',
      stage1: STAGE1,
      chapter: { id: 1, title: 'Chapter One', body },
      stageCall: { language: 'xx' } as StageCall,
    });

    expect(calls).toHaveLength(1); // sanity: the body really did NOT chunk
    expect(calls[0].stage2CallSeq).toBeUndefined();
  });
});

describe('runMainAnalyzerJob — the remap never retires a LIVE prior id (#2040 Wave 2 final review, finding 1)', () => {
  /* Plan 291 (#4031): `remapFreshToPriorIds`, Site 1 and Site 3 named below are
     deleted; the plan now matches the fresh row, and the assertions still pin that
     no live prior id is retired. The notes below are the pre-plan-291 rationale.

     End-to-end proof for the Critical the whole-branch review found, driven
     through the REAL route with real file I/O and no mocked history.

     The shape (verified by the reviewer against the running algorithm):
       history  {"brann-w": "brann"}          — correct; those frozen segments
                                                are Brann's
       prior    {id:'brann', name:'Brann'}    voiced V1
                {id:'brann-weir', name:'Brann Weir'}  voiced V2
       fresh    {id:'brann', name:'Brann Weir'}  — the analyzer flips the id
                                                   onto the OTHER character's
                                                   name (spec §1.2's rename)

     `dedupePriorCastByName` does not collapse the prior pair (normaliseNameKey
     gives `brann` / `brannweir`), so both rows are live going in and both are
     live in the cast.json this run writes. `remapFreshToPriorIds` name-matches
     the fresh row to prior 'brann-weir' and — before the fix — emitted
     `brann -> brann-weir`, a retirement of an id a different, live character
     still holds. `retireCharacterId` then repointed EVERY entry whose value
     was 'brann', so 'brann-w' followed, and Brann's frozen segments would
     render in Brann Weir's V2 from then on. The end-of-run
     `dropSupersededIdsReclaimedByLiveCast` removes the reclaimed 'brann' KEY
     and never the collateral repoint, so the damage is silent and permanent.

     Paths that could otherwise satisfy these assertions (checked, so this is
     not another green-but-inert pin):
       - Site 1 (applyRewriteToPriorCast) needs 'brann' to be a key in
         composeRewrites(dd.rewrites, folded.rewrites). The fresh roster has a
         single "Brann Weir" row (no same-name collision to dedupe) with 3
         attributed lines (>= MIN_LINES_DEFAULT, so no fold) — both tables are
         empty for it.
       - Site 2 (dedupePriorCastByName) cannot fire: the two prior name keys
         differ, as above.
       - Site 3 (mergeAnalysisResultWithExistingCast's name-fallback) only runs
         under `if (!old)`; the fresh 'brann' row matches prior 'brann' by
         EXACT id, so the fallback branch is never entered.
     Site 4 — this remap — is therefore the only producer of a 'brann'
     retirement in this fixture. */
  const CHAPTER_BODY = '“Are you sure this will work,” Brann asked.\n\nOlga nodded and looked away.';

  function stage1RosterForChapter(): CharacterOutput[] {
    return [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
      {
        id: 'brann',
        name: 'Brann Weir',
        role: 'lead',
        color: '#111111',
        gender: 'male',
        evidence: [{ quote: 'Brann asked' }],
      },
    ];
  }

  function mockAttributionSentencesForChapter(chapterId: number): SentenceOutput[] {
    return [
      {
        id: chapterId * 100 + 1,
        chapterId,
        characterId: 'brann',
        confidence: 0.9,
        text: 'Are you sure this will work',
      },
    ];
  }

  function buildPhase0Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        return { characters: stage1RosterForChapter() };
      },
      runStage2Chapter: () =>
        Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () => Promise.reject(new Error('not used')),
    };
  }

  function buildPhase1Analyzer(): Analyzer {
    return {
      runStage1: () => Promise.reject(new Error('not used')),
      runStage1Chapter: () =>
        Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
      async runStage2Chapter(
        _manuscriptId: string,
        chapterId: number,
        _prompt: string,
        _call: StageCall,
      ): Promise<Stage2ChapterOutput> {
        return { sentences: mockAttributionSentencesForChapter(chapterId) };
      },
      runEmotionChapter: () => Promise.reject(new Error('not used')),
      runScriptReviewChapter: () => Promise.reject(new Error('not used')),
      runStage3Chapter: () => Promise.reject(new Error('not used')),
      runAttributionEscalation: () =>
        Promise.reject(new Error('no flagged windows — escalation should never be called')),
    };
  }

  function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
    return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
  }

  function setPhase1Selection(sel: AnalyzerSelection): void {
    (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = sel;
  }
  function clearPhase1Selection(): void {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  }

  afterEach(() => {
    clearPhase1Selection();
  });

  function makeBookDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'audiobook-live-id-retire-e2e-test-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    return dir;
  }

  function seedStateJson(bookDir: string, manuscriptId: string): void {
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'b_live_id_retire_e2e_test',
        manuscriptId,
        title: 'Live Id Retire E2E Test Book',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
          { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
          { id: 3, title: 'Chapter Three', slug: '03-chapter-three' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  function registerManuscript(manuscriptId: string, bookDir: string): void {
    const chapterHints: ChapterHint[] = [
      { id: 1, title: 'Chapter One', body: CHAPTER_BODY },
      { id: 2, title: 'Chapter Two', body: CHAPTER_BODY },
      { id: 3, title: 'Chapter Three', body: CHAPTER_BODY },
    ];
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Live Id Retire E2E Test Book',
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
      bookDir,
    });
  }

  it(
    "an analyzer id flip onto another live character's name leaves the unrelated history chain pointing where it did",
    async () => {
      const manuscriptId = `test-live-id-retire-e2e-${Date.now()}-${Math.random()}`;
      const bookDir = makeBookDir();
      const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      seedStateJson(bookDir, manuscriptId);
      registerManuscript(manuscriptId, bookDir);

      // Correct, working history from an earlier run: 'brann-w' is Brann.
      await retireCharacterId(bookDir, 'brann-w', 'brann');

      writeFileSync(
        join(bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            { id: 'brann', name: 'Brann', voiceState: 'locked', voiceUuid: 'U-brann-1' },
            {
              id: 'brann-weir',
              name: 'Brann Weir',
              voiceState: 'locked',
              voiceUuid: 'U-brann-weir-2',
            },
          ],
        }),
      );

      const phase0Selection = buildSelection(buildPhase0Analyzer(), 'phase0-model');
      const phase1Selection = buildSelection(buildPhase1Analyzer(), 'phase1-model');
      setPhase1Selection(phase1Selection);

      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;

      try {
        const recordRef = getManuscript(manuscriptId);
        if (!recordRef) throw new Error('stub manuscript not found');

        await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
          requestedFresh: false,
          allowStage1Shrink: true,
          requestedModel: undefined,
        });

        // Fixture sanity: BOTH prior rows are still live in the cast.json this
        // run wrote, which is exactly what makes retiring either of them
        // illegitimate. If this fails the fixture has drifted, not the fix.
        const castAfter = JSON.parse(
          readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'),
        ) as { characters: Array<{ id: string; name: string }> };
        const idsAfter = castAfter.characters.map((c) => c.id);
        expect(idsAfter).toContain('brann');
        expect(idsAfter).toContain('brann-weir');

        const history = await loadCastIdHistory(bookDir);
        // THE property: Brann's frozen segments still resolve to Brann.
        expect(history.supersededBy).toHaveProperty('brann-w', 'brann');
        // And no retirement of the live 'brann' id was recorded at all —
        // neither as a surviving entry nor as one the end-of-run drop had to
        // clean up (which would have left the repoint behind).
        expect(history.supersededBy).not.toHaveProperty('brann');
        expect(history.displaced ?? {}).not.toHaveProperty('brann');
      } finally {
        removeManuscript(manuscriptId);
        await clearAnalysisCache(manuscriptId);
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
      }
    },
    60_000,
  );
});
/* Task 6c (#2246) — the analyzer path stops substituting 'en' for a book that
   never declared a language (the no-op trap). Three required moves:
     (a) the POST handler answers a real HTTP 409 `{ error: 'language_unset' }`
         BEFORE the SSE stream opens / the job detaches;
     (b) the `located === null` (pre-confirm, no book on disk yet) carve-out
         still resolves 'en' (covered in analysis-language.test.ts);
     (c) the detached loop (no `res` to answer with) surfaces an unset language
         as an SSE `error` with code `language_unset` — the same endJob
         broadcast mechanism classifyAnalysisFailure uses for lock-contention —
         and the body carries NO filesystem path.
   Driven through the mocked ../workspace/scan.js findBookByManuscriptId: the
   `__analysis_test_book_language_unset` hook returns the located-but-absent
   book so requireBookStateLanguage throws under test without touching a real
   BOOKS_ROOT tree. */
describe('Task 6c (#2246) - the analyzer path stops defaulting to en', () => {
  it('(a) POST /:id/analysis answers a real 409 { error: "language_unset" } before the stream opens', async () => {
    const express = (await import('express')).default;
    const supertest = (await import('supertest')).default;
    const { analysisRouter } = await import('./analysis.js');
    const app = express();
    app.use(express.json());
    app.use('/api/manuscripts', analysisRouter);

    const manuscriptId = `test-lang-unset-gate-${Date.now()}-${Math.random()}`;
    const g = globalThis as Record<string, unknown>;
    if (!Array.isArray(g.__analysis_test_book_language_unset)) g.__analysis_test_book_language_unset = [];
    (g.__analysis_test_book_language_unset as string[]).push(manuscriptId);
    try {
      const res = await supertest(app).post(`/api/manuscripts/${manuscriptId}/analysis`).send({});
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'language_unset' });
    } finally {
      const arr = g.__analysis_test_book_language_unset as string[];
      const i = arr.indexOf(manuscriptId);
      if (i >= 0) arr.splice(i, 1);
    }
  });

  it('(a) control: a book WITH a language is NOT a 409 - it reaches the SSE stream', async () => {
    const express = (await import('express')).default;
    const supertest = (await import('supertest')).default;
    const { analysisRouter } = await import('./analysis.js');
    const app = express();
    app.use(express.json());
    app.use('/api/manuscripts', analysisRouter);

    const manuscriptId = `test-lang-present-gate-${Date.now()}-${Math.random()}`;
    (globalThis as Record<string, unknown>).__analysis_test_book_language_override = {
      manuscriptId,
      language: 'ru',
    };
    try {
      // No stub manuscript is registered, so the handler proceeds past the
      // gate and answers with the SSE `unknown_manuscript` error (200) - the
      // point is it must NOT 409 at the language gate.
      const res = await supertest(app)
        .post(`/api/manuscripts/${manuscriptId}/analysis`)
        .send({})
        .buffer(true);
      expect(res.status).toBe(200);
      expect(res.text).toContain('unknown_manuscript');
      expect(res.text).not.toContain('language_unset');
    } finally {
      delete (globalThis as Record<string, unknown>).__analysis_test_book_language_override;
    }
  });

  it('(c) main loop: an unset language emits an SSE error code language_unset with no filesystem path', async () => {
    const { runMainAnalyzerJob } = await import('./analysis.js');
    const manuscriptId = `test-lang-unset-loop-${Date.now()}-${Math.random()}`;
    const g = globalThis as Record<string, unknown>;
    if (!Array.isArray(g.__analysis_test_book_language_unset)) g.__analysis_test_book_language_unset = [];
    (g.__analysis_test_book_language_unset as string[]).push(manuscriptId);

    const events: unknown[] = [];
    const job = {
      controller: new AbortController(),
      subscribers: new Set([{ send: (ev: unknown) => events.push(ev) }]),
      manuscriptId,
      kind: 'main',
      bookDir: null,
      engine: 'gemini',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
      lastDiskWriteAt: 0,
    } as unknown as AnalysisJob;

    try {
      /* D1 (#3169) widened runMainAnalyzerJob's try to start above this
         function's language check, and analyzerLabel/activeModelId are now
         computed from `selection` just before that try (so the catch has
         them for ANY setup-span throw, this one included) — so `selection`
         must be a real object here, not `undefined as never` like `record`
         below. This test never reaches code that reads `record` (the throw
         fires before then), so that one stays inert. */
      await runMainAnalyzerJob(
        job,
        undefined as never,
        { analyzer: {} as never, engine: 'gemini', model: 'test-lang-unset-model', fallbackModel: null, fallbackEngine: null },
        {
          requestedFresh: false,
          allowStage1Shrink: true,
          requestedModel: undefined,
        },
      );

      const err = events.find(
        (e) => (e as { kind?: string }).kind === 'error',
      ) as { kind: string; code?: string; message?: string } | undefined;
      expect(err).toBeDefined();
      expect(err?.code).toBe('language_unset');
      expect(err?.message).toBeDefined();
      // Both halves: assert the ABSENCE of a filesystem path, do not eyeball it.
      expect(err?.message).not.toMatch(/[A-Za-z]:[\\/]/); // no drive-letter path
      expect(err?.message).not.toMatch(/(^|[\\/])books[\\/]/i); // no workspace /books/ tree
      expect(err?.message).not.toMatch(/[\\/]\.audiobook[\\/]/); // no .audiobook dir
    } finally {
      const arr = g.__analysis_test_book_language_unset as string[];
      const i = arr.indexOf(manuscriptId);
      if (i >= 0) arr.splice(i, 1);
    }
  });

  it('(c) subset loop: an unset language emits the same path-free language_unset SSE error', async () => {
    const { runSubsetAnalyzerJob } = await import('./analysis.js');
    const manuscriptId = `test-lang-unset-subset-${Date.now()}-${Math.random()}`;
    const g = globalThis as Record<string, unknown>;
    if (!Array.isArray(g.__analysis_test_book_language_unset)) g.__analysis_test_book_language_unset = [];
    (g.__analysis_test_book_language_unset as string[]).push(manuscriptId);

    const events: unknown[] = [];
    const job = {
      controller: new AbortController(),
      subscribers: new Set([{ send: (ev: unknown) => events.push(ev) }]),
      manuscriptId,
      kind: 'subset',
      bookDir: null,
      engine: 'gemini',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
      lastDiskWriteAt: 0,
    } as unknown as AnalysisJob;

    try {
      /* D1 (#3169) widened runSubsetAnalyzerJob's try the same way — see the
         main-loop test above for why `selection` (not `record` /
         `phase1Selection` / `toRun`, none of which are read before the
         throw fires) must be a real object here. */
      await runSubsetAnalyzerJob(
        job,
        undefined as never,
        { analyzer: {} as never, engine: 'gemini', model: 'test-lang-unset-model', fallbackModel: null, fallbackEngine: null },
        undefined as never,
        undefined as never,
        true,
      );

      const err = events.find(
        (e) => (e as { kind?: string }).kind === 'error',
      ) as { kind: string; code?: string; message?: string } | undefined;
      expect(err).toBeDefined();
      expect(err?.code).toBe('language_unset');
      expect(err?.message).toMatch(/Book settings/); // the curated client-facing sentence
      expect(err?.message).not.toMatch(/[A-Za-z]:[\\/]/);
      expect(err?.message).not.toMatch(/(^|[\\/])books[\\/]/i);
    } finally {
      const arr = g.__analysis_test_book_language_unset as string[];
      const i = arr.indexOf(manuscriptId);
      if (i >= 0) arr.splice(i, 1);
    }
  });

  it('#3004 — a real rejoin POST surfaces rejoin-miss with the real persisted error, through the actual route', async () => {
    /* Round-3 review (pr-review-gate) found the prior version of this test
       asserted nothing route-level (just isAnalysisJobRunning === false with
       no HTTP call at all). This version drives the real analysisRouter
       end-to-end: a real book fixture (setUpBook, same helper
       analysis.rejoin-miss.test.ts uses), a real endJob(job, {kind:'error'})
       call to persist a real outcome file, then a real POST through the real
       route. Reading the SSE stream progressively and destroying the
       connection the moment the target event lands avoids waiting for (or
       triggering) the full real analyzer run the rejoin would otherwise kick
       off next, which needs a real engine and is out of scope here. */
    const { endJob, __testRegisterJobForTest, analysisRouter, isAnalysisJobRunning } = await import('./analysis.js');
    const { putManuscript, removeManuscript } = await import('../store/manuscripts.js');
    const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { makeBookId } = await import('../workspace/paths.js');
    const express = (await import('express')).default;
    const http = await import('node:http');

    const manuscriptId = `test-rejoin-route-${Date.now()}-${Math.random()}`;
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-rejoin-route-test-'));
    const prevWorkspaceDir = process.env.WORKSPACE_DIR;
    process.env.WORKSPACE_DIR = workspaceRoot;
    const author = 'Rejoin Route Author';
    const series = 'Standalones';
    const title = 'Rejoin Route Book';
    const chapterBody = 'Nova said the plan out loud.';
    const bookDir = join(workspaceRoot, 'books', author, series, title);
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    const bookId = makeBookId(author, series, title);
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId,
        manuscriptId,
        title,
        author,
        series,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: true,
        language: 'en',
        chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title,
      wordCount: 10,
      byteSize: 100,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterBody,
      chapterHints: [{ id: 1, title: 'Chapter One', body: chapterBody }],
      bookDir,
    });

    /* The rejoin-miss frame is followed by a REAL run (the route starts one
       after a miss). Give its Phase-0 analyzer a stub that only settles when
       the job's abort signal fires, so the run never touches a live analyzer
       on any machine and the pause below is REQUIRED for the run to end. */
    const g3004 = globalThis as Record<string, unknown>;
    let phase0Calls = 0;
    g3004.__analysis_test_undici_calls = 0;
    g3004.__analysis_test_phase0_selection = {
      engine: 'gemini',
      model: 'stub-3004',
      fallbackModel: null, fallbackEngine: null,
      analyzer: {
        runStage1: () => Promise.reject(new Error('not used')),
        runStage1Chapter: (_id: string, _ch: number, _prompt: string, call: StageCall) => {
          phase0Calls++;
          return new Promise<Stage1ChapterOutput>((_resolve, reject) => {
            const abort = () => reject(new AnalysisAbortedError('stub phase-0 aborted'));
            if (call.signal?.aborted) abort();
            else call.signal?.addEventListener('abort', abort, { once: true });
          });
        },
      },
    } as unknown as AnalyzerSelection;

    let server: import('node:http').Server | undefined;
    let port = 0;
    let syntheticEndedAt = 0;
    /* The settle checks below only run when the try block succeeded — a failure
       there must surface as itself, not be replaced by a "must have settled"
       from a run that never started. */
    let tryCompleted = false;
    try {
      const job = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as Parameters<typeof __testRegisterJobForTest>[0];
      __testRegisterJobForTest(job);
      endJob(job, { kind: 'error', code: 'cast_incomplete', message: 'route-test synthetic failure' });

      /* endJob does not await its outcome write (it is collected into
         job.terminalWrites, #3711, like the persistTerminalSnapshot calls) — wait for it to actually
         land on disk before POSTing, or the rejoin can race the write and see
         no file yet (same pattern as rejoin-miss.test.ts's waitForOutcome). */
      const { readAnalysisLastOutcome } = await import('../store/analysis-state.js');
      const deadline = Date.now() + 2_000;
      for (;;) {
        const outcome = await readAnalysisLastOutcome(bookDir);
        if (outcome) {
          syntheticEndedAt = (outcome as { endedAt: number }).endedAt;
          break;
        }
        if (Date.now() > deadline) throw new Error('outcome file never landed within 2s');
        await new Promise((r) => setTimeout(r, 20));
      }

      const app = express();
      app.use(express.json());
      app.use('/api/manuscripts', analysisRouter);
      server = app.listen(0);
      port = (server.address() as { port: number }).port;

      const sseText = await new Promise<string>((resolvePromise, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: `/api/manuscripts/${manuscriptId}/analysis`, method: 'POST', headers: { 'Content-Type': 'application/json' } },
          (res) => {
            let buf = '';
            res.on('data', (chunk: Buffer) => {
              buf += chunk.toString('utf8');
              if (buf.includes('rejoin-miss')) {
                res.destroy();
                req.destroy();
                resolvePromise(buf);
              }
            });
            res.on('end', () => resolvePromise(buf));
            res.on('error', reject);
          },
        );
        req.on('error', (err: NodeJS.ErrnoException) => {
          // destroy()-ing the response also errors the request socket; the
          // promise is already resolved by then, so an ECONNRESET here is
          // expected and must not fail the test.
          if (err.code !== 'ECONNRESET') reject(err);
        });
        req.end(JSON.stringify({}));
      });

      expect(sseText).toContain('rejoin-miss');
      const line = sseText.split('\n').find((l) => l.includes('rejoin-miss'));
      expect(line).toBeDefined();
      const payload = JSON.parse(line!.replace(/^data:\s*/, ''));
      expect(payload.kind).toBe('rejoin-miss');
      expect(payload.priorOutcome).toBeDefined();
      expect(payload.priorOutcome.kind).toBe('error');
      expect(payload.priorOutcome.code).toBe('cast_incomplete');
      expect(payload.priorOutcome.message).toBe('route-test synthetic failure');
      expect(typeof payload.priorOutcome.endedAt).toBe('number');
      tryCompleted = true;
    } finally {
      /* The rejoin-miss frame is followed by a REAL analysis run (the route
         starts one after a miss), and destroying the socket does not stop it.
         Left running it logs after this file ends and vitest raises
         "Closing rpc while onUserConsoleLog was pending" at worker teardown
         (PR #3430 CI). It also talks to whatever analyzer the box has (a local
         Ollama can take well over any fixed budget), so do not wait for it to
         finish: cancel it through the real pause route, then wait for the
         run's own endJob to land a NEWER outcome than the synthetic one —
         isAnalysisJobRunning alone is true->false the instant the controller
         aborts, before the run has actually unwound. */
      if (server) {
        /* Let the run reach the stub before pausing, so the pause is what ends it. */
        const reachDeadline = Date.now() + 2_000;
        while (phase0Calls === 0 && Date.now() < reachDeadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        await new Promise<void>((resolvePause) => {
          const preq = http.request(
            { host: '127.0.0.1', port, path: `/api/manuscripts/${manuscriptId}/analysis/pause`, method: 'POST' },
            (pres) => {
              pres.resume();
              pres.on('end', () => resolvePause());
            },
          );
          preq.on('error', () => resolvePause());
          preq.end();
        });
      }
      const { readAnalysisLastOutcome: readOutcomeAfter } = await import('../store/analysis-state.js');
      const settleDeadline = Date.now() + 5_000;
      for (;;) {
        const o = (await readOutcomeAfter(bookDir)) as { endedAt?: number } | null | undefined;
        if (!isAnalysisJobRunning(manuscriptId) && (o?.endedAt ?? 0) > syntheticEndedAt) break;
        if (Date.now() > settleDeadline) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const o2 = (await readOutcomeAfter(bookDir)) as { endedAt?: number } | null | undefined;
      const stillRunning = isAnalysisJobRunning(manuscriptId) || !((o2?.endedAt ?? 0) > syntheticEndedAt);
      server?.close();
      removeManuscript(manuscriptId);
      rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (prevWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
      else process.env.WORKSPACE_DIR = prevWorkspaceDir;
      const undiciCalls = g3004.__analysis_test_undici_calls;
      delete g3004.__analysis_test_phase0_selection;
      delete g3004.__analysis_test_undici_calls;
      if (tryCompleted) {
        expect(phase0Calls, 'the run must have reached the stub Phase-0 analyzer, not a real one').toBe(1);
        expect(undiciCalls, 'the #3004 test must not touch the network').toBe(0);
        expect(stillRunning, 'the analysis run the rejoin POST started must have settled').toBe(false);
      }
    }
  }, 30_000);
});

/* plan 287 T5 — "current take": the pending set P and its writers, the
   takesPersisted / confirmReached flags, the word-free short-circuit and the
   main replay, driven through the real main route. */
describe('runMainAnalyzerJob — current takes (plan 287 T5)', () => {
  const WORDED: Record<number, string> = {
    1: 'Mara opened the door and stepped out into the cold morning air.',
    2: 'The harbour lay quiet under a low grey sky that promised rain.',
    3: 'By noon the boats had come back in and the market was full.',
    4: 'The ledger on the counter listed every debt the town still owed.',
    5: 'Night fell slowly over the rooftops and the lamps came on one by one.',
  };
  const WORD_FREE = '* * *';
  const roster = (): CharacterOutput[] => [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }];
  const takeOf = (id: number, text: string): SentenceOutput[] => [
    { id: id * 100 + 1, chapterId: id, characterId: 'narrator', confidence: 0.9, text },
  ];
  const unused = () => Promise.reject(new Error('not used'));

  interface BookChapter {
    id: number;
    body: string;
    excluded?: boolean;
  }
  interface Book {
    manuscriptId: string;
    bookDir: string;
    chapters: BookChapter[];
  }
  type SaveSnapshot = { chapters?: Record<number, unknown>; takesPersisted?: boolean; confirmReached?: boolean };

  const made: Book[] = [];
  afterEach(async () => {
    const g = globalThis as Record<string, unknown>;
    delete g.__analyzer_device_test_phase1_selection;
    delete g.__analysis_test_state_write_throws;
    delete g.__analysis_test_state_read_throws;
    delete g.__analysis_test_state_read_code;
    delete g.__analysis_test_overlay_edits_read_throws;
    delete g.__analysis_test_overlay_second_read_throws;
    delete g.__analysis_test_overlay_write_throws;
    delete g.__analysis_test_edits_unreadable;
    delete g.__p286_save_hook;
    await settleDetachedWrites();
    for (const b of made.splice(0)) {
      removeManuscript(b.manuscriptId);
      await clearAnalysisCache(b.manuscriptId);
      rmSync(b.bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  function makeBook(label: string, chapters: BookChapter[], state: Record<string, unknown> = {}): Book {
    const manuscriptId = `test-p286-${label}-${Date.now()}-${Math.random()}`;
    const bookDir = mkdtempSync(join(tmpdir(), 'audiobook-p286-test-'));
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: `b_p286_${label}`,
        manuscriptId,
        title: `P286 ${label}`,
        language: 'en',
        author: 'Test Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: false,
        chapters: chapters.map((c) => ({
          id: c.id,
          title: `Chapter ${c.id}`,
          slug: `0${c.id}-chapter-${c.id}`,
          ...(c.excluded ? { excluded: true } : {}),
        })),
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...state,
      }),
    );
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: `P286 ${label}`,
      wordCount: 100,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapters.map((c) => c.body).join('\n\n'),
      chapterHints: chapters.map((c) => ({ id: c.id, title: `Chapter ${c.id}`, body: c.body, excluded: c.excluded })),
      bookDir,
    });
    const book = { manuscriptId, bookDir, chapters };
    made.push(book);
    return book;
  }

  const stage1For = (chapters: BookChapter[]): Stage1Output => ({
    characters: roster(),
    chapters: chapters.map((c) => ({ id: c.id, title: `Chapter ${c.id}` })),
  });

  interface RunOpts {
    fresh?: boolean;
    /** Phase-1 result for chapter `id`; `n` is that chapter's call number this run (1-based). */
    stage2?: (id: number, call: StageCall, n: number) => Promise<Stage2ChapterOutput>;
    stage1?: (id: number) => Promise<Stage1ChapterOutput>;
    saveHook?: (c: SaveSnapshot) => void;
  }

  async function run(book: Book, opts: RunOpts = {}) {
    const stage2Calls: number[] = [];
    const castCalls: number[] = [];
    const perChapter = new Map<number, number>();
    const body = (id: number) => book.chapters.find((c) => c.id === id)!.body;
    const phase1: Analyzer = {
      runStage1: unused,
      runStage1Chapter: unused,
      runStage2Chapter: async (_m, id, _p, call) => {
        stage2Calls.push(id);
        const n = (perChapter.get(id) ?? 0) + 1;
        perChapter.set(id, n);
        if (opts.stage2) return opts.stage2(id, call, n);
        return { sentences: takeOf(id, body(id)) };
      },
      runEmotionChapter: unused,
      runScriptReviewChapter: unused,
      runStage3Chapter: unused,
      runAttributionEscalation: async () => null,
    };
    const phase0: Analyzer = {
      ...phase1,
      runStage1Chapter: async (_m, id): Promise<Stage1ChapterOutput> => {
        castCalls.push(id);
        return opts.stage1 ? opts.stage1(id) : { characters: roster() };
      },
      runStage2Chapter: () => Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
    };
    const g = globalThis as Record<string, unknown>;
    g.__analyzer_device_test_phase1_selection = {
      analyzer: phase1,
      engine: 'gemini',
      model: 'm1',
      fallbackModel: null, fallbackEngine: null,
    } satisfies AnalyzerSelection;
    if (opts.saveHook) g.__p286_save_hook = opts.saveHook;
    const events: Array<{ kind: string; [k: string]: unknown }> = [];
    const keepAlive = setInterval(() => {}, 1);
    clearInterval(keepAlive);
    const job = {
      controller: new AbortController(),
      subscribers: new Set([
        { send: (p: unknown) => events.push(p as { kind: string }), res: { end: () => {} }, keepAlive },
      ]),
      manuscriptId: book.manuscriptId,
      kind: 'main',
      bookDir: book.bookDir,
      engine: 'gemini',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
      lastDiskWriteAt: 0,
    } as unknown as AnalysisJob;
    const originalRetries = process.env.STAGE2_COVERAGE_RETRIES;
    const originalWidth = process.env.ANALYZER_OLLAMA_CONCURRENCY;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '1';
    try {
      await runMainAnalyzerJob(
        job,
        getManuscript(book.manuscriptId)! as never,
        { analyzer: phase0, engine: 'gemini', model: 'm0', fallbackModel: null, fallbackEngine: null },
        { requestedFresh: opts.fresh ?? false, allowStage1Shrink: true, requestedModel: undefined },
      );
    } finally {
      delete g.__p286_save_hook;
      if (originalRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
      else process.env.STAGE2_COVERAGE_RETRIES = originalRetries;
      if (originalWidth === undefined) delete process.env.ANALYZER_OLLAMA_CONCURRENCY;
      else process.env.ANALYZER_OLLAMA_CONCURRENCY = originalWidth;
    }
    await settleDetachedWrites();
    const after = await loadAnalysisCache(book.manuscriptId);
    const state = JSON.parse(readFileSync(join(book.bookDir, '.audiobook', 'state.json'), 'utf8'));
    return { events, stage2Calls, castCalls, after, state, job };
  }

  const endings = (events: Array<{ kind: string; code?: unknown }>) =>
    events
      .filter((e) => e.kind === 'result' || e.kind === 'error')
      .map((e) => (e.kind === 'error' ? `error:${String(e.code)}` : 'result'));

  it('#4031: a main run on an unparseable cast.json ends in the error terminal with the corrupt copy and writes nothing', async () => {
    const { PRIOR_CAST_CORRUPT_MESSAGE } = await import('../workspace/prior-cast-error.js');
    const book = makeBook('corrupt-cast', [{ id: 1, body: WORDED[1] }]);
    const castPath = join(book.bookDir, '.audiobook', 'cast.json');
    const carryPath = join(book.bookDir, '.audiobook', 'cast-reuse-carryover.json');
    writeFileSync(castPath, '{"characters": [');
    writeFileSync(carryPath, JSON.stringify({ characters: [{ id: 'stale', name: 'Stale' }] }));
    const r = await run(book);
    expect(endings(r.events)).toEqual(['error:cast-unreadable']);
    const err = r.events.find((e) => e.kind === 'error') as { message?: string; detail?: unknown };
    expect(err.message).toBe(PRIOR_CAST_CORRUPT_MESSAGE);
    expect(err.detail).toBeUndefined();
    expect(JSON.stringify(err)).not.toMatch(/[A-Za-z]:\\|[A-Za-z]:\/|\.audiobook/);
    expect(readFileSync(castPath, 'utf8')).toBe('{"characters": [');
    expect(r.castCalls).toEqual([]);
  });

  it('#4031 rule 8: Start fresh on an unparseable cast.json is refused too; it is no longer a way out of a corrupt cast', async () => {
    const book = makeBook('corrupt-cast-fresh', [{ id: 1, body: WORDED[1] }]);
    const castPath = join(book.bookDir, '.audiobook', 'cast.json');
    const carryPath = join(book.bookDir, '.audiobook', 'cast-reuse-carryover.json');
    const carry = JSON.stringify({ characters: [{ id: 'stale', name: 'Stale' }] });
    writeFileSync(castPath, '{"characters": [');
    writeFileSync(carryPath, carry);
    /* Start fresh used to rm cast.json and the carryover after its prior read, so a
       corrupt cast was recoverable by it. The read now refuses first. */
    await saveAnalysisCache(book.manuscriptId, { version: 2, chapters: { 1: takeOf(1, WORDED[1]) } });
    const r = await run(book, { fresh: true });
    expect(endings(r.events)).toEqual(['error:cast-unreadable']);
    expect(readFileSync(castPath, 'utf8')).toBe('{"characters": [');
    expect(readFileSync(carryPath, 'utf8')).toBe(carry);
    expect(r.castCalls).toEqual([]);
    /* The refusal precedes the cache discard: nothing was thrown away. */
    expect(r.after.chapters[1]).toEqual(takeOf(1, WORDED[1]));
  });

  it('M1: with no stage1, every failed chapter with a key — including [] — enters P at load', async () => {
    const chapters: BookChapter[] = [
      { id: 1, body: WORDED[1] },
      { id: 2, body: WORDED[2] },
      { id: 3, body: WORDED[3] },
      { id: 4, body: WORDED[4], excluded: true },
      { id: 5, body: WORDED[5] },
    ];
    const book = makeBook('m1', chapters);
    const attribution = { code: 'attribution-collapse', message: 'm', remediation: 'r', phase: 'attribution' as const };
    await saveAnalysisCache(book.manuscriptId, { version: 2,
      chapterCast: { 1: roster(), 2: roster(), 4: roster(), 5: roster() },
      chapters: { 1: takeOf(1, WORDED[1]), 2: [], 4: takeOf(4, WORDED[4]), 5: takeOf(5, WORDED[5]) },
      failedChapterIds: [1, 2, 4],
      failedChapterErrors: { '1': attribution, '2': attribution, '4': attribution },
    });
    /* Chapter 3's cast fails, so the run ends cast_incomplete before Phase 1:
       what P holds afterwards is what the load put there. */
    const r = await run(book, {
      stage1: (id) => (id === 3 ? Promise.reject(new Error('cast down')) : Promise.resolve({ characters: roster() })),
    });
    expect(endings(r.events)).toEqual(['error:cast_incomplete']);
    /* #3435 final review M5 — the main route's stop uses the same copy as the
       subset route's S5 stop: it becomes the top-bar pill's haltReason on every
       view, so it names the chapters and carries no "Retry below". */
    const { castIncompleteMessage } = await import('./analysis.js');
    const title3 = getManuscript(book.manuscriptId)!.chapterHints.find((h) => h.id === 3)!.title;
    expect(r.events.find((e) => e.kind === 'error')?.message).toBe(castIncompleteMessage([title3]));
    expect([...(r.after.pendingAttributionChapterIds ?? [])].sort()).toEqual([1, 2]);
    /* A pending take is never deleted. */
    expect(r.after.chapters[1]).toEqual(takeOf(1, WORDED[1]));
    expect(r.after.chapters[2]).toEqual([]);
  }, 60_000);

  it('decision H: stage1 on disk, X = {cast record, no take}: a main Resume attributes X, sends result and persists; X is current; a second main run replays X without an analyzer call for it, and the library reads cast_pending', async () => {
    const chapters: BookChapter[] = [
      { id: 1, body: WORDED[1] },
      { id: 2, body: WORDED[2] },
    ];
    const book = makeBook('decision-h', chapters);
    await saveAnalysisCache(book.manuscriptId, { version: 2,
      stage1: stage1For(chapters),
      chapterCast: { 1: roster(), 2: [] },
      chapters: { 1: takeOf(1, WORDED[1]) },
      failedChapterIds: [2],
      failedChapterErrors: { '2': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'cast' } },
    });
    const first = await run(book);
    expect(first.stage2Calls).toEqual([2]);
    expect(endings(first.events)).toEqual(['result']);
    expect(hasCurrentTake(first.after, 2)).toBe(true);
    expect(first.after.takesPersisted).toBe(true);

    const second = await run(book);
    expect(second.stage2Calls).toEqual([]);
    expect(endings(second.events)).toEqual(['result']);
    expect(hasCurrentTake(second.after, 2)).toBe(true);
    /* The library's analysis rule (scan.ts): complete, so it reads cast_pending. */
    expect(analysisCompleteFor(second.after, [1, 2])).toBe(true);
    expect(JSON.parse(readFileSync(castJsonPath(book.bookDir), 'utf8')).characters.length).toBeGreaterThan(0);
  }, 60_000);

  it('decision B: a worded chapter whose attribution returns [] is replayed as done on the next main run, keeps its flagged row, and the run sends result', async () => {
    const chapters: BookChapter[] = [
      { id: 1, body: WORDED[1] },
      { id: 2, body: WORDED[2] },
    ];
    const book = makeBook('decision-b', chapters);
    await saveAnalysisCache(book.manuscriptId, { version: 2,
      stage1: stage1For(chapters),
      chapterCast: { 1: roster(), 2: roster() },
      chapters: { 1: takeOf(1, WORDED[1]) },
    });
    const empty = async (id: number) => ({ sentences: id === 2 ? [] : takeOf(id, WORDED[id]) });
    const first = await run(book, { stage2: empty });
    expect(first.stage2Calls).toEqual([2]);
    expect(first.after.failedChapterIds).toEqual([2]);

    const second = await run(book, { stage2: empty });
    expect(second.stage2Calls).toEqual([]);
    expect(second.after.failedChapterIds).toEqual([2]);
    expect(endings(second.events)).toEqual(['result']);
  }, 60_000);

  it("a pending chapter's take survives the main roll and a rebuild", async () => {
    const chapters: BookChapter[] = [
      { id: 1, body: WORDED[1] },
      { id: 2, body: WORDED[2] },
    ];
    const book = makeBook('pending-roll', chapters);
    await saveAnalysisCache(book.manuscriptId, { version: 2,
      chapterCast: { 1: roster(), 2: roster() },
      chapters: { 2: takeOf(2, WORDED[2]) },
      failedChapterIds: [2],
      failedChapterErrors: {
        '2': { code: 'attribution-collapse', message: 'm', remediation: 'r', phase: 'attribution' },
      },
    });
    /* Pool width 1: chapter 1 is attributed (and rolls the edits) first; chapter
       2's re-attribution then throws, so its pending take is never replaced. */
    const r = await run(book, {
      stage2: async (id) => {
        if (id === 2) throw new Error('Phase 1 fails for chapter 2');
        return { sentences: takeOf(id, WORDED[id]) };
      },
    });
    expect(r.stage2Calls).toEqual([1, 2]);
    expect(r.after.pendingAttributionChapterIds).toEqual([2]);
    const edits = JSON.parse(readFileSync(manuscriptEditsJsonPath(book.bookDir), 'utf8')) as {
      sentences: SentenceOutput[];
    };
    expect(edits.sentences.filter((s) => s.chapterId === 2).map((s) => s.text)).toEqual([WORDED[2]]);

    const { rebuildCacheFromEdits } = await import('../store/analysis-cache-rebuild.js');
    await rebuildCacheFromEdits(book.manuscriptId, manuscriptEditsJsonPath(book.bookDir));
    const rebuilt = await loadAnalysisCache(book.manuscriptId);
    expect(rebuilt.chapters[2]?.map((s) => s.text)).toEqual([WORDED[2]]);
    expect(rebuilt.pendingAttributionChapterIds).toEqual([2]);
  }, 60_000);

  it('word-free short-circuit: no analyzer call, no flag, every bookkeeping step runs', async () => {
    const chapters: BookChapter[] = [
      { id: 1, body: WORDED[1] },
      { id: 2, body: WORD_FREE },
    ];
    const book = makeBook('word-free', chapters);
    const r = await run(book, { fresh: true });
    expect(r.stage2Calls).toEqual([1]);
    expect(r.events.filter((e) => e.kind === 'chapter-failed')).toEqual([]);
    expect(r.after.failedChapterIds ?? []).toEqual([]);
    expect(Object.hasOwn(r.after.chapters, 2)).toBe(true);
    expect(r.after.chapters[2]).toEqual([]);
    expect(r.after.stage2Durations?.[2]).toBeTypeOf('number');
    expect(endings(r.events)).toEqual(['result']);
    expect(r.after.takesPersisted).toBe(true);
  }, 60_000);

  it('M0 heals a legacy word-free attribution-incomplete record', async () => {
    const chapters: BookChapter[] = [
      { id: 1, body: WORDED[1] },
      { id: 2, body: WORD_FREE },
    ];
    const book = makeBook('m0-heal', chapters);
    await saveAnalysisCache(book.manuscriptId, { version: 2,
      stage1: stage1For(chapters),
      chapterCast: { 1: roster(), 2: roster() },
      chapters: { 1: takeOf(1, WORDED[1]), 2: [] },
      failedChapterIds: [2],
      failedChapterErrors: { '2': { code: 'attribution-incomplete', message: 'm', remediation: 'r' } },
    });
    const r = await run(book);
    expect(r.stage2Calls).toEqual([]);
    expect(r.after.failedChapterIds ?? []).toEqual([]);
    expect(r.after.failedChapterErrors?.['2']).toBeUndefined();
    expect(endings(r.events)).toEqual(['result']);
  }, 60_000);

  describe('#5197 — an ungrounded chapter is skipped, the main run continues', () => {
    const INVENTED =
      'The merchant ships of the northern fleet departed under a pale and silent moon.';
    const threeChapters = () => [1, 2, 3].map((id) => ({ id, body: WORDED[id] }));

    it('(a) records the chapter as failed, stores nothing for it, attributes the next one and sends result', async () => {
      const book = makeBook('ungrounded-skip', threeChapters());
      const r = await run(book, {
        stage2: async (id) => ({ sentences: takeOf(id, id === 2 ? INVENTED : WORDED[id]) }),
      });
      expect(r.stage2Calls).toEqual([1, 2, 3]);
      expect(endings(r.events)).toEqual(['result']);
      const failed = r.events.filter((e) => e.kind === 'chapter-failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ chapterId: 2, code: 'attribution-ungrounded', phase: 'attribution' });
      expect(r.events.indexOf(failed[0])).toBeLessThan(r.events.findIndex((e) => e.kind === 'result'));
      expect(hasCurrentTake(r.after, 2)).toBe(false);
      expect(Object.hasOwn(r.after.chapters, 2)).toBe(false);
      expect(r.after.failedChapterErrors?.['2']?.code).toBe('attribution-ungrounded');
      const NAMED =
        /^The analysis returned text that is not in chapter (".+"|2), so it was not saved, and nothing for that chapter was changed\.$/;
      expect((failed[0] as unknown as { message: string }).message).toMatch(NAMED);
      expect(r.after.failedChapterErrors?.['2']?.message).toMatch(NAMED);
      expect((failed[0] as unknown as { message: string }).message).not.toMatch(/had before/i);
      expect(r.after.failedChapterErrors?.['2']?.message).not.toMatch(/had before/i);
      expect(r.after.confirmReached).toBe(true);
      const result = r.events.find((e) => e.kind === 'result') as unknown as {
        response: { sentences: SentenceOutput[] };
      };
      expect([...new Set(result.response.sentences.map((s) => s.chapterId))]).toEqual([1, 3]);
      const edits = readFileSync(manuscriptEditsJsonPath(book.bookDir), 'utf8');
      expect(edits).toContain(WORDED[3]);
      expect(edits).not.toContain(INVENTED);
      expect(r.job.failingPhase).toBeUndefined();
    });

    describe('a skipped chapter keeps the saved sentences only when they are current', () => {
      const OLD_TWO = 'Old chapter two text from the manuscript before the re-parse, nowhere in this book.';
      const seed = (state: Record<string, unknown>) => {
        const book = makeBook('ungrounded-saved', threeChapters(), state);
        writeFileSync(
          join(book.bookDir, '.audiobook', 'manuscript-edits.json'),
          JSON.stringify({ sentences: [...takeOf(1, WORDED[1]), ...takeOf(2, OLD_TWO), ...takeOf(3, WORDED[3])] }),
        );
        return book;
      };
      const runSkip = (book: Book) =>
        run(book, { stage2: async (id) => ({ sentences: takeOf(id, id === 2 ? INVENTED : WORDED[id]) }) });
      const savedTexts = (book: Book, chapterId: number) =>
        (JSON.parse(readFileSync(manuscriptEditsJsonPath(book.bookDir), 'utf8')) as { sentences: SentenceOutput[] })
          .sentences.filter((s) => s.chapterId === chapterId)
          .map((s) => s.text);

      it('control: an unmarked book carries the saved sentences through the persist', async () => {
        const book = seed({});
        const r = await runSkip(book);
        expect(endings(r.events)).toEqual(['result']);
        expect(r.after.failedChapterErrors?.['2']?.code).toBe('attribution-ungrounded');
        expect(savedTexts(book, 2)).toEqual([OLD_TWO]);
      }, 60_000);

      it('edits keyed to an older chapter list (sentencesPredateChapters) are not carried', async () => {
        const book = seed({ sentencesPredateChapters: true });
        const r = await runSkip(book);
        expect(endings(r.events)).toEqual(['result']);
        expect(r.after.failedChapterErrors?.['2']?.code).toBe('attribution-ungrounded');
        expect(savedTexts(book, 2)).toEqual([]);
        expect(savedTexts(book, 3)).toEqual([WORDED[3]]);
      }, 60_000);

      /* #5197 — a run never starts on a snapshot it could not read: it refuses before any chapter,
         and manuscript-edits.json is left exactly as it was. */
      const editsPathOf = (book: Book) => join(book.bookDir, '.audiobook', 'manuscript-edits.json');
      for (const [label, flag, count] of [
        ['one unreadable edits read', '__analysis_test_edits_unreadable', 1],
        ['one thrown state.json read', '__analysis_test_state_read_throws', 1],
      ] as const) {
        it(`${label} at run start refuses the run and leaves manuscript-edits.json unchanged`, async () => {
          const book = seed({});
          const before = readFileSync(editsPathOf(book));
          (globalThis as Record<string, unknown>)[flag] = count;
          try {
            const r = await runSkip(book);
            expect(endings(r.events)).toEqual(['error:saved-edits-unreadable']);
            expect(r.stage2Calls).toEqual([]);
            const err = r.events.find((e) => e.kind === 'error') as unknown as { message: string };
            expect(err.message).toBe(FAILURE_REMEDIATIONS['saved-edits-unreadable'].userMessage);
            expect(readFileSync(editsPathOf(book)).equals(before)).toBe(true);
          } finally {
            delete (globalThis as Record<string, unknown>)[flag];
          }
        }, 60_000);
      }

      /* #5197 pass 5 - Start fresh has deleted the edits and has nothing to protect: a state.json
         read fault there does not refuse the run (and never says the saved edits were "not changed"). */
      it('Start fresh is not refused by a thrown state.json read', async () => {
        const book = seed({});
        (globalThis as Record<string, unknown>).__analysis_test_state_read_throws = 1;
        try {
          const r = await run(book, {
            fresh: true,
            stage2: async (id) => ({ sentences: takeOf(id, WORDED[id]) }),
          });
          expect(endings(r.events)).toEqual(['result']);
        } finally {
          delete (globalThis as Record<string, unknown>).__analysis_test_state_read_throws;
        }
      }, 60_000);

      it('control: with no edits file at all the run goes ahead (an absent file is not a fault)', async () => {
        const book = makeBook('ungrounded-absent', threeChapters());
        const r = await runSkip(book);
        expect(endings(r.events)).toEqual(['result']);
        expect(r.after.failedChapterErrors?.['2']?.code).toBe('attribution-ungrounded');
      }, 60_000);

      it('a corrupt edits file ends the run on the persist and is left as it was', async () => {
        const book = makeBook('ungrounded-corrupt', threeChapters());
        const corrupt = '{ "sentences": [';
        writeFileSync(manuscriptEditsJsonPath(book.bookDir), corrupt);
        const r = await runSkip(book);
        expect(endings(r.events)).toHaveLength(1);
        expect(endings(r.events)[0]).toMatch(/^error:/);
        expect(readFileSync(manuscriptEditsJsonPath(book.bookDir), 'utf8')).toBe(corrupt);
      }, 60_000);
    });

    it('(b) control: any other Phase-1 failure still halts the run', async () => {
      const book = makeBook('ungrounded-control', threeChapters());
      const r = await run(book, {
        stage2: async (id) => {
          if (id === 2) throw new Error('Phase 1 fails for chapter 2');
          return { sentences: takeOf(id, WORDED[id]) };
        },
      });
      const ends = endings(r.events);
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatch(/^error:/);
      expect(r.after.confirmReached).not.toBe(true);
      expect(r.stage2Calls).not.toContain(3);
    });
  });
  describe('#5197 — a skipped restructure-reset chapter keeps its carried script', () => {
    it('keeps the carried script in manuscript-edits.json', async () => {
      const chapters = [1, 2, 3].map((id) => ({ id, body: WORDED[id] }));
      const book = makeBook('reset-skip', chapters, { castConfirmed: true });
      const takes = { 1: takeOf(1, WORDED[1]), 2: takeOf(2, WORDED[2]), 3: takeOf(3, WORDED[3]) };
      writeFileSync(
        join(book.bookDir, '.audiobook', 'manuscript-edits.json'),
        JSON.stringify({ sentences: [...takes[1], ...takes[2], ...takes[3]] }),
      );
      await saveAnalysisCache(book.manuscriptId, {
        version: 2,
        stage1: stage1For(chapters),
        chapters: takes,
        takesPersisted: true,
        confirmReached: true,
        pendingAttributionChapterIds: [2],
        restructureResetChapterIds: [2],
      } as never);
      const INVENTED_RESET = 'The merchant ships of the northern fleet departed under a pale and silent moon.';
      const r = await run(book, {
        stage2: async () => ({ sentences: takeOf(2, INVENTED_RESET) }),
      });
      expect(endings(r.events)).toEqual(['result']);
      const edits = readFileSync(manuscriptEditsJsonPath(book.bookDir), 'utf8');
      expect(edits).toContain(WORDED[2]);
      expect(edits).not.toContain(INVENTED_RESET);
      expect(r.after.pendingAttributionChapterIds).toContain(2);
      expect(r.after.restructureResetChapterIds).toContain(2);
    }, 60_000);

    it('control: an ordinary pending chapter with a cached take is still left out of the result', async () => {
      const chapters = [1, 2, 3].map((id) => ({ id, body: WORDED[id] }));
      const book = makeBook('pending-skip', chapters, { castConfirmed: true });
      const takes = { 1: takeOf(1, WORDED[1]), 2: takeOf(2, WORDED[2]), 3: takeOf(3, WORDED[3]) };
      await saveAnalysisCache(book.manuscriptId, {
        version: 2,
        stage1: stage1For(chapters),
        chapters: takes,
        takesPersisted: true,
        confirmReached: true,
        pendingAttributionChapterIds: [2],
      } as never);
      const r = await run(book, {
        stage2: async () => ({
          sentences: takeOf(2, 'The merchant ships of the northern fleet departed under a pale and silent moon.'),
        }),
      });
      expect(endings(r.events)).toEqual(['result']);
      const result = r.events.find((e) => e.kind === 'result') as unknown as {
        response: { sentences: SentenceOutput[] };
      };
      expect([...new Set(result.response.sentences.map((s) => s.chapterId))]).toEqual([1, 3]);
      expect(r.after.pendingAttributionChapterIds).toContain(2);
    }, 60_000);
  });

  describe('takesPersisted / confirmReached', () => {
    const one: BookChapter[] = [{ id: 1, body: WORDED[1] }];

    it('false / absent after a Phase-1 completion; both true after a persist block that wrote state.json', async () => {
      const book = makeBook('flags-ok', one);
      const seenAtTakeSave: Array<{ takesPersisted?: boolean; confirmReached?: boolean }> = [];
      const r = await run(book, {
        fresh: true,
        saveHook: (c) => {
          if (c.chapters?.[1]) seenAtTakeSave.push({ takesPersisted: c.takesPersisted, confirmReached: c.confirmReached });
        },
      });
      expect(seenAtTakeSave[0]).toEqual({ takesPersisted: false, confirmReached: undefined });
      expect(endings(r.events)).toEqual(['result']);
      expect(r.after.takesPersisted).toBe(true);
      expect(r.after.confirmReached).toBe(true);
    }, 60_000);

    it('still false after attribution_drift (its try completes with state.json skipped)', async () => {
      const book = makeBook('flags-drift', one);
      const r = await run(book, {
        fresh: true,
        /* attributionDriftExceeded judges only a take of 100+ sentences. */
        stage2: async (id) => ({
          sentences: Array.from({ length: 120 }, (_, k) => ({
            id: id * 1000 + k + 1,
            chapterId: id,
            characterId: 'ghost',
            confidence: 0.9,
            /* The chapter's own text (#5145: a take that is not is not saved); the lines repeat. */
            text: WORDED[id],
          })),
        }),
      });
      expect(endings(r.events)).toEqual(['error:attribution_drift']);
      expect(r.after.takesPersisted).toBe(false);
      expect(r.after.confirmReached).toBeUndefined();
    }, 60_000);

    it('still false after a post-join overflow', async () => {
      const book = makeBook('flags-overflow', one);
      const { AnalyzerReasoningOverflowError } = await import('../analyzer/errors.js');
      const r = await run(book, {
        fresh: true,
        stage2: async (id, call) => {
          call.onReasoningOverflow?.(new AnalyzerReasoningOverflowError('gemini', 'm1', 8100));
          return { sentences: takeOf(id, WORDED[id]) };
        },
      });
      expect(endings(r.events)).toEqual(['error:analyzer-reasoning-overflow']);
      expect(r.after.takesPersisted).toBe(false);
      expect(r.after.confirmReached).toBeUndefined();
    }, 60_000);

    it('still false after a persist block whose state.json write failed', async () => {
      const book = makeBook('flags-swallowed', one);
      await saveAnalysisCache(book.manuscriptId, { version: 2, stage1: stage1For(one), chapterCast: { 1: roster() }, chapters: {} });
      (globalThis as Record<string, unknown>).__analysis_test_state_write_throws = true;
      const r = await run(book);
      /* #4031 R48 — the failed terminal record ends the job in an error (was `result`). */
      expect(endings(r.events)).toEqual(['error:unknown']);
      expect(r.after.takesPersisted).toBe(false);
      expect(r.after.confirmReached).toBeUndefined();
    }, 60_000);
  });

  it('O1: Start fresh on a castConfirmed book writes castConfirmed:false; the library reads analysing until the new run persists and the book is confirmed again', async () => {
    const chapters: BookChapter[] = [{ id: 1, body: WORDED[1] }];
    const book = makeBook('o1', chapters, { castConfirmed: true });
    let midRun: { castConfirmed?: boolean; complete: boolean; reached: boolean } | undefined;
    const r = await run(book, {
      fresh: true,
      saveHook: (c) => {
        if (midRun || !c.chapters?.[1]) return;
        const s = JSON.parse(readFileSync(join(book.bookDir, '.audiobook', 'state.json'), 'utf8'));
        const cache = { chapters: {}, ...c } as Parameters<typeof analysisCompleteFor>[0];
        midRun = {
          castConfirmed: s.castConfirmed,
          complete: analysisCompleteFor(cache, [1]),
          reached: reachedConfirm(s, cache),
        };
      },
    });
    /* While the new run is going the book reads analysing (scan.ts: !reachedConfirm && !complete). */
    expect(midRun).toEqual({ castConfirmed: false, complete: false, reached: false });
    expect(endings(r.events)).toEqual(['result']);
    expect(r.state.castConfirmed).toBe(false);
    expect(reachedConfirm(r.state, r.after)).toBe(true);
  }, 60_000);

  it.each([true, false])(
    'plan 289: Start fresh rotates state.json editEpoch (castConfirmed was %s)',
    async (wasConfirmed) => {
      const chapters: BookChapter[] = [{ id: 1, body: WORDED[1] }];
      const book = makeBook('epoch', chapters, { castConfirmed: wasConfirmed, editEpoch: 'ep_before' });
      const r = await run(book, { fresh: true });
      expect(r.state.editEpoch).toMatch(/^ep_/);
      expect(r.state.editEpoch).not.toBe('ep_before');
    },
    60_000,
  );

  it('the ETA counts a pending chapter as remaining', async () => {
    const chapters: BookChapter[] = [
      { id: 1, body: WORDED[1] },
      { id: 2, body: WORDED[2] },
      { id: 3, body: WORDED[3] },
    ];
    const book = makeBook('eta', chapters);
    await saveAnalysisCache(book.manuscriptId, {
      chapterCast: { 1: roster(), 2: roster(), 3: roster() },
      chapters: { 3: takeOf(3, WORDED[3]) },
      failedChapterIds: [3],
      failedChapterErrors: {
        '3': { code: 'attribution-collapse', message: 'm', remediation: 'r', phase: 'attribution' },
      },
    });
    const r = await run(book);
    const paceLines = r.events
      .filter((e) => e.kind === 'log' && /^Refined pace/.test(String(e.message)))
      .map((e) => String(e.message));
    /* After chapter 1 completes, chapter 2 (no take) and chapter 3 (pending) remain. */
    expect(paceLines[0]).toMatch(/remaining over 2 chapters\.$/);
  }, 60_000);

  it('the "Resuming" line counts current takes over non-excluded chapters', async () => {
    const chapters: BookChapter[] = [
      { id: 1, body: WORDED[1] },
      { id: 2, body: WORDED[2] },
      { id: 3, body: WORDED[3], excluded: true },
    ];
    const book = makeBook('resuming-count', chapters);
    await saveAnalysisCache(book.manuscriptId, {
      version: 2,
      stage1: stage1For(chapters),
      chapterCast: { 1: roster(), 2: roster(), 3: roster() },
      /* 1 is current; 2 is pending; 3 is excluded. */
      chapters: { 1: takeOf(1, WORDED[1]), 2: takeOf(2, WORDED[2]), 3: takeOf(3, WORDED[3]) },
      pendingAttributionChapterIds: [2],
    });
    const r = await run(book);
    const resuming = r.events
      .filter((e) => e.kind === 'log' && e.phaseId === 1 && /^Resuming — /.test(String(e.message)))
      .map((e) => String(e.message));
    /* The denominator is the non-excluded chapters, and the noun follows it. */
    expect(resuming).toEqual(['Resuming — 1 of 2 chapters already cached.']);
  }, 60_000);

  /* #3435 — the Phase-0 cast line counts the same way as the Phase-1 line: a
     failed cast's `[]` marker and an excluded chapter are not cached casts,
     and the noun follows the denominator. */
  it('the Phase-0 "Resuming" line counts non-failed casts over non-excluded chapters', async () => {
    const chapters: BookChapter[] = [
      { id: 1, body: WORDED[1] },
      { id: 2, body: WORDED[2] },
      { id: 3, body: WORDED[3], excluded: true },
    ];
    const book = makeBook('resuming-cast-count', chapters);
    await saveAnalysisCache(book.manuscriptId, {
      version: 2,
      /* 1 has its cast; 2's cast failed (the [] marker + a cast record); 3 is excluded. */
      chapterCast: { 1: roster(), 2: [], 3: roster() },
      chapters: {},
      failedChapterIds: [2],
      failedChapterErrors: { '2': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'cast' } },
    });
    const r = await run(book);
    const resuming = r.events
      .filter((e) => e.kind === 'log' && e.phaseId === 0 && /^Resuming — /.test(String(e.message)))
      .map((e) => String(e.message));
    expect(resuming).toEqual(['Resuming — 1 of 2 chapters already cached.']);
  }, 60_000);

  it("O1's state.json write goes through the verified book dir: a stale path now holding another book is not touched", async () => {
    const chapters: BookChapter[] = [{ id: 1, body: WORDED[1] }];
    const book = makeBook('o1-stale', chapters, { castConfirmed: true });
    /* The run's book path now holds a DIFFERENT book (its state.json carries
       another manuscriptId), as after an out-of-process move. */
    const statePath = join(book.bookDir, '.audiobook', 'state.json');
    const other = { ...JSON.parse(readFileSync(statePath, 'utf8')), manuscriptId: 'some-other-book' };
    writeFileSync(statePath, JSON.stringify(other));
    await run(book, { fresh: true });
    expect(JSON.parse(readFileSync(statePath, 'utf8')).castConfirmed).toBe(true);
  }, 60_000);

  it("Start fresh's file writes go through the verified book dir: a stale path now holding another book keeps its files", async () => {
    const chapters: BookChapter[] = [{ id: 1, body: WORDED[1] }];
    const book = makeBook('fresh-deletes-stale', chapters, { castConfirmed: true });
    const statePath = join(book.bookDir, '.audiobook', 'state.json');
    const other = { ...JSON.parse(readFileSync(statePath, 'utf8')), manuscriptId: 'some-other-book' };
    writeFileSync(statePath, JSON.stringify(other));
    const owned = [
      castJsonPath(book.bookDir),
      castReuseCarryoverJsonPath(book.bookDir),
      manuscriptEditsJsonPath(book.bookDir),
      castMergesJsonPath(book.bookDir),
      castMergeSuggestionsJsonPath(book.bookDir),
    ];
    /* Plan 291 rule 8: Start fresh now deletes only the edits file and clears the
       journal's refs (a rewrite). Seed the journal with a real ref so a write through
       the stale path would change its bytes; the other three are kept, never touched. */
    const journal = JSON.stringify({
      entries: [
        { ts: 't', kind: 'manual', sourceId: 'a', sourceName: 'A', targetId: 'b', affected: [{ chapterId: 1, sentenceId: 1 }] },
      ],
    });
    /* cast.json must parse: an unparseable one ends the run in `cast-unreadable`
       before the Start fresh block, which would make this test vacuous. */
    const cast = JSON.stringify({
      characters: [{ id: 'nova', name: 'Nova', role: 'character', color: '#abc', aliases: [] }],
    });
    const bytes = new Map<string, string>();
    for (const p of owned) {
      const content =
        p === castMergesJsonPath(book.bookDir) ? journal : p === castJsonPath(book.bookDir) ? cast : '{}';
      writeFileSync(p, content);
      bytes.set(p, content);
    }
    const stateBefore = readFileSync(statePath, 'utf8');
    const r = await run(book, { fresh: true });
    /* The run must have reached the Start fresh block (it ends on the stale
       state.json at its first verified write, not on an earlier error). */
    expect(r.events.some((e) => e.kind === 'error' && e.code === 'cast-unreadable')).toBe(false);
    for (const p of owned) expect(existsSync(p), p).toBe(true);
    for (const [p, content] of bytes) expect(readFileSync(p, 'utf8'), p).toBe(content);
    expect(readFileSync(statePath, 'utf8')).toBe(stateBefore);
  }, 60_000);

  describe('subset route (S9/S10, word-free)', () => {
    interface SubsetOpts extends Pick<RunOpts, 'stage2'> {
      /** Sees every cache save, with the running job and its manuscript record. */
      saveHook?: (c: SaveSnapshot, ctx: { job: AnalysisJob; record: { chapterHints: ChapterHint[] } }) => void;
      /** Sees every event the job sends, with the running job. */
      onEvent?: (ev: { kind: string; [k: string]: unknown }, job: AnalysisJob) => void;
    }
    async function runSubset(book: Book, targets: number[], opts: SubsetOpts = {}) {
      const stage2Calls: number[] = [];
      const body = (id: number) => book.chapters.find((c) => c.id === id)!.body;
      const phase1: Analyzer = {
        runStage1: unused,
        runStage1Chapter: unused,
        runStage2Chapter: async (_m, id, _p, call) => {
          stage2Calls.push(id);
          if (opts.stage2) return opts.stage2(id, call, 1);
          return { sentences: takeOf(id, body(id)) };
        },
        runEmotionChapter: unused,
        runScriptReviewChapter: unused,
        runStage3Chapter: unused,
        runAttributionEscalation: async () => null,
      };
      const phase0: Analyzer = {
        ...phase1,
        runStage1Chapter: async (): Promise<Stage1ChapterOutput> => ({ characters: roster() }),
        runStage2Chapter: () => Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
      };
      const g = globalThis as Record<string, unknown>;
      const events: Array<{ kind: string; [k: string]: unknown }> = [];
      const keepAlive = setInterval(() => {}, 1);
      clearInterval(keepAlive);
      const job: AnalysisJob = {
        controller: new AbortController(),
        subscribers: new Set([
          {
            send: (p: unknown) => {
              events.push(p as { kind: string });
              opts.onEvent?.(p as { kind: string }, job);
            },
            res: { end: () => {} },
            keepAlive,
          },
        ]),
        manuscriptId: book.manuscriptId,
        kind: 'subset',
        bookDir: book.bookDir,
        engine: 'gemini',
        replay: {
          logs: [],
          lastPhase: null,
          lastEta: null,
          lastCastUpdate: null,
          failedByChapterId: new Map(),
          lastSeriesPrior: null,
          warnings: new Map(),
        },
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;
      const originalRetries = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      const record = getManuscript(book.manuscriptId)!;
      if (opts.saveHook) {
        const hook = opts.saveHook;
        g.__p286_save_hook = (c: SaveSnapshot) => hook(c, { job, record });
      }
      try {
        await runSubsetAnalyzerJob(
          job,
          record as never,
          { analyzer: phase0, engine: 'gemini', model: 'm0', fallbackModel: null, fallbackEngine: null },
          { analyzer: phase1, engine: 'gemini', model: 'm1', fallbackModel: null, fallbackEngine: null },
          record.chapterHints.filter((c) => targets.includes(c.id)),
          false,
        );
      } finally {
        delete g.__p286_save_hook;
        if (originalRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
        else process.env.STAGE2_COVERAGE_RETRIES = originalRetries;
      }
      await settleDetachedWrites();
      const after = await loadAnalysisCache(book.manuscriptId);
      const readOr = (p: string) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : undefined);
      return {
        events,
        stage2Calls,
        after,
        state: readOr(join(book.bookDir, '.audiobook', 'state.json')) as Record<string, unknown>,
        cast: readOr(castJsonPath(book.bookDir)) as { characters: Array<Record<string, unknown>> } | undefined,
        edits: readOr(manuscriptEditsJsonPath(book.bookDir)) as { sentences: SentenceOutput[] } | undefined,
      };
    }

    it('a subset Retry on a word-free target makes no analyzer call and raises no flag', async () => {
      const chapters: BookChapter[] = [
        { id: 1, body: WORDED[1] },
        { id: 2, body: WORD_FREE },
      ];
      const book = makeBook('subset-word-free', chapters);
      await saveAnalysisCache(book.manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        stage1: stage1For(chapters),
        chapterCast: { 1: roster(), 2: roster() },
        chapters: { 1: takeOf(1, WORDED[1]) },
      });
      const r = await runSubset(book, [2]);
      expect(r.stage2Calls).toEqual([]);
      expect(r.events.filter((e) => e.kind === 'chapter-failed')).toEqual([]);
      expect(r.after.failedChapterIds ?? []).toEqual([]);
      expect(Object.hasOwn(r.after.chapters, 2)).toBe(true);
      expect(r.after.chapters[2]).toEqual([]);
    }, 60_000);

    it('a subset Retry takes the target out of P and saves takesPersisted:false with the take', async () => {
      const chapters: BookChapter[] = [
        { id: 1, body: WORDED[1] },
        { id: 2, body: WORDED[2] },
      ];
      const book = makeBook('subset-pending', chapters);
      await saveAnalysisCache(book.manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        stage1: stage1For(chapters),
        chapterCast: { 1: roster(), 2: roster() },
        chapters: { 1: takeOf(1, WORDED[1]), 2: takeOf(2, 'A stale pending take.') },
        pendingAttributionChapterIds: [2],
        takesPersisted: true,
      });
      let atTakeSave: { pending?: number[]; takesPersisted?: boolean } | undefined;
      const r = await runSubset(book, [2], {
        saveHook: (c) => {
          const snap = c as { chapters?: Record<number, SentenceOutput[]>; pendingAttributionChapterIds?: number[] };
          if (atTakeSave || snap.chapters?.[2]?.[0]?.text !== WORDED[2]) return;
          atTakeSave = { pending: snap.pendingAttributionChapterIds, takesPersisted: c.takesPersisted };
        },
      });
      expect(r.stage2Calls).toEqual([2]);
      expect(atTakeSave).toEqual({ pending: [], takesPersisted: false });
      expect(r.after.pendingAttributionChapterIds ?? []).not.toContain(2);
    }, 60_000);

    describe('subset result gate (S14, S14a, O2)', () => {
      const three: BookChapter[] = [
        { id: 1, body: WORDED[1] },
        { id: 2, body: WORDED[2] },
        { id: 3, body: WORDED[3] },
      ];
      /** Every chapter has a current take: a finished book. */
      const finishedCache = (chapters: BookChapter[]) => ({
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        stage1: stage1For(chapters),
        chapterCast: Object.fromEntries(chapters.map((c) => [c.id, roster()])),
        chapters: Object.fromEntries(chapters.map((c) => [c.id, takeOf(c.id, c.body)])),
      });
      /** Chapter 3 has no take. */
      const gapCache = () => {
        const c = finishedCache(three);
        delete (c.chapters as Record<number, unknown>)[3];
        return c;
      };
      const snapshotFile = (book: Book) => join(book.bookDir, '.audiobook', 'analysis-state.json');
      const writeSnapshot = (book: Book, kind: 'main' | 'subset') =>
        writeFileSync(
          snapshotFile(book),
          JSON.stringify({
            manuscriptId: book.manuscriptId,
            phaseId: 1,
            phaseLabel: 'x',
            phaseProgress: 0.5,
            state: kind === 'main' ? 'paused' : 'running',
            kind,
            lastTickAt: Date.now(),
            writtenAt: Date.now(),
          }),
        );
      const waitFor = async (pred: () => boolean, ms = 2_000) => {
        for (let t = 0; t < ms && !pred(); t += 25) await new Promise((r) => setTimeout(r, 25));
      };
      const endings = (events: Array<{ kind: string; code?: unknown }>) =>
        events
          .filter((e) => e.kind === 'result' || e.kind === 'error')
          .map((e) => (e.kind === 'error' ? `error:${String(e.code)}` : 'result'));

      it('a finished-book Retry sends result, sets takesPersisted, and deletes a subset-kind snapshot but not a main-kind one', async () => {
        const subsetBook = makeBook('gate-snap-subset', three);
        await saveAnalysisCache(subsetBook.manuscriptId, finishedCache(three));
        writeSnapshot(subsetBook, 'subset');
        const r = await runSubset(subsetBook, [2]);
        expect(endings(r.events)).toEqual(['result']);
        expect(r.after.takesPersisted).toBe(true);
        await waitFor(() => !existsSync(snapshotFile(subsetBook)));
        expect(existsSync(snapshotFile(subsetBook))).toBe(false);

        const mainBook = makeBook('gate-snap-main', three);
        await saveAnalysisCache(mainBook.manuscriptId, finishedCache(three));
        /* Written at the loop's save of the target's take: the subset's own
           running snapshot (its first phase tick) has landed by then, and the
           throttle keeps a second one from overwriting this main-kind file. */
        let wroteMain = false;
        const m = await runSubset(mainBook, [2], {
          saveHook: (c) => {
            if (wroteMain || c.takesPersisted !== false) return;
            wroteMain = true;
            writeSnapshot(mainBook, 'main');
          },
        });
        expect(wroteMain).toBe(true);
        expect(endings(m.events)).toEqual(['result']);
        await new Promise((res) => setTimeout(res, 300));
        expect(JSON.parse(readFileSync(snapshotFile(mainBook), 'utf8')).kind).toBe('main');
      }, 60_000);

      /* Both shapes, Pause at the target's take save (before the loop ends): the
         post-loop check stops the run. On the unfinished book (chapter 3 has no
         take) S14 would otherwise end it `resume_required`. The fold-window
         Pause, which only the pre-persist check catches, is the next test. */
      for (const [shape, seed] of [
        ['a finished book', () => finishedCache(three)],
        ['an unfinished book', () => gapCache()],
      ] as const) {
        it(`A18 (S14a): a Pause that lands after the subset loop ends the job aborted, with no persist and no result (${shape})`, async () => {
          const book = makeBook(`gate-s14a-${shape.split(' ')[1]}`, three);
          await saveAnalysisCache(book.manuscriptId, seed());
          let paused = false;
          const r = await runSubset(book, [2], {
            saveHook: (c, { job }) => {
              /* The loop's own save of the last target's take: its model call is
                 over, so the Pause lands after the loop's last abort-aware step. */
              const take = (c.chapters as Record<number, SentenceOutput[]> | undefined)?.[2];
              if (!paused && take?.[0]?.text === WORDED[2] && c.takesPersisted === false) {
                paused = true;
                job.controller.abort();
              }
            },
          });
          expect(paused).toBe(true);
          expect(r.stage2Calls).toEqual([2]);
          expect(endings(r.events)).toEqual(['error:aborted']);
          expect(r.state.analysisProvenance).toBeUndefined();
          expect(r.after.takesPersisted).toBe(false);
        }, 60_000);
      }

      it('A18 (S14a): a Pause that lands in the fold window, after the post-loop check, ends the job aborted with no persist and no result', async () => {
        const book = makeBook('gate-s14a-fold', three);
        /* A cast member with verifiable evidence but no attributed lines: the
           fold drops it and logs "Dropped 1 non-speaking character", which is
           sent between the post-loop check and the persist. */
        const silent: CharacterOutput = {
          id: 'mara',
          name: 'Mara',
          role: 'character',
          color: '#abc',
          evidence: [{ quote: 'Mara opened the door' }],
        };
        await saveAnalysisCache(book.manuscriptId, {
          ...finishedCache(three),
          chapterCast: { 1: [...roster(), silent], 2: roster(), 3: roster() },
        });
        let paused = false;
        const r = await runSubset(book, [2], {
          onEvent: (ev, job) => {
            if (!paused && ev.kind === 'log' && /^Dropped \d+ non-speaking/.test(String(ev.message))) {
              paused = true;
              job.controller.abort();
            }
          },
        });
        expect(paused).toBe(true);
        expect(endings(r.events)).toEqual(['error:aborted']);
        expect(r.state.analysisProvenance).toBeUndefined();
        expect(r.after.takesPersisted).toBe(false);
      }, 60_000);

      it('decision F: an interrupted Re-analyse on a castConfirmed book (S11) leaves the library status unchanged and lists the chapter in unattributedChapterIds or failedChapterErrors', async () => {
        const book = makeBook('gate-decision-f', three, { castConfirmed: true });
        await saveAnalysisCache(book.manuscriptId, { ...finishedCache(three), takesPersisted: true, confirmReached: true });
        const r = await runSubset(book, [2], {
          stage2: async () => {
            throw new Error('Phase 1 fails for chapter 2');
          },
        });
        expect(endings(r.events)).toHaveLength(1);
        expect(endings(r.events)[0]).toMatch(/^error:/);
        expect(r.state.castConfirmed).toBe(true);
        /* The library's rule (scan.ts): a book that has reached Confirm is never demoted. */
        expect(reachedConfirm(r.state, r.after)).toBe(true);
        const listed = !hasCurrentTake(r.after, 2) || Object.hasOwn(r.after.failedChapterErrors ?? {}, '2');
        expect(listed).toBe(true);
        expect(r.after.failedChapterErrors?.['2']).toMatchObject({ phase: 'attribution' });
      }, 60_000);

      it('O2: on a castConfirmed book with another chapter lacking a current take, a Re-analyse of ch2 sends result and persists (state.json, cast.json, edits); the other chapter stays in unattributedChapterIds', async () => {
        const book = makeBook('gate-o2', three, { castConfirmed: true });
        await saveAnalysisCache(book.manuscriptId, gapCache());
        const r = await runSubset(book, [2]);
        expect(r.stage2Calls).toEqual([2]);
        expect(endings(r.events)).toEqual(['result']);
        expect(r.state.analysisProvenance).toBeDefined();
        expect(r.cast?.characters.some((c) => Number(c.lines ?? 0) > 0)).toBe(true);
        expect(r.edits?.sentences.some((s) => s.chapterId === 2)).toBe(true);
        expect(r.after.takesPersisted).toBe(true);
        expect(hasCurrentTake(r.after, 3)).toBe(false);
      }, 60_000);

      /* #3435 final review M2 — a pending take is never stitched: O2 passes the
         gate on a book past Confirm, and the stitch then took cachedChapters for
         every hint, a P take included. */
      it('O2: a pending (P) take on another chapter is not stitched into the result or the edits, and stays unattributed', async () => {
        const book = makeBook('gate-o2-pending', three, { castConfirmed: true });
        const seed = finishedCache(three);
        await saveAnalysisCache(book.manuscriptId, { ...seed, pendingAttributionChapterIds: [3] });
        const r = await runSubset(book, [2]);
        expect(endings(r.events)).toEqual(['result']);
        const result = r.events.find((e) => e.kind === 'result') as unknown as {
          response: { sentences: Array<{ chapterId: number }> };
        };
        /* Control: the current takes are stitched. */
        expect(result.response.sentences.some((s) => s.chapterId === 1)).toBe(true);
        expect(result.response.sentences.some((s) => s.chapterId === 3)).toBe(false);
        expect(r.edits?.sentences.some((s) => s.chapterId === 3)).toBe(false);
        expect(hasCurrentTake(r.after, 3)).toBe(false);
      }, 60_000);

      it('O2 control: on a book that has not reached Confirm, the same Retry still ends resume_required', async () => {
        const book = makeBook('gate-o2-control', three);
        await saveAnalysisCache(book.manuscriptId, gapCache());
        const r = await runSubset(book, [2]);
        expect(r.stage2Calls).toEqual([2]);
        expect(endings(r.events)).toEqual(['error:resume_required']);
        expect(r.state.analysisProvenance).toBeUndefined();
        expect(r.after.takesPersisted).toBe(false);
        expect(r.after.confirmReached).toBeUndefined();
      }, 60_000);

      /* #5197 — chapter 3 has no take, and the record says why. */
      const gapCacheFailedWith = (code: string) => ({
        ...gapCache(),
        failedChapterIds: [3],
        failedChapterErrors: { '3': { code, message: 'm', remediation: 'r', phase: 'attribution' as const } },
      });

      it('#5197: a Retry reaches Confirm when the only other take-less chapter is attribution-ungrounded', async () => {
        const book = makeBook('gate-ungrounded', three);
        await saveAnalysisCache(book.manuscriptId, gapCacheFailedWith('attribution-ungrounded'));
        const r = await runSubset(book, [2]);
        expect(endings(r.events)).toEqual(['result']);
        expect(r.after.confirmReached).toBe(true);
        expect(r.after.takesPersisted).toBe(true);
        expect(hasCurrentTake(r.after, 3)).toBe(false);
        expect(r.after.failedChapterErrors?.['3']?.code).toBe('attribution-ungrounded');
      }, 60_000);

      it('#5197 control: any other failure record on the take-less chapter still ends resume_required', async () => {
        const book = makeBook('gate-other-failure', three);
        await saveAnalysisCache(book.manuscriptId, gapCacheFailedWith('analyzer-timeout'));
        const r = await runSubset(book, [2]);
        expect(endings(r.events)).toEqual(['error:resume_required']);
        expect(r.after.confirmReached).toBeUndefined();
        expect(r.after.takesPersisted).toBe(false);
      }, 60_000);

      it('#5197: an ungrounded target is skipped, keeps its prior take, and the subset run carries on to result', async () => {
        const book = makeBook('gate-skip-ungrounded', three);
        await saveAnalysisCache(book.manuscriptId, finishedCache(three));
        let seenJob: AnalysisJob | undefined;
        const r = await runSubset(book, [1, 2], {
          stage2: async (id) => ({
            sentences:
              id === 1
                ? takeOf(1, 'The merchant ships of the northern fleet departed under a pale and silent moon.')
                : takeOf(2, WORDED[2]),
          }),
          onEvent: (_ev, job) => {
            seenJob = job;
          },
        });
        expect(r.stage2Calls).toEqual([1, 2]);
        expect(r.events.filter((e) => e.kind === 'chapter-failed' && e.chapterId === 1).map((e) => e.code)).toEqual([
          'attribution-ungrounded',
        ]);
        expect(endings(r.events)).toEqual(['result']);
        expect(r.after.chapters[1]).toEqual(takeOf(1, WORDED[1]));
        expect(seenJob).toBeDefined();
        expect(seenJob?.failingPhase).toBeUndefined();
      }, 60_000);

      it('#5197 control: any other Phase-1 failure still halts the subset run', async () => {
        const book = makeBook('gate-other-throw', three);
        await saveAnalysisCache(book.manuscriptId, finishedCache(three));
        const r = await runSubset(book, [1, 2], {
          stage2: async (id) => {
            if (id === 1) throw new Error('boom');
            return { sentences: takeOf(2, WORDED[2]) };
          },
        });
        expect(endings(r.events)).toHaveLength(1);
        expect(endings(r.events)[0]).toMatch(/^error:/);
        expect(r.stage2Calls).toEqual([1]);
      }, 60_000);

      it('hint snapshot: a mid-run Exclude is ignored by S14', async () => {
        const book = makeBook('gate-hint-snapshot', three);
        await saveAnalysisCache(book.manuscriptId, gapCache());
        let excluded = false;
        const r = await runSubset(book, [2], {
          saveHook: (c) => {
            const take = (c.chapters as Record<number, SentenceOutput[]> | undefined)?.[2];
            /* The loop's save of the target's new take (S9 sets takesPersisted false). */
            if (excluded || take?.[0]?.text !== WORDED[2] || c.takesPersisted !== false) return;
            excluded = true;
            /* What the exclude toggle does to the store (book-state.ts): it puts
               a whole new record and leaves the run's own record object alone. */
            const live = getManuscript(book.manuscriptId)!;
            putManuscript({
              ...live,
              chapterHints: live.chapterHints.map((h) => (h.id === 3 ? { ...h, excluded: true } : h)),
            });
          },
        });
        expect(excluded).toBe(true);
        expect(endings(r.events)).toEqual(['error:resume_required']);
      }, 60_000);
    });
  });

  it('a main run on a confirmed book keeps the designed voice fields (invariant 6)', async () => {
    const chapters: BookChapter[] = [
      { id: 1, body: WORDED[1] },
      { id: 2, body: WORDED[2] },
    ];
    const book = makeBook('invariant-6', chapters, { castConfirmed: true });
    await saveAnalysisCache(book.manuscriptId, {
      stage1: stage1For(chapters),
      chapterCast: { 1: roster(), 2: roster() },
      chapters: { 1: takeOf(1, WORDED[1]) },
    });
    writeFileSync(
      castJsonPath(book.bookDir),
      JSON.stringify({
        characters: [
          {
            ...roster()[0],
            voiceUuid: 'designed-voice-1',
            voiceState: 'designed',
            overrideTtsVoices: { qwen: { name: 'designed-voice-1' } },
          },
        ],
      }),
    );
    const r = await run(book);
    expect(endings(r.events)).toEqual(['result']);
    const narrator = JSON.parse(readFileSync(castJsonPath(book.bookDir), 'utf8')).characters.find(
      (c: { id: string }) => c.id === 'narrator',
    );
    expect(narrator).toMatchObject({
      voiceUuid: 'designed-voice-1',
      voiceState: 'designed',
      overrideTtsVoices: { qwen: { name: 'designed-voice-1' } },
    });
  }, 60_000);
});

/* #4031 — the dedup pass's suggestions honour the user's SAME-BOOK declines, wired
   through the REAL jobs. The record carries a bookId (the predicate unit tests
   below cannot see the route pass the wrong or an undefined one). The prior cast
   holds both rows under the ids the run mints (no remap), so only the `declined`
   wiring can keep the Оля / Ольга pair out of the suggestions file; the control
   case proves the fixture does suggest it. */
const DECLINE_BOOK_ID = 'b_decline_wiring_test';

async function suggestedPairsAfterJob(
  kind: 'main' | 'subset',
  edges: { olya?: unknown[]; olga?: unknown[] },
): Promise<string[]> {
  const BODY =
    '“Are you sure this will work,” Оля asked.\n\n“I am certain of it,” Ольга replied.\n\n“Let us proceed,” Ольга added.';
  const stage1Roster = (): CharacterOutput[] => [
    { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
    { id: 'olya', name: 'Оля', role: 'supporting', color: '#222222', gender: 'female', evidence: [{ quote: 'Оля asked' }] },
    { id: 'olga', name: 'Ольга', role: 'lead', color: '#111111', gender: 'female', evidence: [{ quote: 'Ольга replied' }] },
  ];
  const sentencesFor = (chapterId: number): SentenceOutput[] => [
    { id: chapterId * 100 + 1, chapterId, characterId: 'olya', confidence: 0.9, text: 'Are you sure this will work' },
    { id: chapterId * 100 + 2, chapterId, characterId: 'olga', confidence: 0.9, text: 'I am certain of it' },
    { id: chapterId * 100 + 3, chapterId, characterId: 'olga', confidence: 0.9, text: 'Let us proceed' },
  ];
  const phase0Analyzer: Analyzer = {
    runStage1: () => Promise.reject(new Error('not used')),
    async runStage1Chapter(): Promise<Stage1ChapterOutput> {
      return { characters: stage1Roster() };
    },
    runStage2Chapter: () => Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.reject(new Error('not used')),
  };
  const phase1Analyzer: Analyzer = {
    runStage1: () => Promise.reject(new Error('not used')),
    runStage1Chapter: () => Promise.reject(new Error('Phase-1 analyzer does not run Phase-0 calls')),
    async runStage2Chapter(_m: string, chapterId: number, _p: string, _c: StageCall): Promise<Stage2ChapterOutput> {
      return { sentences: sentencesFor(chapterId) };
    },
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.reject(new Error('no flagged windows')),
  };
  const select = (analyzer: Analyzer, model: string): AnalyzerSelection => ({
    analyzer,
    engine: 'gemini',
    model,
    fallbackModel: null,
    fallbackEngine: null,
  });

  const manuscriptId = `test-decline-suggestions-${kind}-${Date.now()}-${Math.random()}`;
  const bookDir = mkdtempSync(join(tmpdir(), 'audiobook-decline-suggestions-test-'));
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
  process.env.STAGE2_COVERAGE_RETRIES = '0';
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: DECLINE_BOOK_ID,
      language: 'en',
      manuscriptId,
      title: 'Decline Suggestions Test Book',
      author: 'Test Author',
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.md',
      castConfirmed: false,
      chapters: [
        { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
        { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
        { id: 3, title: 'Chapter Three', slug: '03-chapter-three' },
      ],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  const chapterHints: ChapterHint[] = [
    { id: 1, title: 'Chapter One', body: BODY },
    { id: 2, title: 'Chapter Two', body: BODY },
    { id: 3, title: 'Chapter Three', body: BODY },
  ];
  putManuscript({
    manuscriptId,
    bookId: DECLINE_BOOK_ID,
    format: 'plaintext',
    title: 'Decline Suggestions Test Book',
    wordCount: 100,
    byteSize: 1000,
    uploadedAt: new Date().toISOString(),
    sourceText: chapterHints.map((c) => c.body).join('\n\n'),
    chapterHints,
    bookDir,
  });
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [
        { id: 'olya', name: 'Оля', ...(edges.olya ? { notLinkedTo: edges.olya } : {}) },
        { id: 'olga', name: 'Ольга', ...(edges.olga ? { notLinkedTo: edges.olga } : {}) },
      ],
    }),
  );
  const phase0Selection = select(phase0Analyzer, 'phase0-model');
  const phase1Selection = select(phase1Analyzer, 'phase1-model');
  const replay = {
    logs: [],
    lastPhase: null,
    lastEta: null,
    lastCastUpdate: null,
    failedByChapterId: new Map(),
    lastSeriesPrior: null,
    warnings: new Map(),
  };
  try {
    const recordRef = getManuscript(manuscriptId);
    if (!recordRef) throw new Error('stub manuscript not found');
    if (kind === 'main') {
      (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = phase1Selection;
      const job = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'main',
        bookDir,
        engine: 'gemini',
        replay,
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;
      await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
        requestedFresh: false,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
    } else {
      await saveAnalysisCache(manuscriptId, {
        version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
        chapters: {},
        stage1: {
          characters: stage1Roster(),
          chapters: chapterHints.map((c) => ({ id: c.id, title: c.title })),
        },
      });
      const job = {
        controller: new AbortController(),
        subscribers: new Set(),
        manuscriptId,
        kind: 'subset',
        subsetChapterIds: chapterHints.map((c) => c.id),
        bookDir,
        engine: 'gemini',
        replay,
        lastDiskWriteAt: 0,
      } as unknown as AnalysisJob;
      await runSubsetAnalyzerJob(job, recordRef as never, phase0Selection, phase1Selection, recordRef.chapterHints, true);
    }
    const file = await loadSuggestions(bookDir);
    return file.suggestions.map((s) => [s.sourceId, s.targetId].sort().join('|'));
  } finally {
    delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
    removeManuscript(manuscriptId);
    await clearAnalysisCache(manuscriptId);
    rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
  }
}

describe.each(['main', 'subset'] as const)(
  'dedup suggestions honour same-book declines (#4031) - %s job',
  (kind) => {
    it('control: with no edge the pair IS suggested', async () => {
      expect(await suggestedPairsAfterJob(kind, {})).toContain('olga|olya');
    }, 120_000);

    it('a same-book {bookId, characterId} edge suppresses the suggestion', async () => {
      const pairs = await suggestedPairsAfterJob(kind, {
        olya: [{ bookId: DECLINE_BOOK_ID, characterId: 'olga' }],
      });
      expect(pairs).not.toContain('olga|olya');
    }, 120_000);

    it('a cross-book edge naming the same slug id does NOT suppress it', async () => {
      const pairs = await suggestedPairsAfterJob(kind, {
        olya: [{ bookId: 'some-other-book', characterId: 'olga' }],
      });
      expect(pairs).toContain('olga|olya');
    }, 120_000);

    it('an edge naming no book (object or legacy string) counts as same-book', async () => {
      expect(await suggestedPairsAfterJob(kind, { olya: [{ characterId: 'olga' }] })).not.toContain('olga|olya');
      expect(await suggestedPairsAfterJob(kind, { olga: ['olya'] })).not.toContain('olga|olya');
    }, 120_000);
  },
);

describe('sameBookDeclinePredicate (#4031)', () => {
  const rows = [
    { id: 'olya', notLinkedTo: [{ bookId: 'book-b', characterId: 'olga' }] },
    { id: 'olga' },
  ];

  it('ignores a cross-book edge: the other book olga is not this book olga', () => {
    expect(sameBookDeclinePredicate(rows, 'book-a')('olya', 'olga')).toBe(false);
  });

  it('counts a same-book edge, from either side', () => {
    const declined = sameBookDeclinePredicate(
      [{ id: 'olya', notLinkedTo: [{ bookId: 'book-a', characterId: 'olga' }] }, { id: 'olga' }],
      'book-a',
    );
    expect(declined('olya', 'olga')).toBe(true);
    expect(declined('olga', 'olya')).toBe(true);
    expect(declined('olya', 'marlo')).toBe(false);
  });

  it('counts a legacy string entry and an object entry with no bookId as same-book', () => {
    expect(sameBookDeclinePredicate([{ id: 'olya', notLinkedTo: ['olga'] }], 'book-a')('olya', 'olga')).toBe(true);
    expect(
      sameBookDeclinePredicate([{ id: 'olya', notLinkedTo: [{ characterId: 'olga' }] }], 'book-a')('olya', 'olga'),
    ).toBe(true);
  });

  it('with no job bookId, only an entry that names no book counts', () => {
    expect(sameBookDeclinePredicate(rows, undefined)('olya', 'olga')).toBe(false);
    expect(sameBookDeclinePredicate([{ id: 'olya', notLinkedTo: ['olga'] }], undefined)('olya', 'olga')).toBe(true);
  });
});

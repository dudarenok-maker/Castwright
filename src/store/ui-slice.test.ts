// Pairs with docs/features/archive/00-stage-machine.md, docs/features/archive/01-hash-router.md

import { describe, expect, it } from 'vitest';
import {
  uiSlice,
  uiActions,
  selectPhaseModelPick,
  selectActivePreviewStub,
  type UiState,
} from './ui-slice';
import { stageToHash } from '../lib/router';
import type { Stage } from '../lib/types';

import { DEFAULT_MODEL } from '../lib/models';
import { DEFAULT_TTS_MODEL } from '../lib/tts-models';

const baseState = (stage: Stage): UiState => ({
  stage,
  currentTrack: null,
  matchDetailFor: null,
  regenChapter: null,
  regenInitialScope: null,
  regenCharacterCtx: null,
  previewRegen: null,
  openRevision: null,
  revisionOpInFlight: false,
  revisionOpsInFlight: 0,
  staleAudio: null,
  revisionHistoryFor: null,
  showDriftReport: false,
  driftReportCharacterFilter: null,
  driftReportScope: 'book',
  selectedModel: DEFAULT_MODEL,
  ttsModelKey: DEFAULT_TTS_MODEL,
  selectedModelExplicit: false,
  ttsModelKeyExplicit: false,
  themeOverride: null,
  reuploadingBookId: null,
  queueModalOpen: false,
  rebaselineModalOpen: false,
  rebaselineBookId: null,
  startGenPrompt: null,
  voiceReadinessGate: null,
  cloneReadinessGate: null,
  startGenerationPending: false,
  analyzerPhasePicks: {},
  restructuringBooks: {},
  restructureEpochs: {},
});

describe('uiSlice — openBook status→stage routing', () => {
  it('analysing → analysing stage', () => {
    const next = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.openBook({ id: 'ns', status: 'analysing', manuscriptId: 'm1' }),
    );
    expect(next.stage).toEqual({ kind: 'analysing', bookId: 'ns', manuscriptId: 'm1' });
  });

  it('cast_pending → confirm stage', () => {
    const next = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.openBook({ id: 'ns', status: 'cast_pending' }),
    );
    expect(next.stage).toEqual({ kind: 'confirm', bookId: 'ns', openProfileId: null });
  });

  it('complete → ready stage on listen view', () => {
    const next = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.openBook({ id: 'ns', status: 'complete' }),
    );
    expect(next.stage).toMatchObject({
      kind: 'ready',
      bookId: 'ns',
      view: 'listen',
      currentChapterId: 3,
      openProfileId: null,
    });
  });

  it('generating → ready stage on generate view', () => {
    const next = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.openBook({ id: 'ns', status: 'generating' }),
    );
    expect(next.stage).toMatchObject({ kind: 'ready', bookId: 'ns', view: 'generate' });
  });

  it('voices_pending → ready stage on cast view', () => {
    const next = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.openBook({ id: 'ns', status: 'voices_pending' }),
    );
    expect(next.stage).toMatchObject({ kind: 'ready', bookId: 'ns', view: 'cast' });
  });

  it('unknown status falls back to cast view', () => {
    const next = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.openBook({ id: 'ns', status: 'something-else' }),
    );
    expect(next.stage).toMatchObject({ kind: 'ready', bookId: 'ns', view: 'cast' });
  });
});

describe('uiSlice — stage transition guards', () => {
  it('manuscriptUploaded only fires from upload stage', () => {
    const fromUpload = uiSlice.reducer(
      baseState({ kind: 'upload' }),
      uiActions.manuscriptUploaded({ bookId: 'ns', manuscriptId: 'm1' }),
    );
    expect(fromUpload.stage).toEqual({ kind: 'analysing', bookId: 'ns', manuscriptId: 'm1' });

    const fromBooks = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.manuscriptUploaded({ bookId: 'ns', manuscriptId: 'm1' }),
    );
    expect(fromBooks.stage).toEqual({ kind: 'books' });
  });

  it('analysisComplete only fires from analysing stage', () => {
    const fromAnalysing = uiSlice.reducer(
      baseState({ kind: 'analysing', bookId: 'ns', manuscriptId: 'm1' }),
      uiActions.analysisComplete({ bookId: 'ns' }),
    );
    expect(fromAnalysing.stage).toEqual({ kind: 'confirm', bookId: 'ns', openProfileId: null });

    const fromUpload = uiSlice.reducer(
      baseState({ kind: 'upload' }),
      uiActions.analysisComplete({ bookId: 'ns' }),
    );
    expect(fromUpload.stage).toEqual({ kind: 'upload' });
  });

  it('confirmCast only fires from confirm stage', () => {
    const fromConfirm = uiSlice.reducer(
      baseState({ kind: 'confirm', bookId: 'ns', openProfileId: null }),
      uiActions.confirmCast(),
    );
    expect(fromConfirm.stage).toMatchObject({
      kind: 'ready',
      bookId: 'ns',
      view: 'cast',
      currentChapterId: 3,
    });

    const fromAnalysing = uiSlice.reducer(
      baseState({ kind: 'analysing', bookId: 'ns', manuscriptId: 'm1' }),
      uiActions.confirmCast(),
    );
    expect(fromAnalysing.stage).toEqual({ kind: 'analysing', bookId: 'ns', manuscriptId: 'm1' });
  });
});

describe('uiSlice — fe-46 startGenPrompt + voiceReadinessGate', () => {
  it('openStartGenPrompt with no payload opens with fallbackConfirmed undefined', () => {
    const s = uiSlice.reducer(baseState({ kind: 'books' }), uiActions.openStartGenPrompt());
    expect(s.startGenPrompt).toEqual({ fallbackConfirmed: undefined });
  });

  it('openStartGenPrompt({fallbackConfirmed:true}) persists on state', () => {
    const s = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.openStartGenPrompt({ fallbackConfirmed: true }),
    );
    expect(s.startGenPrompt).toEqual({ fallbackConfirmed: true });
  });

  it('closeStartGenPrompt clears it back to null', () => {
    let s = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.openStartGenPrompt({ fallbackConfirmed: true }),
    );
    s = uiSlice.reducer(s, uiActions.closeStartGenPrompt());
    expect(s.startGenPrompt).toBeNull();
  });

  it('openVoiceReadinessGate / closeVoiceReadinessGate', () => {
    let s = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.openVoiceReadinessGate({ bookId: 'b1' }),
    );
    expect(s.voiceReadinessGate).toEqual({ bookId: 'b1' });
    s = uiSlice.reducer(s, uiActions.closeVoiceReadinessGate());
    expect(s.voiceReadinessGate).toBeNull();
  });
});

describe('uiSlice — hydrateFromUrl + stageToHash round-trip', () => {
  const stages: Stage[] = [
    { kind: 'books' },
    { kind: 'upload' },
    { kind: 'voices' },
    { kind: 'changelog' },
    { kind: 'account' },
    { kind: 'confirm', bookId: 'ns', openProfileId: null },
    { kind: 'confirm', bookId: 'ns', openProfileId: 'halloran' },
    { kind: 'ready', bookId: 'ns', view: 'manuscript', currentChapterId: 3, openProfileId: null },
    { kind: 'ready', bookId: 'ns', view: 'cast', currentChapterId: 5, openProfileId: 'halloran' },
  ];

  it('hydrateFromUrl with a well-formed Stage sets state.stage to that exact value', () => {
    for (const stage of stages) {
      const next = uiSlice.reducer(baseState({ kind: 'books' }), uiActions.hydrateFromUrl(stage));
      expect(next.stage).toEqual(stage);
      // And stageToHash is callable on each variant without throwing.
      expect(typeof stageToHash(stage)).toBe('string');
    }
  });

  it('hydrateFromUrl with a stage missing kind is rejected', () => {
    const start = baseState({ kind: 'confirm', bookId: 'ns', openProfileId: null });
    const next = uiSlice.reducer(start, uiActions.hydrateFromUrl({} as Stage));
    expect(next.stage).toEqual(start.stage);
  });
});

describe('uiSlice — #4212 chapterExplicit', () => {
  it('openBook and confirmCast build a ready stage with chapterExplicit false', () => {
    const opened = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.openBook({ id: 'ns', status: 'complete' }),
    );
    expect(opened.stage).toMatchObject({ kind: 'ready', chapterExplicit: false });
    const confirmed = uiSlice.reducer(
      baseState({ kind: 'confirm', bookId: 'ns', openProfileId: null }),
      uiActions.confirmCast(),
    );
    expect(confirmed.stage).toMatchObject({ kind: 'ready', chapterExplicit: false });
  });

  it('setCurrentChapterId clears chapterExplicit and sets the id', () => {
    const start = baseState({
      kind: 'ready',
      bookId: 'ns',
      view: 'generate',
      currentChapterId: 3,
      chapterExplicit: true,
      openProfileId: null,
    });
    const next = uiSlice.reducer(start, uiActions.setCurrentChapterId(3));
    expect(next.stage).toMatchObject({ currentChapterId: 3, chapterExplicit: false });
    const moved = uiSlice.reducer(start, uiActions.setCurrentChapterId(6));
    expect(moved.stage).toMatchObject({ currentChapterId: 6, chapterExplicit: false });
  });

  it('hydrateFromUrl stores chapterExplicit true unstripped', () => {
    const stage: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'generate',
      currentChapterId: 3,
      chapterExplicit: true,
      openProfileId: null,
    };
    const next = uiSlice.reducer(baseState({ kind: 'books' }), uiActions.hydrateFromUrl(stage));
    expect(next.stage).toEqual(stage);
  });
});

describe('uiSlice — setOpenProfileId across stages', () => {
  it('writes openProfileId on the confirm stage', () => {
    /* "Meet the cast" cards open the same ProfileDrawer the ready-stage
       cast view uses — so the reducer must let the field through here. */
    const start = baseState({ kind: 'confirm', bookId: 'ns', openProfileId: null });
    const next = uiSlice.reducer(start, uiActions.setOpenProfileId('halloran'));
    expect(next.stage).toEqual({ kind: 'confirm', bookId: 'ns', openProfileId: 'halloran' });
  });

  it('writes openProfileId on the ready stage', () => {
    const start = baseState({
      kind: 'ready',
      bookId: 'ns',
      view: 'cast',
      currentChapterId: 3,
      openProfileId: null,
    });
    const next = uiSlice.reducer(start, uiActions.setOpenProfileId('halloran'));
    expect(next.stage).toMatchObject({ kind: 'ready', openProfileId: 'halloran' });
  });

  it('is a no-op on stages that have no openProfileId slot', () => {
    /* Guard rail — dispatching from books/upload/analysing/etc. must not
       perturb the stage shape (which has no openProfileId field there). */
    const start = baseState({ kind: 'analysing', bookId: 'ns', manuscriptId: 'm1' });
    const next = uiSlice.reducer(start, uiActions.setOpenProfileId('halloran'));
    expect(next.stage).toEqual(start.stage);
  });
});

describe('uiSlice — seed defaults from account settings', () => {
  it('seeds selectedModel + ttsModelKey from fetched account defaults when not yet explicit', () => {
    const start = baseState({ kind: 'books' });
    const next = uiSlice.reducer(start, {
      type: 'account/fetch/fulfilled',
      payload: {
        defaultAnalysisModel: 'gemini-3-flash-preview',
        defaultTtsModelKey: 'gemini-2.5-flash',
      },
    });
    expect(next.selectedModel).toBe('gemini-3-flash-preview');
    expect(next.ttsModelKey).toBe('gemini-2.5-flash');
  });

  it('seeds ttsModelKey from resolvedTtsModelKey (Qwen-when-installed) over the stored default', () => {
    /* The server resolves the effective default to Qwen when it's installed
       while leaving the STORED defaultTtsModelKey on kokoro-v1; the session
       must seed from the resolved key so a Qwen box defaults to bespoke voices. */
    const start = baseState({ kind: 'books' });
    const next = uiSlice.reducer(start, {
      type: 'account/fetch/fulfilled',
      payload: {
        defaultAnalysisModel: 'gemini-3.1-flash-lite',
        defaultTtsModelKey: 'kokoro-v1',
        resolvedTtsModelKey: 'qwen3-tts-0.6b',
      },
    });
    expect(next.ttsModelKey).toBe('qwen3-tts-0.6b');
  });

  it('falls back to the stored default when the server omits resolvedTtsModelKey', () => {
    const start = baseState({ kind: 'books' });
    const next = uiSlice.reducer(start, {
      type: 'account/fetch/fulfilled',
      payload: { defaultAnalysisModel: 'x', defaultTtsModelKey: 'coqui-xtts-v2' },
    });
    expect(next.ttsModelKey).toBe('coqui-xtts-v2');
  });

  it('leaves an explicit user pick alone when account hydrates after', () => {
    let s = baseState({ kind: 'books' });
    s = uiSlice.reducer(s, uiActions.setSelectedModel('gemini-2.5-flash'));
    s = uiSlice.reducer(s, uiActions.setTtsModelKey('gemini-2.5-flash'));
    const next = uiSlice.reducer(s, {
      type: 'account/fetch/fulfilled',
      payload: {
        defaultAnalysisModel: 'gemma-4-31b-it',
        defaultTtsModelKey: 'coqui-xtts-v2',
      },
    });
    expect(next.selectedModel).toBe('gemini-2.5-flash');
    expect(next.ttsModelKey).toBe('gemini-2.5-flash');
  });

  it('also re-seeds when account is updated via save (same code path)', () => {
    const start = baseState({ kind: 'books' });
    const next = uiSlice.reducer(start, {
      type: 'account/save/fulfilled',
      payload: {
        defaultAnalysisModel: 'gemini-3.1-flash-lite',
        defaultTtsModelKey: 'gemini-3.1-flash',
      },
    });
    expect(next.selectedModel).toBe('gemini-3.1-flash-lite');
    expect(next.ttsModelKey).toBe('gemini-3.1-flash');
  });
});

describe('uiSlice — analyzer model override is transient + resettable (fix: sticky selectedModel)', () => {
  it('setSelectedModel marks the pick explicit (a per-run override)', () => {
    const s = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.setSelectedModel('qwen3.5:4b'),
    );
    expect(s.selectedModel).toBe('qwen3.5:4b');
    expect(s.selectedModelExplicit).toBe(true);
  });

  it('resetSelectedModelToDefault clears the override and restores the saved default', () => {
    let s = uiSlice.reducer(baseState({ kind: 'books' }), uiActions.setSelectedModel('qwen3.5:4b'));
    s = uiSlice.reducer(s, uiActions.resetSelectedModelToDefault('gemini-3.1-flash-lite'));
    expect(s.selectedModel).toBe('gemini-3.1-flash-lite');
    expect(s.selectedModelExplicit).toBe(false);
  });

  it('after reset, an account re-hydrate seeds the saved default again (no longer sticky)', () => {
    let s = uiSlice.reducer(baseState({ kind: 'books' }), uiActions.setSelectedModel('qwen3.5:4b'));
    s = uiSlice.reducer(s, uiActions.resetSelectedModelToDefault('gemini-3.1-flash-lite'));
    s = uiSlice.reducer(s, {
      type: 'account/fetch/fulfilled',
      payload: { defaultAnalysisModel: 'gemma-4-31b-it', defaultTtsModelKey: 'kokoro-v1' },
    });
    expect(s.selectedModel).toBe('gemma-4-31b-it');
  });
});

describe('uiSlice — rebaseline modal target bookId', () => {
  it('openRebaselineModal stores the target bookId and opens the modal', () => {
    const start = baseState({ kind: 'voices' });
    const next = uiSlice.reducer(start, uiActions.openRebaselineModal({ bookId: 'b2' }));
    expect(next.rebaselineModalOpen).toBe(true);
    expect(next.rebaselineBookId).toBe('b2');
  });

  it('closeRebaselineModal clears the open flag and the target bookId', () => {
    let s = baseState({ kind: 'voices' });
    s = uiSlice.reducer(s, uiActions.openRebaselineModal({ bookId: 'b2' }));
    s = uiSlice.reducer(s, uiActions.closeRebaselineModal());
    expect(s.rebaselineModalOpen).toBe(false);
    expect(s.rebaselineBookId).toBeNull();
  });
});

describe('uiSlice — overlays do not perturb the stage', () => {
  it('setCurrentTrack updates currentTrack and leaves stage alone', () => {
    const start = baseState({
      kind: 'ready',
      bookId: 'ns',
      view: 'listen',
      currentChapterId: 3,
      openProfileId: null,
    });
    const next = uiSlice.reducer(start, uiActions.setCurrentTrack(5));
    expect(next.currentTrack).toBe(5);
    expect(next.stage).toEqual(start.stage);
  });
});

describe('uiSlice — regenerate-modal scope override', () => {
  it('setRegenInitialScope stores the scope override', () => {
    const start = baseState({ kind: 'books' });
    const next = uiSlice.reducer(start, uiActions.setRegenInitialScope('forward'));
    expect(next.regenInitialScope).toBe('forward');
  });

  it('closing the regenerate modal clears the scope override', () => {
    /* Otherwise a subsequent per-chapter Regenerate would inherit
       scope='forward' from the previous book-level open. */
    let s = baseState({ kind: 'books' });
    s = uiSlice.reducer(s, uiActions.setRegenInitialScope('forward'));
    s = uiSlice.reducer(s, uiActions.setRegenChapter(null));
    expect(s.regenInitialScope).toBeNull();
  });
});

describe('uiSlice — openAbout', () => {
  it('openAbout sets stage.kind to about', () => {
    const s = uiSlice.reducer(baseState({ kind: 'books' }), uiActions.openAbout());
    expect(s.stage.kind).toBe('about');
  });
});

describe('uiSlice — openSetup', () => {
  it('openSetup sets the setup stage', () => {
    const s = uiSlice.reducer(undefined, uiActions.openSetup());
    expect(s.stage).toEqual({ kind: 'setup' });
  });
});

describe('uiSlice — openHelp', () => {
  it('openHelp with focusCode sets stage to { kind: help, focusCode }', () => {
    const s = uiSlice.reducer(baseState({ kind: 'books' }), uiActions.openHelp({ focusCode: 'x' }));
    expect(s.stage).toEqual({ kind: 'help', focusCode: 'x' });
  });

  it('openHelp with no payload sets stage to { kind: help, focusCode: undefined }', () => {
    const s = uiSlice.reducer(baseState({ kind: 'books' }), uiActions.openHelp());
    expect(s.stage).toEqual({ kind: 'help', focusCode: undefined });
  });
});

/* Fixes the "375 chapters across 10 books" Drift Report browser-hang
   report — the modal now defaults to the active book and offers a
   "Series" toggle instead of always rendering the whole workspace. */
describe('uiSlice — driftReportScope (drift modal book/series toggle)', () => {
  it('defaults to "book" scope', () => {
    const s = baseState({ kind: 'books' });
    expect(s.driftReportScope).toBe('book');
  });

  it('setDriftReportScope switches to "series"', () => {
    const s = uiSlice.reducer(baseState({ kind: 'books' }), uiActions.setDriftReportScope('series'));
    expect(s.driftReportScope).toBe('series');
  });

  it('closing the drift report resets scope back to "book"', () => {
    const opened = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.setDriftReportScope('series'),
    );
    const closed = uiSlice.reducer(opened, uiActions.setShowDriftReport(false));
    expect(closed.driftReportScope).toBe('book');
  });
});

describe('uiSlice — plan 286: openRevision, revisionOpInFlight, preview stub', () => {
  it('openRevision and revisionOpInFlight round-trip and start empty', () => {
    let s = uiSlice.reducer(undefined, { type: '@@init' });
    expect(s.openRevision).toBeNull();
    expect(s.revisionOpInFlight).toBe(false);
    s = uiSlice.reducer(s, uiActions.setOpenRevision({ kind: 'server', revisionId: 'r', chapterId: 3 }));
    s = uiSlice.reducer(s, uiActions.beginRevisionOp());
    expect(s.openRevision).toEqual({ kind: 'server', revisionId: 'r', chapterId: 3 });
    expect(s.revisionOpInFlight).toBe(true);
  });

  it('beginRevisionOp/endRevisionOp count nested ops and clamp at 0 (#3400)', () => {
    let s = uiSlice.reducer(undefined, uiActions.beginRevisionOp());
    s = uiSlice.reducer(s, uiActions.beginRevisionOp());
    s = uiSlice.reducer(s, uiActions.endRevisionOp());
    expect(s.revisionOpInFlight).toBe(true);
    s = uiSlice.reducer(s, uiActions.endRevisionOp());
    s = uiSlice.reducer(s, uiActions.endRevisionOp());
    expect(s.revisionOpsInFlight).toBe(0);
    expect(s.revisionOpInFlight).toBe(false);
  });

  it('previewRegen carries its bookId and an optional stub', () => {
    const s = uiSlice.reducer(
      undefined,
      uiActions.setPreviewRegen({
        bookId: 'b',
        characterId: 'c',
        previewChapterId: 1,
        remainingChapterIds: [],
        reason: '',
        note: '',
        stub: { id: 'revision:1:c', chapterId: 1, characterId: 'c', segments: [] },
      }),
    );
    expect(s.previewRegen?.bookId).toBe('b');
    expect(s.previewRegen?.stub?.id).toBe('revision:1:c');
  });

  it('(OD28) selectActivePreviewStub returns the stub only on its own book', () => {
    const stub = { id: 'revision:1:c', chapterId: 1, characterId: 'c', segments: [] };
    let s = uiSlice.reducer(undefined, uiActions.openBook({ id: 'b', status: 'complete' } as never));
    s = uiSlice.reducer(
      s,
      uiActions.setPreviewRegen({
        bookId: 'b',
        characterId: 'c',
        previewChapterId: 1,
        remainingChapterIds: [],
        reason: '',
        note: '',
        stub,
      }),
    );
    expect(selectActivePreviewStub({ ui: s })).toEqual(stub);
    s = uiSlice.reducer(s, uiActions.openBook({ id: 'other', status: 'complete' } as never));
    expect(selectActivePreviewStub({ ui: s })).toBeUndefined();
    expect(s.previewRegen?.stub).toEqual(stub); // hidden, never cleared
  });

  it('(OD30) openPreviewStub sets the stub and opens it in one action; a no-op without a preview', () => {
    const stub = { id: 'revision:1:c', chapterId: 1, characterId: 'c', segments: [] };
    let s = uiSlice.reducer(undefined, uiActions.openPreviewStub(stub));
    expect(s.previewRegen).toBeNull();
    expect(s.openRevision).toBeNull();
    s = uiSlice.reducer(
      s,
      uiActions.setPreviewRegen({
        bookId: 'b',
        characterId: 'c',
        previewChapterId: 1,
        remainingChapterIds: [],
        reason: '',
        note: '',
      }),
    );
    s = uiSlice.reducer(s, uiActions.openPreviewStub(stub));
    expect(s.previewRegen?.stub).toEqual(stub);
    expect(s.openRevision).toEqual({ kind: 'preview-stub' });
  });

  it('plan 286 (OD31) — clearPreviewForBook clears only that book\'s preview', () => {
    let s = uiSlice.reducer(undefined, uiActions.setPreviewRegen({ bookId: 'b1', characterId: 'c', previewChapterId: 1, remainingChapterIds: [], reason: '', note: '' }));
    s = uiSlice.reducer(s, uiActions.clearPreviewForBook('b2'));
    expect(s.previewRegen?.bookId).toBe('b1');
    s = uiSlice.reducer(s, uiActions.clearPreviewForBook('b1'));
    expect(s.previewRegen).toBeNull();
  });
});

describe('uiSlice — #3141 step 5: per-run phase-model picks', () => {
  it('setPhaseModelPick records a phase-0 pick for a manuscript', () => {
    const s = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.setPhaseModelPick({ manuscriptId: 'm1', phaseId: 0, modelId: 'gemini-2.5-flash' }),
    );
    expect(s.analyzerPhasePicks.m1).toEqual({ phase0: 'gemini-2.5-flash' });
    expect(selectPhaseModelPick(s, 'm1', 0)).toBe('gemini-2.5-flash');
    expect(selectPhaseModelPick(s, 'm1', 1)).toBeUndefined();
  });

  it('tracks phase 0 and phase 1 picks independently for the same manuscript', () => {
    let s = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.setPhaseModelPick({ manuscriptId: 'm1', phaseId: 0, modelId: 'gemma-4-31b-it' }),
    );
    s = uiSlice.reducer(
      s,
      uiActions.setPhaseModelPick({ manuscriptId: 'm1', phaseId: 1, modelId: 'gemini-3.1-flash-lite' }),
    );
    expect(s.analyzerPhasePicks.m1).toEqual({
      phase0: 'gemma-4-31b-it',
      phase1: 'gemini-3.1-flash-lite',
    });
  });

  it('keeps picks for different manuscripts separate', () => {
    let s = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.setPhaseModelPick({ manuscriptId: 'm1', phaseId: 0, modelId: 'gemma-4-31b-it' }),
    );
    s = uiSlice.reducer(
      s,
      uiActions.setPhaseModelPick({ manuscriptId: 'm2', phaseId: 0, modelId: 'qwen3.5:9b' }),
    );
    expect(selectPhaseModelPick(s, 'm1', 0)).toBe('gemma-4-31b-it');
    expect(selectPhaseModelPick(s, 'm2', 0)).toBe('qwen3.5:9b');
  });

  it('setPhaseModelPick with modelId null clears that phase, dropping the manuscript entry once both phases are empty', () => {
    let s = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.setPhaseModelPick({ manuscriptId: 'm1', phaseId: 0, modelId: 'gemma-4-31b-it' }),
    );
    s = uiSlice.reducer(
      s,
      uiActions.setPhaseModelPick({ manuscriptId: 'm1', phaseId: 0, modelId: null }),
    );
    expect(s.analyzerPhasePicks.m1).toBeUndefined();
  });

  it('clearPhaseModelPicks drops both phases for a manuscript', () => {
    let s = uiSlice.reducer(
      baseState({ kind: 'books' }),
      uiActions.setPhaseModelPick({ manuscriptId: 'm1', phaseId: 0, modelId: 'gemma-4-31b-it' }),
    );
    s = uiSlice.reducer(
      s,
      uiActions.setPhaseModelPick({ manuscriptId: 'm1', phaseId: 1, modelId: 'gemini-3.1-flash-lite' }),
    );
    s = uiSlice.reducer(s, uiActions.clearPhaseModelPicks({ manuscriptId: 'm1' }));
    expect(s.analyzerPhasePicks.m1).toBeUndefined();
  });

  it('selectPhaseModelPick returns undefined for a null/undefined manuscript id', () => {
    const s = baseState({ kind: 'books' });
    expect(selectPhaseModelPick(s, null, 0)).toBeUndefined();
    expect(selectPhaseModelPick(s, undefined, 1)).toBeUndefined();
  });

  it('plan 286 — showRevisionPlayer is gone; openRevision replaced it', () => {
    const s = uiSlice.reducer(undefined, { type: '@@init' });
    expect(s).not.toHaveProperty('showRevisionPlayer');
    expect('setShowRevisionPlayer' in uiActions).toBe(false);
  });
});

describe('uiSlice — #3400 restructure epochs', () => {
  it('setRestructuringBook bumps the book epoch when a restructure begins, not when it ends', () => {
    let s = baseState({ kind: 'voices' });
    s = uiSlice.reducer(s, uiActions.setRestructuringBook('b1'));
    expect(s.restructureEpochs).toEqual({ b1: 1 });
    s = uiSlice.reducer(s, uiActions.clearRestructuringBook('b1'));
    expect(s.restructureEpochs).toEqual({ b1: 1 });
    s = uiSlice.reducer(s, uiActions.setRestructuringBook('b1'));
    s = uiSlice.reducer(s, uiActions.setRestructuringBook('b2'));
    expect(s.restructureEpochs).toEqual({ b1: 2, b2: 1 });
  });

  it('keeps one in-flight marker per book: clearing book A leaves book B marked (pass-6)', () => {
    let s = baseState({ kind: 'voices' });
    s = uiSlice.reducer(s, uiActions.setRestructuringBook('A'));
    s = uiSlice.reducer(s, uiActions.setRestructuringBook('B'));
    expect(s.restructuringBooks).toEqual({ A: true, B: true });
    s = uiSlice.reducer(s, uiActions.clearRestructuringBook('A'));
    expect(s.restructuringBooks).toEqual({ B: true });
    s = uiSlice.reducer(s, uiActions.clearRestructuringBook('B'));
    expect(s.restructuringBooks).toEqual({});
  });
});

describe('uiSlice — selectedModel is null until a model is chosen or picked (#5127)', () => {
  const fetched = (defaultAnalysisModel: string | null) => ({
    type: 'account/fetch/fulfilled',
    payload: { defaultAnalysisModel, automaticAnalysisModel: 'some:tag', defaultTtsModelKey: 'kokoro-v1' },
  });

  it('starts as null', () => {
    expect(uiSlice.getInitialState().selectedModel).toBeNull();
  });

  it('leaves it null when the fetched settings have no chosen model', () => {
    const next = uiSlice.reducer(uiSlice.getInitialState(), fetched(null));
    expect(next.selectedModel).toBeNull();
  });

  it('becomes the chosen model', () => {
    const next = uiSlice.reducer(uiSlice.getInitialState(), fetched('chosen:tag'));
    expect(next.selectedModel).toBe('chosen:tag');
  });

  it.each([null, 'chosen:tag'])('keeps an explicit pick when the fetched model is %j', (chosen) => {
    const start = uiSlice.reducer(uiSlice.getInitialState(), uiActions.setSelectedModel('picked:tag'));
    const next = uiSlice.reducer(start, fetched(chosen));
    expect(next.selectedModel).toBe('picked:tag');
  });
});

describe('uiSlice — the quiet settings refresh re-seeds only the analysis model (#5127)', () => {
  const refreshed = (defaultAnalysisModel: string | null) => ({
    type: 'account/refresh/fulfilled',
    payload: {
      defaultAnalysisModel,
      defaultTtsModelKey: 'gemini-2.5-flash',
      resolvedTtsModelKey: 'gemini-2.5-flash',
    },
  });

  it('changes selectedModel and leaves ttsModelKey alone', () => {
    const start = uiSlice.getInitialState();
    expect(start.ttsModelKey).not.toBe('gemini-2.5-flash');
    const next = uiSlice.reducer(start, refreshed('chosen:tag'));
    expect(next.selectedModel).toBe('chosen:tag');
    expect(next.ttsModelKey).toBe(start.ttsModelKey);
  });

  it('keeps an explicit pick', () => {
    const start = uiSlice.reducer(uiSlice.getInitialState(), uiActions.setSelectedModel('picked:tag'));
    expect(uiSlice.reducer(start, refreshed('chosen:tag')).selectedModel).toBe('picked:tag');
  });
});

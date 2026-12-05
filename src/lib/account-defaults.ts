/* Single source of truth for the frontend's "no settings hydrated yet"
   defaults. Mirrors server/src/workspace/user-settings.ts
   DEFAULT_USER_SETTINGS — the boot-time `fetchAccountSettings` thunk
   overwrites these in the Redux slice within ms of page load, so the
   values only matter for the initial render. Centralising them here
   means there is exactly one place to flip a default and have every
   downstream (slice, mock, per-book pick fallback, tests) agree.

   These keys cover only the user-writable fields. Server-derived /
   read-only fields (apiKeyStatus, workspaceRoot, workspaceSource)
   live on the slice and the API response, never here. */

import type { UserSettings } from './types';

/* #5127 — the analysis model shown before settings load; never sent on a request. */
export const FALLBACK_ANALYSIS_MODEL = 'qwen3.5:4b';

export const FRONTEND_ACCOUNT_DEFAULTS: Pick<
  UserSettings,
  | 'displayName'
  | 'defaultAnalysisModel'
  | 'defaultTtsEngine'
  | 'defaultTtsModelKey'
  | 'sidecarUrl'
  | 'analysisEngine'
  | 'allowCloudFallback'
  | 'ollamaUrl'
  | 'workspaceDirOverride'
  | 'minorCastMinLines'
  | 'coverPickerDefaultTab'
  | 'defaultThemePreference'
  | 'autoStartSidecar'
  | 'analyzerPhase0Model'
  | 'analyzerPhase1Model'
  | 'analyzerPhase1MinLagChapters'
  | 'dualModelEnabled'
  | 'generationWorkers'
  | 'backupEnabled'
  | 'backupCadence'
  | 'backupRetention'
> = {
  displayName: 'Castwright',
  /* Local Qwen3.5 4B is the default analysis model — Castwright is
     local-first, so analysis runs on-device by default. Must travel in
     lockstep with analysisEngine ('local' below): a Gemini id here would
     let the Defaults step re-derive analysisEngine:'gemini' and undo the
     local default. Gemini models stay one click away in the picker. Flip
     in lockstep with server/src/workspace/user-settings.ts
     DEFAULT_USER_SETTINGS. */
  defaultAnalysisModel: 'qwen3.5:4b',
  defaultTtsEngine: 'local',
  /* Kokoro v1 is the new default — quality-tuned, ~1 GB VRAM (vs ~3 GB
     for XTTS), eagerly loaded by the sidecar. XTTS stays available as
     an alternate in the picker for users who want its zero-shot voice
     cloning. Flip in lockstep with
     server/src/workspace/user-settings.ts DEFAULT_USER_SETTINGS. */
  defaultTtsModelKey: 'kokoro-v1',
  /* #2639 — "not chosen" until the user types one; the effective address then
     comes from LOCAL_TTS_URL / the per-checkout LOCAL_TTS_PORT derivation.
     Flip in lockstep with server/src/workspace/user-settings.ts
     DEFAULT_USER_SETTINGS. */
  sidecarUrl: null,
  /* Local-first: matches the analysis-model default above; Gemini is
     opt-in via the Defaults step. Flip in lockstep with
     server/src/workspace/user-settings.ts DEFAULT_USER_SETTINGS. */
  analysisEngine: 'local',
  /* Legacy opt-out flag, ON by default; the fallback target itself is the
     analyzer.fallback.target knob (Gemini by default; off reads this flag as
     false). Flip in lockstep with server/src/workspace/user-settings.ts
     DEFAULT_USER_SETTINGS. */
  allowCloudFallback: true,
  ollamaUrl: 'http://localhost:11434',
  workspaceDirOverride: null,
  minorCastMinLines: 3,
  /* Plan 40 — which CoverPicker tab opens first. `'search'` matches
     today's behaviour (OpenLibrary candidates first). Users who lean
     on local artwork can flip to `'upload'` in the Account view.
     Flip in lockstep with server/src/workspace/user-settings.ts
     DEFAULT_USER_SETTINGS. */
  coverPickerDefaultTab: 'search',
  /* Plan 41 — first-visit / account-default theme. `'system'` follows
     the OS's prefers-color-scheme at runtime; users can pin Light or
     Dark from the Account view or via the top-bar quick toggle.
     Flip in lockstep with server/src/workspace/user-settings.ts
     DEFAULT_USER_SETTINGS. */
  defaultThemePreference: 'system',
  /* Plan 43 — auto-start the TTS sidecar at server boot. On by default
     because Kokoro v1 (the engine default) is cheap to keep resident
     (~1 GB VRAM, ~1 s load). Users running Coqui or sharing VRAM with
     the analyzer can toggle off in the Model Manager's Voice engine
     section. Flip in lockstep
     with server/src/workspace/user-settings.ts DEFAULT_USER_SETTINGS. */
  autoStartSidecar: true,
  /* #3141 step 2 — these three are now READ-ONLY, resolver-derived
     effective values (env > Advanced Settings override > registry
     default), not stored account fields; edited via Advanced Settings.
     `null` phase models mean "fall through to the server default" (no
     per-phase override); the lag always resolves to a number — mirrors
     server/src/analyzer/select-analyzer.ts DEFAULT_PHASE1_MIN_LAG_CHAPTERS. */
  analyzerPhase0Model: null,
  analyzerPhase1Model: null,
  analyzerPhase1MinLagChapters: 10,
  /* Off by default — keeping two TTS engines resident in GPU memory at
     once is a deliberate VRAM commitment the user opts into in the
     Model Manager's Voice engine section. Flip in lockstep with
     server/src/workspace/user-settings.ts DEFAULT_USER_SETTINGS. */
  dualModelEnabled: false,
  /* Plan 111 — 1 concurrent generation worker by default. Queue/synthesis
     concurrency only; the GPU semaphore stays the VRAM guard. Flip in lockstep
     with server/src/workspace/user-settings.ts DEFAULT_USER_SETTINGS. */
  generationWorkers: 1,
  /* srv-2 — per-book state.json auto-backup. On by default with a daily
     cadence and a 14-snapshot retention window. Flip in lockstep with
     server/src/workspace/user-settings.ts DEFAULT_USER_SETTINGS. */
  backupEnabled: true,
  backupCadence: 'daily',
  backupRetention: 14,
};

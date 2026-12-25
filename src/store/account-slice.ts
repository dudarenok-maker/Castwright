/* Account slice — user-level account defaults + non-secret env overrides.
   Server is the source of truth; this slice holds a hydrated copy so the
   top-bar avatar can render the display name and the book-hydration path
   can read defaults synchronously.

   Persistence: explicit save via thunk (not the per-book persistence
   middleware, which is keyed by bookId — account state is user-wide). */

import { createSlice, createAsyncThunk, isAnyOf, type PayloadAction } from '@reduxjs/toolkit';
import type { AnalyzerCatalog, AnalyzerEndpointInput, UserSettings, UserSettingsPatch } from '../lib/types';
import { FRONTEND_ACCOUNT_DEFAULTS } from '../lib/account-defaults';
import { api, AnalyzerEndpointError } from '../lib/api';

export type AccountStatus = 'idle' | 'loading' | 'saving' | 'error';

/** A locally-installed analyzer tag, as reported by Ollama's tag list. */
export interface LocalAnalyzerTag {
  name: string;
  size?: number;
}

export interface AccountState extends UserSettings {
  status: AccountStatus;
  /** Surfacing fetch / save errors. Cleared on the next successful round-trip. */
  error: string | null;
  /** Set true once the server payload has hydrated this slice. Lets callers
      distinguish "still showing built-in defaults" from "user has confirmed". */
  hydrated: boolean;
  /** Live analyzer tags installed locally (from Ollama's tag list). Empty when
      Ollama is unreachable. Populated by `fetchAnalyzerModels`. */
  localAnalyzerModels: LocalAnalyzerTag[];
  /** True once an Ollama health request has answered, so an empty
      `localAnalyzerModels` means "none" and not "not asked yet". */
  localAnalyzerModelsKnown?: boolean;
  /** #6222 — that answer was "reachable". A stopped or busy Ollama also answers, with no list. */
  localAnalyzerReachable?: boolean;
  /** Curated install list (server's single source). Populated by
      `fetchAnalyzerModels`; the pickers + Model Manager read this. */
  pullableModels: string[];
  /** #3084 — last GET /api/analyzer/models response. Fetched at the same moments as
      fetchAnalyzerModels (never on a healthy cloud run's analysing view). */
  analyzerCatalog: AnalyzerCatalog | null;
}

const initialState: AccountState = {
  ...FRONTEND_ACCOUNT_DEFAULTS,
  apiKeyStatus: 'unset',
  workspaceRoot: '',
  workspaceSource: 'default',
  corruptSettingsFile: false,
  settingsFileUnreadable: false,
  status: 'idle',
  error: null,
  hydrated: false,
  localAnalyzerModels: [],
  pullableModels: [],
  analyzerCatalog: null,
};

export const fetchAccountSettings = createAsyncThunk<UserSettings>('account/fetch', async () => {
  return api.getUserSettings();
});

/* #5127 (decision 13) — a quiet re-read, after a config write and when the
   analysing view opens, so the automatic model stays current. Unlike
   `fetchAccountSettings` it never moves `status` / `error` (either would hide the
   Account form) and never re-seeds the session TTS model; a failure keeps the
   values already held. */
export const refreshAccountSettings = createAsyncThunk<UserSettings>('account/refresh', async () => {
  try {
    return await api.getUserSettings();
  } catch (e) {
    console.warn('[account] settings refresh failed', e);
    throw e;
  }
});

export const saveAccountSettings = createAsyncThunk<UserSettings, UserSettingsPatch>(
  'account/save',
  async (patch) => {
    return api.putUserSettings(patch);
  },
);

/* Plan 49 — dedicated save thunk for the Gemini API key. Pass `null` to
   clear. Re-hydrates the slice from the server response so apiKeyStatus
   flips immediately in the UI. */
export const saveGeminiApiKey = createAsyncThunk<UserSettings, string | null>(
  'account/saveGeminiKey',
  async (key) => {
    return api.putGeminiKey(key);
  },
);

/* #3084 P31 — acknowledge dropped endpoint entries by archive id. The response is the settings
   GET body, so the listed entries shrink to the ones still unacknowledged. */
export const acknowledgeDroppedEndpointEntries = createAsyncThunk<UserSettings, string[]>(
  'account/acknowledgeDroppedEndpointEntries',
  async (archiveIds) => api.acknowledgeDroppedEndpointEntries(archiveIds),
);

/* #3084 PR 3b — analyzer endpoint writes. Each response is the full settings
   body, swapped in like saveGeminiApiKey. PR 3d's Settings form dispatches these.

   F5 defect (found in review): a bare `(input) => api.createAnalyzerEndpoint(input)`
   thunk lets a thrown AnalyzerEndpointError fall through to createAsyncThunk's
   default rejection path, which RTK serialises via miniSerializeError — that
   keeps only name/message/stack/code and drops the class and its `issues`
   array. `.unwrap()` then rejects with a plain object with no `issues` at all,
   so PR 3d's form has nothing to show inline next to a field. Each thunk
   below is typed with `rejectValue: AnalyzerEndpointRejection` and explicitly
   catches AnalyzerEndpointError to carry `issues` through `rejectWithValue`;
   anything else is rethrown and takes RTK's normal (unrelated) rejection path. */
export interface AnalyzerEndpointRejection {
  error: string;
  code: string;
  issues: { path: string[]; message: string }[];
}

/* The payload creators `return` this call inside their `catch`, so it is typed
   `never`: the thunk's declared success type stays `UserSettings` rather than
   widening to include the rejection action's return type. */
function rejectAnalyzerEndpointError(e: unknown, rejectWithValue: (v: AnalyzerEndpointRejection) => unknown): never {
  if (e instanceof AnalyzerEndpointError) {
    return rejectWithValue({ error: e.message, code: e.code, issues: e.issues }) as never;
  }
  throw e;
}

export const createAnalyzerEndpoint = createAsyncThunk<
  UserSettings,
  AnalyzerEndpointInput,
  { rejectValue: AnalyzerEndpointRejection }
>('account/createAnalyzerEndpoint', async (input, { rejectWithValue }) => {
  try {
    return await api.createAnalyzerEndpoint(input);
  } catch (e) {
    return rejectAnalyzerEndpointError(e, rejectWithValue);
  }
});
export const updateAnalyzerEndpoint = createAsyncThunk<
  UserSettings,
  { endpointId: string; input: AnalyzerEndpointInput },
  { rejectValue: AnalyzerEndpointRejection }
>('account/updateAnalyzerEndpoint', async ({ endpointId, input }, { rejectWithValue }) => {
  try {
    return await api.updateAnalyzerEndpoint(endpointId, input);
  } catch (e) {
    return rejectAnalyzerEndpointError(e, rejectWithValue);
  }
});
export const deleteAnalyzerEndpoint = createAsyncThunk<UserSettings, string, { rejectValue: AnalyzerEndpointRejection }>(
  'account/deleteAnalyzerEndpoint',
  async (endpointId, { rejectWithValue }) => {
    try {
      return await api.deleteAnalyzerEndpoint(endpointId);
    } catch (e) {
      return rejectAnalyzerEndpointError(e, rejectWithValue);
    }
  },
);
export const saveAnalyzerEndpointKey = createAsyncThunk<
  UserSettings,
  { endpointId: string; key: string | null },
  { rejectValue: AnalyzerEndpointRejection }
>('account/saveAnalyzerEndpointKey', async ({ endpointId, key }, { rejectWithValue }) => {
  try {
    return await api.putAnalyzerEndpointKey(endpointId, key);
  } catch (e) {
    return rejectAnalyzerEndpointError(e, rejectWithValue);
  }
});

const endpointWrites = [createAnalyzerEndpoint, updateAnalyzerEndpoint, deleteAnalyzerEndpoint, saveAnalyzerEndpointKey] as const;

/* Dynamic analyzer-model discovery — hits the mockable `api.getOllamaHealth()`
   so it works under VITE_USE_MOCKS + e2e. Splits the response into the live
   local tags (empty when Ollama is unreachable) and the server's curated
   `pullable` install list. The pickers + Model Manager read both off state. */
export const fetchAnalyzerModels = createAsyncThunk('account/fetchAnalyzerModels', async () => {
  const health = await api.getOllamaHealth();
  const localTags: LocalAnalyzerTag[] =
    health.status === 'reachable' && Array.isArray(health.models)
      ? health.models.map((name) => ({ name }))
      : [];
  return {
    reachable: health.status === 'reachable',
    localTags,
    pullable: Array.isArray(health.pullable) ? health.pullable : [],
  };
});

export const fetchAnalyzerCatalog = createAsyncThunk(
  'account/fetchAnalyzerCatalog',
  async (opts: { refresh?: boolean } | undefined) => api.getAnalyzerModels(opts?.refresh ?? false),
);

/* #5127 — apply a settings response. `automaticAnalysisModel` is absent under the
   openai engine, and Object.assign alone cannot remove the one already held. */
function applySettingsPayload(s: AccountState, payload: UserSettings): void {
  Object.assign(s, payload);
  /* The cast drops the generated `readonly` (server-computed on the wire). */
  if (!('automaticAnalysisModel' in payload)) {
    delete (s as { automaticAnalysisModel?: string }).automaticAnalysisModel;
  }
}

export const accountSlice = createSlice({
  name: 'account',
  initialState,
  reducers: {
    /* Granular setters let the Account view dispatch onChange without the
       Save button locally batching everything. Kept synchronous so the
       form mirrors what the user sees. The PUT thunk fires on Save and
       re-hydrates the server-derived fields. */
    setDisplayName: (s, a: PayloadAction<string>) => {
      s.displayName = a.payload;
    },
    setDefaultTtsEngine: (s, a: PayloadAction<UserSettings['defaultTtsEngine']>) => {
      s.defaultTtsEngine = a.payload;
    },
    setDefaultTtsModelKey: (s, a: PayloadAction<UserSettings['defaultTtsModelKey']>) => {
      s.defaultTtsModelKey = a.payload;
    },
    setWorkspaceDirOverride: (s, a: PayloadAction<string | null>) => {
      s.workspaceDirOverride = a.payload;
    },
    setCoverPickerDefaultTab: (s, a: PayloadAction<UserSettings['coverPickerDefaultTab']>) => {
      s.coverPickerDefaultTab = a.payload;
    },
    /* Dual-model TTS mode — when true the sidecar may keep two TTS
       engines resident in GPU memory at once. Off by default; toggled
       from the Model Manager's Voice engine section. */
    setDualModelEnabled: (s, a: PayloadAction<boolean>) => {
      s.dualModelEnabled = a.payload;
    },
    /* Plan 111 — number of chapters the generation queue synthesises
       concurrently (1–4, default 2). Set from the Model Manager's Voice
       engine section; read by the queue dispatcher. Queue/synthesis concurrency only —
       the GPU semaphore is the separate VRAM guard. */
    setGenerationWorkers: (s, a: PayloadAction<number>) => {
      s.generationWorkers = a.payload;
    },
    /* srv-2 — per-book state.json auto-backup preferences. Toggled from the
       Account view's Backups card; persisted via the same Save thunk. */
    setBackupEnabled: (s, a: PayloadAction<boolean>) => {
      s.backupEnabled = a.payload;
    },
    setBackupCadence: (s, a: PayloadAction<UserSettings['backupCadence']>) => {
      s.backupCadence = a.payload;
    },
    setBackupRetention: (s, a: PayloadAction<number>) => {
      s.backupRetention = a.payload;
    },
    /* Update corruption flag when app writes complete successfully. The server
       returns this flag alongside every write response, so the UI banner state
       can stay in sync without re-fetching the whole account settings. */
    setCorruptSettingsFile: (s, a: PayloadAction<boolean>) => {
      s.corruptSettingsFile = a.payload;
    },
  },
  extraReducers: (builder) => {
    builder
      .addCase(fetchAccountSettings.pending, (s) => {
        s.status = 'loading';
        s.error = null;
      })
      .addCase(fetchAccountSettings.fulfilled, (s, a) => {
        applySettingsPayload(s, a.payload);
        s.status = 'idle';
        s.error = null;
        s.hydrated = true;
      })
      .addCase(fetchAccountSettings.rejected, (s, a) => {
        s.status = 'error';
        s.error = a.error.message ?? 'Failed to load account settings.';
      })
      .addCase(refreshAccountSettings.fulfilled, (s, a) => {
        applySettingsPayload(s, a.payload);
        s.hydrated = true;
      })
      .addCase(saveAccountSettings.pending, (s) => {
        s.status = 'saving';
        s.error = null;
      })
      .addCase(saveAccountSettings.fulfilled, (s, a) => {
        applySettingsPayload(s, a.payload);
        s.status = 'idle';
        s.error = null;
        s.hydrated = true;
      })
      .addCase(saveAccountSettings.rejected, (s, a) => {
        s.status = 'error';
        s.error = a.error.message ?? 'Failed to save account settings.';
      })
      .addCase(saveGeminiApiKey.pending, (s) => {
        s.status = 'saving';
        s.error = null;
      })
      .addCase(saveGeminiApiKey.fulfilled, (s, a) => {
        applySettingsPayload(s, a.payload);
        s.status = 'idle';
        s.error = null;
        s.hydrated = true;
      })
      .addCase(saveGeminiApiKey.rejected, (s, a) => {
        s.status = 'error';
        s.error = a.error.message ?? 'Failed to save Gemini API key.';
      })
      .addCase(acknowledgeDroppedEndpointEntries.fulfilled, (s, a) => {
        applySettingsPayload(s, a.payload);
      })
      .addCase(fetchAnalyzerModels.fulfilled, (state, action) => {
        state.localAnalyzerModels = action.payload.localTags;
        state.localAnalyzerModelsKnown = true;
        state.localAnalyzerReachable = action.payload.reachable;
        state.pullableModels = action.payload.pullable;
      })
      .addCase(fetchAnalyzerCatalog.fulfilled, (state, action) => {
        state.analyzerCatalog = action.payload;
      })
      .addMatcher(isAnyOf(...endpointWrites.map((t) => t.pending)), (s) => {
        s.status = 'saving';
        s.error = null;
      })
      .addMatcher(isAnyOf(...endpointWrites.map((t) => t.fulfilled)), (s, a) => {
        applySettingsPayload(s, a.payload);
        s.status = 'idle';
        s.error = null;
        s.hydrated = true;
      })
      .addMatcher(isAnyOf(...endpointWrites.map((t) => t.rejected)), (s, a) => {
        /* #3084 F5 — a.payload is set only via rejectWithValue (an
           AnalyzerEndpointError); a non-refusal rejection (rethrown above)
           carries no payload and falls back to RTK's own a.error.message,
           same as before this task. */
        s.status = 'error';
        s.error = a.payload?.error ?? a.error.message ?? 'Failed to save the analyzer endpoint.';
      });
  },
});

export const accountActions = accountSlice.actions;

/* Default chapter lag between Phase 0 cast detection and Phase 1
   attribution — matches the server's `DEFAULT_PHASE1_MIN_LAG_CHAPTERS`
   (server/src/analyzer/select-analyzer.ts). A real constant the client
   can mirror, unlike the per-phase model defaults (which depend on
   server env the client can't see — see selectAnalyzerSplitIsActive). */
export const PHASE1_MIN_LAG_DEFAULT = 10;

/* Whether the user has configured a two-model per-phase split. Mirrors the
   user-settings half of the server's `isPerPhaseModelSelectionActive`. The
   frontend can't see the server's `ANALYZER_PHASE{0,1}_MODEL` env vars, so an
   env-only split won't register here — the chip then shows the honest
   "Server default" label rather than guessing a model. */
export function selectAnalyzerSplitIsActive(account: AccountState): boolean {
  return !!(account.analyzerPhase0Model || account.analyzerPhase1Model);
}

/* Raw saved per-phase model, or null = "fall through to the server default."
   No fabricated default — the chip decides what to show when null so it can
   stay honest about single-model vs split runs (plan 118). */
export function selectAnalyzerPhase0Model(account: AccountState): string | null {
  return account.analyzerPhase0Model ?? null;
}

export function selectAnalyzerPhase1Model(account: AccountState): string | null {
  return account.analyzerPhase1Model ?? null;
}

export function selectAnalyzerPhase1MinLag(account: AccountState): number {
  return account.analyzerPhase1MinLagChapters ?? PHASE1_MIN_LAG_DEFAULT;
}

/* GET / PUT /api/user/settings

   The frontend's Account view round-trips through here. GET returns the
   on-disk user-settings.json merged with env-derived read-only fields
   (apiKeyStatus, workspaceRoot, workspaceSource). PUT validates a partial
   patch, strips secret-shaped keys, persists, and returns the new shape.

   Plan 49 — the Gemini API key is now UI-managed via a dedicated
   PUT /api/user/settings/gemini-key endpoint (kept off the general PUT
   so a misaddressed payload can't leak the secret into an unrelated
   field). The general GET still surfaces only apiKeyStatus 'set'|'unset',
   never the plaintext. Env-var GEMINI_API_KEY still wins when set. */

import { Router } from 'express';
import { expandHomePath, pathForClient, pathForClientOrNull } from '../lan-paths.js';
import { isLoopbackRequest } from '../lan-auth.js';
import type { Request, Response } from '../http.js';
import { z } from 'zod';
import { lstat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  readUserSettings,
  writeUserSettings,
  writeGeminiApiKey,
  getResolvedGeminiApiKey,
  getResolvedAutoStartSidecar,
  getResolvedGenerationWorkers,
  getResolvedSidecarUrl,
  getResolvedTtsModelKey,
  isUserSettingsFileCorrupt,
  isUserSettingsFileUnreadable,
  endpointModelIdRefusals,
  listDroppedEndpointEntriesSync,
  acknowledgeDroppedEndpointEntries,
  type DroppedEndpointEntrySummary,
  type UserSettings,
} from '../workspace/user-settings.js';
import { configValue, resolveKnob } from '../config/resolver.js';
import { getKnob } from '../config/registry.js';
import { getAutomaticAnalysisModel, getResolvedOllamaUrl } from '../config/ollama-resolved.js';
import { WORKSPACE_ROOT, WORKSPACE_SOURCE } from '../workspace/paths.js';
import { endpointKeyStatus, type EndpointKeyStatus } from '../workspace/analyzer-endpoints.js';
import { fallbackTargetSaveError, resolveAnalyzerFallbackTarget } from '../analyzer/fallback-target.js';
import { personaSelectionLabel, resolvePersonaSelection } from '../analyzer/voice-style.js';
import { resolveDefaultAnalysisTarget } from '../analyzer/default-analysis-target.js';
import { endpointModelId } from '../analyzer/model-id.js';
import {
  analyzerRequestControlsPatchSchemaFor,
  changedRequestControls,
  withNormalizedOllamaReasoningKeys,
} from '../workspace/analyzer-request-controls.js';
import { capabilityRecordFor } from '../analyzer/capabilities.js';
import { normalizeModelTag } from '../analyzer/ollama-tag.js';
import { applyAutoStartChange } from '../tts/runtime-park.js';

export const userSettingsRouter = Router();

/* #3141 step 2 — these four fields are no longer stored on the settings
   document (step 1 moved every server reader onto the config resolver
   against the matching registry key). The Model Manager UI still needs to show
   them, so GET populates them from the resolver's effective value
   (env > saved Advanced Settings override > registry default) instead of a
   stored field, and the PUT handler below rejects the keys outright rather
   than silently stripping them (see RETIRED_ANALYZER_FIELDS). */
const RETIRED_ANALYZER_FIELDS = [
  'ollamaUrl',
  'analyzerPhase0Model',
  'analyzerPhase1Model',
  'analyzerPhase1MinLagChapters',
] as const;

interface UserSettingsResponse extends Omit<UserSettings, 'geminiApiKey' | 'analyzerEndpointKeys'> {
  apiKeyStatus: 'set' | 'unset';
  workspaceRoot: string;
  workspaceSource: 'env' | 'default' | 'override' | 'container';
  /* #3084 — per endpoint id; the keys themselves are never returned. */
  analyzerEndpointKeyStatus: Record<string, EndpointKeyStatus>;
  /* #3084 F5 — every unacknowledged drop from Task 3b.6's read-time safety net.
     Read-only; POST /dropped-endpoint-entries/acknowledge is the only writer. */
  droppedEndpointEntries: DroppedEndpointEntrySummary[];
  /* The EFFECTIVE default TTS model after the Qwen-when-installed resolution
     (getResolvedTtsModelKey). Distinct from the STORED `defaultTtsModelKey`
     (which the Model Manager picker shows + round-trips): the frontend seeds the
     session engine from this so a fresh box with Qwen installed defaults to
     Qwen, while the stored key stays Kokoro until the user explicitly picks. */
  resolvedTtsModelKey: UserSettings['defaultTtsModelKey'];
  /* #2639 — the voice engine address in effect (getResolvedSidecarUrl), so the
     UI can say what a blank `sidecarUrl` means. Read-only, never stored. */
  resolvedSidecarUrl: string;
  /* #5127 — what an unchosen analysis model resolves to for the saved engine.
     Read-only, never stored; absent under the OpenAI-compatible engine. */
  automaticAnalysisModel?: string;
  /* #6222 — who writes voice descriptions. Read-only, never stored, always sent. */
  personaWriter: PersonaWriter;
  /* Read-only, resolver-derived (#3141 step 2) — see RETIRED_ANALYZER_FIELDS. */
  ollamaUrl: string;
  analyzerPhase0Model: string | null;
  analyzerPhase1Model: string | null;
  analyzerPhase1MinLagChapters: number;
  /* Server-computed, not part of the persisted UserSettings shape — see
     isUserSettingsFileCorrupt() in workspace/user-settings.ts. Recomputed
     fresh on every response, same as apiKeyStatus/workspaceRoot/workspaceSource. */
  corruptSettingsFile: boolean;
  /* True while the settings file can't be read (EPERM/EBUSY): writes are refused
     and the values shown may be defaults. See isUserSettingsFileUnreadable(). */
  settingsFileUnreadable: boolean;
}

interface PersonaWriter {
  /* The setting's own grammar: 'local' | 'gemini' | 'openai:<endpointId>::<model>'; null = none. */
  engine: string | null;
  label: string | null;
  problem: string | null;
  choice: 'automatic' | 'chosen';
  lockedByEnv: boolean;
  /* A saved key also makes Gemini the analysis fallback, so chapter text can go to Google. */
  sendsChapterTextOnFallback: boolean;
}

function personaWriter(endpoints: UserSettings['analyzerEndpoints']): PersonaWriter {
  let selection = resolvePersonaSelection();
  const { effective, source } = resolveKnob(getKnob('analyzer.personaGeneration.engine')!);
  /* A chosen endpoint that is no longer saved cannot write. Only the report says so here: a
     design job stops with its own single error. */
  if (selection.engine === 'openai') {
    const { endpointId } = selection;
    if (!endpoints.some((e) => e.id === endpointId)) {
      /* A value locked by the environment cannot be changed in Advanced settings. */
      const fix =
        source === 'env'
          ? 'Change or remove the PERSONA_GEN_ENGINE line in server/.env, then restart Castwright.'
          : 'Pick a model again in Advanced settings.';
      selection = {
        engine: null,
        problem: `Voice descriptions are set to the endpoint "${endpointId}", which no longer exists. ${fix}`,
      };
    }
  }
  const hasKey = Boolean(getResolvedGeminiApiKey());
  /* `gemini` from the environment with no key is the line old installers wrote, not a choice. */
  const automatic = effective === 'auto' || (effective === 'gemini' && !hasKey && source !== 'override');
  const primary = resolveDefaultAnalysisTarget().engine;
  return {
    engine:
      selection.engine === 'openai' ? endpointModelId(selection.endpointId, selection.model) : selection.engine,
    label: personaSelectionLabel(selection),
    problem: selection.engine === null ? selection.problem : null,
    choice: automatic ? 'automatic' : 'chosen',
    lockedByEnv: source === 'env',
    sendsChapterTextOnFallback:
      hasKey && resolveAnalyzerFallbackTarget() === 'gemini' && (primary === 'local' || primary === 'openai'),
  };
}

export function envDerived(settings: UserSettings, req: Request): UserSettingsResponse {
  /* Drop the plaintext key — frontend only ever sees apiKeyStatus. */
  const rest = { ...settings } as Partial<UserSettings>;
  delete rest.geminiApiKey;
  delete rest.analyzerEndpointKeys; // #3084 — the keys are never returned, only their status
  delete rest.schemaVersion; // #2639 — the file's own bookkeeping, not part of the API
  const phase0Model = configValue<string>('analyzer.phase0.model');
  const phase1Model = configValue<string>('analyzer.phase1.model');
  const automatic = getAutomaticAnalysisModel(settings.analysisEngine);
  return {
    ...(rest as Omit<UserSettings, 'geminiApiKey' | 'analyzerEndpointKeys'>),
    apiKeyStatus: getResolvedGeminiApiKey() ? 'set' : 'unset',
    analyzerEndpointKeyStatus: endpointKeyStatus(settings),
    /* Surface the ENV-resolved worker count (GEN_WORKERS env > account setting >
       default 2), mirroring apiKeyStatus. The client queue-dispatcher reads
       `account.generationWorkers` from this response, so without this overlay
       the GEN_WORKERS env never reaches the dispatcher and can't cap concurrency
       — it was a deploy knob that did nothing. When the env is unset,
       getResolvedGenerationWorkers() returns the on-disk account value, so the
       Model Manager UI is unchanged. */
    generationWorkers: getResolvedGenerationWorkers(),
    /* Read-only effective default (Qwen-when-installed, else Kokoro). The
       stored `defaultTtsModelKey` above is left untouched so the Model Manager
       picker shows what's saved and a no-op round-trip can't pollute it. */
    resolvedTtsModelKey: getResolvedTtsModelKey(),
    resolvedSidecarUrl: getResolvedSidecarUrl(),
    ...(automatic !== null ? { automaticAnalysisModel: automatic } : {}),
    personaWriter: personaWriter(settings.analyzerEndpoints),
    /* #3141 step 2 — resolver-derived, read-only (env > Advanced Settings
       override > registry default). Empty phase-model strings surface as
       null to match the pre-step-2 response shape. */
    ollamaUrl: getResolvedOllamaUrl(),
    analyzerPhase0Model: phase0Model.trim().length > 0 ? phase0Model : null,
    analyzerPhase1Model: phase1Model.trim().length > 0 ? phase1Model : null,
    analyzerPhase1MinLagChapters: configValue<number>('analyzer.phase1.minLagChapters'),
    workspaceRoot: pathForClient(req, WORKSPACE_ROOT),
    /* #4446 — stored, user-writable absolute paths; the PUT/test seams expand
       a collapsed `~` back so these round-trip for LAN clients. */
    workspaceDirOverride: pathForClientOrNull(req, settings.workspaceDirOverride ?? null) as UserSettings['workspaceDirOverride'],
    exportSyncFolder: pathForClientOrNull(req, settings.exportSyncFolder ?? null) as UserSettings['exportSyncFolder'],
    workspaceSource: WORKSPACE_SOURCE,
    corruptSettingsFile: isUserSettingsFileCorrupt(),
    settingsFileUnreadable: isUserSettingsFileUnreadable(),
    droppedEndpointEntries: listDroppedEndpointEntriesSync(),
  };
}

userSettingsRouter.get('/', async (req: Request, res: Response) => {
  try {
    const settings = await readUserSettings();
    res.json(envDerived(settings, req));
  } catch (err) {
    console.error('[user-settings] GET failed', err);
    res.status(500).json({ error: 'Failed to read user settings.' });
  }
});

/* #3084 F5 — retire the dropped-endpoint entries the user has seen. Body is
   the archiveIds that GET returned; an unknown or already-acknowledged id is
   ignored, not refused (an ack racing an archive retry is not an error). */
const acknowledgeSchema = z.object({ archiveIds: z.array(z.string()) });

userSettingsRouter.post('/dropped-endpoint-entries/acknowledge', async (req: Request, res: Response) => {
  const parsed = acknowledgeSchema.safeParse(req.body);
  if (!parsed.success) {
    /* Same shape and code as every other malformed-body 400 in this file
       (Task 3b.7's key-payload refusal, AnalyzerEndpointRefusal's 'invalid'). */
    return res.status(400).json({
      error: 'Invalid payload.',
      code: 'invalid',
      issues: parsed.error.issues.map((i) => ({ path: i.path.map(String), message: i.message })),
    });
  }
  await acknowledgeDroppedEndpointEntries(parsed.data.archiveIds);
  res.json(envDerived(await readUserSettings(), req));
});

userSettingsRouter.put('/', async (req: Request, res: Response) => {
  try {
    /* #3141 step 2 — reject outright, before any other stripping/validation,
       so the caller is never told the save succeeded when these fields are
       actually managed in Advanced Settings (configOverrides). Runs first
       because writeUserSettings' own FORBIDDEN_KEYS mechanism silently
       strips fields, which would swallow the offending keys before we ever
       got a chance to name them. */
    const body = req.body as Record<string, unknown> | null | undefined;
    const offending = body && typeof body === 'object'
      ? RETIRED_ANALYZER_FIELDS.filter((field) => field in body)
      : [];
    if (offending.length > 0) {
      return res.status(400).json({
        error: `${offending.join(', ')} ${offending.length > 1 ? 'are' : 'is'} managed in Advanced Settings and cannot be set here.`,
      });
    }
    /* #3084 P23 — PR 3d narrows this refusal to analyzer.ollama.model only
       (coordinator ruling); it does not delete it. Runs after the
       retired-field check above: that one is unconditional (any value),
       this one only fires for a value shaped like an endpoint id. */
    const refusals = endpointModelIdRefusals(req.body);
    if (refusals.length > 0) {
      return res.status(400).json({ error: 'Invalid user settings.', issues: refusals });
    }
    /* #3084 P30 — the same save-time check PUT /api/config runs, for a changed fallback target. */
    const target = (req.body as { configOverrides?: Record<string, unknown> } | undefined)?.configOverrides?.['analyzer.fallback.target'];
    if (typeof target === 'string') {
      const saved = await readUserSettings();
      const message =
        target.trim() === saved.configOverrides['analyzer.fallback.target']
          ? null
          : fallbackTargetSaveError(target.trim(), { endpointIds: saved.analyzerEndpoints.map((e) => e.id), geminiKey: Boolean(getResolvedGeminiApiKey()) });
      if (message) {
        return res.status(400).json({ error: 'Invalid user settings.', issues: [{ path: ['configOverrides', 'analyzer.fallback.target'], message }] });
      }
    }
    /* #3084 wave 5 — offered-level rules, judged on what this save changes (N6) against
       the settings as stored (readUserSettings, not the cache: the boot warm at
       server/src/index.ts is not awaited). A ZodError maps to 400 + issues in the
       catch below, and nothing is written. N7: Ollama keys are written normalised. */
    const stored = await readUserSettings();
    /* #5127 — Automatic is not available for the OpenAI-compatible engine: refuse a save that touches
       either field and would leave that engine with no model. Other saves pass. Skipped for an
       unreadable file, like the check below: `stored` is not what is on disk then. */
    if (body && typeof body === 'object' && !isUserSettingsFileUnreadable() && ('defaultAnalysisModel' in body || 'analysisEngine' in body)) {
      const engine = 'analysisEngine' in body ? body.analysisEngine : stored.analysisEngine;
      const model = 'defaultAnalysisModel' in body ? body.defaultAnalysisModel : stored.defaultAnalysisModel;
      if (engine === 'openai' && model === null) {
        return res.status(400).json({
          error: 'Invalid user settings.',
          issues: [{ path: ['defaultAnalysisModel'], message: 'Automatic is not available for the OpenAI-compatible engine. Pick an endpoint model.' }],
        });
      }
    }
    /* #3625 — a locked/unreadable file no longer rejects the read: it returns cached or
       default settings and refuses the write. Do not judge against those; let
       writeUserSettings refuse (500) as it does for every other save. */
    if (!isUserSettingsFileUnreadable()) {
      analyzerRequestControlsPatchSchemaFor({
        /* No digest (A3). N7: a record filed under either spelling of the tag counts. */
        ollamaRecord: (model) =>
          capabilityRecordFor(stored, model, getResolvedOllamaUrl()) ??
          capabilityRecordFor(stored, normalizeModelTag(model), getResolvedOllamaUrl()),
      }).parse(changedRequestControls(req.body ?? {}, stored));
    }
    /* #4446 — a LAN client only ever sees the collapsed `~` form, so only it can
       send one back: expand it for non-loopback requests. Loopback stores as sent. */
    let toWrite = req.body;
    if (!isLoopbackRequest(req) && toWrite && typeof toWrite === 'object') {
      toWrite = { ...toWrite };
      for (const k of ['workspaceDirOverride', 'exportSyncFolder'] as const) {
        if (typeof toWrite[k] === 'string') toWrite[k] = expandHomePath(toWrite[k]);
      }
    }
    const autoStartWasOn = getResolvedAutoStartSidecar();
    const updated = await writeUserSettings(withNormalizedOllamaReasoningKeys(toWrite));
    await applyAutoStartChange(autoStartWasOn); // #433
    res.json(envDerived(updated, req));
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: 'Invalid user settings.', issues: err.issues });
    }
    console.error('[user-settings] PUT failed', err);
    res.status(500).json({ error: 'Failed to write user settings.' });
  }
});

const geminiKeyPayloadSchema = z.object({
  key: z.string().nullable(),
});

/* PUT /api/user/settings/gemini-key { key: string | null }
   - Sets the UI-managed Gemini API key (Admin → Model Manager → Server configuration).
   - Pass `null` to clear it.
   - Response is the same shape as GET /api/user/settings — caller can swap
     it into local state without a follow-up GET.
   - Env GEMINI_API_KEY still wins; setting the key here is a no-op visually
     when env is already present (apiKeyStatus stays 'set' either way). */
userSettingsRouter.put('/gemini-key', async (req: Request, res: Response) => {
  try {
    const { key } = geminiKeyPayloadSchema.parse(req.body);
    const updated = await writeGeminiApiKey(key);
    res.json(envDerived(updated, req));
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: 'Invalid payload.', issues: err.issues });
    }
    console.error('[user-settings] PUT /gemini-key failed', err);
    res.status(500).json({ error: 'Failed to save Gemini API key.' });
  }
});

const syncFolderTestPayloadSchema = z.object({
  path: z.string().min(1).max(2000),
});

/* POST /api/user/settings/sync-folder/test { path }
   Plan 79 — write-probe so the export modal's "Test" button can tell the
   user immediately whether the folder they typed is actually writable.
   The likely failure mode is a Google Drive path that doesn't resolve
   (Drive not running, wrong drive letter, legacy Backup-and-Sync layout)
   or a folder the user doesn't have write access to (Shared with me
   vs. My Drive). The probe does mkdir + writeFile + unlink with a
   short test buffer; success means "Node can write here right now",
   not "your sync app will mirror it" — that part is on the user. */
userSettingsRouter.post('/sync-folder/test', async (req: Request, res: Response) => {
  let parsed: { path: string };
  try {
    parsed = syncFolderTestPayloadSchema.parse(req.body);
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: 'Invalid payload.', issues: err.issues });
    }
    throw err;
  }
  /* #4446 — expand a collapsed `~` from a LAN client (loopback: as sent). */
  if (!isLoopbackRequest(req)) parsed = { ...parsed, path: expandHomePath(parsed.path) };
  /* srv-22 — require an existing directory and probe its writability; do NOT
     `mkdir(recursive)` an arbitrary tree (that was an unauthenticated
     arbitrary-directory-creation primitive). `lstat` (not `stat`) so a symlink
     at an existing path can't redirect the probe outside the dir the user typed. */
  let st;
  try {
    st = await lstat(parsed.path);
  } catch {
    return res.json({ ok: false, code: 'ENOENT' });
  }
  if (!st.isDirectory()) {
    return res.json({ ok: false, code: 'ENOENT' });
  }
  const probePath = join(parsed.path, '.audiobook-write-probe');
  try {
    await writeFile(probePath, 'ok');
    await unlink(probePath).catch(() => {});
    return res.json({ ok: true });
  } catch (err) {
    /* swallow probe-file cleanup failure separately so it doesn't mask
       the real diagnosis */
    await unlink(probePath).catch(() => {});
    const code = (err as { code?: string }).code;
    const message = (err as Error).message ?? 'unknown error';
    return res.json({ ok: false, code, message });
  }
});

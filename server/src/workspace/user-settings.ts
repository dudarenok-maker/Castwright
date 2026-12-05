/* Single source of truth for user-level account defaults + non-secret env
   overrides. Persisted to a single per-user file shared across every git
   checkout (see resolveUserSettingsPath / plan 122).

   The file holds only the writable subset. The route layer derives the
   read-only fields (apiKeyStatus, workspaceRoot, workspaceSource) before
   returning to the client.

   Secrets never land here — the Gemini API key stays in `server/.env`. The
   PUT validator silently drops any `geminiApiKey`-shaped field. */

import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { appendFile, copyFile, mkdir } from 'node:fs/promises';
import { readJsonWithRecovery, sweepDeadWriteMarkers, writeJsonAtomic, writeMarkersExplainAbsence } from './state-io.js';
import { isPrivateHostUrl } from './sidecar-url.js';
import { resolveSidecarPort } from '../tts/sidecar-owner.js';
import {
  resolveUserSettingsPath,
  USER_SETTINGS_PATH,
  LEGACY_USER_SETTINGS_PATH,
} from './user-settings-path.js';
import type { CloneEngine } from '../tts/clone-engines.js';
import { inferEngineFromModelId, type AnalysisEngine } from '../analyzer/model-id.js';
import { analyzerEndpointSchema } from './analyzer-endpoints.js';
import { registerKnownSecretsProvider } from '../analyzer/known-secrets-gate.js';
import { registerAnalyzerEndpointsProvider } from '../analyzer/analyzer-endpoints-gate.js';
import { mergeCapabilityRecords } from '../analyzer/capability-record-merge.js';
import { sameCapabilityRecordModel } from '../analyzer/ollama-tag.js';

/* Path resolution itself lives in the dependency-free user-settings-path.ts
   (shared with paths.ts's boot-time workspace-override read — see that
   module's header comment for why it needs to stay leaf-only) — re-exported
   here so existing imports of these three names from user-settings.js keep
   working unchanged. */
export { resolveUserSettingsPath, USER_SETTINGS_PATH, LEGACY_USER_SETTINGS_PATH };

const SETTINGS_PATH_OVERRIDDEN = !!process.env.USER_SETTINGS_FILE?.trim();

/* One-time migration: copy the legacy per-checkout file to the shared
   location the first time we read and the shared file is absent. COPY (not
   move) so rolling back to a pre-122 build still finds its file. Skipped
   when the path is overridden (tests/CI) so a developer's real settings
   can't bleed into a temp-file test run. Returns true iff it copied.
   Paths are injected so this is unit-testable against temp dirs. */
export async function migrateLegacyUserSettings(opts: {
  from: string;
  to: string;
  overridden: boolean;
}): Promise<boolean> {
  if (opts.overridden) return false;
  if (existsSync(opts.to)) return false;
  if (!existsSync(opts.from)) return false;
  await mkdir(dirname(opts.to), { recursive: true });
  await copyFile(opts.from, opts.to);
  console.info(`[user-settings] migrated ${opts.from} -> ${opts.to}`);
  return true;
}

/* One-time migration: the retired eagerLoadKokoro/eagerLoadQwen fields
   governed PRELOAD_KOKORO/QWEN/QWEN_BASE17 with an implicit "non-default
   engine forced lazy" coupling to defaultTtsModelKey. That coupling is gone —
   Advanced Settings' tts.preload.* knobs (server/src/config/registry.ts) are
   now flat, engine-independent booleans. Translate any pre-existing legacy
   values into equivalent configOverrides entries so an upgrade can't silently
   change effective preload behaviour (Kokoro's own default is eager — without
   this a Qwen-primary user who had it force-lazy would suddenly start
   eager-loading Kokoro again). Uses the raw `defaultTtsModelKey` field (not
   the fully-resolved getResolvedTtsModelKey) as the old coupling's proxy,
   since the Qwen-install probe that resolver depends on hasn't run yet this
   early in boot — a fine approximation for a one-time backward-compat
   translation. No-op (returns `raw` unchanged) once neither legacy field is
   present, so this only ever fires once per install. */
function migrateLegacyEagerLoadFields(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  const hasLegacy = typeof obj.eagerLoadKokoro === 'boolean' || typeof obj.eagerLoadQwen === 'boolean';
  if (!hasLegacy) return raw;

  const overrides = { ...(obj.configOverrides as Record<string, unknown> | undefined) };
  const modelKey = obj.defaultTtsModelKey;
  const isQwenDefault = modelKey === 'qwen3-tts-0.6b' || modelKey === 'qwen3-tts-1.7b';
  const eagerLoadKokoro = obj.eagerLoadKokoro !== false;
  const eagerLoadQwen = obj.eagerLoadQwen !== false;

  if (!('tts.preload.kokoro' in overrides)) {
    overrides['tts.preload.kokoro'] = isQwenDefault ? false : eagerLoadKokoro;
  }
  if (!('tts.preload.qwen' in overrides)) {
    overrides['tts.preload.qwen'] = isQwenDefault && modelKey === 'qwen3-tts-0.6b' ? eagerLoadQwen : false;
  }
  if (!('tts.preload.qwenBase17' in overrides)) {
    overrides['tts.preload.qwenBase17'] = isQwenDefault && modelKey === 'qwen3-tts-1.7b' ? eagerLoadQwen : false;
  }

  const next: Record<string, unknown> = { ...obj, configOverrides: overrides };
  delete next.eagerLoadKokoro;
  delete next.eagerLoadQwen;
  return next;
}

/* #3084 — the six rate.{rpm,tpm,rpd}.gemma[26] registry knobs (#3139) were retired
   into analyzerRateLimitsByModel. Move any saved override into the map (a value the map
   already holds wins) and drop the dead configOverrides keys. No-op once none remain. */
const LEGACY_RATE_KNOBS: ReadonlyArray<{ key: string; model: string; field: 'rpm' | 'tpm' | 'rpd' }> = [
  { key: 'rate.rpm.gemma', model: 'gemma-4-31b-it', field: 'rpm' },
  { key: 'rate.tpm.gemma', model: 'gemma-4-31b-it', field: 'tpm' },
  { key: 'rate.rpd.gemma', model: 'gemma-4-31b-it', field: 'rpd' },
  { key: 'rate.rpm.gemma26', model: 'gemma-4-26b-a4b-it', field: 'rpm' },
  { key: 'rate.tpm.gemma26', model: 'gemma-4-26b-a4b-it', field: 'tpm' },
  { key: 'rate.rpd.gemma26', model: 'gemma-4-26b-a4b-it', field: 'rpd' },
];

/* The smallest value analyzerRateLimitsByModel's schema accepts per field. A saved
   override below it is dropped, never copied: copying it would make
   userSettingsSchema.safeParse fail, and readUserSettings's whole-object safeParse would then
   reset EVERY saved setting to defaults (P8) — that's the schema-validation-failure
   path; an unparseable file is recovered from its .bak.N backups, else it falls back
   with a corruption flag, so it never reaches this code. The
   same holds for an integer past 2^53: zod 4's `.int()` accepts safe integers only,
   so the copy test is Number.isSafeInteger, not Number.isInteger. */
const LEGACY_RATE_MIN: Readonly<Record<'rpm' | 'tpm' | 'rpd', number>> = { rpm: 1, tpm: 0, rpd: 1 };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Runs on every settings READ, before schema validation. It never throws. It copies a
    legacy value only when the map's own schema accepts it. It leaves any shape it does
    not recognise to the schema. */
export function migrateLegacyRateLimitOverrides(raw: unknown): unknown {
  if (!isPlainObject(raw) || !isPlainObject(raw.configOverrides)) return raw;
  const overrides = raw.configOverrides;
  if (!LEGACY_RATE_KNOBS.some((k) => Object.hasOwn(overrides, k.key))) return raw;
  const nextOverrides: Record<string, unknown> = { ...overrides };
  for (const { key } of LEGACY_RATE_KNOBS) delete nextOverrides[key];
  const existing = raw.analyzerRateLimitsByModel;
  if (existing !== undefined && !isPlainObject(existing)) {
    /* A malformed saved map is the schema's to judge: drop only the dead knob keys. */
    return { ...raw, configOverrides: nextOverrides };
  }
  const map: Record<string, unknown> = { ...(existing ?? {}) };
  for (const { key, model, field } of LEGACY_RATE_KNOBS) {
    const value = overrides[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < LEGACY_RATE_MIN[field]) continue;
    const current = map[model];
    if (current !== undefined && !isPlainObject(current)) continue;
    const entry: Record<string, unknown> = { ...(current ?? {}) };
    if (entry[field] === undefined) entry[field] = value;
    map[model] = entry;
  }
  return { ...raw, configOverrides: nextOverrides, analyzerRateLimitsByModel: map };
}

/* #3141 step 2 — the four legacy Account-settings analyzer knobs
   (ollamaUrl, analyzerPhase0Model, analyzerPhase1Model,
   analyzerPhase1MinLagChapters) are no longer read at runtime — step 1
   moved every reader onto the config resolver (configValue) against the
   matching registry key. This migration translates any value a user
   already saved in one of the four fields into the equivalent
   configOverrides entry (Advanced Settings) to preserve explicit overrides.
   For the case where both a saved field AND an env var are set, the
   migration only captures the saved value; the new env → override → default
   chain will then apply env priority (whereas the old saved → env → default
   chain gave saved priority). This precedence change is intentional and reflects
   the registry's design (env first, then saved Advanced Settings, then default).
   Mirrors migrateLegacyEagerLoadFields above: pure raw-in/raw-out, only
   fires while the legacy fields are still present on disk, and never
   clobbers an override the user already set explicitly through Advanced
   Settings. */
const OLLAMA_URL_REGISTRY_DEFAULT = 'http://localhost:11434';

function migrateLegacyAnalyzerModelFields(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  const hasLegacy =
    'ollamaUrl' in obj ||
    'analyzerPhase0Model' in obj ||
    'analyzerPhase1Model' in obj ||
    'analyzerPhase1MinLagChapters' in obj;
  if (!hasLegacy) return raw;

  const overrides = { ...(obj.configOverrides as Record<string, unknown> | undefined) };

  const ollamaUrl = obj.ollamaUrl;
  if (
    typeof ollamaUrl === 'string' &&
    ollamaUrl.trim().length > 0 &&
    ollamaUrl !== OLLAMA_URL_REGISTRY_DEFAULT &&
    !('analyzer.ollama.url' in overrides)
  ) {
    overrides['analyzer.ollama.url'] = ollamaUrl;
  }

  const phase0Model = obj.analyzerPhase0Model;
  if (
    typeof phase0Model === 'string' &&
    phase0Model.trim().length > 0 &&
    !('analyzer.phase0.model' in overrides)
  ) {
    overrides['analyzer.phase0.model'] = phase0Model;
  }

  const phase1Model = obj.analyzerPhase1Model;
  if (
    typeof phase1Model === 'string' &&
    phase1Model.trim().length > 0 &&
    !('analyzer.phase1.model' in overrides)
  ) {
    overrides['analyzer.phase1.model'] = phase1Model;
  }

  const minLagChapters = obj.analyzerPhase1MinLagChapters;
  if (
    typeof minLagChapters === 'number' &&
    Number.isFinite(minLagChapters) &&
    minLagChapters >= 0 &&
    !('analyzer.phase1.minLagChapters' in overrides)
  ) {
    overrides['analyzer.phase1.minLagChapters'] = minLagChapters;
  }

  const next: Record<string, unknown> = { ...obj, configOverrides: overrides };
  delete next.ollamaUrl;
  delete next.analyzerPhase0Model;
  delete next.analyzerPhase1Model;
  delete next.analyzerPhase1MinLagChapters;
  return next;
}

/** The factory sidecar address. Two jobs:
    - as LOCAL_TTS_URL (its default in server/.env) it is indistinguishable from
      unset, so port derivation wins (#2632 N1);
    - as a stored `sidecarUrl` in a file stamped 2 or higher, this exact string
      is reserved for "an older build filled this in" (#2639): it is never stored
      by this build and is deleted on read. A deliberate choice of the address is
      stored with a trailing slash. */
const DEFAULT_LOCAL_TTS_URL = 'http://localhost:9000';

/** Normalises a sidecar URL for factory-address comparisons only (#2632 N21,
    extended by #2887/#2888 for the 127.0.0.1 spelling): strips trailing
    slash(es), lowercases, and folds the `127.0.0.1` host spelling to
    `localhost`, so "http://localhost:9000/", "http://LOCALHOST:9000" and
    "http://127.0.0.1:9000" all compare equal to the factory address. Used only
    by the unstamped-file rule of migrateSidecarUrlChoice and by the
    LOCAL_TTS_URL step of getResolvedSidecarUrl; a stored choice is never
    compared with the factory address when it is resolved. */
function normalizeSidecarUrlForCompare(raw: string): string {
  return raw
    .replace(/\/+$/, '')
    .toLowerCase()
    .replace(/^(https?:\/\/)127\.0\.0\.1(:|\/|$)/, '$1localhost$2');
}

/** The stamp every settings writer puts on the file. Version 2 means: a stored
    `sidecarUrl` is a choice, "not chosen" is an absent key, and the exact
    factory string is something an older build put back (#2639). */
export const USER_SETTINGS_SCHEMA_VERSION = 2;

/* #2639 — turns a factory-filled `sidecarUrl` back into "not chosen" (the key
   absent). A non-string value is always dropped. In an unstamped file every
   spelling of the factory address was written by a default, not by a choice; in
   a stamped file only the exact factory string was. Raw-in/raw-out like its
   siblings above: never throws, returns `raw` itself when there is nothing to
   do, and stamps an unstamped file only when it changes it. */
function migrateSidecarUrlChoice(raw: unknown): unknown {
  if (!isPlainObject(raw) || !Object.hasOwn(raw, 'sidecarUrl')) return raw;
  const url = raw.sidecarUrl;
  const stamped = typeof raw.schemaVersion === 'number' && raw.schemaVersion >= USER_SETTINGS_SCHEMA_VERSION;
  if (typeof url === 'string') {
    const factoryFilled = stamped
      ? url === DEFAULT_LOCAL_TTS_URL
      : normalizeSidecarUrlForCompare(url) === normalizeSidecarUrlForCompare(DEFAULT_LOCAL_TTS_URL);
    if (!factoryFilled) return raw;
  }
  const next: Record<string, unknown> = { ...raw };
  delete next.sidecarUrl;
  if (!stamped) next.schemaVersion = USER_SETTINGS_SCHEMA_VERSION;
  return next;
}

export const TTS_ENGINE_VALUES = ['local', 'gemini'] as const;
export const ANALYSIS_ENGINE_VALUES = ['local', 'gemini', 'openai'] as const;
export const TTS_MODEL_KEY_VALUES = [
  'kokoro-v1',
  'qwen3-tts-0.6b',
  'qwen3-tts-1.7b',
  'coqui-xtts-v2',
  'gemini-2.5-flash',
  'gemini-3.1-flash',
] as const;
export const COVER_PICKER_TAB_VALUES = ['search', 'upload'] as const;
export const THEME_PREFERENCE_VALUES = ['light', 'dark', 'system'] as const;
export const BACKUP_CADENCE_VALUES = ['daily', 'weekly'] as const;

/* #3084 — one saved endpoint key, bound at save time to the base URL's origin. */
const endpointKeyEntrySchema = z.object({ origin: z.string(), key: z.string() });

const probeOutcomeSchema = z.enum(['enforced', 'ignored', 'rejected', 'accepted']);
const probeByLevelSchema = z.record(z.string(), probeOutcomeSchema);
/* #3084 — persisted shape of analyzer/capabilities.ts ModelCapabilityRecord (declared
   here, not imported, so user-settings stays a leaf of the analyzer import graph). The
   inner record keys are the reasoning level the Test requests actually sent (P7). */
export const modelCapabilityRecordSchema = z.object({
  serverUrl: z.string(),
  testedAt: z.string(),
  control: z.union([z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false), error: z.string() })]),
  structuredOutput: z.object({
    schema: probeByLevelSchema.optional(),
    json: probeByLevelSchema.optional(),
    off: probeByLevelSchema.optional(),
  }),
  /* Declared to match analyzer/capabilities.ts ModelCapabilityRecord EXACTLY: those two shapes
     must be assignable in both directions under `strict`. The plan pairs a `Partial<Record<...>>`
     in that interface with this non-optional `z.record`, which is not mutually assignable, so
     capabilities.ts drops the `Partial` and both sides are the plain record. */
  reasoning: z.record(z.string(), z.enum(['accepted', 'rejected'])),
  /* 3c (A3): Ollama digest at Test time; verdictTestedAt sits beside it. */
  digest: z.string().optional(),
  /* #3084 wave 5 (A2) — each verdict's own Test date, keyed like the verdicts, because a merged record
     carries verdicts from more than one Test. A verdict with no entry takes the record's testedAt. */
  verdictTestedAt: z
    .object({
      reasoning: z.record(z.string(), z.string()).optional(),
      structuredOutput: z.record(z.string(), z.record(z.string(), z.string())).optional(),
    })
    .optional(),
});

export const userSettingsSchema = z.object({
  /* config-override store — sparse key→value map for the advanced-settings
     knob resolver. Keys are dotted ConfigKnob keys (e.g.
     'analyzer.stage2.minCoverage'); values are number | boolean | string.
     Written only by writeConfigOverride / clearConfigOverride /
     clearAllConfigOverrides — never touched by the general Account-view PUT
     (that path is restricted to the fields it already knows about and this
     record is NOT in FORBIDDEN_KEYS, so partial patches that include it
     will pass through — intentional: the dedicated helpers are the
     sanctioned write path but we don't need to block the field entirely). */
  configOverrides: z.record(z.string(), z.union([z.number(), z.boolean(), z.string()])).default({}),
  displayName: z.string().max(120),
  /* The analysis model the user chose; null means nobody chose one and the
     env var, Advanced Settings and registry default decide (#5127). On disk "not
     chosen" is the key being absent, never null (toDiskShape). */
  defaultAnalysisModel: z.string().min(1).max(120).nullable(),
  defaultTtsEngine: z.enum(TTS_ENGINE_VALUES),
  defaultTtsModelKey: z.enum(TTS_MODEL_KEY_VALUES),
  /* Has the user DELIBERATELY chosen their default TTS model (vs. sitting on
     the factory default)? Set true automatically by writeUserSettings when a
     PUT changes defaultTtsModelKey. When false/undefined, getResolvedTtsModelKey
     prefers Qwen IF it's installed (else the factory Kokoro) so a box with Qwen
     present defaults to bespoke voices — WITHOUT overriding anyone who
     explicitly picked an engine. Optional so legacy files load unchanged. */
  defaultTtsModelKeyExplicit: z.boolean().optional(),
  /* The voice engine URL the user chose; null means nobody chose one and
     getResolvedSidecarUrl() derives it (#2639). On disk "not chosen" is the key
     being absent, never null (toDiskShape). */
  sidecarUrl: z.string().min(1).max(2000).nullable(),
  /* Analyzer dispatch. `local` routes through OllamaAnalyzer (falling back,
     one hop, to analyzer.fallback.target when the daemon is unreachable —
     see selectAnalyzer). `gemini` always goes direct. Defaults local (defence-in-depth atop the always-
     present DEFAULT); a corrupt value fails the parse and the read path
     falls back to all-DEFAULT (also local) — see getResolvedAnalysisEngine.
     The ANALYZER env var no longer selects the engine. */
  analysisEngine: z.enum(ANALYSIS_ENGINE_VALUES).default('local'),
  /* Legacy (#3084 P30). No UI writes this any more; resolveAnalyzerFallbackTarget
     reads false as "off" while analyzer.fallback.target is unset. Kept so existing
     files still parse and a strict-local install stays strict-local. */
  allowCloudFallback: z.boolean().default(true),
  workspaceDirOverride: z.string().max(2000).nullable(),
  /* Optional folder the export pipeline copies finished audiobooks into,
     e.g. a OneDrive / Syncthing watch path so the file lands on the user's
     phone automatically. Null = "save-to-folder" tab is disabled in the
     export modal until the user picks one. Path is not validated for
     existence here — the writer mkdirs on demand. */
  exportSyncFolder: z.string().max(2000).nullable(),
  /* Threshold for the minor-cast fold pass — see
     server/src/analyzer/fold-minor-cast.ts. A character with FEWER than
     this many attributed sentences gets folded into Unknown male /
     female. 0 disables the line-count trigger (Unknown-named characters
     still fold). Cap at 50 since beyond that the bucket would swallow
     genuine cast members and the UI loses meaning. */
  minorCastMinLines: z.number().int().min(0).max(50),
  /* Plan 40 — which tab the CoverPicker modal opens on by default.
     `search` preserves the pre-plan-40 behaviour (OpenLibrary
     candidates first); `upload` is for users who routinely bring
     their own art. Optional with a 'search' default so legacy
     user-settings.json files load unchanged. */
  coverPickerDefaultTab: z.enum(COVER_PICKER_TAB_VALUES).optional(),
  /* Plan 41 — first-visit / default theme. The top-bar quick toggle
     writes a device-local override to the UI slice (redux-persist);
     this field is the fallback when no override is set, and the
     account default any new device inherits. Optional with a
     'system' default so legacy user-settings.json files load
     unchanged. */
  defaultThemePreference: z.enum(THEME_PREFERENCE_VALUES).optional(),
  /* Plan 43 — when true, the Node server spawns the Python TTS
     sidecar as a child process at app.listen time. The existing
     `defaultTtsModelKey` decides whether the spawn sets
     `PRELOAD_COQUI=1` (only when defaulting to coqui-xtts-v2),
     so this boolean × that enum effectively gives an off /
     kokoro-only / coqui-preload triple without a new field.
     Optional with a `true` default so legacy user-settings.json
     files load unchanged and a fresh install gets TTS-on-boot. */
  autoStartSidecar: z.boolean().optional(),
  /* When true, the TTS sidecar may keep two TTS engines (e.g. Kokoro +
     Qwen) resident in GPU memory at once so a mixed-engine book generates
     without an inter-chapter engine swap. Off by default — dual-residency
     is a deliberate ~8 GB VRAM commitment; a mixed-engine book still
     generates with this false, it just pays the swap latency. Optional
     with a `false` default so legacy user-settings.json files load
     unchanged. Takes effect on the next generation run (no restart). */
  dualModelEnabled: z.boolean().optional(),
  /* Plan 111 — number of chapters the generation queue synthesises
     concurrently (queue-worker concurrency). Default 2. Queue/synthesis
     concurrency only; the process-global GPU semaphore (GPU_CONCURRENCY)
     stays the VRAM guard, so raising this never risks OOM. Optional with a
     `2` default so legacy user-settings.json files load unchanged. */
  generationWorkers: z.number().int().min(1).max(4).optional(),
  /* Plan 49 — UI-managed Gemini API key. Stored plaintext (same trust
     model as server/.env, which is gitignored and single-user). The
     env var GEMINI_API_KEY still wins when present (for CI / power
     users); this field is the "I set it from the Model Manager" slot.
     The general PUT /api/user/settings still strips this field (see
     FORBIDDEN_KEYS) — the only sanctioned write path is
     `writeGeminiApiKey()` invoked from the dedicated
     PUT /api/user/settings/gemini-key endpoint. */
  geminiApiKey: z.string().nullable().optional(),
  /* srv-2 — per-book state.json auto-backup. When enabled, a background sweep
     snapshots each book's state.json on the chosen cadence and keeps the
     newest `backupRetention`. Optional with ON/daily/14 defaults so legacy
     user-settings.json files load unchanged. */
  backupEnabled: z.boolean().optional(),
  backupCadence: z.enum(BACKUP_CADENCE_VALUES).optional(),
  backupRetention: z.number().int().min(1).max(365).optional(),
  /* fs-1 — upgrade bookkeeping. NOT user-editable: stripped from the general
     PUT via FORBIDDEN_KEYS and written only by the boot upgrade-coordinator
     and the /api/info dismiss endpoint (writeUpgradeMeta). All optional/absent
     on a fresh file. `lastSeenAppVersion` gates the once-per-upgrade migration;
     `showWhatsNew` drives the post-upgrade banner until the user dismisses it;
     `schemaVersion` is this file's own stamp: every writer sets it to
     USER_SETTINGS_SCHEMA_VERSION (2) through toDiskShape, and only
     migrateSidecarUrlChoice reads it. */
  schemaVersion: z.number().int().optional(),
  lastSeenAppVersion: z.string().max(40).optional(),
  showWhatsNew: z.boolean().optional(),
  /* fs-21 — ISO timestamp stamped when the user finishes (or exits) the
     guided first-run flow. Suppresses the guided re-intro; the hard gate
     itself stays derived from live readiness, so this never grants access.
     Optional/absent on a fresh file. NOT user-editable: stripped from the
     general PUT via FORBIDDEN_KEYS and written only by writeSetupCompletedAt. */
  setupCompletedAt: z.string().nullable().optional(),
  /* Guided tour — ISO timestamp stamped when the user finishes/exits the
     tour. Suppresses the empty-library invitation. Kept out of the general
     PUT via FORBIDDEN_KEYS and written only by writeTourCompletedAt. */
  tourCompletedAt: z.string().nullable().optional(),
  /* Per-model Ollama analyzer keep-alive (seconds). Sparse override map:
     model tag → seconds (0 = unload immediately, -1 = pin, N = resident N s).
     Absent tags fall through to the flat DEFAULT_ANALYZER_KEEP_ALIVE_SECONDS
     (30s) in analyzer/ollama.ts. NOT in FORBIDDEN_KEYS — the general Account/Model-Manager
     PUT is the sanctioned write path (mirrors configOverrides). Read
     synchronously by resolveKeepAliveSeconds. Optional-with-default so legacy
     files load unchanged. */
  analyzerKeepAliveByModel: z.record(z.string(), z.number().int()).default({}),
  /* #3084 wave 5 — per-engine reasoning level, keyed by model id (P18; Ollama keys
     stored through normalizeModelTag, N7). Ollama: absent = 'off', today's
     think:false. Gemini: absent = 'model-default', no thinking field. Endpoints
     carry their own `reasoning`. Lenient on read: any string (N10), so a value
     this version does not know never resets the file; the pre-run check refuses
     it (P17). Offered-level rules run on write in the PUT handler
     (routes/user-settings.ts, via analyzer-request-controls.ts). */
  analyzerReasoningByEngine: z
    .object({
      ollama: z.record(z.string(), z.string()).optional(),
      gemini: z.record(z.string(), z.string()).optional(),
    })
    .default({}),
  /* #3084 wave 5 — custom request payload per engine (endpoints carry their own
     `extraParams`). Lenient on read; protected-key rules run on write
     (analyzer-request-controls.ts). Never logged, never written to analyzer
     files. General PUT is the write path. */
  analyzerExtraParamsByEngine: z
    .object({
      ollama: z.record(z.string(), z.unknown()).optional(),
      gemini: z.record(z.string(), z.unknown()).optional(),
    })
    .default({}),
  /* #3084 — per-model analyzer rate limits (Advanced → Analyzer rate limits). Sparse:
     model id (Gemini id or `openai:<endpointId>::<model>`) → any of rpm/tpm/rpd.
     Gemini ids: env → this map → built-in table; endpoint ids: this map → unlimited.
     `tpm: 0` = unlimited. The general PUT writes the whole map (NOT in FORBIDDEN_KEYS);
     resolveLimits reads it synchronously on every acquire. */
  analyzerRateLimitsByModel: z
    .record(
      z.string(),
      z
        .object({
          rpm: z.number().int().min(1).optional(),
          tpm: z.number().int().min(0).optional(),
          rpd: z.number().int().min(1).optional(),
        })
        .strict(),
    )
    .default({}),
  /* #3084 — Test-action records keyed by model id. Server-written only
     (writeAnalyzerCapabilityRecord); stripped from the general PUT via FORBIDDEN_KEYS;
     returned by GET so Settings can show the outcome. */
  analyzerCapabilitiesByModel: z.record(z.string(), modelCapabilityRecordSchema).default({}),
  /* #3084 PR 3b — named OpenAI-compatible analyzer endpoints. Returned by GET.
     NOT writable through the general PUT (FORBIDDEN_KEYS): the dedicated
     /api/analyzer/endpoints routes are the only writers, via mutateUserSettings. */
  analyzerEndpoints: z.array(analyzerEndpointSchema).default([]),
  /* #3084 decision 3c — per-endpoint API keys, each bound at save time to the
     base URL's origin. Never returned by GET (routes/user-settings.ts envDerived
     strips it and adds analyzerEndpointKeyStatus), never accepted by the general
     PUT (FORBIDDEN_KEYS), never logged. */
  analyzerEndpointKeys: z.record(z.string(), endpointKeyEntrySchema).default({}),
});

export type UserSettings = z.infer<typeof userSettingsSchema>;

export const DEFAULT_USER_SETTINGS: UserSettings = {
  displayName: 'Castwright',
  /* No analysis model is chosen (#5127). The shipped model lives in the
     `analyzer.ollama.model` registry default, which applies after OLLAMA_MODEL
     and the Advanced Settings override. Analysis still runs on-device by
     default (analysisEngine 'local' below). A fresh box with no Ollama shows
     "Analyzer needed" until Ollama is set up or the user picks Gemini
     + adds a key (the wizard guides this). Flip in lockstep with
     src/lib/account-defaults.ts FRONTEND_ACCOUNT_DEFAULTS. */
  defaultAnalysisModel: null,
  defaultTtsEngine: 'local',
  /* Kokoro v1 is the new default — TTS-Arena #1 for its size, ~1 GB
     VRAM (vs ~3 GB for XTTS), and small enough to be eagerly preloaded
     by the sidecar so the Load/Stop pill stops being a daily friction
     point. XTTS stays available as an alternate in the picker for the
     30-voice catalog and zero-shot cloning. Flip in lockstep with
     src/lib/account-defaults.ts FRONTEND_ACCOUNT_DEFAULTS. */
  defaultTtsModelKey: 'kokoro-v1',
  /* Factory default = "no explicit choice yet" → getResolvedTtsModelKey is
     free to prefer Qwen when it's installed. Becomes true the moment a PUT
     changes the model. */
  defaultTtsModelKeyExplicit: false,
  sidecarUrl: null,
  /* Local-first: analysis runs on-device through the Ollama daemon by
     default. Picking 'gemini' in the
     Defaults step routes to the free Gemini API instead. Flip in lockstep
     with src/lib/account-defaults.ts FRONTEND_ACCOUNT_DEFAULTS. */
  analysisEngine: 'local',
  /* Part 1 — cloud fallback ON by default (opt-out). Existing installs keep
     today's Ollama→Gemini fallback; strict-local users turn it off in analyzer
     settings. Flip in lockstep with src/lib/account-defaults.ts. */
  allowCloudFallback: true,
  workspaceDirOverride: null,
  exportSyncFolder: null,
  minorCastMinLines: 3,
  coverPickerDefaultTab: 'search',
  /* 'system' follows the OS's prefers-color-scheme at runtime so a
     fresh install paints the way the device does after sundown.
     Users can pin Light or Dark from the Account view or via the
     top-bar quick toggle. Flip in lockstep with
     src/lib/account-defaults.ts FRONTEND_ACCOUNT_DEFAULTS. */
  defaultThemePreference: 'system',
  /* Default ON: with Kokoro v1 as the default engine the sidecar's
     eager Kokoro preload is cheap (~1 GB / ~1 s), so co-starting it
     with the Node server saves a second terminal. Coqui-defaulters
     pay the ~30 s preload up front but explicitly opted in via
     defaultTtsModelKey. Flip in lockstep with
     src/lib/account-defaults.ts FRONTEND_ACCOUNT_DEFAULTS. */
  autoStartSidecar: true,
  /* Off by default — loading two TTS engines into GPU memory at once is a
     deliberate user choice (~8 GB headroom). Flip in lockstep with
     src/lib/account-defaults.ts FRONTEND_ACCOUNT_DEFAULTS. */
  dualModelEnabled: false,
  /* Plan 111 — 1 concurrent generation worker by default (safe-by-default:
     the Qwen forward is serialised, so a 2nd worker just contends on the lock
     and accelerates the host-memory leak). Flip in lockstep with
     src/lib/account-defaults.ts FRONTEND_ACCOUNT_DEFAULTS. */
  generationWorkers: 1,
  /* Plan 49 — null = no UI-saved key. Resolver falls through to env
     (process.env.GEMINI_API_KEY) and then null. */
  geminiApiKey: null,
  /* config-override store — empty by default; populated by writeConfigOverride. */
  configOverrides: {},
  /* Per-model analyzer keep-alive — empty by default; every model falls
     through to the flat DEFAULT_ANALYZER_KEEP_ALIVE_SECONDS (30s). */
  analyzerKeepAliveByModel: {},
  /* #3084 wave 5 — empty = today's behaviour (Ollama off, Gemini model-default). */
  analyzerReasoningByEngine: {},
  analyzerExtraParamsByEngine: {},
  analyzerRateLimitsByModel: {},
  analyzerCapabilitiesByModel: {},
  /* #3084 — no endpoints and no keys on a fresh install. */
  analyzerEndpoints: [],
  analyzerEndpointKeys: {},
  /* srv-2 — auto-backup ON by default (disaster recovery without manual
     intervention), daily, keep the last 14 snapshots. Flip in lockstep with
     src/lib/account-defaults.ts FRONTEND_ACCOUNT_DEFAULTS. */
  backupEnabled: true,
  backupCadence: 'daily',
  backupRetention: 14,
};

let cached: UserSettings | null = null;
let writeChain: Promise<unknown> = Promise.resolve();

/** How many prior `user-settings.json` snapshots to keep on disk, mirroring
    state-migrate.ts's STATE_BACKUP_KEEP for the same recovery window (last
    completed write, the one before it, one earlier). Own constant rather
    than sharing state.json's — the two files rotate independently. */
export const USER_SETTINGS_BACKUP_KEEP = 3;

/** True when the last readUserSettings() had to fall all the way back to
    in-memory defaults because neither the main file nor any `.bak.N` parsed.
    Cleared when a read/recovery succeeds, or when a write completes via one
    of the clearCorruptFlagAfterWrite() sites. Drives the corruption banner
    (task 3 of #3175). */
let settingsFileCorrupt = false;

/** True after a read hit a non-parse error (#3625 review): what is cached was
    not verified against the file. Cleared by the next successful commitRead.
    snapshotCorruptBytesBeforeWrite — the chokepoint every writer passes before
    writing — refuses while it is set. */
let readUnverified = false;

/** Identity of the on-disk file the cache was populated from: its mtime AND
    its byte size (#3175 P8 — mtime alone has a ~1 ms floor on NTFS, so a
    same-tick rewrite is invisible to it; a size pairing catches most of
    those). `null` means the cache was populated while NO file existed (a
    fresh install's boot warm-up), so any file that later appears — created
    by a sibling worktree's server, a restore, or the user — is a change and
    triggers a re-read (#3175 Q4). The five sanctioned writers re-stamp this
    from the file they just wrote; an out-of-band write leaves it stale and
    the next readUserSettings() re-reads. */
type FileStamp = { mtimeMs: number; size: number };
let cachedFileStamp: FileStamp | null = null;

/** In-flight read promise: when a disk read is executing, concurrent async
    callers await this same promise instead of each independently racing to
    read from disk. */
let inFlightRead: Promise<UserSettings> | null = null;

/** stat the settings file into a FileStamp; `null` when it is absent or
    cannot be stat'd (a transient EPERM under an antivirus hold counts as
    "unknown", and the caller keeps serving what it has). */
function statFileStamp(): FileStamp | null {
  try {
    const stat = statSync(USER_SETTINGS_PATH);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

/** Is the in-memory cache still the same content as the file on disk?
    Compares the file's current stamp with the one recorded at population.
    Inequality (not `<=`) so a restore that copies an OLDER file back —
    which can carry an older mtime — still counts as a change. A file that
    is absent NOW but existed at population is a CHANGE: it is re-read, and the
    read decides what the absence means - a sibling's rotating write in its
    rename-away-then-rename-in window (marker present: the newest backup is
    served, or the cache kept when none parses) or the user deleting the file
    (no marker: a reset to defaults). A file absent at population and still
    absent is unchanged. */
function cacheMatchesDisk(): boolean {
  const now = statFileStamp();
  if (now === null) return cachedFileStamp === null;
  return (
    cachedFileStamp !== null && now.mtimeMs === cachedFileStamp.mtimeMs && now.size === cachedFileStamp.size
  );
}

export function isUserSettingsFileCorrupt(): boolean {
  return settingsFileCorrupt;
}

/** True while the last read failed with a NON-parse error (EPERM / EBUSY / EIO:
    a locked or unreadable file whose content is unknown). Distinct from
    corruption: nothing is reset, but writes are refused (see readUnverified)
    and what the UI shows may be defaults. Drives the "can't be read right now"
    banner (#3625 pass 4). */
export function isUserSettingsFileUnreadable(): boolean {
  return readUnverified;
}

/* #3084 P25 — endpoint entries are parsed one by one BEFORE the whole-file
   safeParse below. That parse falls back to DEFAULT_USER_SETTINGS when any
   field fails, so one malformed endpoint would otherwise reset every setting,
   the saved Gemini key included. An invalid entry, or a later entry repeating
   an earlier id, is dropped from the loaded settings. Because every writer
   writes the whole merged object, the next write would delete it from disk, so
   readUserSettings appends it to the archive first, and while that append is
   failing every writer puts it back (toDiskShape). */
interface DroppedEndpointEntry {
  droppedAt: string;
  field: 'analyzerEndpoints' | 'analyzerEndpointKeys';
  /** list index, the key map's endpoint id, or null when the whole field was unusable */
  position: number | string | null;
  id: unknown;
  issues: string[];
  /** what the archive stores (a key entry: its origin only) */
  entry: unknown;
  /** In memory only, never appended: the value exactly as it was on disk, which a
      writer puts back while the append is failing (a key entry's raw value holds the key). */
  raw: unknown;
  /** #3084 F5 — "path: code" strings, one per zodIssues() entry (or a synthetic
      code for the two non-zod refusals). Never a value: exposed to the client
      via listDroppedEndpointEntries, where `issues` (path: message) is not. */
  codes: string[];
  /** #3084 F5 review, item 2 — sha256 of a canonical (sorted-key) JSON encoding
      of the value that is SAFE to hash: `entry` for an endpoint-list or
      whole-field drop, but for a KEY entry `{ id: endpointId, ...keyEntryOriginOnly(entry) }`
      — the origin-only projection plus the endpoint id, NEVER the raw entry,
      because the raw entry holds the key. Never `droppedAt`/`id` for the
      other two cases either, so the hash depends only on what makes the entry
      invalid. Drives durable de-duplication and durable "Got it" — never
      leaves the server, never appears in DroppedEndpointEntrySummary, and (by
      construction, for a key entry) is never computed over key material. */
  contentHash: string;
}

/** Beside the settings file. One JSON object per line; append-only — never truncated or rewritten. */
export function invalidEndpointsArchivePath(): string {
  return join(dirname(USER_SETTINGS_PATH), 'user-settings.invalid-endpoints.json');
}

export interface DroppedEndpointEntrySummary {
  archiveId: string | null;
  kind: 'endpoint' | 'key';
  endpointId?: string;
  name?: string;
  origin?: string;
  issues: string[]; // path: code — never a value
  droppedAt: string;
}

const DROPPED_ENTRY_NAME_MAX = 80; // #3084 F5 review, item 10 — a raw entry never went through
                                    // analyzerEndpointSchema's own .max(80), so cap it here.

/** Beside the settings file, like the archive itself. A tiny JSON array of
    acknowledged CONTENT HASHES (item 5 — never archiveIds: an archiveId is
    minted fresh on every append, including a restart's re-drop of the same
    unchanged entry, so an ack keyed on archiveId would stop applying the
    moment the process restarts). This sidecar is what acknowledgement
    actually mutates; the archive file itself stays append-only (P25). */
export function droppedEndpointEntriesAcknowledgedPath(): string {
  return join(dirname(USER_SETTINGS_PATH), 'user-settings.invalid-endpoints.acknowledged.json');
}

function readAcknowledgedHashes(): Set<string> {
  try {
    const raw = JSON.parse(readFileSync(droppedEndpointEntriesAcknowledgedPath(), 'utf8'));
    return new Set(Array.isArray(raw) ? raw.filter((v) => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Parses one archive line; returns its contentHash alongside the built
    summary (or null for a line this function itself rejects),
    so callers with different jobs (list vs. resolve-archiveId-to-hash) each
    read the hash without re-deriving it. */
function parseArchiveLine(line: string): { summary: DroppedEndpointEntrySummary; contentHash: string | undefined } | null {
  let rec: Record<string, unknown>;
  try {
    rec = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof rec.archiveId !== 'string') return null; // a pre-F5 line, from before this task shipped
  const kind: 'endpoint' | 'key' = rec.field === 'analyzerEndpoints' ? 'endpoint' : 'key';
  const entry = rec.entry as Record<string, unknown> | undefined;
  const rawName = kind === 'endpoint' && entry && typeof entry.name === 'string' ? entry.name : undefined;
  return {
    summary: {
      archiveId: rec.archiveId,
      kind,
      endpointId: kind === 'endpoint' ? (typeof rec.id === 'string' ? rec.id : undefined) : (typeof rec.position === 'string' ? rec.position : undefined),
      name: rawName?.slice(0, DROPPED_ENTRY_NAME_MAX),
      origin: kind === 'key' && entry && typeof entry.origin === 'string' ? entry.origin : undefined,
      issues: Array.isArray(rec.codes) ? (rec.codes as string[]) : [],
      droppedAt: typeof rec.droppedAt === 'string' ? rec.droppedAt : new Date(0).toISOString(),
    },
    contentHash: typeof rec.contentHash === 'string' ? rec.contentHash : undefined,
  };
}

function summarisePending(d: DroppedEndpointEntry): DroppedEndpointEntrySummary {
  const kind: 'endpoint' | 'key' = d.field === 'analyzerEndpoints' ? 'endpoint' : 'key';
  const entry = d.entry as Record<string, unknown> | undefined;
  const rawName = kind === 'endpoint' && entry && typeof entry.name === 'string' ? entry.name : undefined;
  return {
    archiveId: null,
    kind,
    endpointId: kind === 'endpoint' ? (typeof d.id === 'string' ? d.id : undefined) : (typeof d.position === 'string' ? d.position : undefined),
    name: rawName?.slice(0, DROPPED_ENTRY_NAME_MAX),
    origin: kind === 'key' && entry && typeof entry.origin === 'string' ? entry.origin : undefined,
    issues: d.codes,
    droppedAt: d.droppedAt,
  };
}

/** #3084 F5 — every unacknowledged drop: archived (from the append-only archive
    file, minus anything whose contentHash is in the acknowledged sidecar)
    plus whatever is still pending an archive append (unarchivedDrops, Task
    3b.6, listed with archiveId: null — the user must still be told even
    though the append hasn't landed; also filtered against the acknowledged
    set, for the edge case of a retried entry whose earlier attempt was
    already acknowledged). Synchronous: both files are small, and envDerived
    (sync, shared by every endpoint-CRUD 200 response) needs this too. */
export function listDroppedEndpointEntriesSync(): DroppedEndpointEntrySummary[] {
  const acknowledged = readAcknowledgedHashes();
  let archived: DroppedEndpointEntrySummary[] = [];
  try {
    archived = readFileSync(invalidEndpointsArchivePath(), 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map(parseArchiveLine)
      .filter((p): p is NonNullable<typeof p> => p !== null && !(p.contentHash && acknowledged.has(p.contentHash)))
      .map((p) => p.summary);
  } catch {
    archived = [];
  }
  const pending = unarchivedDrops.filter((d) => !acknowledged.has(d.contentHash)).map(summarisePending);
  return [...archived, ...pending];
}

export async function listDroppedEndpointEntries(): Promise<DroppedEndpointEntrySummary[]> {
  return listDroppedEndpointEntriesSync();
}

/** #3084 F5 review, item 6 — serialised through `writeChain` (the same chain
    every settings writer and mutateUserSettings use), so two concurrent
    acknowledge calls (a double click) read-modify-write the sidecar one at a
    time instead of racing a lost update. */
function readAndUnionAcknowledgedHashes(hashes: Iterable<string>): Promise<void> {
  const next = writeChain.then(async () => {
    const current = readAcknowledgedHashes();
    for (const h of hashes) current.add(h);
    await writeJsonAtomic(droppedEndpointEntriesAcknowledgedPath(), [...current]);
  });
  writeChain = next.catch(() => undefined);
  return next;
}

/** #3084 F5 — an archiveId not currently on disk (already acknowledged, still
    pending an archive append and so never had one, or simply unknown) is
    ignored rather than refused: an ack racing a retry or a duplicate click is
    not an error. Resolves each archiveId to its contentHash (item 5 — the
    sidecar stores hashes, never archiveIds) by re-reading the archive once. */
export async function acknowledgeDroppedEndpointEntries(archiveIds: string[]): Promise<void> {
  if (archiveIds.length === 0) return;
  const wanted = new Set(archiveIds);
  const hashesToAck = new Set<string>();
  try {
    for (const line of readFileSync(invalidEndpointsArchivePath(), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const parsed = parseArchiveLine(line);
      if (parsed && wanted.has(parsed.summary.archiveId as string) && parsed.contentHash) {
        hashesToAck.add(parsed.contentHash);
      }
    }
  } catch {
    return; // no archive file yet — nothing to acknowledge
  }
  if (hashesToAck.size === 0) return;
  await readAndUnionAcknowledgedHashes(hashesToAck);
}

function zodIssues(error: z.ZodError): string[] {
  return error.issues.map((i) => `${i.path.join('.') || '(entry)'}: ${i.message}`);
}

function zodIssueCodes(error: z.ZodError): string[] {
  return error.issues.map((i) => `${i.path.join('.') || '(entry)'}: ${i.code}`);
}

/** #3084 F5 review — stable regardless of key insertion order, so re-parsing
    the same bad entry on a later read (same process or after a restart)
    always hashes identically. */
function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function droppedEntryContentHash(entry: unknown): string {
  return createHash('sha256').update(canonicalStringify(entry)).digest('hex');
}

function dropInvalidEndpointEntries(raw: unknown, now: Date): { value: unknown; dropped: DroppedEndpointEntry[] } {
  const dropped: DroppedEndpointEntry[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { value: raw, dropped };
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...obj };
  const droppedAt = now.toISOString();
  if ('analyzerEndpoints' in obj) {
    if (!Array.isArray(obj.analyzerEndpoints)) {
      dropped.push({
        droppedAt,
        field: 'analyzerEndpoints',
        position: null,
        id: null,
        issues: ['analyzerEndpoints: not a list'],
        codes: ['analyzerEndpoints: invalid_type'],
        entry: obj.analyzerEndpoints,
        raw: obj.analyzerEndpoints,
        contentHash: droppedEntryContentHash(obj.analyzerEndpoints),
      });
      out.analyzerEndpoints = [];
    } else {
      const seenIds = new Set<string>();
      out.analyzerEndpoints = obj.analyzerEndpoints.filter((entry, i) => {
        const parsed = analyzerEndpointSchema.safeParse(entry);
        if (parsed.success && !seenIds.has(parsed.data.id)) {
          seenIds.add(parsed.data.id);
          return true;
        }
        const id = entry && typeof entry === 'object' ? ((entry as { id?: unknown }).id ?? null) : null;
        const issues = parsed.success
          ? [`id: repeats the id of an earlier endpoint (${JSON.stringify(parsed.data.id)}); the first is kept`]
          : zodIssues(parsed.error);
        dropped.push({
          droppedAt,
          field: 'analyzerEndpoints',
          position: i,
          id,
          issues,
          codes: parsed.success ? ['id: duplicate_id'] : zodIssueCodes(parsed.error),
          entry,
          raw: entry,
          contentHash: droppedEntryContentHash(entry),
        });
        return false;
      });
    }
  }
  if ('analyzerEndpointKeys' in obj) {
    const keys = obj.analyzerEndpointKeys;
    if (!keys || typeof keys !== 'object' || Array.isArray(keys)) {
      /* P25 — origin only, never a key, even from a malformed field. */
      const entry = Array.isArray(keys) ? keys.map(keyEntryOriginOnly) : keyEntryOriginOnly(keys);
      dropped.push({
        droppedAt,
        field: 'analyzerEndpointKeys',
        position: null,
        id: null,
        issues: ['analyzerEndpointKeys: not a map'],
        codes: ['analyzerEndpointKeys: invalid_type'],
        entry,
        raw: keys,
        contentHash: droppedEntryContentHash(entry),
      });
      out.analyzerEndpointKeys = {};
    } else {
      out.analyzerEndpointKeys = Object.fromEntries(
        Object.entries(keys as Record<string, unknown>).filter(([endpointId, entry]) => {
          const parsed = endpointKeyEntrySchema.safeParse(entry);
          if (parsed.success) return true;
          dropped.push({
            droppedAt,
            field: 'analyzerEndpointKeys',
            position: endpointId,
            id: endpointId,
            issues: zodIssues(parsed.error),
            codes: zodIssueCodes(parsed.error),
            entry: keyEntryOriginOnly(entry),
            raw: entry,
            /* Review pass 2, item 2 — hash the origin-only projection plus the
               endpoint id, NEVER the raw entry (which holds the key). */
            contentHash: droppedEntryContentHash({ id: endpointId, ...keyEntryOriginOnly(entry) }),
          });
          return false;
        }),
      );
    }
  }
  return { value: out, dropped };
}

/* #3084 P25 — a dropped key entry is archived with its origin only, never the key:
   the archive is a plain file beside the settings, and a key can be re-entered. A
   value with no `origin` (a bare string may BE the key) archives as {}. */
function keyEntryOriginOnly(entry: unknown): { origin?: unknown } {
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry) && 'origin' in entry
    ? { origin: (entry as { origin: unknown }).origin }
    : {};
}

/* Entries this process has already archived: a cold re-read of the same file does
   not append them twice. (A restart before any write can append them again; the
   archive is append-only, so a repeat costs a line, never an entry.) */
const archivedDrops = new Set<string>();

const archiveKey = (d: DroppedEndpointEntry): string => JSON.stringify([d.field, d.position, d.entry]);

/* #3084 F5 review, item 5 — durable de-dupe: the in-memory `archivedDrops` Set above only
   survives one process, so a restart re-appends the SAME bad entry under a FRESH archiveId.
   Reading the hashes already on disk lets the append skip an entry whose contentHash is
   already archived, durably, across restarts. */
function readExistingArchiveHashes(archive: string): Set<string> {
  try {
    return new Set(
      readFileSync(archive, 'utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => {
          try {
            return (JSON.parse(l) as { contentHash?: unknown }).contentHash;
          } catch {
            return undefined;
          }
        })
        .filter((h): h is string => typeof h === 'string'),
    );
  } catch {
    return new Set();
  }
}

async function archiveDroppedEndpointEntries(dropped: DroppedEndpointEntry[], archive: string): Promise<void> {
  /* #3084 F5 review, item 5 — also skip a hash the ON-DISK archive already has. */
  const onDisk = readExistingArchiveHashes(archive);
  const fresh = dropped.filter((d) => !archivedDrops.has(archiveKey(d)) && !onDisk.has(d.contentHash));
  if (fresh.length === 0) return;
  await mkdir(dirname(archive), { recursive: true });
  /* P25 — field by field, never the whole object: `raw` is in-memory only (a key entry's
     raw value holds the key), and only `entry` is safe to write. #3084 F5 — the line also
     carries a fresh `archiveId` (minted per append; no `acknowledgedAt`, acknowledgement
     lives only in the sidecar) and the never-a-value `codes`. */
  const lines = fresh.map((d) =>
    `${JSON.stringify({
      archiveId: randomUUID(),
      droppedAt: d.droppedAt,
      field: d.field,
      position: d.position,
      id: d.id,
      issues: d.issues,
      codes: d.codes,
      contentHash: d.contentHash,
      entry: d.entry,
    })}\n`,
  );
  await appendFile(archive, lines.join(''), { encoding: 'utf8', flag: 'a' });
  /* #3084 P25 — marked only once the append has succeeded; a failed append leaves the
     entries unmarked, so the retry appends them. */
  for (const d of fresh) archivedDrops.add(archiveKey(d));
}

/* #3084 P25 — dropped entries whose append failed. The next read retries them. Until
   that succeeds, every writer writes them back into the file raw (toDiskShape):
   each writer writes the whole merged object, which no longer holds them, so without
   that a write would delete them from disk before they are saved anywhere. */
let unarchivedDrops: DroppedEndpointEntry[] = [];
let archiveRetry: Promise<void> | null = null;

/* Never rejects: a failure is logged and kept pending. */
async function archiveOrKeepPending(dropped: DroppedEndpointEntry[]): Promise<void> {
  const archive = invalidEndpointsArchivePath();
  try {
    await archiveDroppedEndpointEntries(dropped, archive);
    unarchivedDrops = [];
  } catch (err) {
    unarchivedDrops = dropped;
    console.error(
      `[user-settings] could not append dropped analyzer endpoint entries to ${archive}; the next settings read retries, and until then settings writes keep those entries in the file unchanged:`,
      (err as Error)?.message,
    );
  }
}

/* Single-flight, like the cold read: concurrent warm reads share one retry. */
function retryUnarchivedDrops(): Promise<void> {
  if (!archiveRetry) {
    const retry = archiveOrKeepPending(unarchivedDrops);
    archiveRetry = retry;
    void retry.then(() => {
      if (archiveRetry === retry) archiveRetry = null;
    });
  }
  return archiveRetry;
}

/** What every settings writer puts on disk, always as a new object: the merged settings
    stamped `schemaVersion: 2`, with a `null` `sidecarUrl` left out (#2639: builds with a
    non-nullable schema share the file and would fail to parse a null). A `null`
    `defaultAnalysisModel` is left out for the same reason, and a chosen one carries the
    disk-only `defaultAnalysisModelChosen: true` marker (#5127).
    #3084 P25 — a write never refuses because an
    append failed: the merged settings are written with each still-unarchived dropped
    entry put back raw and unchanged, so the entry stays in the file until its append
    lands. The cache keeps `merged`, so the entry stays dropped from the loaded settings.
    - An endpoint list entry goes after the merged list's entries.
    - A key-map entry goes back under its endpoint id, unless this write saved a key for
      that id: the new key replaces it, and the dropped entry stays pending for the archive.
    - A whole field that was not a list or map goes back only while the merged field is
      still empty. */
function toDiskShape(merged: UserSettings): Record<string, unknown> {
  const disk: Record<string, unknown> = { ...merged, schemaVersion: USER_SETTINGS_SCHEMA_VERSION };
  if (disk.sidecarUrl === null) delete disk.sidecarUrl;
  if (typeof disk.defaultAnalysisModel === 'string') {
    disk.defaultAnalysisModelChosen = true;
  } else {
    delete disk.defaultAnalysisModel;
    delete disk.defaultAnalysisModelChosen;
  }
  if (unarchivedDrops.length === 0) return disk;
  const endpoints: unknown[] = [...merged.analyzerEndpoints];
  const keys: Record<string, unknown> = { ...merged.analyzerEndpointKeys };
  let endpointsField: unknown = endpoints;
  let keysField: unknown = keys;
  for (const d of unarchivedDrops) {
    if (d.field === 'analyzerEndpoints') {
      if (d.position !== null) endpoints.push(d.raw);
      else if (merged.analyzerEndpoints.length === 0) endpointsField = d.raw;
    } else if (d.position === null) {
      if (Object.keys(merged.analyzerEndpointKeys).length === 0) keysField = d.raw;
    } else if (!Object.hasOwn(merged.analyzerEndpointKeys, String(d.position))) {
      keys[String(d.position)] = d.raw;
    }
  }
  return { ...disk, analyzerEndpoints: endpointsField, analyzerEndpointKeys: keysField };
}

/* Names the entry's position and id, never its values (a key entry holds a key). */
function droppedEntryWarning(d: DroppedEndpointEntry, archive: string): string {
  const what =
    d.field === 'analyzerEndpointKeys'
      ? d.position === null
        ? 'analyzerEndpointKeys is not a map; ignoring it'
        : `dropping invalid key entry for analyzer endpoint ${JSON.stringify(d.position)}`
      : d.position === null
        ? 'analyzerEndpoints is not a list; ignoring it'
        : `dropping invalid analyzer endpoint #${d.position} (id ${JSON.stringify(d.id)})`;
  return `[user-settings] ${what}; the entry was saved to ${archive}`;
}

/* THE READ PATH'S INVARIANTS (#3625 delta review 3). Every change to the
   read path below, and to the marker handling in state-io.ts, keeps all four;
   user-settings.invariants.test.ts holds one describe per invariant.

     I1  A read never commits values older than the newest completed write in
         this process. (`writeGeneration`: a read that a write overtook keeps
         the write's cache instead of committing what it read.)
     I2  A deliberate delete (no live write in flight) resets to defaults and
         never resurrects. (A write-in-flight marker that outlived its write
         is swept - by writes, and by every read that finds main present - and
         one not yet swept counts only if it can explain the absence, below.)
     I3  A crash mid-write that THIS PROCESS CAN ATTRIBUTE is recovered from
         backup at most once, then main is rewritten. Attributable means a live
         marker (a write may be between its renames now: the read waits for it, bounded; a rename-in that lands
         meanwhile is served from main, else it serves the backup and writes nothing), a marker this process kept after its own failed write,
         or a dead marker NEWER than this process's last sighting of a present
         main (`mainSeenAt`). A stranded recovery whose markers are all dead
         writes the recovered settings back to main and drops the markers; one
         served under a live marker writes nothing and commits a stamp that
         forces the next read to re-decide, so it is written back once the
         marker dies.
         THE WARM CASE (#3625 pass 7, owner decision): a dead marker that was
         already present at that sighting is NOT attributed. It may have been a
         write in flight then (the marker is created before main is renamed
         away), so a sibling that began its save before our last sighting and
         then crashed looks the same on disk as a stale marker followed by a
         delete. DELETE WINS: it is a reset (I2). The accepted cost: that
         sibling's save is lost.
         THE COLD CASE (#3625 pass 6, owner decision): at boot there is no
         sighting, and a dead marker beside a missing main is ambiguous between
         a crash mid-save (I3) and a stale marker followed by a delete (I2).
         DELETE WINS: it is a reset to defaults, and the backups are dropped
         like any reset's.
     I4  Any uncertainty (a readdir error, a marker stat error other than
         ENOENT, unknown marker state) refuses writes
         rather than serving defaults. (It is handled like a non-parse read
         error: the last-known settings stay, `readUnverified` is set.) */

/** Reads from disk; falls back to defaults when the file is missing or
    malformed. Cached in-process so the hot paths (selectAnalyzer, sidecar
    URL resolution) don't re-parse JSON on every request.

    Malformed JSON on the main file recovers from the newest parseable
    `.bak.N` snapshot (see readJsonWithRecovery); only when NOTHING parses —
    main file and every backup — does this fall back to in-memory defaults,
    flagging the corruption via isUserSettingsFileCorrupt() instead of
    throwing (a throw here would leave `cached` unset forever, so every
    subsequent call — boot warm-up, the sidecar supervisor, every route —
    would re-attempt and re-fail the same parse until the process restarts).

    Detects out-of-band changes (a hand-repair, a restore, a sibling
    worktree's server writing the shared file) by comparing the file's
    current mtime+size against the stamp recorded when the cache was
    populated (see cachedFileStamp); on a mismatch the file is re-read.
    `cached` is NEVER cleared while that re-read is in flight — the ~18
    synchronous resolvers below read `cached` directly, and a null gap would
    hand every one of them a factory default for the duration (#3175 Q3:
    measured flipping a saved `allowCloudFallback: false` to `true`). The
    re-read computes into locals and swaps the cache in one synchronous
    assignment, so a sync reader sees either the pre-change or the
    post-change settings, never a default. */
export async function readUserSettings(): Promise<UserSettings> {
  // If another read is already in flight, await it instead of racing
  if (inFlightRead) return inFlightRead;
  /* `!readUnverified`: after a read hiccup the cache is unverified, but the
     stamp of an unchanged file still matches it — so without this the cache
     was never re-verified and every writer stayed refused. */
  if (cached && !readUnverified && cacheMatchesDisk()) {
    /* #3084 P25 — a failed append left entries unarchived: retry it on this read. The
       stamp check is unchanged; this only adds the retry to the warm path. */
    if (unarchivedDrops.length > 0) await retryUnarchivedDrops();
    return cached;
  }

  // Start the in-flight read before any awaits below, so concurrent callers
  // see it and await the same promise instead of each racing independently
  const readPromise = performUserSettingsRead();
  inFlightRead = readPromise;
  try {
    return await readPromise;
  } finally {
    inFlightRead = null;
  }
}

/** Everything the read path derives from disk, committed to the module
    globals in ONE synchronous step (see commitRead) so no `await` can sit
    between a partially-updated cache and its stamp/flag. */
/** Bumped by every writer as it assigns `cached` (stampCacheAfterWrite), so a
    read can tell whether a write completed while it was on disk (I1). */
let writeGeneration = 0;

/** When this process last saw the settings file present (a read that parsed
    main, or a write that landed it); `null` until it has. A dead
    write-in-flight marker older than this is not attributed to a later
    absence: owner decision, delete wins (I3's warm case). */
let mainSeenAt: number | null = null;

type ReadOutcome = {
  settings: UserSettings;
  corrupt: boolean;
  stamp: FileStamp | null;
};

function commitRead(generation: number, outcome: ReadOutcome): UserSettings {
  /* I1: a write completed while this read was on disk. What the read saw can
     be older than that write (a backup read in the write's rename window), so
     the write's cache stands; its stamp makes the next read re-verify. */
  if (cached && generation !== writeGeneration) return cached;
  cached = outcome.settings;
  settingsFileCorrupt = outcome.corrupt;
  cachedFileStamp = outcome.stamp;
  readUnverified = false;
  return cached;
}

function anyBackupExists(): boolean {
  for (let i = 1; i <= USER_SETTINGS_BACKUP_KEEP; i += 1) {
    if (existsSync(`${USER_SETTINGS_PATH}.bak.${i}`)) return true;
  }
  return false;
}

/** What builds before #5127 write for an absent defaultAnalysisModel. Fixed: builds from
    #5127 on never write a model for an absent key, so this value never changes and nothing
    is ever added to it, whatever the shipped default becomes. */
export const OLDER_BUILD_ANALYSIS_MODEL_FILL = 'qwen3.5:4b';

/** The #5127 read rule, applied to file content before the defaults are merged under it.
    Drops `defaultAnalysisModel` (nobody chose one) when it is not a non-empty string, or
    when it is the older-build fill, unmarked, and the file's engine is local or absent.
    Under `gemini` or `openai` that unmarked model stays chosen, so no run moves to a cloud
    engine. Pure, never throws, returns `raw` itself when there is nothing to change. Its
    result is never written back: a read does not rewrite the file for this rule. */
export function normalizeAnalysisModelChoice(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw;
  const file = raw as Record<string, unknown>;
  if (!Object.hasOwn(file, 'defaultAnalysisModel')) return raw;
  const model = file.defaultAnalysisModel;
  const chosen =
    typeof model === 'string' &&
    model !== '' &&
    (model !== OLDER_BUILD_ANALYSIS_MODEL_FILL ||
      file.defaultAnalysisModelChosen === true ||
      file.analysisEngine === 'gemini' ||
      file.analysisEngine === 'openai');
  if (chosen) return raw;
  const { defaultAnalysisModel: _notChosen, ...rest } = file;
  return rest;
}

/** The pure half of a settings read, shared by performUserSettingsRead and primeUserSettingsCacheReadOnly so
    the two cannot drift: the four read-time migrations, the invalid-endpoint
    drop and the schema parse (a parse failure is the defaults). `migrated` is the migrated file content, `raw`
    itself when nothing migrated; `dropped` are the endpoint entries the drop removed. It writes nothing. */
function deriveSettingsFromRaw(
  raw: unknown,
  now: Date,
): { settings: UserSettings; migrated: unknown; dropped: DroppedEndpointEntry[] } {
  const migrated = migrateSidecarUrlChoice(
    migrateLegacyRateLimitOverrides(migrateLegacyAnalyzerModelFields(migrateLegacyEagerLoadFields(raw))),
  );
  const { value: loaded, dropped } = dropInvalidEndpointEntries(migrated, now);
  const parsed = userSettingsSchema.safeParse({
    ...DEFAULT_USER_SETTINGS,
    ...(normalizeAnalysisModelChoice(loaded) as object),
  });
  return { settings: parsed.success ? parsed.data : { ...DEFAULT_USER_SETTINGS }, migrated, dropped };
}

/** The disk read proper. Touches no module global until commitRead — every
    `await` in here runs with the previous `cached` still fully in place. */
async function performUserSettingsRead(): Promise<UserSettings> {
  const generation = writeGeneration;
  await migrateLegacyUserSettings({
    from: LEGACY_USER_SETTINGS_PATH,
    to: USER_SETTINGS_PATH,
    overridden: SETTINGS_PATH_OVERRIDDEN,
  });
  /* An absent main is a RESET (the user deleted the file) unless a rotating
     write's in-flight marker EXPLAINS the absence (I3: live, kept by our own
     failed write, or newer than our last sighting of main), which makes it a
     STRANDED file: a sibling server between its two renames, or a write that
     died there. The decision is taken AFTER a null read, marker first and main
     second: a rename-in that lands in between is then seen as a present main,
     never as a reset. */
  const readFromDisk = (recoverMissing: boolean) =>
    readJsonWithRecovery<unknown>(USER_SETTINGS_PATH, { keep: USER_SETTINGS_BACKUP_KEEP, recoverMissing });
  let raw: unknown;
  let stranded = false;
  /* The stamp of the file this read actually parsed, taken BEFORE the read (a
     change after it makes the next read re-verify, never the reverse); `null`
     for a backup recovered while main is absent. Never a stat at commit time. */
  let readStamp = statFileStamp();
  try {
    raw = await readFromDisk(false);
    if (!raw) {
      const marker = writeMarkersExplainAbsence(USER_SETTINGS_PATH, mainSeenAt);
      if (existsSync(USER_SETTINGS_PATH)) {
        readStamp = statFileStamp();
        raw = await readFromDisk(false); // a rename-in landed after our read
      } else if (marker && anyBackupExists()) {
        /* A marker with no backup at all cannot be a rotation in its rename
           window (that always leaves `.bak.1`): it is a dead marker beside a
           deliberate delete of main AND every backup, so it falls through to
           the reset below (I2). */
        stranded = true;
        /* Not `null`: an absent main matches a `null` stamp, so a strand served
           under a live marker (no write-back below) would be served from the
           cache forever and never re-decided once the marker dies (#3625 pass 7).
           A successful write-back overwrites this. */
        readStamp = STAMP_FORCE_REREAD;
        raw = await readFromDisk(true);
        /* I3: every marker is dead (no live writer can rename-in over us), so
           write the recovered settings back to main - the recovery happens
           once - and that write sweeps the dead markers. A live marker is a
           sibling mid-write: the read already waited for it (bounded), so serve
           the backup, write nothing under it. Main
           reappearing, or a write of ours completing, while the backup was read
           means a writer finished: never write the backup over it (I1). */
        if (
          raw &&
          generation === writeGeneration &&
          !existsSync(USER_SETTINGS_PATH) &&
          !sweepDeadWriteMarkers(USER_SETTINGS_PATH, false)
        ) {
          try {
            /* The migrated shape, not `raw`: the migration write-back below skips a
               strand, so this is the one write (a second would rotate a backup away). */
            const { migrated } = deriveSettingsFromRaw(raw, new Date());
            await writeJsonAtomic(USER_SETTINGS_PATH, migrated, { rotate: { keep: USER_SETTINGS_BACKUP_KEEP } });
            readStamp = statFileStamp();
            mainSeenAt = Date.now();
          } catch (writeErr) {
            /* A stamp no file carries: without it the `null` stamp of an absent
               main matches the disk, and no warm read would ever retry. */
            readStamp = STAMP_FORCE_REREAD;
            console.warn(
              `[user-settings] recovered ${USER_SETTINGS_PATH} from its backup but could not write it back ` +
                `(${(writeErr as Error).message}); the next read recovers again.`,
            );
          }
        }
      }
    }
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      /* #3625 review — a read error that is NOT a parse failure (EBUSY / EPERM /
         EIO: a transient lock on a HEALTHY file) says nothing about the file's
         content, so it is never corruption and is never cached against the
         file's stamp. Keep whatever is cached; at boot, with nothing cached,
         serve defaults WITHOUT `corrupt` and a stamp no file carries so the
         next read re-reads. Either way `readUnverified` makes every writer
         refuse until a read succeeds — persisting these defaults would
         silently overwrite the user's file (re-enabling `allowCloudFallback`). */
      console.warn(
        `[user-settings] ${USER_SETTINGS_PATH} could not be read (${(err as Error).message}); ` +
          'keeping the last-known settings and retrying on the next read.',
      );
      readUnverified = true;
      if (cached) return cached;
      /* Returned, NOT cached: assigning `cached` here made the sync resolvers
         (and the ANALYZER_ALLOW_CLOUD_FALLBACK=0 pre-cache under-ride) see
         factory defaults as if they were read from the file. A null cache
         already forces the next read to go to disk. */
      settingsFileCorrupt = false;
      return { ...DEFAULT_USER_SETTINGS };
    }
    /* Main file AND every backup are unparseable (or no backup exists yet —
       the first corruption ever seen). readJsonWithRecovery already tried
       every candidate; only log here, once, for this terminal case — a
       successful backup recovery below logs its own single warning instead.
       The stamp is the CORRUPT file's, so a hand-repair changes it and the
       next read picks the repair up. */
    console.warn(
      `[user-settings] ${USER_SETTINGS_PATH} and its backups are all unreadable (${(err as Error).message}); ` +
        'using in-memory defaults.',
    );
    return commitRead(generation, {
      settings: { ...DEFAULT_USER_SETTINGS },
      corrupt: true,
      stamp: readStamp,
    });
  }
  if (!raw && stranded) {
    /* Stranded and no backup parses: the same total loss as a corrupt main. With a
       warm cache, keep it (and stay unverified so writers refuse): swapping factory
       defaults in would re-enable allowCloudFallback. */
    if (cached) {
      console.warn(
        `[user-settings] ${USER_SETTINGS_PATH} is absent mid-write and its backups are unreadable; ` +
          'keeping the last-known settings and retrying on the next read.',
      );
      readUnverified = true;
      return cached;
    }
    console.warn(`[user-settings] ${USER_SETTINGS_PATH} is absent and its backups are unreadable; using in-memory defaults.`);
    return commitRead(generation, {
      settings: { ...DEFAULT_USER_SETTINGS },
      corrupt: true,
      stamp: null,
    });
  }
  if (!raw) {
    /* No file on disk and no write in flight: a first run, or the user deleted the
       file to reset their settings. Either way it is defaults - and any `.bak.N`
       left behind is dropped now so it can never resurrect the old settings later
       (the next rotating save would otherwise carry them into the chain). A `null`
       stamp records the absence, so the file appearing later - before this process
       has written anything - is detected as a change (#3175 Q4). */
    if (!existsSync(USER_SETTINGS_PATH)) {
      for (let i = 1; i <= USER_SETTINGS_BACKUP_KEEP; i += 1) {
        try {
          unlinkSync(`${USER_SETTINGS_PATH}.bak.${i}`);
        } catch {
          /* Not there. */
        }
      }
    }
    return commitRead(generation, {
      settings: { ...DEFAULT_USER_SETTINGS },
      corrupt: false,
      stamp: null,
    });
  }
  if (!stranded) {
    /* Main was read, so it was present: record the sighting (I3) and sweep the
       markers that cannot belong to a live write, so a dead one does not wait
       for the next save to go (I2). Best-effort: a directory that cannot be
       listed now is retried by the next write or read. */
    mainSeenAt = Date.now();
    try {
      sweepDeadWriteMarkers(USER_SETTINGS_PATH);
    } catch {
      /* See above. */
    }
  }
  // The migrations, the endpoint drop and the schema parse: one derivation, shared
  // with primeUserSettingsCacheReadOnly. The write-back and the archive stay here, in the same order as before.
  const { settings, migrated, dropped } = deriveSettingsFromRaw(raw, new Date());
  /* Not for a strand (I3): on a stranded read main must not be written under a live
     sibling marker (the stamp is STAMP_FORCE_REREAD, so a later read migrates once
     the sibling is done). When the marker is dead, the strand write-back above
     already wrote `migrated`, so a second write would be redundant. */
  if (migrated !== raw && !stranded) {
    await writeJsonAtomic(USER_SETTINGS_PATH, migrated, { rotate: { keep: USER_SETTINGS_BACKUP_KEEP } }).catch(
      (err) => {
        console.warn('[user-settings] legacy-field migration write failed (non-fatal):', err);
      },
    );
  }
  if (dropped.length > 0) {
    /* #3084 P25 — the append runs BEFORE commitRead publishes the cache and this read
       resolves, so no writer (they all read first, inside writeChain) can persist the
       drop before the entry is saved. A failed append keeps the entries pending: the
       next read retries it, and until it lands every writer writes them back into the
       file raw (toDiskShape) instead of refusing. The migration write above
       writes `migrated`, which still holds the entries. */
    await archiveOrKeepPending(dropped);
    const archive = invalidEndpointsArchivePath();
    for (const d of dropped) console.warn(droppedEntryWarning(d, archive));
  }
  // A successful read or backup recovery means the corruption episode, if any, is over.
  return commitRead(generation, {
    settings,
    corrupt: false,
    stamp: readStamp,
  });
}

/** Synchronous cached view. Returns the in-memory copy if any prior
    `readUserSettings()` has run; otherwise the static defaults. Used by
    code paths that can't `await` (e.g. the module-load workspace root
    resolution in paths.ts), with a side-effect call to readUserSettings()
    upstream to warm the cache. */
export function getCachedUserSettings(): UserSettings {
  return cached ?? { ...DEFAULT_USER_SETTINGS };
}

/** Fills the cache from `path` and writes NOTHING: no legacy-file copy, no
    migration write-back, no archive append, no backup recovery or sweep (all of
    which readUserSettings() can do). For an offline tool that must see the owner's
    saved settings but promises to write only under its own directory (the #2254
    runner). An absent file is the defaults, like a first run; an unparseable one
    throws, because defaults would silently stand in for the owner's settings. The
    in-memory result is what readUserSettings() would commit, minus the stamp, so a
    later readUserSettings() simply re-reads. */
export function primeUserSettingsCacheReadOnly(path: string = USER_SETTINGS_PATH): void {
  let raw: unknown = null;
  if (existsSync(path)) {
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      throw new Error(`user settings ${path} could not be read (${(err as Error).message}); not running on defaults`);
    }
  }
  if (raw === null || typeof raw !== 'object') {
    cached = { ...DEFAULT_USER_SETTINGS };
    return;
  }
  cached = deriveSettingsFromRaw(raw, new Date()).settings;
}

/** The cached analysis model choice: a string when one was chosen, `null` when
    nobody chose one, `undefined` before the cache has warmed (#5127). The model
    resolvers in config/ollama-resolved.ts treat the last two alike. */
export function getCachedDefaultAnalysisModelIfSet(): string | null | undefined {
  return cached?.defaultAnalysisModel;
}

const patchSchema = userSettingsSchema.partial();

/** Helper to snapshot corrupt settings bytes before they're overwritten.
    Called before each write to ensure a corruption episode doesn't get
    clobbered by a routine save. Creates a `.corrupt-<timestamp>` diagnostic
    snapshot containing the last-known corrupt bytes (if any) so a user can
    hand-inspect/recover them later. Must be called BEFORE writeJsonAtomic
    so the snapshot captures the corrupt bytes, not the freshly-written data. */
async function snapshotCorruptBytesBeforeWrite(): Promise<void> {
  if (readUnverified) {
    throw new Error(
      `[user-settings] refusing to write ${USER_SETTINGS_PATH}: the file could not be read just now, ` +
        'so writing would replace it with unverified settings. Retry.',
    );
  }
  if (settingsFileCorrupt) {
    /* The damaged bytes are main's - or, when a stranded write left main absent, the
       newest backup's (the banner promises this snapshot either way). */
    const damaged = [USER_SETTINGS_PATH, ...Array.from({ length: USER_SETTINGS_BACKUP_KEEP }, (_, i) => `${USER_SETTINGS_PATH}.bak.${i + 1}`)].find(
      (p) => existsSync(p),
    );
    if (damaged) await copyFile(damaged, `${USER_SETTINGS_PATH}.corrupt-${Date.now()}`);
  }
}

/** Helper to clear the corruption flag after a successful write.
    Called after writeJsonAtomic succeeds so the banner goes away. */
function clearCorruptFlagAfterWrite(): void {
  settingsFileCorrupt = false;
}

/** A stamp no real file can carry. Recorded when a writer cannot vouch that
    the file on disk is the one it just wrote, so the next readUserSettings()
    re-reads instead of trusting `cached`. */
const STAMP_FORCE_REREAD: FileStamp = { mtimeMs: -1, size: -1 };

/** Re-stamp the cache from the file a writer just wrote, so the next read
    doesn't mistake this process's own write for an out-of-band change and
    re-parse the JSON (#3175 P1). The stat happens AFTER writeJsonAtomic's
    rename resolves, so a sibling process writing in that gap could get ITS
    file recorded against OUR `cached = merged` — guarded by checking the
    stat'd size against the byte length writeJsonAtomic serialises: a
    mismatch (or a failed stat) records STAMP_FORCE_REREAD, and the next
    read self-heals from disk exactly as it would have with no stamp at
    all. */
function stampCacheAfterWrite(written: object): void {
  writeGeneration += 1;
  mainSeenAt = Date.now(); // the write landed main (I3)
  const now = statFileStamp();
  const expectedSize = Buffer.byteLength(JSON.stringify(written, null, 2), 'utf8');
  cachedFileStamp = now !== null && now.size === expectedSize ? now : STAMP_FORCE_REREAD;
}

/** Merges `patch` into the on-disk file, validating each field. Returns the
    new merged settings. Concurrent PUTs are serialised through `writeChain`
    so two near-simultaneous saves can't race the temp-file-then-rename. */
export async function writeUserSettings(patch: unknown): Promise<UserSettings> {
  const sanitised = stripForbiddenKeys(patch);
  const validated = patchSchema.parse(sanitised);
  /* Merge ONLY the keys the caller actually sent. `patchSchema`
     (userSettingsSchema.partial()) still applies every field's `.default()` for
     keys the PUT OMITTED — Zod fires defaults even under `.partial()`, so the
     parsed object carries e.g. `analyzerKeepAliveByModel: {}`,
     `configOverrides: {}`, `analysisEngine: 'local'` even when the request never
     mentioned them. The old `{ ...current, ...validated }` therefore RESET every
     default-carrying field on any targeted save — the analysing-screen
     phase-model dropdown sends just `analyzerPhase0Model`, which silently wiped
     the user's per-model keep-alive map and registry overrides on disk. Keying
     the merge off the sanitised INPUT keys makes an omitted field mean
     "leave as-is", matching the mock save path (mockPutUserSettings). */
  const sentKeys = Object.keys(sanitised as Record<string, unknown>);
  const validatedRecord = validated as Record<string, unknown>;
  const next = writeChain.then(async () => {
    const current = await readUserSettings();
    const merged: UserSettings = { ...current };
    for (const key of sentKeys) {
      if (key in validatedRecord) (merged as Record<string, unknown>)[key] = validatedRecord[key];
    }
    /* A genuine change to the default TTS model is an explicit user choice —
       latch the sentinel so getResolvedTtsModelKey honours it instead of
       preferring Qwen. (GET returns the STORED key, so a no-op round-trip
       sends the same value back and never trips this.) */
    if (
      sentKeys.includes('defaultTtsModelKey') &&
      validated.defaultTtsModelKey !== undefined &&
      validated.defaultTtsModelKey !== current.defaultTtsModelKey
    ) {
      merged.defaultTtsModelKeyExplicit = true;
    }
    /* #2639 — a deliberate choice of the factory address must not be stored as
       the exact string an older build fills in, or the next read deletes it. */
    if (sentKeys.includes('sidecarUrl') && merged.sidecarUrl === DEFAULT_LOCAL_TTS_URL) {
      merged.sidecarUrl = `${DEFAULT_LOCAL_TTS_URL}/`;
    }
    const written = toDiskShape(merged);
    await snapshotCorruptBytesBeforeWrite();
    await writeJsonAtomic(USER_SETTINGS_PATH, written, { rotate: { keep: USER_SETTINGS_BACKUP_KEEP } });
    clearCorruptFlagAfterWrite();
    stampCacheAfterWrite(written);
    cached = merged;
    return merged;
  });
  writeChain = next.catch(() => undefined);
  return next;
}

/* Strip server-derived (read-only) fields and any secret-shaped field name.
   The frontend should never need to send these, but defending against a
   malformed/abusive client keeps the .env-only invariant honest. */
const FORBIDDEN_KEYS = new Set([
  'apiKeyStatus',
  'workspaceRoot',
  'workspaceSource',
  'corruptSettingsFile',
  'settingsFileUnreadable',
  'geminiApiKey',
  'apiKey',
  'gemini_api_key',
  'GEMINI_API_KEY',
  /* fs-1 upgrade bookkeeping — written only by writeUpgradeMeta, never by a
     client PUT. */
  'schemaVersion',
  'lastSeenAppVersion',
  'showWhatsNew',
  /* fs-21 first-run flow — written only by writeSetupCompletedAt. */
  'setupCompletedAt',
  /* guided tour — written only by writeTourCompletedAt. */
  'tourCompletedAt',
  /* #3084 PR 3b — analyzer endpoints are written only by the endpoint routes;
     their keys only by PUT /api/analyzer/endpoints/{id}/key; the key status is
     derived on GET. */
  'analyzerEndpoints',
  'analyzerEndpointKeys',
  'analyzerEndpointKeyStatus',
  /* #3084 F5 — the dropped-endpoint-entry list is response-only (built by
     envDerived in routes/user-settings.ts); the acknowledge route is its only
     writer. Defensive-only, exactly like corruptSettingsFile above: it is never
     added to userSettingsSchema's shape, so the general PUT already strips it. */
  'droppedEndpointEntries',
  /* #3084 Test-action records — written only by writeAnalyzerCapabilityRecord. */
  'analyzerCapabilitiesByModel',
]);

function stripForbiddenKeys(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}
/* #3084 P23 — a saved selection may now name an OpenAI-compatible endpoint (PR 3d): the
   `defaultAnalysisModel` field and the two phase-model knobs. `analyzer.ollama.model` is the one
   exception, permanently: it is the Ollama tag the local engine sends, so an endpoint id there is
   refused at save rather than accepted and silently ignored at run time.
   `config/ollama-resolved.ts`'s `getResolvedOllamaModel` also returns the knob default for such a
   value — defence in depth, not the only guard. */
export const ENDPOINT_ID_REFUSED_KNOBS = ['analyzer.ollama.model'] as const;
const ENDPOINT_ID_REFUSAL = 'An OpenAI-compatible endpoint model cannot be used here: this setting is the Ollama model tag.';

export function endpointModelIdRefusals(patch: unknown): Array<{ path: string[]; message: string }> {
  if (!patch || typeof patch !== 'object') return [];
  const p = patch as Record<string, unknown>;
  const isEndpointId = (v: unknown): boolean => typeof v === 'string' && inferEngineFromModelId(v.trim()) === 'openai';
  const out: Array<{ path: string[]; message: string }> = [];
  const overrides = p.configOverrides;
  if (overrides && typeof overrides === 'object') {
    for (const knob of ENDPOINT_ID_REFUSED_KNOBS) {
      if (isEndpointId((overrides as Record<string, unknown>)[knob])) {
        out.push({ path: ['configOverrides', knob], message: ENDPOINT_ID_REFUSAL });
      }
    }
  }
  return out;
}

/** Synchronous resolver: returns the effective sidecar URL, with per-worktree
    port support (#2632). Precedence:
    1. Cached sidecarUrl whenever it is a string, i.e. somebody chose it,
       the factory address included (#2639)
    2. LOCAL_TTS_URL env var, only if non-default (dynamic override, #2632 N1)
    3. Derived from LOCAL_TTS_PORT env var (per-worktree isolation)
    4. Derived from default 9000 fallback

    Strips trailing slashes for consistency with prior call-site behaviour. */
export function getResolvedSidecarUrl(): string {
  const c = cached;

  // 1. A chosen sidecarUrl wins. null means "not chosen"; the read-time
  //    migration and the reserved spelling keep factory-filled values out of the
  //    cache, so there is no comparison with the factory address here (#2639).
  if (typeof c?.sidecarUrl === 'string') {
    const raw = c.sidecarUrl;
    if (isPrivateHostUrl(raw)) {
      return raw.replace(/\/+$/, '');
    }
    /* Non-private user URL fails srv-21 guard */
    if (raw !== lastWarnedSidecarUrl) {
      lastWarnedSidecarUrl = raw;
      console.warn(
        `[srv-21] Ignoring non-local sidecar URL from user settings ${JSON.stringify(raw)} — ` +
          `falling back to LOCAL_TTS_URL or derived URL. The sidecar must run on a loopback/private host.`,
      );
    }
  }

  // 2. Check LOCAL_TTS_URL env var — but only if it's NOT the default value (#2632 N1).
  //    A DEFAULT-valued LOCAL_TTS_URL is indistinguishable from unset, so don't let it
  //    shadow the per-worktree port derivation. A non-default value is an explicit choice.
  if (
    process.env.LOCAL_TTS_URL &&
    normalizeSidecarUrlForCompare(process.env.LOCAL_TTS_URL) !== normalizeSidecarUrlForCompare(DEFAULT_LOCAL_TTS_URL)
  ) {
    const raw = process.env.LOCAL_TTS_URL;
    /* srv-21 guard — refuse non-private hosts to block SSRF */
    if (isPrivateHostUrl(raw)) {
      return raw.replace(/\/+$/, '');
    }
    if (raw !== lastWarnedEnvSidecarUrl) {
      lastWarnedEnvSidecarUrl = raw;
      console.warn(
        `[srv-21] Ignoring non-local sidecar URL from LOCAL_TTS_URL ${JSON.stringify(raw)} — ` +
          `falling back to derived URL. The sidecar must run on a loopback/private host.`,
      );
    }
  }

  // 3. Derive from LOCAL_TTS_PORT (per-worktree port isolation, #2632)
  const port = resolveSidecarPort();
  /* 127.0.0.1, not localhost — the sidecar binds 127.0.0.1 by default
     (start.ps1/start.sh's $bindHost, overridable via LOCAL_TTS_HOST;
     spawn-sidecar.ts's DEFAULT_HOST is the matching default this server
     process itself probes/health-checks against, not a bind directive), and
     on a box where "localhost" resolves ::1 first, every request built from
     this URL (generation.ts's pre-flight /health check, the catalog audit,
     etc.) hangs on the IPv6 attempt with nothing listening, surfacing as a
     503 on POST /generation or a stalled catalog-audit rather than a fast,
     successful call. scripts/remint-anchored-variants.mjs is a separate,
     standalone sidecar-URL construction site (not routed through this
     resolver) with the same fix applied for the same reason. */
  return `http://127.0.0.1:${port}`;
}
let lastWarnedSidecarUrl: string | null = null;
/* Separate from lastWarnedSidecarUrl (#2632 N19) — the two srv-21 rejection
   sites above (user settings sidecarUrl, LOCAL_TTS_URL) must dedupe
   independently, or an identical rejected value on both sources latches the
   first site's variable and silently suppresses the second site's warning,
   which names a different source in its log line. */
let lastWarnedEnvSidecarUrl: string | null = null;

/** Plan 43 — controls whether server/src/index.ts spawns the TTS sidecar
    at app.listen time. Resolution chain:
      1. process.env.DISABLE_AUTOSTART_SIDECAR === '1' → false (CI / tests
         can hard-disable regardless of the on-disk preference).
      2. cached user-settings autoStartSidecar (if defined).
      3. DEFAULT_USER_SETTINGS.autoStartSidecar (true).
    Returns boolean; never undefined. */
export function getResolvedAutoStartSidecar(): boolean {
  if (process.env.DISABLE_AUTOSTART_SIDECAR === '1') return false;
  const c = cached;
  return c?.autoStartSidecar ?? DEFAULT_USER_SETTINGS.autoStartSidecar ?? true;
}

/** Plan 111 — number of chapters the generation queue synthesises
    concurrently. Resolution chain:
      1. process.env.GEN_WORKERS — for CI / tests / ops. (Renamed from the
         plan-87 GEN_CHAPTER_CONCURRENCY, which is retired as of plan 111
         wave 4.)
      2. cached user-settings generationWorkers (if defined).
      3. DEFAULT_USER_SETTINGS.generationWorkers (1).
    Returns an integer ≥ 1; never undefined. Queue/synthesis concurrency only
    — the GPU semaphore is the separate VRAM guard. */
export function getResolvedGenerationWorkers(): number {
  // Precedence: env GEN_WORKERS → Advanced-Settings config override
  // (tts.gen.workers) → legacy generationWorkers user-setting → default.
  // Reads configOverrides directly (same module) to avoid a cycle with
  // config/resolver.ts, which imports readConfigOverrides from here.
  const envRaw = process.env.GEN_WORKERS;
  const envN = envRaw ? Number.parseInt(envRaw, 10) : NaN;
  if (Number.isFinite(envN) && envN >= 1) return envN;
  const override = readConfigOverrides()['tts.gen.workers'];
  if (typeof override === 'number' && Number.isFinite(override) && override >= 1) {
    return Math.floor(override);
  }
  const c = cached;
  const fromSettings = c?.generationWorkers;
  if (typeof fromSettings === 'number' && Number.isFinite(fromSettings) && fromSettings >= 1) {
    return fromSettings;
  }
  return DEFAULT_USER_SETTINGS.generationWorkers ?? 1;
}

export interface ResolvedBackupConfig {
  enabled: boolean;
  cadence: (typeof BACKUP_CADENCE_VALUES)[number];
  retention: number;
}

/** srv-2 — resolve the auto-backup config from cached user-settings, falling
    back to the factory defaults (ON / daily / keep 14). Synchronous read from
    the in-process cache; never blocks. */
export function getResolvedBackupConfig(): ResolvedBackupConfig {
  const c = cached;
  return {
    enabled: c?.backupEnabled ?? DEFAULT_USER_SETTINGS.backupEnabled ?? true,
    cadence: c?.backupCadence ?? DEFAULT_USER_SETTINGS.backupCadence ?? 'daily',
    retention: c?.backupRetention ?? DEFAULT_USER_SETTINGS.backupRetention ?? 14,
  };
}

export type QwenInstallState = 'not-installed' | 'weights-missing' | 'ready' | 'loaded';

/* fs-38 Wave 3c Task 19 — generalized per-engine install-state store. Same
   union of states as QwenInstallState above and CoquiInstallState
   (tts/coqui-install-detect.ts) — the two engines share this ONE store and
   ONE refresh path (disk probe at boot + health-poll refresh, see index.ts /
   routes/sidecar-health.ts) instead of a bespoke get/set pair duplicated per
   engine. `CloneEngine` ('qwen' | 'coqui') is the only pair that currently
   needs a cached install-state (the resolver's per-engine
   "is this engine unavailable this run" signal, fs-38 Wave 3c Task 20). */
export type CloneEngineInstallState = QwenInstallState;

/* Last install-state observed for each clone-capable engine. Both start
   'not-installed' so a cold boot (before the first disk probe / health poll)
   never optimistically claims either engine is usable. */
const lastKnownEngineInstallState: Record<CloneEngine, CloneEngineInstallState> = {
  qwen: 'not-installed',
  coqui: 'not-installed',
};

export function setLastKnownEngineInstallState(
  engine: CloneEngine,
  state: CloneEngineInstallState,
): void {
  lastKnownEngineInstallState[engine] = state;
}

export function getLastKnownEngineInstallState(engine: CloneEngine): CloneEngineInstallState {
  return lastKnownEngineInstallState[engine];
}

/* Qwen-named wrappers, preserved byte-identical in signature/behaviour so
   every existing call site (getResolvedTtsModelKey below, the route-level
   qwenUnavailable checks, qwen-install.ts, and their tests) keeps compiling
   and behaving exactly as before — they now delegate to the generic
   per-engine store above instead of a private qwen-only variable. Updated on
   every reachable health poll (and the Qwen-install recheck) so
   getResolvedTtsModelKey can read it synchronously without blocking on a
   sidecar fetch. */
export function setLastKnownQwenInstallState(state: QwenInstallState): void {
  setLastKnownEngineInstallState('qwen', state);
}

export function getLastKnownQwenInstallState(): QwenInstallState {
  return getLastKnownEngineInstallState('qwen');
}

/* Coqui-named wrappers — same shape as the Qwen pair above, so a coqui-
   uninstalled (or ready/loaded) state is observable through the identical
   API. Fed by the disk probe at boot (index.ts) and the health-poll refresh
   (routes/sidecar-health.ts), mirroring the Qwen wiring exactly. Unlike Qwen,
   Coqui's install-state does NOT feed getResolvedTtsModelKey (Coqui is never
   auto-selected as the default engine) — it exists for the cloned-voice
   resolver's per-engine "is this engine unavailable this run" signal. */
export function setLastKnownCoquiInstallState(state: CloneEngineInstallState): void {
  setLastKnownEngineInstallState('coqui', state);
}

export function getLastKnownCoquiInstallState(): CloneEngineInstallState {
  return getLastKnownEngineInstallState('coqui');
}

/** Resolve the EFFECTIVE default TTS model key (Qwen-when-installed, else
    Kokoro). Resolution chain:
      1. If the user EXPLICITLY chose a default (defaultTtsModelKeyExplicit),
         honour their stored choice verbatim.
      2. Else if Qwen is installed (last-known install-state ready|loaded),
         prefer qwen3-tts-0.6b — its bespoke per-character voices are the
         headline engine.
      3. Else the FACTORY default kokoro-v1 — deliberately NOT the stored value,
         so a key polluted by a GET→PUT round-trip can't strand a non-explicit
         user on a Qwen that isn't installed.
    Read synchronously from the in-process cache; never blocks on a sidecar. */
export function getResolvedTtsModelKey(): UserSettings['defaultTtsModelKey'] {
  const c = cached;
  if (c?.defaultTtsModelKeyExplicit) {
    return c.defaultTtsModelKey;
  }
  const qwenState = lastKnownEngineInstallState.qwen;
  if (qwenState === 'ready' || qwenState === 'loaded') {
    return 'qwen3-tts-0.6b';
  }
  return 'kokoro-v1';
}

/** Analyzer engine selector — reads the saved user-settings value only.
    `getCachedUserSettings()` returns DEFAULT_USER_SETTINGS (engine `local`)
    when the module cache is cold, so a null cache resolves local rather than
    leaking to the `ANALYZER` env var. This deliberately RETIRES `ANALYZER` as
    an engine selector (a stray `ANALYZER=gemini` in an old `.env` is now inert
    for engine choice — the engine is UI/user-settings-driven). `GEMINI_API_KEY`
    is unaffected (still used for TTS and a gemini fallback target). */
export function getResolvedAnalysisEngine(): AnalysisEngine {
  return getCachedUserSettings().analysisEngine;
}

/** Legacy (#3084 P30): read only by resolveAnalyzerFallbackTarget.
    Cloud-fallback gate (Part 1). Reads the saved user setting, defaulting
    TRUE (opt-out: existing installs keep today's Ollama→Gemini fallback).
    `ANALYZER_ALLOW_CLOUD_FALLBACK=0` is a legacy PRE-CACHE under-ride only —
    it can force the gate OFF when no user setting is cached yet (e.g. a strict-
    local deployer setting it in `.env` before the first settings read), but a
    saved user value always wins once the cache is warm, and it can NEVER force
    the gate on. */
export function getResolvedAllowCloudFallback(): boolean {
  const c = cached;
  if (c) return c.allowCloudFallback;
  return process.env.ANALYZER_ALLOW_CLOUD_FALLBACK !== '0';
}

/** Plan 49 — dedicated write path for the Gemini API key. The general
    `writeUserSettings()` strips `geminiApiKey` (it sits in FORBIDDEN_KEYS)
    so a normal Account-view PUT never mutates the secret. This entry
    point is wired ONLY by the PUT /api/user/settings/gemini-key route,
    which doesn't accept any other field — minimising the attack surface
    of "frontend includes secret in an unrelated payload."

    Pass `null` to clear the saved key (e.g. user clicks "Clear" in the UI).
    Returns the new merged settings (same shape as writeUserSettings, so
    the route handler can pipe it through envDerived without conditional
    branches). */
export async function writeGeminiApiKey(key: string | null): Promise<UserSettings> {
  const normalised = typeof key === 'string' && key.trim().length > 0 ? key.trim() : null;
  const next = writeChain.then(async () => {
    const current = await readUserSettings();
    const merged: UserSettings = { ...current, geminiApiKey: normalised };
    const written = toDiskShape(merged);
    await snapshotCorruptBytesBeforeWrite();
    await writeJsonAtomic(USER_SETTINGS_PATH, written, { rotate: { keep: USER_SETTINGS_BACKUP_KEEP } });
    clearCorruptFlagAfterWrite();
    stampCacheAfterWrite(written);
    cached = merged;
    return merged;
  });
  writeChain = next.catch(() => undefined);
  return next;
}

/** Serialised read-decide-write for fields the general PUT may not touch
    (#3084 endpoint routes). `decide` runs INSIDE writeChain against the
    freshly read settings, so two concurrent endpoint edits cannot lose each
    other's change, and a refusal (duplicate id, still referenced, …) is
    decided against exactly the settings it would have overwritten. A throw
    from `decide` writes nothing and propagates. */
export async function mutateUserSettings(
  decide: (current: UserSettings) => Partial<UserSettings>,
): Promise<UserSettings> {
  const next = writeChain.then(async () => {
    /* P25 — the read runs (and retries) the archive append first; the write then puts any
       still-unarchived entry back into the file raw, so saving never refuses and nothing
       is lost. */
    const current = await readUserSettings();
    const patch = decide(current);
    const merged = userSettingsSchema.parse({ ...current, ...patch });
    /* Same write discipline as the five shipped writers (#3195): rotate a `.bak.N`
       snapshot so an endpoint write is recoverable like any other, preserve any corrupt
       bytes first, clear the flag on success, and stamp the cache from what was actually
       written so the next read doesn't mistake our own write for an out-of-band change. */
    const written = toDiskShape(merged);
    await snapshotCorruptBytesBeforeWrite();
    await writeJsonAtomic(USER_SETTINGS_PATH, written, { rotate: { keep: USER_SETTINGS_BACKUP_KEEP } });
    clearCorruptFlagAfterWrite();
    stampCacheAfterWrite(written);
    cached = merged;
    return merged;
  });
  writeChain = next.catch(() => undefined);
  return next;
}

/** #3084 — persist one Test-action record, merging the verdicts this Test probed into the model's earlier
    record for the same server and the same model build (N14, A2; mergeCapabilityRecords). Goes through
    mutateUserSettings so it serialises with endpoint and key writes. Only a completed test calls it: a
    failed control or an inconclusive step writes nothing, so the previous record stays (P7). Callers pass
    capabilityRecordKey(modelId) (N7) and `sameModel`, which accepts every saved key naming this same
    model — an Ollama tag in its other form (`qwen3` / `qwen3:latest`), an endpoint id exactly. Those keys
    are merged into and then removed, so one model keeps one record, under the canonical key. */
export async function writeAnalyzerCapabilityRecord(
  modelId: string,
  record: z.infer<typeof modelCapabilityRecordSchema>,
  sameModel: (savedKey: string) => boolean = (savedKey) => sameCapabilityRecordModel(savedKey, modelId),
): Promise<UserSettings> {
  const validated = modelCapabilityRecordSchema.parse(record);
  return mutateUserSettings((current) => {
    const stored = current.analyzerCapabilitiesByModel;
    const alias = Object.keys(stored).find((key) => key !== modelId && sameModel(key));
    const previous = stored[modelId] ?? (alias !== undefined ? stored[alias] : undefined);
    const kept = Object.fromEntries(Object.entries(stored).filter(([key]) => key !== modelId && !sameModel(key)));
    return { analyzerCapabilitiesByModel: { ...kept, [modelId]: mergeCapabilityRecords(previous, validated) } };
  });
}

/** Plan 49 — resolve the Gemini API key from the canonical fallback chain:
      1. process.env.GEMINI_API_KEY (wins for CI / power users)
      2. cached user-settings.geminiApiKey (UI-saved via the Model Manager)
      3. null (no key configured)
    Trims whitespace on both sources so a stray trailing newline in `.env`
    doesn't masquerade as a real key. Returns null instead of throwing —
    callers (selectAnalyzer, selectTtsProvider) own the "but you asked for
    Gemini" error message. */
export function getResolvedGeminiApiKey(): string | null {
  const fromEnv = process.env.GEMINI_API_KEY?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  const fromSettings = cached?.geminiApiKey?.trim();
  if (fromSettings && fromSettings.length > 0) return fromSettings;
  return null;
}

/* #3084 A9 — register the known-secrets provider at module load so any route or
   analyzer module can redact saved credentials from upstream error text without
   importing user-settings.ts (which would add an edge that can close a cycle).
   The gate (known-secrets-gate.ts) is a leaf: it holds no state of its own. */
/* #3084 A9 — the provider behind analyzer/known-secrets-gate.ts. */
export function knownAnalyzerSecrets(): string[] {
  const out: string[] = [];
  const gemini = getResolvedGeminiApiKey();
  if (gemini) out.push(gemini);
  for (const entry of Object.values(cached?.analyzerEndpointKeys ?? {})) out.push(entry.key);
  return out;
}

/** #3084 P22 — the same list after settings have been read at least once. The
    boot warm (index.ts:188, void bootWarmUserSettings()) is not awaited, so an
    error could be redacted against a cold cache. readUserSettings() returns the
    cache when warm. */
export async function loadKnownAnalyzerSecrets(): Promise<string[]> {
  await readUserSettings();
  return knownAnalyzerSecrets();
}

/* Register the named provider at module load (A9): analyzer and transport
   modules reach it through known-secrets-gate.ts without importing
   user-settings.ts. */
registerKnownSecretsProvider({ known: knownAnalyzerSecrets, load: loadKnownAnalyzerSecrets });

/* #3084 P23/A9 — the endpoints provider behind analyzer/analyzer-endpoints-gate.ts:
   failure-taxonomy.ts's reasoning-overflow fixes name an endpoint by its saved name
   without importing this module, exactly as the secrets provider above lets the
   transports redact without importing it. */
registerAnalyzerEndpointsProvider({ list: () => getCachedUserSettings().analyzerEndpoints });

/** fs-1 — dedicated write path for upgrade bookkeeping fields. The general
    writeUserSettings() strips these (FORBIDDEN_KEYS), so the only sanctioned
    writers are the boot upgrade-coordinator and the /api/info dismiss endpoint.
    Serialised through the same writeChain as the other writers. */
export async function writeUpgradeMeta(patch: {
  lastSeenAppVersion?: string;
  showWhatsNew?: boolean;
}): Promise<UserSettings> {
  const next = writeChain.then(async () => {
    const current = await readUserSettings();
    const merged: UserSettings = { ...current, ...patch };
    const written = toDiskShape(merged);
    await snapshotCorruptBytesBeforeWrite();
    await writeJsonAtomic(USER_SETTINGS_PATH, written, { rotate: { keep: USER_SETTINGS_BACKUP_KEEP } });
    clearCorruptFlagAfterWrite();
    stampCacheAfterWrite(written);
    cached = merged;
    return merged;
  });
  writeChain = next.catch(() => undefined);
  return next;
}

/** fs-21 — ISO timestamp stamped when the user finishes (or exits) the
    guided first-run flow. Suppresses the guided re-intro; the hard gate
    itself stays derived from live readiness, so this never grants access.
    Sync read off the in-process cache, like getResolvedGeminiApiKey. */
export function getResolvedSetupCompletedAt(): string | null {
  return cached?.setupCompletedAt ?? null;
}

/** Dedicated writer (mirrors writeUpgradeMeta): bypasses the general
    writeUserSettings schema/strip path so the new field persists, and
    refreshes the sync `cached` the getter reads. */
export async function writeSetupCompletedAt(ts: string | null): Promise<UserSettings> {
  const next = writeChain.then(async () => {
    const current = await readUserSettings();
    const merged: UserSettings = { ...current, setupCompletedAt: ts };
    const written = toDiskShape(merged);
    await snapshotCorruptBytesBeforeWrite();
    await writeJsonAtomic(USER_SETTINGS_PATH, written, { rotate: { keep: USER_SETTINGS_BACKUP_KEEP } });
    clearCorruptFlagAfterWrite();
    stampCacheAfterWrite(written);
    cached = merged;
    return merged;
  });
  writeChain = next.catch(() => undefined);
  return next;
}

/** Guided tour — sync read off the in-process cache. */
export function getResolvedTourCompletedAt(): string | null {
  return cached?.tourCompletedAt ?? null;
}

/** Dedicated writer (mirrors writeSetupCompletedAt): bypasses the general
    writeUserSettings strip path so the field persists, and refreshes the
    sync `cached` the getter reads. */
export async function writeTourCompletedAt(ts: string | null): Promise<UserSettings> {
  const next = writeChain.then(async () => {
    const current = await readUserSettings();
    const merged: UserSettings = { ...current, tourCompletedAt: ts };
    const written = toDiskShape(merged);
    await snapshotCorruptBytesBeforeWrite();
    await writeJsonAtomic(USER_SETTINGS_PATH, written, { rotate: { keep: USER_SETTINGS_BACKUP_KEEP } });
    clearCorruptFlagAfterWrite();
    stampCacheAfterWrite(written);
    cached = merged;
    return merged;
  });
  writeChain = next.catch(() => undefined);
  return next;
}

/** Synchronous read of the configOverrides map from the in-process cache.
    Returns the in-memory copy (or empty object on a cold cache). */
export function readConfigOverrides(): Record<string, number | boolean | string> {
  return getCachedUserSettings().configOverrides ?? {};
}

/** Upserts a single key→value pair into the persisted configOverrides map. */
export async function writeConfigOverride(key: string, value: number | boolean | string): Promise<void> {
  const current = await readUserSettings();
  const next = { ...(current.configOverrides ?? {}), [key]: value };
  await writeUserSettings({ configOverrides: next });
}

/** Removes a single key from the persisted configOverrides map. */
export async function clearConfigOverride(key: string): Promise<void> {
  const current = await readUserSettings();
  const next = { ...(current.configOverrides ?? {}) };
  delete next[key];
  await writeUserSettings({ configOverrides: next });
}

/** Clears all config overrides, resetting every knob to env/default resolution. */
export async function clearAllConfigOverrides(): Promise<void> {
  await writeUserSettings({ configOverrides: {} });
}

/** Test-only: drop the in-process cache so the next read re-parses disk. */
export function _resetUserSettingsCache(): void {
  cached = null;
  cachedFileStamp = null;
  inFlightRead = null;
  writeChain = Promise.resolve();
  lastKnownEngineInstallState.qwen = 'not-installed';
  lastKnownEngineInstallState.coqui = 'not-installed';
  settingsFileCorrupt = false;
  readUnverified = false;
  mainSeenAt = null; // a restart has never seen the file
  /* #3084 P25 — forget archived and unarchived drops and any in-flight archive retry,
     so a later test that reuses an entry archives it again. */
  archivedDrops.clear();
  unarchivedDrops = [];
  archiveRetry = null;
  // #2632 N26: clear both srv-21 warn-dedup latches too, or a later test that
  // reuses a rejected value a prior test already latched gets ZERO warnings —
  // and would misread as a passing dedupe test rather than a suppressed one.
  lastWarnedSidecarUrl = null;
  lastWarnedEnvSidecarUrl = null;
}

/** Test-only: seed the in-process cache with a partial override atop
    DEFAULT_USER_SETTINGS, so engine/model resolvers read a chosen value
    without a disk round-trip. Since ANALYZER env no longer selects the
    analyzer engine (it is UI/user-settings-driven — see
    getResolvedAnalysisEngine), tests drive the engine through this. */
export function _setUserSettingsCacheForTest(partial: Partial<UserSettings>): void {
  cached = { ...DEFAULT_USER_SETTINGS, ...partial };
}

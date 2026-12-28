/* fs-23 — the model-flavored settings moved out of the Account view into the
   Model Manager: new-book defaults, the two-model analyzer split, TTS sidecar
   preferences, the server-config plumbing (sidecar/ollama URLs + analyzer
   engine + Gemini key), and the in-app installers. Self-contained: owns local
   form state for ONLY these fields, hydrates from the account slice, and Saves
   a PARTIAL UserSettingsPatch — so it coexists safely with the Account view's
   own Save (the server merges partial patches). The workspace-dir field
   deliberately stays in Account (a user-library concern, not a model one). */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PrimaryButton, Checkbox } from './primitives';
import { FieldRow, ReadOnlyRow, GeminiKeyField, analyzerModelLabel } from './account-forms';
import { catalogEntryFor, runLabelSuffixes } from '../lib/model-label';
import {
  SettingsAccordion,
  SettingsSection,
  type SectionNavItem,
} from './settings/settings-accordion';
import { automaticOptionLabel, buildAnalyzerPickerGroups } from '../lib/models';
import { TTS_ENGINES, type TtsEngineId } from '../lib/tts-models';
import type { ConfigGroup, TtsModelKey, UserSettingsPatch } from '../lib/types';
import { useAppDispatch, useAppSelector } from '../store';
import {
  saveAccountSettings,
  saveGeminiApiKey,
  fetchAnalyzerModels,
} from '../store/account-slice';
import { api, type BlockerDiagnosis } from '../lib/api';
import { useSetupDiagnosis } from '../lib/use-setup-diagnosis';
import { isPrivateHostUrl } from '../lib/sidecar-url';
import { OllamaInstall } from './ollama-install';
import { ContainerOllamaHelp } from './container-ollama-help';
import { useAppInfo } from '../lib/use-app-info';
import { engineForModelId, type AnalysisEngine } from '../lib/model-id';
import { ModelPullStatus } from './model-pull-status';
import { PersonaWriterNote } from './persona-writer-note';
import { AnalyzerEndpointsSection } from './settings/analyzer-endpoints-section';

/* #3141 step 3 — read-only display for a field whose editing moved to
   Advanced Settings (ollamaUrl, the two per-phase analyzer models, the
   phase-1 min lag). Every save from this form used to include these four
   values; the server now rejects them with 400, so they render here as
   text with a link to where they're actually edited. */
function AdvancedSettingsValue({ testId, value }: { testId: string; value: string }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <span
        data-testid={testId}
        className="px-3 py-2 rounded-xl border border-ink/10 bg-ink/3 text-sm text-ink/70"
      >
        {value}
      </span>
      <a
        href="#/advanced"
        className="text-xs font-medium text-magenta hover:underline min-h-[44px] fine-pointer:min-h-0 inline-flex items-center"
      >
        Edit in Advanced Settings →
      </a>
    </div>
  );
}

/* Synthetic ConfigGroup descriptors — these sections have no per-knob
   override tracking, so overriddenCount is always 0 and risk is 'low'.
   All sections default open (collapsedByDefault: false). */
const GROUP_DEFAULTS: ConfigGroup = {
  id: 'model-defaults',
  label: 'Defaults for new books',
  help: "Used the first time you open a book that hasn't been touched yet. Per-book choices override these and persist.",
  risk: 'low',
  collapsedByDefault: false,
};
const GROUP_ANALYZER_SPLIT: ConfigGroup = {
  id: 'model-analyzer-split',
  label: 'Two-model analyzer split (advanced)',
  help: 'Optional. By default both analysis passes run on your default analysis model. Split the work by picking a model for EACH phase — Phase 0 (cast detection) and Phase 1 (sentence attribution) then run on different models concurrently, with Phase 1 starting a few chapters behind Phase 0 (the minimum chapter lag below). This spreads load across two free-tier rate-limit buckets — e.g. Gemma 4 31B (14,400/day) for cast detection and Gemini 3.1 Flash Lite (500/day) for attribution — and finishes sooner. These three fields are shown below read-only; edit them in Advanced Settings.',
  risk: 'low',
  collapsedByDefault: false,
};
const GROUP_VOICE_ENGINE: ConfigGroup = {
  id: 'model-voice-engine',
  label: 'Voice engine',
  help: 'The local voice engine (a Python process) that runs Qwen3-TTS / Kokoro / Coqui XTTS. The Node server can launch it for you automatically.',
  risk: 'low',
  collapsedByDefault: false,
};
const GROUP_SERVER_CONFIG: ConfigGroup = {
  id: 'model-server-config',
  label: 'Server configuration',
  help: "Non-secret overrides for what's in server/.env. Voice engine URL and Ollama settings take effect on the next request.",
  risk: 'low',
  collapsedByDefault: false,
};
const GROUP_ANALYZER_ENDPOINTS: ConfigGroup = {
  id: 'model-analyzer-endpoints',
  label: 'Analyzer endpoints (OpenAI-compatible)',
  help: 'Your own OpenAI Chat Completions-compatible servers — llama.cpp / llama-swap, LM Studio, vLLM, LiteLLM, OpenRouter — used for analysis. Their models appear in every analysis-model picker once listed.',
  risk: 'low',
  collapsedByDefault: false,
};
const VOICE_MODELS_HELP =
  'The voice-engine / ASR models (Kokoro, Qwen, Coqui, Whisper) install from their rows in the inventory above.';
/* The app cannot install Ollama from inside a container. */
const CONTAINER_INSTALL_HELP = `Pull analyzer model weights without dropping to a terminal. Ollama runs next to this container and is set up in the .env file. ${VOICE_MODELS_HELP}`;
const GROUP_MODELS_INSTALL: ConfigGroup = {
  id: 'model-install',
  label: 'Install / update analyzer (Ollama)',
  help: `Install the Ollama daemon and pull analyzer model weights. ${VOICE_MODELS_HELP}`,
  risk: 'low',
  collapsedByDefault: false,
};

/* The form's sections, exported so a host view (the Model Manager) can fold
   them into a SINGLE side-nav rail instead of nesting a second accordion. */
export const MODEL_SETTINGS_SECTIONS: SectionNavItem[] = [
  { id: GROUP_DEFAULTS.id, label: GROUP_DEFAULTS.label, risk: GROUP_DEFAULTS.risk },
  {
    id: GROUP_ANALYZER_SPLIT.id,
    label: GROUP_ANALYZER_SPLIT.label,
    risk: GROUP_ANALYZER_SPLIT.risk,
  },
  { id: GROUP_VOICE_ENGINE.id, label: GROUP_VOICE_ENGINE.label, risk: GROUP_VOICE_ENGINE.risk },
  { id: GROUP_SERVER_CONFIG.id, label: GROUP_SERVER_CONFIG.label, risk: GROUP_SERVER_CONFIG.risk },
  {
    id: GROUP_ANALYZER_ENDPOINTS.id,
    label: GROUP_ANALYZER_ENDPOINTS.label,
    risk: GROUP_ANALYZER_ENDPOINTS.risk,
  },
  {
    id: GROUP_MODELS_INSTALL.id,
    label: GROUP_MODELS_INSTALL.label,
    risk: GROUP_MODELS_INSTALL.risk,
  },
];

export function ModelSettingsForm({ embedded = false }: { embedded?: boolean } = {}) {
  const dispatch = useAppDispatch();
  const account = useAppSelector((s) => s.account);
  /* Ollama answered, reachable or not, and no model is listed. */
  const noOllamaModelListed =
    account.localAnalyzerModelsKnown === true && account.localAnalyzerModels.length === 0;
  const { info: appInfo } = useAppInfo();
  const modelsInstallGroup =
    appInfo?.container === true
      ? { ...GROUP_MODELS_INSTALL, help: CONTAINER_INSTALL_HELP }
      : GROUP_MODELS_INSTALL;

  /* Dynamic curated ∪ live-Ollama-tag union for the three analyzer-model
     pickers (default + phase 0 + phase 1), so a pulled-but-uncurated tag is
     selectable. Populated by fetchAnalyzerModels on mount; empty (offline)
     falls back to the curated catalog. */
  const analyzerModelGroups = buildAnalyzerPickerGroups({
    localTags: account.localAnalyzerModels,
    catalog: account.analyzerCatalog ?? null,
    endpoints: account.analyzerEndpoints ?? [],
  });
  useEffect(() => {
    void dispatch(fetchAnalyzerModels());
  }, [dispatch]);

  const [defaultAnalysisModel, setDefaultAnalysisModel] = useState(
    account.defaultAnalysisModel ?? '',
  );
  const [defaultTtsEngine, setDefaultTtsEngine] = useState<TtsEngineId>(account.defaultTtsEngine);
  /* Picker shows the EFFECTIVE default (Qwen on a box with Qwen installed), not
     the stored key, so re-selecting a different engine is a real change. */
  const effectiveTtsModelKey = account.resolvedTtsModelKey ?? account.defaultTtsModelKey;
  const [defaultTtsModelKey, setDefaultTtsModelKey] = useState<TtsModelKey>(effectiveTtsModelKey);
  const [sidecarUrl, setSidecarUrl] = useState(account.sidecarUrl ?? '');
  /* #3084 — the persisted engine enum. The picker offers 'local', 'gemini' and 'openai', and
     picking an analysis model above also sets it (an endpoint id means 'openai'). */
  const [analysisEngine, setAnalysisEngine] = useState<AnalysisEngine>(account.analysisEngine);
  const [autoStartSidecar, setAutoStartSidecar] = useState<boolean>(
    account.autoStartSidecar ?? true,
  );
  const [dualModelEnabled, setDualModelEnabled] = useState<boolean>(
    account.dualModelEnabled ?? false,
  );
  const [generationWorkers, setGenerationWorkers] = useState<number>(
    account.generationWorkers ?? 1,
  );
  const [showSaved, setShowSaved] = useState(false);
  const saveConfirmTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /* Clean up the save-confirmation timeout if the component unmounts before
     it fires. This prevents a "setState on unmounted component" warning. */
  useEffect(() => {
    return () => {
      if (saveConfirmTimeoutRef.current !== null) {
        clearTimeout(saveConfirmTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setDefaultAnalysisModel(account.defaultAnalysisModel ?? '');
    setDefaultTtsEngine(account.defaultTtsEngine);
    setDefaultTtsModelKey(account.resolvedTtsModelKey ?? account.defaultTtsModelKey);
    setSidecarUrl(account.sidecarUrl ?? '');
    setAnalysisEngine(account.analysisEngine);
    setAutoStartSidecar(account.autoStartSidecar ?? true);
    setDualModelEnabled(account.dualModelEnabled ?? false);
    setGenerationWorkers(account.generationWorkers ?? 1);
  }, [
    account.hydrated,
    account.defaultAnalysisModel,
    account.defaultTtsEngine,
    account.defaultTtsModelKey,
    account.resolvedTtsModelKey,
    account.sidecarUrl,
    account.analysisEngine,
    account.autoStartSidecar,
    account.dualModelEnabled,
    account.generationWorkers,
  ]);

  /* When the engine switches, the selected modelKey may not belong to the new
     engine's group — default to the new group's first model. */
  const engineGroup = TTS_ENGINES.find((g) => g.id === defaultTtsEngine) ?? TTS_ENGINES[0];
  useEffect(() => {
    if (!engineGroup.models.some((m) => m.id === defaultTtsModelKey)) {
      setDefaultTtsModelKey(engineGroup.models[0].id);
    }
  }, [defaultTtsEngine, engineGroup, defaultTtsModelKey]);

  const persistedAutoStart = account.autoStartSidecar ?? true;
  const autoStartDirty = autoStartSidecar !== persistedAutoStart;

  /* srv-21 — block Save on a sidecar URL that isn't an http(s) private/loopback
     host (prevents pointing the server's outbound fetches at an arbitrary
     remote). #2639 — blank is a valid state meaning "not chosen": Save sends it
     as `null`, which clears any stored choice. The resolved address is only
     ever the input's hint, never its value: every save sends this field, so a
     prefilled value would turn an unrelated save into a choice. */
  const sidecarUrlInvalid = sidecarUrl.trim() !== '' && !isPrivateHostUrl(sidecarUrl);

  /* #5127 — '' is "not chosen". A custom endpoint engine has no default model,
     so it offers no Automatic option and cannot be saved without a pick. */
  const automaticLabel = automaticOptionLabel(analysisEngine, account, account.analyzerCatalog);
  const analysisModelMissing = analysisEngine === 'openai' && defaultAnalysisModel === '';
  const analysisModelChanged = (defaultAnalysisModel || null) !== account.defaultAnalysisModel;
  const engineChanged = analysisEngine !== account.analysisEngine;

  const dirty = useMemo(() => {
    return (
      analysisModelChanged ||
      defaultTtsEngine !== account.defaultTtsEngine ||
      defaultTtsModelKey !== effectiveTtsModelKey ||
      (sidecarUrl.trim() || null) !== account.sidecarUrl ||
      engineChanged ||
      dualModelEnabled !== (account.dualModelEnabled ?? false) ||
      generationWorkers !== (account.generationWorkers ?? 1) ||
      autoStartDirty
    );
  }, [
    account,
    analysisModelChanged,
    defaultTtsEngine,
    defaultTtsModelKey,
    effectiveTtsModelKey,
    sidecarUrl,
    engineChanged,
    dualModelEnabled,
    generationWorkers,
    autoStartDirty,
  ]);

  const saving = account.status === 'saving';

  /* #3625 — while the settings file is unreadable the fields below hold the
     built-in defaults, not the user's values: Save must not write them back. */
  const saveBlocked = !!account.settingsFileUnreadable;

  const onSave = async () => {
    if (sidecarUrlInvalid || saveBlocked || analysisModelMissing) return;
    const patch: UserSettingsPatch = {
      /* #5127 — model and engine travel only when changed here, so an unrelated
         save never makes or unmakes a choice, nor undoes another tab's. */
      ...(analysisModelChanged ? { defaultAnalysisModel: defaultAnalysisModel || null } : {}),
      defaultTtsEngine,
      defaultTtsModelKey,
      /* Pin the choice only when it differs from the resolved default — saving
         while the picker sits on the resolved default must not silently disable
         Qwen-when-installed. Preserve a prior explicit pin. */
      defaultTtsModelKeyExplicit:
        defaultTtsModelKey !== effectiveTtsModelKey ? true : account.defaultTtsModelKeyExplicit,
      sidecarUrl: sidecarUrl.trim() || null,
      ...(engineChanged ? { analysisEngine } : {}),
      autoStartSidecar,
      dualModelEnabled,
      generationWorkers,
    };
    const action = await dispatch(saveAccountSettings(patch));
    if (saveAccountSettings.fulfilled.match(action)) {
      setShowSaved(true);
      /* Clear any previous timeout to avoid stacking timers if Save is called
         multiple times before the first timeout completes. */
      if (saveConfirmTimeoutRef.current !== null) {
        clearTimeout(saveConfirmTimeoutRef.current);
      }
      saveConfirmTimeoutRef.current = setTimeout(() => setShowSaved(false), 2400);
    }
  };

  const analyzerSplitOn = !!(account.analyzerPhase0Model || account.analyzerPhase1Model);

  const body = (
    <>
      <SettingsSection group={GROUP_DEFAULTS} overriddenCount={0}>
        <FieldRow label="Analysis model">
          <select
            data-testid="account-default-analysis-model"
            value={defaultAnalysisModel}
            onChange={(e) => {
              /* Engine follows the id (same grammar as the setup wizard) so an
                 endpoint pick can't be saved under engine 'local'. */
              setDefaultAnalysisModel(e.target.value);
              /* Automatic names no model, so it leaves the engine alone. */
              if (e.target.value) setAnalysisEngine(engineForModelId(e.target.value));
            }}
            className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
          >
            {automaticLabel !== null ? (
              <option value="">{automaticLabel}</option>
            ) : (
              defaultAnalysisModel === '' && (
                <option value="" disabled>
                  Choose an endpoint model
                </option>
              )
            )}
            {analyzerModelGroups.map((g) => (
              <optgroup key={`${g.kind}:${g.id}`} label={g.label}>
                {g.models.map((m) => (
                  <option key={m.id} value={m.id} title={m.hint}>
                    {m.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          {analysisModelMissing && (
            <p
              data-testid="analysis-model-required"
              className="mt-2 text-xs text-rose-700 bg-rose-50 rounded-full px-3 py-1 inline-block"
            >
              Pick an endpoint model, or change the Analyzer engine.
            </p>
          )}
        </FieldRow>
        <FieldRow label="Voice engine">
          <select
            value={defaultTtsEngine}
            onChange={(e) => setDefaultTtsEngine(e.target.value as TtsEngineId)}
            className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
          >
            {TTS_ENGINES.map((g) => (
              <option key={g.id} value={g.id} title={g.hint}>
                {g.label}
              </option>
            ))}
          </select>
        </FieldRow>
        <FieldRow label="Voice model">
          <select
            value={defaultTtsModelKey}
            onChange={(e) => setDefaultTtsModelKey(e.target.value as TtsModelKey)}
            className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
          >
            {engineGroup.models.map((m) => (
              <option key={m.id} value={m.id} title={m.hint}>
                {m.label}
              </option>
            ))}
          </select>
        </FieldRow>
      </SettingsSection>

      <SettingsSection group={GROUP_ANALYZER_SPLIT} overriddenCount={0}>
        <p
          data-testid="analyzer-split-status"
          className="rounded-xl border border-ink/10 bg-ink/2 px-3 py-2 text-xs text-ink/70"
        >
          {analyzerSplitOn ? (
            <>
              <span className="font-semibold text-emerald-700">Currently ON</span> — Phase 0:{' '}
              <span className="font-medium text-ink">
                {analyzerModelLabel(account.analyzerPhase0Model, account.analyzerCatalog)}
              </span>{' '}
              · Phase 1:{' '}
              <span className="font-medium text-ink">
                {analyzerModelLabel(account.analyzerPhase1Model, account.analyzerCatalog)}
              </span>{' '}
              · lag {account.analyzerPhase1MinLagChapters} chapter
              {account.analyzerPhase1MinLagChapters === 1 ? '' : 's'}.
            </>
          ) : (
            <>
              <span className="font-semibold">Currently OFF</span> — both phases run on the default
              analysis model (
              <span data-testid="analyzer-default-model-label" className="font-medium text-ink">
                {defaultAnalysisModel
                  ? [analyzerModelLabel(defaultAnalysisModel, account.analyzerCatalog), ...runLabelSuffixes(catalogEntryFor(defaultAnalysisModel, account.analyzerCatalog))].join(' · ')
                  : (automaticLabel ?? 'Choose an endpoint model')}
              </span>
              ).
            </>
          )}
        </p>
        <ReadOnlyRow
          label="Phase 0 model (cast detection)"
          sublabel="Drives the cast-roster pass. Now edited in Advanced Settings."
        >
          <AdvancedSettingsValue
            testId="account-analyzer-phase0-model"
            value={analyzerModelLabel(account.analyzerPhase0Model, account.analyzerCatalog, 'Not set')}
          />
        </ReadOnlyRow>
        <ReadOnlyRow
          label="Phase 1 model (attribution)"
          sublabel="Drives the per-sentence speaker-attribution pass. Now edited in Advanced Settings."
        >
          <AdvancedSettingsValue
            testId="account-analyzer-phase1-model"
            value={analyzerModelLabel(account.analyzerPhase1Model, account.analyzerCatalog, 'Not set')}
          />
        </ReadOnlyRow>
        <ReadOnlyRow
          label="Phase 1 minimum chapter lag"
          sublabel="Now edited in Advanced Settings."
        >
          <AdvancedSettingsValue
            testId="account-analyzer-phase1-min-lag"
            value={String(account.analyzerPhase1MinLagChapters)}
          />
        </ReadOnlyRow>
      </SettingsSection>

      <SettingsSection group={GROUP_VOICE_ENGINE} overriddenCount={0}>
        <FieldRow
          label="Auto-start with server"
          sublabel="When the analysis server starts (start-app.bat or `cd server && npm run dev`), automatically spawn the Python voice engine as a child process. Disable to run `npm run tts:sidecar` yourself, e.g. for debugging or to swap engines per-session. Changing this does not start or stop the engine until the next server restart, but turning it off releases a queue that is waiting for an engine that is not installed."
        >
          <Checkbox
            checked={autoStartSidecar}
            onChange={setAutoStartSidecar}
            data-testid="account-auto-start-sidecar"
            label={
              autoStartSidecar
                ? 'Enabled — the server will spawn the sidecar at boot.'
                : 'Disabled — you manage the sidecar process yourself.'
            }
          />
          {autoStartDirty && (
            <p className="mt-2 text-xs text-amber-800 bg-amber-100 rounded-full px-3 py-1 inline-block">
              Restart the server to apply this change.
            </p>
          )}
        </FieldRow>
        <FieldRow
          label="Keep both voice engines loaded (dual-model mode)"
          sublabel="Loads two voice engines into GPU memory at once so a book can mix engines (e.g. Kokoro + Qwen) without swap latency. Only enable if your GPU has headroom (~8 GB); the analyzer auto-evicts during generation. Off by default — when off, a mixed-engine book still generates but pays an engine-swap cost."
        >
          <Checkbox
            checked={dualModelEnabled}
            onChange={setDualModelEnabled}
            data-testid="account-dual-model-enabled"
            label={
              dualModelEnabled
                ? 'Enabled — both engines may stay resident; mixed-engine books skip the swap.'
                : 'Disabled — one engine at a time; mixed-engine books pay a swap cost.'
            }
          />
        </FieldRow>
        <FieldRow
          label="Generation workers"
          sublabel="How many chapters the generation queue synthesizes at once (1–4, default 2). Chapters are pulled from the queue across books. This is queue concurrency only — the GPU stays the limit on simultaneous synthesis, so raising this never risks running out of VRAM. Takes effect on the next generation run."
        >
          <input
            type="number"
            min={1}
            max={4}
            step={1}
            value={generationWorkers}
            onChange={(e) => {
              const parsed = parseInt(e.target.value, 10);
              if (Number.isFinite(parsed)) {
                setGenerationWorkers(Math.max(1, Math.min(4, parsed)));
              }
            }}
            data-testid="account-generation-workers"
            className="w-24 rounded-xl border border-ink/15 bg-white px-3 py-2 text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
          />
        </FieldRow>
      </SettingsSection>

      <SettingsSection group={GROUP_SERVER_CONFIG} overriddenCount={0}>
        <FieldRow
          label="Voice engine URL"
          sublabel="Voice engine endpoint used to generate speech. Leave blank to use the voice engine bundled with this app. Only fill this in if you're pointing at a different voice engine."
        >
          <input
            type="text"
            value={sidecarUrl}
            onChange={(e) => setSidecarUrl(e.target.value)}
            placeholder={
              account.resolvedSidecarUrl ? `Automatic (${account.resolvedSidecarUrl})` : ''
            }
            data-testid="account-sidecar-url"
            className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
          />
          {sidecarUrlInvalid && (
            <p
              data-testid="sidecar-url-invalid"
              className="mt-2 text-xs text-rose-700 bg-rose-50 rounded-full px-3 py-1 inline-block"
            >
              Must be an http(s) URL on a private / loopback host (localhost, 127.x, 10.x,
              192.168.x, etc.).
            </p>
          )}
        </FieldRow>
        <FieldRow
          label="Analyzer engine"
          sublabel={
            'Default — Local routes analysis through the Ollama daemon on this machine. If it is unreachable, analysis falls back to the target set in Advanced Settings → Analyzer fallback (Gemini by default, only with a Gemini API key; off keeps analysis strictly local). Gemini API sends every chapter straight to Google using your Gemini API key. Pick Gemini only if you want analysis to run in the cloud.'
          }
        >
          <select
            value={analysisEngine}
            onChange={(e) => setAnalysisEngine(e.target.value as AnalysisEngine)}
            className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
          >
            <option value="local">Local Ollama (default — on-device)</option>
            <option value="gemini">Gemini API (direct)</option>
            <option value="openai">OpenAI-compatible endpoint (uses the default analysis model's endpoint)</option>
          </select>
        </FieldRow>
        <ReadOnlyRow
          label="Ollama URL"
          sublabel={
            'Local Ollama daemon endpoint. The Ollama model is the one picked above under "Analysis model", or the server\'s default while that reads Automatic — pull it once with `ollama pull <tag>` before first run. Now edited in Advanced Settings.'
          }
        >
          <AdvancedSettingsValue testId="account-ollama-url" value={account.ollamaUrl} />
        </ReadOnlyRow>
        <GeminiKeyField
          status={account.apiKeyStatus}
          onSave={(key) => dispatch(saveGeminiApiKey(key))}
        />
        <PersonaWriterNote
          writer={account.personaWriter}
          keySaved={account.apiKeyStatus === 'set'}
          analysisNotReady={account.personaWriter?.engine === 'local' && noOllamaModelListed}
          ollamaHasNoModel={account.localAnalyzerReachable === true && noOllamaModelListed}
        />
      </SettingsSection>

      <SettingsSection group={GROUP_ANALYZER_ENDPOINTS} overriddenCount={0}>
        <AnalyzerEndpointsSection />
      </SettingsSection>

      <SettingsSection group={modelsInstallGroup} overriddenCount={0}>
        <ModelsCardBody />
      </SettingsSection>

      <div className="flex items-center gap-4 px-6">
        <PrimaryButton
          variant={
            dirty && !sidecarUrlInvalid && !saveBlocked && !analysisModelMissing ? 'dark' : 'ghost'
          }
          onClick={onSave}
          icon={false}
          disabled={saveBlocked || analysisModelMissing}
        >
          {saving ? 'Saving…' : 'Save changes'}
        </PrimaryButton>
        {showSaved && <span className="text-xs text-magenta font-semibold">Saved.</span>}
        {account.status === 'error' && account.error && (
          <span className="text-xs text-rose-700">{account.error}</span>
        )}
      </div>
    </>
  );

  /* Embedded: caller (Model Manager) owns the single side-nav rail, so render
     the sections bare. Standalone: wrap them in our own accordion nav. */
  if (embedded) return body;
  return <SettingsAccordion sections={MODEL_SETTINGS_SECTIONS}>{body}</SettingsAccordion>;
}

/* fe-49 mirror (#1641) — tri-state analyzer-readiness chip, the admin analog of
   the setup wizard's Analysis-step badge (src/components/setup/step-analysis.tsx):
   green = a working analyzer AND a backup; amber = works, no backup; rose =
   won't run. Message-only (the installers in this card ARE the remedy). Reads
   the same server-resolved setup-readiness diagnosis (`GET /api/setup/readiness`
   → `diagnoseAnalyzer`) the wizard reads, so both surfaces show the same
   tri-state (modulo poll timing — this card polls on its own dedicated timer). */
function AnalyzerReadinessBadge({ diagnosis }: { diagnosis: BlockerDiagnosis }) {
  const tone =
    diagnosis.status === 'pass'
      ? { dot: 'bg-emerald-600', chip: 'bg-emerald-100 text-emerald-800', label: 'Analyzer ready' }
      : diagnosis.status === 'warn'
        ? { dot: 'bg-amber-500', chip: 'bg-amber-100 text-amber-800', label: 'Analyzer ready — no backup' }
        : { dot: 'bg-rose-600', chip: 'bg-rose-100 text-rose-800', label: 'Analyzer needed' };
  return (
    <div className="space-y-1.5" data-testid="admin-analyzer-readiness">
      <span
        data-blocker-status={diagnosis.status}
        className={[
          'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold',
          tone.chip,
        ].join(' ')}
      >
        <span className={['w-1.5 h-1.5 rounded-full', tone.dot].join(' ')} />
        {tone.label}
      </span>
      {diagnosis.status !== 'pass' && <p className="text-xs text-ink/60">{diagnosis.message}</p>}
    </div>
  );
}

/* Plan 61 / Task 11a — Models card body. In-app installers (Ollama + analyzer
   pulls). Rendered inside a SettingsSection shell (GROUP_MODELS_INSTALL).
   Sources its pull rows from the server's curated allowlist via
   `account.pullableModels` (populated by `fetchAnalyzerModels`) and routes the
   health probe through the mockable api layer so it works under mocks / e2e.
   Re-fetches the model list after a pull completes so a just-pulled tag shows
   on disk without a remount. The data-testid is preserved for existing tests. */
function ModelsCardBody() {
  const dispatch = useAppDispatch();
  const pullableModels = useAppSelector((s) => s.account.pullableModels);
  const { info } = useAppInfo();
  const inContainer = info?.container === true;
  /* Dedicated setup-readiness poll (same hook the wizard + status-popover use)
     feeding the admin analyzer badge. A slower 30s cadence than the shell's 10s
     — an admin config screen doesn't need snappy readiness, and this keeps the
     extra polling light while Model Manager is open. */
  const { readiness } = useSetupDiagnosis(30_000);
  const [health, setHealth] = useState<import('./model-pull-status').OllamaHealthEnvelope | null>(
    null,
  );

  const readHealth = useCallback(() => {
    void api
      .getOllamaHealth()
      .then((h) => setHealth(h as unknown as import('./model-pull-status').OllamaHealthEnvelope))
      .catch(() => {});
  }, []);

  useEffect(() => {
    void dispatch(fetchAnalyzerModels());
    readHealth();
  }, [dispatch, readHealth]);

  const handleOllamaChecked = () => {
    readHealth();
    void dispatch(fetchAnalyzerModels());
  };

  return (
    <div data-testid="account-models-card" className="space-y-6">
      {readiness && <AnalyzerReadinessBadge diagnosis={readiness.blockers.analyzer} />}
      <div>
        <h3 className="text-sm font-medium text-ink">Local analyzer (Ollama)</h3>
        <p className="mt-1 mb-3 text-xs text-ink/60">
          Required when "Analyzer engine" above is set to Local.
        </p>
        {/* Nothing until /api/info answers: a container must never see the
            Install button, not even for a moment. */}
        {info &&
          (inContainer ? (
            <ContainerOllamaHelp />
          ) : (
            <OllamaInstall onChecked={handleOllamaChecked} />
          ))}
      </div>

      <div>
        <h3 className="text-sm font-medium text-ink">Analyzer models</h3>
        <p className="mt-1 mb-3 text-xs text-ink/60">
          Pulled tags appear in the Analysis-model dropdown above. The configured default is
          highlighted.
        </p>
        <ModelPullStatus
          health={health}
          pullableModels={pullableModels}
          onPulled={() => dispatch(fetchAnalyzerModels())}
          onRefresh={() => void dispatch(fetchAnalyzerModels())}
          inContainer={inContainer}
        />
      </div>
    </div>
  );
}

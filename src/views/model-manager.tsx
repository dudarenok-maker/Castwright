/* fs-23 — In-app Model Manager. Consolidates every model install / inventory /
   residency control that used to be scattered across the Account view: a
   per-model inventory (present? · size · disk path · live residency) with
   Load/Unload actions, plus the model-flavored settings moved out of Account
   (defaults, analyzer split, TTS sidecar, server config). Reached only from the
   Admin view (#/models).

   The moved form sections land in step A7 (alongside the Account surgery). */

import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { useAppInfo } from '../lib/use-app-info';
import { MixedHeading } from '../components/primitives';
import { DevicePanel } from '../components/device-panel';
import { useAppDispatch, useAppSelector } from '../store';
import { uiActions } from '../store/ui-slice';
import { fetchAccountSettings, saveAccountSettings } from '../store/account-slice';
import { notificationsActions } from '../store/notifications-slice';
import {
  ModelControlPill,
  type ModelControlState,
  type ModelKind,
} from '../components/ModelControlPill';
import {
  api,
  type EngineHealthState,
  type ModelControlResult,
  type ModelInventoryItem,
  type ModelInventoryResponse,
  type ModelsStatus,
  type PackageFault,
} from '../lib/api';
import { formatBytes } from '../lib/bytes';
import { ModelSettingsForm, MODEL_SETTINGS_SECTIONS } from '../components/model-settings-form';
import { SettingsAccordion } from '../components/settings/settings-accordion';
import { CoquiInstall } from '../components/coqui-install';
import { KokoroInstall } from '../components/kokoro-install';
import { QwenInstall } from '../components/qwen-install';
import { WhisperInstall } from '../components/whisper-install';
import { VenvBootstrap } from '../components/venv-bootstrap';

const INVENTORY_POLL_MS = 30_000;

/* Stable fallback for the keep-alive selector: the field is absent from account
   initial state until fetchAccountSettings sets it, and a fresh `{}` per call
   re-renders on every dispatch (#3722). */
const EMPTY_KEEP_ALIVE: Record<string, number> = {};

/* Inventory ids that map to a sidecar TTS engine the Load/Unload pill drives. */
const TTS_ENGINE_BY_ID: Partial<Record<string, 'coqui' | 'kokoro' | 'qwen'>> = {
  kokoro: 'kokoro',
  'qwen-base': 'qwen',
  'qwen-base17': 'qwen',
  coqui: 'coqui',
};

/* For rows that need a specific model qualifier on the sidecar load/unload call
   (e.g. qwen-base17 → { engine: 'qwen', model: '1.7b' }). */
const TTS_LOAD_MODEL_BY_ID: Partial<Record<string, '1.7b'>> = {
  'qwen-base17': '1.7b',
};

/* Inventory ids with an in-app installer, rendered inline under the row (fs-23
   follow-up — install lives with the model, not in a separate bottom section).
   As of fs-21 wave 1, kokoro has an in-app installer too — its ~330 MB weights
   are fetched at install time rather than bundled in the release zip.
   qwen-design is fetched at design time, and ollama models live in the analyzer
   section below — neither gets a row installer here. */
const INSTALLER_IDS = new Set(['kokoro', 'coqui', 'qwen-base', 'whisper']);

/* Inventory id → models-status engine key, for the three models-status-backed
   voice engines. Whisper (ASR) has no models-status entry and self-fetches. */
const MODELS_STATUS_ENGINE_BY_ID = { kokoro: 'kokoro', coqui: 'coqui', 'qwen-base': 'qwen' } as const;

/* Toggle-label word for a models-status-backed engine row. Derived from the SAME
   models-status entry the installer card reads, so the row label and the card body
   can never momentarily disagree — they used to read two independent 30s polls
   (inventory for the label, models-status for the body). Mirrors the card's own
   state decision (see kokoro-install.tsx). */
function engineInstallLabel(status: {
  state: EngineHealthState;
  packageBroken: boolean;
  packageFault: PackageFault;
}): 'Repair' | 'Update' | 'Install' {
  /* #2010 (Major 2) — packageFault is now the single source of the
     install-vs-repair verb, shared with the Setup checker (setup-diagnosis.ts)
     and the Admin console (diagnostics.ts) so the three surfaces can't
     disagree: "broken" (present but won't import) always means Repair, and
     "missing" (never installed, per the live sidecar probe) always means
     Install — even when the disk-only `state` still says 'ready' or
     'package-missing'. Only when the live probe hasn't run yet (packageFault
     'ok' — sidecar down, or nothing attempted) does this fall back to the
     disk-only heuristic below. */
  if (status.packageFault === 'broken') return 'Repair';
  if (status.packageFault === 'missing') return 'Install';
  if (status.state === 'package-missing') return 'Repair';
  if (status.state === 'not-installed') return 'Install';
  return 'Update'; // ready | loaded | weights-missing → present; an update/complete action
}

/* #6605 — the Coqui card plus where the sidecar predicts Coqui will run. Unknown
   (probe pending, sidecar down) says nothing. */
function ManagerCoquiInstall(props: Omit<ComponentProps<typeof CoquiInstall>, 'runsOnCpu'>) {
  const { info } = useAppInfo();
  return (
    <CoquiInstall
      {...props}
      runsOnCpu={info?.devicesState === 'ready' && info.devices?.coqui === 'cpu'}
    />
  );
}

/* The three voice-engine cards are CONTROLLED — their status comes from the
   shared models-status fetch. Whisper (ASR) is excluded from models-status and
   stays self-fetching. Returns the installer element (or null while models-status
   is still loading for a voice engine). `onInstalled` is the CALLER'S wrapped
   callback (see the render site, which preserves package-missing → restartSidecar). */
function renderInstaller(id: string, modelsStatus: ModelsStatus | null, onInstalled: () => void) {
  const engineKey = MODELS_STATUS_ENGINE_BY_ID[id as keyof typeof MODELS_STATUS_ENGINE_BY_ID];
  if (engineKey) {
    if (!modelsStatus) return null; // until the first models-status load resolves
    const status = modelsStatus.engines[engineKey];
    if (id === 'kokoro')
      return (
        <KokoroInstall
          status={status}
          cpuReason={modelsStatus.runtime.kokoroCpuReason}
          onInstalled={onInstalled}
        />
      );
    if (id === 'coqui')
      return <ManagerCoquiInstall status={status} onInstalled={onInstalled} />;
    return (
      <QwenInstall
        status={status}
        cpuRuntime={modelsStatus.runtime.profile === 'cpu'}
        onInstalled={onInstalled}
      />
    );
  }
  if (id === 'whisper') return <WhisperInstall onInstalled={onInstalled} />; // ASR — self-fetch
  return null;
}

export function ModelManagerView() {
  const dispatch = useAppDispatch();
  const keepAliveMap = useAppSelector((s) => s.account.analyzerKeepAliveByModel ?? EMPTY_KEEP_ALIVE);
  const settingsUnreadable = useAppSelector((s) => !!s.account.settingsFileUnreadable);
  return (
    <div className="max-w-[1200px] mx-auto px-4 sm:px-6 py-10">
      <div className="mb-8">
        <button
          type="button"
          data-testid="model-manager-back-to-admin"
          onClick={() => dispatch(uiActions.openAdmin())}
          className="text-xs font-medium text-ink/60 hover:text-ink"
        >
          ← Admin
        </button>
        <div className="mt-4">
          <MixedHeading regular="Model" bold="Manager" level="h1" />
        </div>
        <p className="mt-3 text-ink/60 max-w-xl">
          Install, remove, and update your local models, see disk usage, and load or unload each
          into the GPU.
        </p>
      </div>

      {/* #3625 - while the settings file is unreadable the values below (keep-alive,
          the form) are boot defaults and saving would overwrite the real file; the
          editors are disabled, and Retry re-fetches without a full reload. */}
      {settingsUnreadable && (
        <section role="alert" className="mb-6 rounded-2xl border border-rose-200 bg-rose-50 p-4 shadow-card">
          <p className="text-sm text-rose-900/85">
            Your settings can't be read right now, so saving is off until they load. Close any program that might be
            locking <code className="font-mono">user-settings.json</code>, then retry.
          </p>
          <button
            type="button"
            data-testid="model-manager-settings-retry"
            onClick={() => void dispatch(fetchAccountSettings())}
            className="mt-3 min-h-[44px] fine-pointer:min-h-0 px-4 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink hover:bg-ink/5"
          >
            Retry
          </button>
        </section>
      )}

      {/* ONE side-nav rail over every section (mirrors Account / Advanced).
          The settings form is rendered embedded so it folds its own sections
          into this single rail instead of nesting a second nav. Scroll targets
          are id="cfg-section-<navId>" — Device/Installed wrap a div with the id;
          the form's SettingsSections already render their own. */}
      <SettingsAccordion
        sections={[
          { id: 'mm-device', label: 'Device', risk: 'low' },
          { id: 'mm-models', label: 'Installed models', risk: 'low' },
          ...MODEL_SETTINGS_SECTIONS,
        ]}
      >
        <div id="cfg-section-mm-device">
          <DevicePanel />
        </div>
        <div id="cfg-section-mm-models">
          <ModelInventory keepAliveMap={keepAliveMap} />
        </div>
        <ModelSettingsForm embedded />
      </SettingsAccordion>
    </div>
  );
}

function ModelInventory({ keepAliveMap }: { keepAliveMap: Record<string, number> }) {
  const dispatch = useAppDispatch();
  const [inv, setInv] = useState<ModelInventoryResponse | null>(null);
  const [modelsStatus, setModelsStatus] = useState<ModelsStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  /* Tracks BOTH which row is busy and whether the in-flight call is a load or
     a stop — the pill renders a different label/state for each (F2 fix: a
     Stop press used to render 'loading' too, so a ≤2s mislabel that this PR's
     90s Stop budget stretched into a much longer-lived wrong "Loading…"). */
  const [busyAction, setBusyAction] = useState<{ id: string; kind: 'load' | 'stop' } | null>(
    null,
  );
  const [confirmItem, setConfirmItem] = useState<ModelInventoryItem | null>(null);

  const refetch = useCallback(async () => {
    try {
      const next = await api.getModelInventory();
      setInv(next);
      setError(null);
    } catch (e) {
      /* Keep the last good board in place; just note the refresh failed. */
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  /* Feeds the controlled voice-install cards. Same 30s cadence as the inventory
     poll; keeps the last good status on a failed refresh. */
  const refetchModelsStatus = useCallback(async () => {
    try {
      setModelsStatus(await api.getModelsStatus());
    } catch {
      /* keep the last good status */
    }
  }, []);

  const refetchAfterRuntimeJob = useCallback(() => {
    void refetch();
    void refetchModelsStatus();
  }, [refetch, refetchModelsStatus]);

  useEffect(() => {
    void refetch();
    void refetchModelsStatus();
    const t = setInterval(() => {
      void refetch();
      void refetchModelsStatus();
    }, INVENTORY_POLL_MS);
    return () => clearInterval(t);
  }, [refetch, refetchModelsStatus]);

  if (!inv) {
    return (
      <section className="rounded-2xl border border-ink/10 bg-white p-6 shadow-card">
        <p className="text-sm text-ink/60" data-testid="model-inventory-loading">
          {error ? `Couldn't load the model inventory: ${error}` : 'Loading model inventory…'}
        </p>
      </section>
    );
  }

  return (
    <section
      className="rounded-2xl border border-ink/10 bg-white p-5 sm:p-6 shadow-card"
      data-testid="model-inventory"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-ink">Installed models</h2>
        {!inv.sidecarReachable && (
          <span className="text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-2.5 py-1">
            Voice engine unreachable — residency unknown
          </span>
        )}
      </div>
      <p className="mt-1 text-xs text-ink/60">
        Disk sizes are read directly from the model files. Load / Unload moves a model in and out of
        GPU memory.
      </p>
      {error && (
        <p className="mt-2 text-xs text-amber-700">
          Couldn't refresh just now — showing last known.
        </p>
      )}

      {/* Rebuild is always offered here, so a damaged runtime has a way out. */}
      {modelsStatus && (
        <div className="mt-4">
          <VenvBootstrap
            status={modelsStatus.runtime}
            engines={modelsStatus.engines}
            allowRebuild
            onBootstrapped={refetchAfterRuntimeJob}
          />
        </div>
      )}

      {/* TTS rows grouped under Standard / Optional add-ons subheadings. ASR
          (Whisper) and analyzer (Ollama) rows each get their OWN subheading so
          local analyzer models aren't visually lumped under "Optional add-ons". */}
      {(() => {
        const ttsStandard = inv.items.filter((i) => i.kind === 'tts' && i.tier !== 'secondary');
        const ttsSecondary = inv.items.filter((i) => i.kind === 'tts' && i.tier === 'secondary');
        /* ttsStandard already includes tier===undefined items (undefined !== 'secondary'). */
        const standardRows = ttsStandard;
        const asrRows = inv.items.filter((i) => i.kind === 'asr');
        const analyzerRows = inv.items.filter((i) => i.kind === 'analyzer');

        const rowProps = (item: ModelInventoryItem) => ({
          item,
          sidecarReachable: inv.sidecarReachable,
          modelsStatus,
          refetchModelsStatus,
          keepAliveMap,
          busyKind: busyAction?.id === item.id ? busyAction.kind : null,
          onAction: async (action: () => Promise<unknown>, kind: 'load' | 'stop') => {
            setBusyAction({ id: item.id, kind });
            const verb = kind === 'load' ? 'Load' : 'Stop';
            try {
              /* #2349 — a background Load/Stop that fails must surface *somewhere*.
                 Previously this shared handler (used by EVERY row — TTS + analyzer
                 + ASR, and both the load and stop pills) ran `await action()`
                 inside try/finally and ignored the result, so a `status:'error'`
                 body or a thrown fetch error was silently swallowed and the pill
                 just flipped back with zero indication. Since every pill funnels
                 here, surfacing in this one place is systemic coverage for all of
                 them (this is intentionally NOT a per-call-site patch). */
              const result = (await action()) as ModelControlResult | undefined;
              if (result?.status === 'error') {
                dispatch(
                  notificationsActions.pushToast({
                    kind: 'error',
                    message: result.error || `${verb} ${item.label} failed`,
                  }),
                );
                return; // assume nothing changed on disk/VRAM — don't refetch
              }
              await refetch();
            } catch (e) {
              dispatch(
                notificationsActions.pushToast({
                  kind: 'error',
                  /* Prefix a transport-level (thrown) failure with the op + model so
                     the toast isn't an ambiguous bare "Failed to fetch". */
                  message: e instanceof Error
                    ? `${verb} ${item.label} failed: ${e.message}`
                    : `${verb} ${item.label} failed`,
                }),
              );
            } finally {
              setBusyAction(null);
            }
          },
          onChanged: refetch,
          onRemove: () => setConfirmItem(item),
        });

        const hasTierInfo = inv.items.some((i) => i.kind === 'tts' && i.tier != null);

        if (!hasTierInfo) {
          /* No tier data — flat list (legacy / sidecar unreachable). */
          return (
            <ul className="mt-4 space-y-3">
              {inv.items.map((item) => (
                <ModelRow key={item.id} {...rowProps(item)} />
              ))}
            </ul>
          );
        }

        return (
          <div className="mt-4 space-y-5">
            {standardRows.length > 0 && (
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink/60 mb-2">
                  Standard
                </p>
                <ul className="space-y-3">
                  {standardRows.map((item) => (
                    <ModelRow key={item.id} {...rowProps(item)} />
                  ))}
                </ul>
              </div>
            )}
            {ttsSecondary.length > 0 && (
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink/60 mb-2">
                  Optional add-ons
                </p>
                <ul className="space-y-3">
                  {ttsSecondary.map((item) => (
                    <ModelRow key={item.id} {...rowProps(item)} />
                  ))}
                </ul>
              </div>
            )}
            {analyzerRows.length > 0 && (
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink/60 mb-2">
                  Analyzer models (Ollama)
                </p>
                <ul className="space-y-3">
                  {analyzerRows.map((item) => (
                    <ModelRow key={item.id} {...rowProps(item)} />
                  ))}
                </ul>
                <p className="mt-2 text-[11px] text-ink/60">
                  0 = unload now · -1 = keep forever · RAM-heavy models unload on CPU regardless
                </p>
              </div>
            )}
            {asrRows.length > 0 && (
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink/60 mb-2">
                  Speech recognition (ASR)
                </p>
                <ul className="space-y-3">
                  {asrRows.map((item) => (
                    <ModelRow key={item.id} {...rowProps(item)} />
                  ))}
                </ul>
              </div>
            )}
          </div>
        );
      })()}

      {confirmItem && (
        <ConfirmRemoveModal
          item={confirmItem}
          onClose={() => setConfirmItem(null)}
          onRemoved={async () => {
            setConfirmItem(null);
            await refetch();
          }}
        />
      )}
    </section>
  );
}

function ConfirmRemoveModal({
  item,
  onClose,
  onRemoved,
}: {
  item: ModelInventoryItem;
  onClose: () => void;
  onRemoved: () => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /* The server enforces these guards with a 409; mirror them here so the user
     sees WHY before clicking, and disable Confirm rather than inviting a failed
     request. */
  const blockedReason = item.loaded
    ? 'It is loaded in GPU memory — unload it first.'
    : item.isFallbackEngine
      ? 'It is the universal fallback engine — removing it breaks audio fallback for every book.'
      : item.isDefaultEngine
        ? 'It is your current default engine — change the default first.'
        : null;

  const confirm = async () => {
    setBusy(true);
    setError(null);
    const result = await api.removeModel(item.id);
    setBusy(false);
    if (result.ok) {
      await onRemoved();
    } else {
      setError([result.error, result.remediation].filter(Boolean).join(' '));
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4"
      role="dialog"
      aria-modal="true"
      data-testid="model-remove-confirm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-ink/10 bg-white p-6 shadow-card"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-base font-semibold text-ink">Remove {item.label}?</h3>
        <p className="mt-2 text-sm text-ink/70">
          This deletes the model weights from disk
          {item.sizeBytes != null ? ` (frees ~${formatBytes(item.sizeBytes)})` : ''}. You can
          reinstall it later.
        </p>
        {blockedReason && (
          <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            {blockedReason}
          </p>
        )}
        {error && (
          <p className="mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {error}
          </p>
        )}
        <div className="mt-5 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] fine-pointer:min-h-0 px-4 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink/70 hover:bg-ink/5"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={confirm}
            disabled={busy || blockedReason !== null}
            data-testid="model-remove-confirm-button"
            className="min-h-[44px] fine-pointer:min-h-0 px-4 py-2 rounded-xl bg-rose-600 text-white text-sm font-medium hover:bg-rose-700 disabled:opacity-50 disabled:hover:bg-rose-600"
          >
            {busy ? 'Removing…' : 'Remove'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ResidencyBadge({
  item,
  engineStatus,
}: {
  item: ModelInventoryItem;
  engineStatus?: { state: EngineHealthState; packageBroken: boolean; packageFault: PackageFault } | null;
}) {
  /* #2010 (m1) — packageFault, when the live probe has one, is authoritative
     over the disk-only installState here too — same precedence as
     engineInstallLabel, so the badge can never name a different fault than
     the Install/Repair toggle on the same row. A live-confirmed "missing"
     fault (never installed) must NOT render "Needs repair" — that's reserved
     for "broken" (present but won't import). Falls back to the installState
     heuristic below when there's no live signal yet (packageFault 'ok' —
     sidecar down, or nothing attempted). */
  if (engineStatus?.packageFault === 'broken') {
    return (
      <span className="text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-2.5 py-1">
        Needs repair
      </span>
    );
  }
  if (engineStatus?.packageFault === 'missing') {
    return (
      <span className="text-[11px] font-semibold text-ink/60 bg-ink/4 border border-ink/10 rounded-full px-2.5 py-1">
        Not installed
      </span>
    );
  }
  if (item.installState === 'package-missing' || item.installState === 'package-broken') {
    /* #2533 — a broken row has present:true (weights ARE on disk), so without
       this branch it would fall through to the "Installed" badge below and
       read as fine when the package can't actually import. Same badge as
       package-missing: both are "needs repair", just with a different root
       cause distinguished by installLabel's Repair/Install split. */
    return (
      <span className="text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-2.5 py-1">
        Needs repair
      </span>
    );
  }
  if (item.installState === 'weights-missing') {
    return (
      <span className="text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-2.5 py-1">
        Weights missing
      </span>
    );
  }
  if (!item.present) {
    return (
      <span className="text-[11px] font-semibold text-ink/60 bg-ink/4 border border-ink/10 rounded-full px-2.5 py-1">
        Not installed
      </span>
    );
  }
  if (item.loaded) {
    return (
      <span className="text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-2.5 py-1">
        Loaded
      </span>
    );
  }
  return (
    <span className="text-[11px] font-semibold text-ink/60 bg-white border border-ink/15 rounded-full px-2.5 py-1">
      Installed
    </span>
  );
}

function IntegrityChip({ integrity }: { integrity: NonNullable<ModelInventoryItem['integrity']> }) {
  if (integrity === 'verified') {
    return (
      <span
        className="text-[10px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-2 py-0.5"
        title="On-disk size matches the pinned release (full SHA256 is verified at install time)"
        aria-label="integrity: verified"
      >
        verified
      </span>
    );
  }
  if (integrity === 'mismatch') {
    return (
      <span
        className="text-[10px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-full px-2 py-0.5"
        title="On-disk size differs from the pinned release — reinstall to restore integrity"
        aria-label="integrity: mismatch"
      >
        mismatch
      </span>
    );
  }
  /* unpinned */
  return (
    <span
      className="text-[10px] font-semibold text-ink/60 bg-ink/5 border border-ink/10 rounded-full px-2 py-0.5"
      title="Integrity pinning applies to fixed-file models"
      aria-label="integrity: unpinned"
    >
      unpinned
    </span>
  );
}

function ModelRow({
  item,
  sidecarReachable,
  modelsStatus,
  refetchModelsStatus,
  keepAliveMap,
  busyKind,
  onAction,
  onChanged,
  onRemove,
}: {
  item: ModelInventoryItem;
  sidecarReachable: boolean;
  modelsStatus: ModelsStatus | null;
  refetchModelsStatus: () => void;
  keepAliveMap: Record<string, number>;
  busyKind: 'load' | 'stop' | null;
  onAction: (action: () => Promise<unknown>, kind: 'load' | 'stop') => Promise<void>;
  onChanged: () => void;
  onRemove: () => void;
}) {
  const dispatch = useAppDispatch();
  /* #3625 - keep-alive saves the WHOLE map; while the settings file is unreadable the
     map is the boot default, so a save would replace the user's real one. */
  const settingsUnreadable = useAppSelector((s) => !!s.account.settingsFileUnreadable);
  const [installerOpen, setInstallerOpen] = useState(false);
  const [keepAliveSaved, setKeepAliveSaved] = useState(false);
  const keepAliveSavedTimeoutRef = useRef<number | null>(null);

  /* Clean up the keep-alive-saved confirmation timeout if the row unmounts
     before it fires (mirrors AccountView / ModelSettingsForm's own fix). */
  useEffect(() => {
    return () => {
      if (keepAliveSavedTimeoutRef.current !== null) {
        clearTimeout(keepAliveSavedTimeoutRef.current);
      }
    };
  }, []);

  const hasInstaller = INSTALLER_IDS.has(item.id);
  const engine = TTS_ENGINE_BY_ID[item.id];
  const loadModel = TTS_LOAD_MODEL_BY_ID[item.id];
  const isAnalyzer = item.kind === 'analyzer';
  /* A Load/Unload pill is meaningful only when the engine is actually usable.
     For analyzer/ollama rows installState is undefined — keep them working by
     falling back to item.present. For TTS/ASR rows we gate on installState. */
  const usable = item.installState
    ? item.installState === 'ready' || item.installState === 'loaded'
    : item.present;
  const hasControl = usable && (engine !== undefined || isAnalyzer);
  /* #2533 — 'package-broken' falls back to the same 'Repair' label as
     'package-missing'; this var name predates the 5th state (kept as-is —
     see the ResidencyBadge branch above for the same pairing). */
  const isPackageMissing = item.installState === 'package-missing' || item.installState === 'package-broken';

  /* Toggle-label word. For a models-status-backed engine row, source it from the
     SAME models-status entry the installer card reads so the label and the card
     body can't momentarily disagree (#1647). Whisper (no models-status entry) and
     the pre-load window fall back to the inventory-derived word. */
  const engineStatusKey = MODELS_STATUS_ENGINE_BY_ID[item.id as keyof typeof MODELS_STATUS_ENGINE_BY_ID];
  const engineStatus = engineStatusKey && modelsStatus ? modelsStatus.engines[engineStatusKey] : null;
  const installLabel: 'Repair' | 'Update' | 'Install' = engineStatus
    ? engineInstallLabel(engineStatus)
    : isPackageMissing
      ? 'Repair'
      : item.present
        ? 'Update'
        : 'Install';

  /* Analyzer residency depends on the Ollama daemon, not the voice engine
     (sidecar) — an unreachable daemon already yields zero analyzer rows, so
     analyzer rows are never 'unreachable' here. Only TTS rows gate on sidecar
     reachability. */
  const reachable = isAnalyzer ? true : sidecarReachable;
  const controlState: ModelControlState = !reachable
    ? 'unreachable'
    : busyKind === 'stop'
      ? 'unloading'
      : busyKind === 'load'
        ? 'loading'
        : item.loaded
          ? 'ready'
          : 'idle';
  const controlKind: ModelKind = isAnalyzer ? 'analyzer' : 'tts';

  /* Ollama tags contain colons (ollama:qwen3.5:4b) — slice the prefix, never
     split(':'). Mirrors performRemoval in models-inventory.ts. */
  const analyzerModel = isAnalyzer ? item.id.slice('ollama:'.length) : undefined;

  /* Persist the keep-alive map and flash a 'Saved' confirmation. The field is
     a silent per-row autosave with no Save button of its own, so the number
     input (blur / Enter) and the reset pill all route through here — otherwise
     a save gives no visible signal at all. */
  const saveKeepAlive = (next: Record<string, number>) => {
    if (settingsUnreadable) return;
    void dispatch(saveAccountSettings({ analyzerKeepAliveByModel: next })).then(() => {
      setKeepAliveSaved(true);
      if (keepAliveSavedTimeoutRef.current !== null) {
        clearTimeout(keepAliveSavedTimeoutRef.current);
      }
      keepAliveSavedTimeoutRef.current = window.setTimeout(() => setKeepAliveSaved(false), 2000);
      onChanged();
    });
  };
  /* Commit the typed value. Called on blur AND on Enter — Enter is the natural
     "commit" gesture, and without it a typed value is silently lost on the
     next reload (the input never blurred, so nothing saved). */
  const commitKeepAlive = (raw: string) => {
    if (!analyzerModel) return;
    const secs = Math.trunc(Number(raw));
    if (!Number.isFinite(secs)) return;
    saveKeepAlive({ ...keepAliveMap, [analyzerModel]: secs });
  };
  const doLoad = () =>
    onAction(
      () =>
        engine
          ? api.loadSidecar({ engine, ...(loadModel ? { model: loadModel } : {}) })
          : api.loadAnalyzer(analyzerModel ? { model: analyzerModel } : undefined),
      'load',
    );
  const doStop = () =>
    onAction(
      () =>
        engine
          ? api.unloadSidecar({ engine, ...(loadModel ? { model: loadModel } : {}) })
          : api.unloadAnalyzer(analyzerModel ? { model: analyzerModel } : undefined),
      'stop',
    );

  return (
    <li
      data-testid={`model-row-${item.id}`}
      data-present={item.present}
      data-loaded={item.loaded}
      className="rounded-xl border border-ink/10 bg-ink/2 p-3 flex flex-col gap-3"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold text-ink">{item.label}</span>
            {item.isDefaultEngine && (
              <span className="text-[10px] font-semibold uppercase tracking-wide text-magenta bg-magenta/10 rounded-full px-2 py-0.5">
                Default
              </span>
            )}
            {item.isFallbackEngine && (
              <span className="text-[10px] font-semibold uppercase tracking-wide text-ink/60 bg-ink/5 rounded-full px-2 py-0.5">
                Fallback
              </span>
            )}
            {item.integrity != null && <IntegrityChip integrity={item.integrity} />}
          </div>
          <div className="mt-1 text-xs text-ink/60">
            {item.present ? formatBytes(item.sizeBytes) : 'not installed'}
            {item.diskPath && (
              <>
                {' · '}
                <span className="font-mono break-all text-ink/60">{item.diskPath}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          <ResidencyBadge item={item} engineStatus={engineStatus} />
          {hasControl && (
            <ModelControlPill
              kind={controlKind}
              state={controlState}
              engineLabel={item.label}
              onLoad={doLoad}
              onStop={doStop}
            />
          )}
          {isAnalyzer && analyzerModel && (
            <label
              className="flex items-center gap-1 text-[11px] text-ink/60"
              title={
                'Seconds the model stays resident after a call. Defaults to 30 if unset — ' +
                'enough to bridge back-to-back analysis calls so the model is not cold-loaded ' +
                'per chunk. 0 = evict immediately, -1 = pin forever. During an analysis or ' +
                'script-review run the model is pinned regardless, so this value governs only ' +
                'the post-run idle hold. On a CPU-only box, RAM-heavy models (qwen3.5:9b) are ' +
                'clamped to 0.'
              }
            >
              keep-alive
              <input
                key={`keepalive-${item.id}-${item.keepAliveSeconds ?? 0}`}
                type="number"
                data-testid={`keepalive-${item.id}`}
                defaultValue={item.keepAliveSeconds ?? 0}
                disabled={settingsUnreadable}
                onBlur={(e) => commitKeepAlive(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitKeepAlive(e.currentTarget.value);
                }}
                className="w-16 min-h-[44px] fine-pointer:min-h-0 rounded-md border border-ink/15 bg-white px-2 text-right text-ink"
                aria-label={`Keep-alive seconds for ${item.label}`}
              />
              s
              {item.keepAliveIsOverride && (
                <button
                  type="button"
                  data-testid={`keepalive-reset-${item.id}`}
                  disabled={settingsUnreadable}
                  onClick={() => {
                    const next = { ...keepAliveMap };
                    delete next[analyzerModel];
                    saveKeepAlive(next);
                  }}
                  className="min-h-[44px] fine-pointer:min-h-0 min-w-[44px] fine-pointer:min-w-0 flex items-center justify-center text-ink/60 hover:text-ink"
                  aria-label="Reset to default"
                >
                  ↺
                </button>
              )}
              {keepAliveSaved && (
                <span
                  data-testid={`keepalive-saved-${item.id}`}
                  className="text-[10px] font-semibold text-magenta"
                >
                  Saved
                </span>
              )}
            </label>
          )}
          {hasInstaller && (
            <button
              type="button"
              onClick={() => setInstallerOpen((o) => !o)}
              data-testid={`model-install-toggle-${item.id}`}
              aria-expanded={installerOpen}
              className="min-h-[44px] fine-pointer:min-h-0 px-3 py-1 rounded-full border border-ink/15 bg-white text-[11px] font-semibold text-ink/70 hover:bg-ink/5"
            >
              {installLabel}{' '}
              {installerOpen ? '▴' : '▾'}
            </button>
          )}
          {item.present && item.removable && (
            <button
              type="button"
              onClick={onRemove}
              data-testid={`model-remove-${item.id}`}
              className="min-h-[44px] fine-pointer:min-h-0 px-3 py-1 rounded-full border border-rose-200 bg-white text-[11px] font-semibold text-rose-700 hover:bg-rose-50"
            >
              Remove
            </button>
          )}
        </div>
      </div>

      {hasInstaller && installerOpen && (
        <div data-testid={`model-installer-${item.id}`} className="border-t border-ink/10 pt-3">
          {isPackageMissing && (
            <p className="mb-2 text-xs text-ink/60">
              Reinstalls the engine package, then restarts the sidecar.
            </p>
          )}
          {renderInstaller(item.id, modelsStatus, async () => {
            if (isPackageMissing) {
              await api.restartSidecar();
            }
            onChanged();
            void refetchModelsStatus();
          })}
        </div>
      )}
    </li>
  );
}

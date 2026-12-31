import { useEffect, useState } from 'react';
import { IconClose } from '../lib/icons';
import { api, type SidecarHealth } from '../lib/api';
import { ModelControlPill } from './ModelControlPill';
import type { EngineLifecycle } from '../lib/use-tts-lifecycle';

/* #4961 — the server keeps reporting the "installed" line until it restarts, so a
   plain component-state dismissal brought it back on every reload and new tab.
   Persist it (installed only: a failure must show again whenever a later boot
   reports it, and "installing" is not dismissable). Storage may throw (private
   window, blocked site data) — then the dismissal lasts for this mount only. */
const EXTRAS_INSTALLED_DISMISS_KEY = 'castwright:dismissedCoquiExtrasInstalled';

function readInstalledDismissed(): boolean {
  try {
    return localStorage.getItem(EXTRAS_INSTALLED_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

function writeInstalledDismissed(): void {
  try {
    localStorage.setItem(EXTRAS_INSTALLED_DISMISS_KEY, '1');
  } catch {
    /* storage unavailable — the in-memory dismissal still applies */
  }
}

function clearInstalledDismissed(): void {
  try {
    localStorage.removeItem(EXTRAS_INSTALLED_DISMISS_KEY);
  } catch {
    /* storage unavailable — nothing was persisted to clear */
  }
}

/* #6319 — the same rule for the Whisper graphics card "installed" line. */
const WHISPER_INSTALLED_DISMISS_KEY = 'castwright:dismissedWhisperGpuInstalled';

function readWhisperInstalledDismissed(): boolean {
  try {
    return localStorage.getItem(WHISPER_INSTALLED_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

function writeWhisperInstalledDismissed(): void {
  try {
    localStorage.setItem(WHISPER_INSTALLED_DISMISS_KEY, '1');
  } catch {
    /* storage unavailable — the in-memory dismissal still applies */
  }
}

function clearWhisperInstalledDismissed(): void {
  try {
    localStorage.removeItem(WHISPER_INSTALLED_DISMISS_KEY);
  } catch {
    /* storage unavailable — nothing was persisted to clear */
  }
}

type WhisperGpuLine = NonNullable<SidecarHealth['whisperGpu']>;

/* #6319 — the line's state. A dismissal is for one status, and is forgotten
   when another status arrives; no line at all is not another status. */
function useWhisperGpuLine(whisperGpu: WhisperGpuLine | null | undefined) {
  const status = whisperGpu?.status;
  const [dismissed, setDismissed] = useState<WhisperGpuLine['status'] | null>(null);
  const [installedDismissed, setInstalledDismissed] = useState(readWhisperInstalledDismissed);
  useEffect(() => {
    if (!status) return;
    setDismissed((was) => (was === status ? was : null));
    if (status === 'installed') return;
    clearWhisperInstalledDismissed();
    setInstalledDismissed(false);
  }, [status]);
  const hidden = status === dismissed || (status === 'installed' && installedDismissed);
  return {
    line: whisperGpu && !hidden ? whisperGpu : null,
    dismiss: () => {
      if (status === 'installed') {
        writeWhisperInstalledDismissed();
        setInstalledDismissed(true);
      } else if (status) {
        setDismissed(status);
      }
    },
  };
}

function WhisperGpuNoticeLine({
  line,
  onDismiss,
  onInstallStarted,
}: {
  line: WhisperGpuLine;
  onDismiss: () => void;
  onInstallStarted?: () => void;
}) {
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const action =
    line.status === 'missing' ? 'Download' : line.status === 'failed' ? 'Try again' : null;
  const done = line.status === 'installed';

  const install = async () => {
    setPosting(true);
    setError(null);
    try {
      await api.installWhisper();
      onInstallStarted?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPosting(false);
    }
  };

  return (
    <p
      className={`inline-flex items-start flex-wrap gap-2 text-[11px] max-w-prose ${
        done ? 'text-emerald-700' : 'text-amber-700'
      }`}
      role={line.status === 'failed' ? 'alert' : 'status'}
    >
      <span
        className={`w-1.5 h-1.5 mt-1 rounded-full shrink-0 ${
          done ? 'bg-emerald-500' : 'bg-amber-500'
        }`}
      />
      <span className="min-w-0 flex-1">{line.message}</span>
      {action && (
        <button
          type="button"
          onClick={() => void install()}
          disabled={posting}
          className="font-semibold underline underline-offset-2 disabled:opacity-50 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 inline-flex items-center justify-center"
        >
          {action}
        </button>
      )}
      {line.status !== 'installing' && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss Whisper graphics card notice"
          className="ml-1 text-ink/60 hover:text-ink min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 inline-flex items-center justify-center"
        >
          <IconClose className="w-3 h-3" />
        </button>
      )}
      {error && <span className="basis-full text-rose-700">{error}</span>}
    </p>
  );
}

/* #2131 — copy for a Whisper model the sidecar could not load. The sidecar cannot
   say which (wrong name, or damaged/unsupported weights; a failed download or a
   network outage is retried and never reaches this surface), so the line must not
   pick one and must not name the network; nor may it claim speech checks are off, because caption export and
   voice-clone ingest hit the same failure with content QA disabled. */
export function asrLoadFailureText(model: string): string {
  return `The Whisper model "${model}" could not be loaded, so nothing can be transcribed with it. The name may be wrong, or the model's files may be damaged or unsupported. Check "Content-QA (Whisper) model" (qa.asr.model) in Advanced Configuration; if you change it, restart the voice engine. Chapters still render, without the transcript check.`;
}

/* #2131 — the same failure, worded for the line under the model setting itself.
   Same limits on what it may claim as the banner copy above. */
export function asrLoadFailureRowText(model: string): string {
  return `The voice engine could not load "${model}", set in "Content-QA (Whisper) model" (qa.asr.model). The name may be wrong, or the model's files may be damaged or unsupported. Nothing can be transcribed with it until it loads; if you change it, restart the voice engine. Chapters still render, without the transcript check.`;
}

/* #6426 — its own component so the last restart's outcome is forgotten once
   `ttsDown` clears and this unmounts. Not dismissable. */
function TtsDownLine({ tripped, ramLimit }: { tripped?: boolean; ramLimit?: boolean }) {
  const [restarting, setRestarting] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);

  async function restart() {
    setRestarting(true);
    setOutcome(null);
    try {
      await api.restartSidecar();
      setOutcome('Voice engine restarted.');
    } catch (e) {
      setOutcome((e as Error).message);
    } finally {
      setRestarting(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-[11px] text-amber-700">
      <p className="inline-flex items-start gap-2 max-w-prose" role="alert">
        <span className="w-1.5 h-1.5 mt-1 rounded-full bg-amber-500 shrink-0" />
        <span>
          {ramLimit
            ? 'The voice engine is down: it kept restarting, the last time because it reached its RAM limit, so it stopped trying. Raise "Hard restart threshold" in Advanced Configuration, or set it to -1 for no limit, then restart Castwright. A SIDECAR_RESTART_MB line in server/.env wins over that field. Until then, the running chapter fails and queued chapters wait.'
            : tripped
            ? 'The voice engine is down: it kept crashing on a graphics card, so it stopped restarting, and restarting it from here cannot fix that. Check "Voice engine & device" in Advanced Configuration, then restart Castwright. Until then, the running chapter fails and queued chapters wait.'
            : 'The voice engine is down: it stopped trying to restart. The running chapter fails, and queued chapters wait.'}
        </span>
      </p>
      {/* The restart route refuses a trip (409), so no button for one. */}
      {!tripped && (
        <button
          type="button"
          onClick={() => void restart()}
          disabled={restarting}
          className="min-h-[44px] fine-pointer:min-h-0 px-2 rounded border border-amber-500 font-medium disabled:opacity-50"
        >
          Restart voice engine
        </button>
      )}
      {outcome && (
        <span className="min-w-0 break-words" role="status">
          {outcome}
        </span>
      )}
    </div>
  );
}

interface TtsNoticeBannerProps {
  /** #6426 — the voice-engine supervisor has given up: amber alert line with a
      restart button. */
  ttsDown?: boolean;
  /** `ttsDown` from a code-43 trip: a restart cannot recover it, so no button. */
  ttsTripped?: boolean;
  /** The trip's last exit was the hard RAM limit (#6775). */
  ttsRamLimit?: boolean;
  /** "Analyzer unloaded to free VRAM for TTS." — emerald info line. */
  evictionNotice: string | null;
  /** Rose alert line when a Load/Stop returns {status:'error'} or throws. */
  loadErrorNotice: string | null;
  /** Task 16/16.5 (#1230 item 2, #2974) — amber alert line for a code-43
      streak trip's outcome: "Auto-reverted: ..." (a pin was reverted and TTS
      brought back) or "...not tied to a specific GPU card... manual
      investigation needed." (TTS is still held down). Distinct from
      `loadErrorNotice` (rose) — this isn't a user-initiated Load/Stop
      failure, it's the supervisor acting on its own. */
  tripNotice: string | null;
  /** #4961 — the server's boot-time Coqui text-splitting auto-install (spacy,
      SudachiPy): amber while it runs or if it failed, emerald when done. The
      done/failed lines dismiss locally (the server keeps reporting them); the done line's dismissal persists. */
  coquiExtras?: { status: 'installing' | 'installed' | 'failed'; message: string } | null;
  /** #6319 — the graphics card library for Whisper. Download / Try again start
      the install; every line but "installing" dismisses, for that status only. */
  whisperGpu?: WhisperGpuLine | null;
  /** Called once the install request is accepted, to re-read health. */
  onWhisperInstallStarted?: () => void;
  /** #2131 — name of a Whisper model the sidecar could not load: amber alert line.
      The banner holds no state for it; dismissal lives in useTtsLifecycle. */
  asrLoadFailedModel?: string | null;
  /** Dismisses the Whisper line only. */
  onDismissAsrLoadFailure?: () => void;
  /** Clears all three notices (shared dismiss from useTtsLifecycle). */
  onDismiss: () => void;
  /** Kokoro's lifecycle. When resident (`state === 'ready'`), a Stop control
      renders here — the same `ModelControlPill` the generation view shows,
      just reachable from every stage instead of only when the open book's
      cast uses Kokoro (Task 10 / #1839). Optional so the standalone-component
      tests above (no engine context) keep rendering nothing. */
  kokoro?: EngineLifecycle;
  /** Same idea for Coqui XTTS. */
  coqui?: EngineLifecycle;
}

/* Shared surface for the TTS Load/Stop lifecycle notices, lifted out of
   generation.tsx so the GLOBAL top-bar pill (layout.tsx) renders the same
   banner. The Generate view used to be the only place these notices appeared,
   so a Load failure triggered from the top-bar pill on the Analysing / Confirm
   / other ready views reverted the pill to idle with NO explanation (the
   error was set on the shared hook state but had no surface). Both surfaces
   read the one useTtsLifecycle instance via LayoutContext, so rendering this
   once under the top bar covers every stage that shows the pill — including
   the Generate view, where the inline copy was removed to avoid a double
   render.

   Task 10 (#1839) — also the home for a resident-model Stop control. Either
   engine can end up resident — Kokoro warms on demand at first synth by
   default but stays resident once loaded (or eagerly at startup if
   PRELOAD_KOKORO is turned on); Coqui is always button-driven — and either
   one's Stop pill was reachable only via the Status popover (which is
   residency-gated), not the generation view — this control makes one
   visible without that extra click. Gated on residency (`state === 'ready'`),
   not `enginesInUse` — residency is what costs VRAM. Exactly the moment a
   voice preview fails for capacity (see
   server/src/gpu/describe-vram-blockers.ts, whose remedy copy now points
   here). Renders nothing when there's no notice AND nothing resident.

   This row can be on screen at the same time as the Status popover's own
   Stop pill for the same engine (the popover is residency-gated too, so
   both surface together whenever an engine is resident). Passes
   `leadWithAction` so this copy leads with the action rather than reading
   as a status readout: the button's VISIBLE text is "Stop Kokoro" /
   "Stop Coqui XTTS" (the status chip drops to a secondary line beside it).
   Because the visible text already names the engine, it doubles as the
   button's accessible name with no separate `actionAriaLabel` needed — one
   source of truth — and it still reads distinctly from the popover's own
   pill, which keeps its unchanged generic "Stop (voice engine)" text, so
   the two controls keep different accessible names (#1839 / #1841 CI
   triage). */
export function TtsNoticeBanner({
  ttsDown,
  ttsTripped,
  ttsRamLimit,
  evictionNotice,
  loadErrorNotice,
  tripNotice,
  coquiExtras,
  whisperGpu,
  onWhisperInstallStarted,
  asrLoadFailedModel,
  onDismissAsrLoadFailure,
  onDismiss,
  kokoro,
  coqui,
}: TtsNoticeBannerProps) {
  const [dismissedExtras, setDismissedExtras] = useState<string | null>(null);
  const [installedDismissed, setInstalledDismissed] = useState(readInstalledDismissed);
  /* A new install run ("installing") is a new "installed" line to come: forget the
     earlier dismissal so a later install's result is not hidden by an old one. */
  const extrasStatus = coquiExtras?.status;
  useEffect(() => {
    if (extrasStatus !== 'installing') return;
    clearInstalledDismissed();
    setInstalledDismissed(false);
  }, [extrasStatus]);
  const extras =
    coquiExtras &&
    coquiExtras.message !== dismissedExtras &&
    !(coquiExtras.status === 'installed' && installedDismissed)
      ? coquiExtras
      : null;
  const whisper = useWhisperGpuLine(whisperGpu);
  const resident: Array<{ label: string; lifecycle: EngineLifecycle }> = [];
  if (kokoro?.state === 'ready') resident.push({ label: 'Kokoro', lifecycle: kokoro });
  if (coqui?.state === 'ready') resident.push({ label: 'Coqui XTTS', lifecycle: coqui });

  if (
    !ttsDown &&
    !evictionNotice &&
    !loadErrorNotice &&
    !tripNotice &&
    !extras &&
    !whisper.line &&
    !asrLoadFailedModel &&
    resident.length === 0
  ) {
    return null;
  }
  return (
    <div className="max-w-[1500px] mx-auto px-3 sm:px-6 mt-2 flex flex-col gap-1">
      {ttsDown && <TtsDownLine tripped={ttsTripped} ramLimit={ttsRamLimit} />}
      {extras && (
        <p
          className={`inline-flex items-start gap-2 text-[11px] max-w-prose ${
            extras.status === 'installed' ? 'text-emerald-700' : 'text-amber-700'
          }`}
          role={extras.status === 'failed' ? 'alert' : 'status'}
        >
          <span
            className={`w-1.5 h-1.5 mt-1 rounded-full shrink-0 ${
              extras.status === 'installed' ? 'bg-emerald-500' : 'bg-amber-500'
            }`}
          />
          <span>{extras.message}</span>
          {extras.status !== 'installing' && (
            <button
              type="button"
              onClick={() => {
                if (extras.status === 'installed') {
                  writeInstalledDismissed();
                  setInstalledDismissed(true);
                } else {
                  setDismissedExtras(extras.message);
                }
              }}
              aria-label="Dismiss Coqui text-splitting notice"
              className="ml-1 opacity-60 hover:opacity-100 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 inline-flex items-center justify-center"
            >
              <IconClose className="w-3 h-3" />
            </button>
          )}
        </p>
      )}
      {whisper.line && (
        <WhisperGpuNoticeLine
          line={whisper.line}
          onDismiss={whisper.dismiss}
          onInstallStarted={onWhisperInstallStarted}
        />
      )}
      {evictionNotice && (
        <p className="inline-flex items-center gap-2 text-[11px] text-emerald-700">
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
          {evictionNotice}
        </p>
      )}
      {tripNotice && (
        <p
          className="inline-flex items-start gap-2 text-[11px] text-amber-700 max-w-prose"
          role="alert"
        >
          <span className="w-1.5 h-1.5 mt-1 rounded-full bg-amber-500 shrink-0" />
          <span>{tripNotice}</span>
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss GPU auto-revert notice"
            className="ml-1 text-amber-700/70 hover:text-amber-800 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 inline-flex items-center justify-center"
          >
            <IconClose className="w-3 h-3" />
          </button>
        </p>
      )}
      {asrLoadFailedModel && (
        <p
          className="inline-flex items-start gap-2 text-[11px] text-amber-700 max-w-prose"
          role="alert"
        >
          <span className="w-1.5 h-1.5 mt-1 rounded-full bg-amber-500 shrink-0" />
          {/* The model name is free text: let a long one wrap. */}
          <span className="min-w-0 break-words">{asrLoadFailureText(asrLoadFailedModel)}</span>
          <button
            type="button"
            onClick={onDismissAsrLoadFailure}
            aria-label="Dismiss Whisper model notice"
            className="ml-1 text-amber-700/70 hover:text-amber-800 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 inline-flex items-center justify-center"
          >
            <IconClose className="w-3 h-3" />
          </button>
        </p>
      )}
      {loadErrorNotice && (
        <p
          className="inline-flex items-start gap-2 text-[11px] text-rose-700 max-w-prose"
          role="alert"
        >
          <span className="w-1.5 h-1.5 mt-1 rounded-full bg-rose-500 shrink-0" />
          <span>{loadErrorNotice}</span>
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss error"
            className="ml-1 text-rose-600/70 hover:text-rose-800 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 inline-flex items-center justify-center"
          >
            <IconClose className="w-3 h-3" />
          </button>
        </p>
      )}
      {resident.length > 0 && (
        <p className="inline-flex items-center gap-2 flex-wrap text-[11px] text-ink/60">
          <span>Voice engines loaded:</span>
          {resident.map(({ label, lifecycle }) => (
            <ModelControlPill
              key={label}
              kind="tts"
              engineLabel={label}
              leadWithAction
              state={lifecycle.state}
              onLoad={() => {
                void lifecycle.onLoad();
              }}
              onStop={() => {
                void lifecycle.onStop();
              }}
            />
          ))}
        </p>
      )}
    </div>
  );
}

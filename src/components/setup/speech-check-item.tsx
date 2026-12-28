/* Setup wizard, Voice step — the optional Speech check item (#6319): off, on
   the CPU, or on the graphics card. It saves the two qa.asr settings and never
   downloads anything itself; the Whisper card below the choice has the button. */

import { useEffect, useState } from 'react';
import { api, type SetupReadiness } from '../../lib/api';
import type { ConfigValues } from '../../lib/types';
import { describeConfigSaveError } from '../settings/override-row';
import { WhisperInstall } from '../whisper-install';

type Choice = 'off' | 'cpu' | 'gpu';

const ENABLED = 'qa.asr.enabled';
const DEVICE = 'qa.asr.device';

/* 'auto' counts as the CPU, as it does for the server's checklist row. */
function deviceKind(values: ConfigValues): 'cpu' | 'cuda' {
  return String(values[DEVICE]?.effective ?? '').trim().toLowerCase().startsWith('cuda')
    ? 'cuda'
    : 'cpu';
}

function currentChoice(values: ConfigValues): Choice {
  if (values[ENABLED]?.effective !== true) return 'off';
  return deviceKind(values) === 'cuda' ? 'gpu' : 'cpu';
}

/* A key fixed in server/.env is never sent: the server refuses the whole save.
   null means the choice cannot be reached without changing such a key. */
function patchFor(choice: Choice, values: ConfigValues): Record<string, boolean | string> | null {
  const patch: Record<string, boolean | string> = {};
  const enabled = choice !== 'off';
  if (!values[ENABLED]?.locked) patch[ENABLED] = enabled;
  else if ((values[ENABLED].effective === true) !== enabled) return null;
  if (choice !== 'off') {
    const kind = choice === 'gpu' ? 'cuda' : 'cpu';
    if (kind !== deviceKind(values)) {
      if (values[DEVICE]?.locked) return null;
      patch[DEVICE] = kind;
    }
  }
  return patch;
}

export function SpeechCheckItem({
  library,
  mode,
  onInstalled,
  onSaved,
}: {
  library: SetupReadiness['speechCheck']['library'];
  mode: SetupReadiness['speechCheck']['mode'];
  onInstalled?: () => void;
  onSaved?: () => void;
}) {
  const [values, setValues] = useState<ConfigValues | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restartLater, setRestartLater] = useState(false);
  /* The Whisper card reads the settings and the engine's health again after a
     restart. It stays mounted, so a download it is following is not dropped. */
  const [restarts, setRestarts] = useState(0);

  useEffect(() => {
    void api
      .getConfig()
      .then((body) => setValues(body.values))
      .catch((e: unknown) => setError(describeConfigSaveError(e).message));
  }, []);

  const choose = async (choice: Choice) => {
    const patch = values && patchFor(choice, values);
    if (!patch) return;
    setBusy(true);
    setError(null);
    try {
      setValues((await api.putConfig(patch)).values);
      onSaved?.();
    } catch (e) {
      setError(describeConfigSaveError(e).message);
      setBusy(false);
      return;
    }
    if (DEVICE in patch) {
      setRestartLater(false);
      try {
        if (!(await api.restartSidecar()).ok) setRestartLater(true);
      } catch {
        setRestartLater(true);
      }
      setRestarts((n) => n + 1);
    }
    setBusy(false);
  };

  const configured = values ? currentChoice(values) : null;
  const gpuOffered = library === 'present' || library === 'missing';
  /* Set to the card where it cannot be used: the server reports `cpu`. */
  const selected = configured === 'gpu' && mode === 'cpu' && !gpuOffered ? 'cpu' : configured;
  const fixed = Boolean(values?.[ENABLED]?.locked || values?.[DEVICE]?.locked);
  const choices: Array<{ id: Choice; label: string }> = [
    { id: 'off', label: 'Off' },
    { id: 'cpu', label: 'On the CPU' },
  ];
  if (gpuOffered || selected === 'gpu') {
    choices.push({
      id: 'gpu',
      label:
        library === 'missing'
          ? 'On the graphics card (faster; needs an extra download of about 600 MB)'
          : 'On the graphics card (faster)',
    });
  }

  return (
    <section data-testid="speech-check-item" className="space-y-3">
      <fieldset className="rounded-2xl border border-ink/10 p-4 space-y-2">
        <legend className="text-sm font-medium text-ink px-1">Speech check (optional)</legend>
        <p className="text-xs text-ink/60">
          Castwright can listen to each rendered line and record it again when the words are wrong.
        </p>
        {choices.map(({ id, label }) => (
          <label
            key={id}
            className="flex items-center gap-2 text-sm text-ink/80 min-h-[44px] fine-pointer:min-h-0"
          >
            <input
              type="radio"
              name="speech-check"
              checked={selected === id}
              disabled={busy || !values || patchFor(id, values) === null}
              onChange={() => void choose(id)}
            />
            {label}
          </label>
        ))}
        {fixed && (
          <p className="flex items-center gap-2 text-xs text-ink/60">
            <span className="inline-flex px-2 py-0.5 rounded-full bg-ink/8 text-[11px] font-semibold">
              .env
            </span>
            <span aria-hidden="true">🔒</span>
            <span>set in .env</span>
          </p>
        )}
        {restartLater && (
          <p role="status" className="text-xs text-amber-800">
            This applies when the voice engine restarts.
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-rose-700">
            {error}
          </p>
        )}
      </fieldset>
      {selected && selected !== 'off' && (
        <WhisperInstall rereadKey={`${selected}-${restarts}-${library}`} onInstalled={onInstalled} />
      )}
    </section>
  );
}

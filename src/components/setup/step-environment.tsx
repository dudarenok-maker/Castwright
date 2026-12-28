/* fs-21 wave 2 — Step 1: Environment.
   Informational step: shows detected hardware via DevicePanel plus the
   readiness.info.gpu summary. Never blocks wizard progression. */

import { useCallback, useEffect, useState } from 'react';
import { api, type ModelsStatus, type SetupReadiness } from '../../lib/api';
import { CARD_UNKNOWN_TEXT, DETECTED_CARD, useRereadWhileCardUnknown } from '../venv-runtime';
import { DevicePanel } from '../device-panel';
import { AcceleratorPicker } from './accelerator-picker';

interface Props {
  readiness: SetupReadiness;
  onRefetch: () => void;
}

export function StepEnvironment({ readiness, onRefetch }: Props) {
  const [runtime, setRuntime] = useState<ModelsStatus['runtime'] | null>(null);
  const refetchRuntime = useCallback(async () => {
    try {
      setRuntime((await api.getModelsStatus()).runtime);
    } catch {
      /* keep the last good answer */
    }
  }, []);
  useEffect(() => {
    void refetchRuntime();
  }, [refetchRuntime]);
  useRereadWhileCardUnknown(runtime?.cardUnknown, refetchRuntime);

  return (
    <section className="space-y-4">
      <h2 className="text-lg font-semibold text-ink">Environment</h2>

      <DevicePanel />

      <div className="rounded-2xl border border-ink/10 bg-canvas px-4 py-3 flex items-center justify-between gap-4">
        <p className="text-sm text-ink/70">
          {runtime?.cardUnknown ? (
            CARD_UNKNOWN_TEXT
          ) : (
            <>
              <span className="text-ink/60">Detected:</span>{' '}
              <span className="font-medium text-ink">
                {(runtime && DETECTED_CARD[runtime.wantedProfile]) ?? readiness.info.gpu}
              </span>
            </>
          )}
        </p>
        <button
          type="button"
          onClick={() => {
            onRefetch();
            void refetchRuntime();
          }}
          className="shrink-0 px-3 py-1.5 rounded-full border border-ink/20 bg-white text-xs text-ink hover:bg-ink/5"
        >
          Re-check
        </button>
      </div>

      <AcceleratorPicker onSaved={() => void refetchRuntime()} />

      {runtime?.needsRebuild === 'card' && (
        <p className="text-xs text-amber-800">
          The installed voice engine runtime was built for a different card. Rebuild it in the Voice
          step.
        </p>
      )}
    </section>
  );
}

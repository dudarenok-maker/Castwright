/* fe-46 — pre-flight voice-readiness gate. Opened by `startGenerationFlow`
   instead of the tier prompt when a speaking Qwen character has no designed
   voice: "Design full cast" kicks the bulk job (same payload shape as the
   cast view's "Design full cast" button, so it drives the same
   DesignPill/progress UI); English AND Coqui-eligible non-English books (fs-60
   — ru/es/fr/de/zh/ja) get a "Proceed anyway" fallback, naming whichever engine
   would actually render (Kokoro or Coqui); only a language with no Coqui/Kokoro
   fallback (Qwen is the sole eligible engine) has no proceed affordance at all —
   every speaking character needs a designed voice before that book can
   generate. */

import { useId } from 'react';
import { IconClose } from '../lib/icons';
import { PrimaryButton } from '../components/primitives';
import { PersonaWriterLine } from '../components/persona-writer-line';
import { useAppDispatch, useAppSelector } from '../store';
import { useLocalAnalyzerGuard } from '../hooks/use-local-analyzer-guard';
import { uiActions } from '../store/ui-slice';
import { castDesignActions } from '../store/cast-design-slice';
import { notificationsActions } from '../store/notifications-slice';
import {
  selectUndesignedQwenCharacters,
  selectHasNoFallbackEngine,
  selectFallbackEngineName,
  voiceReadinessGateMessage,
} from '../store/voice-readiness-selectors';
import { modelKeyForEngineChoice } from '../lib/tts-models';
import { designWillGeneratePersona } from '../lib/design-persona';

/* The body is its own component so the design guard's pending prompt lives only while the gate is
   open: this always-mounted shell unmounts it on any close (not just Wait), so a prompt never
   outlives the gate and reappears when it reopens. */
export function VoiceReadinessGateModal() {
  const gate = useAppSelector((s) => s.ui.voiceReadinessGate);
  if (!gate) return null;
  return <VoiceReadinessGateBody gate={gate} />;
}

function VoiceReadinessGateBody({ gate }: { gate: { bookId: string } }) {
  const titleId = useId();
  const dispatch = useAppDispatch();
  const ttsModelKey = useAppSelector((s) => s.ui.ttsModelKey);
  const { guard: designGuard, modal: designGuardModal } = useLocalAnalyzerGuard({ purpose: 'design' });
  const designActive = useAppSelector((s) => s.castDesign.active);
  const personaWriter = useAppSelector((s) => s.account?.personaWriter);
  const characters = useAppSelector((s) => s.cast.characters);
  const undesigned = useAppSelector((s) =>
    selectUndesignedQwenCharacters(s, gate.bookId),
  );
  const hasNoFallbackEngine = useAppSelector((s) => selectHasNoFallbackEngine(s, gate.bookId));
  const fallbackEngineName = useAppSelector((s) => selectFallbackEngineName(s, gate.bookId));
  const message = useAppSelector((s) => voiceReadinessGateMessage(s, gate.bookId));

  const { bookId } = gate;
  const designRunningHere = designActive?.state === 'running' && designActive.bookId === bookId;
  /* Mirrors cast.tsx's own guard: only one book's bulk design can run at a
     time — cast-design-stream-middleware.ts surfaces its own error toast
     naming the busy state on a second start, rather than silently no-oping —
     so dispatching here while another book owns the run would just duplicate
     that toast. */
  const designRunningElsewhere = designActive?.state === 'running' && designActive.bookId !== bookId;

  const onClose = () => dispatch(uiActions.closeVoiceReadinessGate());

  const onDesignFullCast = () => {
    if (designRunningElsewhere) {
      dispatch(
        notificationsActions.pushToast({
          kind: 'warn',
          message: 'A design run is already in progress for another book.',
        }),
      );
      return;
    }
    const proceed = () => {
      if (!designRunningHere) {
        dispatch(
          castDesignActions.designAllRequested({
            bookId,
            characterIds: undesigned.map((c) => c.id),
            modelKey: modelKeyForEngineChoice('qwen', ttsModelKey),
            scope: 'bases',
            variantTasks: [],
          }),
        );
      }
      dispatch(uiActions.changeView('cast'));
      onClose();
    };
    /* #3084 W4 — a design that is not already running asks first when its persona engine shares a rendering card
       AND a voice description is about to be written (the server skips characters that have one);
       the gate stays mounted while the dialog is open (it renders it). */
    if (designRunningHere || !designWillGeneratePersona(characters, undesigned.map((c) => c.id))) proceed();
    else designGuard(proceed);
  };

  const onProceedAnyway = () => {
    onClose();
    dispatch(uiActions.openStartGenPrompt({ fallbackConfirmed: true }));
  };

  return (
    <>
      <div onClick={onClose} className="fixed inset-0 bg-ink/40 z-50 fade-in" />
      <div className="fixed inset-0 z-50 grid place-items-center p-6 pointer-events-none">
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          data-testid="voice-readiness-gate"
          className="bg-white rounded-3xl shadow-float w-full max-w-lg pointer-events-auto fade-in overflow-hidden"
        >
          <div className="px-6 py-4 border-b border-ink/10 flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-[10px] uppercase tracking-widest text-ink/60 font-semibold">
                Voice readiness
              </p>
              <h3 id={titleId} className="text-base font-bold text-ink truncate">
                Some characters still need a voice
              </h3>
            </div>
            <button
              onClick={onClose}
              className="p-2 rounded-full hover:bg-ink/5 text-ink/60 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 grid place-items-center"
              aria-label="Close"
            >
              <IconClose className="w-4 h-4" />
            </button>
          </div>

          <div className="px-6 py-5 text-sm text-ink/75 leading-relaxed">
            {message && <p>{message}</p>}
            {undesigned.length > 0 && (
              <ul data-testid="voice-readiness-gate-list" className="mt-3 space-y-1.5">
                {undesigned.map((c) => (
                  <li key={c.id} className="flex items-center justify-between gap-3">
                    <span className="font-medium text-ink">{c.name}</span>
                    <span className="text-xs text-ink/60 tabular-nums">
                      {c.lines} {c.lines === 1 ? 'line' : 'lines'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <PersonaWriterLine writer={personaWriter} className="mt-3" />
          </div>

          <div className="px-6 py-4 border-t border-ink/10 flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-3">
            {!hasNoFallbackEngine ? (
              <button
                onClick={onProceedAnyway}
                className="text-sm font-medium text-ink/60 hover:text-ink min-h-[44px] fine-pointer:min-h-0"
              >
                Proceed anyway — generic {fallbackEngineName} fallback voices
              </button>
            ) : (
              <button
                onClick={onClose}
                className="text-sm font-medium text-ink/60 hover:text-ink min-h-[44px] fine-pointer:min-h-0"
              >
                Cancel
              </button>
            )}
            <PrimaryButton variant="dark" onClick={onDesignFullCast}>
              {designRunningHere ? 'View design progress' : 'Design full cast'}
            </PrimaryButton>
          </div>
        </div>
      </div>
      {/* After the gate's own overlay (same z-index), so the dialog stacks above it. */}
      {designGuardModal}
    </>
  );
}

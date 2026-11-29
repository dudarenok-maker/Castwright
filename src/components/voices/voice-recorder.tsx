import { useEffect, useRef, useState } from 'react';

type Phase = 'idle' | 'recording' | 'recorded' | 'denied';

/* #4874 — secondary button: clone-voice-wizard.tsx's Cancel. */
const SECONDARY_BUTTON =
  'px-4 py-2 rounded-full border border-ink/10 bg-white text-sm font-medium text-ink/70 hover:text-ink disabled:opacity-50 min-h-[44px] fine-pointer:min-h-0';

export function VoiceRecorder({ onRecorded, disabled = false }: { onRecorded: (blob: Blob) => void; disabled?: boolean }) {
  const [phase, setPhase] = useState<Phase>('idle');
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const mountedRef = useRef(true);
  const startingRef = useRef(false);

  /* #4874 review — a recorder no longer on screen holds no mic and emits nothing. */
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const rec = recorderRef.current;
      if (rec) {
        rec.onstop = null;
        rec.ondataavailable = null;
        if (rec.state !== 'inactive') rec.stop();
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  async function start() {
    /* #4874 pass-3 — phase stays idle while the permission prompt is open; a second press would orphan a recorder. */
    if (startingRef.current) return;
    startingRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current || recorderRef.current?.state === 'recording') {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      const rec = new MediaRecorder(stream);
      chunksRef.current = [];
      rec.ondataavailable = (e) => chunksRef.current.push(e.data);
      rec.onstop = () => {
        onRecorded(new Blob(chunksRef.current, { type: 'audio/webm' }));
        streamRef.current?.getTracks().forEach((t) => t.stop());
        setPhase('recorded');
      };
      recorderRef.current = rec;
      rec.start();
      setPhase('recording');
    } catch {
      setPhase('denied');
    } finally {
      startingRef.current = false;
    }
  }
  function stop() { recorderRef.current?.stop(); }

  if (phase === 'denied') {
    return (
      <div className="text-[11px] text-magenta font-medium">
        Mic access was blocked. Enable microphone permission or use the Upload tab instead.
        <button type="button" className="ml-2 underline min-h-[44px] fine-pointer:min-h-0" onClick={() => setPhase('idle')}>Try again</button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3">
      {phase === 'recording'
        ? <button type="button" className={SECONDARY_BUTTON} onClick={stop}>Stop</button>
        : <button type="button" className={SECONDARY_BUTTON} onClick={start} disabled={disabled}>{phase === 'recorded' ? 'Re-record' : 'Record'}</button>}
      {phase === 'recording' && <span aria-hidden className="animate-pulse">●</span>}
    </div>
  );
}

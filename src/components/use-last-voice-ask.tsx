/* #6391 (plan 317 part 5) -- a request the server refuses with `last_voice`: show the question
   with the plain dialog, and send the same request again after the yes. */

import { useState } from 'react';
import { giveFocusBack } from '../lib/page-lock';
import { lastVoiceQuestion, type LastVoice } from '../lib/last-voice-text';
import { ConfirmDialog } from '../modals/confirm-dialog';

interface Wording {
  title: string;
  confirmLabel: string;
}

export function useLastVoiceAsk() {
  const [ask, setAsk] = useState<
    (Wording & { lastVoice: LastVoice; answer: (yes: boolean) => void }) | null
  >(null);

  /* `send` answers the question the server asked, or nothing when the request went through.
     Resolves false when the user said no: nothing was written. */
  async function askingLastVoice(
    wording: Wording,
    send: (confirmLastVoice?: true) => Promise<LastVoice | undefined>,
  ): Promise<boolean> {
    const pressed = document.activeElement as HTMLElement | null;
    const lastVoice = await send();
    if (!lastVoice) return true;
    try {
      const yes = await new Promise<boolean>((answer) => setAsk({ ...wording, lastVoice, answer }));
      setAsk(null);
      if (yes) await send(true);
      return yes;
    } finally {
      /* The pressed button is disabled while this runs, so the dialog cannot give focus back.
         Later: the owner re-renders first. */
      if (pressed) setTimeout(() => giveFocusBack(pressed), 0);
    }
  }

  const lastVoiceDialog = ask && (
    <ConfirmDialog
      open
      takesKeyboard
      title={ask.title}
      body={lastVoiceQuestion(ask.lastVoice)}
      confirmLabel={ask.confirmLabel}
      onConfirm={() => ask.answer(true)}
      onClose={() => ask.answer(false)}
    />
  );

  return { askingLastVoice, lastVoiceDialog };
}

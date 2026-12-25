/* #433 — the one confirmation in front of every Rebuild. Portalled to the body so
   it can be opened from inside the status popover. */

import { createPortal } from 'react-dom';
import { ConfirmDialog } from '../modals/confirm-dialog';
import { reinstallSentence, runtimeSizeSentence, type RuntimeProfile } from './venv-runtime';

export function VenvRebuildDialog({
  open,
  wantedProfile,
  installed,
  onConfirm,
  onClose,
}: {
  open: boolean;
  wantedProfile: RuntimeProfile | undefined;
  /** Names of the installed optional engines, or null when unknown. */
  installed: string[] | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  if (!open) return null;
  const reinstall = reinstallSentence(installed, wantedProfile);
  return createPortal(
    <ConfirmDialog
      open
      title="Rebuild the voice engine runtime?"
      body={
        <div className="space-y-2">
          <p>
            This removes the runtime and downloads it again. {runtimeSizeSentence(wantedProfile)}
          </p>
          <p>Your models and voices are kept.</p>
          {reinstall && <p>{reinstall}</p>}
        </div>
      }
      confirmLabel="Rebuild runtime"
      variant="danger"
      onConfirm={onConfirm}
      onClose={onClose}
    />,
    document.body,
  );
}

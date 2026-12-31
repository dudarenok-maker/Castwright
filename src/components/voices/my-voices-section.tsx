/* fs-38 Wave 1, Task 14/15 — "My voices" section (design spec §1/§Q6).
   Book-independent library of deliberately-kept voices (designed / cloned /
   imported). Task 14 shipped the SHELL (empty state + a placeholder row);
   this task (15) swaps the placeholder for the real `VoiceLibraryCard` grid
   and wires both Create-voice entry points (empty state + header CTA) to
   `CreateLibraryVoiceModal`, each card's Edit action to
   `RedesignLibraryVoiceModal`, Assign to `AssignLibraryVoiceDialog`
   (#4948), and Delete to `DeleteLibraryVoiceDialog` (#6857). */

import { useCallback, useEffect, useState } from 'react';
import { useAppDispatch, useAppSelector } from '../../store';
import {
  fetchVoiceLibrary,
  selectMyVoices,
  type VoiceLibraryEntry,
} from '../../store/voice-library-slice';
import { VoiceLibraryCard } from './voice-library-card';
import { CreateLibraryVoiceModal } from '../../modals/create-library-voice';
import { RedesignLibraryVoiceModal } from '../../modals/redesign-library-voice';
import { CloneVoiceWizard } from '../../modals/clone-voice-wizard';
import { AssignLibraryVoiceDialog } from '../../modals/assign-library-voice';
import { DeleteLibraryVoiceDialog } from '../../modals/delete-library-voice';

export function MyVoicesSection() {
  const dispatch = useAppDispatch();
  const entries = useAppSelector(selectMyVoices);
  const [createOpen, setCreateOpen] = useState(false);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [editingEntry, setEditingEntry] = useState<VoiceLibraryEntry | null>(null);

  const [assigningEntry, setAssigningEntry] = useState<VoiceLibraryEntry | null>(null);
  const closeAssign = useCallback(() => setAssigningEntry(null), []);
  const [deletingEntry, setDeletingEntry] = useState<VoiceLibraryEntry | null>(null);
  const closeDelete = useCallback(() => setDeletingEntry(null), []);

  useEffect(() => {
    dispatch(fetchVoiceLibrary());
  }, [dispatch]);

  return (
    <>
      {/* Takes focus after a delete, when the card it came from is gone. */}
      <div data-testid="my-voices-section" tabIndex={-1} className="focus:outline-hidden">
        {entries.length === 0 ? (
          <div className="bg-white rounded-3xl border border-ink/10 shadow-card p-10 text-center">
            <p className="text-sm font-bold text-ink">No voices in your library yet</p>
            <p className="mt-2 text-xs text-ink/60 max-w-md mx-auto">
              Design a voice from a persona, clone your own, or import a sample — voices you
              deliberately keep here stay book-independent and ready to cast anywhere.
            </p>
            <button
              type="button"
              data-testid="my-voices-create-cta"
              onClick={() => setCreateOpen(true)}
              className="mt-5 inline-flex items-center gap-2 px-4 py-2 rounded-full bg-ink text-canvas text-sm font-semibold hover:bg-ink-soft transition-colors min-h-[44px] fine-pointer:min-h-0"
            >
              Create voice
            </button>
            <button
              type="button"
              data-testid="my-voices-clone-cta"
              onClick={() => setCloneOpen(true)}
              className="mt-3 inline-flex items-center gap-2 px-4 py-2 rounded-full border border-ink/15 bg-white text-sm font-semibold text-ink/80 hover:text-ink hover:border-ink/30 transition-colors min-h-[44px] fine-pointer:min-h-0"
            >
              Clone a voice
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-bold text-ink">My voices</h2>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="my-voices-create-cta"
                  onClick={() => setCreateOpen(true)}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-ink text-canvas text-sm font-semibold hover:bg-ink-soft transition-colors min-h-[44px] fine-pointer:min-h-0"
                >
                  Create voice
                </button>
                <button
                  type="button"
                  data-testid="my-voices-clone-cta"
                  onClick={() => setCloneOpen(true)}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-full border border-ink/15 bg-white text-sm font-semibold text-ink/80 hover:text-ink hover:border-ink/30 transition-colors min-h-[44px] fine-pointer:min-h-0"
                >
                  Clone a voice
                </button>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {entries.map((entry) => (
                <VoiceLibraryCard
                  key={entry.voiceUuid}
                  entry={entry}
                  onEdit={(e) => setEditingEntry(e)}
                  onAssign={(e) => setAssigningEntry(e)}
                  onDelete={(e) => setDeletingEntry(e)}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      {createOpen && <CreateLibraryVoiceModal onClose={() => setCreateOpen(false)} />}
      {cloneOpen && <CloneVoiceWizard onClose={() => setCloneOpen(false)} />}
      {editingEntry && (
        <RedesignLibraryVoiceModal entry={editingEntry} onClose={() => setEditingEntry(null)} />
      )}
      {assigningEntry && (
        <AssignLibraryVoiceDialog
          key={assigningEntry.voiceUuid}
          entry={assigningEntry}
          onClose={closeAssign}
        />
      )}
      {deletingEntry && (
        <DeleteLibraryVoiceDialog
          key={deletingEntry.voiceUuid}
          entry={deletingEntry}
          onClose={closeDelete}
        />
      )}
    </>
  );
}

/* Voices slice — mirrors the derived library returned by GET /api/voices
   plus the unmodified base-voice catalog from GET /api/voices/base.

   Voices are not stored independently of books: each one is a previously-cast
   character that the backend exposes by walking confirmed cast.json files.
   The slice just holds the latest snapshot for the views to read. */

import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { BaseVoice, TtsEngine, Voice, VoiceLibraryResponse } from '../lib/types';

/* A single engine's overrideTtsVoices slot, straight off the generated
   schema — includes `libraryUuid`/`provenance`, which `BaseVoice` (the wire
   shape `setOverride` takes) has no room for. */
type OverrideSlot = NonNullable<Voice['overrideTtsVoices']>[string];

export interface VoicesState {
  loaded: boolean;
  voices: Voice[];
  /** Catalog of raw model voices each engine exposes, surfaced in the
      "Base voices" tab and the Profile Drawer override picker. Loaded
      lazily when the Voices view mounts. */
  baseVoices: BaseVoice[];
  baseVoicesLoaded: boolean;
  /** Pin requests a hydrate must not revert (#5269), keyed by the same
      `familyKey ?? id` string `setPinned` takes. `settledAt` absent means the
      `PUT` is still unacknowledged; present means it settled at that stamp and
      the entry awaits confirmation by a later hydrate. */
  pendingPins: Record<string, { pinned: boolean; seq: number; settledAt?: number }>;
}

const initialState: VoicesState = {
  loaded: false,
  voices: [],
  baseVoices: [],
  baseVoicesLoaded: false,
  pendingPins: {},
};

export const voicesSlice = createSlice({
  name: 'voices',
  initialState,
  reducers: {
    /* `issuedAt` is the stamp taken when this GET was issued; `pendingPins`
       entries it may predate are overlaid on the payload (#5269). */
    hydrate: {
      reducer: (
        s,
        a: PayloadAction<VoiceLibraryResponse, string, { issuedAt: number | undefined }>,
      ) => {
        s.loaded = true;
        s.voices = a.payload.voices;
        /* No stamp means a request issued "now", i.e. after everything. */
        const issuedAt = a.meta.issuedAt ?? Infinity;
        for (const [key, entry] of Object.entries(s.pendingPins)) {
          if (entry.settledAt !== undefined && entry.settledAt < issuedAt) {
            delete s.pendingPins[key];
            continue;
          }
          const v = s.voices.find((v) => (v.familyKey ?? v.id) === key);
          if (v) v.pinned = entry.pinned || undefined;
        }
      },
      prepare: (res: VoiceLibraryResponse, issuedAt?: number) => ({
        payload: res,
        meta: { issuedAt },
      }),
    },
    /* Optimistic pin toggle. PUT /api/voices/:id/pin fires from the
       `setVoicePinned` thunk (voices-thunks.ts), which the view dispatches.
       A hydrate never reverts the pin while that PUT is unacknowledged, nor
       after it settles if the hydrate's GET was issued before the settle
       (`pendingPins` + stamps); a hydrate whose GET was issued after the
       settle is authoritative and clears the entry (#5269).
       `voiceId` here is actually the voice's `familyKey` (falling back to
       `id` for an older/local fixture with no familyKey) — matching by the
       bare `id` alone would flip the pin on the wrong voice whenever two
       unrelated books share a voiceId-less character's id (narrator,
       unknown-male, unknown-female). */
    setPinned: (s, a: PayloadAction<{ voiceId: string; pinned: boolean }>) => {
      const v = s.voices.find((v) => (v.familyKey ?? v.id) === a.payload.voiceId);
      if (v) v.pinned = a.payload.pinned || undefined;
    },
    /* Records a pin request. A newer request for the same voice replaces the
       older one. The caller still dispatches `setPinned` for the flip. */
    pinPending: (s, a: PayloadAction<{ voiceId: string; pinned: boolean; seq: number }>) => {
      s.pendingPins[a.payload.voiceId] = { pinned: a.payload.pinned, seq: a.payload.seq };
    },
    /* The PUT settled. The entry is KEPT, stamped, until a hydrate issued
       after this settle confirms it; an older request's settle is ignored. */
    pinSettled: (s, a: PayloadAction<{ voiceId: string; seq: number; stamp: number }>) => {
      const entry = s.pendingPins[a.payload.voiceId];
      if (entry?.seq === a.payload.seq) entry.settledAt = a.payload.stamp;
    },
    /* The PUT failed: the server's unchanged value is the truth again. */
    pinDropped: (s, a: PayloadAction<{ voiceId: string; seq: number }>) => {
      if (s.pendingPins[a.payload.voiceId]?.seq === a.payload.seq) {
        delete s.pendingPins[a.payload.voiceId];
      }
    },
    /* The newest request failed: put back the entry it replaced, if any, so an
       older request's pin stays protected. Only the latest request's entry
       is replaced; `entry` undefined drops it, as `pinDropped` does. */
    pinRestored: (
      s,
      a: PayloadAction<{
        voiceId: string;
        seq: number;
        entry: VoicesState['pendingPins'][string] | undefined;
      }>,
    ) => {
      if (s.pendingPins[a.payload.voiceId]?.seq !== a.payload.seq) return;
      if (a.payload.entry) s.pendingPins[a.payload.voiceId] = a.payload.entry;
      else delete s.pendingPins[a.payload.voiceId];
    },
    /* Optimistic "Sampled" flip. Fired after a successful 12s audition synth
       so the Qwen Status pill advances Designed → Sampled immediately — the
       library only re-hydrates on book/stage/engine/genProgress change, none
       of which a sample triggers. The next GET /api/voices confirms it from
       the on-disk sample cache. */
    markSampled: (s, a: PayloadAction<{ voiceId: string }>) => {
      const v = s.voices.find((v) => v.id === a.payload.voiceId);
      if (v) v.sampled = true;
    },
    /* Optimistic override write. The matching PUT /api/voices/:id/override
       fires from the view; we leave the `ttsVoice` field untouched here
       because the engine-aware resolution lives server-side — the next
       hydrate refreshes ttsVoice with whatever picker output reflects the
       current engine. The local state is enough for the UI to flip the
       "Manual" / "Auto" badge instantly.

       Payload semantics mirror the server route:
       - `override = { engine, name }` → set `overrideTtsVoices[engine] = {name}`,
         leaving other engine slots untouched.
       - `override = null` → clear EVERY engine slot. (Per-slot clearing
         isn't surfaced yet; if a UI needs it later, add a separate
         action with an explicit `engine` field.) */
    setOverride: (s, a: PayloadAction<{ voiceId: string; override: BaseVoice | null }>) => {
      const v = s.voices.find((v) => v.id === a.payload.voiceId);
      if (!v) return;
      const override = a.payload.override;
      if (override === null) {
        v.overrideTtsVoices = null;
        v.overrideTtsVoice = null;
        return;
      }
      const map = { ...(v.overrideTtsVoices ?? {}) };
      /* fs-38 Wave 3c Task 4 — spread the existing slot (mirrors the server's
         applyOverrideToCastFiles, voices.ts:857-874) so setting a new name
         doesn't drop the slot's other fields — notably libraryUuid/
         provenance, which identify a consented clone. But the server only
         PRESERVES those markers when the existing slot's provenance is
         already 'cloned' (its hasClonedProvenance fail-safe read); for any
         other existing provenance (designed/imported/none) it deletes both
         so an explicit pick doesn't keep resolving to the old clone/design.
         Mirror that conditional delete here, or a catalogue pick over a
         designed slot leaves the client resolving/sampling the stale
         library voice while the server renders the user's actual pick. */
      const existingSlot = map[override.engine];
      const nextSlot: OverrideSlot = { ...(existingSlot ?? {}), name: override.name };
      if (existingSlot?.provenance !== 'cloned') {
        delete nextSlot.libraryUuid;
        delete nextSlot.provenance;
      }
      map[override.engine] = nextSlot;
      v.overrideTtsVoices = map;
      /* Project the active engine's slot back into the legacy field
         so legacy badge/UI code keeps working until it's migrated to
         read overrideTtsVoices directly. The Voice the UI is editing
         is normally for the active synth engine, so this is right
         99% of the time. */
      v.overrideTtsVoice = override;
    },
    /* fs-38 Wave 3c Task 26 carry-forward — restores a single engine's slot
       verbatim after a rejected optimistic write. The profile drawer's 409
       revert used to route through `setOverride` with just `{engine, name}`;
       after an optimistic full clear (`setOverride(null)`, which nulls the
       WHOLE map) that reconstructed the slot from an empty map, dropping
       `libraryUuid`/`provenance` and de-marking a consented clone. This
       writes the caller's exact prior slot back, marker included. */
    restoreOverride: (
      s,
      a: PayloadAction<{ voiceId: string; engine: TtsEngine; slot: OverrideSlot }>,
    ) => {
      const v = s.voices.find((v) => v.id === a.payload.voiceId);
      if (!v) return;
      const map = { ...(v.overrideTtsVoices ?? {}) };
      map[a.payload.engine] = a.payload.slot;
      v.overrideTtsVoices = map;
      /* fs-38 Wave 3c Task 26 fix round 1 [F4] — deliberately does NOT also
         restore the legacy singular `overrideTtsVoice` field the old
         setOverride-based revert used to touch. Every current reader treats
         it as a fallback used only when the plural map's own slot is
         absent, and this always restores the map slot — so leaving the
         legacy field alone is behaviourally inert, not a gap. */
    },
    hydrateBaseVoices: (s, a: PayloadAction<BaseVoice[]>) => {
      s.baseVoicesLoaded = true;
      s.baseVoices = a.payload;
    },
  },
});

export const voicesActions = voicesSlice.actions;

/* fs-2 / fs-32c — shared cross-language designed-voice re-check. Pins the
   clearing contract used by BOTH the generate path and the fs-26 splice
   re-record path: a reused designed Qwen voice whose baked manifest language ≠
   the book's is cleared (so the forbidKokoroFallback gate blocks it as
   undesigned); a matching-language voice is left intact. */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CastCharacter } from './synthesise-chapter.js';

let workspaceRoot: string;
let qwenVoicesDir: string;
let markLinkedCloneSlots: typeof import('./mark-linked-clone-slots.js').markLinkedCloneSlots;
let clearMismatchedDesignedVoices: typeof import('./verify-designed-voice-language.js').clearMismatchedDesignedVoices;

/* paths.ts captures WORKSPACE_DIR at module-load, and the module is cached for
   the whole file — so set the workspace ONCE before importing the helper and
   share the same qwen-voices dir across cases (unique voice names per case). */
beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-voice-lang-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  qwenVoicesDir = join(workspaceRoot, 'voices', 'qwen');
  mkdirSync(qwenVoicesDir, { recursive: true });
  ({ clearMismatchedDesignedVoices } = await import('./verify-designed-voice-language.js'));
  ({ markLinkedCloneSlots } = await import('./mark-linked-clone-slots.js'));
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function writeManifest(name: string, language: string): void {
  writeFileSync(join(qwenVoicesDir, `${name}.json`), JSON.stringify({ language }));
}

function char(id: string, designedName?: string, voiceUuid?: string): CastCharacter {
  return {
    id,
    name: id,
    ttsEngine: 'qwen',
    ...(voiceUuid !== undefined ? { voiceUuid } : {}),
    overrideTtsVoices: designedName ? { qwen: { name: designedName } } : {},
  };
}

describe('clearMismatchedDesignedVoices', () => {
  it('clears a designed Qwen voice whose manifest language ≠ the book language', async () => {
    /* Character id 'hero-mismatch' → storage key 'qwen-hero-mismatch'. */
    writeManifest('qwen-hero-mismatch', 'English'); // designed under an English book
    const cast = [char('hero-mismatch', 'Wren')];

    await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');

    expect(cast[0].overrideTtsVoices?.qwen).toBeUndefined();
  });

  it('keeps a designed voice whose manifest language matches', async () => {
    /* Character id 'hero-match' → storage key 'qwen-hero-match'. */
    writeManifest('qwen-hero-match', 'Russian');
    const cast = [char('hero-match', 'Remy')];

    await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');

    expect(cast[0].overrideTtsVoices?.qwen?.name).toBe('Remy');
  });

  it('clears when the manifest file is missing entirely', async () => {
    /* No manifest written for 'hero-missing' → missing → cleared. */
    const cast = [char('hero-missing', 'no-such-voice')];

    await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');

    expect(cast[0].overrideTtsVoices?.qwen).toBeUndefined();
  });

  it('leaves undesigned characters untouched', async () => {
    const cast = [char('narrator')]; // no qwen override
    await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');
    expect(cast[0].overrideTtsVoices?.qwen).toBeUndefined();
  });

  /* srv-43 regression: the manifest lives at qwen-<uuid>.json, not qwen-<name>.json */
  it('srv-43: uuid-backed voice with matching-language manifest at qwen-<uuid>.json is NOT cleared', async () => {
    const uuid = 'abc123xyz';
    /* Manifest on disk is keyed by uuid (qwen-<uuid>.json), NOT by the human name. */
    writeManifest(`qwen-${uuid}`, 'Russian');
    /* The character has both a voiceUuid AND a qwen.name (human label). */
    const cast = [char('hero', 'wren', uuid)];

    await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');

    expect(cast[0].overrideTtsVoices?.qwen?.name).toBe('wren');
  });

  it('srv-43: discarded-preview character (voiceUuid, no qwen override) is skipped', async () => {
    /* A character that carries voiceUuid but never had an override committed —
       the guard (`if (!designedName) continue`) must skip it without error. */
    const cast = [char('hero', undefined /* no name */, 'orphan-uuid')];

    await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');

    /* No crash, and the non-existent qwen slot remains absent. */
    expect(cast[0].overrideTtsVoices?.qwen).toBeUndefined();
  });

  /* seam-4b — the function returns the cleared characters so call sites can
     emit a user-facing warning SSE tick. */
  it('returns the characters whose mismatched voices were cleared', async () => {
    /* Character id 'ivan-return' → storage key 'qwen-ivan-return'. */
    writeManifest('qwen-ivan-return', 'English'); // designed under an English book
    const cast = [char('ivan-return', 'Ivan')];

    const cleared = await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');

    expect(cleared).toEqual([{ id: 'ivan-return', name: 'ivan-return', designedLanguage: 'English' }]);
    expect(cast[0].overrideTtsVoices?.qwen).toBeUndefined(); // still cleared in place
  });

  it('returns [] when every designed voice matches the book language', async () => {
    /* Character id 'ivan-match-return' → storage key 'qwen-ivan-match-return'. */
    writeManifest('qwen-ivan-match-return', 'Russian');
    const cast = [char('ivan-match-return', 'Ivan')];

    const cleared = await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');

    expect(cleared).toEqual([]);
    expect(cast[0].overrideTtsVoices?.qwen?.name).toBe('Ivan'); // voice untouched
  });

  it('returns "unknown" as designedLanguage when the manifest file is missing', async () => {
    /* No manifest written for 'ivan-missing-return' → missing → cleared with unknown. */
    const cast = [char('ivan-missing-return', 'no-such-voice')];

    const cleared = await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');

    expect(cleared).toEqual([
      { id: 'ivan-missing-return', name: 'ivan-missing-return', designedLanguage: 'unknown' },
    ]);
  });

  /* fs-38 Wave 3c [ADV-C1] — a CLONED voice's language is the speaker's own,
     not a baked design language, and its manifest lives under
     qwen-<libraryUuid>, which qwenStorageKey() never produces (it has no
     voiceUuid to key off). Before the fix this loop had no provenance check,
     so the manifest read always missed and the clone marker was deleted on
     every non-English book — silently routing the character to a stock
     catalog voice downstream (applyQwenFallback + fs-60's Qwen->Coqui
     branch). A cloned slot must survive untouched, with no manifest on disk
     and no voiceUuid set on the character (the assign route never sets it). */
  it('fs-38 Wave 3c: a cloned Qwen voice slot is never language-cleared, even with no manifest on disk', async () => {
    const cast: CastCharacter[] = [
      {
        id: 'hero-cloned',
        name: 'hero-cloned',
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'Real Person', provenance: 'cloned', libraryUuid: 'library-uuid-1' },
        },
      },
    ];

    const cleared = await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');

    expect(cast[0].overrideTtsVoices?.qwen?.name).toBe('Real Person');
    expect(cast[0].overrideTtsVoices?.qwen?.provenance).toBe('cloned');
    expect(cleared).toEqual([]);
  });

  /* #5766 — a library-assigned slot's voice lives at qwen-<libraryUuid>, not
     under the character's own key. The pass must read THAT manifest. */
  describe('#5766 library-assigned slot manifest key', () => {
    const slotCast = (uuid: string): CastCharacter[] => [
      {
        id: `lib-${uuid}`,
        name: `lib-${uuid}`,
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { provenance: 'designed', name: `qwen-${uuid}`, libraryUuid: uuid } },
      },
    ];

    it('a designed library voice with a matching manifest at qwen-<libraryUuid> is NOT cleared', async () => {
      writeManifest('qwen-libru1', 'Russian');
      const cast = slotCast('libru1');
      const cleared = await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');
      expect(cast[0].overrideTtsVoices?.qwen).toBeDefined();
      expect(cleared).toEqual([]);
    });

    it('a designed library voice whose qwen-<libraryUuid> manifest is English IS cleared', async () => {
      writeManifest('qwen-libEn1', 'English');
      const cast = slotCast('libEn1');
      const cleared = await clearMismatchedDesignedVoices(cast, 'Russian', 'ru');
      expect(cast[0].overrideTtsVoices?.qwen).toBeUndefined();
      expect(cleared).toEqual([{ id: 'lib-libEn1', name: 'lib-libEn1', designedLanguage: 'English' }]);
    });
  });
});

describe('markLinkedCloneSlots', () => {
  const slot = (provenance: 'designed' | 'cloned', uuid = 'u1'): CastCharacter[] => [
    { id: 'a', name: 'a', overrideTtsVoices: { qwen: { name: 'n', provenance, libraryUuid: uuid } } },
  ];
  const entryOf = (provenance: string) => (async () => ({ provenance })) as never;

  it('relabels a designed slot whose entry is cloned', async () => {
    const cast = slot('designed');
    await markLinkedCloneSlots(cast, entryOf('cloned'));
    expect(cast[0].overrideTtsVoices?.qwen?.provenance).toBe('cloned');
  });

  it('leaves a designed slot whose entry is designed', async () => {
    const cast = slot('designed');
    await markLinkedCloneSlots(cast, entryOf('designed'));
    expect(cast[0].overrideTtsVoices?.qwen?.provenance).toBe('designed');
  });

  it('leaves the slot when the entry is missing or unreadable', async () => {
    const cast = slot('designed');
    await markLinkedCloneSlots(cast, async () => null);
    await markLinkedCloneSlots(cast, async () => {
      throw new Error('nope');
    });
    expect(cast[0].overrideTtsVoices?.qwen?.provenance).toBe('designed');
  });
});

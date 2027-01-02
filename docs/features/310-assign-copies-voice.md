---
status: active
issue: 6243
shipped: null
owner: null
---

# Assign copies the voice

> Status: active
> Key files: `server/src/workspace/borrowed-voice-link.ts` (new), `server/src/routes/cast-copy-voice.ts` (new), `server/src/tts/resolve-voice-for-copy.ts` (new), `server/src/routes/qwen-voice.ts`, `server/src/routes/voices.ts`, `src/lib/voice-status.ts`, `src/store/copy-voice-flow.ts` (new), `src/views/cast.tsx`, `src/modals/profile-drawer.tsx`
> URL surface: `#/books/<id>/cast`
> OpenAPI ops: `POST /api/books/{bookId}/cast/{characterId}/copy-voice` (new), `GET /api/voices` (new optional field)

Issue [#6243](https://github.com/dudarenok-maker/Castwright/issues/6243). Behaviour table, answers and limits: [spec](../superpowers/specs/2026-12-25-assign-copies-voice-design.md). Read it first.

## Benefit / Rationale

- **User:** Assign gives a voice that renders, the pill tells the truth, and designing a voice no longer changes another character's.
- **Technical:** one locked route replaces a browser write that could not work.
- **Architectural:** a voice card names the character that owns its voice.

## Architectural impact

- **New seams:** `borrowed-voice-link.ts`, `Voice.voiceOwner`, `mintVoiceCopy`, `resolveVoiceForCopy`, the route, `copyVoiceFlow`, `mirrorCopiedVoice`.
- **Preserved:** lock order `book-op`, then `cast`; no nested `withBookOps`; path-free errors.
- **Migration:** none. An old Assign row is repaired when it is designed or assigned again.

## Invariants to preserve

1. No action on one character changes, clears or moves another character's voice through a borrowed link: not a design, a Save, a preset pick, a variant, a uuid or a series rebaseline.
2. A cloned voice, or a row linked to one, is never copied. A check that cannot finish refuses.
3. The source's files and row never change. A refused request leaves no new file, no `voices/separated` record and no changed row.
4. The browser never saves the copied fields. `mirrorCopiedVoice` has no persist rule.
5. The pill says "Needs voice" only for a row the render would find no Qwen voice for.

## Tasks

One commit each, in order; each stays green alone. Work in the branch's worktree. After each task run the named tests, `npm run typecheck` and `npx eslint` on the changed files. Check each mutation: make it, see the named test fail, undo it. The server code of Tasks 1, 2, 4, 5 and 6 and the pill of Task 3 were run as prototypes against the tests listed. Types were not checked, and imports are left out below.

### Task 1 - `fix(server): drop a borrowed voice link before a design (#6243)`

New `server/src/workspace/borrowed-voice-link.ts`:

```ts
/* #6243: a voice link that an old "Assign" left on a row. It names another character's voice but
   holds no voice, and a design of the row would write to that character's voice through it. */

// BorrowableRow: id, voiceId, voiceUuid, voiceState, matchedFrom, matchFactors, overrideTtsVoices.qwen { name, libraryUuid },
// overrideTtsVoice { engine, name }; all but id optional
/* The singular overrideTtsVoice is the old format; the render still counts it (voice-mapping.ts). */
const hasSlot = (r: BorrowableRow): boolean =>
  !!(r.overrideTtsVoices?.qwen?.name || r.overrideTtsVoices?.qwen?.libraryUuid ||
    (r.overrideTtsVoice?.engine === 'qwen' && r.overrideTtsVoice.name));

/** Does this row carry a link it only borrowed? Never true for a link that names a book. */
export function borrowsVoiceLink(row: BorrowableRow, rows: BorrowableRow[]): boolean {
  if (row.matchedFrom?.bookId) return false;
  if (row.matchedFrom) return true;
  if (!row.voiceId || row.voiceId === row.id) return false;
  return rows.some(
    (o) =>
      o.id !== row.id &&
      (o.id === row.voiceId || (o.voiceId === row.voiceId && (!!o.matchedFrom?.bookId || (hasSlot(o) && !hasSlot(row))))),
  );
}

/** The row without its link. The caller has checked `borrowsVoiceLink`. */
export function withoutVoiceLink<T extends BorrowableRow>(row: T): T {
  const next = { ...row };
  delete next.voiceId;
  delete next.matchedFrom;
  delete next.matchFactors;
  if (next.voiceState === 'reused') next.voiceState = 'generated';
  return next;
}

/** Read the row a design is about to start from, dropping a borrowed link from cast.json first.
    A row with no Qwen slot loses its `voiceUuid` too: an older design can have stamped the
    source's uuid on it. A slot without a uuid renders from the file under `voiceId`, so that
    row is left as it is. */
export async function readRowForDesign<T extends BorrowableRow>(bookDir: string, characterId: string): Promise<T | undefined> {
  const read = async () => {
    const cast = await readJson<{ characters?: T[] }>(castJsonPath(bookDir));
    const row = cast?.characters?.find((c) => c.id === characterId);
    const repair = !!row && borrowsVoiceLink(row, cast!.characters!) && (!hasSlot(row) || !!row.voiceUuid);
    return { cast, row, repair };
  };
  const peek = await read();
  if (!peek.repair) return peek.row;
  return withCastLock(bookDir, async () => {
    const { cast, row, repair } = await read();
    if (!cast?.characters || !row || !repair) return row;
    const next = withoutVoiceLink(row);
    if (!hasSlot(row)) delete next.voiceUuid;
    cast.characters[cast.characters.indexOf(row)] = next;
    await writeJsonAtomic(castJsonPath(bookDir), cast);
    return next;
  });
}
```

Use it in place of the read of the row, so that everything after it (clone checks, sample scope, uuid step, `matchKey`) works on the repaired row:

- `server/src/routes/cast-design.ts`, the re-read at the top of the task loop: `const character = await readRowForDesign<CastCharacter>(job.bookDir, characterId);` This read is above the per-character `try`, and it can now wait for a lock. Catch a throw of this call right there, report the character as `character_failed` with the sentence the per-character catch uses (`itemFailureReason(e, requestFailureMessageFs(...))`), and `continue`: one busy row must not end the run.
- `server/src/routes/single-design.ts`, the read in the stream handler, before the clone check: the same with `bookDir`.
- `server/src/routes/qwen-voice.ts`, `POST /:bookId/cast/:characterId/design-voice`: keep the "no cast" check, then the same.

In `mintBookVoiceUuid`, first line of the loop that stamps the rows: `if (freshCast.characters[i].voiceUuid) continue;`

**Goes red:** nothing. `cast-design*`, `single-design*`, `qwen-voice*` and `voice-uuid*` stayed green (632 tests). `cast-lock.guard` was not run with the new file.

**New tests**, `server/src/routes/borrowed-link-design.test.ts`, with the setup of `cast-design.declined-first-design.test.ts`. Bob and Cal have `voiceId: 'narrator'` and no slot. Design Bob. The narrator's row and file and Cal's row are unchanged; Bob has no `voiceId` or `matchedFrom`, and his own uuid, slot and file. Run it for the full-cast job, the single design and the JSON route; standalone and series; narrator with and without a `voiceUuid`; narrator in the same book, and in another book of the series (Bob then has a title-only `matchedFrom`). Also:

- Bob without a slot but stamped with the narrator's uuid: the narrator's file is unchanged, and Bob gets a new uuid
- Bob with his own slot and uuid, narrator without a voice: Bob keeps his uuid, and the narrator's row is unchanged
- a row with a full `matchedFrom`, and a row whose `voiceId` is its own id: `readRowForDesign` changes nothing
- the narrator is designed while Cal, linked by `voiceId`, has his own uuid: Cal keeps it
- Bob holds only an old-format `overrideTtsVoice` for Qwen, a uuid and a borrowed link: he keeps the uuid
- full-cast job: a lock timeout in the read of the first row fails that row without a path in the reason, and the second row is still designed

**Mutations:** remove the catch in the full-cast job: the lock-timeout test fails. Put back the old read at one call site: the tests of that entry point fail. Remove the `continue`: the last test fails. Remove `if (!hasSlot(row)) delete next.voiceUuid;`: the stamped-Bob test fails. Remove `if (row.matchedFrom?.bookId) return false;`: the full-link test fails.

### Task 2 - `feat(server,openapi): name the character that owns a card's voice (#6243)`

In `aggregateVoices` (`server/src/routes/voices.ts`). Add `voiceOwner?: { bookId: string; characterId: string; character: string }` to `DerivedVoice`, and `ownerRank: number` to the internal type of `acc` only. In the character loop, before `const existing`:

```ts
const qwenSlot = overrideMap?.qwen;
const voiceOwner = qwenSlot?.name || qwenSlot?.libraryUuid
  ? { bookId: state.bookId, characterId: c.id, character: c.name ?? c.id } : undefined;
/* A row that only borrowed the card's voiceId (an old Assign) owns it last. */
const ownerRank = !voiceOwner ? -1 : borrowsVoiceLink(rawC, cast.characters) ? 0 : 1;
```

Put both on a new card. In the `if (existing)` branch, before `continue`: `if (ownerRank > existing.ownerRank) { existing.voiceOwner = voiceOwner; existing.ownerRank = ownerRank; }`. Strip `ownerRank` where `books` is stripped. The "promote to current" lines must not touch the owner. In `openapi.yaml` add `voiceOwner` to `Voice` (object, all three required; the field itself optional), run `npm run openapi:types`, commit `src/lib/api-types.ts`.

**Goes red:** nothing (`voices*`, 148 tests). **New tests**, `voices.test.ts`, one card each, borrower scanned first: a borrower without a slot; a borrower with its own slot, in another book; the same in the owner's book; a borrower with a slot against a row with a full link. The owner is never the borrower. No Qwen slot: no `voiceOwner`. With `engine=kokoro` it is still there. `ownerRank` is not in the answer. **Mutations:** remove the `existing` line: the first four fail. Replace `0 : 1` with `1 : 1`: the tests with a slot fail.

### Task 3 - `fix(frontend): show Needs voice when the render finds no voice (#6243)`

In `src/lib/voice-status.ts`:

```ts
const hasOwnDesign = (c: Character): boolean =>
  !!(c.overrideTtsVoices?.qwen?.name || c.overrideTtsVoices?.qwen?.libraryUuid);

/** A full link to a designed voice. A bare voiceId is not one, and the card's ttsVoice comes from the first row scanned. */
function followsDesignedVoice(c: Character, voice: Voice | undefined): boolean {
  const card = voice?.overrideTtsVoices?.qwen;
  return !!c.matchedFrom?.bookId && !!c.matchedFrom.characterId && 
    !!(voice?.voiceOwner || card?.name || card?.libraryUuid) && card?.provenance !== 'cloned'; // the render follows no link to a clone
}

export const hasDesignedVoice = (c: Character, voice: Voice | undefined): boolean =>
  hasOwnDesign(c) || followsDesignedVoice(c, voice);

/** The render gives a linked row with no engine of its own the engine of its source, on a preset project too. */
export const rendersInQwen = (c: Character, voice: Voice | undefined, effectiveEngine: TtsEngine): boolean =>
  effectiveEngine === 'qwen' || (!c.ttsEngine && !hasOwnDesign(c) && followsDesignedVoice(c, voice));
```

- `resolveLifecyclePill`: the condition of the Qwen branch is `rendersInQwen(c, voice, effectiveEngine)`; `hasVoice` is `hasDesignedVoice(c, voice)`. Delete `linkedViaVoiceId` and correct the comments, the one at the top of the file too.
- `src/views/cast.tsx`: use `rendersInQwen` in all four places that repeat the old test, so chips and rows agree: `statusFilterKeys` (`isQwen`), `isQwenForVariants`, the `isQwen` of the "Needs variants" count, and the `isQwen` of the row's variant strip.
- `resolveDisplayTtsVoice` in `src/lib/tts-voice-mapping.ts`, first line: `if (voice?.ttsVoice?.provider === 'qwen' && !hasDesignedVoice(c, voice)) return resolveTtsVoiceForCharacter(c, c.ttsEngine ?? projectEngine);`

**Goes red** (8, found by running the 23 test files around these functions). In all but the last, give the card `overrideTtsVoices: { qwen: { name: <its ttsVoice name> } }`:

- `src/components/layout.test.tsx`: "pins the tier onto exactly the characters the shared selector marks as designed" and "plan 291 I1: a pin made while the cast is read-only mirrors the route result without a "wasn't saved" toast". Also give `linkedDesigned` a `matchedFrom` with `bookId` and `characterId`.
- `src/lib/resolve-display-tts-voice.test.ts`: "falls back to the matched qwen Voice for a reused row with no override". The same `matchedFrom`.
- `src/lib/voice-status.test.ts`: "treats a REUSED voice whose matched Voice is Qwen as a Qwen lifecycle even when the effective engine is a preset" and "coexists with the lifecycle pill".
- `src/modals/profile-drawer.test.tsx`: "shows the lifecycle pill and the Carried badge together".
- `src/views/cast.test.tsx`: "shows "Generated · Carried" together for a reused Qwen voice".
- `src/lib/voice-status.test.ts`: "reads "Needs voice" for a reused voice whose matched Qwen Voice has an EMPTY name". Change its engine to `QWEN`: on a preset project that row renders in the preset.

Also run `e2e/design-full-cast.spec.ts`, `e2e/cast-first-landing-and-voice-gate.spec.ts` and `e2e/voices-qwen-status.spec.ts`. They should stay green (no mock card carries a designed voice for a linked row), but nobody has run them.

**New tests.** `voice-status.test.ts`: an old Assign row (title-only `matchedFrom`), and a row with only the `voiceId`, are "Needs voice"; a full link is "Designed", also on a preset project; a full link to a card with an empty `ttsVoice.name` and a `voiceOwner` is "Designed"; a row pinned to Kokoro keeps its preset label; a full link to a card with a cloned slot is "Needs voice". `cast.test.tsx`: on a Qwen project a row pinned to a preset is not in the "Needs variants" count and shows no variant strip. `resolve-display-tts-voice.test.ts`: the old Assign row reads "No voice designed yet". `voice-readiness-selectors.test.ts`: the old Assign row is in the list, the pinned row is not. **Mutations:** drop the two `matchedFrom` checks, or `voice?.voiceOwner ||`, or `!c.ttsEngine &&`, or the `provenance` test: one named test fails each time.

### Task 4 - `refactor(server): add mintVoiceCopy (#6243)`

In `server/src/routes/qwen-voice.ts`, below `copyVariantFamilies`. Also export `withDeclineMark`, `dropStagedPreviews` and the type `MarkedCharacter`. Do not change `separateVoiceLocked`.

```ts
export class VoiceFilesMissingError extends Error {
  constructor() { super('the voice has no base file'); this.name = 'VoiceFilesMissingError'; }
}
export interface VoiceCopy { voiceUuid: string; key: string; emotions: string[]; undo: () => Promise<void> }

/** #6243: copy a voice's files onto a fresh key. `undo` is for a caller whose own write then fails. */
export async function mintVoiceCopy(sourceKey: string, withVariants: boolean): Promise<VoiceCopy> {
  const voiceUuid = nanoid();
  const key = `qwen-${voiceUuid}`;
  const before = savesOf(sourceKey);
  let files: string[] = [];
  const undo = async (): Promise<void> => { await removeFiles(files); await forgetSeparatedVoice(voiceUuid); };
  try {
    await recordSeparatedVoice(voiceUuid);
    files = await copyBaseFamily(sourceKey, key);
    if (withVariants) files = [...files, ...(await copyVariantFamilies(sourceKey, key))];
    const after = savesOf(sourceKey);
    if (before.active > 0 || after.active > 0 || after.begun !== before.begun) throw new RetryableForkError('That voice is being saved right now; try again.');
    if (!files.includes(qwenVoicePtPath(key))) throw new VoiceFilesMissingError();
  } catch (e) { await undo(); throw e; }
  return { voiceUuid, key, emotions: VARIANT_EMOTIONS.filter((e) => files.includes(qwenVoicePtPath(`${key}__${e}`))), undo };
}
```

**Goes red:** nothing expected. **New tests**, `server/src/routes/qwen-voice.mint-copy.test.ts`, on a temp workspace (setup of `cast-decline-voice-link.test.ts`): base and variant copied and the source byte-identical; no `.pt` throws and leaves nothing; a variant copy that fails with EBUSY leaves nothing. **Mutation:** delete the `VoiceFilesMissingError` line: the no-`.pt` test fails.

### Task 5 - `feat(server,openapi): add the copy-voice route (#6243)`

New `server/src/tts/resolve-voice-for-copy.ts`:

```ts
/* #6243: the voice a cast row renders with, for a route that is about to copy it. The render's resolver
   (hydrate-reused-voice.ts) answers null for "a clone", "could not be read" and "no voice" alike. */

export type VoiceForCopy<T> =
  | { kind: 'voice'; row: T }
  | { kind: 'cloned'; own: boolean } // own: on the row itself, not at the end of its link
  | { kind: 'unreadable' }
  | { kind: 'none' };

const MAX_HOPS = 8;

export async function resolveVoiceForCopy<T extends ReuseHydratable>(start: T): Promise<VoiceForCopy<T>> {
  let row = start;
  const seen = new Set<string>();
  for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
    const copy = structuredClone(row);
    let unreadable = false;
    await markLinkedCloneSlots([copy], undefined, { failClosed: true, onUnreadable: () => { unreadable = true; } });
    if (unreadable) return { kind: 'unreadable' };
    if (characterHasClonedSlot(copy)) return { kind: 'cloned', own: hop === 0 };
    const slot = row.overrideTtsVoices?.qwen;
    if (slot?.name || slot?.libraryUuid) return { kind: 'voice', row };

    const { bookId, characterId } = row.matchedFrom ?? {};
    if (!bookId || !characterId || seen.has(`${bookId}::${characterId}`)) return { kind: 'none' };
    seen.add(`${bookId}::${characterId}`);
    let rows: T[] | undefined;
    try {
      const located = await findBookByBookId(bookId);
      if (!located) return { kind: (await findStatelessBookDirByBookId(bookId)) ? 'unreadable' : 'none' };
      rows = (await readJson<{ characters?: T[] }>(castJsonPath(located.bookDir)))?.characters;
    } catch (e) {
      console.warn('[copy-voice] a linked book could not be read', e);
      return { kind: 'unreadable' };
    }
    const next = rows?.find((c) => c.id === characterId);
    if (!next) return { kind: 'none' };
    row = next;
  }
  return { kind: 'none' };
}
```

Old rows can hold their voice in the singular `overrideTtsVoice`. Export `normaliseCastCharacter` from `server/src/routes/voices.ts` (if that closes an import cycle, move it to its own file) and pass the source row, the target row and, in the resolver, each row read through a link through it. Without it such a target loses its voice without the question. It also removes the old field.

New `server/src/routes/cast-copy-voice.ts` exporting `castCopyVoiceRouter`; register it in `server/src/app.ts` on `/api/books`, after `castDeclineVoiceLinkRouter`. `refuse(status, error, code?)` returns `{ status, body }`. In this order:

1. Trim both ids; 400 if one is missing, or if source and target are the same character.
2. `withBookOps([bookId, sourceBookId], async (books) => { ... })`. `BOOK_GONE` is 404 "Book not found."
3. In it, `withCastLocks([...new Set([dir, sourceDir])], async () => { ... })`, written inside that callback. Read both `cast.json` files there (once for the same book); a read that throws is the 503. Find target and source, else 404.
4. Then the code below. Task 6 adds the lines marked T6; leave them out here.
5. `await dropStagedPreviews(qwenVariantBaseKey(target), [{ bookId, characterId }]);` and answer 200. The voice has landed: log a failure of this step, do not fail the request.
6. Outer `catch`: `VoiceFilesMissingError` is 409. Anything else: `console.error`, then 500 with `requestFailureMessageFs(e, e instanceof RetryableForkError ? e.message : "The voice wasn't assigned. Try again.")`.

```ts
const from = await resolveVoiceForCopy(src);
const own = await resolveVoiceForCopy(target);
if (from.kind === 'unreadable' || own.kind === 'unreadable') return refuse(503, sentence);
if (from.kind === 'cloned') return refuse(409, sentence, 'cloned_voice');
if (own.kind === 'cloned' && own.own) return refuse(409, sentence, 'target_cloned');
if (from.kind === 'none') return refuse(409, sentence, 'no_voice');
const source = from.row;
const sourceKey = qwenVariantBaseKey(source);

const linkedTo = target.matchedFrom?.bookId;
const borrowed = !linkedTo && (borrowsVoiceLink(target, cast.characters) || target.voiceId === (src.voiceId ?? src.id));
const sameVoice = own.kind === 'voice' && qwenVariantBaseKey(own.row) === sourceKey;
if (sameVoice && !borrowed) return { status: 200, body: { copied: false, character: target } };

const language = bookStateLanguageOrNull(targetBook.state); // T6
if (language && isNonEnglish(language) &&
  (await clearMismatchedDesignedVoices([structuredClone(source)], sidecarLanguageName(language), language)).length)
  return refuse(409, sentence, 'wrong_language'); // T6
const hasVoice = (own.kind === 'voice' && !sameVoice)
  || !!libraryVoiceForEngine(target, 'coqui'); // T6
if (hasVoice && b.replace !== true) return refuse(409, sentence, 'voice_exists');

const [current] = await dropStaleVariants([source]);
const wanted = Object.keys(current.overrideTtsVoices.qwen.variants ?? {});
const copy = await mintVoiceCopy(sourceKey, wanted.length > 0);
const emotions = copy.emotions.filter((e) => wanted.includes(e));
const base = linkedTo ? withDeclineMark(target, linkedTo, target.voiceUuid) : borrowed ? withoutVoiceLink(target) : target;
const next = { ...base, voiceUuid: copy.voiceUuid, ttsEngine: 'qwen', voiceState: target.voiceState === 'locked' ? 'locked' : 'tuned',
  voiceStyle: src.voiceStyle ?? source.voiceStyle,
  overrideTtsVoices: { ...target.overrideTtsVoices, qwen: { name: copy.key, ...(emotions.length ? { variants: Object.fromEntries(emotions.map((e) => [e, { name: `${copy.key}__${e}` }])) } : {}) } } };
if (!next.voiceStyle) delete next.voiceStyle;
delete next.matchFactors;
cast.characters[i] = next;
try { await writeJsonAtomic(castJsonPath(dir), cast); } catch (e) { await copy.undo(); throw e; }
```

The `normaliseCastCharacter` step and the logging in step 5 were not in the prototype. Keep the text of the `cast.json` write inside the `withCastLocks` callback, or `cast-lock.guard.test.ts` fails. Sentences (`<source>` and `<target>` are character names):

| Answer | Sentence |
|---|---|
| 400 | sourceBookId and sourceCharacterId are required. |
| 400 same | A character can't be given a copy of its own voice. |
| 404 target | That character isn't in this book any more. Reload the page and try again. |
| 404 source | That voice's character isn't in its book any more. Reload the page and try again. |
| 503 | Couldn't read this voice's details just now, so it wasn't assigned. Try again in a moment. |
| `cloned_voice` | This is a cloned voice, or a copy of one. Assign it from My voices instead. |
| `target_cloned` | `<target>` uses a cloned voice. Remove it in the character's profile first, then assign this one. |
| `no_voice` | `<source>` has no designed voice yet. Design one first, then assign it. |
| `wrong_language` | This voice was designed for another language, so it can't read this book. Design a voice for `<target>` instead. |
| `voice_exists` | `<target>` already has a designed voice. |
| `voice_files_missing` | `<source>`'s voice file is missing. Design the voice again, then assign it. |

`openapi.yaml`: the route, next to `decline-voice-link`, with its body, the 200 shape (`character` is `$ref: Character`) and the statuses from the spec. Regenerate the types.

**Goes red:** nothing expected. These source scans must stay green: `book-op-lock.guard`, `cast-lock.guard`, `book-dir-guard`, `raw-error-body.guard` (all in `server/src/workspace/`).

**New tests**, `server/src/routes/cast-copy-voice.test.ts`. Take the workspace setup and the `node:fs/promises` failure mock from `cast-decline-voice-link.scan-blind.test.ts`. Mount `voicesRouter` too. "Refused" means: the answer, no path in it, and no file, row or `voices/separated` record changed.

- T1 copies base and variant: new uuid, no `voiceId`, no `matchedFrom`, source files and row unchanged, `voices/separated/<uuid>` exists, and `GET /api/voices?engine=qwen` shows a card with the target's name
- T2 own voice: `voice_exists`, refused; with `replace: true` it is copied and the old `.pt` remains
- T3 the `cast.json` write fails: 500, refused. T4 a variant copy fails: the same. T5 no `.pt`: `voice_files_missing`
- T6 target with a full link: `matchedFrom` gone, `declinedVoiceFrom` names that book, `voiceId` kept
- T7 target with "Don't reuse" marks and a borrowed link: `voiceId` and `matchedFrom` gone, marks kept
- T8 same voice through a full link: `copied: false`. Any other row on the source's own slot and uuid: gets its own copy, no question
- T9 a stale source variant is not in the new row
- T10 source and target in the same book, target saved by an old Assign: `voiceId` gone
- T11 `cloned_voice`: a cloned source; a source linked to a clone; two links to a clone
- T12 the source has no `voiceStyle`: the target's old one is gone. T13 a source with no slot but a full link to a designed voice: that voice and its `voiceStyle` are copied
- T14 a target with only an old-format `overrideTtsVoice` for Qwen: `voice_exists`; a source with only that: copied

**Mutations:** remove `copy.undo()`: T3 fails. Remove `: borrowed ? withoutVoiceLink(target)`: T1, T7 and T10 fail. Remove `&& linkedTo`: T8 fails. Remove the `cloned_voice` line: T11 fails. In the resolver make the clone check `hop === 0 &&`: the linked cases of T11 fail. Replace `dropStaleVariants([source])` with `[source]`: T9 fails. Remove `normaliseCastCharacter`: T14 fails.

### Task 6 - `feat(server): refuse a copy the render or another job would lose (#6243)`

In the route: the lines marked T6; `if (await refuseUnreadRepairedBooks([sourceBookId], req, res)) return;` before `withBookOps`; and, first in its callback, `const busy = castIdentityBusyRefusal(bookId); if (busy) return { status: 409, body: busy };`. Add the route to the "Gated" list in the header of `server/src/workspace/repaired-book-gate.ts`.

**Goes red:** nothing expected. **New tests**, same file, all "refused" unless said:

- R1 a library copy of a cloned voice (slot `designed`, library entry `cloned`), direct and through a link: `cloned_voice`. Cloned target with `replace: true`: `target_cloned`. A target only linked to a clone: copied
- R2 503: the library entry is damaged while its `.pt` exists; the linked book's `cast.json`, and its `state.json`, is damaged, for the source and for the target; the source book's own `cast.json` is damaged
- R3 book in Russian, voice recorded as English: `wrong_language`; recorded as Russian: copied. English book, voice recorded as Russian: copied
- R4 target with a designed Coqui library voice: `voice_exists`; with `replace` copied, and the Coqui slot stays
- R5 `runBookJob(bookId, 'analysis', ...)` open: `book_busy`
- R6 in `server/src/workspace/repaired-book-gate-body-sweep.test.ts` (mount the router there): a repaired source book gives `book_repaired_reload` without the epoch, and copies with it

**Mutations:** in the resolver remove the `unreadable` line, or answer `none` for a book without readable state: R2 fails. Remove `|| own.kind === 'unreadable'`, `&& own.own`, the language block, the `libraryVoiceForEngine` test, the busy line or the gate line: the named test fails each time.

### Task 7 - `feat(frontend,mocks): add the copy voice call and flow (#6243)`

`src/lib/api.ts`: real and mock, in both maps, next to `declineVoiceLink`.

```ts
export interface CopyVoiceArgs { bookId: string; characterId: string; sourceBookId: string; sourceCharacterId: string; replace?: boolean }
export interface CopyVoiceResponse { copied: boolean; character: Character }
copyVoice(args: CopyVoiceArgs): Promise<CopyVoiceResponse>
```

The real one throws `Object.assign(new Error(detail || 'Check the server is running, then try again.'), { code })`, as `realAcceptMergeSuggestion` does; an unreachable server gives the same sentence. The mock finds the target in `MOCK_BOOK_STATES`. If that row has `overrideTtsVoices.qwen.name` and `replace` is not true, it throws with `code: 'voice_exists'`. Otherwise it returns the row with a new `voiceUuid`, `ttsEngine: 'qwen'`, `voiceState: 'tuned'`, that uuid's qwen slot, and no `voiceId` or `matchedFrom`, and stores a new state object (never mutate `initialCharacters`). In `src/mocks/voices.ts` give the `v_eliza` card `voiceOwner: { bookId: 'ns', characterId: 'eliza', character: 'Eliza Gray' }`.

`src/store/cast-slice.ts`: `mirrorCopiedVoice` with payload `{ characterId, row }`. It copies only these keys, and deletes a key the row lacks: `voiceUuid`, `voiceState`, `ttsEngine`, `overrideTtsVoices`, `voiceStyle`, `voiceId`, `matchedFrom`, `matchFactors`, `declinedVoiceFrom`, `declinedVoiceUuids`. Add **no** rule for it in `persistence-middleware.ts`.

New `src/store/copy-voice-flow.ts`. From `lib/api` import only `api` and types: many tests replace that module with only `api`.

```ts
export type CopyVoiceOutcome = 'done' | 'voice_exists' | 'failed';
export function copyVoiceFlow(args: { bookId: string; characterId: string; owner: NonNullable<Voice['voiceOwner']>; engine: TtsEngine; replace?: boolean }):
  (dispatch: AppDispatch, getState: () => RootState) => Promise<CopyVoiceOutcome>;
```

1. `flushBookPersistence(bookId)`, awaited as `flushQueuedSaves` in `src/views/restructure.tsx` does. If `failedSlices` includes `cast`: error toast "Couldn't save your latest cast changes, so the voice wasn't assigned. Try again.", return `failed`.
2. `api.copyVoice(...)`. On an error: `code === 'voice_exists'` returns `voice_exists` with no toast; `dispatch(handleCastIdentityBusy(bookId, err))` true returns `failed`; else an error toast with the message, `failed`.
3. If `!selectHoldsBook(getState(), bookId)` return `done` and write nothing.
4. Dispatch `mirrorCopiedVoice`. If `copied`, dispatch `uiActions.setStaleAudio` for `renderedChaptersForCharacter(characterId, getState().chapters?.chapters ?? [])` when it is not empty.
5. Refresh the cards: `const issuedAt = nextVoicesStamp()`, `api.getVoices({ currentBookId: bookId, engine })`, `voicesActions.hydrate(res, issuedAt)`, as `src/components/layout.tsx` near line 843 does. Before the dispatch check `stageBookId(getState()) === bookId` (`src/store/book-busy-slice.ts`): the cast slice can still hold a book the page has left, and the cards are for the book on the page. Only log a failure. Return `done`.

**Goes red:** nothing expected. **New tests.** `api-copy-voice.test.ts` (code and sentence kept; unreachable server). `cast-slice.test.ts` (the listed keys copied, absent ones deleted, `attributes` kept). `persistence-middleware.test.ts` (`cast/mirrorCopiedVoice` saves nothing). `copy-voice-flow.test.ts` (success; `voice_exists`; `book_busy`; failed flush never calls the route; another book loaded during the request; page left during the card refresh, cast slice unchanged; stale chapters marked). **Mutations:** remove step 3: the other-book test fails. Use `selectHoldsBook` in step 5: the page-left test fails. Keep absent keys in the reducer: the delete test fails.

### Task 8 - `fix(frontend): make Assign copy the voice (#6243)`

Changed by #6259: between preset voices, Assign now pins exactly the voice on the card, for that row only (`assignPresetFlow` in `src/store/assign-preset-flow.ts`, reached through `assignPreset`).

In `src/views/cast.tsx` replace `applyVoiceToCharacter` with `assignPreset` and add `assignVoice(charId: string, voice: Voice, replace = false)`. `handleDrop` and `handleTapAssignTarget` both call it, and still clear their mode at once. `toast` pushes an error toast; `target` is the row with id `charId`.

```ts
const effective = effectiveEngineFor(target);
if (effective !== 'qwen' && ttsEngine !== 'qwen') return assignPreset(charId, voice);
const cloned = [effective, ttsEngine].some((e) => voice.overrideTtsVoices?.[e]?.provenance === 'cloned');
if (cloned) return toast('This is a cloned voice, or a copy of one. Assign it from My voices instead.');
const owner = voice.voiceOwner;
if (!owner) {
  if (effective === 'qwen') return toast(`${voice.character} has no designed voice yet. Design one first, then assign it.`);
  return assignPreset(charId, voice);
}
if (!bookId || (owner.bookId === bookId && owner.characterId === charId)) return;
```

Then run `copyVoiceFlow` with `engine: ttsEngine`. If one is already running (a ref), push the info toast "Still assigning the last voice. Try again in a moment." and stop. On `voice_exists` open the existing `ConfirmDialog`; its confirm calls the flow again with `replace: true`.

- Title: `Replace <target>'s voice?` Buttons: `Replace voice`, `Keep current voice`
- Body: `<target> already has a designed voice. Assigning will replace it with a copy of <owner>'s voice, including any emotion variants. This can't be undone.`

**Existing tests.** The Assign tests in `cast.test.tsx` ("CastView wave-4 tap-to-assign" and the paused banner group), `cast.replay.test.tsx`, `src/test/a11y.test.tsx` and `e2e/cast-analysis-lock.spec.ts` use the Kokoro default, so they should stay green on the preset path. Nobody has run them with this change. Update the comment above the wave-4 group: it names `applyVoiceToCharacter`. The `vi.mock('../lib/api')` factory in `cast.test.tsx` lacks `copyVoice` and `getVoices`; add both. New tests also need the `loadedBook`, `voices` and `notifications` reducers in their store.

**New tests**, `cast.test.tsx`, Qwen project: tap and drag each call `copyVoice` with the owner's ids and never call `setCharacters`; `voice_exists` opens the dialog and confirming sends `replace: true`; Cancel sends nothing; a cloned card and a card with no owner toast and send nothing; a second Assign during the first shows the info toast and sends nothing; on Kokoro the card's voice is pinned, and a cloned card with no preset voice writes nothing (#6259). Add a row for this writer to `src/store/book-identity.harness.test.ts` (its header asks for one per writer). **Mutations:** remove the `cloned` line: the cloned test fails. Make `handleDrop` call `assignPreset`: the drag test fails.

### Task 9 - `fix(frontend): keep a borrowed voice out of the profile drawer's Save (#6243)`

`src/modals/profile-drawer.tsx` takes its starting voice from the matched card. For an old Assign row that is the other character's voice: with the engine on Qwen, Save writes that character's slot and `voiceUuid` to the row, and after a design it sends the series override under that character's id. Both undo Task 1.

- The two `useState` seeds, `designedVoiceId` and `stagedVoiceUuid`, and the `voice?.voiceUuid` fallbacks in the Save chain and in the sample request it mirrors: use the card's values only when `hasDesignedVoice(character, voice)`.
- Work out once, when the drawer opens (`useState` initialiser; the row changes while it is open), whether the row borrows its link: no `matchedFrom.bookId`, and either a `matchedFrom`, or no own Qwen slot and a `voiceId` that is not its own id.
- In Save, when it borrows and `qwenVoiceId` is set: `voiceIdForApi` is `character.id`, and `next` has `voiceId`, `matchedFrom` and `matchFactors` set to `undefined`, as the `hasConflict` branch does.

Rows with a full link, and rows with their own voice, behave as before.

One exception to the borrowing rule: a row that opened with its own slot and has no `voiceUuid` at Save renders from the file under `voiceId`, so Save keeps its link. The override still names the row's own id.

**Goes red:** nothing expected; run `src/modals/profile-drawer*.test.tsx`. If a test of a reused voice goes red because its fixture has only a title or a bare `voiceId`, give the fixture a `matchedFrom` with `bookId` and `characterId`, as in Task 3.

**New tests**, `profile-drawer.test.tsx`, a row on Qwen: an old Assign row with a title-only `matchedFrom`, and one with only a borrowed `voiceId`, saved without a design: no Qwen slot, no `voiceUuid`, no override call, and the drawer reads "No voice designed yet". Each of them designed, then saved: the override call has the row's own id, and the saved row has no `voiceId`. A row with a full link: slot, uuid and override call as before. **Mutations:** remove the `hasDesignedVoice` condition from a seed: a "without a design" test fails. Put back `voice?.id` in `voiceIdForApi`: the "designed" tests fail.

### Task 10 - `test(e2e): cover Assign copying a voice (#6243)`

- New `e2e/cast-assign-copies-voice.spec.ts`. Set the Qwen project engine with the `persist:ui` block from `e2e/cast-variant-design.spec.ts`, open `#/books/ns/cast`, pick a character with no Qwen voice. It reads "Needs voice". Tap **Assign** on Eliza's card, tap the row: it reads "Designed". Assign again: the dialog opens; **Keep current voice** closes it; repeat and choose **Replace voice**; the row stays "Designed". If `ns` does not open directly, reach it as that spec does and adjust the mock's owner ids.
- `e2e/design-full-cast.spec.ts`, a second test with an old Assign row: leave the project on Kokoro, write the old-style row for Marcus and Eliza's card into the store (Assign no longer makes one since #6259), switch the model to Qwen with the picker on the Voices page (no reload), go back to the cast. Marcus reads "Needs voice" and is counted by "Design full cast"; run "Base voices"; he reads "Designed", and so does Eliza.

Nobody has run either flow. **Mutation:** make the mock return the row unchanged: the first "Designed" check fails.

### Task 11 - `docs(docs): describe Assign copying a voice (#6243)`

- `docs/wiki/Reviewing-Cast-and-Assigning-Voices.md`, "Assigning a voice": a designed voice is copied, later changes stay separate, replacing asks first, cloned voices are assigned from My voices.
- `docs/release-notes-next.md` under Fixes, and the top section of `RELEASE_NOTES.md`. Say: characters you assigned a voice to earlier now read "Needs voice"; assign it again or design a voice. Also: designing a voice for such a character no longer changes the other one.
- `CLAUDE.md`: the `requestFailureMessage(Fs)` count and list. Count with the command given there; it was 177 before this work. Add `cast-copy-voice`.
- `docs/testing/onbox-acceptance-register.md`, group A, the id its `next-id` marker gives, plus the live view and `npm run register:build`. Observe: assign a designed voice with an emotion variant on a live book; render a chapter; no Kokoro question; the lines carry the new `qwen-<uuid>` and sound like the source; redesign the source, and the copy sounds the same.
- Run `npm run check:onbox-register`, `check:plan-numbers`, `check:utf8`, `check:home-path`, `check:register-citations`.

## After review pass 1 (PR #6270)

Where this differs from the task text above, this holds.

- `hydrateCharacterVoice` carries the `voiceUuid` with the slot it follows, on a row with no uuid of its own.
- The copy route answers `copied: false` only for a full link.
- `readRowForDesign` lives in `qwen-voice.ts` and drops every borrowed link. A slot with no uuid is first copied to a uuid of the row's own (`mintVoiceCopy`), or removed when its file is gone.
- `forEachMatchingCastCharacter` tells its callback that a row borrows its link, and also matches such a row by its own id. The override, the variant write and the uuid mints pass over a borrowing row they do not name.
- `withoutDeadSlots` hides a borrowed slot with no file from the book-state answer, the copy route's question and the persona step of "Design full cast".
- `borrowsVoiceLink` exists in the browser too (`voice-status.ts`). `borrowed-voice-link.test.ts` and `voice-status.test.ts` hold the same table.
- The series rebaseline (`voice-override-linked.ts`, and `merge-series-cast.ts` in the browser) takes a borrowing row's key as its own id, decided among its own book's rows and again inside the cast lock. A borrowing row it writes loses the link.
- `PUT /api/voices/:voiceId/override` with `scope: 'series'` writes a confirmed standalone book instead of answering 404.

## After review pass 2 (PR #6270)

Where this differs from the text above, this holds.

- A write by voice id passes over every borrowing row, in every book. `forEachMatchingCastCharacter` no longer matches such a row by its own id; `addressedBy` in `voices.ts` is the one rule for the writes and for the clone check.
- Scope `book` on the override and tier routes writes one row, named by its character id, in one book. The profile, the Cast page and the start of a render use it for a borrowing row (`setTierForCast`).
- `borrowsVoiceLink` is false for a row whose `voiceId` is its own id, or absent. The profile drawer uses that rule alone.
- `withoutDeadSlots` leaves a slot out only when the folder of the voices opens. The render uses it as well, before the question about a fallback voice.
- `clonedElsewhereInSeries` uses the row's own link id (`voiceLinkId`) on both sides.
- `asLinkTarget` gives a later book the row's own id, in the library scan and in `link-prior`.
- `voiceOwner` prefers the row that holds the voice to a row linked to it.

## Shared voice (#6283)

A series rebaseline can put two rows of one person on one `voiceId`. Two server-owned cast fields say what that id means. The cast save takes both from disk, re-analysis keeps both, and the analyzer schema omits both.

- `sharedVoiceId`: the rebaseline saves it on a row it puts on another row's id. While it equals `voiceId`, the link is real and the row is not borrowing.
- `ownVoiceId`: the row was given a voice of its own while it shared one. While it equals `voiceId`, the row counts as borrowing, so no write by that id reaches it, with or without a row of the shared id in the book. `voiceId` stays, so a designed voice with no `voiceUuid` keeps playing from its file.

`borrowsVoiceLink`, in both copies, checks in this order: own id (false), `ownVoiceId` (true), `sharedVoiceId` or a link that names a book (false), then the older rules.

- `withOwnVoice` turns a counting `sharedVoiceId` into `ownVoiceId`: a preset or Auto pick with scope `book`, Assign (preset, copy, My voices), removing a My voices voice, "Don't reuse", and removing or moving an alias that alone tied the row to the share. The store has the same step (`giveOwnVoice`).
- A series rebaseline that includes the row removes `ownVoiceId` and puts it on the shared voice again. A hand link to a prior book removes it too, unless her Qwen voice is her own; a locked row keeps it. A `tuned` row can be linked (plan 317).
- A series write of another engine's voice, or a clear, is not a rebaseline onto a shared Qwen voice (#6798): a row on another Qwen voice than the source's, with its file there, keeps its link, `voiceUuid` and both marks. One exception: a clear takes a borrowed link, with its marks, off a row that has a `voiceUuid`; the uuid stays, and without a slot the next write would take it for the lender's. Which rows keep their ids is decided for every other book before the first is written, and once more inside each cast lock; either answer keeps them.
- A link to an earlier book (`matchedFrom.bookId`) stays on a row with `ownVoiceId`, as it does without the mark: a design or emotion variant drops only `voiceId` and the mark (except a variant on a row that renders the linked voice, with no slot or one on the link's file: it is added there and nothing is dropped), a drawer Save drops only `voiceId`, and a series rebaseline (server and browser) reads the row without the mark (`asRejoining`).
- Which rows an alias edit takes off a share (`rowsLeavingShare`, `server/src/routes/cast-aliases.ts`): the alias taken off a row ties it to every row that carries it, so a row on the share that was tied that way, the row losing the alias included, leaves unless another name still ties it to the source or to the row with the id. Rows in other books of the series are written too, under `withBookOps` and `withCastLocks`; a book that cannot be read is passed over, and writing a repaired book without the repair epoch refuses the whole edit (`book_repaired_reload`). The route answers `leftShare`, the ids in the open book, and the store mirrors those.
- The profile drawer reads the borrowing state live, so an assign or a removal inside an open drawer counts at once. Saving a row on a shared voice with its Qwen voice unchanged writes nothing to the series.
- A row rebaselined before #6283 has no mark until the next rebaseline.
- A design of a row that left the share writes a voice of its own (#6392). `readRowForDesign` copies her base and variants to a new `voiceUuid` when another character holds the one she has (a library slot only loses the uuid, as it renders from its own file). The move happens when the design lands, inside the design lock: the request passes `deferShared`, so nothing is written for a design that is skipped, refused, stopped or fails before then, and requests that overlap have nothing to put back. A failure after the move leaves her on a whole copy, which sounds the same; no file another row uses is deleted. A row still on the share is not borrowing, so a design there changes both. A preview moves nothing; Keep moves the row and carries the preview. A design that moves the row records the new key in a base preview still waiting on the old one (`rowMovedTo` in its manifest), so Keep takes it too. A copy is recorded with an own stamp, not the empty "Don't reuse" record, so a series rebaseline still unifies the row. A later book that follows a row with the own mark by link moves with it (#6429, below).
- A series rebaseline never leaves the rows it writes on a uuid that a row it does not write also holds (#6585), whatever slot the source has. A row holds a uuid with a Qwen slot or without one, since its next design writes that file. Then the written rows take another uuid: with a voice file, a copy of it and of its emotion variants (`mintVoiceCopy`); on a My voice, a new uuid with the library slot kept; with the file gone (`voiceFileGone`), a new uuid with no file. The rows the request writes, and rows that follow them by link, are one character, whatever their mark or alias. A row with no uuid whose link id the write changes is treated the same. A clear drops the uuid and copies nothing. The request is refused per book, and nothing is written, when the voices folder cannot be read and a written row has a Qwen slot or the request names the voice, when an emotion file is left with no base, when the file belongs to a cloned My voice, or when the copy fails. A preview waiting on the old key records where the row went, so Keep still takes it. The answer's `updated[].saved` carries each row's uuid and Qwen slot, which the rebaseline modal mirrors. When the voice left behind was a "Don't reuse" voice, the new uuid is recorded as one too (`markDeclineSeparatedVoice`), so no later rebaseline unifies it away. Left by this: when Book Two is waiting to be analysed and the rebaseline is made from Book Three, Books Two and Three end up on two files with the same sound; a later rebaseline from Book Two does not reach Book Three. It is a split, and she can be linked again.
- A book that cannot be read counts as a holder when it may hold the uuid, so each rebaseline made while it cannot be read takes a new copy, and the one before is left on disk. So is a copy a sibling took when the source book was busy and the rebaseline is run again. No file that a row may use is deleted.
- An equal link id alone no longer makes another character part of the rebaseline's group (#6597, plan 317 part 4). A source that has the `voiceId` of a different character, with or without a full link to an earlier book or the own-voice mark, leaves that character as he is, and the source's group takes a copy when he renders its file.
- A redesign gives a same-id row with no voice the name and the `voiceUuid` together, and leaves a row with a voice of its own alone (#6409, `applyOverrideToCastFiles`; a write naming the row itself still reaches it).
- A design drops `voiceId` and `ownVoiceId`, and an open page still sends both, so the cast save drops a `voiceId` that the stored row lacks and that equals the incoming mark, and with it a `voiceUuid` the stored row lacks (#6413). The save also keeps the variants of a slot the page sends without any: the page drops them when a uuid changes.
- A design of the other row does not change a row that left the share (#6429). Just before a base or variant is written under an existing key, `moveOwnVoiceHolders` moves every row with the own mark that renders that key, in this book and in any other, to a copy, one book per `withBookOp` step, with one library scan per landing. This also covers casts saved before the fix, because nothing happens when the row leaves the share. Rows without the mark that follow no marked row (still on the share, the same character in other books) keep following. A preview, a cancelled preview and a design that fails before it lands move nothing. A row that is about to leave the key itself (a "Don't reuse" separation, an unconfirmed book's isolation) first moves every other group that has a row in its book, whole, followers in other books included. An unconfirmed book writes only its own rows for the designed character: her own followers in other books are not moved until the cast is confirmed.
- A row with the own mark and the rows in other books that follow it by link are one group (#6429, `planVoiceGroups`). A design of anyone else moves the whole group to one shared copy, followers first, the marked row last. A design or Keep of any member gives the new voice to the whole group: it is written in place when nobody outside renders the key, otherwise the group moves first. A follower keeps its `matchedFrom` link; a borrowed link id on it points at the marked row. A "Don't reuse" mark does not split a group: a row that links to her now moves with her, whatever it once declined. One case is left: when her own mark names the book of a follower of hers, a design or mood moves the group together and then the separation takes her off alone, so only she changes (Keep changes both). A marked row in a book with no `bookId` cannot be locked, so the write is refused before the render and the message names the book. A move left half way is finished from the copy: a group copy records the marked row it was made for and its own key (`copiedFor`), and only that record makes a follower's file count as the group's voice. The record is removed when the move has written every row, and it counts only while everything on the copy is also in the files it was copied from: the same `rev`, the same base bytes, and the same bytes for every mood file (a mood only one side has, or a file that cannot be read, means no). So finishing a move cannot destroy the last copy of a voice or a mood. A group move always copies the moods, whether or not a row has a slot for them. A copy made for any other reason, or recorded without it, or carrying another key's record because it could not be cleared, is the row's own and is left alone (she keeps sounding as before; a later design of the group does not take her along). Two linked rows that were each given a voice of their own while still sharing one file are one person: a design of either changes both, until one of them is marked "Don't reuse" or really has a different voice. A copy made by a move that no row ends up on is removed. The copy records when it was made (`copiedAt`), so a chapter finished after that under the old key is reported as drift. The `castVoices` answer carries `voiceId`, null when the row has none.
- If a book of the group cannot be written half way, the request fails, the rows already moved are on the copy and the rest are where they were, all sounding as before. The next write finds the copy (by its `copiedFor` record, beside `copiedFrom`) and finishes the move, as long as the copy still holds nothing its source does not (above); no second copy is made then. A book renamed between the scan and the move is found by a second scan.
- The write is refused, with a curated message and no voice file overwritten, when a row cannot be copied or written, when a marked row on the key sits in a book with no `bookId`, or when a book of this book's series cannot be read and the file about to be written already exists. One exception, only while the book's cast is not confirmed: the writer's uuid is recorded as this book's own (a "Don't reuse" voice, or this book's mint); after Confirm no uuid is exempt (#6702). The message names that book and says to repair its files or move its folder out of the library. It is checked before the render and at the landing. A standalone book is not refused for another book.
- A copy made by a move records the key it was copied from (`copiedFrom` in the voice's json). The drift check treats a chapter rendered under an earlier key as unchanged, also through more than one move. The voice check (scoring, the QA report) counts a line rendered under an earlier key before the copy as a line in the current voice (#6707). A saved voice-check reference recorded under an earlier key is not reused: the next scoring builds a new one (a few short renders), and until then repair leaves a line flagged only for its voice as it is. A new design landing on the copy, or a Keep, clears the record.
- A base design (JSON, stream, full cast) and Keep answer with `castVoices`, so the open page takes the voices of the rows that moved.
- A My voices entry owns its own file (#6456). `applyOverrideToCastFiles` never writes an entry's uuid as a row's `voiceUuid`: a `qwen-<entry uuid>` name brings the entry's whole slot (`libraryUuid`, `provenance`), and nothing when the entry is a clone or cannot be read. A row already saved with that `voiceUuid` is moved by `readRowForDesign` before a design, variant or Keep writes, keeping its link; a clone's file is never copied, so that write is refused until the character is assigned a voice again.
- Not covered: a row that starts holding the key in another book after the scan; and the decline route ("Don't reuse"), whose series separation can still take a same-book row with the own mark along.
- Not covered: an emotion variant on a linked row that renders the linked voice is still added to that voice, so it can replace the linked character's variant of the same emotion.

## Test plan

### Automated coverage

Named per task. The key locks: `borrowed-link-design.test.ts`, `cast-copy-voice.test.ts`, `voices.test.ts`, `voice-status.test.ts`, `copy-voice-flow.test.ts`, `cast.test.tsx`, `cast-assign-copies-voice.spec.ts`.

### Manual acceptance walkthrough

1. `npm run dev`, a Qwen project, a book with Wren designed and Bob without a voice. Open `#/books/<id>/cast`: Bob reads "Needs voice".
2. Tap **Assign** on Wren's card, then Bob. Bob reads "Designed". Reload: still "Designed".
3. Open Voices: Wren and Bob each have a card. Generate a chapter with Bob: no fallback question.
4. Drag another designed card onto Bob: the dialog asks. Keep, then repeat and replace.

## Out of scope

- The known limits in the spec. Which preset voice Assign gives on Kokoro, Coqui and Gemini was settled later by #6259: the one on the card.
- Migrating old rows in bulk; deleting replaced voice files; undoing a replacement.

## Ship notes

(Filled in when status flips to `stable`.)

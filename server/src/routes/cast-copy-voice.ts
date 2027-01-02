/* POST /api/books/:bookId/cast/:characterId/copy-voice  (#6243)

   Assign: the character gets its own copy of another character's Qwen voice, all
   or nothing. A cloned voice is never copied, and a check that cannot finish
   refuses. The source's files and row never change.

   Locks, in CLAUDE.md's global order: `withBookOps` over both books, then
   `withCastLocks` over both. Every read a decision rests on is inside them.

   Plan 317 part 3: the characters linked to this one move along. They are looked
   up before the write and moved after it, with no lock held, so the locked step
   runs twice: first to learn whether it would write, so that a refused copy
   writes nothing to anybody. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { libraryVoiceForEngine } from '../tts/clone-engines.js';
import { isNonEnglish, sidecarLanguageName } from '../tts/language.js';
import { resolveVoiceForCopy } from '../tts/resolve-voice-for-copy.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { clearMismatchedDesignedVoices } from '../tts/verify-designed-voice-language.js';
import { BOOK_GONE, withBookOps } from '../workspace/book-op-lock.js';
import { borrowsVoiceLink, withoutDeadSlots, withoutVoiceLink, withOwnVoice } from '../workspace/borrowed-voice-link.js';
import { withCastLocks } from '../workspace/cast-lock.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';
import { castJsonPath } from '../workspace/paths.js';
import { refuseUnreadRepairedBooks } from '../workspace/repaired-book-gate.js';
import { bookStateLanguageOrNull } from '../workspace/scan.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { dropStaleVariants, qwenVariantBaseKey } from '../workspace/variant-base-rev.js';
import {
  dropStagedPreviews,
  mintVoiceCopy,
  VoiceFilesMissingError,
  withDeclineMark,
  type MarkedCharacter,
} from './qwen-voice.js';
import { castIdentityBusyRefusal } from './book-state.js';
import { normaliseCastCharacter } from './voices.js';
import {
  findFollowers,
  followChange,
  lastVoiceOf,
  type FollowAnswer,
  type Followers,
} from './voice-follow.js';
import { CharacterGoneError, RetryableForkError } from '../workspace/voice-uuid-fork.js';
import { refuseIfScanBlind } from '../workspace/scan-blind.js';

export const castCopyVoiceRouter = Router();

type Row = MarkedCharacter & {
  matchedFrom?: { bookId?: string; characterId?: string } | null;
  matchFactors?: unknown;
};
interface CastFile {
  characters?: Row[];
}
type Answer = { status: number; body: Record<string, unknown> };
/* The dry run got as far as the write. */
const WOULD_COPY = 'would-copy';

const refuse = (status: number, error: string, code?: string): Answer => ({
  status,
  body: code ? { error, code } : { error },
});

const UNREADABLE = "Couldn't read this voice's details just now, so it wasn't assigned. Try again in a moment.";

castCopyVoiceRouter.post(
  '/:bookId/cast/:characterId/copy-voice',
  async (req: Request, res: Response) => {
    const b = (req.body ?? {}) as { sourceBookId?: unknown; sourceCharacterId?: unknown; replace?: unknown };
    const trimmed = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const { bookId, characterId } = req.params;
    const sourceBookId = trimmed(b.sourceBookId);
    const sourceCharacterId = trimmed(b.sourceCharacterId);
    if (!sourceBookId || !sourceCharacterId) {
      return res.status(400).json({ error: 'sourceBookId and sourceCharacterId are required.' });
    }
    if (sourceBookId === bookId && sourceCharacterId === characterId) {
      return res.status(400).json({ error: "A character can't be given a copy of its own voice." });
    }

    /* The path book is gated by the mount; the source book is named in the body. */
    if (await refuseUnreadRepairedBooks([sourceBookId], req, res)) return;

    /* For the refusal that is thrown from the file copy, outside the locks. */
    let sourceName = '';
    try {
      const attempt = (dryRun: boolean) => withBookOps([bookId, sourceBookId], async (books): Promise<Answer | typeof WOULD_COPY> => {
        const busy = castIdentityBusyRefusal(bookId);
        if (busy) return { status: 409, body: busy };
        const targetBook = books.find((h) => h.bookId === bookId)!;
        const dir = targetBook.bookDir;
        const sourceDir = books.find((h) => h.bookId === sourceBookId)!.bookDir;
        return withCastLocks([...new Set([dir, sourceDir])], async (): Promise<Answer | typeof WOULD_COPY> => {
          let cast: CastFile | null;
          let sourceCast: CastFile | null;
          try {
            cast = await readJson<CastFile>(castJsonPath(dir));
            sourceCast = sourceDir === dir ? cast : await readJson<CastFile>(castJsonPath(sourceDir));
          } catch (e) {
            console.warn('[copy-voice] a cast could not be read', e);
            return refuse(503, UNREADABLE);
          }
          const i = cast?.characters?.findIndex((c) => c.id === characterId) ?? -1;
          if (!cast?.characters || i < 0) {
            return refuse(404, "That character isn't in this book any more. Reload the page and try again.");
          }
          const found = sourceCast?.characters?.find((c) => c.id === sourceCharacterId);
          if (!found) {
            return refuse(404, "That voice's character isn't in its book any more. Reload the page and try again.");
          }
          const src = normaliseCastCharacter(found);
          const target = normaliseCastCharacter((await withoutDeadSlots(cast.characters))[i]);
          sourceName = src.name ?? '';

          const from = await resolveVoiceForCopy(src);
          const own = await resolveVoiceForCopy(target);
          /* #6859 -- a target whose link alone could not be followed is asked about below. */
          if (from.kind === 'unreadable' || (own.kind === 'unreadable' && !own.linked)) {
            return refuse(503, UNREADABLE);
          }
          if (from.kind === 'cloned') {
            return refuse(
              409,
              'This is a cloned voice, or a copy of one. Assign it from My voices instead.',
              'cloned_voice',
            );
          }
          if (own.kind === 'cloned' && own.own) {
            return refuse(
              409,
              `${target.name} uses a cloned voice. Remove it in the character's profile first, then assign this one.`,
              'target_cloned',
            );
          }
          if (from.kind === 'none') {
            return refuse(409, `${src.name} has no designed voice yet. Design one first, then assign it.`, 'no_voice');
          }
          const source = from.row;
          const sourceKey = qwenVariantBaseKey(source);

          const linkedTo = target.matchedFrom?.bookId;
          /* #6283 — a row on a shared voice leaves it with its link, as a borrowing row does.
             (A full link keeps its `voiceId`; `withDeclineMark` ends the share.) */
          const borrowed =
            !linkedTo &&
            (withOwnVoice(target) !== target ||
              borrowsVoiceLink(target, cast.characters) ||
              !!target.matchedFrom ||
              target.voiceId === (src.voiceId ?? src.id));
          const sameVoice = own.kind === 'voice' && qwenVariantBaseKey(own.row) === sourceKey;
          /* Only a full link shares a voice on purpose. Without one the two rows write to one
             file, so the target gets a file of its own. */
          if (sameVoice && linkedTo) return { status: 200, body: { copied: false, character: target } };

          const language = bookStateLanguageOrNull(targetBook.state);
          if (
            language &&
            isNonEnglish(language) &&
            (
              await clearMismatchedDesignedVoices(
                [structuredClone(source) as CastCharacter],
                sidecarLanguageName(language),
                language,
              )
            ).length
          ) {
            return refuse(
              409,
              `This voice was designed for another language, so it can't read this book. Design a voice for ${target.name} instead.`,
              'wrong_language',
            );
          }
          /* #6859 -- "cannot tell" asks, as a voice would: only `replace` may drop the link. */
          const hasVoice =
            own.kind === 'unreadable' ||
            (own.kind === 'voice' && !sameVoice) ||
            !!libraryVoiceForEngine(target, 'coqui');
          /* Plan 317 part 5: the question says when a last voice goes, and `replace` answers both. */
          const lastVoice =
            b.replace === true
              ? undefined
              : await lastVoiceOf([{ bookId, characterId }], { qwen: true, designed: true });
          if (b.replace !== true && (hasVoice || lastVoice)) {
            const asked = refuse(409, `${target.name} already has a designed voice.`, 'voice_exists');
            if (lastVoice) asked.body.lastVoice = lastVoice;
            return asked;
          }

          /* On one shared voice the target can list a variant the source does not: it comes along. */
          const current = await dropStaleVariants(sameVoice ? [source, own.row] : [source]);
          const wanted = current.flatMap((r) => Object.keys(r.overrideTtsVoices?.qwen?.variants ?? {}));
          /* #6677 -- the clone check saw no file, so one that shows up now was never checked */
          if (from.noFile) throw new VoiceFilesMissingError();
          if (dryRun) return WOULD_COPY;
          const copy = await mintVoiceCopy(sourceKey, wanted.length > 0);
          const emotions = copy.emotions.filter((e) => wanted.includes(e));
          const base: Row = linkedTo
            ? withDeclineMark(target, linkedTo, target.voiceUuid)
            : borrowed
              ? withoutVoiceLink(target)
              : target;
          const next: Row = {
            ...base,
            voiceUuid: copy.voiceUuid,
            ttsEngine: 'qwen',
            voiceState: target.voiceState === 'locked' ? 'locked' : 'tuned',
            voiceStyle: src.voiceStyle ?? source.voiceStyle,
            overrideTtsVoices: {
              ...target.overrideTtsVoices,
              qwen: {
                name: copy.key,
                ...(emotions.length
                  ? { variants: Object.fromEntries(emotions.map((e) => [e, { name: `${copy.key}__${e}` }])) }
                  : {}),
              },
            },
          };
          if (!next.voiceStyle) delete next.voiceStyle;
          delete next.matchFactors;
          delete (next as CastCharacter).overrideTtsVoice;
          cast.characters[i] = next;
          try {
            await writeJsonAtomic(castJsonPath(dir), cast);
          } catch (e) {
            await copy.undo();
            throw e;
          }
          try {
            await dropStagedPreviews(qwenVariantBaseKey(target), [{ bookId, characterId }]);
          } catch (e) {
            console.warn('[copy-voice] could not drop the old staged previews', e);
          }
          return { status: 200, body: { copied: true, character: next } };
        });
      });
      let followers: Followers | undefined;
      let answer = await attempt(true);
      if (answer === WOULD_COPY) {
        try {
          followers = await findFollowers({ bookId, characterId });
        } catch (e) {
          /* A library folder it cannot list hides books that may hold the voice (#5426). */
          if (refuseIfScanBlind(e, res)) return;
          /* Gone since the dry run: the locked step says so. */
          if (!(e instanceof CharacterGoneError)) throw e;
        }
        const theirs = new Set((followers?.followers ?? []).map((f) => f.bookId));
        theirs.delete(bookId);
        if (theirs.size && (await refuseUnreadRepairedBooks([...theirs], req, res))) return;
        answer = await attempt(false);
      }
      if (answer === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
      if (answer === WOULD_COPY) throw new Error('the copy was not made');
      if (!followers || answer.body.copied !== true) return res.status(answer.status).json(answer.body);

      /* Her copy is saved, so nothing from here on makes the request an error. */
      let moved: FollowAnswer;
      try {
        moved = await followChange({ bookId, characterId, followers });
      } catch (e) {
        console.error('[copy-voice] the followers could not be moved', e);
        moved = {
          moved: [],
          kept: [],
          failed: followers.followers.map(({ shown: _shown, ...named }) => ({ ...named, canRetry: false })),
        };
      }
      return res.status(answer.status).json({ ...answer.body, followers: moved });
    } catch (e) {
      if (e instanceof VoiceFilesMissingError) {
        return res.status(409).json({
          error: `${sourceName}'s voice file is missing. Design the voice again, then assign it.`,
          code: 'voice_files_missing',
        });
      }
      if (refuseIfScanBlind(e, res)) return;
      console.error('[copy-voice] failed', e);
      return res.status(500).json({
        error: requestFailureMessageFs(
          e,
          e instanceof RetryableForkError ? e.message : "The voice wasn't assigned. Try again.",
        ),
      });
    }
  },
);

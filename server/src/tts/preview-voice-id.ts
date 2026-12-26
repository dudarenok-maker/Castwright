/* The id a staged A/B preview lands under. A leaf, so both the design routes and the
   reuse hydration can ask about a row's preview. */
import { createHash } from 'node:crypto';

export const PREVIEW_SUFFIX = '-preview';

/* #3992 / #4028 — a preview belongs to ONE row: its id ends in a tag of the
   row's (bookId, characterId), so two linked rows on one voice never share a
   preview, a decline can drop exactly the moved rows' previews, and a row can
   discard its own preview after its key moved (the tag, not the key, proves it
   staged it). */
export function previewTag(bookId: string, characterId: string): string {
  return createHash('sha1').update(`${bookId}|${characterId}`).digest('hex').slice(0, 10);
}
export function previewVoiceIdFor(realVoiceId: string, bookId: string, characterId: string): string {
  return `${realVoiceId}${PREVIEW_SUFFIX}-${previewTag(bookId, characterId)}`;
}

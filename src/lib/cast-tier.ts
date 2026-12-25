/* Set (or clear, with null) the quality tier of `members`, rows of the open book's `cast`, and of
   the rows linked to them in the rest of the series. #6243: a row that only borrowed its voice id
   is passed over by a write to that id, so it is written by its own id, in this book only. */

import { api } from './api';
import { borrowsVoiceLink } from './voice-status';
import type { Character } from './types';

export async function setTierForCast(
  bookId: string,
  members: Character[],
  cast: Character[],
  tier: 'qwen3-tts-1.7b' | null,
): Promise<void> {
  const borrowers = members.filter((c) => borrowsVoiceLink(c, cast));
  const voiceIds = new Set(
    members.filter((c) => !borrowers.includes(c)).map((c) => c.voiceId ?? c.id),
  );
  await Promise.all([
    ...[...voiceIds].map((id) => api.setCastTier(bookId, id, tier)),
    ...borrowers.map((c) => api.setCastTier(bookId, c.id, tier, 'book')),
  ]);
}

/* Plan 317 -- one notice after a voice change, about the linked characters. */

import { followerLines, type FollowerLineOptions, type VoiceFollowers } from '../lib/follower-lines';
import { notificationsActions } from './notifications-slice';

export function sayFollowers(
  dispatch: (action: ReturnType<typeof notificationsActions.pushToast>) => unknown,
  followers: VoiceFollowers | undefined,
  options?: FollowerLineOptions,
): void {
  const lines = followerLines(followers, options);
  if (lines.length === 0) return;
  const message = lines.join(' ');
  const failed = followers?.failed.some((f) => f.canRetry);
  dispatch(
    notificationsActions.pushToast({
      kind: failed ? 'warn' : 'info',
      message,
      dedupeKey: `voice-followers:${message}`,
    }),
  );
}

/* #4013 — what the user is told when the server cannot draw a designed cover.
   One place, so the details screen and the cover picker say the same thing. */

export type CoverFontScript = 'cjk-sc' | 'cjk-jp';

export function coverFontsPendingMessage(script?: CoverFontScript): string {
  return `${script === 'cjk-jp' ? 'Japanese' : 'Chinese'} cover fonts are still downloading. Try again in a minute.`;
}

export const DESIGNED_UNAVAILABLE_MESSAGE =
  "A designed cover can't be drawn for this book right now. Pick another cover instead.";

/** The sentence for a failed designed-cover save; never the raw server text. */
export function designedCoverFailureMessage(code?: string, script?: CoverFontScript): string {
  if (code === 'cover_fonts_pending') return coverFontsPendingMessage(script);
  if (code === 'designed_unavailable') return DESIGNED_UNAVAILABLE_MESSAGE;
  return "Couldn't save the designed cover. Try again.";
}

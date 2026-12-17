/* #4013 — what the user is told when the server cannot draw a designed cover.
   One place, so the details screen and the cover picker say the same thing. */

export type CoverFontScript = 'cjk-sc' | 'cjk-jp';

export function coverFontsPendingMessage(script?: CoverFontScript): string {
  return `${script === 'cjk-jp' ? 'Japanese' : 'Chinese'} cover fonts are still downloading. Try again in a minute.`;
}

export const DESIGNED_UNAVAILABLE_MESSAGE =
  "A designed cover can't be drawn for this book right now. Pick another cover instead.";

/** The sentence for a failed designed-cover save. A failure without a `code` shows
    the server's own `error` sentence (it may deliberately promise no retry), else
    the generic line; never the raw response text. */
export function designedCoverFailureMessage(
  code?: string,
  script?: CoverFontScript,
  serverError?: string,
): string {
  if (code === 'cover_fonts_pending') return coverFontsPendingMessage(script);
  if (code === 'designed_unavailable') return DESIGNED_UNAVAILABLE_MESSAGE;
  if (!code && serverError) return serverError;
  return "Couldn't save the designed cover. Try again.";
}

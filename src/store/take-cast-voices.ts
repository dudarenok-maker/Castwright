/* Its own file: the cast-design middleware uses it, and `assign-voice-shared` imports the store. */

import { withSavedVoices } from '../lib/saved-voices';
import type { CastVoice, Character } from '../lib/types';
import type { AppDispatch, RootState } from '.';
import { castActions } from './cast-slice';

/** #6259 — take the rows' voices from the answer of a route that changed one. `before`: the rows
    the request was made from. `mirror` shows the change on the row where the answer does not reach
    it: no voices in it, or a row changed meanwhile. */
export function takeCastVoices(
  before: Character[],
  castVoices: CastVoice[] | undefined,
  mirror?: () => void,
): (dispatch: AppDispatch, getState: () => RootState) => void {
  return (dispatch, getState) => {
    const rows = getState().cast.characters;
    const taken = withSavedVoices(rows, before, castVoices);
    mirror?.();
    if (taken === rows) return;
    const next = getState().cast.characters.map((row, i) => (taken[i] === rows[i] ? row : taken[i]));
    /* A saved action, not a hydrate: it replaces a cast save queued while the request ran, which
       still holds the voices from before it. */
    dispatch(castActions.setCharacters(next, { routeBacked: true }));
  };
}

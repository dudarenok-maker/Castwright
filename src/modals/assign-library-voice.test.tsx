/* #4948 (plan 312) — the assign-to-character dialog. It runs the real flow over a
   mocked api, so what each confirm sends is what the route would receive. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import type { VoiceLibraryEntry } from '../store/voice-library-slice';

const getLibrary = vi.fn();
const getBookState = vi.fn();
const assignLibraryVoice = vi.fn();
const listVoiceLibrary = vi.fn();

vi.mock('../lib/api', () => ({
  api: {
    getLibrary: (...a: unknown[]) => getLibrary(...a),
    getBookState: (...a: unknown[]) => getBookState(...a),
    assignLibraryVoice: (...a: unknown[]) => assignLibraryVoice(...a),
    listVoiceLibrary: (...a: unknown[]) => listVoiceLibrary(...a),
  },
}));

import { STATUS_UI } from '../components/library/library-status-ui';
import { AssignLibraryVoiceDialog } from './assign-library-voice';
import { librarySlice } from '../store/library-slice';
import { uiSlice } from '../store/ui-slice';
import { voiceLibrarySlice } from '../store/voice-library-slice';

expect.extend(toHaveNoViolations);

const designed = {
  voiceUuid: 'lib-1',
  name: 'Harbour',
  provenance: 'designed',
  tags: [],
  pinned: false,
  engines: {},
} as unknown as VoiceLibraryEntry;
const cloned = {
  ...designed,
  voiceUuid: 'lib-clone',
  name: 'Mum',
  provenance: 'cloned',
} as unknown as VoiceLibraryEntry;
const otherClone = { ...cloned, voiceUuid: 'lib-gran', name: 'Gran' } as VoiceLibraryEntry;

const book = (bookId: string, title: string, status = 'complete') => ({
  bookId,
  title,
  author: 'A. Writer',
  series: 'Tides',
  seriesPosition: 1,
  isStandalone: false,
  status,
  chapterCount: 1,
  completedChapters: 0,
  characterCount: 2,
  voiceCount: 0,
  lastWorkedOn: 'today',
  coverGradient: ['#000000', '#ffffff'],
});

const libraryOf = (...books: ReturnType<typeof book>[]) => ({
  authors: [{ name: 'A. Writer', series: [{ name: 'Tides', books }] }],
});

const character = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  role: 'character',
  color: 'magenta',
  ...extra,
});

const bookState = (...characters: ReturnType<typeof character>[]) => ({
  cast: { characters },
});

type SeriesBook = {
  bookId: string;
  title: string;
  state: string;
  replaces: string | null;
  switchEngine: boolean;
  borrows: boolean;
};

const other = (bookId: string, title: string, extra: Partial<SeriesBook> = {}): SeriesBook => ({
  bookId,
  title,
  state: 'differs',
  replaces: null,
  switchEngine: false,
  borrows: false,
  ...extra,
});

const ask = (needs: string[], seriesBooks: SeriesBook[] = []) =>
  Object.assign(new Error('Confirm this assignment before it is made.'), {
    code: 'confirm_needed',
    needs,
    engine: 'kokoro',
    seriesBooks,
  });

const done = { updated: 1, written: ['qwen'] };

function makeStore() {
  const ui = uiSlice.getInitialState();
  return configureStore({
    reducer: {
      ui: uiSlice.reducer,
      library: librarySlice.reducer,
      voiceLibrary: voiceLibrarySlice.reducer,
      loadedBook: (s: { loadedBookId: string | null } = { loadedBookId: null }) => s,
    },
    preloadedState: {
      ui: { ...ui, ttsModelKey: 'qwen3-tts-0.6b' as const },
      /* The dialog opens from a card, so the voices are already there. */
      voiceLibrary: {
        ...voiceLibrarySlice.getInitialState(),
        entries: [designed, cloned, otherClone],
      },
    },
  });
}

function open(entry: VoiceLibraryEntry = designed, onClose = vi.fn()) {
  const store = makeStore();
  const utils = render(
    <Provider store={store}>
      <AssignLibraryVoiceDialog entry={entry} onClose={onClose} />
    </Provider>,
  );
  return { ...utils, onClose, store };
}

const pickBook = async (id = 'b1') =>
  fireEvent.click(await screen.findByTestId(`assign-book-${id}`));
const pickCharacter = async (id = 'bob') =>
  fireEvent.click(await screen.findByTestId(`assign-character-${id}`));
const toQuestion = async () => {
  await pickBook();
  await pickCharacter();
  return screen.findByTestId('assign-question');
};
const confirmButton = () => screen.getByTestId('assign-confirm');
const sentConfirm = (call: number) =>
  (assignLibraryVoice.mock.calls[call][1] as { confirm: unknown }).confirm;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  getLibrary.mockReset().mockResolvedValue(libraryOf(book('b1', 'One'), book('b2', 'Two')));
  getBookState.mockReset().mockResolvedValue(bookState(character('bob', 'Bob')));
  assignLibraryVoice.mockReset().mockResolvedValue(done);
  listVoiceLibrary.mockReset().mockResolvedValue({ voices: [designed, cloned, otherClone] });
});

describe('the book picker', () => {
  it('re-reads the library when it opens, showing that it is loading', async () => {
    const read = deferred<unknown>();
    getLibrary.mockReturnValue(read.promise);
    open();
    expect(screen.getByTestId('assign-loading')).toBeInTheDocument();
    expect(getLibrary).toHaveBeenCalledTimes(1);
    await act(async () => read.resolve(libraryOf(book('b1', 'One'))));
    expect(screen.getByTestId('assign-book-b1')).toHaveTextContent('One');
  });

  it('says when the library could not be read, and retries', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getLibrary.mockRejectedValueOnce(new Error('boom'));
    open();
    expect(await screen.findByTestId('assign-library-failed')).not.toHaveTextContent('boom');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('assign-book-b1')).toBeInTheDocument();
  });

  it('says when there are no books', async () => {
    getLibrary.mockResolvedValue({ authors: [] });
    open();
    expect(await screen.findByTestId('assign-library-empty')).toBeInTheDocument();
  });

  it.each(['not_analysed', 'analysing', 'cast_pending', 'unreadable', 'orphaned'])(
    'lists a %s book as disabled, with a reason',
    async (status) => {
      getLibrary.mockResolvedValue(libraryOf(book('b1', 'One', status)));
      open();
      const button = await screen.findByTestId('assign-book-b1');
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId('assign-book-reason-b1').textContent).not.toBe('');
      fireEvent.click(button);
      expect(getBookState).not.toHaveBeenCalled();
    },
  );

  it('names a folder without book details as its library card does', async () => {
    getLibrary.mockResolvedValue(libraryOf(book('b1', 'One', 'not_analysed')));
    open();
    expect((await screen.findByTestId('assign-book-reason-b1')).textContent).toBe(STATUS_UI.not_analysed.label);
  });

  /* #7017 — a book whose state names no id parses, so its status can be any of these; no route finds it. */
  it.each(['voices_pending', 'generating', 'complete'])(
    'lists a %s book whose id came from its folder as disabled, with a reason',
    async (status) => {
      getLibrary.mockResolvedValue(libraryOf({ ...book('b1', 'One', status), idFromFolder: true } as never));
      open();
      const button = await screen.findByTestId('assign-book-b1');
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId('assign-book-reason-b1')).toHaveTextContent("Can't be read");
      fireEvent.click(button);
      expect(getBookState).not.toHaveBeenCalled();
    },
  );

  it.each(['voices_pending', 'generating', 'complete'])('lets a %s book be picked', async (s) => {
    getLibrary.mockResolvedValue(libraryOf(book('b1', 'One', s)));
    open();
    expect(await screen.findByTestId('assign-book-b1')).not.toHaveAttribute('aria-disabled');
  });
});

describe('the character picker', () => {
  it.each([
    ['cannot be read', () => Promise.reject(new Error('boom'))],
    ['is not there', () => Promise.resolve(null)],
    ['has no list', () => Promise.resolve({ cast: null })],
  ])('says when the cast %s', async (_label, read) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getBookState.mockImplementation(read);
    open();
    await pickBook();
    expect(await screen.findByTestId('assign-cast-failed')).not.toHaveTextContent('boom');
  });

  it('disables a character that already uses this voice on the engine it renders on', async () => {
    getBookState.mockResolvedValue(
      bookState(
        character('bob', 'Bob', { overrideTtsVoices: { qwen: { libraryUuid: 'lib-1' } } }),
        /* Holds it on Qwen but renders on Kokoro: still pickable. */
        character('amy', 'Amy', {
          ttsEngine: 'kokoro',
          overrideTtsVoices: { qwen: { libraryUuid: 'lib-1' } },
        }),
      ),
    );
    open();
    await pickBook();
    const bob = await screen.findByTestId('assign-character-bob');
    expect(bob).toHaveAttribute('aria-disabled', 'true');
    expect(bob).toHaveTextContent('Already uses this voice');
    expect(screen.getByTestId('assign-character-amy')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(bob);
    expect(assignLibraryVoice).not.toHaveBeenCalled();
  });

  it('assigns at once when there is nothing to confirm', async () => {
    open();
    await pickBook();
    await pickCharacter();
    expect(await screen.findByTestId('assign-done')).toHaveTextContent('Harbour');
    expect(assignLibraryVoice).toHaveBeenCalledWith('lib-1', {
      bookId: 'b1',
      characterId: 'bob',
      modelKey: 'qwen3-tts-0.6b',
      confirm: {},
    });
    expect(screen.queryByTestId('assign-question')).not.toBeInTheDocument();
    expect(screen.getByTestId('assign-done')).toHaveTextContent(
      'keep the old voice until you generate them again',
    );
  });

  it("shows the server's warning", async () => {
    assignLibraryVoice.mockResolvedValue({ ...done, warning: 'Designed in another language.' });
    open();
    await pickBook();
    await pickCharacter();
    expect(await screen.findByTestId('assign-done')).toHaveTextContent(
      'Designed in another language.',
    );
  });

  it("shows the server's sentence when it refuses", async () => {
    assignLibraryVoice.mockRejectedValue(new Error("The voice's file is missing."));
    open();
    await pickBook();
    await pickCharacter();
    expect(await screen.findByTestId('assign-error')).toHaveTextContent(
      "The voice's file is missing.",
    );
  });
});

describe('the question', () => {
  it('asks about a voice being replaced, and sends the answer', async () => {
    getBookState.mockResolvedValue(
      bookState(
        character('bob', 'Bob', {
          overrideTtsVoices: { qwen: { libraryUuid: 'lib-gran', provenance: 'cloned' } },
        }),
      ),
    );
    assignLibraryVoice.mockRejectedValueOnce(ask(['replace']));
    open();
    const question = await toQuestion();
    await waitFor(() => expect(question).toHaveTextContent('Gran'));
    expect(question).toHaveTextContent('replaced');
    expect(confirmButton()).not.toHaveAttribute('aria-disabled');
    fireEvent.click(confirmButton());
    await screen.findByTestId('assign-done');
    expect(sentConfirm(1)).toEqual({ replace: true });
  });

  it('asks about the switch to Qwen, and sends the answer', async () => {
    assignLibraryVoice.mockRejectedValueOnce(ask(['switch_engine']));
    open();
    expect(await toQuestion()).toHaveTextContent('switch Bob to Qwen');
    fireEvent.click(confirmButton());
    await screen.findByTestId('assign-done');
    expect(sentConfirm(1)).toEqual({ switchEngine: true });
  });

  it('offers all books first, preselects neither, and waits for a choice', async () => {
    assignLibraryVoice.mockRejectedValueOnce(ask(['series'], [other('b2', 'Two')]));
    open();
    await toQuestion();
    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => r.getAttribute('value'))).toEqual(['all', 'book']);
    for (const radio of radios) expect(radio).not.toBeChecked();
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirmButton());
    expect(assignLibraryVoice).toHaveBeenCalledTimes(1);
  });

  it('does not promise one voice everywhere when this book holds the person twice', async () => {
    getBookState.mockResolvedValue(
      bookState(character('bob', 'Bob'), character('bobby', 'Bobby', { voiceId: 'bob', sharedVoiceId: 'bob' })),
    );
    assignLibraryVoice.mockRejectedValueOnce(ask(['series'], [other('b2', 'Two')]));
    open();
    const question = await toQuestion();
    expect(question).not.toHaveTextContent('one voice everywhere');
    expect(question).toHaveTextContent('Bobby shares a voice with Bob in One and keeps it.');
  });

  it('does not call a row sharing when the picked row borrows its link and renders another voice', async () => {
    getBookState.mockResolvedValue(
      bookState(
        character('bob', 'Bob', { voiceId: 'ann', matchedFrom: { confidence: 1 } }),
        character('ann', 'Ann', { voiceUuid: 'u-ann' }),
      ),
    );
    assignLibraryVoice.mockRejectedValueOnce(ask(['series'], [other('b2', 'Two')]));
    open();
    expect(await toQuestion()).toHaveTextContent('Bob keeps one voice everywhere.');
  });

  it('promises one voice everywhere when a row only follows the picked one', async () => {
    getBookState.mockResolvedValue(
      bookState(
        character('bob', 'Bob'),
        character('rob', 'Rob', { voiceId: 'bob', matchedFrom: { confidence: 1 } }),
        character('ann', 'Ann'),
      ),
    );
    assignLibraryVoice.mockRejectedValueOnce(ask(['series'], [other('b2', 'Two')]));
    open();
    expect(await toQuestion()).toHaveTextContent('Bob keeps one voice everywhere.');
  });

  it('says that "only this book" makes the character sound different, naming the books', async () => {
    assignLibraryVoice.mockRejectedValueOnce(ask(['series'], [other('b2', 'Two')]));
    open();
    const question = await toQuestion();
    expect(question).toHaveTextContent('Bob will sound different here than in Two');
    fireEvent.click(screen.getByTestId('assign-series-book'));
    expect(confirmButton()).not.toHaveAttribute('aria-disabled');
    fireEvent.click(confirmButton());
    await screen.findByTestId('assign-done');
    expect(sentConfirm(1)).toEqual({ series: 'book' });
  });

  it('asks everything in one step and sends every answer at once', async () => {
    assignLibraryVoice.mockRejectedValueOnce(
      ask(['replace', 'switch_engine', 'series'], [other('b2', 'Two')]),
    );
    open();
    const question = await toQuestion();
    expect(question).toHaveTextContent('replaced');
    expect(question).toHaveTextContent('switch Bob to Qwen');
    fireEvent.click(screen.getByTestId('assign-series-all'));
    fireEvent.click(confirmButton());
    await screen.findByTestId('assign-done');
    expect(assignLibraryVoice).toHaveBeenCalledTimes(2);
    expect(sentConfirm(1)).toEqual({ replace: true, switchEngine: true, series: 'all' });
  });

  it('with "all", lists what is replaced per book, clones by name, and the books left alone', async () => {
    getBookState.mockImplementation((id: string) =>
      Promise.resolve(
        id === 'b2'
          ? bookState(
              character('bob', 'Bob', {
                overrideTtsVoices: { qwen: { libraryUuid: 'lib-gran', provenance: 'cloned' } },
              }),
            )
          : bookState(character('bob', 'Bob')),
      ),
    );
    assignLibraryVoice.mockRejectedValueOnce(
      ask(
        ['series'],
        [
          other('b2', 'Two', { replaces: 'clone' }),
          other('b3', 'Three', { replaces: 'designed', switchEngine: true }),
          other('b4', 'Four', { state: 'kept_different' }),
          other('b5', 'Five', { state: 'not_confirmed' }),
          other('b6', 'Six', { state: 'other_language' }),
        ],
      ),
    );
    open();
    await toQuestion();
    expect(screen.queryByTestId('assign-all-changes')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('assign-series-all'));
    const changes = screen.getByTestId('assign-all-changes');
    await waitFor(() => expect(changes).toHaveTextContent('Two: replaces the cloned voice “Gran”'));
    expect(changes).toHaveTextContent('Three: replaces a designed voice, switches to Qwen');
    const left = screen.getByTestId('assign-left-alone');
    expect(left).toHaveTextContent('Four: kept different on purpose');
    expect(left).toHaveTextContent('Five: cast not confirmed yet');
    expect(left).toHaveTextContent('Six: in another language');
    fireEvent.click(confirmButton());
    await screen.findByTestId('assign-done');
    /* What the list showed is what gets confirmed. */
    expect(sentConfirm(1)).toEqual({ series: 'all', replace: true, switchEngine: true });
  });

  const KEEPS = 'keep the voice they have';
  const FOLLOWS = 'The characters there will follow the new voice.';
  const NEVER = 'The characters there keep the voice they have. A cloned voice is never passed on.';
  it.each([
    ['designed', 'All books in the series', designed, FOLLOWS],
    ['designed', 'Only this book', designed, `Characters linked to Bob in other books ${KEEPS}.`],
    ['cloned', 'All books in the series', cloned, NEVER],
    ['cloned', 'Only this book', cloned, NEVER],
  ])('a %s voice, %s: says what linked characters do', async (_kind, choice, entry, words) => {
    assignLibraryVoice.mockRejectedValueOnce(
      ask(['series'], [other('b2', 'Two', { state: 'not_confirmed', borrows: true })]),
    );
    open(entry);
    await toQuestion();
    fireEvent.click(screen.getByRole('radio', { name: new RegExp(choice) }));
    const borrowers = screen.getByTestId('assign-borrowers');
    expect(borrowers).toHaveTextContent('Two');
    expect(borrowers).toHaveTextContent(words);
  });

  it('promises nothing about a designed voice before a choice is made', async () => {
    assignLibraryVoice.mockRejectedValueOnce(
      ask(['series'], [other('b2', 'Two', { state: 'same', borrows: true })]),
    );
    open();
    const question = await toQuestion();
    expect(question).not.toHaveTextContent('will follow the new voice');
    expect(question).not.toHaveTextContent(KEEPS);
  });

  it('with no borrower says nothing about linked characters', async () => {
    assignLibraryVoice.mockRejectedValueOnce(ask(['series'], [other('b2', 'Two')]));
    open();
    await toQuestion();
    fireEvent.click(screen.getByRole('radio', { name: /Only this book/ }));
    expect(screen.queryByTestId('assign-borrowers')).toBeNull();
  });

  it('says that generated chapters keep the old voice', async () => {
    assignLibraryVoice.mockRejectedValueOnce(ask(['replace']));
    open();
    expect(await toQuestion()).toHaveTextContent(
      'Chapters already generated keep the old voice until you generate them again.',
    );
  });

  it('shows the new question when the answer comes back with other needs', async () => {
    assignLibraryVoice
      .mockRejectedValueOnce(ask(['series'], [other('b2', 'Two')]))
      .mockRejectedValueOnce(ask(['replace'], [other('b2', 'Two')]));
    open();
    await toQuestion();
    fireEvent.click(screen.getByTestId('assign-series-book'));
    fireEvent.click(confirmButton());
    await waitFor(() => expect(screen.queryByTestId('assign-series-all')).not.toBeInTheDocument());
    expect(screen.getByTestId('assign-question')).toHaveTextContent('replaced');
    fireEvent.click(confirmButton());
    await screen.findByTestId('assign-done');
    expect(sentConfirm(2)).toEqual({ series: 'book', replace: true });
  });

  const askWith = (needs: string[], extra: Record<string, unknown>, books = [other('b2', 'Two')]) =>
    Object.assign(ask(needs, books), extra);

  /* What the server says of the PICKED row: the other books' needs are not its own. */
  const pickedRow = (extra: Record<string, unknown> = {}) => ({
    hasVoice: false,
    switchEngine: false,
    overrideTtsVoices: {},
    ...extra,
  });

  it('says nothing about a voice or a switch the picked character does not need', async () => {
    assignLibraryVoice.mockRejectedValueOnce(
      askWith(['replace', 'switch_engine', 'series'], { picked: pickedRow() }),
    );
    open();
    const question = await toQuestion();
    expect(question).not.toHaveTextContent('already has');
    expect(question).not.toHaveTextContent('switch Bob to Qwen');
  });

  it("names the picked character's voice as the server read it", async () => {
    const gran = { qwen: { libraryUuid: 'lib-gran', provenance: 'cloned' } };
    assignLibraryVoice.mockRejectedValueOnce(
      askWith(['replace'], { picked: pickedRow({ hasVoice: true, overrideTtsVoices: gran }) }, []),
    );
    open();
    expect(await toQuestion()).toHaveTextContent('Bob already has the cloned voice “Gran”');
  });

  it.each([['book'], ['none']])(
    'sends the list digest back with an answer for "%s", and does not turn it into "all"',
    async (which) => {
      const needs = which === 'book' ? ['series'] : ['replace'];
      assignLibraryVoice
        .mockRejectedValueOnce(askWith(needs, { seriesDigest: 'd1' }))
        .mockRejectedValueOnce(askWith(['replace'], { seriesDigest: 'd2', listChanged: true }));
      open();
      await toQuestion();
      if (which === 'book') fireEvent.click(screen.getByTestId('assign-series-book'));
      fireEvent.click(confirmButton());
      await screen.findByTestId('assign-list-changed');
      expect(sentConfirm(1)).toEqual(
        which === 'book' ? { series: 'book', seriesDigest: 'd1' } : { replace: true, seriesDigest: 'd1' },
      );
      fireEvent.click(confirmButton());
      await screen.findByTestId('assign-done');
      expect(sentConfirm(2)).toEqual({ replace: true, seriesDigest: 'd2' });
    },
  );

  it('says that it is assigning while the write runs', async () => {
    let finish: (v: unknown) => void = () => {};
    assignLibraryVoice
      .mockRejectedValueOnce(ask(['replace']))
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    open();
    await toQuestion();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(confirmButton()).toHaveAccessibleName('Assigning…'));
    await act(async () => finish(done));
  });

  it('says so on the character row too, when there is nothing to ask', async () => {
    let finish: (v: unknown) => void = () => {};
    assignLibraryVoice.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    open();
    await pickBook();
    await pickCharacter();
    await waitFor(() =>
      expect(screen.getByTestId('assign-character-bob')).toHaveTextContent('Assigning…'),
    );
    await act(async () => finish(done));
  });

  it('sends the list digest back with "all"', async () => {
    assignLibraryVoice.mockRejectedValueOnce(askWith(['series'], { seriesDigest: 'd1' }));
    open();
    await toQuestion();
    fireEvent.click(screen.getByTestId('assign-series-all'));
    fireEvent.click(confirmButton());
    await screen.findByTestId('assign-done');
    expect(sentConfirm(1)).toEqual({ series: 'all', seriesDigest: 'd1' });
  });

  it('shows a changed list, waits for a new choice and sends the new digest', async () => {
    assignLibraryVoice
      .mockRejectedValueOnce(askWith(['series'], { seriesDigest: 'd1' }))
      .mockRejectedValueOnce(
        Object.assign(askWith(['replace', 'series'], { seriesDigest: 'd2', listChanged: true }, [
          other('b2', 'Two', { replaces: 'designed' }),
        ]), {
          message: 'The books changed while you were choosing.',
        }),
      );
    open();
    await toQuestion();
    fireEvent.click(screen.getByTestId('assign-series-all'));
    fireEvent.click(confirmButton());
    expect(await screen.findByTestId('assign-list-changed')).toHaveTextContent(
      'The books changed while you were choosing.',
    );
    for (const radio of screen.getAllByRole('radio')) expect(radio).not.toBeChecked();
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByTestId('assign-all-changes')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('assign-series-all'));
    fireEvent.click(confirmButton());
    await screen.findByTestId('assign-done');
    expect(sentConfirm(2)).toEqual({ series: 'all', replace: true, seriesDigest: 'd2' });
  });

  it('keeps "all" when the changed list has nothing left to choose', async () => {
    assignLibraryVoice
      .mockRejectedValueOnce(askWith(['series'], { seriesDigest: 'd1' }))
      .mockRejectedValueOnce(askWith([], { seriesDigest: 'd2', listChanged: true }, []));
    open();
    await toQuestion();
    fireEvent.click(screen.getByTestId('assign-series-all'));
    fireEvent.click(confirmButton());
    await screen.findByTestId('assign-list-changed');
    fireEvent.click(confirmButton());
    await screen.findByTestId('assign-done');
    expect(sentConfirm(2)).toEqual({ series: 'all', seriesDigest: 'd2' });
  });

  it('does not list a book that borrows the voice as left alone', async () => {
    assignLibraryVoice.mockRejectedValueOnce(
      ask(
        ['series'],
        [
          other('b2', 'Two'),
          other('b3', 'Three', { state: 'not_confirmed', borrows: true }),
          other('b4', 'Four', { state: 'kept_different' }),
        ],
      ),
    );
    open();
    await toQuestion();
    fireEvent.click(screen.getByTestId('assign-series-all'));
    expect(screen.getByTestId('assign-left-alone')).not.toHaveTextContent('Three');
    expect(screen.getByTestId('assign-left-alone')).toHaveTextContent('Four');
    expect(screen.getByTestId('assign-borrowers')).toHaveTextContent('Three');
  });

  it('uses no internal words', async () => {
    assignLibraryVoice.mockRejectedValueOnce(
      ask(['replace', 'switch_engine', 'series'], [other('b2', 'Two', { borrows: true })]),
    );
    open();
    await toQuestion();
    fireEvent.click(screen.getByTestId('assign-series-all'));
    expect(screen.getByRole('dialog').textContent).not.toMatch(/uuid|slot|engine id|declin/i);
  });
});

describe('a late answer', () => {
  it.each<[string, () => void]>([
    ['Back', () => fireEvent.click(screen.getByRole('button', { name: 'Back' }))],
    ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Close', () => fireEvent.click(screen.getByRole('button', { name: 'Close' }))],
    [
      'the backdrop',
      () => fireEvent.click(screen.getByRole('dialog').previousElementSibling as Element),
    ],
  ])('keeps the dialog while the write runs, so %s cannot hide its result', async (_how, leave) => {
    const answer = deferred<unknown>();
    assignLibraryVoice.mockReturnValue(answer.promise);
    const { onClose } = open();
    await pickBook();
    await pickCharacter();
    leave();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('assign-character-bob')).toBeInTheDocument();
    await act(async () => answer.resolve(done));
    expect(screen.getByTestId('assign-done')).toHaveTextContent('is now the voice of Bob');
  });

  it('ignores the cast of a book that was left', async () => {
    const first = deferred<unknown>();
    getBookState.mockImplementation((id: string) =>
      id === 'b1' ? first.promise : Promise.resolve(bookState(character('amy', 'Amy'))),
    );
    open();
    await pickBook();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await pickBook('b2');
    await screen.findByTestId('assign-character-amy');
    await act(async () => first.resolve(bookState(character('bob', 'Bob'))));
    expect(screen.queryByTestId('assign-character-bob')).not.toBeInTheDocument();
  });

  it('changes nothing after the dialog was closed', async () => {
    const answer = deferred<unknown>();
    assignLibraryVoice.mockReturnValue(answer.promise);
    const { unmount, onClose } = open();
    await pickBook();
    await pickCharacter();
    unmount();
    await act(async () => answer.reject(ask(['replace'])));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('the shell', () => {
  it('takes focus when it opens and closes on Escape', async () => {
    const { onClose } = open();
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps focus inside the dialog when the step changes', async () => {
    open();
    await pickBook();
    await screen.findByTestId('assign-character-bob');
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  });

  it('gives every control the 44 px touch class', async () => {
    assignLibraryVoice.mockRejectedValueOnce(ask(['replace', 'series'], [other('b2', 'Two')]));
    open();
    const check = () => {
      const dialog = screen.getByRole('dialog');
      const controls = [
        ...within(dialog).queryAllByRole('button'),
        ...within(dialog)
          .queryAllByRole('radio')
          .map((r) => r.closest('label') as HTMLElement),
      ];
      expect(controls.length).toBeGreaterThan(0);
      for (const c of controls) expect(c.className).toContain('min-h-[44px]');
    };
    await screen.findByTestId('assign-book-b1');
    check();
    await pickBook();
    await screen.findByTestId('assign-character-bob');
    check();
    await pickCharacter();
    await screen.findByTestId('assign-question');
    check();
  });

  it('has no axe violations', async () => {
    assignLibraryVoice.mockRejectedValueOnce(ask(['replace', 'series'], [other('b2', 'Two')]));
    const { baseElement } = open();
    await screen.findByTestId('assign-book-b1');
    const opts = { rules: { region: { enabled: false } } };
    expect(await axe(baseElement, opts)).toHaveNoViolations();
    await toQuestion();
    expect(await axe(baseElement, opts)).toHaveNoViolations();
  });
});

describe('a last voice in the question (plan 317 part 5)', () => {
  /* Plan 317 part 5 — the three forms of the sentence. */
  const LAST_VOICE = [
    ['1 book', { books: 1 }, 'No other character uses this voice. This changes 1 book. Change it anyway?'],
    ['3 books', { books: 3 }, 'No other character uses this voice. This changes 3 books. Change it anyway?'],
    [
      'an unreadable book',
      { books: 3, unreadable: true },
      'Castwright could not read every book, so another character may use this voice. This changes 3 books. Change it anyway?',
    ],
  ] as const;

  it.each(LAST_VOICE)('names it (%s), and one yes sends the answer', async (_label, lastVoice, sentence) => {
    assignLibraryVoice.mockRejectedValueOnce(Object.assign(ask(['replace']), { lastVoice }));
    open();
    await toQuestion();
    expect(screen.getByTestId('assign-last-voice').textContent).toBe(sentence);
    fireEvent.click(confirmButton());
    await screen.findByTestId('assign-done');
    expect(assignLibraryVoice).toHaveBeenCalledTimes(2);
    expect(sentConfirm(1)).toEqual({ replace: true });
  });

  it('shows the count of the choice that is picked', async () => {
    assignLibraryVoice.mockRejectedValueOnce(
      Object.assign(ask(['replace', 'series'], [other('b2', 'Two')]), {
        lastVoiceBySeries: { all: { books: 3 }, book: { books: 1 } },
      }),
    );
    open();
    await toQuestion();
    expect(screen.queryByTestId('assign-last-voice')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('assign-series-all'));
    expect(screen.getByTestId('assign-last-voice')).toHaveTextContent('This changes 3 books.');
    fireEvent.click(screen.getByTestId('assign-series-book'));
    expect(screen.getByTestId('assign-last-voice')).toHaveTextContent('This changes 1 book.');
  });

  it('cancel sends nothing more', async () => {
    assignLibraryVoice.mockRejectedValueOnce(
      Object.assign(ask(['replace']), { lastVoice: { books: 1 } }),
    );
    const { onClose } = open();
    await toQuestion();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    expect(assignLibraryVoice).toHaveBeenCalledTimes(1);
  });
});

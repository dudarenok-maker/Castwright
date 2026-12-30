/* #6857 — the Delete window of My voices. It is opened through MyVoicesSection and runs the
   real flow over a mocked api, so what each press sends is what the route would receive. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import type { VoiceLibraryEntry } from '../store/voice-library-slice';
import type { VoiceLibraryUsageEntry } from '../lib/api';

const deleteVoiceLibrary = vi.fn();
const listVoiceLibrary = vi.fn();

vi.mock('../lib/api', () => ({
  api: {
    deleteVoiceLibrary: (...a: unknown[]) => deleteVoiceLibrary(...a),
    listVoiceLibrary: (...a: unknown[]) => listVoiceLibrary(...a),
  },
}));

import { MyVoicesSection } from '../components/voices/my-voices-section';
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
  updatedAt: '2026-01-01T00:00:00Z',
} as unknown as VoiceLibraryEntry;
const clone = {
  ...designed,
  voiceUuid: 'lib-clone',
  name: 'Mum',
  provenance: 'cloned',
  master: { file: 'master.wav' },
} as unknown as VoiceLibraryEntry;
const copy = (voiceUuid: string, name: string) =>
  ({ ...clone, voiceUuid, name, master: undefined, clonedFrom: 'lib-clone' }) as VoiceLibraryEntry;
const revoked = {
  ...clone,
  voiceUuid: 'lib-gone',
  name: 'Gran',
  consent: { personName: 'Gran', relationship: 'self', revokedAt: '2026-01-02T00:00:00Z' },
} as unknown as VoiceLibraryEntry;

const use = (
  bookTitle: string,
  characterName: string,
  extra: Partial<VoiceLibraryUsageEntry> = {},
): VoiceLibraryUsageEntry => ({
  bookId: bookTitle.toLowerCase(),
  bookTitle,
  characterId: characterName.toLowerCase(),
  characterName,
  ...extra,
});

/* The library the mocked server holds. */
let voices: VoiceLibraryEntry[];
const gone = (uuid: string) => async () => {
  voices = voices.filter((v) => v.voiceUuid !== uuid);
  return { deleted: true };
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((a) => {
    resolve = a;
  });
  return { promise, resolve };
}

async function mount(...entries: VoiceLibraryEntry[]) {
  voices = entries;
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      voiceLibrary: voiceLibrarySlice.reducer,
      loadedBook: (s: { loadedBookId: string | null } = { loadedBookId: null }) => s,
    },
  });
  const utils = render(
    <Provider store={store}>
      <MyVoicesSection />
    </Provider>,
  );
  await screen.findByTestId(`voice-library-card-${entries[0].voiceUuid}`);
  return utils;
}

const cardButton = (uuid = 'lib-1') => screen.getByTestId(`voice-library-delete-${uuid}`);
const openDelete = (uuid = 'lib-1') => fireEvent.click(cardButton(uuid));
const dialog = () => screen.getByTestId('delete-voice-dialog');
const yes = () => screen.getByTestId('delete-voice-confirm');
const no = () => screen.getByTestId('delete-voice-cancel');
const press = async (button: HTMLElement = yes()) => {
  await act(async () => void fireEvent.click(button));
};
const sent = (call: number) => deleteVoiceLibrary.mock.calls[call][1];
const closed = () => expect(screen.queryByTestId('delete-voice-dialog')).not.toBeInTheDocument();
const listed = () =>
  within(dialog())
    .getAllByRole('listitem')
    .map((li) => li.textContent);

beforeEach(() => {
  deleteVoiceLibrary.mockReset().mockImplementation(gone('lib-1'));
  listVoiceLibrary.mockReset().mockImplementation(async () => ({ voices }));
});

describe('a voice nobody uses', () => {
  it('asks once, sends one request and closes', async () => {
    await mount(designed);
    openDelete();
    expect(dialog()).toHaveTextContent('Delete Harbour?');
    expect(dialog()).toHaveTextContent(
      'Castwright first checks which characters use this voice. If any do, you’ll see them before anything is deleted.'.replace(
        '’',
        "'",
      ),
    );
    expect(dialog()).toHaveTextContent("This can't be undone.");
    expect(no()).toHaveTextContent('Cancel');
    expect(yes()).toHaveTextContent('Delete voice');
    expect(dialog()).toHaveFocus();
    expect(deleteVoiceLibrary).not.toHaveBeenCalled();

    await press();
    closed();
    expect(deleteVoiceLibrary).toHaveBeenCalledTimes(1);
    expect(deleteVoiceLibrary).toHaveBeenCalledWith('lib-1', {});
    expect(screen.queryByTestId('voice-library-card-lib-1')).not.toBeInTheDocument();
    /* The card is gone, so focus goes to the section. */
    expect(screen.getByTestId('my-voices-section')).toHaveFocus();
  });

  it('closes when the voice is already gone', async () => {
    deleteVoiceLibrary.mockImplementation(async () => {
      voices = [];
      throw Object.assign(new Error('No such voice.'), { code: 'not_found' });
    });
    await mount(designed);
    openDelete();
    await press();
    closed();
  });
});

describe('a voice in use', () => {
  const two = [
    use('Tides', 'Wren'),
    use('Ebb', 'Oak', { viaCopy: { voiceUuid: 'lib-c', name: 'Mum (old)' } }),
    use('Tides', 'Bram', { viaLink: { bookId: 'ebb', characterId: 'oak' } }),
    use('Tides', 'Wren'),
  ];

  it('deletes nothing before the second yes, and lists who loses the voice', async () => {
    deleteVoiceLibrary.mockResolvedValueOnce({ usage: two, usageDigest: 'd1' });
    await mount(designed);
    openDelete();
    await press();

    expect(deleteVoiceLibrary).toHaveBeenCalledTimes(1);
    expect(sent(0)).toEqual({});
    expect(dialog()).toHaveTextContent('Delete Harbour?');
    expect(dialog()).toHaveTextContent('These characters will lose this voice:');
    expect(
      within(dialog())
        .getAllByRole('heading', { level: 4 })
        .map((h) => h.textContent),
    ).toEqual(['Tides', 'Ebb']);
    expect(listed()).toEqual([
      'Wren',
      "Bram — follows another character's voice",
      'Oak — uses the copy "Mum (old)"',
    ]);
    expect(dialog()).toHaveTextContent(
      "They need another voice before you generate more chapters. Chapters you've already made keep their sound until you make them again.",
    );
    expect(dialog()).toHaveTextContent("This can't be undone.");
    expect(no()).toHaveTextContent('Keep voice');
    expect(yes()).toHaveTextContent('Delete voice');
    expect(dialog()).toHaveFocus();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(await axe(screen.getByRole('dialog'))).toHaveNoViolations();

    await press();
    expect(sent(1)).toEqual({ confirm: true, usageDigest: 'd1' });
    closed();
  });

  it('speaks of one character when only one loses it', async () => {
    deleteVoiceLibrary.mockResolvedValueOnce({ usage: [use('Tides', 'Wren')], usageDigest: 'd1' });
    await mount(designed);
    openDelete();
    await press();
    expect(dialog()).toHaveTextContent('This character will lose this voice:');
    expect(dialog()).toHaveTextContent(
      "This character needs another voice before you generate more chapters. Chapters you've already made keep their sound until you make them again.",
    );
    expect(dialog()).not.toHaveTextContent(/\b(she|he)\b/i);
  });

  it.each(['Keep voice', 'Escape', 'the backdrop'])(
    '%s deletes nothing and puts focus back on the Delete button',
    async (way) => {
      deleteVoiceLibrary.mockResolvedValueOnce({ usage: two, usageDigest: 'd1' });
      await mount(designed);
      openDelete();
      await press();
      if (way === 'Keep voice') fireEvent.click(no());
      else if (way === 'Escape') fireEvent.keyDown(window, { key: 'Escape' });
      else fireEvent.click(screen.getByTestId('delete-voice-backdrop'));
      closed();
      expect(deleteVoiceLibrary).toHaveBeenCalledTimes(1);
      expect(cardButton()).toHaveFocus();
    },
  );

  it('shows the new list when it changed, and the next yes sends the new digest', async () => {
    deleteVoiceLibrary
      .mockResolvedValueOnce({ usage: [use('Tides', 'Wren')], usageDigest: 'd1' })
      .mockResolvedValueOnce({
        usage: [use('Tides', 'Wren'), use('Ebb', 'Oak')],
        usageDigest: 'd2',
        listChanged: true,
      });
    await mount(designed);
    openDelete();
    await press();
    await press();

    expect(screen.getByRole('alert')).toHaveTextContent(
      'The list has changed since you opened this window. Check it once more.',
    );
    expect(listed()).toEqual(['Wren', 'Oak']);
    expect(dialog()).toHaveTextContent('These characters will lose this voice:');

    await press();
    expect(sent(2)).toEqual({ confirm: true, usageDigest: 'd2' });
    closed();
  });
});

describe('when it fails', () => {
  const blind = 'The book "Ebb" could not be read, so nothing was deleted.';
  const lost = 'Some of these characters may already have lost the voice.';

  it('says which book could not be read, and starts again from the check', async () => {
    deleteVoiceLibrary
      .mockResolvedValueOnce({ usage: [use('Tides', 'Wren')], usageDigest: 'd1' })
      .mockRejectedValueOnce(Object.assign(new Error(blind), { code: 'scan_blind' }))
      .mockResolvedValueOnce({ usage: [use('Ebb', 'Oak')], usageDigest: 'd2' });
    await mount(designed);
    openDelete();
    await press();
    await press();

    expect(screen.getByRole('alert')).toHaveTextContent(blind);
    expect(screen.getByRole('alert')).toHaveTextContent(lost);
    expect(listed()).toEqual(['Wren']);
    expect(yes()).toBeEnabled();
    expect(dialog()).toHaveFocus();

    await press();
    expect(sent(2)).toEqual({});
    expect(listed()).toEqual(['Oak']);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the first step after a failed check, and claims nobody lost the voice', async () => {
    deleteVoiceLibrary.mockRejectedValueOnce(new Error('The voice could not be deleted.'));
    await mount(designed);
    openDelete();
    await press();
    expect(screen.getByRole('alert')).toHaveTextContent('The voice could not be deleted.');
    expect(screen.getByRole('alert')).not.toHaveTextContent(lost);
    expect(dialog()).toHaveTextContent('Castwright first checks');
    await press();
    closed();
  });

  it('stays when some files could not be erased, and can try again', async () => {
    deleteVoiceLibrary.mockResolvedValueOnce({ deleted: false, artifactPurgeIncomplete: true });
    await mount(designed);
    openDelete();
    await press();
    expect(dialog()).toHaveTextContent(
      'The voice is no longer used, but some of its files could not be erased. Try again to erase them.',
    );
    expect(no()).toHaveTextContent('Close');
    expect(yes()).toHaveTextContent('Delete voice');
    await press();
    expect(sent(1)).toEqual({});
    closed();
  });
});

describe('while a request runs', () => {
  it('ignores a second press, Escape and the backdrop', async () => {
    const request = deferred<unknown>();
    deleteVoiceLibrary.mockReturnValue(request.promise);
    await mount(designed);
    openDelete();
    await press();

    expect(yes()).toBeDisabled();
    expect(no()).toBeDisabled();
    expect(within(dialog()).getByRole('button', { name: 'Close' })).toBeDisabled();
    expect(yes()).toHaveTextContent('Deleting…');

    /* Twice in one batch, past what `disabled` stops. */
    await press();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByTestId('delete-voice-backdrop'));
    expect(dialog()).toBeInTheDocument();
    expect(deleteVoiceLibrary).toHaveBeenCalledTimes(1);

    await act(async () => request.resolve({ deleted: true }));
    closed();
  });

  it('sends one request for two presses that land before it is redrawn', async () => {
    deleteVoiceLibrary.mockReturnValue(new Promise(() => {}));
    await mount(designed);
    openDelete();
    const button = yes();
    await act(async () => {
      button.click();
      button.click();
    });
    expect(deleteVoiceLibrary).toHaveBeenCalledTimes(1);
  });
});

describe('what the first step names', () => {
  it('names a clone’s recording and its copies', async () => {
    await mount(clone, copy('lib-c1', 'Mum soft'), copy('lib-c2', 'Mum loud'));
    openDelete('lib-clone');
    expect(dialog()).toHaveTextContent(
      'The recording and the voice built from it are deleted too.',
    );
    expect(dialog()).toHaveTextContent(/So are its copies: Mum (soft, Mum loud|loud, Mum soft)\./);
  });

  it('names no copies for a clone without any, and no recording for a designed voice', async () => {
    await mount(clone, designed);
    openDelete('lib-clone');
    expect(dialog()).toHaveTextContent('The recording');
    expect(dialog()).not.toHaveTextContent('copies');
    fireEvent.click(no());
    openDelete('lib-1');
    expect(dialog()).not.toHaveTextContent('recording');
    expect(dialog()).not.toHaveTextContent('copies');
  });

  it('does not say a saved copy takes a recording with it', async () => {
    await mount(copy('lib-c1', 'Mum soft'), clone);
    openDelete('lib-c1');
    expect(dialog()).not.toHaveTextContent('recording');
  });
});

describe('the card button', () => {
  it('is on a designed, a cloned and a revoked card, named after the voice, and last', async () => {
    await mount(designed, clone, revoked);
    for (const entry of [designed, clone, revoked]) {
      const button = cardButton(entry.voiceUuid);
      expect(button).toHaveAccessibleName(`Delete ${entry.name}`);
      expect(button).toHaveTextContent('Delete');
      expect(button.parentElement?.lastElementChild).toBe(button);
      expect(button.parentElement?.className).toContain('flex-wrap');
    }
    openDelete('lib-gone');
    await waitFor(() => expect(dialog()).toHaveTextContent('Delete Gran?'));
  });
});

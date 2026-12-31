import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router';
import type { UpdateStatus } from '../lib/types';

/* useAppInfo → a fixed running version; a test may override `appInfo.current`. */
const appInfo = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('../lib/use-app-info', () => ({
  useAppInfo: () => ({ info: appInfo.current, error: null, refresh: vi.fn() }),
}));

/* api.getUpdateStatus is the only api call the card makes on mount. */
const h = vi.hoisted(() => ({ getUpdateStatus: vi.fn() }));
vi.mock('../lib/api', () => ({ api: { getUpdateStatus: h.getUpdateStatus } }));

import { upgradeSlice } from '../store/upgrade-slice';
import { UpgradeCard } from './upgrade-card';

function renderCard(preloadedState?: { upgrade: ReturnType<typeof upgradeSlice.reducer> }) {
  const store = configureStore({ reducer: { upgrade: upgradeSlice.reducer }, preloadedState });
  return render(
    <Provider store={store}>
      <MemoryRouter>
        <UpgradeCard />
      </MemoryRouter>
    </Provider>,
  );
}

const status = (over: Partial<UpdateStatus>): UpdateStatus => ({
  reachable: true,
  currentVersion: '1.6.0',
  latestVersion: '1.6.0',
  updateAvailable: false,
  url: null,
  ...over,
});

beforeEach(() => {
  appInfo.current = { appVersion: '1.6.0', sidecarVersion: '1.6.0' };
  h.getUpdateStatus.mockReset();
});

describe('UpgradeCard — update-check states', () => {
  it('shows "Update available" + a primary Apply when a newer release exists', async () => {
    h.getUpdateStatus.mockResolvedValue(
      status({ latestVersion: '1.7.0', updateAvailable: true, url: 'https://x/releases/1.7.0' }),
    );
    renderCard();
    await waitFor(() => expect(screen.getByTestId('update-available')).toBeInTheDocument());
    expect(screen.getByTestId('update-available')).toHaveTextContent('v1.7.0');
    expect(screen.getByRole('button')).toHaveTextContent('Apply update package…');
  });

  it('shows "up to date" + a demoted manual-apply when on the latest', async () => {
    h.getUpdateStatus.mockResolvedValue(status({ latestVersion: '1.6.0', updateAvailable: false }));
    renderCard();
    await waitFor(() => expect(screen.getByTestId('up-to-date')).toBeInTheDocument());
    expect(screen.queryByTestId('update-available')).toBeNull();
    expect(screen.getByRole('button')).toHaveTextContent('Apply a package manually…');
  });

  it('FAILS OPEN: an unreachable check shows neither banner, just the manual apply', async () => {
    h.getUpdateStatus.mockResolvedValue(
      status({ reachable: false, latestVersion: null, updateAvailable: false }),
    );
    renderCard();
    // running version always renders; give the effect a tick to settle.
    await waitFor(() => expect(screen.getByText(/You're running/)).toBeInTheDocument());
    expect(screen.queryByTestId('update-available')).toBeNull();
    expect(screen.queryByTestId('up-to-date')).toBeNull();
    expect(screen.getByRole('button')).toHaveTextContent('Apply a package manually…');
  });

  it('does not throw when the check rejects (client-side fail-open)', async () => {
    h.getUpdateStatus.mockRejectedValue(new Error('network'));
    renderCard();
    await waitFor(() => expect(screen.getByText(/You're running/)).toBeInTheDocument());
    expect(screen.queryByTestId('update-available')).toBeNull();
  });
});

describe('UpgradeCard — staged confirm dialog', () => {
  const staged = (over: Record<string, unknown>) => ({
    upgrade: {
      status: 'staged' as const,
      candidate: {
        candidateVersion: '1.7.0',
        runningVersion: '1.6.0',
        reqHash: null,
        requiresPipInstall: false,
        isDowngrade: false,
        ...over,
      },
      serverState: null,
      error: null,
    },
  });

  it('enables Apply for a newer candidate', async () => {
    h.getUpdateStatus.mockResolvedValue(status({}));
    renderCard(staged({}));
    expect(await screen.findByRole('button', { name: 'Apply upgrade' })).toBeEnabled();
    expect(screen.queryByTestId('upgrade-same-version')).toBeNull();
  });

  it('shows links and bold text in the release notes, not their Markdown (#6660)', async () => {
    appInfo.current = {
      appVersion: '1.6.0',
      sidecarVersion: '1.6.0',
      releaseNotes: '# Castwright 1.6.0\n- **Read [the guide](https://example.com/guide) first.** Then go on.',
    };
    h.getUpdateStatus.mockResolvedValue(status({}));
    renderCard(staged({}));
    const link = await screen.findByRole('link', { name: 'the guide' });
    expect(link).toHaveAttribute('href', 'https://example.com/guide');
    expect(screen.getByTestId('upgrade-confirm')).toHaveTextContent('Read the guide first. Then go on.');
  });

  it('disables Apply and says why for a same-version candidate', async () => {
    h.getUpdateStatus.mockResolvedValue(status({}));
    renderCard(staged({ candidateVersion: '1.6.0', isSameVersion: true }));
    expect(await screen.findByRole('button', { name: 'Apply upgrade' })).toBeDisabled();
    expect(screen.getByTestId('upgrade-same-version')).toHaveTextContent('same version');
  });
});

describe('UpgradeCard — in a container', () => {
  const CONTAINER_TEXT =
    'Castwright is running in a container. To update, run docker compose pull, then docker compose up -d. Your library, settings and voices are kept.';
  const newer = status({ latestVersion: '1.7.0', updateAvailable: true, url: 'https://x/releases/1.7.0' });

  it('explains how to update and offers no zip upload when container is true', async () => {
    appInfo.current = { appVersion: '1.6.0', sidecarVersion: '1.6.0', container: true };
    h.getUpdateStatus.mockResolvedValue(newer);
    const { container } = renderCard();
    expect(await screen.findByTestId('update-available')).toHaveTextContent('v1.7.0');
    expect(screen.getByText(CONTAINER_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(/Apply a release package/)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelector('input[type="file"]')).toBeNull();
    expect(screen.getByText(/You're running/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: "See what's new" })).toBeInTheDocument();
  });

  it.each([
    ['false', { appVersion: '1.6.0', container: false }],
    ['absent', { appVersion: '1.6.0' }],
    ['not loaded yet (info is null)', null],
  ])('keeps the zip upload when container is %s', async (_label, info) => {
    appInfo.current = info;
    h.getUpdateStatus.mockResolvedValue(newer);
    const { container } = renderCard();
    await screen.findByTestId('update-available');
    expect(screen.getByRole('button')).toHaveTextContent('Apply update package…');
    expect(container.querySelector('input[type="file"]')).not.toBeNull();
    expect(screen.getByText(/Apply a release package/)).toBeInTheDocument();
    expect(screen.queryByText(CONTAINER_TEXT)).toBeNull();
  });
});

describe('UpgradeCard — on a plain folder (#6595)', () => {
  const PLAIN_TEXT =
    "This copy of Castwright can't update itself. With Pinokio, press Update there. Otherwise, install the new version in a new folder and keep your library.";
  const newer = status({ latestVersion: '1.7.0', updateAvailable: true, url: 'https://x/releases/1.7.0' });

  it('points to the install guide and offers no zip upload', async () => {
    appInfo.current = { appVersion: '1.6.0', sidecarVersion: '1.6.0', plainFolder: true };
    h.getUpdateStatus.mockResolvedValue(newer);
    const { container } = renderCard();
    expect(await screen.findByTestId('update-available')).toHaveTextContent('v1.7.0');
    expect(screen.getByText(PLAIN_TEXT, { exact: false })).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'How to update' });
    expect(link).toHaveAttribute(
      'href',
      'https://github.com/dudarenok-maker/Castwright/blob/main/INSTALL.md#updating',
    );
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByText(/Apply a release package/)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelector('input[type="file"]')).toBeNull();
    expect(screen.getByText(/You're running/)).toBeInTheDocument();
  });

  it('keeps the container text when it is both', async () => {
    appInfo.current = { appVersion: '1.6.0', container: true, plainFolder: true };
    h.getUpdateStatus.mockResolvedValue(newer);
    renderCard();
    await screen.findByTestId('update-available');
    expect(screen.getByText(/running in a container/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'How to update' })).toBeNull();
  });

  it.each([
    ['false', { appVersion: '1.6.0', plainFolder: false }],
    ['absent', { appVersion: '1.6.0' }],
    ['not loaded yet (info is null)', null],
  ])('keeps the zip upload when plainFolder is %s', async (_label, info) => {
    appInfo.current = info;
    h.getUpdateStatus.mockResolvedValue(newer);
    const { container } = renderCard();
    await screen.findByTestId('update-available');
    expect(screen.getByRole('button')).toHaveTextContent('Apply update package…');
    expect(container.querySelector('input[type="file"]')).not.toBeNull();
    expect(screen.queryByRole('link', { name: 'How to update' })).toBeNull();
    expect(screen.queryByText(PLAIN_TEXT, { exact: false })).toBeNull();
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { AppInfo } from '../lib/types';

const h = vi.hoisted(() => ({
  info: null as AppInfo | null,
  error: null as string | null,
  refresh: vi.fn(async () => {}),
}));
vi.mock('../lib/use-app-info', () => ({
  useAppInfo: () => ({ info: h.info, error: h.error, refresh: h.refresh }),
}));

import { KokoroCpuBanner } from './kokoro-cpu-banner';
import { KOKORO_CPU_SENTENCE } from './kokoro-cpu-notice';

const info = (over: Partial<AppInfo>): AppInfo => ({
  appVersion: '1.19.0',
  sidecarVersion: null,
  schemas: {},
  lastSeenAppVersion: null,
  showWhatsNew: false,
  releaseNotes: '',
  ...over,
});

const banner = () => screen.queryByTestId('kokoro-cpu-banner');
const dismiss = () => fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

beforeEach(() => {
  localStorage.clear();
  h.info = null;
  h.error = null;
});
afterEach(() => vi.restoreAllMocks());

describe('KokoroCpuBanner (#6170)', () => {
  it.each(['no-build', 'not-installed', 'not-working'] as const)('says why for %s', (reason) => {
    h.info = info({ kokoroCpuReason: reason });
    render(<KokoroCpuBanner />);
    expect(KOKORO_CPU_SENTENCE[reason]).toBeTruthy();
    expect(banner()).toHaveTextContent(KOKORO_CPU_SENTENCE[reason]);
    expect(screen.queryByRole('button', { name: 'Try the GPU again' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Model Manager' })).toHaveAttribute('href', '#/models');
  });

  it.each([
    ['a null reason', () => info({ kokoroCpuReason: null }), null],
    ['a server without the field', () => info({}), null],
    ['the loading state', () => null, null],
    ['a failed first fetch', () => null, 'Failed to load app info'],
  ])('shows nothing for %s and keeps the dismissal', (_label, makeInfo, error) => {
    h.info = info({ kokoroCpuReason: 'not-installed' });
    const view = render(<KokoroCpuBanner />);
    dismiss();

    h.info = makeInfo();
    h.error = error;
    view.rerender(<KokoroCpuBanner />);
    expect(banner()).not.toBeInTheDocument();
    view.unmount();

    render(<KokoroCpuBanner />);
    expect(banner()).not.toBeInTheDocument();
    expect(localStorage.length).toBe(1);

    h.info = info({ kokoroCpuReason: 'not-installed' });
    h.error = null;
    render(<KokoroCpuBanner />);
    expect(banner()).not.toBeInTheDocument();
  });

  it('stays dismissed after a reload', () => {
    h.info = info({ kokoroCpuReason: 'no-build' });
    const view = render(<KokoroCpuBanner />);
    dismiss();
    expect(banner()).not.toBeInTheDocument();
    view.unmount();

    render(<KokoroCpuBanner />);
    expect(banner()).not.toBeInTheDocument();
  });

  it('shows the same reason again with a new version', () => {
    h.info = info({ kokoroCpuReason: 'not-installed' });
    const view = render(<KokoroCpuBanner />);
    dismiss();

    h.info = info({ kokoroCpuReason: 'not-installed', appVersion: '1.20.0' });
    view.rerender(<KokoroCpuBanner />);
    expect(banner()).toBeInTheDocument();
  });

  it('shows again for another reason', () => {
    h.info = info({ kokoroCpuReason: 'not-installed' });
    const view = render(<KokoroCpuBanner />);
    dismiss();

    h.info = info({ kokoroCpuReason: 'no-build' });
    view.rerender(<KokoroCpuBanner />);
    expect(banner()).toBeInTheDocument();
  });

  it('dismisses for the session when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    h.info = info({ kokoroCpuReason: 'not-installed' });
    render(<KokoroCpuBanner />);
    dismiss();
    expect(banner()).not.toBeInTheDocument();
  });
});

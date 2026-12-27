/* KokoroInstall — CONTROLLED card spec. The idle state is driven by the `status`
   prop; a stubbed fetch drives only the install-job POST/poll. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { KokoroInstall } from './kokoro-install';

const fetchMock = vi.fn();

function jsonResponse(body: unknown, init: { status?: number } = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('KokoroInstall — controlled idle states', () => {
  it('renders weights-missing distinctly (not "not installed")', () => {
    render(<KokoroInstall status={{ state: 'weights-missing', packageBroken: false, packageFault: 'ok' }} />);
    expect(screen.getByText(/voice weights not downloaded/i)).toBeInTheDocument();
    expect(screen.queryByText(/Kokoro is not installed/i)).not.toBeInTheDocument();
  });

  it('renders package-broken as a repair state', () => {
    render(<KokoroInstall status={{ state: 'ready', packageBroken: true, packageFault: 'broken' }} />);
    expect(screen.getByText(/is installed but fails to load/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /repair/i })).toBeInTheDocument();
  });

  it('renders package-missing (disk-only, live probe not yet confirmed) as a repair state', () => {
    render(<KokoroInstall status={{ state: 'package-missing', packageBroken: false, packageFault: 'ok' }} />);
    expect(screen.getByTestId('kokoro-install-package-missing')).toBeInTheDocument();
    expect(screen.getByText(/package needs repair/i)).toBeInTheDocument();
  });

  /* #2010 (Major 2) — packageFault is now the single source of the
     install-vs-repair verb. A live-confirmed "missing" fault must render an
     Install CTA even when the disk-only `state` still says 'ready' — the
     exact "outright regression" cell independent review found: before this
     fix, packageBroken (disk-gated) fired Repair here while the Setup
     checker's matching packageFault === 'missing' copy already said Install,
     contradicting the button. */
  it('a live-confirmed "missing" fault renders Install, not Repair, even when state is still "ready"', () => {
    render(<KokoroInstall status={{ state: 'ready', packageBroken: true, packageFault: 'missing' }} />);
    expect(screen.getByTestId('kokoro-install-missing')).toBeInTheDocument();
    expect(screen.getByText(/Kokoro package is missing/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /install kokoro/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^repair/i })).not.toBeInTheDocument();
  });

  it('a live-confirmed "missing" fault takes priority over the disk-only package-missing branch too', () => {
    render(<KokoroInstall status={{ state: 'package-missing', packageBroken: false, packageFault: 'missing' }} />);
    expect(screen.getByTestId('kokoro-install-missing')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /install kokoro/i })).toBeInTheDocument();
  });

  it('renders ready as installed', () => {
    render(<KokoroInstall status={{ state: 'ready', packageBroken: false, packageFault: 'ok' }} />);
    expect(screen.getByText(/Kokoro is installed/i)).toBeInTheDocument();
  });

  it('renders not-installed with an install CTA', () => {
    render(<KokoroInstall status={{ state: 'not-installed', packageBroken: false, packageFault: 'ok' }} />);
    expect(screen.getByRole('button', { name: /Install Kokoro/i })).toBeInTheDocument();
  });

  it('Re-check on the ready card calls onInstalled (parent refetches models-status)', () => {
    const onInstalled = vi.fn();
    render(
      <KokoroInstall
        status={{ state: 'ready', packageBroken: false, packageFault: 'ok' }}
        onInstalled={onInstalled}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /re-check/i }));
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });
});

describe('KokoroInstall — install job', () => {
  it('clicking Install POSTs /install and renders the job card with the step text', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ id: '1', status: 'installing', step: 'Downloading Kokoro weights', error: null }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<KokoroInstall status={{ state: 'not-installed', packageBroken: false, packageFault: 'ok' }} />);
    fireEvent.click(screen.getByRole('button', { name: /install kokoro/i }));
    await waitFor(() => expect(screen.getByTestId('kokoro-install-job')).toBeInTheDocument());
    expect(screen.getByText(/Downloading Kokoro weights/i)).toBeInTheDocument();
  });

  it('calls onInstalled when a poll flips to installed', async () => {
    const onInstalled = vi.fn();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ id: '42', status: 'installing', step: 'Downloading…', error: null }),
        );
      }
      if (url.includes('/install/42')) {
        return Promise.resolve(jsonResponse({ id: '42', status: 'installed', step: null, error: null }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(
      <KokoroInstall
        status={{ state: 'not-installed', packageBroken: false, packageFault: 'ok' }}
        onInstalled={onInstalled}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /install kokoro/i }));
    await waitFor(() => expect(onInstalled).toHaveBeenCalledTimes(1), { timeout: 5000 });
  });

  it('renders the error card with a retry button on a failed job', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ id: '1', status: 'error', step: null, error: 'download failed' }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<KokoroInstall status={{ state: 'not-installed', packageBroken: false, packageFault: 'ok' }} />);
    fireEvent.click(screen.getByRole('button', { name: /install kokoro/i }));
    await waitFor(() => expect(screen.getByTestId('kokoro-install-error')).toBeInTheDocument());
    expect(screen.getByText(/download failed/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });
});

/* #6170 — Kokoro on the CPU. */
describe('KokoroInstall — Kokoro on the CPU', () => {
  const ready = { state: 'ready', packageBroken: false, packageFault: 'ok' } as const;
  const couldNot =
    'The GPU support could not be installed. Check your internet connection and free disk space, then try again. The server log has the details.';
  const tryAgain = { name: 'Try the GPU again' };

  function stubJob(ortOutcome: string, status: 'installed' | 'error' = 'installed') {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({ id: '1', status, step: null, error: status === 'error' ? 'download failed' : null, ortOutcome }),
      ),
    );
  }

  it('says it runs on the CPU on this machine for no-build, with no button', () => {
    render(<KokoroInstall status={ready} cpuReason="no-build" />);
    expect(screen.getByText('It runs on the CPU on this machine.')).toBeInTheDocument();
    expect(screen.queryByRole('button', tryAgain)).not.toBeInTheDocument();
  });

  it('says it runs on the CPU for now for not-installed, with the button', () => {
    render(<KokoroInstall status={ready} cpuReason="not-installed" />);
    expect(screen.getByText('It runs on the CPU for now.')).toBeInTheDocument();
    expect(screen.getByRole('button', tryAgain)).toHaveClass('min-h-[44px]');
  });

  it('says it could not use the graphics card for not-working, with no button (#6319)', () => {
    render(<KokoroInstall status={ready} cpuReason="not-working" />);
    expect(
      screen.getByText(
        'Kokoro runs on the CPU, which is slower, because it could not use the graphics card. The server log has the details.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', tryAgain)).not.toBeInTheDocument();
  });

  it('says nothing about the CPU for a null reason', () => {
    render(<KokoroInstall status={ready} cpuReason={null} />);
    expect(screen.queryByText(/runs on the CPU/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', tryAgain)).not.toBeInTheDocument();
  });

  it('Try the GPU again POSTs the install job', async () => {
    stubJob('swapped');
    render(<KokoroInstall status={ready} cpuReason="not-installed" />);
    fireEvent.click(screen.getByRole('button', tryAgain));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/kokoro/install', { method: 'POST' }),
    );
  });

  it('shows why a retry failed when the job cannot start', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { status: 500 }));
    render(<KokoroInstall status={ready} cpuReason="not-installed" />);
    fireEvent.click(screen.getByRole('button', tryAgain));
    expect(await screen.findByText('start failed: HTTP 500')).toBeInTheDocument();
  });

  it.each([
    ['not-installed', 'cpu-fallback', true],
    ['not-installed', 'swapped', false],
    ['not-installed', 'runtime-outdated', false],
    ['no-build', 'cpu-fallback', false],
    ['not-working', 'cpu-fallback', false],
  ] as const)('after a %s job that ended %s, the failure sentence shows: %s', async (reason, outcome, shown) => {
    stubJob(outcome);
    const { rerender } = render(<KokoroInstall status={ready} cpuReason="not-installed" />);
    fireEvent.click(screen.getByRole('button', tryAgain));
    await waitFor(() => expect(screen.getByRole('button', tryAgain)).toBeEnabled());
    rerender(<KokoroInstall status={ready} cpuReason={reason} />);
    expect(screen.queryByText(couldNot) !== null).toBe(shown);
  });

  it('says to rebuild after a retry on a runtime older than the app (#6319)', async () => {
    stubJob('runtime-outdated');
    render(<KokoroInstall status={ready} cpuReason="not-installed" />);
    fireEvent.click(screen.getByRole('button', tryAgain));
    expect(
      await screen.findByText(
        'The voice engine runtime is older than the app. Rebuild it in the Model Manager to use the graphics card.',
        undefined,
        { timeout: 4000 },
      ),
    ).toBeInTheDocument();
  });

  it('adds the failure sentence to a failed job that ended cpu-fallback', async () => {
    stubJob('cpu-fallback', 'error');
    render(<KokoroInstall status={ready} cpuReason="not-installed" />);
    fireEvent.click(screen.getByRole('button', tryAgain));
    expect(await screen.findByText(couldNot)).toBeInTheDocument();
  });

  /* The server says whether the job was a GPU retry and whether Kokoro still
     works; the card does not work it out from the CPU reason. */
  function stubFailedJob(error: string, facts: { gpuRetry: boolean; kokoroUsable: boolean | null }) {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({ id: '1', status: 'error', step: null, error, ortOutcome: null, ...facts }),
      ),
    );
  }

  it.each(['not-installed', null] as const)(
    'keeps the installed card after a failed retry that left Kokoro working (reason %s)',
    async (reason) => {
      const refusal = 'Cannot install while a chapter is being generated.';
      stubFailedJob(refusal, { gpuRetry: true, kokoroUsable: true });
      const onInstalled = vi.fn();
      const { rerender } = render(
        <KokoroInstall status={ready} cpuReason="not-installed" onInstalled={onInstalled} />,
      );
      fireEvent.click(screen.getByRole('button', tryAgain));
      expect(await screen.findByText(refusal)).toBeInTheDocument();
      rerender(<KokoroInstall status={ready} cpuReason={reason} onInstalled={onInstalled} />);
      expect(screen.getByTestId('kokoro-install-ready')).toBeInTheDocument();
      expect(screen.getByText(refusal)).toBeInTheDocument();
      expect(screen.queryByText('Kokoro install failed')).not.toBeInTheDocument();
      if (reason) expect(screen.getByRole('button', tryAgain)).toBeEnabled();
      expect(onInstalled).not.toHaveBeenCalled();
    },
  );

  /* A status that now names a package fault outranks the job: Re-check on the
     installed card restarts the voice engine in the Model Manager. */
  it.each([
    ['broken', { state: 'ready', packageBroken: true, packageFault: 'broken' }, 'repair'],
    ['missing', { state: 'ready', packageBroken: true, packageFault: 'missing' }, 'missing'],
    [
      'missing on disk',
      { state: 'package-missing', packageBroken: false, packageFault: 'ok' },
      'package-missing',
    ],
  ] as const)(
    'drops the installed card for that job once the status says the package is %s',
    async (_name, status, card) => {
      const refusal = 'Cannot install while a chapter is being generated.';
      stubFailedJob(refusal, { gpuRetry: true, kokoroUsable: true });
      const { rerender } = render(<KokoroInstall status={ready} cpuReason="not-installed" />);
      fireEvent.click(screen.getByRole('button', tryAgain));
      await screen.findByText(refusal);
      rerender(<KokoroInstall status={status} cpuReason={null} />);
      expect(screen.getByTestId(`kokoro-install-${card}`)).toBeInTheDocument();
      expect(screen.queryByTestId('kokoro-install-ready')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Re-check' })).not.toBeInTheDocument();
    },
  );

  it.each([
    ['a retry that left Kokoro broken', { gpuRetry: true, kokoroUsable: false }],
    ['a retry that cannot say', { gpuRetry: true, kokoroUsable: null }],
    ['a job that was not a retry', { gpuRetry: false, kokoroUsable: true }],
  ] as const)('shows the failure card after %s, and calls nothing', async (_name, facts) => {
    stubFailedJob('Kokoro cannot load until it is repaired.', facts);
    const onInstalled = vi.fn();
    render(<KokoroInstall status={ready} cpuReason="not-installed" onInstalled={onInstalled} />);
    fireEvent.click(screen.getByRole('button', tryAgain));
    expect(await screen.findByText('Kokoro install failed')).toBeInTheDocument();
    expect(screen.queryByTestId('kokoro-install-ready')).not.toBeInTheDocument();
    expect(onInstalled).not.toHaveBeenCalled();
  });
});

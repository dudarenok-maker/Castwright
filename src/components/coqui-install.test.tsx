/* CoquiInstall — CONTROLLED card spec. The idle state is driven by the `status`
   prop; a stubbed fetch drives only the install-job POST/poll. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { CoquiInstall } from './coqui-install';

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

describe('CoquiInstall — controlled idle states', () => {
  it('renders ready as installed', () => {
    render(<CoquiInstall status={{ state: 'ready', packageBroken: false, packageFault: 'ok' }} />);
    expect(screen.getByText(/Coqui XTTS v2 is installed/i)).toBeInTheDocument();
  });

  it('Re-check on the ready card calls onInstalled (parent refetches models-status)', () => {
    const onInstalled = vi.fn();
    render(
      <CoquiInstall
        status={{ state: 'ready', packageBroken: false, packageFault: 'ok' }}
        onInstalled={onInstalled}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /re-check/i }));
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });

  it('renders the install card (with value/difference copy) when not installed', () => {
    render(<CoquiInstall status={{ state: 'not-installed', packageBroken: false, packageFault: 'ok' }} />);
    expect(screen.getByRole('button', { name: /install coqui xtts v2/i })).toBeInTheDocument();
    expect(screen.getByText(/zero-shot voice cloning/i)).toBeInTheDocument();
  });

  it('renders weights-missing distinctly (not "not installed")', () => {
    render(<CoquiInstall status={{ state: 'weights-missing', packageBroken: false, packageFault: 'ok' }} />);
    expect(screen.getByText(/voice weights not downloaded/i)).toBeInTheDocument();
    expect(screen.queryByText(/Coqui XTTS v2 is not installed/i)).not.toBeInTheDocument();
  });

  it('renders package-broken as a repair state', () => {
    render(<CoquiInstall status={{ state: 'ready', packageBroken: true, packageFault: 'broken' }} />);
    expect(screen.getByText(/is installed but fails to load/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /repair/i })).toBeInTheDocument();
  });

  /* #2010 (Major 2) — see kokoro-install.test.tsx's identical case: a
     live-confirmed "missing" fault must render Install, not Repair, even
     when the disk-only `state` still says 'ready'. */
  it('a live-confirmed "missing" fault renders Install, not Repair, even when state is still "ready"', () => {
    render(<CoquiInstall status={{ state: 'ready', packageBroken: true, packageFault: 'missing' }} />);
    expect(screen.getByTestId('coqui-install-missing')).toBeInTheDocument();
    expect(screen.getByText(/Coqui package is missing/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /install coqui xtts v2/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^repair/i })).not.toBeInTheDocument();
  });
});

describe('CoquiInstall — install job', () => {
  it('clicking Install POSTs /install and renders the job card with the step text', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ id: '1', status: 'installing', step: 'Pre-fetching XTTS v2', error: null }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<CoquiInstall status={{ state: 'not-installed', packageBroken: false, packageFault: 'ok' }} />);
    fireEvent.click(screen.getByRole('button', { name: /install coqui xtts v2/i }));
    await waitFor(() => expect(screen.getByTestId('coqui-install-job')).toBeInTheDocument());
    expect(screen.getByText(/Pre-fetching XTTS v2/i)).toBeInTheDocument();
  });

  it('renders the error card with a retry button on a failed job', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ id: '1', status: 'error', step: null, error: 'pre-fetch failed' }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<CoquiInstall status={{ state: 'not-installed', packageBroken: false, packageFault: 'ok' }} />);
    fireEvent.click(screen.getByRole('button', { name: /install coqui xtts v2/i }));
    await waitFor(() => expect(screen.getByTestId('coqui-install-error')).toBeInTheDocument());
    expect(screen.getByText(/pre-fetch failed/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });
});

describe('CoquiInstall — runs on the processor (#6605)', () => {
  const states = [
    { state: 'not-installed', packageBroken: false, packageFault: 'ok' },
    { state: 'weights-missing', packageBroken: false, packageFault: 'ok' },
    { state: 'ready', packageBroken: false, packageFault: 'ok' },
  ] as const;

  it.each(states)('adds the slow note to the $state card', (status) => {
    render(<CoquiInstall status={status} runsOnCpu />);
    expect(screen.getByTestId('coqui-cpu-slow')).toHaveTextContent(/processor.*slow/i);
  });

  it.each(states)('adds no note to the $state card otherwise', (status) => {
    render(<CoquiInstall status={status} />);
    expect(screen.queryByTestId('coqui-cpu-slow')).not.toBeInTheDocument();
  });

  it('drops the graphics-memory requirement when it will not use graphics', () => {
    const { rerender } = render(<CoquiInstall status={states[0]} />);
    expect(screen.getByText(/VRAM/)).toBeInTheDocument();
    rerender(<CoquiInstall status={states[0]} runsOnCpu />);
    expect(screen.queryByText(/VRAM/)).not.toBeInTheDocument();
  });
});

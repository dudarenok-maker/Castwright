/* QwenInstall — CONTROLLED card spec. The idle state is driven by the `status`
   prop; a stubbed fetch drives only the install-job POST/poll. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { QwenInstall } from './qwen-install';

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

describe('QwenInstall — controlled idle states', () => {
  it('renders ready as installed', () => {
    render(<QwenInstall status={{ state: 'ready', packageBroken: false, packageFault: 'ok' }} />);
    expect(screen.getByText(/Qwen3-TTS is installed/i)).toBeInTheDocument();
  });

  it('Re-check on the ready card calls onInstalled (parent refetches models-status)', () => {
    const onInstalled = vi.fn();
    render(
      <QwenInstall
        status={{ state: 'ready', packageBroken: false, packageFault: 'ok' }}
        onInstalled={onInstalled}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /re-check/i }));
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });

  it('renders weights-missing distinctly (not "not installed")', () => {
    render(<QwenInstall status={{ state: 'weights-missing', packageBroken: false, packageFault: 'ok' }} />);
    expect(screen.getByText(/voice weights not downloaded/i)).toBeInTheDocument();
    expect(screen.queryByText(/Qwen3-TTS is not installed/i)).not.toBeInTheDocument();
  });

  it('renders package-broken as a repair state', () => {
    render(<QwenInstall status={{ state: 'ready', packageBroken: true, packageFault: 'broken' }} />);
    expect(screen.getByText(/is installed but fails to load/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /repair/i })).toBeInTheDocument();
  });

  /* #2010 (Major 2) — see kokoro-install.test.tsx's identical case: a
     live-confirmed "missing" fault must render Install, not Repair, even
     when the disk-only `state` still says 'ready'. */
  it('a live-confirmed "missing" fault renders Install, not Repair, even when state is still "ready"', () => {
    render(<QwenInstall status={{ state: 'ready', packageBroken: true, packageFault: 'missing' }} />);
    expect(screen.getByTestId('qwen-install-missing')).toBeInTheDocument();
    expect(screen.getByText(/Qwen package is missing/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /install qwen3-tts/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^repair/i })).not.toBeInTheDocument();
  });

  it('renders not-installed with an install CTA', () => {
    render(<QwenInstall status={{ state: 'not-installed', packageBroken: false, packageFault: 'ok' }} />);
    expect(screen.getByRole('button', { name: /install qwen3-tts/i })).toBeInTheDocument();
  });
});

describe('QwenInstall — install job', () => {
  it('clicking Install POSTs /install and renders the job card with the step text', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ id: '1', status: 'installing', step: 'Pre-fetching models', error: null }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<QwenInstall status={{ state: 'not-installed', packageBroken: false, packageFault: 'ok' }} />);
    fireEvent.click(screen.getByRole('button', { name: /install qwen3-tts/i }));
    await waitFor(() => expect(screen.getByTestId('qwen-install-job')).toBeInTheDocument());
    expect(screen.getByText(/Pre-fetching models/i)).toBeInTheDocument();
  });

  it('renders the error card with a retry button on a failed job', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ id: '1', status: 'error', step: null, error: 'pip failed' }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<QwenInstall status={{ state: 'not-installed', packageBroken: false, packageFault: 'ok' }} />);
    fireEvent.click(screen.getByRole('button', { name: /install qwen3-tts/i }));
    await waitFor(() => expect(screen.getByTestId('qwen-install-error')).toBeInTheDocument());
    expect(screen.getByText(/pip failed/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });
});

describe('QwenInstall on a CPU runtime (#433)', () => {
  it.each(['not-installed', 'weights-missing', 'package-missing'] as const)(
    'says Qwen needs a graphics card instead of offering it (%s)',
    (state) => {
      render(<QwenInstall status={{ state, packageBroken: false, packageFault: 'ok' }} cpuRuntime />);
      expect(screen.getByTestId('qwen-install-needs-gpu')).toHaveTextContent(/needs a graphics card/i);
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    },
  );

  it('still shows an installed Qwen as installed', () => {
    render(
      <QwenInstall status={{ state: 'ready', packageBroken: false, packageFault: 'ok' }} cpuRuntime />,
    );
    expect(screen.getByTestId('qwen-install-ready')).toBeInTheDocument();
  });
});

/* #433 review — one failed poll must not freeze the progress card. */
describe('QwenInstall — a poll that fails', () => {
  const running = { id: '1', status: 'installing', step: 'Pre-fetching models', error: null };
  const notInstalled = { state: 'not-installed' as const, packageBroken: false, packageFault: 'ok' as const };
  const tick = () => act(() => vi.advanceTimersByTimeAsync(1_500));

  function stubPolls(...answers: Array<() => Promise<Response>>) {
    const polls = vi.fn();
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return Promise.resolve(jsonResponse(running));
      polls();
      return (answers.length > 1 ? answers.shift()! : answers[0]!)();
    });
    return polls;
  }
  const ok = (body: unknown) => () => Promise.resolve(jsonResponse(body));
  const down = () => Promise.reject(new TypeError('Failed to fetch'));

  async function install() {
    fireEvent.click(screen.getByRole('button', { name: /install qwen3-tts/i }));
    await act(() => vi.advanceTimersByTimeAsync(0));
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps polling after a network error, says so, and finishes', async () => {
    const onInstalled = vi.fn();
    stubPolls(down, down, ok(running), ok({ ...running, status: 'installed' }));
    render(<QwenInstall status={notInstalled} onInstalled={onInstalled} />);
    await install();
    await tick();
    expect(screen.getByTestId('qwen-install-job')).toHaveTextContent(/connection lost.*retrying/i);
    await tick();
    await tick();
    expect(screen.getByTestId('qwen-install-job')).not.toHaveTextContent(/connection lost/i);
    await tick();
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });

  it('drops a job the server no longer knows and asks the parent to re-read', async () => {
    const onInstalled = vi.fn();
    const polls = stubPolls(() => Promise.resolve(jsonResponse({ error: 'no' }, { status: 404 })));
    render(<QwenInstall status={notInstalled} onInstalled={onInstalled} />);
    await install();
    await tick();
    await tick();
    expect(screen.getByTestId('qwen-install-not-detected')).toBeInTheDocument();
    expect(onInstalled).toHaveBeenCalledTimes(1);
    expect(polls).toHaveBeenCalledTimes(1);
  });
});

/* VenvBootstrap — CONTROLLED card spec. The idle state is driven by the `status`
   prop; a stubbed fetch drives only the bootstrap-job POST/poll. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { VenvBootstrap } from './venv-bootstrap';
import { KOKORO_CPU_SENTENCE } from './kokoro-cpu-notice';

const fetchMock = vi.fn();

const appInfo = vi.hoisted(() => ({ value: null as { plainFolder?: boolean } | null }));
vi.mock('../lib/use-app-info', () => ({
  useAppInfo: () => ({ info: appInfo.value, error: null, refresh: async () => {} }),
}));

function jsonResponse(body: unknown, init: { status?: number } = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  appInfo.value = { plainFolder: true };
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('VenvBootstrap — controlled idle states', () => {
  it('renders the "Set up" button when pythonFound true and runtime absent', () => {
    render(
      <VenvBootstrap status={{ installedOnDisk: false, pythonFound: true, process: 'down' }} />,
    );
    expect(screen.getByTestId('venv-bootstrap-setup')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /set up the voice engine runtime/i }),
    ).toBeInTheDocument();
  });

  it('renders manual instructions when pythonFound false and runtime absent', () => {
    render(
      <VenvBootstrap status={{ installedOnDisk: false, pythonFound: false, process: 'down' }} />,
    );
    expect(screen.getByTestId('venv-bootstrap-manual')).toBeInTheDocument();
    // decision-Z: both Windows and macOS/Linux instructions must be visible
    // #6602: the setup script, not a hand-made venv (that left Kokoro on the CPU).
    expect(
      screen.getByText('node server\\tts-sidecar\\scripts\\bootstrap-venv.mjs py -3.12'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('node server/tts-sidecar/scripts/bootstrap-venv.mjs python3.12'),
    ).toBeInTheDocument();
    const card = screen.getByTestId('venv-bootstrap-manual');
    expect(card).toHaveTextContent('from the Castwright folder');
    expect(card).toHaveTextContent('$env:ACCELERATOR = "cpu"');
    expect(card).toHaveTextContent('ACCELERATOR=cpu in front of the command');
    expect(card).toHaveTextContent('If server/tts-sidecar/.venv already exists, delete it first.');
    expect(card).toHaveTextContent('no lspci, or on WSL, put ACCELERATOR=nvidia');
    expect(card).not.toHaveTextContent('pip install');
    expect(card).toHaveTextContent('then press Re-check');
    expect(screen.getByRole('button', { name: /re-check/i })).toBeInTheDocument();
  });

  /* #6602 — on a releases/ install a hand-built .venv is ignored, so no command;
     the same until the install kind is known. */
  it.each([
    ['a release install', { plainFolder: false }],
    ['an unknown install kind', null],
  ])('%s: says to install Python and Re-check, with no command', (_name, info) => {
    appInfo.value = info;
    render(
      <VenvBootstrap status={{ installedOnDisk: false, pythonFound: false, process: 'down' }} />,
    );
    const card = screen.getByTestId('venv-bootstrap-manual');
    expect(card).toHaveTextContent('then press Re-check');
    expect(card).toHaveTextContent('restart Castwright');
    expect(card).not.toHaveTextContent('bootstrap-venv');
    expect(screen.getByRole('button', { name: /re-check/i })).toBeInTheDocument();
  });

  it('renders the ready card when installedOnDisk', () => {
    render(
      <VenvBootstrap status={{ installedOnDisk: true, pythonFound: true, process: 'ready' }} />,
    );
    expect(screen.getByTestId('venv-bootstrap-ready')).toBeInTheDocument();
    expect(screen.getByText(/voice engine runtime ready/i)).toBeInTheDocument();
  });

  it('Re-check on the ready card calls onBootstrapped', () => {
    const onBootstrapped = vi.fn();
    render(
      <VenvBootstrap
        status={{ installedOnDisk: true, pythonFound: true, process: 'ready' }}
        onBootstrapped={onBootstrapped}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /re-check/i }));
    expect(onBootstrapped).toHaveBeenCalledTimes(1);
  });
});

describe('VenvBootstrap — bootstrap job', () => {
  it('clicking "Set up" POSTs bootstrap and renders the job progress card', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/bootstrap') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ id: '1', status: 'bootstrapping', step: 'Creating virtual environment', error: null }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(
      <VenvBootstrap status={{ installedOnDisk: false, pythonFound: true, process: 'down' }} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /set up the voice engine runtime/i }));
    await waitFor(() => expect(screen.getByTestId('venv-bootstrap-job')).toBeInTheDocument());
    expect(screen.getByText(/Creating virtual environment/i)).toBeInTheDocument();
  });

  /* fe-57 (#1883) regression. This component declared `status: 'installing'` —
     a value venv-bootstrap.ts NEVER emits ('installing' is the sibling
     ollama/coqui/kokoro vocabulary). The in-progress branch therefore never
     matched in production and the progress card never rendered during a real
     multi-minute bootstrap; these tests passed only because they mocked the
     fictional status too. Both REAL pre-terminal states must render the card. */
  it.each(['detecting', 'bootstrapping'])(
    'renders the progress card for the real pre-terminal status %s',
    async (status) => {
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes('/bootstrap') && init?.method === 'POST') {
          return Promise.resolve(jsonResponse({ id: '7', status, step: 'Working…', error: null }));
        }
        return Promise.resolve(jsonResponse({}));
      });
      render(
        <VenvBootstrap status={{ installedOnDisk: false, pythonFound: true, process: 'down' }} />,
      );
      fireEvent.click(screen.getByRole('button', { name: /set up the voice engine runtime/i }));
      await waitFor(() => expect(screen.getByTestId('venv-bootstrap-job')).toBeInTheDocument());
      expect(screen.getByTestId('venv-bootstrap-job')).toHaveAttribute('data-job-status', status);
    },
  );

  it('calls onBootstrapped when a poll flips to installed', async () => {
    const onBootstrapped = vi.fn();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/bootstrap') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ id: '42', status: 'bootstrapping', step: 'Installing packages…', error: null }),
        );
      }
      if (url.includes('/bootstrap/42')) {
        return Promise.resolve(jsonResponse({ id: '42', status: 'installed', step: null, error: null }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(
      <VenvBootstrap
        status={{ installedOnDisk: false, pythonFound: true, process: 'down' }}
        onBootstrapped={onBootstrapped}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /set up the voice engine runtime/i }));
    await waitFor(() => expect(onBootstrapped).toHaveBeenCalledTimes(1), { timeout: 5000 });
  });

  it('renders the error card with a retry button on a failed job', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/bootstrap') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ id: '1', status: 'error', step: null, error: 'pip install failed' }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(
      <VenvBootstrap status={{ installedOnDisk: false, pythonFound: true, process: 'down' }} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /set up the voice engine runtime/i }));
    await waitFor(() => expect(screen.getByTestId('venv-bootstrap-error')).toBeInTheDocument());
    expect(screen.getByText(/pip install failed/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });

  /* Regression (#1647): a failed bootstrap job while the venv is actually present
     on disk must show the green ready state, not "Setup failed". The disk truth
     (observed on the next 30s status refetch) wins over the stale error job. */
  it('ready-on-disk takes precedence over a stale error job', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/bootstrap') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ id: '1', status: 'error', step: null, error: 'pip install failed' }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    const { rerender } = render(
      <VenvBootstrap status={{ installedOnDisk: false, pythonFound: true, process: 'down' }} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /set up the voice engine runtime/i }));
    await waitFor(() => expect(screen.getByTestId('venv-bootstrap-error')).toBeInTheDocument());

    rerender(
      <VenvBootstrap status={{ installedOnDisk: true, pythonFound: true, process: 'ready' }} />,
    );
    expect(screen.getByTestId('venv-bootstrap-ready')).toBeInTheDocument();
    expect(screen.queryByTestId('venv-bootstrap-error')).not.toBeInTheDocument();
  });
});

/* #433 review — one failed poll must not freeze the progress card. */
describe('VenvBootstrap — a poll that fails', () => {
  const running = { id: '1', status: 'bootstrapping', step: 'Installing packages…', error: null, startedAt: 100 };
  const absent = { installedOnDisk: false, pythonFound: true, process: 'down' as const };
  const tick = () => act(() => vi.advanceTimersByTimeAsync(1_500));

  /** The POST answers `running`; each poll takes the next answer. */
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
  const http = (status: number) => () => Promise.resolve(jsonResponse({ error: 'no' }, { status }));

  async function setUp() {
    fireEvent.click(screen.getByRole('button', { name: /set up the voice engine runtime/i }));
    await act(() => vi.advanceTimersByTimeAsync(0));
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['a network error', down],
    ['a 503', http(503)],
    ['a timed-out request', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
  ])('keeps polling after %s, says so, and finishes', async (_name, failure) => {
    const onBootstrapped = vi.fn();
    stubPolls(failure, failure, ok(running), ok({ ...running, status: 'installed' }));
    render(<VenvBootstrap status={absent} onBootstrapped={onBootstrapped} />);
    await setUp();
    await tick();
    expect(screen.getByTestId('venv-bootstrap-job')).toHaveTextContent(/connection lost.*retrying/i);
    await tick();
    expect(screen.getByTestId('venv-bootstrap-job')).toHaveTextContent(/connection lost.*retrying/i);
    await tick();
    expect(screen.getByTestId('venv-bootstrap-job')).not.toHaveTextContent(/connection lost/i);
    await tick();
    expect(onBootstrapped).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('venv-bootstrap-ready')).toBeInTheDocument();
  });

  it('gives each poll a timeout signal', async () => {
    stubPolls(ok(running));
    render(<VenvBootstrap status={absent} />);
    await setUp();
    await tick();
    expect(fetchMock.mock.calls[1]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([401, 403])('stops polling on a %s and says to pair again', async (status) => {
    const onBootstrapped = vi.fn();
    const polls = stubPolls(http(status));
    render(<VenvBootstrap status={absent} onBootstrapped={onBootstrapped} />);
    await setUp();
    await tick();
    await tick();
    await tick();
    expect(polls).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('venv-bootstrap-error')).toHaveTextContent(
      /no longer authorized.*paired again/i,
    );
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(onBootstrapped).not.toHaveBeenCalled();
  });

  it('drops a job the server no longer knows, and only a newer one comes back', async () => {
    const onBootstrapped = vi.fn();
    const polls = stubPolls(http(404));
    const { rerender } = render(<VenvBootstrap status={absent} onBootstrapped={onBootstrapped} />);
    await setUp();
    await tick();
    expect(onBootstrapped).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('venv-bootstrap-setup')).toBeInTheDocument();

    /* The parent's last models-status may still name the job just dropped. */
    rerender(
      <VenvBootstrap status={{ ...absent, job: { ...running } as never }} onBootstrapped={onBootstrapped} />,
    );
    await tick();
    expect(screen.queryByTestId('venv-bootstrap-job')).not.toBeInTheDocument();
    expect(polls).toHaveBeenCalledTimes(1);

    /* A restarted server numbers from 1 again; the start time tells them apart. */
    rerender(
      <VenvBootstrap
        status={{ ...absent, job: { ...running, startedAt: 200 } as never }}
        onBootstrapped={onBootstrapped}
      />,
    );
    expect(screen.getByTestId('venv-bootstrap-job')).toBeInTheDocument();
  });
});

describe('VenvBootstrap — card not checked yet (#6264)', () => {
  const unknown = {
    pythonFound: true,
    process: 'down' as const,
    wantedProfile: 'cpu' as const,
    cardUnknown: true,
  };

  it('gives no size before setup', () => {
    render(<VenvBootstrap status={{ ...unknown, installedOnDisk: false }} />);
    expect(screen.getByTestId('venv-bootstrap-setup')).not.toHaveTextContent(/GB/);
  });

  it('gives no size while the runtime is being set up', () => {
    render(
      <VenvBootstrap
        status={{
          ...unknown,
          installedOnDisk: false,
          job: { id: '1', status: 'bootstrapping', step: null, error: null } as never,
        }}
      />,
    );
    expect(screen.getByTestId('venv-bootstrap-job')).not.toHaveTextContent(/GB/);
  });

  it('does not promise the CPU size in the Rebuild dialog', () => {
    render(<VenvBootstrap status={{ ...unknown, installedOnDisk: true }} allowRebuild />);
    fireEvent.click(screen.getByRole('button', { name: /rebuild the runtime/i }));
    expect(screen.queryByText(/The CPU runtime takes/)).not.toBeInTheDocument();
    expect(screen.getByText(/8 GB of disk space for NVIDIA/)).toBeInTheDocument();
  });
});

/* #6170 — the runtime card says why Kokoro is on the CPU. */
describe('VenvBootstrap — Kokoro on the CPU', () => {
  const ready = { installedOnDisk: true, pythonFound: true, process: 'ready' } as const;

  it.each(['no-build', 'not-installed'] as const)('shows the %s sentence in the ready state', (reason) => {
    render(<VenvBootstrap status={{ ...ready, kokoroCpuReason: reason }} />);
    expect(screen.getByText(KOKORO_CPU_SENTENCE[reason])).toBeInTheDocument();
  });

  it('shows no sentence for a null reason', () => {
    render(<VenvBootstrap status={{ ...ready, kokoroCpuReason: null }} />);
    expect(screen.queryByText(/Kokoro runs on the CPU/)).not.toBeInTheDocument();
  });
});

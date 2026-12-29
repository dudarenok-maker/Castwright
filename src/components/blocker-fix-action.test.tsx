import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { BlockerFixAction } from './blocker-fix-action';
import { api, type BlockerDiagnosis } from '../lib/api';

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

const VENV_MISSING: BlockerDiagnosis = {
  status: 'fail', cause: 'venv-missing',
  message: 'Voice engine runtime not set up.', remediation: 'Set it up.',
  action: { kind: 'venv-bootstrap', label: 'Set up the voice engine runtime' },
};

describe('BlockerFixAction', () => {
  it('renders nothing actionable for a diagnosis with no action (just remediation text elsewhere)', () => {
    const { container } = render(
      <BlockerFixAction diagnosis={{ status: 'fail', cause: 'ffmpeg-missing', message: 'x', remediation: 'y' }} onDone={() => {}} />,
    );
    expect(container.querySelector('button')).toBeNull();
  });

  it('venv-bootstrap: clicking POSTs the bootstrap job, polls, and calls onDone on completion', async () => {
    const onDone = vi.fn();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/api/setup/venv/bootstrap') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ id: '1', status: 'bootstrapping', step: null, error: null }));
      }
      if (url.includes('/api/setup/venv/bootstrap/1')) {
        return Promise.resolve(jsonResponse({ id: '1', status: 'installed', step: null, error: null }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<BlockerFixAction diagnosis={VENV_MISSING} onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: /set up the voice engine runtime/i }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1), { timeout: 5000 });
  });

  it('sidecar-restart: clicking POSTs /api/sidecar/restart and calls onDone', async () => {
    const onDone = vi.fn();
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }));
    render(
      <BlockerFixAction
        diagnosis={{ status: 'fail', cause: 'supervisor-exhausted', message: 'x', remediation: 'y', action: { kind: 'sidecar-restart', label: 'Reset & restart voice engine' } }}
        onDone={onDone}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /reset & restart voice engine/i }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith('/api/sidecar/restart', expect.objectContaining({ method: 'POST' }));
  });

  it('ollama-pull: completes on the "pulled" terminal status, not just "installed"', async () => {
    const onDone = vi.fn();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/api/ollama/pull') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ id: '9', status: 'pulling', step: null, error: null }));
      }
      if (url.includes('/api/ollama/pull/9')) {
        return Promise.resolve(jsonResponse({ id: '9', status: 'pulled', step: null, error: null }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(
      <BlockerFixAction
        diagnosis={{ status: 'fail', cause: 'model-not-pulled', message: 'x', remediation: 'y', action: { kind: 'ollama-pull', label: 'Pull qwen3.5:9b', params: { model: 'qwen3.5:9b' } } }}
        onDone={onDone}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /pull qwen3\.5:9b/i }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1), { timeout: 5000 });
  });

  it('navigate: clicking sets window.location.hash and calls onDone', () => {
    const onDone = vi.fn();
    render(
      <BlockerFixAction
        diagnosis={{ status: 'fail', cause: 'unreachable-no-supervisor', message: 'x', remediation: 'y', action: { kind: 'navigate', label: 'Open Model Manager', href: '#/models' } }}
        onDone={onDone}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /open model manager/i }));
    expect(window.location.hash).toBe('#/models');
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('surfaces the job error inline on failure', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/api/setup/venv/bootstrap') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ id: '1', status: 'bootstrapping', step: null, error: null }));
      }
      if (url.includes('/api/setup/venv/bootstrap/1')) {
        return Promise.resolve(jsonResponse({ id: '1', status: 'error', step: null, error: 'pip install failed' }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<BlockerFixAction diagnosis={VENV_MISSING} onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /set up the voice engine runtime/i }));
    await waitFor(() => expect(screen.getByText(/pip install failed/i)).toBeInTheDocument(), { timeout: 5000 });
  });

  it('unmounting mid-poll stops the poll loop instead of calling onDone in the background', async () => {
    // PR #1252 mandatory-review finding: pollJob's recursive setTimeout chain
    // had no unmount cleanup, unlike venv-bootstrap.tsx's pattern this
    // component claims to mirror. Before the fix, unmounting while a poll was
    // scheduled left the timer running — the next tick would still fetch and
    // call onDone (a caller-owned callback) on an unmounted component.
    const onDone = vi.fn();
    let pollCount = 0;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/api/setup/venv/bootstrap') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ id: '1', status: 'bootstrapping', step: null, error: null }));
      }
      if (url.includes('/api/setup/venv/bootstrap/1')) {
        pollCount += 1;
        return Promise.resolve(jsonResponse({ id: '1', status: 'installed', step: null, error: null }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    const { unmount } = render(<BlockerFixAction diagnosis={VENV_MISSING} onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: /set up the voice engine runtime/i }));
    // POLL_MS is 1500ms — unmount well before the first scheduled poll fires.
    await new Promise((r) => setTimeout(r, 200));
    unmount();
    // Wait past when the poll would have fired if the timer weren't cleared.
    await new Promise((r) => setTimeout(r, 2000));
    expect(pollCount).toBe(0);
    expect(onDone).not.toHaveBeenCalled();
  }, 10000);

  it('ollama-install: shows a Recheck prompt (not endless polling) when the job needs a manual GUI install', async () => {
    const onDone = vi.fn();
    // Matches the REAL route's shape (install-bootstrap.ts): the POST returns
    // synchronously at 'detecting' with no manualInstallerPath yet — the path
    // only appears on a LATER poll, once the background job reaches the
    // win32 manual-install branch. A test that puts manualInstallerPath
    // directly on the POST response exercises runJobAction's branch, which
    // never actually runs in production — only pollJob's branch does.
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/api/ollama/install') && init?.method === 'POST' && !url.includes('/recheck')) {
        return Promise.resolve(jsonResponse({ id: '5', status: 'detecting', step: null, error: null, manualInstallerPath: null }));
      }
      if (url.includes('/api/ollama/install/5/recheck')) {
        return Promise.resolve(jsonResponse({ id: '5', status: 'installed', step: null, error: null }));
      }
      if (url.includes('/api/ollama/install/5')) {
        return Promise.resolve(jsonResponse({ id: '5', status: 'installing', step: null, error: null, manualInstallerPath: 'C:\\Users\\x\\Downloads\\OllamaSetup.exe' }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(
      <BlockerFixAction
        diagnosis={{ status: 'fail', cause: 'ollama-unreachable', message: 'x', remediation: 'y', action: { kind: 'ollama-install', label: 'Install Ollama' } }}
        onDone={onDone}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /install ollama/i }));
    // The manualInstallerPath only appears on the poll (POLL_MS=1500 later),
    // not on the initial POST response — give waitFor enough time to see it.
    await waitFor(() => expect(screen.getByText(/OllamaSetup\.exe/i)).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.queryByText(/working…/i)).toBeNull(); // not stuck polling
    fireEvent.click(screen.getByRole('button', { name: /recheck/i }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it('a Recheck the restarted server no longer knows shows its error (#433)', async () => {
    const onDone = vi.fn();
    const job = { id: '5', status: 'installing', step: null, error: null };
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/recheck')
          ? jsonResponse({ error: 'Unknown install job.' }, { status: 404 })
          : jsonResponse({ ...job, manualInstallerPath: 'C:\\tmp\\OllamaSetup.exe' }),
      ),
    );
    render(
      <BlockerFixAction
        diagnosis={{ status: 'fail', cause: 'ollama-unreachable', message: 'x', remediation: 'y', action: { kind: 'ollama-install', label: 'Install Ollama' } }}
        onDone={onDone}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /install ollama/i }));
    fireEvent.click(await screen.findByRole('button', { name: /recheck/i }));
    expect(await screen.findByText('Unknown install job.')).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
  });

  describe('#2344 — sidecar-restart routed through api.restartSidecar(), not a raw fetch', () => {
    const SIDECAR_RESTART_ACTION: BlockerDiagnosis = {
      status: 'fail',
      cause: 'supervisor-exhausted',
      message: 'x',
      remediation: 'y',
      action: { kind: 'sidecar-restart', label: 'Reset & restart voice engine' },
    };

    it('calls api.restartSidecar() and onDone on success', async () => {
      const onDone = vi.fn();
      const restartSpy = vi.spyOn(api, 'restartSidecar').mockResolvedValue({ ok: true });
      render(<BlockerFixAction diagnosis={SIDECAR_RESTART_ACTION} onDone={onDone} />);
      fireEvent.click(screen.getByRole('button', { name: /reset & restart voice engine/i }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(restartSpy).toHaveBeenCalledTimes(1);
      restartSpy.mockRestore();
    });

    it('an HTTP-error response surfaces realRestartSidecar\'s thrown message', async () => {
      // api.restartSidecar() (realRestartSidecar) resolves ONLY on a 200; every
      // failure branch of POST /api/sidecar/restart throws instead (409/503,
      // #2348 review fix) — there is no 200-with-ok:false body for this
      // component to inspect. Pin the string that reaches the user here so a
      // future change to either message is a deliberate, reviewed edit.
      const restartSpy = vi
        .spyOn(api, 'restartSidecar')
        .mockRejectedValue(new Error('No active supervisor — sidecar auto-start is disabled or the server is still booting.'));
      render(<BlockerFixAction diagnosis={SIDECAR_RESTART_ACTION} onDone={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: /reset & restart voice engine/i }));
      await waitFor(() =>
        expect(
          screen.getByText(
            'No active supervisor — sidecar auto-start is disabled or the server is still booting.',
          ),
        ).toBeInTheDocument(),
      );
      restartSpy.mockRestore();
    });

    it('#2348 review fix — end-to-end through the real wrapper: a 409 from /api/sidecar/restart renders the server sentence, not the JSON envelope', async () => {
      // No api.restartSidecar spy here — fetchMock stands in for the network,
      // so this exercises the REAL realRestartSidecar (api.ts) the same way
      // production does: fetch -> parse -> throw -> this component's catch.
      const message = 'No sidecar child is currently running. If auto-start is on, the supervisor will spawn one shortly.';
      fetchMock.mockImplementation((url: string) => {
        if (typeof url === 'string' && url.includes('/api/sidecar/restart')) {
          return Promise.resolve(jsonResponse({ ok: false, error: message }, { status: 409 }));
        }
        return Promise.reject(new Error(`unexpected fetch: ${url}`));
      });
      render(<BlockerFixAction diagnosis={SIDECAR_RESTART_ACTION} onDone={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: /reset & restart voice engine/i }));
      await waitFor(() => expect(screen.getByText(message)).toBeInTheDocument());
      expect(screen.queryByText(/sidecar restart failed/i)).toBeNull();
      expect(screen.queryByText(/\{"ok"/)).toBeNull();
    });
  });
});

describe('BlockerFixAction ffmpeg-install (#433)', () => {
  it('POSTs the ffmpeg install job, polls it, and calls onDone', async () => {
    const onDone = vi.fn();
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(
        jsonResponse(
          init?.method === 'POST'
            ? { id: '1', status: 'detecting', step: null, error: null }
            : { id: '1', status: 'installed', step: null, error: null },
        ),
      ),
    );
    render(
      <BlockerFixAction
        diagnosis={{
          status: 'fail',
          cause: 'both-missing',
          message: 'x',
          remediation: 'y',
          action: { kind: 'ffmpeg-install', label: 'Install ffmpeg' },
        }}
        onDone={onDone}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /install ffmpeg/i }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/ffmpeg/install',
      '/api/ffmpeg/install/1',
    ]);
  });
});

describe('BlockerFixAction voice engine runtime actions (#433)', () => {
  const fetchMock = vi.fn();
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const posts = () => fetchMock.mock.calls.filter((c) => c[1]?.method === 'POST');

  const RETRY: BlockerDiagnosis = {
    status: 'warn',
    cause: 'venv-update-failed',
    message: 'The voice engine runtime could not be updated.',
    remediation: 'Retry the update.',
    action: { kind: 'venv-update', label: 'Retry the update' },
  };
  const REBUILD: BlockerDiagnosis = {
    status: 'fail',
    cause: 'venv-broken',
    message: 'The voice engine runtime looks incomplete.',
    remediation: 'Rebuild it.',
    action: { kind: 'venv-rebuild', label: 'Rebuild the voice engine runtime' },
  };

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the Retry button for a failed update and posts { update: true }', async () => {
    fetchMock.mockResolvedValue(json({ id: '9', status: 'bootstrapping', step: null, error: null }));
    render(<BlockerFixAction diagnosis={RETRY} onDone={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry the update' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0][0]).toBe('/api/setup/venv/bootstrap');
    expect(JSON.parse(posts()[0][1].body)).toEqual({ update: true });
    expect(posts()[0][1].headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('still shows no button for another warn', () => {
    render(
      <BlockerFixAction diagnosis={{ ...RETRY, cause: 'weights-missing' }} onDone={() => {}} />,
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('posts { rebuild: true } only after the confirmation', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/api/setup/models-status'
          ? json({
              runtime: { wantedProfile: 'amd' },
              engines: {
                qwen: { state: 'ready', packageFault: 'ok' },
                coqui: { state: 'ready', packageFault: 'ok' },
              },
            })
          : json({ id: '9', status: 'bootstrapping', step: null, error: null }),
      ),
    );
    render(<BlockerFixAction diagnosis={REBUILD} onDone={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild the voice engine runtime' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('up to about 19 GB');
    /* AMD brings Qwen with the runtime, so only Coqui is named. */
    expect(dialog).toHaveTextContent('Coqui must be installed again');
    expect(dialog).not.toHaveTextContent('Qwen');
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild runtime' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0][1].body)).toEqual({ rebuild: true });
  });

  it('does not name the CPU size while the card could not be checked (#6264)', async () => {
    fetchMock.mockResolvedValue(
      json({
        runtime: { wantedProfile: 'cpu', cardUnknown: true },
        engines: {
          qwen: { state: 'not-installed', packageFault: 'ok' },
          coqui: { state: 'not-installed', packageFault: 'ok' },
        },
      }),
    );
    render(<BlockerFixAction diagnosis={REBUILD} onDone={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild the voice engine runtime' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('about 8 GB of disk space for NVIDIA');
    expect(dialog).not.toHaveTextContent('The CPU runtime takes');
  });

  it("shows a 409's own sentence", async () => {
    fetchMock.mockResolvedValue(json({ error: 'A generation job is running.' }, 409));
    render(<BlockerFixAction diagnosis={RETRY} onDone={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry the update' }));
    expect(await screen.findByText('A generation job is running.')).toBeInTheDocument();
  });
});

/* #433 review — a restarted server answers 404 for the job: stop waiting. */
describe('BlockerFixAction — the job is gone', () => {
  it('stops polling and asks the parent to re-read', async () => {
    vi.useFakeTimers();
    try {
      const onDone = vi.fn();
      const polls = vi.fn();
      fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return Promise.resolve(
            jsonResponse({ id: '1', status: 'bootstrapping', step: null, error: null }),
          );
        }
        polls();
        return Promise.resolve(jsonResponse({ error: 'no such job' }, { status: 404 }));
      });
      render(<BlockerFixAction diagnosis={VENV_MISSING} onDone={onDone} />);
      fireEvent.click(screen.getByRole('button', { name: /set up the voice engine runtime/i }));
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(polls).toHaveBeenCalledTimes(1);
      expect(
        screen.getByRole('button', { name: /set up the voice engine runtime/i }),
      ).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });
});

/* #433 review — one failed or hung poll must not end the fix button's loop. */
describe('BlockerFixAction — a missed poll', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const running = { id: '1', status: 'bootstrapping', step: null, error: null };
  const installed = () => Promise.resolve(jsonResponse({ ...running, status: 'installed' }));

  async function start(failure: () => Promise<Response>) {
    const onDone = vi.fn();
    const polls = vi.fn<(init?: RequestInit) => void>();
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return Promise.resolve(jsonResponse(running, { status: 202 }));
      polls(init);
      return polls.mock.calls.length === 1 ? failure() : installed();
    });
    render(<BlockerFixAction diagnosis={VENV_MISSING} onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: /set up the voice engine runtime/i }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    return { onDone, polls };
  }

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    [
      'a 502 with an HTML body',
      () => Promise.resolve(new Response('<html>Bad Gateway</html>', { status: 502 })),
    ],
    [
      'a 500 with a JSON body',
      () => Promise.resolve(jsonResponse({ error: 'boom' }, { status: 500 })),
    ],
    ['an aborted request', () => Promise.reject(new DOMException('aborted', 'AbortError'))],
  ])('keeps polling after %s, says so, and finishes', async (_label, failure) => {
    const { onDone, polls } = await start(failure);
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(screen.getByText(/connection lost.*retrying/i)).toBeInTheDocument();
    expect(screen.getByRole('button')).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(screen.queryByText(/connection lost/i)).not.toBeInTheDocument();
    expect(onDone).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(polls).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403])('stops polling on a %s and says to pair again', async (status) => {
    const { onDone, polls } = await start(() =>
      Promise.resolve(jsonResponse({ error: 'no' }, { status })),
    );
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(polls).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/no longer authorized.*paired again/i)).toBeInTheDocument();
    expect(screen.queryByText(/connection lost/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /set up the voice engine runtime/i }),
    ).toBeEnabled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('gives each poll a timeout signal', async () => {
    const { polls } = await start(installed);
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(polls.mock.calls[0]?.[0]?.signal).toBeInstanceOf(AbortSignal);
  });
});

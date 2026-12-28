/* Plan 61 — ModelPullStatus per-row state machine. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { ModelPullStatus } from './model-pull-status';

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

const PULLABLE = ['qwen3.5:4b', 'llama3.1:8b'] as const;

describe('ModelPullStatus — render', () => {
  it('marks present models with the on-disk pill and disables their Pull button', () => {
    render(
      <ModelPullStatus
        pullableModels={PULLABLE}
        health={{
          status: 'reachable',
          url: 'http://localhost:11434',
          models: ['qwen3.5:4b'],
          expectedModel: 'qwen3.5:4b',
        }}
      />,
    );
    const row = screen.getByTestId('model-row-qwen3.5:4b');
    expect(row).toHaveTextContent(/on disk/i);
    expect(row).toHaveTextContent(/configured default/i);
    /* Pulled button is rendered but disabled. */
    const btn = screen.getByTestId('model-pull-qwen3.5:4b') as HTMLButtonElement;
    expect(btn).toBeDisabled();
    expect(btn).toHaveTextContent(/pulled/i);
  });

  it('shows "Not pulled yet" for absent models and enables Pull only when daemon is reachable', () => {
    render(
      <ModelPullStatus
        pullableModels={PULLABLE}
        health={{
          status: 'reachable',
          url: 'http://localhost:11434',
          models: [],
          expectedModel: 'qwen3.5:4b',
        }}
      />,
    );
    const row = screen.getByTestId('model-row-llama3.1:8b');
    expect(row).toHaveTextContent(/not pulled yet/i);
    expect(screen.getByTestId('model-pull-llama3.1:8b')).not.toBeDisabled();
  });

  it('disables Pull and surfaces an unreachable banner when the daemon is unreachable', () => {
    render(
      <ModelPullStatus
        pullableModels={PULLABLE}
        health={{ status: 'unreachable', url: '', error: 'ECONNREFUSED' }}
      />,
    );
    expect(screen.getByText(/local ollama daemon is unreachable/i)).toBeInTheDocument();
    expect(screen.getByTestId('model-pull-qwen3.5:4b')).toBeDisabled();
  });
});

describe('ModelPullStatus — pull flow', () => {
  it('clicking Pull POSTs /api/ollama/pull and renders the progress bar', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/ollama/pull' && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse(
            {
              id: '1',
              model: 'qwen3.5:4b',
              status: 'pulling',
              lastStatusMessage: 'pulling manifest',
              bytesReceived: 0,
              bytesTotal: 1_000_000,
              error: null,
              startedAt: 0,
              updatedAt: 0,
            },
            { status: 202 },
          ),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(
      <ModelPullStatus
        pullableModels={PULLABLE}
        health={{
          status: 'reachable',
          url: 'http://localhost:11434',
          models: [],
          expectedModel: 'qwen3.5:4b',
        }}
      />,
    );
    fireEvent.click(screen.getByTestId('model-pull-qwen3.5:4b'));
    await waitFor(() => {
      expect(screen.getByTestId('model-pull-progress-qwen3.5:4b')).toBeInTheDocument();
    });
  });

  it('renders an error card if the pull POST 400s with an allowlist error', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/ollama/pull' && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ error: "Model 'foo:9b' is not in the allowlist" }, { status: 400 }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    /* We render with a fake "foo:9b" in the pullable list to drive the
       click — the component normally trusts the prop. */
    render(
      <ModelPullStatus
        pullableModels={['foo:9b'] as readonly string[]}
        health={{
          status: 'reachable',
          url: 'http://localhost:11434',
          models: [],
          expectedModel: 'qwen3.5:4b',
        }}
      />,
    );
    fireEvent.click(screen.getByTestId('model-pull-foo:9b'));
    await waitFor(() => {
      expect(screen.getByText(/not in the allowlist/i)).toBeInTheDocument();
    });
  });
});

describe('ModelPullStatus — curated ∪ installed union', () => {
  it('renders installed-but-uncurated tags as read-only on-disk rows', () => {
    render(
      <ModelPullStatus
        pullableModels={['qwen3.5:4b']}
        health={{
          status: 'reachable',
          url: 'http://localhost:11434',
          models: ['qwen3.5:4b', 'gemma4-e4b-8gb:latest'],
          pullable: ['qwen3.5:4b', 'llama3.1:8b'],
          expectedModel: 'qwen3.5:4b',
        }}
      />,
    );
    /* The uncurated installed tag shows as an on-disk "Installed" row with NO
       Pull button (it's not pullable, it's already there). */
    const extraRow = screen.getByTestId('model-row-gemma4-e4b-8gb:latest');
    expect(extraRow).toHaveTextContent(/installed/i);
    expect(screen.getByTestId('model-installed-gemma4-e4b-8gb:latest')).toBeInTheDocument();
    expect(screen.queryByTestId('model-pull-gemma4-e4b-8gb:latest')).not.toBeInTheDocument();
    /* Curated rows still come from the health envelope's pullable list. */
    expect(screen.getByTestId('model-row-llama3.1:8b')).toHaveTextContent(/not pulled yet/i);
  });

  it('drives curated rows off health.pullable even when the redux prop is empty (self-healing)', () => {
    render(
      <ModelPullStatus
        pullableModels={[]}
        health={{
          status: 'reachable',
          url: 'http://localhost:11434',
          models: ['qwen3.5:4b'],
          pullable: ['qwen3.5:4b', 'llama3.1:8b'],
          expectedModel: 'qwen3.5:4b',
        }}
      />,
    );
    /* An empty redux pullableModels must NOT blank the list — health.pullable
       carries the curated set. */
    expect(screen.getByTestId('model-row-qwen3.5:4b')).toHaveTextContent(/on disk/i);
    expect(screen.getByTestId('model-row-llama3.1:8b')).toBeInTheDocument();
  });
});

describe('ModelPullStatus — refresh', () => {
  it('recovers an empty list when the refresh response carries pullable', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/ollama/refresh' && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({
            status: 'reachable',
            url: 'http://localhost:11434',
            models: ['qwen3.5:4b'],
            pullable: ['qwen3.5:4b', 'llama3.1:8b'],
            expectedModel: 'qwen3.5:4b',
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    /* Start fully empty: no redux prop, no pullable in the initial envelope. */
    render(
      <ModelPullStatus
        pullableModels={[]}
        health={{ status: 'reachable', url: 'http://localhost:11434', models: [], pullable: [] }}
      />,
    );
    expect(screen.queryByTestId('model-row-qwen3.5:4b')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('model-pull-refresh'));
    await waitFor(() => {
      expect(screen.getByTestId('model-row-qwen3.5:4b')).toBeInTheDocument();
      expect(screen.getByTestId('model-row-llama3.1:8b')).toBeInTheDocument();
    });
  });


  it('clicking "Refresh available models" POSTs /api/ollama/refresh and updates the rows', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/ollama/refresh' && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({
            status: 'reachable',
            url: 'http://localhost:11434',
            models: ['qwen3.5:4b'],
            expectedModel: 'qwen3.5:4b',
            modelPulled: true,
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(
      <ModelPullStatus
        pullableModels={PULLABLE}
        health={{
          status: 'reachable',
          url: 'http://localhost:11434',
          models: [],
          expectedModel: 'qwen3.5:4b',
        }}
      />,
    );
    /* Pre-refresh: qwen row shows "Not pulled yet". */
    expect(screen.getByTestId('model-row-qwen3.5:4b')).toHaveTextContent(/not pulled yet/i);
    fireEvent.click(screen.getByTestId('model-pull-refresh'));
    await waitFor(() => {
      expect(screen.getByTestId('model-row-qwen3.5:4b')).toHaveTextContent(/on disk/i);
    });
  });
});

/* #433 review — one failed poll must not freeze the progress bar. */
describe('ModelPullStatus — a poll that fails', () => {
  const running = {
    id: '1',
    model: 'llama3.1:8b',
    status: 'pulling',
    lastStatusMessage: 'downloading',
    bytesReceived: 1,
    bytesTotal: 10,
    error: null,
    startedAt: 1,
    updatedAt: 1,
  };
  const health = { status: 'reachable' as const, url: '', models: [] };
  const tick = () => act(() => vi.advanceTimersByTimeAsync(1_000));
  const progress = () => screen.queryByTestId('model-pull-progress-llama3.1:8b');

  function stubPolls(...answers: Array<() => Promise<Response>>) {
    const polls = vi.fn();
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/ollama/pull') return Promise.resolve(jsonResponse(running));
      if (url === '/api/ollama/refresh') return Promise.resolve(jsonResponse(health));
      polls();
      return (answers.length > 1 ? answers.shift()! : answers[0]!)();
    });
    return polls;
  }

  async function pull() {
    render(<ModelPullStatus pullableModels={PULLABLE} health={health} />);
    fireEvent.click(screen.getByTestId('model-pull-llama3.1:8b'));
    await act(() => vi.advanceTimersByTimeAsync(0));
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps polling after a network error, says so, and finishes', async () => {
    stubPolls(
      () => Promise.reject(new TypeError('Failed to fetch')),
      () => Promise.resolve(jsonResponse({ ...running, status: 'pulled' })),
    );
    await pull();
    await tick();
    expect(screen.getByText(/connection lost.*retrying/i)).toBeInTheDocument();
    await tick();
    expect(screen.queryByText(/connection lost/i)).not.toBeInTheDocument();
    expect(progress()).not.toBeInTheDocument();
  });

  it('gives each poll a timeout signal, and counts a timeout as a missed poll', async () => {
    stubPolls(() => Promise.reject(new DOMException('timed out', 'TimeoutError')));
    await pull();
    await tick();
    const poll = fetchMock.mock.calls.find(([url]) => url === '/api/ollama/pull/1');
    expect(poll?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(screen.getByText(/connection lost.*retrying/i)).toBeInTheDocument();
  });

  it.each([401, 403])('stops polling on a %s and says to pair again', async (status) => {
    const polls = stubPolls(() => Promise.resolve(jsonResponse({ error: 'no' }, { status })));
    await pull();
    await tick();
    await tick();
    await tick();
    expect(polls).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/no longer authorized.*paired again/i)).toBeInTheDocument();
    expect(screen.queryByText(/connection lost/i)).not.toBeInTheDocument();
    expect(progress()).not.toBeInTheDocument();
    expect(screen.getByTestId('model-pull-llama3.1:8b')).toBeEnabled();
  });

  it('drops a job the server no longer knows', async () => {
    const polls = stubPolls(() => Promise.resolve(jsonResponse({ error: 'no' }, { status: 404 })));
    await pull();
    await tick();
    await tick();
    expect(progress()).not.toBeInTheDocument();
    expect(screen.getByTestId('model-pull-llama3.1:8b')).toBeEnabled();
    expect(polls).toHaveBeenCalledTimes(1);
  });

  it('tells the parent to re-read once when the job is gone', async () => {
    stubPolls(() => Promise.resolve(jsonResponse({ error: 'no' }, { status: 404 })));
    const onRefresh = vi.fn();
    const onPulled = vi.fn();
    render(
      <ModelPullStatus
        pullableModels={PULLABLE}
        health={health}
        onRefresh={onRefresh}
        onPulled={onPulled}
      />,
    );
    fireEvent.click(screen.getByTestId('model-pull-llama3.1:8b'));
    await act(() => vi.advanceTimersByTimeAsync(0));
    await tick();
    await tick();
    await tick();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onPulled).not.toHaveBeenCalled();
  });
});

/* Plan 61 — OllamaInstall component state-machine spec. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { OllamaInstall } from './ollama-install';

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

describe('OllamaInstall — detected', () => {
  it('renders the "Ollama is installed" pill when /detect returns installed:true', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/detect')) {
        return Promise.resolve(jsonResponse({ installed: true, version: 'ollama version 0.5.4' }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<OllamaInstall />);
    await waitFor(() => {
      expect(screen.getByTestId('ollama-install-ready')).toBeInTheDocument();
    });
    expect(screen.getByText(/ollama version 0\.5\.4/i)).toBeInTheDocument();
  });
});

describe('OllamaInstall — not detected', () => {
  it('renders the "Install Ollama" button when /detect returns installed:false', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/detect')) {
        return Promise.resolve(jsonResponse({ installed: false, version: null }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<OllamaInstall />);
    await waitFor(() => {
      expect(screen.getByTestId('ollama-install-not-detected')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /install ollama/i })).toBeInTheDocument();
  });

  it('clicking "Install Ollama" POSTs /install and renders the job card', async () => {
    fetchMock.mockImplementation((url: string, init: RequestInit | undefined) => {
      if (url.endsWith('/detect')) {
        return Promise.resolve(jsonResponse({ installed: false, version: null }));
      }
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse(
            {
              id: '1',
              status: 'downloading',
              platform: 'linux',
              arch: 'x64',
              bytesReceived: 0,
              bytesTotal: 1_000_000,
              manualInstallerPath: null,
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
    render(<OllamaInstall />);
    await waitFor(() => {
      expect(screen.getByTestId('ollama-install-not-detected')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /install ollama/i }));
    await waitFor(() => {
      const node = screen.getByTestId('ollama-install-job');
      expect(node).toBeInTheDocument();
      expect(node.getAttribute('data-job-status')).toBe('downloading');
    });
    expect(screen.getByTestId('ollama-install-progress-bar')).toBeInTheDocument();
  });

  it('renders the Windows-manual-installer banner when manualInstallerPath is set', async () => {
    fetchMock.mockImplementation((url: string, init: RequestInit | undefined) => {
      if (url.endsWith('/detect')) {
        return Promise.resolve(jsonResponse({ installed: false, version: null }));
      }
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse(
            {
              id: '7',
              status: 'installing',
              platform: 'win32',
              arch: 'x64',
              bytesReceived: 100_000_000,
              bytesTotal: 100_000_000,
              manualInstallerPath: 'C:\\Users\\me\\AppData\\Local\\Temp\\OllamaSetup.exe',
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
    render(<OllamaInstall />);
    await waitFor(() => {
      expect(screen.getByTestId('ollama-install-not-detected')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /install ollama/i }));
    await waitFor(() => {
      expect(screen.getByText(/double-click this file/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/OllamaSetup\.exe/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /re-check/i })).toBeInTheDocument();
  });

  it('shows a failed re-check on the job card (#433)', async () => {
    const job = {
      id: '7',
      status: 'installing',
      platform: 'win32',
      arch: 'x64',
      bytesReceived: 0,
      bytesTotal: 0,
      manualInstallerPath: 'C:\\tmp\\OllamaSetup.exe',
      error: null,
    };
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/detect')) return Promise.resolve(jsonResponse({ installed: false, version: null }));
      if (url.endsWith('/recheck')) return Promise.resolve(jsonResponse({}, { status: 500 }));
      return Promise.resolve(jsonResponse(job));
    });
    render(<OllamaInstall />);
    fireEvent.click(await screen.findByRole('button', { name: /install ollama/i }));
    fireEvent.click(await screen.findByRole('button', { name: /re-check/i }));
    expect(await screen.findByText('recheck failed: HTTP 500')).toBeInTheDocument();
    expect(screen.getByTestId('ollama-install-job')).toBeInTheDocument();
  });

  it('calls onInstalled when the Windows re-check finds Ollama (#6138)', async () => {
    const onInstalled = vi.fn();
    const job = {
      id: '7',
      status: 'installing',
      platform: 'win32',
      arch: 'x64',
      bytesReceived: 0,
      bytesTotal: 0,
      manualInstallerPath: 'C:\\tmp\\OllamaSetup.exe',
      error: null,
    };
    let finished = false;
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/detect'))
        return Promise.resolve(jsonResponse({ installed: finished, version: null }));
      if (url.endsWith('/recheck')) {
        finished = true;
        return Promise.resolve(jsonResponse({ ...job, status: 'installed' }));
      }
      return Promise.resolve(jsonResponse(job));
    });
    render(<OllamaInstall onInstalled={onInstalled} />);
    fireEvent.click(await screen.findByRole('button', { name: /install ollama/i }));
    fireEvent.click(await screen.findByRole('button', { name: /re-check/i }));
    await waitFor(() => expect(onInstalled).toHaveBeenCalledTimes(1));
  });

  it('renders the error card when the job ends in error state', async () => {
    fetchMock.mockImplementation((url: string, init: RequestInit | undefined) => {
      if (url.endsWith('/detect')) {
        return Promise.resolve(jsonResponse({ installed: false, version: null }));
      }
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse(
            {
              id: '99',
              status: 'error',
              platform: 'linux',
              arch: 'x64',
              bytesReceived: 0,
              bytesTotal: null,
              manualInstallerPath: null,
              error: 'Failed to fetch installer (HTTP 502)',
              startedAt: 0,
              updatedAt: 0,
            },
            { status: 202 },
          ),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<OllamaInstall />);
    await waitFor(() => {
      expect(screen.getByTestId('ollama-install-not-detected')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /install ollama/i }));
    await waitFor(() => {
      expect(screen.getByText(/Install failed/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/HTTP 502/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });

  it('calls onInstalled when a poll flips status to installed', async () => {
    const onInstalled = vi.fn();
    fetchMock.mockImplementation((url: string, init: RequestInit | undefined) => {
      if (url.includes('/detect')) {
        return Promise.resolve(jsonResponse({ installed: false, version: null }));
      }
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse(
            {
              id: '42',
              status: 'downloading',
              platform: 'linux',
              arch: 'x64',
              bytesReceived: 0,
              bytesTotal: 50_000_000,
              manualInstallerPath: null,
              error: null,
              startedAt: 0,
              updatedAt: 0,
            },
            { status: 202 },
          ),
        );
      }
      if (url.includes('/install/42')) {
        return Promise.resolve(
          jsonResponse({
            id: '42',
            status: 'installed',
            platform: 'linux',
            arch: 'x64',
            bytesReceived: 50_000_000,
            bytesTotal: 50_000_000,
            manualInstallerPath: null,
            error: null,
            startedAt: 0,
            updatedAt: 0,
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<OllamaInstall onInstalled={onInstalled} />);
    await waitFor(() => {
      expect(screen.getByTestId('ollama-install-not-detected')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /install ollama/i }));
    await waitFor(() => expect(onInstalled).toHaveBeenCalledTimes(1), { timeout: 5000 });
  });
});

describe('OllamaInstall — touch targets', () => {
  const expectTouchTarget = (button: HTMLElement) =>
    expect(button).toHaveClass('min-h-[44px]', 'fine-pointer:min-h-0');
  const job = {
    id: '7',
    platform: 'win32',
    arch: 'x64',
    bytesReceived: 0,
    bytesTotal: 0,
    manualInstallerPath: 'C:\\tmp\\OllamaSetup.exe',
    error: null,
  };
  const startJob = async (status: string) => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        jsonResponse(
          url.endsWith('/detect') ? { installed: false, version: null } : { ...job, status },
        ),
      ),
    );
    render(<OllamaInstall />);
    fireEvent.click(await screen.findByRole('button', { name: /install ollama/i }));
  };

  it('Install Ollama on the not-detected card', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse({ installed: false, version: null })),
    );
    render(<OllamaInstall />);
    expectTouchTarget(await screen.findByRole('button', { name: 'Install Ollama' }));
  });

  it('Re-check on the installed card', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse({ installed: true, version: 'ollama version 0.5.4' })),
    );
    render(<OllamaInstall />);
    expectTouchTarget(await screen.findByRole('button', { name: 'Re-check' }));
  });

  it.each([
    ['installing', /re-check/i],
    ['error', /try again/i],
  ])('the button of a job that is %s', async (status, name) => {
    await startJob(status);
    expectTouchTarget(await screen.findByRole('button', { name }));
  });
});

describe('OllamaInstall — manual install (canInstall: false, #6138)', () => {
  const COMMAND = 'curl -fsSL https://ollama.com/install.sh | sh';
  const absent = { installed: false, version: null, canInstall: false };
  const present = { installed: true, version: 'ollama version 0.5.4', canInstall: false };

  function detectAnswers(...answers: unknown[]) {
    let i = 0;
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(answers[Math.min(i++, answers.length - 1)])),
    );
  }

  it('shows the manual card with the exact command and no Install button', async () => {
    detectAnswers(absent);
    render(<OllamaInstall />);
    const card = await screen.findByTestId('ollama-install-manual');
    expect(screen.getByText('Install Ollama with one command')).toBeInTheDocument();
    expect(
      screen.getByText(
        "Castwright can't install Ollama on Linux by itself. Run this in a terminal on the computer that runs Castwright:",
      ),
    ).toBeInTheDocument();
    expect(card.querySelector('code')?.textContent).toBe(COMMAND);
    expect(
      screen.getByText("It asks for your password. When it's done, press Check again."),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /install/i })).not.toBeInTheDocument();
  });

  it('shows no Install button before detect has answered', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(<OllamaInstall />);
    expect(screen.queryByRole('button', { name: /install/i })).not.toBeInTheDocument();
  });

  it('keeps the Install button when canInstall is true', async () => {
    detectAnswers({ installed: false, version: null, canInstall: true });
    render(<OllamaInstall />);
    expect(await screen.findByRole('button', { name: 'Install Ollama' })).toBeInTheDocument();
    expect(screen.queryByTestId('ollama-install-manual')).not.toBeInTheDocument();
  });

  it('Check again with an installed answer shows the installed card and calls onInstalled once', async () => {
    const onInstalled = vi.fn();
    detectAnswers(absent, present);
    render(<OllamaInstall onInstalled={onInstalled} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    expect(await screen.findByTestId('ollama-install-ready')).toBeInTheDocument();
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });

  it('Check again without success shows the "not answering yet" sentence', async () => {
    const onInstalled = vi.fn();
    const sentence =
      'Ollama isn\'t answering yet. If the command has finished, start it with "ollama serve", then check again.';
    detectAnswers(absent, absent);
    render(<OllamaInstall onInstalled={onInstalled} />);
    const button = await screen.findByRole('button', { name: 'Check again' });
    expect(screen.queryByText(sentence)).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(onInstalled).not.toHaveBeenCalled();
  });

  const SENTENCE =
    'Ollama isn\'t answering yet. If the command has finished, start it with "ollama serve", then check again.';
  const HTTP_502 = 'detect failed: HTTP 502';
  const failed = () => Promise.resolve(jsonResponse({}, { status: 502 }));
  const answer = (body: unknown) => () => Promise.resolve(jsonResponse(body));
  /* One responder per detect call. */
  const detectSequence = (...responders: Array<() => Promise<Response>>) => {
    for (const responder of responders) fetchMock.mockImplementationOnce(responder);
  };

  it('a failed detect shows the error and Check again, and no Install button', async () => {
    detectSequence(failed);
    render(<OllamaInstall />);
    expect(await screen.findByText(HTTP_502)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /install/i })).not.toBeInTheDocument();
  });

  it('Check again is enabled again after a press that fails too', async () => {
    detectSequence(failed, failed);
    render(<OllamaInstall />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled(),
    );
    expect(screen.getByText(HTTP_502)).toBeInTheDocument();
  });

  it('the manual card shows the error of a Check again that fails', async () => {
    detectSequence(answer(absent), failed);
    render(<OllamaInstall />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    expect(await screen.findByText(HTTP_502)).toBeInTheDocument();
    expect(screen.getByTestId('ollama-install-manual')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
  });

  it('the manual card first appears without the "not answering yet" sentence', async () => {
    detectSequence(failed, answer(absent));
    render(<OllamaInstall />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    expect(await screen.findByTestId('ollama-install-manual')).toBeInTheDocument();
    expect(screen.queryByText(SENTENCE)).not.toBeInTheDocument();
  });

  it('a failed Re-check on the installed card shows the error', async () => {
    detectSequence(answer(present), failed);
    render(<OllamaInstall />);
    fireEvent.click(await screen.findByRole('button', { name: 'Re-check' }));
    expect(await screen.findByText(HTTP_502)).toBeInTheDocument();
    expect(screen.getByTestId('ollama-install-ready')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Re-check' })).toBeEnabled();
  });

  it('the installed card says "version unknown" when there is no version', async () => {
    detectAnswers({ installed: true, version: null, canInstall: true });
    render(<OllamaInstall />);
    expect(await screen.findByText('version unknown')).toBeInTheDocument();
  });

  it('Re-check on the installed card calls onInstalled when Ollama is found', async () => {
    const onInstalled = vi.fn();
    detectAnswers(present);
    render(<OllamaInstall onInstalled={onInstalled} />);
    const button = await screen.findByRole('button', { name: 'Re-check' });
    expect(onInstalled).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(onInstalled).toHaveBeenCalledTimes(1));
  });

  it('Re-check that finds Ollama gone shows the command, without onInstalled or the sentence', async () => {
    const onInstalled = vi.fn();
    detectAnswers(present, absent);
    render(<OllamaInstall onInstalled={onInstalled} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Re-check' }));
    expect(await screen.findByTestId('ollama-install-manual')).toBeInTheDocument();
    expect(screen.queryByText(SENTENCE)).not.toBeInTheDocument();
    expect(onInstalled).not.toHaveBeenCalled();
  });

  it('Copy writes the command and says Copied', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    detectAnswers(absent);
    render(<OllamaInstall />);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(COMMAND);
  });

  it.each([
    ['rejects', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } }],
    ['is missing', {}],
  ])('a clipboard that %s does not throw and leaves the command', async (_name, nav) => {
    vi.stubGlobal('navigator', nav);
    detectAnswers(absent);
    render(<OllamaInstall />);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument());
    expect(screen.getByText(COMMAND)).toBeInTheDocument();
  });
});

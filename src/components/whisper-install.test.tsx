/* WhisperInstall component state-machine spec (srv-31). Mirrors qwen-install.test
   — stubbed fetch drives detect/install/poll. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { WhisperInstall } from './whisper-install';
import { api } from '../lib/api';
import type { ConfigResponse } from '../lib/types';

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

describe('WhisperInstall', () => {
  it('renders the "installed" pill when /detect reports installed', async () => {
    fetchMock.mockImplementation((url: string) =>
      url.includes('/detect')
        ? Promise.resolve(jsonResponse({ state: 'ready', installed: true }))
        : Promise.resolve(jsonResponse({})),
    );
    render(<WhisperInstall />);
    await waitFor(() => expect(screen.getByTestId('whisper-install-ready')).toBeInTheDocument());
    expect(screen.getByText(/Whisper ASR is installed/i)).toBeInTheDocument();
  });

  it('renders the install card when /detect reports not-installed', async () => {
    fetchMock.mockImplementation((url: string) =>
      url.includes('/detect')
        ? Promise.resolve(jsonResponse({ state: 'not-installed', installed: false }))
        : Promise.resolve(jsonResponse({})),
    );
    render(<WhisperInstall />);
    await waitFor(() =>
      expect(screen.getByTestId('whisper-install-not-detected')).toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: /install whisper asr/i })).toBeInTheDocument();
  });

  it('names the CONFIGURED qa.asr.model, not a hard-coded "base" (PR #2008 re-review, m1)', async () => {
    /* Before this fix the card unconditionally said "the `base` model" —
       wrong as soon as the Major-1 fix made the installer actually fetch a
       UI-configured, non-default model. */
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/detect')) {
        return Promise.resolve(jsonResponse({ state: 'not-installed', installed: false }));
      }
      if (url.includes('/api/config')) {
        return Promise.resolve(jsonResponse({ values: { 'qa.asr.model': { effective: 'small' } } }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<WhisperInstall />);
    await waitFor(() =>
      expect(screen.getByTestId('whisper-install-not-detected')).toBeInTheDocument(),
    );
    await waitFor(() => expect(screen.getByText('small')).toBeInTheDocument());
    expect(screen.queryByText('base')).not.toBeInTheDocument();
  });

  it('falls back to the registry default "base" when /api/config has no qa.asr.model value', async () => {
    fetchMock.mockImplementation((url: string) =>
      url.includes('/detect')
        ? Promise.resolve(jsonResponse({ state: 'not-installed', installed: false }))
        : Promise.resolve(jsonResponse({})), // /api/config falls through here too
    );
    render(<WhisperInstall />);
    await waitFor(() =>
      expect(screen.getByTestId('whisper-install-not-detected')).toBeInTheDocument(),
    );
    expect(screen.getByText('base')).toBeInTheDocument();
  });

  it('clicking Install POSTs /install and renders the job card with the step text', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/detect')) {
        return Promise.resolve(jsonResponse({ state: 'not-installed', installed: false }));
      }
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ id: '1', status: 'installing', step: 'Installing faster-whisper', error: null }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<WhisperInstall />);
    await waitFor(() =>
      expect(screen.getByTestId('whisper-install-not-detected')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: /install whisper asr/i }));
    await waitFor(() => expect(screen.getByTestId('whisper-install-job')).toBeInTheDocument());
    expect(screen.getByText(/Installing faster-whisper/i)).toBeInTheDocument();
  });

  it('renders the error card with a retry button on a failed job', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/detect')) {
        return Promise.resolve(jsonResponse({ state: 'not-installed', installed: false }));
      }
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ id: '1', status: 'error', step: null, error: 'pip failed' }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    render(<WhisperInstall />);
    await waitFor(() =>
      expect(screen.getByTestId('whisper-install-not-detected')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: /install whisper asr/i }));
    await waitFor(() => expect(screen.getByTestId('whisper-install-error')).toBeInTheDocument());
    expect(screen.getByText(/pip failed/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });

  describe('#2344 — routed through api.getConfig(), not a raw fetch', () => {
    it('reads the configured qa.asr.model via api.getConfig(), not a direct fetch("/api/config")', async () => {
      fetchMock.mockImplementation((url: string) =>
        url.includes('/detect')
          ? Promise.resolve(jsonResponse({ state: 'not-installed', installed: false }))
          : Promise.resolve(jsonResponse({})),
      );
      const getConfigSpy = vi.spyOn(api, 'getConfig').mockResolvedValue({
        groups: [],
        descriptors: [],
        values: { 'qa.asr.model': { key: 'qa.asr.model', effective: 'medium', source: 'override', locked: false, overridden: true } },
        restartPending: false,
        cudaEnvShadow: false,
        envCleanupCandidates: [],
      } as ConfigResponse);
      render(<WhisperInstall />);
      await waitFor(() =>
        expect(screen.getByTestId('whisper-install-not-detected')).toBeInTheDocument(),
      );
      await waitFor(() => expect(screen.getByText('medium')).toBeInTheDocument());
      expect(getConfigSpy).toHaveBeenCalledTimes(1);
      // The old direct-fetch implementation would have hit fetch('/api/config') —
      // confirm nothing under this URL was ever asked of the raw fetch stub.
      expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/api/config'));
      getConfigSpy.mockRestore();
    });

    it('preserves the best-effort swallow: a rejected api.getConfig() keeps the registry-default label instead of erroring the card (PR #2008 review m1)', async () => {
      /* #2348 review finding 6: the DOM assertions below (label survives,
         no error card) still pass even if the component's own
         `.catch(() => {})` is deleted — they'd pass just as happily with
         the rejection left dangling as an unhandled promise rejection.
         Without the onUnhandled assertion at the end, this test is red
         only via Vitest's own global unhandled-rejection reporter (which a
         `dangerouslyIgnoreUnhandledErrors` config would silence), not via
         anything this test itself checks. Registering a listener and
         asserting on it directly makes the test own its own red. */
      const onUnhandled = vi.fn();
      process.on('unhandledRejection', onUnhandled);
      try {
        fetchMock.mockImplementation((url: string) =>
          url.includes('/detect')
            ? Promise.resolve(jsonResponse({ state: 'not-installed', installed: false }))
            : Promise.resolve(jsonResponse({})),
        );
        // realGetConfig throws (rather than resolving null) on a non-ok response
        // — this simulates exactly that shape, reaching the component's own
        // .catch(() => {}) rather than an unhandled rejection or a crashed card.
        const getConfigSpy = vi
          .spyOn(api, 'getConfig')
          .mockRejectedValue(new Error('Config fetch failed (500): boom'));
        render(<WhisperInstall />);
        await waitFor(() =>
          expect(screen.getByTestId('whisper-install-not-detected')).toBeInTheDocument(),
        );
        // Default label ('base') survives; no error surfaces on the card.
        expect(screen.getByText('base')).toBeInTheDocument();
        expect(screen.queryByTestId('whisper-install-error')).not.toBeInTheDocument();
        // Give the microtask/macrotask queue a turn so a dangling rejection
        // (if the .catch were missing) has actually surfaced as unhandled
        // before we check.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(onUnhandled).not.toHaveBeenCalled();
        getConfigSpy.mockRestore();
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });
});

describe('WhisperInstall — the graphics card library (#6319)', () => {
  const MISSING =
    'Whisper is set to run on the graphics card, but it needs one more download (about 600 MB). Until then it runs on the CPU.';

  function server(
    detect: { installed: boolean; gpuLibrary: string },
    job: Record<string, unknown> = {},
    asrGpuReady: boolean | null = null,
  ) {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/detect')) {
        return Promise.resolve(
          jsonResponse({ state: detect.installed ? 'ready' : 'not-installed', ...detect }),
        );
      }
      if (url.endsWith('/install') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ id: '1', step: null, error: null, ...job }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.spyOn(api, 'getSidecarHealth').mockResolvedValue({
      status: 'reachable',
      url: '(test)',
      asrGpuReady,
    });
  }

  function chooseDevice(device: string, enabled = false) {
    vi.spyOn(api, 'getConfig').mockResolvedValue({
      values: { 'qa.asr.device': { effective: device }, 'qa.asr.enabled': { effective: enabled } },
    } as unknown as ConfigResponse);
  }

  afterEach(() => vi.restoreAllMocks());

  const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');

  it('missing with the graphics card chosen: amber, the sentence, and Download posts once', async () => {
    server({ installed: true, gpuLibrary: 'missing' }, { status: 'detecting', libraryStep: null });
    chooseDevice('cuda');
    render(<WhisperInstall />);
    const card = await screen.findByTestId('whisper-install-library-missing');
    expect(card.className).toContain('amber');
    expect(card).toHaveTextContent(MISSING);
    const button = screen.getByRole('button', { name: 'Download' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    expect(posts()).toHaveLength(1);
  });

  it('reads the device whatever its case, as the server does', async () => {
    server({ installed: true, gpuLibrary: 'missing' });
    chooseDevice('CUDA:1');
    render(<WhisperInstall />);
    expect(await screen.findByTestId('whisper-install-library-missing')).toBeInTheDocument();
  });

  it('missing with the CPU chosen stays the installed view', async () => {
    server({ installed: true, gpuLibrary: 'missing' });
    chooseDevice('cpu');
    render(<WhisperInstall />);
    await screen.findByTestId('whisper-install-ready');
    expect(screen.queryByText(MISSING)).not.toBeInTheDocument();
  });

  it('does not say Whisper is on the CPU when the voice engine can use the card', async () => {
    server({ installed: true, gpuLibrary: 'missing' }, {}, true);
    chooseDevice('cuda');
    render(<WhisperInstall />);
    await screen.findByTestId('whisper-install-ready');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText(MISSING)).not.toBeInTheDocument();
  });

  it('unsupported says Whisper runs on the CPU', async () => {
    server({ installed: true, gpuLibrary: 'unsupported' });
    chooseDevice('cuda');
    render(<WhisperInstall />);
    await screen.findByTestId('whisper-install-ready');
    expect(screen.getByText(/On this machine Whisper runs on the CPU\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument();
  });

  it.each([true, false])(
    'points to the Speech check item, not to SEG_ASR_ENABLED (installed: %s)',
    async (installed) => {
      server({ installed, gpuLibrary: 'not-needed' });
      chooseDevice('cpu');
      const { container } = render(<WhisperInstall />);
      await screen.findByTestId(
        installed ? 'whisper-install-ready' : 'whisper-install-not-detected',
      );
      await waitFor(() =>
        expect(container).toHaveTextContent('Speech check item in the setup wizard'),
      );
      expect(container).not.toHaveTextContent('SEG_ASR_ENABLED');
    },
  );

  it.each([true, false])(
    'does not say how to turn on a speech check that is on (installed: %s)',
    async (installed) => {
      server({ installed, gpuLibrary: 'not-needed' });
      chooseDevice('cpu', true);
      const { container } = render(<WhisperInstall />);
      await screen.findByTestId(
        installed ? 'whisper-install-ready' : 'whisper-install-not-detected',
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(container).not.toHaveTextContent('Speech check item');
    },
  );

  it.each([
    ['running', 'installing', 'whisper-install-job', 'Downloading the graphics card library'],
    ['failed', 'error', 'whisper-install-error', 'The library could not be installed.'],
  ])(
    'a job with a %s library step comes before the installed view',
    async (libraryStep, status, testId, text) => {
      server(
        { installed: true, gpuLibrary: 'missing' },
        {
          status,
          libraryStep,
          step: libraryStep === 'running' ? 'Downloading the graphics card library' : null,
          error: libraryStep === 'failed' ? 'The library could not be installed.' : null,
        },
      );
      chooseDevice('cuda');
      render(<WhisperInstall />);
      fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
      expect(await screen.findByTestId(testId)).toHaveTextContent(text);
      expect(screen.queryByTestId('whisper-install-ready')).not.toBeInTheDocument();
      expect(screen.queryByTestId('whisper-install-library-missing')).not.toBeInTheDocument();
    },
  );

  /* A download from the app-wide Whisper line, or a change of the choice, is
     seen only through a new rereadKey. */
  it('a new rereadKey detects again: a library downloaded elsewhere is found', async () => {
    const detect = { installed: true, gpuLibrary: 'missing' };
    server(detect);
    chooseDevice('cuda');
    const { rerender } = render(<WhisperInstall rereadKey="a" />);
    await screen.findByTestId('whisper-install-library-missing');
    detect.gpuLibrary = 'present';
    rerender(<WhisperInstall rereadKey="b" />);
    expect(await screen.findByTestId('whisper-install-ready')).toBeInTheDocument();
  });

  it('a new rereadKey drops an ended job', async () => {
    const detect = { installed: true, gpuLibrary: 'missing' };
    server(detect, { status: 'error', libraryStep: 'failed', error: 'x' });
    chooseDevice('cuda');
    const { rerender } = render(<WhisperInstall rereadKey="a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
    await screen.findByTestId('whisper-install-error');
    detect.gpuLibrary = 'present';
    rerender(<WhisperInstall rereadKey="b" />);
    expect(await screen.findByTestId('whisper-install-ready')).toBeInTheDocument();
    expect(screen.queryByTestId('whisper-install-error')).not.toBeInTheDocument();
  });

  /* The end of the engine's restart changes the key too. */
  it('a new rereadKey keeps a failed download while the library is still missing', async () => {
    server(
      { installed: true, gpuLibrary: 'missing' },
      { status: 'error', libraryStep: 'failed', error: 'No space left.' },
    );
    chooseDevice('cuda');
    const { rerender } = render(<WhisperInstall rereadKey="a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
    await screen.findByTestId('whisper-install-error');
    const reads = () => fetchMock.mock.calls.filter(([url]) => url === '/api/whisper/detect').length;
    const before = reads();
    rerender(<WhisperInstall rereadKey="b" />);
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByTestId('whisper-install-error')).toHaveTextContent('No space left.');
  });

  it('a failed download dropped by the CPU does not come back with the graphics card', async () => {
    server(
      { installed: true, gpuLibrary: 'missing' },
      { status: 'error', libraryStep: 'failed', error: 'x' },
    );
    chooseDevice('cuda');
    const { rerender } = render(<WhisperInstall rereadKey="a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
    await screen.findByTestId('whisper-install-error');
    chooseDevice('cpu');
    rerender(<WhisperInstall rereadKey="b" />);
    await screen.findByTestId('whisper-install-ready');
    chooseDevice('cuda');
    rerender(<WhisperInstall rereadKey="c" />);
    expect(await screen.findByTestId('whisper-install-library-missing')).toBeInTheDocument();
    expect(screen.queryByTestId('whisper-install-error')).not.toBeInTheDocument();
  });

  it('a new rereadKey clears a start error', async () => {
    server({ installed: true, gpuLibrary: 'missing' });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? Promise.resolve(jsonResponse({}, { status: 409 }))
        : answer(url, init),
    );
    chooseDevice('cuda');
    const { rerender } = render(<WhisperInstall rereadKey="a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
    await screen.findByText('start failed: HTTP 409');
    rerender(<WhisperInstall rereadKey="b" />);
    await waitFor(() =>
      expect(screen.queryByText('start failed: HTTP 409')).not.toBeInTheDocument(),
    );
  });
});

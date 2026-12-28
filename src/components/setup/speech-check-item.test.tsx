/* #6319 — the wizard's Speech check item. The Whisper card is rendered for real
   (its fetch is stubbed), so "choosing does not start a download" is checked
   against the request the card's own button makes. */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api, type SetupReadiness } from '../../lib/api';
import type { ConfigResponse, ConfigValues } from '../../lib/types';
import { SpeechCheckItem } from './speech-check-item';

type Library = SetupReadiness['speechCheck']['library'];

const OFF = /^off$/i;
const CPU = /^on the cpu$/i;
const GPU = /^on the graphics card/i;

let values: ConfigValues;
let fetchCalls: string[];
let putConfig: MockInstance<typeof api.putConfig>;
let restart: MockInstance<typeof api.restartSidecar>;

function knob(key: string, effective: string | boolean, locked = false) {
  return { key, effective, locked, source: locked ? ('env' as const) : ('default' as const), overridden: false };
}

function seed(enabled: boolean, device: string, locked: { enabled?: boolean; device?: boolean } = {}) {
  values = {
    'qa.asr.enabled': knob('qa.asr.enabled', enabled, locked.enabled),
    'qa.asr.device': knob('qa.asr.device', device, locked.device),
  };
}

beforeEach(() => {
  seed(false, 'cpu');
  fetchCalls = [];
  vi.spyOn(api, 'getConfig').mockImplementation(async () => ({ values }) as unknown as ConfigResponse);
  vi.spyOn(api, 'getSidecarHealth').mockResolvedValue({
    status: 'reachable',
  } as unknown as Awaited<ReturnType<typeof api.getSidecarHealth>>);
  putConfig = vi.spyOn(api, 'putConfig').mockImplementation(async (patch) => {
    const next = { ...values };
    for (const [key, value] of Object.entries(patch)) {
      next[key] = { ...next[key], effective: value as string | boolean };
    }
    values = next;
    return { ok: true, applied: Object.keys(patch), values };
  });
  restart = vi.spyOn(api, 'restartSidecar').mockResolvedValue({ ok: true });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      fetchCalls.push(`${init?.method ?? 'GET'} ${url}`);
      const body =
        url === '/api/whisper/detect'
          ? { state: 'ready', installed: true, gpuLibrary: 'missing' }
          : { id: 'j1', status: 'installing', libraryStep: 'running', step: null, error: null };
      return { ok: true, status: 200, json: async () => body } as Response;
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderItem(
  library: Library = 'missing',
  props: Partial<Parameters<typeof SpeechCheckItem>[0]> = {},
) {
  render(<SpeechCheckItem library={library} mode="off" {...props} />);
  await waitFor(() => expect(screen.getByRole('radio', { name: OFF })).toBeEnabled());
}

const installs = () => fetchCalls.filter((c) => c === 'POST /api/whisper/install');

describe('SpeechCheckItem', () => {
  it('shows the title and what the check does', async () => {
    await renderItem();
    expect(screen.getByText('Speech check (optional)')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Castwright can listen to each rendered line and record it again when the words are wrong.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: OFF })).toBeChecked();
  });

  it.each<Library>(['not-needed', 'unsupported'])(
    'does not offer the graphics card when the library is %s',
    async (library) => {
      await renderItem(library);
      expect(screen.getByRole('radio', { name: CPU })).toBeInTheDocument();
      expect(screen.queryByRole('radio', { name: GPU })).not.toBeInTheDocument();
    },
  );

  it('says the size of the download before the choice when the library is missing', async () => {
    await renderItem('missing');
    expect(
      screen.getByRole('radio', {
        name: 'On the graphics card (faster; needs an extra download of about 600 MB)',
      }),
    ).not.toBeChecked();
  });

  it('leaves the size out when the library is present', async () => {
    await renderItem('present');
    expect(screen.getByRole('radio', { name: 'On the graphics card (faster)' })).not.toBeChecked();
  });

  it('Off sends only qa.asr.enabled: false and does not restart the engine', async () => {
    seed(true, 'cuda:1');
    await renderItem();
    await userEvent.click(screen.getByRole('radio', { name: OFF }));
    expect(putConfig.mock.calls).toEqual([[{ 'qa.asr.enabled': false }]]);
    await waitFor(() => expect(screen.getByRole('radio', { name: OFF })).toBeChecked());
    expect(restart).not.toHaveBeenCalled();
    expect(screen.queryByTestId(/^whisper-install-/)).not.toBeInTheDocument();
  });

  it('On the CPU from off with the CPU set sends only qa.asr.enabled: true', async () => {
    await renderItem();
    await userEvent.click(screen.getByRole('radio', { name: CPU }));
    expect(putConfig.mock.calls).toEqual([[{ 'qa.asr.enabled': true }]]);
    expect(restart).not.toHaveBeenCalled();
    expect(await screen.findByTestId('whisper-install-ready')).toBeInTheDocument();
  });

  it('keeps cuda:1 when the graphics card is chosen again', async () => {
    seed(false, 'cuda:1');
    await renderItem();
    await userEvent.click(screen.getByRole('radio', { name: GPU }));
    expect(putConfig.mock.calls).toEqual([[{ 'qa.asr.enabled': true }]]);
    expect(restart).not.toHaveBeenCalled();
    expect(values['qa.asr.device'].effective).toBe('cuda:1');
  });

  it('On the CPU from the graphics card sends the device and restarts the engine', async () => {
    seed(true, 'cuda:1');
    await renderItem();
    await userEvent.click(screen.getByRole('radio', { name: CPU }));
    expect(putConfig.mock.calls).toEqual([[{ 'qa.asr.enabled': true, 'qa.asr.device': 'cpu' }]]);
    await waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
  });

  it('choosing the graphics card saves and restarts, but only the card button downloads', async () => {
    const installWhisper = vi.spyOn(api, 'installWhisper');
    await renderItem();
    await userEvent.click(screen.getByRole('radio', { name: GPU }));
    expect(putConfig.mock.calls).toEqual([[{ 'qa.asr.enabled': true, 'qa.asr.device': 'cuda' }]]);
    await waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
    const download = await screen.findByRole('button', { name: 'Download' });
    expect(installs()).toEqual([]);
    expect(installWhisper).not.toHaveBeenCalled();
    await userEvent.click(download);
    expect(installs()).toHaveLength(1);
  });

  it('says the change waits for a restart when the restart is refused', async () => {
    restart.mockRejectedValue(new Error('No active supervisor'));
    await renderItem();
    await userEvent.click(screen.getByRole('radio', { name: GPU }));
    expect(await screen.findByText('This applies when the voice engine restarts.')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: GPU })).toBeChecked();
  });

  it("shows the server's sentence when the save is refused, and keeps the choice", async () => {
    putConfig.mockRejectedValue(
      new Error('Config update failed (400): {"error":"qa.asr.device: not supported here"}'),
    );
    await renderItem();
    await userEvent.click(screen.getByRole('radio', { name: GPU }));
    expect(await screen.findByRole('alert')).toHaveTextContent('qa.asr.device: not supported here');
    expect(screen.getByRole('alert')).not.toHaveTextContent('Config update failed');
    expect(screen.getByRole('radio', { name: OFF })).toBeChecked();
    expect(restart).not.toHaveBeenCalled();
  });

  it('shows a device fixed in .env as fixed, and only blocks the choice that changes it', async () => {
    seed(false, 'cpu', { device: true });
    await renderItem();
    expect(screen.getByText('set in .env')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: GPU })).toBeDisabled();
    expect(screen.getByRole('radio', { name: CPU })).toBeEnabled();
  });

  it('does not send an enabled switch that .env fixes on', async () => {
    seed(true, 'cpu', { enabled: true });
    render(<SpeechCheckItem library="missing" mode="cpu" />);
    await waitFor(() => expect(screen.getByRole('radio', { name: GPU })).toBeEnabled());
    expect(screen.getByText('set in .env')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: OFF })).toBeDisabled();
    await userEvent.click(screen.getByRole('radio', { name: GPU }));
    expect(putConfig.mock.calls).toEqual([[{ 'qa.asr.device': 'cuda' }]]);
  });
  it('keeps the running download when the engine restart ends', async () => {
    let restarted!: (v: { ok: boolean }) => void;
    restart.mockReturnValue(new Promise((resolve) => (restarted = resolve)));
    let jobStatus = 'installing';
    const stub = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url !== '/api/whisper/install/j1') return stub(url, init);
      const body = { id: 'j1', status: jobStatus, libraryStep: 'running', step: null, error: null };
      return { ok: true, status: 200, json: async () => body } as Response;
    });
    const onInstalled = vi.fn();
    await renderItem('missing', { onInstalled });
    await userEvent.click(screen.getByRole('radio', { name: GPU }));
    await userEvent.click(await screen.findByRole('button', { name: 'Download' }));
    expect(await screen.findByTestId('whisper-install-job')).toBeInTheDocument();
    const reads = vi.mocked(api.getSidecarHealth).mock.calls.length;

    restarted({ ok: true });
    /* The card reads the settings and the engine again, without starting over. */
    await waitFor(() =>
      expect(vi.mocked(api.getSidecarHealth).mock.calls.length).toBeGreaterThan(reads),
    );
    expect(screen.getByTestId('whisper-install-job')).toBeInTheDocument();
    jobStatus = 'installed';
    await waitFor(() => expect(onInstalled).toHaveBeenCalledTimes(1), { timeout: 4000 });
  });

  /* Not installed: a full install whose library step failed, so the card's own
     read of the install state is from before it. */
  it.each([
    [true, 'Download'],
    [false, 'Install Whisper ASR'],
  ])(
    'drops a failed library download on switching to the CPU (installed before: %s)',
    async (installed, start) => {
      let ready = installed;
      vi.mocked(fetch).mockImplementation(async (url, init) => {
        const failed = { id: 'j1', status: 'error', libraryStep: 'failed', step: null, error: 'x' };
        const running = { ...failed, status: 'installing', libraryStep: 'running', error: null };
        if (url === '/api/whisper/install/j1') ready = true;
        const body =
          url === '/api/whisper/detect'
            ? {
                state: ready ? 'ready' : 'not-installed',
                installed: ready,
                gpuLibrary: 'missing',
              }
            : url === '/api/whisper/install/j1'
              ? failed
              : init?.method === 'POST'
                ? running
                : {};
        return { ok: true, status: 200, json: async () => body } as Response;
      });
      await renderItem('missing');
      await userEvent.click(screen.getByRole('radio', { name: GPU }));
      await userEvent.click(await screen.findByRole('button', { name: start }));
      await screen.findByTestId('whisper-install-error', undefined, { timeout: 4000 });
      await userEvent.click(screen.getByRole('radio', { name: CPU }));
      expect(await screen.findByTestId('whisper-install-ready')).toBeInTheDocument();
      expect(screen.queryByTestId('whisper-install-error')).not.toBeInTheDocument();
    },
  );

  it('drops a library download that fails after the switch to the CPU', async () => {
    let jobStatus = 'installing';
    const stub = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url !== '/api/whisper/install/j1') return stub(url, init);
      const body = {
        id: 'j1',
        status: jobStatus,
        libraryStep: jobStatus === 'error' ? 'failed' : 'running',
        step: null,
        error: jobStatus === 'error' ? 'x' : null,
      };
      return { ok: true, status: 200, json: async () => body } as Response;
    });
    await renderItem('missing');
    await userEvent.click(screen.getByRole('radio', { name: GPU }));
    await userEvent.click(await screen.findByRole('button', { name: 'Download' }));
    await screen.findByTestId('whisper-install-job');
    await userEvent.click(screen.getByRole('radio', { name: CPU }));
    await waitFor(() => expect(screen.getByRole('radio', { name: CPU })).toBeChecked());
    jobStatus = 'error';
    expect(
      await screen.findByTestId('whisper-install-ready', undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('whisper-install-error')).not.toBeInTheDocument();
  });

  it('reads the card again when the library arrives from elsewhere', async () => {
    let gpuLibrary = 'missing';
    const stub = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url !== '/api/whisper/detect') return stub(url, init);
      const body = { state: 'ready', installed: true, gpuLibrary };
      return { ok: true, status: 200, json: async () => body } as Response;
    });
    seed(true, 'cuda');
    const { rerender } = render(<SpeechCheckItem library="missing" mode="gpu" />);
    await screen.findByRole('button', { name: 'Download' });
    gpuLibrary = 'present';
    rerender(<SpeechCheckItem library="present" mode="gpu" />);
    expect(await screen.findByTestId('whisper-install-ready')).toBeInTheDocument();
  });

  it('shows the result of its own download when the wizard then reads the library as present', async () => {
    let gpuLibrary = 'missing';
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const job = { id: 'j1', libraryStep: 'running', step: null, error: null };
      if (url === '/api/whisper/install/j1') gpuLibrary = 'present';
      const body =
        url === '/api/whisper/detect'
          ? { state: 'ready', installed: true, gpuLibrary }
          : { ...job, status: init?.method === 'POST' ? 'installing' : 'installed' };
      return { ok: true, status: 200, json: async () => body } as Response;
    });
    seed(true, 'cuda');
    const view = (library: Library) => (
      <SpeechCheckItem
        library={library}
        mode="gpu"
        onInstalled={() => rerender(view('present'))}
      />
    );
    const { rerender } = render(view('missing'));
    await userEvent.click(await screen.findByRole('button', { name: 'Download' }));
    expect(
      await screen.findByTestId('whisper-install-ready', undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId(/^whisper-install-(error|job|library)/)).not.toBeInTheDocument();
  });

  it('tells the wizard about a saved choice, and not about a refused one', async () => {
    const onSaved = vi.fn();
    await renderItem('missing', { onSaved });
    putConfig.mockRejectedValueOnce(new Error('Config update failed (400): {"error":"no"}'));
    await userEvent.click(screen.getByRole('radio', { name: GPU }));
    await screen.findByRole('alert');
    expect(onSaved).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('radio', { name: GPU }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it.each<Library>(['not-needed', 'unsupported'])(
    'checks On the CPU when the card is set but Whisper runs on the CPU (%s)',
    async (library) => {
      seed(true, 'cuda');
      await renderItem(library, { mode: 'cpu' });
      expect(screen.getByRole('radio', { name: CPU })).toBeChecked();
      expect(screen.queryByRole('radio', { name: GPU })).not.toBeInTheDocument();
    },
  );

  it('checks On the graphics card where the checklist says so, with no library to offer', async () => {
    seed(true, 'cuda');
    await renderItem('not-needed', { mode: 'gpu' });
    expect(screen.getByRole('radio', { name: 'On the graphics card (faster)' })).toBeChecked();
  });
});

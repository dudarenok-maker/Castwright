/* TtsNoticeBanner — the shared surface for TTS Load/Stop lifecycle notices.
   This is the surface that fixes the silent-revert bug: before it existed at
   the layout level, a Load failure fired from the top-bar pill (Analysing /
   Confirm / ready views) set loadErrorNotice on the shared hook state but had
   nowhere to render, so the pill just reverted to idle with no explanation. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { TtsNoticeBanner } from './tts-notice-banner';
import { api } from '../lib/api';
import type { EngineLifecycle } from '../lib/use-tts-lifecycle';

function makeReadyLifecycle(): EngineLifecycle {
  return { state: 'ready', onLoad: vi.fn(), onStop: vi.fn() };
}

describe('TtsNoticeBanner', () => {
  it('renders nothing when both notices are clear', () => {
    const { container } = render(
      <TtsNoticeBanner evictionNotice={null} loadErrorNotice={null} tripNotice={null} onDismiss={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders the eviction notice as an info line', () => {
    render(
      <TtsNoticeBanner
        evictionNotice="Analyzer unloaded to free VRAM for the voice engine."
        loadErrorNotice={null}
        tripNotice={null}
        onDismiss={vi.fn()}
      />,
    );
    expect(screen.getByText(/Analyzer unloaded to free VRAM/i)).toBeInTheDocument();
    /* Not an alert — eviction is informational, not an error. */
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders the load error as an alert and dismisses on click', () => {
    const onDismiss = vi.fn();
    render(
      <TtsNoticeBanner
        evictionNotice={null}
        loadErrorNotice="[Errno 22] Invalid argument"
        tripNotice={null}
        onDismiss={onDismiss}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('[Errno 22] Invalid argument');
    fireEvent.click(screen.getByRole('button', { name: /dismiss error/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('renders both notices together when both are set', () => {
    render(
      <TtsNoticeBanner
        evictionNotice="Analyzer unloaded to free VRAM for the voice engine."
        loadErrorNotice="Voice engine failed to load. Check the voice engine logs."
        tripNotice={null}
        onDismiss={vi.fn()}
      />,
    );
    expect(screen.getByText(/Analyzer unloaded/i)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/failed to load/i);
  });

  describe('trip notice (Task 16/16.5, #2974)', () => {
    it('renders the trip notice as an alert, distinct from loadErrorNotice, and dismisses on click', () => {
      const onDismiss = vi.fn();
      render(
        <TtsNoticeBanner
          evictionNotice={null}
          loadErrorNotice={null}
          tripNotice="Auto-reverted: GPU pin for qwen looked structurally too small and was reset to auto."
          onDismiss={onDismiss}
        />,
      );
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('Auto-reverted');
      fireEvent.click(screen.getByRole('button', { name: /dismiss gpu auto-revert notice/i }));
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it('renders alongside a load error notice without clobbering it', () => {
      render(
        <TtsNoticeBanner
          evictionNotice={null}
          loadErrorNotice="Voice engine failed to load. Check the voice engine logs."
          tripNotice="Voice engine kept crash-looping, but not tied to a specific GPU card — manual investigation needed."
          onDismiss={vi.fn()}
        />,
      );
      expect(screen.getByText(/not tied to a specific gpu card/i)).toBeInTheDocument();
      expect(screen.getByText(/failed to load/i)).toBeInTheDocument();
    });
  });

  describe('resident-model Stop row (Task 10 / #1839)', () => {
    it("leads with the action: the Stop button's VISIBLE text names the engine, and doubles as its accessible name", () => {
      /* This control duplicates the Status popover's own Stop pill for the
         same engine whenever that engine is resident (#1841 CI triage) — the
         two must have different accessible names. This banner copy names the
         engine directly on the button itself ("Stop Kokoro") instead of the
         popover's unchanged, generic "Stop (voice engine)" — the point here
         is the action, not a status readout, so the label reads on the
         button rather than via a hidden aria-label override. */
      render(
        <TtsNoticeBanner
          evictionNotice={null}
          loadErrorNotice={null}
          tripNotice={null}
          onDismiss={vi.fn()}
          kokoro={makeReadyLifecycle()}
        />,
      );
      const stopButton = screen.getByRole('button', { name: 'Stop Kokoro' });
      expect(stopButton).toBeInTheDocument();
      /* Visible text, not just the accessible name — proves the engine name
         is on-screen copy, not hidden aria-label-only copy. */
      expect(stopButton).toHaveTextContent('Stop Kokoro');
      expect(screen.queryByRole('button', { name: /^stop \(voice engine\)$/i })).not.toBeInTheDocument();
    });

    it('still shows the resident status as secondary copy alongside the action', () => {
      /* The status chip ("Kokoro ready") isn't gone — it just isn't the
         prominent element in this context anymore; the Stop button is. */
      render(
        <TtsNoticeBanner
          evictionNotice={null}
          loadErrorNotice={null}
          tripNotice={null}
          onDismiss={vi.fn()}
          kokoro={makeReadyLifecycle()}
        />,
      );
      expect(screen.getByText(/Kokoro ready/i)).toBeInTheDocument();
    });

    it('gives Kokoro and Coqui XTTS distinct Stop buttons when both are resident', () => {
      render(
        <TtsNoticeBanner
          evictionNotice={null}
          loadErrorNotice={null}
          tripNotice={null}
          onDismiss={vi.fn()}
          kokoro={makeReadyLifecycle()}
          coqui={makeReadyLifecycle()}
        />,
      );
      expect(screen.getByRole('button', { name: 'Stop Kokoro' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Stop Coqui XTTS' })).toBeInTheDocument();
    });

    it('renders nothing extra when neither engine is resident', () => {
      const { container } = render(
        <TtsNoticeBanner
          evictionNotice={null}
          loadErrorNotice={null}
          tripNotice={null}
          onDismiss={vi.fn()}
          kokoro={{ state: 'idle', onLoad: vi.fn(), onStop: vi.fn() }}
        />,
      );
      expect(container).toBeEmptyDOMElement();
    });
  });

  describe('Coqui text-splitting auto-install notice (#4961)', () => {
    const base = { evictionNotice: null, loadErrorNotice: null, tripNotice: null, onDismiss: vi.fn() };

    it('shows the installing line with no dismiss button', () => {
      render(
        <TtsNoticeBanner
          {...base}
          coquiExtras={{ status: 'installing', message: 'Adding the Coqui text-splitting packages.' }}
        />,
      );
      expect(screen.getByText(/Adding the Coqui text-splitting packages/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Dismiss Coqui text-splitting/ })).not.toBeInTheDocument();
    });

    it('shows a failure as an alert and dismisses it locally', () => {
      render(
        <TtsNoticeBanner
          {...base}
          coquiExtras={{ status: 'failed', message: 'Could not add the Coqui text-splitting packages.' }}
        />,
      );
      expect(screen.getByRole('alert')).toHaveTextContent(/Could not add the Coqui text-splitting packages/);
      fireEvent.click(screen.getByRole('button', { name: /Dismiss Coqui text-splitting/ }));
      expect(screen.queryByText(/Could not add the Coqui/)).not.toBeInTheDocument();
    });

    it('shows the done line as a non-alert status', () => {
      render(
        <TtsNoticeBanner
          {...base}
          coquiExtras={{ status: 'installed', message: 'Coqui text-splitting packages installed.' }}
        />,
      );
      expect(screen.getByRole('status')).toHaveTextContent(/installed/);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('renders nothing when there is no notice', () => {
      const { container } = render(<TtsNoticeBanner {...base} coquiExtras={null} />);
      expect(container).toBeEmptyDOMElement();
    });

    describe('dismissal persistence (#4961 M5)', () => {
      const installed = { status: 'installed' as const, message: 'Coqui text-splitting packages installed.' };
      const failed = { status: 'failed' as const, message: 'Could not add the Coqui text-splitting packages.' };
      beforeEach(() => localStorage.clear());
      afterEach(() => vi.restoreAllMocks());

      it('a dismissed "installed" line does not come back on a reload or a new tab (remount)', () => {
        const first = render(<TtsNoticeBanner {...base} coquiExtras={installed} />);
        fireEvent.click(screen.getByRole('button', { name: /Dismiss Coqui text-splitting/ }));
        expect(screen.queryByText(/installed/)).not.toBeInTheDocument();
        first.unmount();

        const { container } = render(<TtsNoticeBanner {...base} coquiExtras={installed} />);
        expect(container).toBeEmptyDOMElement();
      });

      it('a new failed state still shows after "installed" was dismissed', () => {
        const first = render(<TtsNoticeBanner {...base} coquiExtras={installed} />);
        fireEvent.click(screen.getByRole('button', { name: /Dismiss Coqui text-splitting/ }));
        first.unmount();

        render(<TtsNoticeBanner {...base} coquiExtras={failed} />);
        expect(screen.getByRole('alert')).toHaveTextContent(/Could not add the Coqui/);
      });

      it('a dismissed failure is not persisted: the next boot reporting it again shows it', () => {
        const first = render(<TtsNoticeBanner {...base} coquiExtras={failed} />);
        fireEvent.click(screen.getByRole('button', { name: /Dismiss Coqui text-splitting/ }));
        first.unmount();

        render(<TtsNoticeBanner {...base} coquiExtras={failed} />);
        expect(screen.getByRole('alert')).toBeInTheDocument();
      });

      it('an installing state shows regardless of a stored dismissal', () => {
        localStorage.setItem('castwright:dismissedCoquiExtrasInstalled', '1');
        render(
          <TtsNoticeBanner {...base} coquiExtras={{ status: 'installing', message: 'Adding the Coqui text-splitting packages.' }} />,
        );
        expect(screen.getByText(/Adding the Coqui text-splitting packages/)).toBeInTheDocument();
      });

      it('a later install runs its own "installed" line, which shows again after an earlier one was dismissed (#4961 pass-2 minor)', () => {
        const first = render(<TtsNoticeBanner {...base} coquiExtras={installed} />);
        fireEvent.click(screen.getByRole('button', { name: /Dismiss Coqui text-splitting/ }));
        first.unmount();
        expect(localStorage.getItem('castwright:dismissedCoquiExtrasInstalled')).toBe('1');

        const run2 = render(
          <TtsNoticeBanner {...base} coquiExtras={{ status: 'installing', message: 'Adding the Coqui text-splitting packages.' }} />,
        );
        expect(localStorage.getItem('castwright:dismissedCoquiExtrasInstalled')).toBeNull();
        run2.rerender(<TtsNoticeBanner {...base} coquiExtras={installed} />);
        expect(screen.getByText(/Coqui text-splitting packages installed/)).toBeInTheDocument();

        run2.unmount(); // and it stays visible on a reload
        render(<TtsNoticeBanner {...base} coquiExtras={installed} />);
        expect(screen.getByText(/Coqui text-splitting packages installed/)).toBeInTheDocument();
      });

      it('survives storage that throws (private window): still dismisses for this mount', () => {
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
          throw new Error('denied');
        });
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new Error('denied');
        });
        render(<TtsNoticeBanner {...base} coquiExtras={installed} />);
        fireEvent.click(screen.getByRole('button', { name: /Dismiss Coqui text-splitting/ }));
        expect(screen.queryByText(/installed/)).not.toBeInTheDocument();
      });
    });

    describe('touch targets (#4961 M5)', () => {
      it.each([
        ['coqui extras', () => <TtsNoticeBanner {...base} coquiExtras={{ status: 'failed', message: 'x' }} />, /Dismiss Coqui text-splitting/],
        ['GPU auto-revert', () => <TtsNoticeBanner {...base} tripNotice="Auto-reverted." />, /dismiss gpu auto-revert/i],
        ['load error', () => <TtsNoticeBanner {...base} loadErrorNotice="boom" />, /dismiss error/i],
      ])('the %s dismiss button is 44px on touch and compact with a mouse', (_n, ui, name) => {
        render(ui());
        const cls = screen.getByRole('button', { name }).className;
        expect(cls).toContain('min-h-[44px]');
        expect(cls).toContain('min-w-[44px]');
        expect(cls).toContain('fine-pointer:min-h-0');
        expect(cls).toContain('fine-pointer:min-w-0');
      });
    });
  });

  describe('Whisper model load failure row (#2131)', () => {
    const base = { evictionNotice: null, loadErrorNotice: null, tripNotice: null, onDismiss: vi.fn() };
    const dismissName = 'Dismiss Whisper model notice';

    it('renders one alert row naming the model and the setting', () => {
      render(<TtsNoticeBanner {...base} asrLoadFailedModel="basee" />);
      const alerts = screen.getAllByRole('alert');
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toHaveTextContent('basee');
      expect(alerts[0]).toHaveTextContent('qa.asr.model');
      expect(alerts[0]).toHaveTextContent('Content-QA (Whisper) model');
    });

    it('the copy meets the contract', () => {
      render(<TtsNoticeBanner {...base} asrLoadFailedModel="basee" />);
      const text = screen.getByRole('alert').textContent ?? '';
      expect(text).not.toMatch(/misspel/i);
      expect(text).not.toMatch(/typo/i);
      expect(text).not.toContain('Speech checks are off');
      expect(text).toContain("The name may be wrong, or the model's files may be damaged or unsupported.");
      /* The surface fires only for a bad name or bad weights; a download or network
         failure is retried and never reaches it, so the copy must not name them. */
      expect(text).not.toMatch(/network|download/i);
    });

    it('renders nothing when the prop is null and nothing else is set', () => {
      const { container, rerender } = render(<TtsNoticeBanner {...base} asrLoadFailedModel={null} />);
      expect(container).toBeEmptyDOMElement();
      /* Nor beside another notice, which keeps the banner mounted. */
      rerender(<TtsNoticeBanner {...base} evictionNotice="Evicted." asrLoadFailedModel={null} />);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('the close button calls onDismissAsrLoadFailure once and does not call onDismiss', () => {
      const onDismiss = vi.fn();
      const onDismissAsrLoadFailure = vi.fn();
      render(
        <TtsNoticeBanner
          {...base}
          onDismiss={onDismiss}
          asrLoadFailedModel="basee"
          onDismissAsrLoadFailure={onDismissAsrLoadFailure}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: dismissName }));
      expect(onDismissAsrLoadFailure).toHaveBeenCalledTimes(1);
      expect(onDismiss).not.toHaveBeenCalled();
    });

    it('the dismiss button has the touch-target classes and an accessible name', () => {
      render(<TtsNoticeBanner {...base} asrLoadFailedModel="basee" />);
      const button = screen.getByRole('button', { name: dismissName });
      expect(button).toHaveAttribute('aria-label', dismissName);
      expect(button.className).toContain('min-h-[44px] min-w-[44px]');
      expect(button.className).toContain('fine-pointer:min-h-0');
      expect(button.className).toContain('fine-pointer:min-w-0');
    });

    it('a 120-character model name does not force a single line', () => {
      const long = 'x'.repeat(120);
      render(<TtsNoticeBanner {...base} asrLoadFailedModel={long} />);
      const row = screen.getByRole('alert');
      expect(row).toHaveClass('max-w-prose');
      /* min-w-0 lets the flex item shrink below the unbroken name's width. */
      expect(screen.getByText((t) => t.includes(long))).toHaveClass('break-words', 'min-w-0');
    });
  });
});

describe('TtsNoticeBanner — voice engine down (#6426)', () => {
  const LINE =
    'The voice engine is down: it stopped trying to restart. The running chapter fails, and queued chapters wait.';
  const props = {
    evictionNotice: null,
    loadErrorNotice: null,
    tripNotice: null,
    onDismiss: vi.fn(),
  };
  const restartButton = () => screen.getByRole('button', { name: 'Restart voice engine' });

  afterEach(() => vi.restoreAllMocks());

  it('shows the down line, not dismissable, only with ttsDown', () => {
    const { container, rerender } = render(<TtsNoticeBanner {...props} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<TtsNoticeBanner {...props} ttsDown />);
    expect(screen.getByRole('alert')).toHaveTextContent(LINE);
    expect(screen.getAllByRole('button')).toEqual([restartButton()]);
  });

  it('names the RAM limit, and how to change it, when that limit caused the trip (#6775)', () => {
    render(<TtsNoticeBanner {...props} ttsDown ttsTripped ttsRamLimit />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(
      'The voice engine is down: it kept restarting, the last time because it reached its RAM limit, so it stopped trying. Raise "Hard restart threshold" in Advanced Configuration, or set it to -1 for no limit, then restart Castwright. A SIDECAR_RESTART_MB line in server/.env wins over that field. Until then, the running chapter fails and queued chapters wait.',
    );
    expect(alert).not.toHaveTextContent('graphics card');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('offers no restart button on a trip, which the restart route refuses', () => {
    render(<TtsNoticeBanner {...props} ttsDown ttsTripped />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The voice engine is down: it kept crashing on a graphics card, so it stopped restarting, and restarting it from here cannot fix that. Check "Voice engine & device" in Advanced Configuration, then restart Castwright. Until then, the running chapter fails and queued chapters wait.',
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('restarts once, disabled while in flight, then says it restarted', async () => {
    let finish!: (v: { ok: boolean }) => void;
    const restart = vi.spyOn(api, 'restartSidecar').mockImplementation(
      () => new Promise<{ ok: boolean }>((r) => (finish = r)),
    );
    render(<TtsNoticeBanner {...props} ttsDown />);
    fireEvent.click(restartButton());
    expect(restart).toHaveBeenCalledTimes(1);
    expect(restartButton()).toBeDisabled();
    await act(async () => finish({ ok: true }));
    expect(screen.getByText('Voice engine restarted.')).toBeInTheDocument();
  });

  it('shows the thrown message when the restart fails, and lets the user retry', async () => {
    vi.spyOn(api, 'restartSidecar').mockRejectedValue(new Error('A restart is already running.'));
    render(<TtsNoticeBanner {...props} ttsDown />);
    fireEvent.click(restartButton());
    expect(await screen.findByText('A restart is already running.')).toBeInTheDocument();
    expect(restartButton()).toBeEnabled();
    expect(screen.queryByText('Voice engine restarted.')).not.toBeInTheDocument();
  });

  it('forgets the last outcome once ttsDown clears, so a later outage starts clean', async () => {
    vi.spyOn(api, 'restartSidecar').mockResolvedValue({ ok: true });
    const { rerender } = render(<TtsNoticeBanner {...props} ttsDown />);
    fireEvent.click(restartButton());
    await screen.findByText('Voice engine restarted.');
    rerender(<TtsNoticeBanner {...props} />);
    rerender(<TtsNoticeBanner {...props} ttsDown />);
    expect(screen.queryByText('Voice engine restarted.')).not.toBeInTheDocument();
  });
});

describe('Whisper graphics card library notice (#6319)', () => {
  const base = { evictionNotice: null, loadErrorNotice: null, tripNotice: null, onDismiss: vi.fn() };
  const KEY = 'castwright:dismissedWhisperGpuInstalled';
  const line = (status: 'missing' | 'installing' | 'installed' | 'failed' | 'not-working') => ({
    status,
    message: `Whisper ${status} message.`,
  });
  const dismiss = () => screen.queryByRole('button', { name: 'Dismiss Whisper graphics card notice' });
  const fetchMock = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response('{}', { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['missing', 'status', 'Download', true],
    ['installing', 'status', null, false],
    ['installed', 'status', null, true],
    ['failed', 'alert', 'Try again', true],
    ['not-working', 'status', null, true],
  ] as const)('shows the %s line', (status, role, action, dismissable) => {
    render(<TtsNoticeBanner {...base} whisperGpu={line(status)} />);
    expect(screen.getByRole(role)).toHaveTextContent(`Whisper ${status} message.`);
    for (const name of ['Download', 'Try again']) {
      expect(screen.queryByRole('button', { name }) !== null).toBe(name === action);
    }
    expect(dismiss() !== null).toBe(dismissable);
  });

  it.each([
    ['missing', 'Download'],
    ['failed', 'Try again'],
  ] as const)('%s: a double click posts the install once', async (status, action) => {
    const onStarted = vi.fn();
    render(
      <TtsNoticeBanner {...base} whisperGpu={line(status)} onWhisperInstallStarted={onStarted} />,
    );
    const button = screen.getByRole('button', { name: action });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/whisper/install', { method: 'POST' });
  });

  it('shows the server sentence when the install is refused', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'The runtime is busy.' }), { status: 409 }),
    );
    render(<TtsNoticeBanner {...base} whisperGpu={line('missing')} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(await screen.findByText('The runtime is busy.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled();
  });

  it.each(['missing', 'installed', 'failed', 'not-working'] as const)(
    'a dismissal of %s hides that status only',
    (status) => {
      const other = status === 'missing' ? 'failed' : 'missing';
      const view = render(<TtsNoticeBanner {...base} whisperGpu={line(status)} />);
      fireEvent.click(dismiss()!);
      expect(screen.queryByText(`Whisper ${status} message.`)).not.toBeInTheDocument();
      view.rerender(<TtsNoticeBanner {...base} whisperGpu={line(other)} />);
      expect(screen.getByText(`Whisper ${other} message.`)).toBeInTheDocument();
    },
  );

  it('shows a status again when it comes back after another one', () => {
    const view = render(<TtsNoticeBanner {...base} whisperGpu={line('failed')} />);
    fireEvent.click(dismiss()!);
    view.rerender(<TtsNoticeBanner {...base} whisperGpu={line('installing')} />);
    view.rerender(<TtsNoticeBanner {...base} whisperGpu={line('failed')} />);
    expect(screen.getByText('Whisper failed message.')).toBeInTheDocument();
  });

  it('keeps the installed dismissal across mounts, and only that one', () => {
    for (const status of ['missing', 'installed'] as const) {
      const first = render(<TtsNoticeBanner {...base} whisperGpu={line(status)} />);
      fireEvent.click(dismiss()!);
      first.unmount();
    }
    expect(localStorage.getItem(KEY)).toBe('1');
    const installed = render(<TtsNoticeBanner {...base} whisperGpu={line('installed')} />);
    expect(installed.container).toBeEmptyDOMElement();
    installed.unmount();
    render(<TtsNoticeBanner {...base} whisperGpu={line('missing')} />);
    expect(screen.getByText('Whisper missing message.')).toBeInTheDocument();
  });

  it('forgets the installed dismissal when another status arrives, not when the line is absent', () => {
    localStorage.setItem(KEY, '1');
    const view = render(<TtsNoticeBanner {...base} whisperGpu={null} />);
    expect(localStorage.getItem(KEY)).toBe('1');
    view.rerender(<TtsNoticeBanner {...base} whisperGpu={line('installing')} />);
    expect(localStorage.getItem(KEY)).toBeNull();
    view.rerender(<TtsNoticeBanner {...base} whisperGpu={line('installed')} />);
    expect(screen.getByText('Whisper installed message.')).toBeInTheDocument();
  });
});

/* StepFfmpeg spec — fs-21 wave 2.
   Asserts the green "found" card on pass and per-OS install instructions
   + Re-check button on fail. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { StepFfmpeg } from './step-ffmpeg';
import type { SetupReadiness } from '../../lib/api';

const getAppInfoMock = vi.fn();
vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api');
  return { ...actual, api: { ...actual.api, getAppInfo: () => getAppInfoMock() } };
});

beforeEach(() => {
  getAppInfoMock.mockReset();
  getAppInfoMock.mockResolvedValue({ container: false });
});

function makeReadiness(status: 'pass' | 'fail' | 'outdated'): SetupReadiness {
  const ffmpeg =
    status === 'pass'
      ? { status: 'pass' as const, cause: 'pass' as const, message: 'ffmpeg and ffprobe are both installed.', remediation: '' }
      : status === 'outdated'
        /* ops-35 (#1877) — present but below the declared support floor. A
           SUPPORT floor means "untested", not "broken", so this is a warn and
           `ready` stays true. */
        ? {
            status: 'warn' as const,
            cause: 'ffmpeg-too-old' as const,
            message: 'ffmpeg 4.4 is older than Castwright supports (6.0+).',
            remediation: 'Upgrade ffmpeg, then click Recheck.',
          }
        : { status: 'fail' as const, cause: 'both-missing' as const, message: 'ffmpeg and ffprobe are not on PATH.', remediation: 'Install ffmpeg.' };
  return {
    ready: status !== 'fail',
    completedAt: null,
    blockers: {
      sidecar: { status: 'pass', cause: 'pass', message: '', remediation: '' },
      tts: { status: 'pass', cause: 'pass', message: '', remediation: '' },
      analyzer: { status: 'pass', cause: 'pass', message: '', remediation: '' },
      ffmpeg,
    },
    info: { gpu: '', vramTotalMb: null },
    speechCheck: { mode: 'off', library: 'not-needed' },
  };
}

describe('StepFfmpeg', () => {
  describe('when ffmpeg blocker is pass', () => {
    it('renders a ready / found indication', () => {
      render(<StepFfmpeg readiness={makeReadiness('pass')} onRefetch={vi.fn()} />);
      expect(screen.getByText(/audio assembly ready/i)).toBeInTheDocument();
    });

    it('uses the plain-language "Audio assembly" heading, not raw "ffmpeg"', () => {
      render(<StepFfmpeg readiness={makeReadiness('pass')} onRefetch={vi.fn()} />);
      expect(screen.getByRole('heading', { name: /audio assembly/i })).toBeInTheDocument();
    });

    it('does NOT render install instructions', () => {
      render(<StepFfmpeg readiness={makeReadiness('pass')} onRefetch={vi.fn()} />);
      expect(screen.queryByText(/winget install ffmpeg/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/brew install ffmpeg/i)).not.toBeInTheDocument();
    });
  });

  describe('when ffmpeg blocker is fail', () => {
    it('renders Windows install instructions', () => {
      render(<StepFfmpeg readiness={makeReadiness('fail')} onRefetch={vi.fn()} />);
      expect(screen.getByText(/winget install ffmpeg/i)).toBeInTheDocument();
    });

    it('renders macOS install instructions', () => {
      render(<StepFfmpeg readiness={makeReadiness('fail')} onRefetch={vi.fn()} />);
      expect(screen.getByText(/brew install ffmpeg/i)).toBeInTheDocument();
    });

    it('renders Linux install instructions', () => {
      render(<StepFfmpeg readiness={makeReadiness('fail')} onRefetch={vi.fn()} />);
      expect(screen.getByText(/sudo apt install ffmpeg/i)).toBeInTheDocument();
    });

    it('renders a Re-check button that calls onRefetch', () => {
      const onRefetch = vi.fn();
      render(<StepFfmpeg readiness={makeReadiness('fail')} onRefetch={onRefetch} />);
      const btn = screen.getByRole('button', { name: /re-check/i });
      fireEvent.click(btn);
      expect(onRefetch).toHaveBeenCalledTimes(1);
    });
  });

  /* ops-35 (#1877). Before this, `passed` was a two-way boolean on
     status === 'pass', so a 'warn' fell through to the missing branch and told
     a user who HAS ffmpeg that it "isn't installed yet". */
  describe('when ffmpeg is present but below the support floor', () => {
    it('renders the outdated card, not the ready card', () => {
      render(<StepFfmpeg readiness={makeReadiness('outdated')} onRefetch={vi.fn()} />);
      expect(screen.getByTestId('step-ffmpeg-outdated')).toBeInTheDocument();
      expect(screen.queryByTestId('step-ffmpeg-ready')).not.toBeInTheDocument();
    });

    it('does NOT claim ffmpeg is missing', () => {
      render(<StepFfmpeg readiness={makeReadiness('outdated')} onRefetch={vi.fn()} />);
      expect(screen.queryByTestId('step-ffmpeg-missing')).not.toBeInTheDocument();
      expect(screen.queryByText(/isn’t installed yet/i)).not.toBeInTheDocument();
    });

    it('shows the detected version and the required floor', () => {
      render(<StepFfmpeg readiness={makeReadiness('outdated')} onRefetch={vi.fn()} />);
      expect(screen.getByText(/ffmpeg 4\.4 is older than Castwright supports \(6\.0\+\)/i)).toBeInTheDocument();
    });

    it('offers upgrade commands for an already-installed ffmpeg', () => {
      render(<StepFfmpeg readiness={makeReadiness('outdated')} onRefetch={vi.fn()} />);
      expect(screen.getByText(/winget upgrade Gyan\.FFmpeg/i)).toBeInTheDocument();
      expect(screen.getByText(/brew upgrade ffmpeg/i)).toBeInTheDocument();
      // The missing card's Windows/macOS *install* commands must not appear here.
      expect(screen.queryByText(/winget install ffmpeg/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/brew install ffmpeg/i)).not.toBeInTheDocument();
    });

    /* The `ffmpeg` snap's stable channel is 4.3.1 (2020) — OLDER than Ubuntu
       22.04's own 4.4.2 — so recommending it would downgrade the exact users
       this card is shown to. An earlier draft did; this pins that it doesn't. */
    it('never recommends the ffmpeg snap, which is older than the build it would replace', () => {
      render(<StepFfmpeg readiness={makeReadiness('outdated')} onRefetch={vi.fn()} />);
      expect(screen.queryByText(/snap install/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/apt remove/i)).not.toBeInTheDocument();
    });

    it('says plainly that Ubuntu 22.04 has no in-repo route to the floor', () => {
      render(<StepFfmpeg readiness={makeReadiness('outdated')} onRefetch={vi.fn()} />);
      expect(screen.getByText(/22\.04 tops out at 4\.4/i)).toBeInTheDocument();
    });

    it('links the documentation so the floor can be verified', () => {
      render(<StepFfmpeg readiness={makeReadiness('outdated')} onRefetch={vi.fn()} />);
      const link = screen.getByRole('link', { name: /prerequisites/i });
      expect(link).toHaveAttribute('href', expect.stringContaining('Installing-Castwright'));
    });

    it('renders a Re-check button that calls onRefetch', () => {
      const onRefetch = vi.fn();
      render(<StepFfmpeg readiness={makeReadiness('outdated')} onRefetch={onRefetch} />);
      fireEvent.click(screen.getByRole('button', { name: /re-check/i }));
      expect(onRefetch).toHaveBeenCalledTimes(1);
    });
  });
});

/* Plan 307 task 8 (#433) — a container ships without ffmpeg and has no package
   manager the user can reach, so the missing card installs it. */
describe('StepFfmpeg in a container', () => {
  const fetchMock = vi.fn();
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const job = (patch: Record<string, unknown>) => ({
    id: '1',
    status: 'installing',
    step: null,
    error: null,
    startedAt: 0,
    updatedAt: 0,
    ...patch,
  });

  beforeEach(() => {
    getAppInfoMock.mockResolvedValue({ container: true });
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const noCommands = () => {
    expect(screen.queryByText(/winget/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/brew /i)).not.toBeInTheDocument();
    expect(screen.queryByText(/apt install/i)).not.toBeInTheDocument();
  };
  const installButton = () => screen.findByRole('button', { name: /^install ffmpeg$/i });

  it('the missing card shows an Install button and no package-manager commands', async () => {
    render(<StepFfmpeg readiness={makeReadiness('fail')} onRefetch={vi.fn()} />);
    expect(await installButton()).toBeInTheDocument();
    noCommands();
  });

  it('shows the button at once when the diagnosis offers ffmpeg-install, before /api/info answers', () => {
    getAppInfoMock.mockReturnValue(new Promise(() => {}));
    const readiness = makeReadiness('fail');
    readiness.blockers.ffmpeg.action = { kind: 'ffmpeg-install', label: 'Install ffmpeg' };
    render(<StepFfmpeg readiness={readiness} onRefetch={vi.fn()} />);
    expect(screen.getByRole('button', { name: /^install ffmpeg$/i })).toBeInTheDocument();
    noCommands();
  });

  it('keeps a Re-check button', async () => {
    const onRefetch = vi.fn();
    render(<StepFfmpeg readiness={makeReadiness('fail')} onRefetch={onRefetch} />);
    await installButton();
    fireEvent.click(screen.getByRole('button', { name: /re-check/i }));
    expect(onRefetch).toHaveBeenCalledTimes(1);
  });

  it('shows the job step while installing, then asks for a re-check', async () => {
    const onRefetch = vi.fn();
    let polls = 0;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return Promise.resolve(json(job({ status: 'detecting' }), 202));
      polls += 1;
      return Promise.resolve(
        json(polls === 1 ? job({ step: 'Downloading ffmpeg… 40%' }) : job({ status: 'installed' })),
      );
    });
    render(<StepFfmpeg readiness={makeReadiness('fail')} onRefetch={onRefetch} />);
    fireEvent.click(await installButton());
    expect(await screen.findByText('Downloading ffmpeg… 40%', {}, { timeout: 4000 })).toBeInTheDocument();
    await waitFor(() => expect(onRefetch).toHaveBeenCalledTimes(1), { timeout: 4000 });
    expect(fetchMock).toHaveBeenCalledWith('/api/ffmpeg/install', { method: 'POST' });
    expect(fetchMock).toHaveBeenCalledWith('/api/ffmpeg/install/1', {
      signal: expect.any(AbortSignal),
    });
  });

  it('shows why a failed job failed and starts again on Try again', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(
        init?.method === 'POST'
          ? json(job({ status: 'detecting' }), 202)
          : json(job({ status: 'error', error: 'Downloading ffmpeg failed: HTTP 404.' })),
      ),
    );
    render(<StepFfmpeg readiness={makeReadiness('fail')} onRefetch={vi.fn()} />);
    fireEvent.click(await installButton());
    expect(
      await screen.findByText('Downloading ffmpeg failed: HTTP 404.', {}, { timeout: 4000 }),
    ).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
  });

  it('a refused start offers Try again, and an unknown job brings back Install', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Containers only.' }, 409));
    const onRefetch = vi.fn();
    render(<StepFfmpeg readiness={makeReadiness('fail')} onRefetch={onRefetch} />);
    fireEvent.click(await installButton());
    expect(await screen.findByText('Containers only.')).toBeInTheDocument();

    fetchMock.mockResolvedValueOnce(json(job({ status: 'detecting' }), 202));
    fetchMock.mockResolvedValueOnce(json({ error: 'gone' }, 404));
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    await waitFor(() => expect(onRefetch).toHaveBeenCalledTimes(1), { timeout: 4000 });
    expect(screen.getByRole('button', { name: /install ffmpeg/i })).toBeEnabled();
  });

  it('a passing ffmpeg shows the ready card with no Install button', () => {
    render(<StepFfmpeg readiness={makeReadiness('pass')} onRefetch={vi.fn()} />);
    expect(screen.getByTestId('step-ffmpeg-ready')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /install ffmpeg/i })).not.toBeInTheDocument();
  });

  it('outside a container the missing card has no Install button', async () => {
    getAppInfoMock.mockResolvedValue({ container: false });
    render(<StepFfmpeg readiness={makeReadiness('fail')} onRefetch={vi.fn()} />);
    await act(async () => {});
    expect(screen.getByText(/sudo apt install ffmpeg/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /install ffmpeg/i })).not.toBeInTheDocument();
  });
});

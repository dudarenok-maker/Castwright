/* #433 — one failed or hung poll must not freeze an install card. Every card
   that polls an install job through useInstallJobPoll is run through the same
   cases. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { ReactElement } from 'react';
import { CoquiInstall } from './coqui-install';
import { FfmpegInstall } from './ffmpeg-install';
import { KokoroInstall } from './kokoro-install';
import { OllamaInstall } from './ollama-install';
import { QwenInstall } from './qwen-install';
import { WhisperInstall } from './whisper-install';

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const idle = { state: 'not-installed' as const, packageBroken: false, packageFault: 'ok' as const };
const running = {
  id: '1',
  status: 'installing',
  step: 'Working',
  error: null,
  platform: 'linux',
  arch: 'x64',
  bytesReceived: 0,
  bytesTotal: null,
  manualInstallerPath: null,
};

type Card = {
  name: string;
  render: (onInstalled: () => void) => ReactElement;
  button: RegExp;
  interval: number;
  detects?: boolean;
};

const cards: Card[] = [
  {
    name: 'qwen',
    render: (done) => <QwenInstall status={idle} onInstalled={done} />,
    button: /^install qwen3-tts/i,
    interval: 1_500,
  },
  {
    name: 'kokoro',
    render: (done) => <KokoroInstall status={idle} onInstalled={done} />,
    button: /^install kokoro/i,
    interval: 1_500,
  },
  {
    name: 'coqui',
    render: (done) => <CoquiInstall status={idle} onInstalled={done} />,
    button: /^install coqui/i,
    interval: 1_500,
  },
  {
    name: 'whisper',
    render: (done) => <WhisperInstall onInstalled={done} />,
    button: /^install whisper/i,
    interval: 1_500,
    detects: true,
  },
  {
    name: 'ollama',
    render: (done) => <OllamaInstall onChecked={done} />,
    button: /^install ollama/i,
    interval: 1_000,
    detects: true,
  },
  {
    name: 'ffmpeg',
    render: (done) => <FfmpegInstall onInstalled={done} />,
    button: /^install ffmpeg/i,
    interval: 1_000,
  },
];

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ok = (body: unknown) => () => Promise.resolve(json(body));
const down = () => Promise.reject(new TypeError('Failed to fetch'));
const serverError = () => Promise.resolve(json({ error: 'boom' }, 502));
const gone = () => Promise.resolve(json({ error: 'no' }, 404));
const hung = () => Promise.reject(new DOMException('signal timed out', 'TimeoutError'));

describe.each(cards)('$name install card — polling (#433)', (card) => {
  const tick = () => act(() => vi.advanceTimersByTimeAsync(card.interval));
  const jobCard = () => screen.getByTestId(`${card.name}-install-job`);

  function stub(...answers: Array<() => Promise<Response>>) {
    const polls = vi.fn<(init?: RequestInit) => void>();
    const detects = vi.fn();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/detect')) {
        detects();
        return Promise.resolve(json({ installed: false, state: 'not-installed', version: null }));
      }
      if (url.endsWith('/api/config')) return Promise.resolve(json({ values: {} }));
      /* The Whisper card reads this on mount (#6319); it is not a job poll. */
      if (url.endsWith('/api/sidecar/health')) return Promise.resolve(json({}));
      if (init?.method === 'POST') return Promise.resolve(json(running, 202));
      polls(init);
      return (answers.length > 1 ? answers.shift()! : answers[0]!)();
    });
    return { polls, detects };
  }

  async function install(onInstalled: () => void) {
    render(card.render(onInstalled));
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByRole('button', { name: card.button }));
    await act(() => vi.advanceTimersByTimeAsync(0));
  }

  it.each([
    ['a network error', down],
    ['a 5xx', serverError],
    ['a timed-out request', hung],
  ])('keeps polling after %s, says so, and finishes', async (_label, failure) => {
    const onInstalled = vi.fn();
    const { detects } = stub(
      failure,
      failure,
      ok(running),
      ok({ ...running, status: 'installed' }),
    );
    await install(onInstalled);
    const detectsBefore = detects.mock.calls.length;
    await tick();
    expect(jobCard()).toHaveTextContent(/connection lost.*retrying/i);
    await tick();
    await tick();
    expect(jobCard()).not.toHaveTextContent(/connection lost/i);
    await tick();
    expect(onInstalled).toHaveBeenCalledTimes(1);
    if (card.detects) expect(detects.mock.calls.length).toBe(detectsBefore + 1);
  });

  it('drops a job the server no longer knows and re-reads the state', async () => {
    const onInstalled = vi.fn();
    const { polls, detects } = stub(gone);
    await install(onInstalled);
    const detectsBefore = detects.mock.calls.length;
    await tick();
    await tick();
    expect(screen.getByRole('button', { name: card.button })).toBeInTheDocument();
    expect(screen.queryByTestId(`${card.name}-install-job`)).not.toBeInTheDocument();
    expect(onInstalled).toHaveBeenCalledTimes(1);
    expect(polls).toHaveBeenCalledTimes(1);
    if (card.detects) expect(detects.mock.calls.length).toBe(detectsBefore + 1);
  });

  it.each([401, 403])('stops polling on a %s and says to pair again', async (status) => {
    const onInstalled = vi.fn();
    const { polls, detects } = stub(() => Promise.resolve(json({ error: 'no' }, status)));
    await install(onInstalled);
    const detectsBefore = detects.mock.calls.length;
    await tick();
    await tick();
    await tick();
    expect(polls).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/no longer authorized.*paired again/i)).toBeInTheDocument();
    expect(screen.queryByText(/connection lost/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(onInstalled).not.toHaveBeenCalled();
    expect(detects.mock.calls.length).toBe(detectsBefore);
  });

  it('gives each poll a timeout signal', async () => {
    const { polls } = stub(ok(running));
    await install(vi.fn());
    await tick();
    expect(polls.mock.calls[0]?.[0]?.signal).toBeInstanceOf(AbortSignal);
  });
});

/* StepEnvironment spec — fs-21 wave 2.
   Asserts the step renders the DevicePanel region and surfaces the
   readiness.info.gpu string passed in via props. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { api } from '../../lib/api';

/* Stub useAppInfo so DevicePanel renders without a Redux store. */
vi.mock('../../lib/use-app-info', () => ({
  useAppInfo: () => ({ info: null, error: null, refresh: vi.fn() }),
}));

import { StepEnvironment } from './step-environment';
import type { SetupReadiness } from '../../lib/api';

function makeReadiness(overrides: Partial<SetupReadiness> = {}): SetupReadiness {
  return {
    ready: true,
    completedAt: null,
    blockers: {
      sidecar: { status: 'pass', cause: 'pass', message: '', remediation: '' },
      ffmpeg: { status: 'pass', cause: 'pass', message: '', remediation: '' },
      tts: { status: 'pass', cause: 'pass', message: '', remediation: '' },
      analyzer: { status: 'pass', cause: 'pass', message: '', remediation: '' },
    },
    info: { gpu: 'cuda · 1.2 / 8.0 GB reserved', vramTotalMb: null },
    speechCheck: { mode: 'off', library: 'not-needed' },
    ...overrides,
  };
}

describe('StepEnvironment', () => {
  it('renders an Environment heading', () => {
    render(<StepEnvironment readiness={makeReadiness()} onRefetch={vi.fn()} />);
    expect(screen.getByRole('heading', { name: /environment/i })).toBeInTheDocument();
  });

  it('renders the gpu string from readiness.info.gpu', () => {
    const readiness = makeReadiness({ info: { gpu: 'Apple GPU (Metal)', vramTotalMb: null } });
    render(<StepEnvironment readiness={readiness} onRefetch={vi.fn()} />);
    expect(screen.getByText(/Apple GPU \(Metal\)/)).toBeInTheDocument();
  });

  it('renders a Re-check button that calls onRefetch', () => {
    const onRefetch = vi.fn();
    render(<StepEnvironment readiness={makeReadiness()} onRefetch={onRefetch} />);
    const btn = screen.getByRole('button', { name: /re-check/i });
    btn.click();
    expect(onRefetch).toHaveBeenCalledTimes(1);
  });

  it('renders the DevicePanel sentinel text', () => {
    render(<StepEnvironment readiness={makeReadiness()} onRefetch={vi.fn()} />);
    /* DevicePanel always renders its "Will it run on my machine?" heading. */
    expect(screen.getByText(/will it run on my machine/i)).toBeInTheDocument();
  });
});

describe('StepEnvironment detected card (#433)', () => {
  const status = (wantedProfile: string, needsRebuild: string | null = null) =>
    ({ runtime: { wantedProfile, needsRebuild, installedOnDisk: true } }) as never;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['nvidia', 'NVIDIA graphics card'],
    ['amd', 'AMD graphics card'],
    ['apple', 'Apple Silicon'],
    ['cpu', 'No supported graphics card (CPU)'],
  ])('names the %s card from wantedProfile', async (wanted, text) => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(status(wanted));
    render(<StepEnvironment readiness={makeReadiness()} onRefetch={vi.fn()} />);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('points at Rebuild when the card no longer matches the runtime', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(status('amd', 'card'));
    render(<StepEnvironment readiness={makeReadiness()} onRefetch={vi.fn()} />);
    expect(await screen.findByText(/rebuild it in the voice step/i)).toBeInTheDocument();
  });

  it('reads the card again after a new choice is saved', async () => {
    const get = vi.spyOn(api, 'getModelsStatus').mockResolvedValue(status('nvidia'));
    vi.spyOn(api, 'putConfig').mockResolvedValue({} as never);
    render(<StepEnvironment readiness={makeReadiness()} onRefetch={vi.fn()} />);
    await screen.findByText('NVIDIA graphics card');
    get.mockResolvedValue(status('amd', 'card'));
    fireEvent.change(screen.getByLabelText('GPU accelerator'), { target: { value: 'amd' } });
    expect(await screen.findByText('AMD graphics card')).toBeInTheDocument();
  });
});

describe('StepEnvironment card not checked yet (#6264)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const status = (cardUnknown: boolean) =>
    ({
      runtime: {
        wantedProfile: cardUnknown ? 'cpu' : 'nvidia',
        cardUnknown: cardUnknown || undefined,
        needsRebuild: null,
        installedOnDisk: false,
      },
    }) as never;

  it('says so instead of naming a card, and reads again until there is an answer', async () => {
    vi.useFakeTimers();
    const get = vi.spyOn(api, 'getModelsStatus').mockResolvedValue(status(true));
    render(<StepEnvironment readiness={makeReadiness()} onRefetch={vi.fn()} />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText('Your graphics card could not be checked yet.')).toBeInTheDocument();
    expect(screen.queryByText('Detected:')).not.toBeInTheDocument();
    expect(screen.queryByText(/no supported graphics card/i)).not.toBeInTheDocument();

    get.mockResolvedValue(status(false));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByText('NVIDIA graphics card')).toBeInTheDocument();
    expect(screen.queryByText(/could not be checked/i)).not.toBeInTheDocument();

    /* Answered: nothing more to read. */
    const reads = get.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(get).toHaveBeenCalledTimes(reads);
  });
});

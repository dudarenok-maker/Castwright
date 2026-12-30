/* #433 — the Rebuild, job-following and runtime-size behaviour of the voice
   engine runtime card, plus the confirmation it shares with the fix-action
   button. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { VenvBootstrap } from './venv-bootstrap';
import type { ModelsStatus } from '../lib/api';

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

type Runtime = ModelsStatus['runtime'];
const runtime = (over: Partial<Runtime> = {}): Runtime => ({
  installedOnDisk: true,
  pythonFound: true,
  process: 'ready',
  profile: 'nvidia',
  wantedProfile: 'nvidia',
  needsRebuild: null,
  fallback: null,
  job: null,
  kokoroCpuReason: null,
  ...over,
});

const engine = (state: ModelsStatus['engines']['qwen']['state']) => ({
  state,
  packageBroken: false,
  packageFault: 'ok' as const,
});
const engines = (qwen: boolean, coqui: boolean): ModelsStatus['engines'] => ({
  kokoro: engine('ready'),
  qwen: engine(qwen ? 'ready' : 'not-installed'),
  coqui: engine(coqui ? 'weights-missing' : 'not-installed'),
});

const jobBody = (status: string, over: Record<string, unknown> = {}) => ({
  id: '3',
  status,
  step: null,
  error: null,
  startedAt: 1,
  updatedAt: 1,
  ...over,
});

const rebuildButton = () => screen.getByRole('button', { name: /^rebuild/i });
const posts = () => fetchMock.mock.calls.filter((c) => c[1]?.method === 'POST');

describe('VenvBootstrap — runtime size (#433)', () => {
  it.each([
    ['nvidia', 'NVIDIA', 'about 8 GB'],
    ['amd', 'AMD', 'up to about 19 GB'],
    ['cpu', 'CPU', 'about 2 GB'],
  ] as const)('names the %s card and its size before the download', (wanted, name, size) => {
    render(
      <VenvBootstrap
        status={runtime({ installedOnDisk: false, profile: null, wantedProfile: wanted })}
      />,
    );
    const card = screen.getByTestId('venv-bootstrap-setup');
    expect(card).toHaveTextContent(`The ${name} runtime takes ${size} of disk space.`);
  });
});

describe('VenvBootstrap — Rebuild (#433)', () => {
  it('offers no Rebuild on a healthy runtime unless the page always offers it', () => {
    const { rerender } = render(<VenvBootstrap status={runtime()} />);
    expect(screen.queryByRole('button', { name: /^rebuild/i })).not.toBeInTheDocument();
    rerender(<VenvBootstrap status={runtime()} allowRebuild />);
    expect(rebuildButton()).toBeInTheDocument();
  });

  it.each([
    ['python', /built for a different Python/i],
    ['card', /built for a different card/i],
    ['torch', /It uses an old version of PyTorch with a known security hole\./],
  ] as const)('shows Rebuild when needsRebuild is %s', (needsRebuild, reason) => {
    render(<VenvBootstrap status={runtime({ needsRebuild })} />);
    expect(screen.getByTestId('venv-bootstrap-ready')).toHaveTextContent(reason);
    expect(rebuildButton()).toBeInTheDocument();
  });

  it('posts nothing until the confirmation, then posts { rebuild: true }', async () => {
    fetchMock.mockResolvedValue(json(jobBody('bootstrapping')));
    render(<VenvBootstrap status={runtime({ needsRebuild: 'card' })} />);
    fireEvent.click(rebuildButton());
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('about 8 GB');
    expect(dialog).toHaveTextContent('Your models and voices are kept.');
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild runtime' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0][0]).toBe('/api/setup/venv/bootstrap');
    expect(JSON.parse(posts()[0][1].body)).toEqual({ rebuild: true });
  });

  it('Cancel posts nothing', () => {
    render(<VenvBootstrap status={runtime({ needsRebuild: 'card' })} />);
    fireEvent.click(rebuildButton());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(posts()).toHaveLength(0);
  });

  const QWEN_AND_COQUI =
    'Qwen and Coqui must be installed again afterwards, which is quick because their model files stay.';
  const QWEN = 'Qwen must be installed again afterwards, which is quick because its model files stay.';
  const COQUI = 'Coqui must be installed again afterwards, which is quick because its model files stay.';
  const BOTH_IF =
    'Qwen and Coqui, if installed now, must be installed again afterwards, which is quick because their model files stay.';
  const COQUI_IF =
    'Coqui, if installed now, must be installed again afterwards, which is quick because its model files stay.';

  /* NVIDIA and AMD bring Qwen with the runtime; CPU and Apple do not. `states`
     is [qwen, coqui], or null when the install states are unknown. */
  it.each([
    ['cpu', [true, true], QWEN_AND_COQUI],
    ['cpu', [true, false], QWEN],
    ['cpu', [false, true], COQUI],
    ['cpu', [false, false], null],
    ['cpu', null, BOTH_IF],
    ['apple', [true, true], QWEN_AND_COQUI],
    ['apple', [true, false], QWEN],
    ['apple', [false, true], COQUI],
    ['apple', [false, false], null],
    ['apple', null, BOTH_IF],
    ['nvidia', [true, true], COQUI],
    ['nvidia', [true, false], null],
    ['nvidia', [false, true], COQUI],
    ['nvidia', [false, false], null],
    ['nvidia', null, COQUI_IF],
    ['amd', [true, true], COQUI],
    ['amd', [true, false], null],
    ['amd', [false, true], COQUI],
    ['amd', [false, false], null],
    ['amd', null, COQUI_IF],
    [undefined, [true, true], QWEN_AND_COQUI],
    [undefined, [true, false], QWEN],
    [undefined, [false, true], COQUI],
    [undefined, [false, false], null],
    [undefined, null, BOTH_IF],
  ] as const)('confirmation for %s with [qwen, coqui]=%j', (wanted, states, sentence) => {
    render(
      <VenvBootstrap
        status={runtime({ wantedProfile: wanted })}
        engines={states ? engines(states[0], states[1]) : undefined}
        allowRebuild
      />,
    );
    fireEvent.click(rebuildButton());
    const dialog = screen.getByRole('dialog');
    if (sentence) expect(within(dialog).getByText(sentence)).toBeInTheDocument();
    else expect(dialog).not.toHaveTextContent(/installed again|Qwen|Coqui/);
  });

  it('refreshes the page when the rebuild job ends as installed', async () => {
    const onBootstrapped = vi.fn();
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(
        json(jobBody(init?.method === 'POST' ? 'bootstrapping' : 'installed')),
      ),
    );
    render(<VenvBootstrap status={runtime()} allowRebuild onBootstrapped={onBootstrapped} />);
    fireEvent.click(rebuildButton());
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild runtime' }));
    await waitFor(() => expect(onBootstrapped).toHaveBeenCalledTimes(1), { timeout: 4000 });
  });

  it("shows a 409's own sentence", async () => {
    fetchMock.mockResolvedValue(json({ error: 'A generation job is running.' }, 409));
    render(<VenvBootstrap status={runtime()} allowRebuild />);
    fireEvent.click(rebuildButton());
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild runtime' }));
    expect(await screen.findByText('A generation job is running.')).toBeInTheDocument();
  });

  it('shows why a rebuild job failed while the runtime is still there', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(
        json(
          init?.method === 'POST'
            ? jobBody('bootstrapping')
            : jobBody('error', { error: 'Another job holds the voice engine.' }),
        ),
      ),
    );
    render(<VenvBootstrap status={runtime()} allowRebuild />);
    fireEvent.click(rebuildButton());
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild runtime' }));
    expect(
      await screen.findByText('Another job holds the voice engine.', {}, { timeout: 5000 }),
    ).toBeInTheDocument();
  });
});

describe('VenvBootstrap — following and fallback (#433)', () => {
  it('follows a job it did not start', async () => {
    const onBootstrapped = vi.fn();
    fetchMock.mockResolvedValue(json(jobBody('installed')));
    render(
      <VenvBootstrap
        status={runtime({ job: jobBody('bootstrapping', { step: 'Installing torch' }) as never })}
        updating
        onBootstrapped={onBootstrapped}
      />,
    );
    const card = screen.getByTestId('venv-bootstrap-job');
    expect(card).toHaveTextContent('Updating the voice engine runtime');
    expect(card).toHaveTextContent('Installing torch');
    await waitFor(() => expect(onBootstrapped).toHaveBeenCalled(), { timeout: 5000 });
    expect(fetchMock).toHaveBeenCalledWith('/api/setup/venv/bootstrap/3', {
      signal: expect.any(AbortSignal),
    });
  });

  it.each([
    ['amd', 'Your AMD card could not be used; running on the CPU.'],
    ['nvidia', 'Your NVIDIA card could not be used; running on the CPU.'],
  ])('shows the %s fallback', (wanted, sentence) => {
    render(<VenvBootstrap status={runtime({ fallback: { wanted, reason: 'pip failed' } })} />);
    expect(screen.getByText(sentence)).toBeInTheDocument();
  });

  it.each([
    [
      'path-too-long',
      "Your AMD card could not be used, because Castwright's folder path is too long for AMD's files. Running on the CPU. Move Castwright to a folder with a shorter path, or turn on long paths in Windows, then rebuild the runtime in the Model Manager.",
    ],
    [
      'card-unsupported',
      "Your AMD card could not be used, because it cannot run AMD's current files. Running on the CPU.",
    ],
    [
      'rocm-install-failed',
      "Your AMD card could not be used, because AMD's files could not be installed. Running on the CPU. Check your internet connection and free disk space, then rebuild the runtime in the Model Manager.",
    ],
  ])('says why the AMD card is unused: %s (#6340)', (reason, sentence) => {
    render(<VenvBootstrap status={runtime({ fallback: { wanted: 'amd', reason } })} />);
    expect(screen.getByText(sentence)).toBeInTheDocument();
  });

  it('gives no AMD reason for another card (#6340)', () => {
    render(
      <VenvBootstrap
        status={runtime({ fallback: { wanted: 'nvidia', reason: 'path-too-long' } })}
      />,
    );
    expect(
      screen.getByText('Your NVIDIA card could not be used; running on the CPU.'),
    ).toBeInTheDocument();
  });

  it('shows no fallback line without one', () => {
    render(<VenvBootstrap status={runtime()} />);
    expect(screen.queryByText(/could not be used/)).not.toBeInTheDocument();
  });
});

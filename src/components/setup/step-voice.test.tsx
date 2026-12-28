/* StepVoice — one models-status fetch feeds the runtime badge/liveness pill AND
   the controlled install cards. Regression cases (fe-49 / wizard-models-status):
   the card wording matches the badge, a transient 'starting' shows a neutral pill
   (not amber), and a broken engine surfaces on its own card while the aggregate
   stays green. The cards are rendered for real (they're controlled — no fetch);
   only api.getModelsStatus is stubbed.

   fe-51: StepVoice now reads/dispatches the account slice (Task 5), so a redux
   Provider is mandatory for every render — see renderStepVoice below. The
   module mock + store-preload pattern is copied verbatim from
   step-defaults.test.tsx (importActual so getModelsStatus stays real for the
   per-test spies; only putUserSettings is stubbed to echo the patch). */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { accountSlice } from '../../store/account-slice';
import type { SetupReadiness, ModelsStatus, NeedsAnswer } from '../../lib/api';

const putUserSettingsMock = vi.fn();
vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api');
  return {
    ...actual,
    api: {
      ...actual.api,
      putUserSettings: (patch: unknown) => {
        putUserSettingsMock(patch);
        return Promise.resolve({
          ...accountSlice.getInitialState(),
          ...(patch as Record<string, unknown>),
        });
      },
    },
  };
});

import { api } from '../../lib/api';
import { StepVoice } from './step-voice';

const allPassReadiness: SetupReadiness = {
  ready: true,
  completedAt: null,
  blockers: {
    sidecar: { status: 'pass', cause: 'pass', message: '', remediation: '' },
    ffmpeg: { status: 'pass', cause: 'pass', message: '', remediation: '' },
    tts: { status: 'pass', cause: 'pass', message: '', remediation: '' },
    analyzer: { status: 'pass', cause: 'pass', message: '', remediation: '' },
  },
  info: { gpu: '', vramTotalMb: null },
  speechCheck: { mode: 'off', library: 'not-needed' },
};

function modelsStatus(overrides: Partial<ModelsStatus> = {}): ModelsStatus {
  return {
    runtime: { installedOnDisk: true, pythonFound: true, process: 'ready', profile: 'nvidia', wantedProfile: 'nvidia', needsRebuild: null, fallback: null, job: null, kokoroCpuReason: null },
    engines: {
      kokoro: { state: 'ready', packageBroken: false, packageFault: 'ok' },
      qwen: { state: 'not-installed', packageBroken: false, packageFault: 'ok' },
      coqui: { state: 'not-installed', packageBroken: false, packageFault: 'ok' },
    },
    info: { gpu: 'CPU — no GPU detected', vramTotalMb: null },
    recommendation: {
      expressiveOrMultilingual: {
        engine: 'qwen',
        modelKey: 'qwen3-tts-0.6b',
        reason: 'Expressive and multilingual — the multi-cast default.',
        // keep in sync with server CAVEAT_VRAM (server/src/tts/engine-recommendation.ts)
        caveat:
          "May not fit this GPU's memory — you can run Qwen on CPU (slower) via the voice-engine device setting, or pick Kokoro below for fast English-only voices.",
        alternate: 'coqui',
      },
      simpleEnglish: {
        engine: 'kokoro',
        modelKey: 'kokoro-v1',
        reason: 'Fast and light — runs comfortably on low VRAM or CPU.',
        caveat: null,
        alternate: null,
      },
    },
    ...overrides,
  };
}

function renderStepVoice(
  opts: {
    readiness?: SetupReadiness;
    account?: Partial<ReturnType<typeof accountSlice.getInitialState>>;
    onRefetch?: () => void;
  } = {},
) {
  const store = configureStore({
    reducer: { account: accountSlice.reducer },
    preloadedState: {
      account: {
        ...accountSlice.getInitialState(),
        ...opts.account,
      } as ReturnType<typeof accountSlice.getInitialState>,
    },
  });
  // Wrap StepVoice in a stateful host that owns `needs`, mirroring how the
  // wizard drives the (now-controlled) step.
  function Host() {
    const [needs, setNeeds] = useState<NeedsAnswer | null>(null);
    return (
      <StepVoice
        readiness={opts.readiness ?? allPassReadiness}
        onRefetch={opts.onRefetch ?? (() => {})}
        needs={needs}
        onChooseNeeds={setNeeds}
      />
    );
  }
  const utils = render(
    <Provider store={store}>
      <Host />
    </Provider>,
  );
  return { ...utils, store };
}

beforeEach(() => {
  vi.restoreAllMocks();
  putUserSettingsMock.mockReset();
});

describe('StepVoice', () => {
  it('renders the voice-engine controls once models-status resolves', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(modelsStatus());
    renderStepVoice();
    expect(await screen.findByText(/voice engine runtime ready/i)).toBeInTheDocument();
    expect(screen.getByText(/more voice engines/i)).toBeInTheDocument();
    expect(screen.getByText(/Kokoro is installed/i)).toBeInTheDocument();
  });

  it('weights-missing: card wording matches the badge (no "not installed")', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(
      modelsStatus({
        engines: {
          kokoro: { state: 'weights-missing', packageBroken: false, packageFault: 'ok' },
          qwen: { state: 'not-installed', packageBroken: false, packageFault: 'ok' },
          coqui: { state: 'not-installed', packageBroken: false, packageFault: 'ok' },
        },
      }),
    );
    renderStepVoice();
    expect(await screen.findByText(/voice weights not downloaded/i)).toBeInTheDocument();
    expect(screen.queryByText(/Kokoro is not installed/i)).not.toBeInTheDocument();
  });

  it('starting: runtime shows a neutral pill, not an amber blocker, over the installed card', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(
      modelsStatus({ runtime: { installedOnDisk: true, pythonFound: true, process: 'starting', profile: 'nvidia', wantedProfile: 'nvidia', needsRebuild: null, fallback: null, job: null, kokoroCpuReason: null } }),
    );
    renderStepVoice();
    const pill = await screen.findByTestId('runtime-liveness-pill');
    expect(pill).toHaveAttribute('data-tone', 'neutral');
    expect(pill).toHaveTextContent(/starting/i);
    // The disk badge is GREEN "Runtime installed", never amber "Runtime needed".
    const diskBadge = screen.getByTestId('runtime-disk-badge');
    expect(diskBadge).toHaveAttribute('data-blocker-status', 'pass');
    expect(diskBadge).toHaveTextContent(/runtime installed/i);
  });

  it('broken coqui shows on its own card while the summary stays green (kokoro usable)', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(
      modelsStatus({
        engines: {
          kokoro: { state: 'ready', packageBroken: false, packageFault: 'ok' },
          qwen: { state: 'not-installed', packageBroken: false, packageFault: 'ok' },
          coqui: { state: 'ready', packageBroken: true, packageFault: 'broken' },
        },
      }),
    );
    renderStepVoice();
    // Coqui's own card surfaces the broken/repair state…
    expect(await screen.findByText(/Coqui XTTS v2 is installed but fails to load/i)).toBeInTheDocument();
    // …while the aggregate "Voice" badge stays green (readiness.tts pass).
    expect(screen.getByText(/^Voice ready$/i)).toBeInTheDocument();
  });

  it('renders the runtime guided fix when installed on disk but the sidecar is blocked (e.g. crashed)', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(
      modelsStatus({ runtime: { installedOnDisk: true, pythonFound: true, process: 'crashed', profile: 'nvidia', wantedProfile: 'nvidia', needsRebuild: null, fallback: null, job: null, kokoroCpuReason: null } }),
    );
    const readiness: SetupReadiness = {
      ...allPassReadiness,
      ready: false,
      blockers: {
        ...allPassReadiness.blockers,
        sidecar: {
          status: 'fail',
          cause: 'supervisor-exhausted',
          message: 'The voice engine crashed repeatedly and stopped trying to restart.',
          remediation: 'Reset and restart the voice engine.',
          action: { kind: 'sidecar-restart', label: 'Reset & restart voice engine' },
        },
      },
    };
    renderStepVoice({ readiness });
    expect(await screen.findByTestId('runtime-fix-action')).toBeInTheDocument();
    expect(screen.getByText(/crashed repeatedly/i)).toBeInTheDocument();
  });

  it('suppresses the runtime fix-action for a transient starting sidecar (neutral pill instead)', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(
      modelsStatus({ runtime: { installedOnDisk: true, pythonFound: true, process: 'starting', profile: 'nvidia', wantedProfile: 'nvidia', needsRebuild: null, fallback: null, job: null, kokoroCpuReason: null } }),
    );
    const readiness: SetupReadiness = {
      ...allPassReadiness,
      ready: false,
      blockers: {
        ...allPassReadiness.blockers,
        sidecar: {
          status: 'fail',
          cause: 'unreachable-transient',
          message: 'The voice engine is starting up.',
          remediation: 'This usually resolves within a few seconds.',
        },
      },
    };
    renderStepVoice({ readiness });
    await screen.findByTestId('runtime-liveness-pill');
    expect(screen.queryByTestId('runtime-fix-action')).not.toBeInTheDocument();
  });

  it('shows the guided question and, once answered "yes", leads with the recommended engine', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(modelsStatus());
    renderStepVoice(); // mock getModelsStatus returns the Task-3 recommendation (qwen lead, CPU caveat)
    expect(await screen.findByText(/expressive and\/or multilingual/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('radio', { name: /yes — expressive/i }));

    const badge = await screen.findByText(/recommended for you/i);
    // The recommended (Qwen) card leads: the badge sits on the qwen card wrapper.
    expect(badge.closest('[data-engine-card="qwen"]')).not.toBeNull();
    // CPU-only mock → Qwen caveat shown, neutral (sky) not an amber blocker.
    expect(screen.getByTestId('recommendation-caveat')).toHaveTextContent(/may not fit/i);
  });

  it('answering "no" recommends Kokoro', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(modelsStatus());
    renderStepVoice();
    await userEvent.click(await screen.findByRole('radio', { name: /no — simple english/i }));
    const badge = await screen.findByText(/recommended for you/i);
    expect(badge.closest('[data-engine-card="kokoro"]')).not.toBeNull();
  });

  it('seeds defaultTtsModelKey when the recommendation is answered', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(modelsStatus()); // qwen-lead recommendation
    const { store } = renderStepVoice();
    await userEvent.click(await screen.findByRole('radio', { name: /yes — expressive/i }));
    await waitFor(() => {
      expect(putUserSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({ defaultTtsModelKey: 'qwen3-tts-0.6b', defaultTtsModelKeyExplicit: true, defaultTtsEngine: 'local' }),
      );
      expect(store.getState().account.defaultTtsModelKey).toBe('qwen3-tts-0.6b');
    });
  });
});

describe('StepVoice voice engine runtime (#433)', () => {
  const withRuntime = (over: Partial<ModelsStatus['runtime']>) => {
    const base = modelsStatus();
    return { ...base, runtime: { ...base.runtime, ...over } };
  };

  it('shows one Rebuild button when the card and the diagnosis both ask for it', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(withRuntime({ needsRebuild: 'python' }));
    renderStepVoice({
      readiness: {
        ...allPassReadiness,
        blockers: {
          ...allPassReadiness.blockers,
          sidecar: {
            status: 'fail',
            cause: 'venv-broken',
            message: 'Built for a different Python.',
            remediation: '',
            action: { kind: 'venv-rebuild', label: 'Rebuild the voice engine runtime' },
          },
        },
      },
    });
    await screen.findByTestId('venv-bootstrap-ready');
    expect(screen.getAllByRole('button', { name: /^rebuild/i })).toHaveLength(1);
  });

  it('offers the Retry button for a failed update', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(withRuntime({}));
    renderStepVoice({
      readiness: {
        ...allPassReadiness,
        blockers: {
          ...allPassReadiness.blockers,
          sidecar: {
            status: 'warn',
            cause: 'venv-update-failed',
            message: 'The voice engine runtime could not be updated.',
            remediation: '',
            action: { kind: 'venv-update', label: 'Retry the update' },
          },
        },
      },
    });
    expect(await screen.findByRole('button', { name: 'Retry the update' })).toBeInTheDocument();
    expect(screen.getByText(/could not be updated/i)).toBeInTheDocument();
  });

  it('does not offer Qwen on a CPU runtime', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(
      withRuntime({ profile: 'cpu', wantedProfile: 'cpu' }),
    );
    renderStepVoice();
    expect(await screen.findByTestId('qwen-install-needs-gpu')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /install qwen/i })).not.toBeInTheDocument();
  });

  it('saves Coqui as the default and badges its card on a CPU recommendation', async () => {
    const cpu = withRuntime({ profile: 'cpu', wantedProfile: 'cpu' });
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue({
      ...cpu,
      recommendation: {
        ...cpu.recommendation,
        expressiveOrMultilingual: {
          engine: 'coqui',
          modelKey: 'coqui-xtts-v2',
          reason: 'Expressive and multilingual — the multi-cast default.',
          caveat: 'Coqui is slow without a graphics card. Kokoro is faster for English.',
          alternate: null,
        },
      },
    });
    const { store } = renderStepVoice();
    await userEvent.click(await screen.findByRole('radio', { name: /yes — expressive/i }));
    const badge = await screen.findByText(/recommended for you/i);
    expect(badge.closest('[data-engine-card="coqui"]')).not.toBeNull();
    await waitFor(() => {
      expect(store.getState().account.defaultTtsModelKey).toBe('coqui-xtts-v2');
    });
  });
});

describe('StepVoice — the engine cards follow the engine as it starts (#433)', () => {
  const readinessWith = (cause: 'unreachable-transient' | 'pass'): SetupReadiness => ({
    ...allPassReadiness,
    blockers: {
      ...allPassReadiness.blockers,
      sidecar: {
        status: cause === 'pass' ? 'pass' : 'fail',
        cause,
        message: '',
        remediation: '',
      },
    },
  });

  it('re-reads models-status when readiness says the engine has finished starting', async () => {
    const read = vi
      .spyOn(api, 'getModelsStatus')
      .mockResolvedValue(modelsStatus())
      .mockResolvedValueOnce(
        modelsStatus({ runtime: { ...modelsStatus().runtime, process: 'starting' } }),
      );
    const store = configureStore({ reducer: { account: accountSlice.reducer } });
    const step = (readiness: SetupReadiness) => (
      <Provider store={store}>
        <StepVoice readiness={readiness} onRefetch={() => {}} needs={null} onChooseNeeds={() => {}} />
      </Provider>
    );
    const view = render(step(readinessWith('unreachable-transient')));
    expect(await screen.findByTestId('runtime-liveness-pill')).toHaveAttribute('data-tone', 'neutral');

    view.rerender(step(readinessWith('pass')));

    await waitFor(() => expect(screen.queryByTestId('runtime-liveness-pill')).not.toBeInTheDocument());
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('StepVoice — card not checked yet (#6264)', () => {
  it('reads models-status again until the card has been checked', async () => {
    vi.useFakeTimers();
    try {
      const absent = { ...modelsStatus().runtime, installedOnDisk: false, profile: null };
      const read = vi
        .spyOn(api, 'getModelsStatus')
        .mockResolvedValue(
          modelsStatus({ runtime: { ...absent, wantedProfile: 'cpu', cardUnknown: true } }),
        );
      renderStepVoice();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByTestId('venv-bootstrap-setup')).not.toHaveTextContent(/GB/);

      read.mockResolvedValue(modelsStatus({ runtime: absent }));
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.getByTestId('venv-bootstrap-setup')).toHaveTextContent(/about 8 GB/);
    } finally {
      vi.useRealTimers();
    }
  });
});

/* #6319 — the Voice step carries the optional Speech check item. */
describe('StepVoice — Speech check', () => {
  it('shows the item and passes it the machine library state', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(modelsStatus());
    renderStepVoice({
      readiness: { ...allPassReadiness, speechCheck: { mode: 'off', library: 'missing' } },
    });
    expect(await screen.findByText('Speech check (optional)')).toBeInTheDocument();
    expect(
      screen.getByRole('radio', { name: /needs an extra download of about 600 MB/ }),
    ).toBeInTheDocument();
  });
});

/* #6319 — a saved choice changes the checklist row, so readiness is read again. */
describe('StepVoice — Speech check save', () => {
  it('reads readiness again after the choice is saved', async () => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(modelsStatus());
    const values = { 'qa.asr.enabled': { effective: true }, 'qa.asr.device': { effective: 'cpu' } };
    vi.spyOn(api, 'getConfig').mockResolvedValue({ values } as never);
    vi.spyOn(api, 'putConfig').mockResolvedValue({ ok: true, applied: [], values } as never);
    const onRefetch = vi.fn();
    renderStepVoice({ onRefetch });
    const off = await screen.findByRole('radio', { name: 'Off' });
    await waitFor(() => expect(off).toBeEnabled());
    fireEvent.click(off);
    await waitFor(() => expect(onRefetch).toHaveBeenCalledTimes(1));
  });
});

/* #6170 — the wizard passes the reason to both cards. */
describe('StepVoice — Kokoro on the CPU', () => {
  it.each(['no-build', 'not-installed', null] as const)('tells both cards about %s', async (reason) => {
    vi.spyOn(api, 'getModelsStatus').mockResolvedValue(
      modelsStatus({ runtime: { ...modelsStatus().runtime, kokoroCpuReason: reason } }),
    );
    renderStepVoice();
    await screen.findByText(/Kokoro is installed/i);
    expect(screen.queryAllByText(/runs on the CPU/)).toHaveLength(reason ? 2 : 0);
    expect(screen.queryAllByRole('button', { name: 'Try the GPU again' })).toHaveLength(
      reason === 'not-installed' ? 1 : 0,
    );
  });
});

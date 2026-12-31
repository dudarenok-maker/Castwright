/* StepAnalysis composition spec — fe-49.
   Verifies the local-first ordering (Ollama section before Gemini section),
   the pull dead-end is closed (ModelPullStatus renders inline), and the
   tri-state badge is message-only (no BlockerFixAction). Uses a real
   ModelPullStatus/OllamaInstall (not stubbed) so global fetch is mocked for
   their raw calls, matching the pattern in model-pull-status.test.tsx /
   ollama-install.test.tsx. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { accountSlice } from '../../store/account-slice';
import type { SetupReadiness } from '../../lib/api';

// ── mock api.getOllamaHealth (used directly by StepAnalysis + the
//    fetchAnalyzerModels thunk) ──────────────────────────────────────────────

const getOllamaHealthMock = vi.fn();

const getAppInfoMock = vi.fn();
const putGeminiKeyMock = vi.fn();

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api');
  return {
    ...actual,
    api: {
      ...actual.api,
      getOllamaHealth: () => getOllamaHealthMock(),
      getAppInfo: () => getAppInfoMock(),
      putGeminiKey: (key: string | null) => putGeminiKeyMock(key),
    },
  };
});

import { StepAnalysis } from './step-analysis';

// ── raw fetch mock for the leaf controls (OllamaInstall /detect,
//    ModelPullStatus /refresh + /pull) ───────────────────────────────────────

const fetchMock = vi.fn();

function jsonResponse(body: unknown, init: { status?: number } = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  getAppInfoMock.mockReset();
  getAppInfoMock.mockResolvedValue({ container: false });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation((url: string) => {
    if (url.includes('/detect')) {
      return Promise.resolve(jsonResponse({ installed: true, version: 'ollama version 0.5.4' }));
    }
    return Promise.resolve(jsonResponse({}));
  });
  getOllamaHealthMock.mockReset();
  getOllamaHealthMock.mockResolvedValue({
    status: 'reachable',
    url: 'http://localhost:11434',
    models: [],
    pullable: ['qwen3.5:4b'],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const readiness: SetupReadiness = {
  ready: true,
  completedAt: null,
  blockers: {
    sidecar: { status: 'pass', cause: 'pass', message: '', remediation: '' },
    ffmpeg: { status: 'pass', cause: 'pass', message: '', remediation: '' },
    tts: { status: 'pass', cause: 'pass', message: '', remediation: '' },
    analyzer: {
      status: 'warn',
      cause: 'pass',
      message: 'Analyzer ready — no backup analyzer configured.',
      remediation: '',
    },
  },
  info: { gpu: '', vramTotalMb: null },
  speechCheck: { mode: 'off', library: 'not-needed' },
};

function makeStore(
  preloaded: Partial<ReturnType<typeof accountSlice.getInitialState>> = {},
) {
  return configureStore({
    reducer: { account: accountSlice.reducer },
    preloadedState: {
      account: {
        ...accountSlice.getInitialState(),
        ...preloaded,
      } as ReturnType<typeof accountSlice.getInitialState>,
    },
  });
}

describe('StepAnalysis', () => {
  it('renders Local-via-Ollama first, then Online-via-Gemini, with the tri-state badge', async () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <StepAnalysis readiness={readiness} onRefetch={() => {}} />
      </Provider>,
    );

    // Ollama section (dead-end closed): the pull-status list is present.
    await waitFor(() => {
      expect(screen.getByTestId('model-pull-status')).toBeInTheDocument();
    });
    // Gemini card present.
    expect(screen.getAllByText(/gemini/i).length).toBeGreaterThan(0);
    // Tri-state badge shows the warn (yellow) label, message-only, no fix button.
    expect(screen.getByText(/no backup analyzer configured/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /open advanced settings/i })).toBeNull();
    // Local section comes before the Gemini section in DOM order.
    const local = screen.getByText(/local via ollama/i);
    const gemini = screen.getByText(/online via gemini/i);
    expect(local.compareDocumentPosition(gemini) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('StepAnalysis after Ollama is found (#6138)', () => {
  const absent = { installed: false, version: null, canInstall: false };
  const present = { installed: true, version: '0.9.1', canInstall: false };

  it.each([
    ['Check again', [absent, present]],
    ['Re-check', [present, present]],
  ])('%s refreshes the models panel', async (button, answers) => {
    let call = 0;
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(answers[Math.min(call++, 1)])));
    const up = {
      status: 'reachable',
      url: 'http://localhost:11434',
      models: [],
      pullable: ['qwen3.5:4b'],
    };
    let running = false;
    getOllamaHealthMock.mockImplementation(() =>
      Promise.resolve(running ? up : { ...up, status: 'unreachable' }),
    );
    const onRefetch = vi.fn();
    render(
      <Provider store={makeStore()}>
        <StepAnalysis readiness={readiness} onRefetch={onRefetch} />
      </Provider>,
    );
    await screen.findByText(/ollama daemon is unreachable/i);
    const press = await screen.findByRole('button', { name: button });
    running = true;
    fireEvent.click(press);
    await waitFor(() =>
      expect(screen.queryByText(/ollama daemon is unreachable/i)).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId('model-pull-qwen3.5:4b')).toBeEnabled();
    expect(onRefetch).toHaveBeenCalled();
  });
});

describe('StepAnalysis after a press on the Ollama card (#6138)', () => {
  const absent = { installed: false, version: null, canInstall: false };
  const present = { installed: true, version: '0.9.1', canInstall: false };
  const up = {
    status: 'reachable',
    url: 'http://localhost:11434',
    models: ['qwen3.5:4b'],
    pullable: ['qwen3.5:4b'],
  };
  const down = { status: 'unreachable', url: up.url, pullable: up.pullable };
  const show = () =>
    render(
      <Provider store={makeStore()}>
        <StepAnalysis readiness={readiness} onRefetch={() => {}} />
      </Provider>,
    );
  const detectAnswers = (...answers: unknown[]) => {
    let call = 0;
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(answers[Math.min(call++, answers.length - 1)])),
    );
  };

  it('refreshes the model pickers once Ollama is found', async () => {
    detectAnswers(absent, present);
    let running = false;
    getOllamaHealthMock.mockImplementation(() => Promise.resolve(running ? up : down));
    show();
    const press = await screen.findByRole('button', { name: 'Check again' });
    expect(screen.queryByTestId('analysis-local-bridge')).not.toBeInTheDocument();
    running = true;
    fireEvent.click(press);
    /* The bridge line reads the pickers' list from the store. */
    expect(await screen.findByTestId('analysis-local-bridge')).toBeInTheDocument();
  });

  it('says the daemon is unreachable after a Re-check that finds Ollama gone', async () => {
    detectAnswers(present, absent);
    let running = true;
    getOllamaHealthMock.mockImplementation(() => Promise.resolve(running ? up : down));
    show();
    const press = await screen.findByRole('button', { name: 'Re-check' });
    await screen.findByTestId('analysis-local-bridge');
    running = false;
    fireEvent.click(press);
    expect(await screen.findByText(/ollama daemon is unreachable/i)).toBeInTheDocument();
    expect(screen.queryByTestId('analysis-local-bridge')).not.toBeInTheDocument();
  });
});

/* Plan 307 task 8 (#433) — inside a container "Install Ollama" cannot work. */
describe('StepAnalysis and the container', () => {
  const show = () =>
    render(
      <Provider store={makeStore()}>
        <StepAnalysis readiness={readiness} onRefetch={() => {}} />
      </Provider>,
    );
  const ollamaMissing = () =>
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        jsonResponse(url.includes('/detect') ? { installed: false, version: null } : {}),
      ),
    );

  it('outside a container offers Install Ollama and no compose instructions', async () => {
    ollamaMissing();
    show();
    expect(await screen.findByRole('button', { name: /install ollama/i })).toBeInTheDocument();
    expect(screen.queryByTestId('analysis-container-ollama')).not.toBeInTheDocument();
  });

  it('in a container never offers Install Ollama and says how to get one', async () => {
    getAppInfoMock.mockResolvedValue({ container: true });
    ollamaMissing();
    show();
    const help = await screen.findByTestId('analysis-container-ollama');
    expect(help).toHaveTextContent('COMPOSE_PROFILES=ollama');
    expect(help).toHaveTextContent('OLLAMA_URL');
    expect(help).toHaveTextContent('docker compose up -d');
    expect(help).toHaveTextContent(/can’t be changed here/i);
    expect(help).toHaveTextContent(/recreates the container/i);
    expect(help).toHaveTextContent(/install in progress finish first/i);
    expect(screen.queryByRole('button', { name: /install ollama/i })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/api/ollama/detect');
  });

  it('in a container the unreachable notice does not tell the user to install Ollama', async () => {
    getAppInfoMock.mockResolvedValue({ container: true });
    getOllamaHealthMock.mockResolvedValue({ status: 'unreachable', url: 'http://ollama:11434' });
    show();
    await screen.findByTestId('analysis-container-ollama');
    expect(await screen.findByText(/ollama is unreachable/i)).toBeInTheDocument();
    expect(screen.queryByText(/install Ollama in the section above/i)).not.toBeInTheDocument();
  });

  it('offers nothing before /api/info answers', () => {
    getAppInfoMock.mockReturnValue(new Promise(() => {}));
    ollamaMissing();
    show();
    expect(screen.queryByTestId('ollama-install-not-detected')).not.toBeInTheDocument();
    expect(screen.queryByTestId('analysis-container-ollama')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/api/ollama/detect');
  });
});

/* #6222 — the note under the Gemini key field in first-run setup. */
describe('StepAnalysis and the persona writer note', () => {
  const localWriter = {
    engine: 'local',
    label: 'Ollama, qwen3.5:4b',
    problem: null,
    choice: 'automatic' as const,
    lockedByEnv: false,
    sendsChapterTextOnFallback: false,
  };
  const withAnalyzer = (status: 'warn' | 'fail'): SetupReadiness => ({
    ...readiness,
    blockers: { ...readiness.blockers, analyzer: { ...readiness.blockers.analyzer, status } },
  });
  const show = (status: 'warn' | 'fail', writer: object = localWriter) => {
    const store = makeStore({ personaWriter: writer } as never);
    return render(
      <Provider store={store}>
        <StepAnalysis readiness={withAnalyzer(status)} onRefetch={() => {}} />
      </Provider>,
    );
  };

  it('sits directly under the Gemini key field', () => {
    show('warn');
    const note = screen.getByTestId('persona-writer-note');
    expect(note.previousElementSibling).toContainElement(screen.getByLabelText('Gemini API key'));
  });

  it('shows the "also writes" text when the analyzer check only warns', () => {
    show('warn');
    expect(screen.getByTestId('persona-writer-note')).toHaveTextContent(
      'Without a Gemini key, Ollama, qwen3.5:4b also writes',
    );
  });

  it('on a fresh machine without Ollama says analysis is not set up yet', () => {
    show('fail');
    const note = screen.getByTestId('persona-writer-note');
    expect(note).toHaveTextContent('Until one works, Castwright cannot write descriptions.');
    expect(note).not.toHaveTextContent('qwen3.5:4b');
  });

  it('a failing local analyzer check says nothing about a chosen endpoint writer', () => {
    show('fail', { ...localWriter, engine: 'openai:lab::m0', label: 'Lab, m0', choice: 'chosen' });
    expect(screen.getByTestId('persona-writer-note')).toHaveTextContent(
      'Voice descriptions are written by Lab, m0, as set in Advanced settings.',
    );
  });

  it('says a chosen Ollama writer has no model once Ollama has answered', async () => {
    show('warn', { ...localWriter, choice: 'chosen' });
    await screen.findByText(/but Ollama has no model installed/);
  });

  it('does not say a chosen Ollama writer has no model while Ollama is unreachable', async () => {
    getOllamaHealthMock.mockResolvedValue({ status: 'unreachable', url: 'http://localhost:11434' });
    show('warn', { ...localWriter, choice: 'chosen' });
    /* The unreachable notice shows once Ollama health has answered. */
    await screen.findByText(/ollama daemon is unreachable/i);
    const note = screen.getByTestId('persona-writer-note');
    expect(note).toHaveTextContent('as set in Advanced settings.');
    expect(note).not.toHaveTextContent('no model installed');
  });

  it('drops "no model installed" after "Refresh available models" finds one', async () => {
    show('warn', { ...localWriter, choice: 'chosen' });
    await screen.findByText(/but Ollama has no model installed/);
    const back = {
      status: 'reachable',
      url: 'http://localhost:11434',
      models: ['qwen3.5:4b'],
      pullable: ['qwen3.5:4b'],
    };
    getOllamaHealthMock.mockResolvedValue(back);
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(back)));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh available models' }));
    await waitFor(() =>
      expect(screen.getByTestId('persona-writer-note')).toHaveTextContent(
        'Voice descriptions are written by Ollama, qwen3.5:4b, as set in Advanced settings.',
      ),
    );
  });

  it('changes the text when a key is saved, without a reload', async () => {
    putGeminiKeyMock.mockResolvedValue({
      apiKeyStatus: 'set',
      personaWriter: { ...localWriter, engine: 'gemini', label: 'Gemini' },
    });
    show('warn');
    fireEvent.change(screen.getByLabelText('Gemini API key'), { target: { value: 'test-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() =>
      expect(screen.getByTestId('persona-writer-note')).toHaveTextContent(
        'With this key, Gemini writes',
      ),
    );
    expect(putGeminiKeyMock).toHaveBeenCalledWith('test-key');
  });
});

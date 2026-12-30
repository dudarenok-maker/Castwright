import { describe, it, expect, vi, afterEach } from 'vitest';
import { diagnoseSidecar, diagnoseTts, probePython312Cached, _resetPythonProbeCacheForTests } from './setup-diagnosis.js';
import type { SidecarDiagnosisInput, TtsDiagnosisInput } from './setup-diagnosis.js';

const READY: SidecarDiagnosisInput = {
  venvPresent: true,
  pythonFound: true,
  corePackageInstalled: true,
  venvDir: '/opt/app/venv',
  supervisorActive: true,
  supervisorTripped: false,
  supervisorExhausted: false,
  sidecarReachable: true,
};

describe('diagnoseSidecar', () => {
  it('passes when everything is healthy', () => {
    expect(diagnoseSidecar(READY)).toMatchObject({ status: 'pass', cause: 'pass' });
  });

  it('reports python-missing when the venv is absent and no 3.12 interpreter is found', () => {
    const r = diagnoseSidecar({ ...READY, venvPresent: false, pythonFound: false });
    expect(r).toMatchObject({ status: 'fail', cause: 'python-missing' });
    expect(r.action).toBeUndefined();
  });

  it('reports venv-missing (not python-missing) when the venv is absent but python is found', () => {
    const r = diagnoseSidecar({ ...READY, venvPresent: false, pythonFound: true });
    expect(r).toMatchObject({ status: 'fail', cause: 'venv-missing' });
    expect(r.action).toMatchObject({ kind: 'venv-bootstrap' });
  });

  it('reports venv-broken when the venv exists but the core package is not installed', () => {
    const r = diagnoseSidecar({ ...READY, venvPresent: true, corePackageInstalled: false });
    expect(r).toMatchObject({ status: 'fail', cause: 'venv-broken' });
    /* #433 — an install would answer "Already installed." for this runtime. */
    expect(r.action).toMatchObject({ kind: 'venv-rebuild' });
  });

  it('a parked runtime with the wrong Python offers Rebuild, not Set up (#433)', () => {
    const r = diagnoseSidecar({
      venvPresent: true,
      pythonFound: true,
      corePackageInstalled: true,
      venvDir: '/v',
      supervisorActive: true,
      supervisorTripped: false,
      supervisorExhausted: false,
      supervisorParked: true,
      needsPythonRebuild: true,
      sidecarReachable: false,
    });
    expect(r).toMatchObject({ status: 'fail', cause: 'venv-broken' });
    expect(r.action).toMatchObject({ kind: 'venv-rebuild' });
  });

  it('a reachable engine is not failed for the local runtime\'s Python (#433)', () => {
    const r = diagnoseSidecar({
      venvPresent: true,
      pythonFound: true,
      corePackageInstalled: true,
      venvDir: '/v',
      supervisorActive: true,
      supervisorTripped: false,
      supervisorExhausted: false,
      needsPythonRebuild: true,
      sidecarReachable: true,
    });
    expect(r.status).toBe('pass');
  });

  it('names the resolved venv dir in the venv-broken remediation, not a hard-coded .venv', () => {
    const r = diagnoseSidecar({ ...READY, venvPresent: true, corePackageInstalled: false, venvDir: '/opt/app/venv' });
    expect(r.remediation).toContain('delete /opt/app/venv and');
    expect(r.remediation).not.toContain('tts-sidecar/.venv');
  });

  it('venv-missing/python-missing take priority over venv-broken and supervisor state (first-match-wins)', () => {
    const r = diagnoseSidecar({
      ...READY,
      venvPresent: false,
      pythonFound: false,
      corePackageInstalled: false,
      supervisorExhausted: true,
    });
    expect(r.cause).toBe('python-missing');
  });

  it('reports supervisor-exhausted with a sidecar-restart action', () => {
    const r = diagnoseSidecar({ ...READY, supervisorExhausted: true });
    expect(r).toMatchObject({ status: 'fail', cause: 'supervisor-exhausted' });
    expect(r.action).toMatchObject({ kind: 'sidecar-restart' });
  });

  it('reports supervisor-tripped with no action — POST /api/sidecar/restart cannot recover a trip', () => {
    // A code-43 trip means the device assignment itself is broken; resetAndRespawn()
    // would just crash-loop back into the same trip, so the route intentionally
    // returns 409 for this cause (sidecar-health.ts's tripEvent() branch) rather
    // than spawning a fresh child. Attaching a `sidecar-restart` action here would
    // show a working-looking button that always fails — this is text-only guidance.
    const r = diagnoseSidecar({ ...READY, supervisorTripped: true });
    expect(r).toMatchObject({ status: 'fail', cause: 'supervisor-tripped' });
    expect(r.action).toBeUndefined();
  });

  it('a trip caused by the RAM limit names it, not the device assignment (#6775)', () => {
    const r = diagnoseSidecar({ ...READY, supervisorTripped: true, supervisorRamLimit: true });
    expect(r).toMatchObject({ status: 'fail', cause: 'supervisor-tripped' });
    expect(`${r.message} ${r.remediation}`).toMatch(/RAM limit.*SIDECAR_RESTART_MB.*-1/);
    expect(r.remediation).not.toMatch(/device assignment/);
    expect(r.action).toBeUndefined();
  });

  it('supervisor-exhausted takes priority over supervisor-tripped when both are somehow true', () => {
    const r = diagnoseSidecar({ ...READY, supervisorExhausted: true, supervisorTripped: true });
    expect(r.cause).toBe('supervisor-exhausted');
  });

  it('reports unreachable-transient when a supervisor is active but not yet reachable', () => {
    const r = diagnoseSidecar({ ...READY, sidecarReachable: false });
    expect(r).toMatchObject({ status: 'fail', cause: 'unreachable-transient' });
    expect(r.action).toBeUndefined();
  });

  it('reports unreachable-no-supervisor with a navigate action when autoStart is off', () => {
    const r = diagnoseSidecar({ ...READY, supervisorActive: false, sidecarReachable: false });
    expect(r).toMatchObject({ status: 'fail', cause: 'unreachable-no-supervisor' });
    expect(r.action).toMatchObject({ kind: 'navigate', href: '#/models' });
  });
});

describe('probePython312Cached', () => {
  afterEach(() => {
    _resetPythonProbeCacheForTests();
    vi.restoreAllMocks();
  });

  it('caches the result across calls within the TTL window', async () => {
    const findPython312 = await import('../tts/python-discovery.js');
    const spy = vi.spyOn(findPython312, 'findPython312').mockReturnValue({ cmd: 'py', args: ['-3.12'] });
    let now = 0;
    expect(probePython312Cached(() => now)).toBe(true);
    now += 1_000;
    expect(probePython312Cached(() => now)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('re-probes after the TTL expires', async () => {
    const findPython312 = await import('../tts/python-discovery.js');
    const spy = vi.spyOn(findPython312, 'findPython312').mockReturnValue(null);
    let now = 0;
    probePython312Cached(() => now);
    now += 10_001;
    probePython312Cached(() => now);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

const SIDECAR_PASS = diagnoseSidecar(READY);
const SIDECAR_VENV_MISSING = diagnoseSidecar({ ...READY, venvPresent: false, pythonFound: true });
const SIDECAR_TRANSIENT = diagnoseSidecar({ ...READY, sidecarReachable: false });
const SIDECAR_NO_SUPERVISOR = diagnoseSidecar({ ...READY, supervisorActive: false, sidecarReachable: false });

const TTS_READY: TtsDiagnosisInput = {
  noEngineAtAll: false,
  anyEngineUsable: true,
  weightsMissingEngine: null,
  kokoroPackageFault: 'ok',
  qwenPackageFault: 'ok',
};

describe('diagnoseTts', () => {
  it('passes when the sidecar passes and an engine is present', () => {
    expect(diagnoseTts(SIDECAR_PASS, TTS_READY)).toMatchObject({ status: 'pass', cause: 'pass' });
  });

  it('reports sidecar-blocked (not no-engine-installed) when the sidecar has an actionable failure', () => {
    const r = diagnoseTts(SIDECAR_VENV_MISSING, { ...TTS_READY, noEngineAtAll: true });
    expect(r).toMatchObject({ status: 'fail', cause: 'sidecar-blocked' });
    expect(r.action).toBeUndefined();
  });

  it('does NOT gate on unreachable-transient — disk checks still run', () => {
    const r = diagnoseTts(SIDECAR_TRANSIENT, { ...TTS_READY, noEngineAtAll: true });
    expect(r).toMatchObject({ status: 'fail', cause: 'no-engine-installed' });
    expect(r.action).toMatchObject({ kind: 'kokoro-install' });
  });

  it('DOES gate on unreachable-no-supervisor — it is actionable, not transient', () => {
    const r = diagnoseTts(SIDECAR_NO_SUPERVISOR, { ...TTS_READY, noEngineAtAll: true });
    expect(r.cause).toBe('sidecar-blocked');
  });

  it('reports no-engine-installed when the sidecar passes but no engine has a package', () => {
    const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, noEngineAtAll: true });
    expect(r).toMatchObject({ status: 'fail', cause: 'no-engine-installed' });
    expect(r.action).toMatchObject({ kind: 'kokoro-install' });
  });

  it('reports weights-missing for the reporting engine when no engine is ready yet', () => {
    const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: false, weightsMissingEngine: 'qwen' });
    expect(r).toMatchObject({ status: 'fail', cause: 'weights-missing' });
    expect(r.action).toMatchObject({ kind: 'qwen-install' });
  });

  it('passes when one engine is ready even though another engine reports weights-missing (mixed state, round-2 plan review finding A2)', () => {
    const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: true, weightsMissingEngine: 'qwen' });
    expect(r).toMatchObject({ status: 'pass', cause: 'pass' });
  });

  it('passes when one engine is live-confirmed-broken but another is usable (round-3 plan review finding 1)', () => {
    const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: true, kokoroPackageFault: 'broken' });
    expect(r).toMatchObject({ status: 'pass', cause: 'pass' });
  });

  it('reports package-broken when the only ready engine is the broken one', () => {
    const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: false, kokoroPackageFault: 'broken' });
    expect(r).toMatchObject({ status: 'fail', cause: 'package-broken' });
  });

  /* #1999 — the Setup checker used to render the SAME generic "not importable"
     copy for a missing package as for a present-but-broken one. It now names
     which fault applies, with a verb that matches: "missing" points at
     installing, "will not import" keeps pointing at repair. */
  describe('#1999 — missing vs. broken get different copy', () => {
    it('names a MISSING package and points at installing it, not repairing it', () => {
      const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: false, kokoroPackageFault: 'missing' });
      expect(r).toMatchObject({ status: 'fail', cause: 'package-broken' });
      expect(r.message).toMatch(/Kokoro package is missing/i);
      expect(r.message).not.toMatch(/will not import/i);
      expect(r.remediation).toMatch(/Install Kokoro/i);
      expect(r.remediation).not.toMatch(/Repair/i);
    });

    /* #2010 (Minor 5) — the missing branch used to return no `action`, so the
       user read "Install Kokoro in Model Manager." with nothing to click. The
       sibling no-engine-installed branch already passes
       ENGINE_INSTALL_ACTION.kokoro; this branch now does too. */
    it('a MISSING package carries the matching kokoro-install action, not just text', () => {
      const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: false, kokoroPackageFault: 'missing' });
      expect(r.action).toMatchObject({ kind: 'kokoro-install' });
    });

    it('a MISSING qwen package carries the matching qwen-install action', () => {
      const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: false, qwenPackageFault: 'missing' });
      expect(r.action).toMatchObject({ kind: 'qwen-install' });
    });

    /* #2010 (Minor 6) — the broken branch's remediation used to say the bare
       "Repair in Model Manager.", leaving the engine unnamed even though the
       message right above it already names it — and even though the sibling
       "missing" branch (previous test) does name it. Both now name the
       engine. */
    it('names a package that will not import and points at repair, naming the engine in both message and remediation', () => {
      const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: false, kokoroPackageFault: 'broken' });
      expect(r).toMatchObject({ status: 'fail', cause: 'package-broken' });
      expect(r.message).toMatch(/Kokoro package is present but will not import/i);
      expect(r.remediation).toMatch(/Repair Kokoro in Model Manager/i);
    });

    /* #2010 (n2) — the broken branch used to return no `action` either (the
       same dead end Minor 5 fixed for the missing branch above): the user
       read "Repair Kokoro in Model Manager." with nothing to click. Model
       Manager's own Repair control (kokoro-install.tsx et al.) hits the exact
       same install-job endpoint regardless of which fault produced the row —
       reinstalling the package IS the repair — so this carries the SAME
       action kind as the missing branch, just relabeled "Repair". Mutation
       check: dropping ENGINE_REPAIR_ACTION[engine] from the broken return in
       setup-diagnosis.ts makes this fail (r.action undefined). */
    it('a BROKEN package carries a matching kokoro-install action labelled Repair, not just text', () => {
      const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: false, kokoroPackageFault: 'broken' });
      expect(r.action).toMatchObject({ kind: 'kokoro-install', label: 'Repair Kokoro' });
    });

    it('a BROKEN qwen package carries the matching qwen-install action labelled Repair', () => {
      const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: false, qwenPackageFault: 'broken' });
      expect(r.action).toMatchObject({ kind: 'qwen-install', label: 'Repair Qwen3-TTS' });
    });

    it('names qwen when kokoro is fine but qwen is missing', () => {
      const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: false, qwenPackageFault: 'missing' });
      expect(r.message).toMatch(/Qwen package is missing/i);
      expect(r.remediation).toMatch(/Install Qwen/i);
    });

    it('kokoro fault takes precedence over qwen when both share the SAME fault', () => {
      const r = diagnoseTts(SIDECAR_PASS, {
        ...TTS_READY, anyEngineUsable: false, kokoroPackageFault: 'missing', qwenPackageFault: 'missing',
      });
      expect(r.message).toMatch(/Kokoro/i);
    });

    /* #2010 (Major 1) — THE regression independent review found: a "broken"
       fault (a real import attempted and confirmed to fail — the #1944 shape
       this whole lane exists for) must outrank a "missing" one (nothing on
       disk, nothing even attempted) regardless of which engine has which.
       Before this fix the kokoro-first ternary named Kokoro for a plain "not
       installed" while Qwen was silently failing to import — the real
       breakage went unmentioned, and the Admin console's diagnostics row
       (which names both) disagreed with the Setup checker on this exact
       input. Mutation check: reverting the fix to the flat
       `kokoroPackageFault !== 'ok' ? 'kokoro' : ...` ternary makes this fail
       (it would assert /Qwen/ but get "Kokoro"). */
    it('a BROKEN qwen outranks a MISSING kokoro — the real breakage is named, not the self-evident one', () => {
      const r = diagnoseTts(SIDECAR_PASS, {
        ...TTS_READY, anyEngineUsable: false, kokoroPackageFault: 'missing', qwenPackageFault: 'broken',
      });
      expect(r.message).toMatch(/Qwen package is present but will not import/i);
      expect(r.remediation).toMatch(/Repair Qwen in Model Manager/i);
    });

    it('a BROKEN kokoro still outranks a MISSING qwen (kokoro-first tiebreak preserved for equal faults, but broken always wins regardless of order)', () => {
      const r = diagnoseTts(SIDECAR_PASS, {
        ...TTS_READY, anyEngineUsable: false, kokoroPackageFault: 'broken', qwenPackageFault: 'missing',
      });
      expect(r.message).toMatch(/Kokoro package is present but will not import/i);
    });
  });

  it('reports cannot-confirm-engine (not pass) when sidecar is transient and disk checks found nothing', () => {
    const r = diagnoseTts(SIDECAR_TRANSIENT, TTS_READY);
    expect(r).toMatchObject({ status: 'fail', cause: 'cannot-confirm-engine' });
    expect(r.action).toBeUndefined();
  });

  it('reports package-broken only once the sidecar is confirmed pass', () => {
    const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: false, kokoroPackageFault: 'broken' });
    expect(r).toMatchObject({ status: 'fail', cause: 'package-broken' });
    /* #2010 (n2) — this row now carries a Repair action (see the dedicated
       tests above); it is no longer action-less. */
    expect(r.action).toMatchObject({ kind: 'kokoro-install' });
  });

  it('never returns package-broken while the sidecar is not pass, even if the flag is somehow set', () => {
    const r = diagnoseTts(SIDECAR_TRANSIENT, { ...TTS_READY, kokoroPackageFault: 'broken' });
    expect(r.cause).not.toBe('package-broken');
  });

  it('importOk === null (collapsed to packageFault "ok" upstream) never reads as broken', () => {
    const r = diagnoseTts(SIDECAR_PASS, { ...TTS_READY, anyEngineUsable: false, kokoroPackageFault: 'ok', qwenPackageFault: 'ok' });
    expect(r).toMatchObject({ status: 'pass', cause: 'pass' });
  });
});

import { diagnoseFfmpeg, diagnoseAnalyzer, anyAnalyzerModelPulled } from './setup-diagnosis.js';
import type { AnalyzerDiagnosisInput } from './setup-diagnosis.js';

/* ops-35 (#1877) added version / belowFloor / minimum to FfmpegDiagnosisInput.
   They are REQUIRED rather than optional so the real call site in
   setup-readiness.ts cannot silently omit them. `SUPPORTED` is the
   version-is-fine baseline these presence-only cases spread over. */
const SUPPORTED = { version: '8.1', belowFloor: false, minimum: '6.0' };

describe('diagnoseFfmpeg', () => {
  it('passes when both are present', () => {
    const r = diagnoseFfmpeg({ ffmpegPresent: true, ffprobePresent: true, ...SUPPORTED });
    expect(r).toMatchObject({ status: 'pass', cause: 'pass' });
  });
  it('reports ffmpeg-missing', () => {
    const r = diagnoseFfmpeg({ ffmpegPresent: false, ffprobePresent: true, ...SUPPORTED, version: null });
    expect(r).toMatchObject({ status: 'fail', cause: 'ffmpeg-missing' });
    expect(r.action).toBeUndefined();
  });
  it('reports ffprobe-missing', () => {
    const r = diagnoseFfmpeg({ ffmpegPresent: true, ffprobePresent: false, ...SUPPORTED });
    expect(r.cause).toBe('ffprobe-missing');
  });
  it('reports both-missing', () => {
    const r = diagnoseFfmpeg({ ffmpegPresent: false, ffprobePresent: false, ...SUPPORTED, version: null });
    expect(r.cause).toBe('both-missing');
  });
});

const ANALYZER_LOCAL_READY: AnalyzerDiagnosisInput = {
  engine: 'local',
  ollamaReachable: true,
  ollamaError: null,
  modelPulled: true,
  anyAnalyzerModelPulled: true,
  expectedModel: 'qwen3.5:9b',
  pullable: ['qwen3.5:9b'],
  geminiKeySet: true,
  defaultEndpointConfigured: false,
  platform: 'win32' as const,
};

describe('diagnoseAnalyzer', () => {
  it('passes for a reachable, pulled local model', () => {
    expect(diagnoseAnalyzer(ANALYZER_LOCAL_READY)).toMatchObject({ status: 'pass', cause: 'pass' });
  });
  it('reports ollama-unreachable with an install action', () => {
    const r = diagnoseAnalyzer({ ...ANALYZER_LOCAL_READY, ollamaReachable: false, ollamaError: 'ECONNREFUSED' });
    expect(r).toMatchObject({ status: 'fail', cause: 'ollama-unreachable' });
    expect(r.action).toMatchObject({ kind: 'ollama-install' });
  });
  it('reports model-not-pulled with a pull action when the model is in the allowlist', () => {
    const r = diagnoseAnalyzer({ ...ANALYZER_LOCAL_READY, modelPulled: false });
    expect(r).toMatchObject({ status: 'fail', cause: 'model-not-pulled' });
    expect(r.action).toMatchObject({ kind: 'ollama-pull', params: { model: 'qwen3.5:9b' } });
  });
  it('omits the pull action when the model is not in the allowlist', () => {
    const r = diagnoseAnalyzer({ ...ANALYZER_LOCAL_READY, modelPulled: false, pullable: ['other-model'] });
    expect(r).toMatchObject({ status: 'fail', cause: 'model-not-pulled' });
    expect(r.action).toBeUndefined();
  });
  it('reports no-gemini-key with a navigate action for the gemini engine', () => {
    const r = diagnoseAnalyzer({ ...ANALYZER_LOCAL_READY, engine: 'gemini', geminiKeySet: false });
    expect(r).toMatchObject({ status: 'fail', cause: 'no-gemini-key' });
    expect(r.action).toMatchObject({ kind: 'navigate' });
  });
  it('passes for the gemini engine when a key is set', () => {
    const r = diagnoseAnalyzer({ ...ANALYZER_LOCAL_READY, engine: 'gemini', geminiKeySet: true });
    expect(r).toMatchObject({ status: 'pass', cause: 'pass' });
  });
  it('#3084 — openai engine passes when the default model names a saved endpoint, without needing Ollama', () => {
    const r = diagnoseAnalyzer({ ...ANALYZER_LOCAL_READY, engine: 'openai', ollamaReachable: false, defaultEndpointConfigured: true });
    expect(r).toMatchObject({ status: 'pass', cause: 'pass' });
  });
  it('#3084 — openai engine fails endpoint-missing with a Model Manager action otherwise', () => {
    const r = diagnoseAnalyzer({ ...ANALYZER_LOCAL_READY, engine: 'openai', defaultEndpointConfigured: false });
    expect(r).toMatchObject({ status: 'fail', cause: 'endpoint-missing' });
    expect(r.action).toMatchObject({ kind: 'navigate', href: '#/models' });
  });
});

const base = { expectedModel: 'qwen3.5:4b', pullable: ['qwen3.5:4b', 'llama3.1:8b'], ollamaError: null, defaultEndpointConfigured: false };

describe('diagnoseAnalyzer tri-state', () => {
  // engine = gemini
  it('gemini, no key → fail', () => {
    expect(diagnoseAnalyzer({ ...base, engine: 'gemini', geminiKeySet: false, ollamaReachable: false, modelPulled: false, anyAnalyzerModelPulled: false }).status).toBe('fail');
  });
  it('gemini, key only (no local model) → warn', () => {
    expect(diagnoseAnalyzer({ ...base, engine: 'gemini', geminiKeySet: true, ollamaReachable: true, modelPulled: false, anyAnalyzerModelPulled: false }).status).toBe('warn');
  });
  it('gemini, key + local analyzer model → pass', () => {
    expect(diagnoseAnalyzer({ ...base, engine: 'gemini', geminiKeySet: true, ollamaReachable: true, modelPulled: true, anyAnalyzerModelPulled: true }).status).toBe('pass');
  });
  // engine = local
  it('local, resolved model not pulled → fail', () => {
    expect(diagnoseAnalyzer({ ...base, engine: 'local', geminiKeySet: false, ollamaReachable: true, modelPulled: false, anyAnalyzerModelPulled: false }).status).toBe('fail');
  });
  it('local, resolved model pulled, no key → warn', () => {
    expect(diagnoseAnalyzer({ ...base, engine: 'local', geminiKeySet: false, ollamaReachable: true, modelPulled: true, anyAnalyzerModelPulled: true }).status).toBe('warn');
  });
  it('local, resolved model pulled + key → pass', () => {
    expect(diagnoseAnalyzer({ ...base, engine: 'local', geminiKeySet: true, ollamaReachable: true, modelPulled: true, anyAnalyzerModelPulled: true }).status).toBe('pass');
  });

  // Regression guards — the gate is NEVER more lenient than today.
  it('gemini + no key + Ollama model pulled → still fail (no gemini→local fallback)', () => {
    expect(diagnoseAnalyzer({ ...base, engine: 'gemini', geminiKeySet: false, ollamaReachable: true, modelPulled: true, anyAnalyzerModelPulled: true }).status).toBe('fail');
  });
  it('local + resolved model NOT pulled + key set → still fail (fallback is unreachable-only)', () => {
    expect(diagnoseAnalyzer({ ...base, engine: 'local', geminiKeySet: true, ollamaReachable: true, modelPulled: false, anyAnalyzerModelPulled: false }).status).toBe('fail');
  });
  it('local + daemon unreachable → fail with ollama-install action', () => {
    const d = diagnoseAnalyzer({ ...base, platform: 'win32', engine: 'local', geminiKeySet: false, ollamaReachable: false, modelPulled: false, anyAnalyzerModelPulled: false });
    expect(d.status).toBe('fail');
    expect(d.action?.kind).toBe('ollama-install');
  });
  // Deviation-fix guard: local custom-model primary + key → green (a running local counts).
  it('local, resolved (custom) model pulled but not curated, key set → pass', () => {
    expect(diagnoseAnalyzer({ ...base, engine: 'local', geminiKeySet: true, ollamaReachable: true, modelPulled: true, anyAnalyzerModelPulled: false }).status).toBe('pass');
  });
});

describe('anyAnalyzerModelPulled', () => {
  const curated = ['qwen3.5:4b', 'llama3.1:8b'];
  it('true for a curated tag (canonicalised)', () => {
    expect(anyAnalyzerModelPulled(['qwen3.5:4b-instruct-q4_K_M'], curated)).toBe(true);
  });
  it('false for an embedding-only install', () => {
    expect(anyAnalyzerModelPulled(['nomic-embed-text:latest'], curated)).toBe(false);
  });
  it('false for an empty tag list', () => {
    expect(anyAnalyzerModelPulled([], curated)).toBe(false);
  });
});

/* ops-35 (#1877) — the ffmpeg SUPPORT floor. Below it we have not tested, which
   is not the same as "broken", so a stale-but-present ffmpeg must WARN and never
   block. setup-readiness.ts computes `ready` as every(pass || warn), so 'warn' is
   the status that keeps the Setup Wizard advanceable. */
describe('diagnoseFfmpeg — version floor', () => {
  const base = { ffmpegPresent: true, ffprobePresent: true, minimum: '6.0' };

  it('passes when the version meets the floor', () => {
    const d = diagnoseFfmpeg({ ...base, version: '6.1', belowFloor: false });
    expect(d.status).toBe('pass');
    expect(d.cause).toBe('pass');
  });

  it('WARNS — never fails — when the version is below the floor', () => {
    const d = diagnoseFfmpeg({ ...base, version: '4.4', belowFloor: true });
    expect(d.status).toBe('warn');
    expect(d.cause).toBe('ffmpeg-too-old');
    expect(d.message).toContain('4.4');
    expect(d.message).toContain('6.0');
    expect(d.remediation).not.toBe('');
  });

  /* The contradictory input is the whole point: belowFloor MUST be true here,
     otherwise moving the belowFloor branch above the presence checks changes
     nothing and the test cannot detect the inversion it exists to guard. */
  it('still FAILS when ffmpeg is absent, even if belowFloor is set — absence outranks staleness', () => {
    const d = diagnoseFfmpeg({
      ...base, ffmpegPresent: false, ffprobePresent: true, version: '4.4', belowFloor: true,
    });
    expect(d.status).toBe('fail');
    expect(d.cause).toBe('ffmpeg-missing');
  });

  it('reports both-missing ahead of the floor check too', () => {
    const d = diagnoseFfmpeg({
      ...base, ffmpegPresent: false, ffprobePresent: false, version: '4.4', belowFloor: true,
    });
    expect(d.cause).toBe('both-missing');
  });

  it('passes when the version is unparseable (git build)', () => {
    const d = diagnoseFfmpeg({ ...base, version: null, belowFloor: false });
    expect(d.status).toBe('pass');
  });

  it('passes when the floor is disabled (minimum null)', () => {
    const d = diagnoseFfmpeg({ ...base, minimum: null, version: '4.4', belowFloor: false });
    expect(d.status).toBe('pass');
  });

  /* Invariant 4 (ready stays true) is deliberately NOT asserted here. Building a
     local array and re-implementing `every(pass || warn)` is a tautology — it
     passes whatever setup-readiness.ts:96 actually says. It is pinned for real,
     through the route, in setup-readiness.orchestration.test.ts. */
});

describe('diagnoseSidecar — a parked voice engine (#433)', () => {
  it.each([
    ['nothing else wrong', {}],
    ['a give-up count', { supervisorExhausted: true }],
    ['a code-43 trip', { supervisorTripped: true }],
    ['a missing core package', { corePackageInstalled: false }],
  ])('reads as "runtime not set up" with %s', (_name, extra) => {
    const result = diagnoseSidecar({
      venvPresent: true,
      pythonFound: true,
      corePackageInstalled: true,
      venvDir: '/v',
      supervisorActive: true,
      supervisorTripped: false,
      supervisorExhausted: false,
      sidecarReachable: false,
      supervisorParked: true,
      ...extra,
    });
    expect(result.cause).toBe('venv-missing');
    expect(result.action?.kind).toBe('venv-bootstrap');
  });
});

describe('diagnoseSidecar — a runtime update after an image update (#433)', () => {
  const PARKED: SidecarDiagnosisInput = {
    ...READY,
    supervisorParked: true,
    sidecarReachable: false,
  };

  it('a running update is venv-updating, with the step and no action', () => {
    const r = diagnoseSidecar({
      ...PARKED,
      runtimeUpdate: { state: 'updating', step: 'installing requirements' },
    });
    expect(r).toMatchObject({ status: 'fail', cause: 'venv-updating' });
    expect(r.message).toContain('installing requirements');
    expect(r.action).toBeUndefined();
  });

  it('a failed update with a working runtime warns and offers Retry', () => {
    const r = diagnoseSidecar({ ...READY, runtimeUpdate: { state: 'failed' } });
    expect(r).toMatchObject({ status: 'warn', cause: 'venv-update-failed' });
    expect(r.action?.kind).toBe('venv-update');
  });

  it('a failed update that left no core package fails and offers Rebuild', () => {
    const r = diagnoseSidecar({
      ...PARKED,
      corePackageInstalled: false,
      runtimeUpdate: { state: 'failed' },
    });
    expect(r).toMatchObject({ status: 'fail', cause: 'venv-broken' });
    expect(r.action?.kind).toBe('venv-rebuild');
  });

  it('a failed update does not hide an engine that gave up', () => {
    const r = diagnoseSidecar({
      ...READY,
      sidecarReachable: false,
      supervisorExhausted: true,
      runtimeUpdate: { state: 'failed' },
    });
    expect(r.cause).toBe('supervisor-exhausted');
  });
});

describe('diagnoseFfmpeg — in a container (#433)', () => {
  const missing = [
    ['both-missing', false, false],
    ['ffmpeg-missing', false, true],
    ['ffprobe-missing', true, false],
  ] as const;

  it.each(missing)('%s offers Install ffmpeg', (cause, ffmpegPresent, ffprobePresent) => {
    const d = diagnoseFfmpeg({
      ffmpegPresent, ffprobePresent, ...SUPPORTED, version: null, inContainer: true,
    });
    expect(d).toMatchObject({ status: 'fail', cause });
    expect(d.action).toEqual({ kind: 'ffmpeg-install', label: 'Install ffmpeg' });
    expect(d.remediation).not.toContain('OS');
  });

  it.each(missing)('%s outside a container offers no button', (cause, ffmpegPresent, ffprobePresent) => {
    const d = diagnoseFfmpeg({
      ffmpegPresent, ffprobePresent, ...SUPPORTED, version: null, inContainer: false,
    });
    expect(d).toMatchObject({ status: 'fail', cause });
    expect(d.action).toBeUndefined();
  });

  it('reads CASTWRIGHT_CONTAINER when the caller does not say', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    try {
      const d = diagnoseFfmpeg({ ffmpegPresent: false, ffprobePresent: false, ...SUPPORTED });
      expect(d.action?.kind).toBe('ffmpeg-install');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/* Plan 307 task 8 (#433) — the app cannot install Ollama inside a container. */
describe('diagnoseAnalyzer with Ollama unreachable (#433)', () => {
  const unreachable = {
    engine: 'local' as const,
    ollamaReachable: false,
    ollamaError: null,
    modelPulled: false,
    anyAnalyzerModelPulled: false,
    expectedModel: 'qwen3.5:4b',
    pullable: ['qwen3.5:4b'],
    geminiKeySet: false,
    defaultEndpointConfigured: false,
    platform: 'win32' as const,
  };

  it('offers ollama-install outside a container', () => {
    expect(diagnoseAnalyzer({ ...unreachable, inContainer: false }).action?.kind).toBe(
      'ollama-install',
    );
  });

  it('never offers ollama-install in a container, and names the .env settings', () => {
    const r = diagnoseAnalyzer({ ...unreachable, inContainer: true });
    expect(r).toMatchObject({ status: 'fail', cause: 'ollama-unreachable' });
    expect(r.action).toBeUndefined();
    expect(r.remediation).toContain('COMPOSE_PROFILES=ollama');
    expect(r.remediation).toContain('OLLAMA_URL');
  });

  it('on Linux outside a container points at Model Manager instead of installing (#6138)', () => {
    const r = diagnoseAnalyzer({ ...unreachable, platform: 'linux', inContainer: false });
    expect(r).toMatchObject({ status: 'fail', cause: 'ollama-unreachable' });
    expect(r.remediation).toBe('Install and start Ollama. Model Manager shows the command.');
    expect(r.action).toEqual({ kind: 'navigate', label: 'Open Model Manager', href: '#/models' });
  });

  it('on Linux in a container keeps the .env advice and offers no action (#6138)', () => {
    const r = diagnoseAnalyzer({ ...unreachable, platform: 'linux', inContainer: true });
    expect(r.action).toBeUndefined();
    expect(r.remediation).toContain('COMPOSE_PROFILES=ollama');
  });
});

describe('diagnoseTts — after a failed runtime update the engine still speaks (#433)', () => {
  const SIDECAR_UPDATE_FAILED = diagnoseSidecar({ ...READY, runtimeUpdate: { state: 'failed' } });

  it('passes when the sidecar only warns and an engine is usable', () => {
    expect(SIDECAR_UPDATE_FAILED).toMatchObject({ status: 'warn', cause: 'venv-update-failed' });
    expect(diagnoseTts(SIDECAR_UPDATE_FAILED, TTS_READY)).toMatchObject({ status: 'pass', cause: 'pass' });
  });

  it('still gives the specific reason when the sidecar warns and no engine is usable', () => {
    const r = diagnoseTts(SIDECAR_UPDATE_FAILED, {
      ...TTS_READY,
      anyEngineUsable: false,
      kokoroPackageFault: 'broken',
    });
    expect(r).toMatchObject({ status: 'fail', cause: 'package-broken' });
  });
});

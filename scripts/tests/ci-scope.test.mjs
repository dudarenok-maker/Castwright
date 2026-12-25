import test from 'node:test';
import assert from 'node:assert/strict';
import { slugFor, computeScopes, render, main } from '../ci-scope.mjs';
import { STEPS } from '../verify-cache.mjs';

test('slugFor converts a step name to an output key', () => {
  assert.equal(slugFor('test:hooks'), 'step_test_hooks');
  assert.equal(slugFor('test:e2e:visual'), 'step_test_e2e_visual');
  assert.equal(slugFor('config:check'), 'step_config_check');
});

test('computeScopes emits a key for every STEP plus openapi, shared and ok', () => {
  const scopes = computeScopes(['src/app.tsx'], { eventName: 'pull_request' });
  for (const step of STEPS) {
    assert.ok(slugFor(step.name) in scopes, `missing ${slugFor(step.name)}`);
  }
  assert.ok('openapi' in scopes);
  assert.ok('shared' in scopes);
});

// #2119's four cited paths. Each previously ran no leg that covers it.
for (const path of [
  'launch.mjs',
  'server/tts-sidecar/scripts/install-qwen3.mjs',
  'pinokio.js',
  'eslint.config.mjs',
]) {
  test(`computeScopes routes ${path} to test:hooks`, () => {
    const scopes = computeScopes([path], { eventName: 'pull_request' });
    assert.equal(scopes.step_test_hooks, true, `${path} must run test:hooks`);
  });
}

// #4226 — the frontend suite readFileSync()s the shared attribution-eval
// fixtures, so a server-core + fixture-only diff must still schedule step_test.
test('computeScopes routes a shared attribution-eval fixture diff to the frontend test step (#4226)', () => {
  const scopes = computeScopes(
    [
      'server/src/analyzer/attribution-eval/review-apply-core.ts',
      'server/src/analyzer/attribution-eval/__fixtures__/anchor-offset-vectors.json',
    ],
    { eventName: 'pull_request' },
  );
  assert.equal(scopes.step_test, true);
});

// The frontend clone-readiness selectors and help-topics.clone-labels.test.tsx import
// server/src/tts/clone-engines.ts, so a diff of only that file must schedule step_test.
test('computeScopes routes server/src/tts/clone-engines.ts to the frontend test step', () => {
  const scopes = computeScopes(['server/src/tts/clone-engines.ts'], { eventName: 'pull_request' });
  assert.equal(scopes.step_test, true);
});

// The certificate card (lan-cert-status.tsx) imports server/src/container-lan-hint.ts, so a
// diff of only that file must schedule step_test (#433).
test('computeScopes routes server/src/container-lan-hint.ts to the frontend test step', () => {
  const scopes = computeScopes(['server/src/container-lan-hint.ts'], { eventName: 'pull_request' });
  assert.equal(scopes.step_test, true);
});

// The matcher's spelling cases live in src/mocks/no-real-home-path.test.ts, which imports
// scripts/lib/home-path.mjs, so a diff of only that file must schedule step_test (#4915).
test('computeScopes routes scripts/lib/home-path.mjs to the frontend test step', () => {
  const scopes = computeScopes(['scripts/lib/home-path.mjs'], { eventName: 'pull_request' });
  assert.equal(scopes.step_test, true);
});

// The endpoint form's drift test (analyzer-endpoints-section.test.tsx) reads the server's
// BASE_URL_ROUTE_SUFFIXES, so a diff of only that file must schedule step_test (#4980).
test('computeScopes routes server/src/workspace/analyzer-endpoints.ts to the frontend test step', () => {
  const scopes = computeScopes(['server/src/workspace/analyzer-endpoints.ts'], { eventName: 'pull_request' });
  assert.equal(scopes.step_test, true);
});

// #2366 pass-3: server/scripts/** holds the CLIs and guards server tests spawn or scan
// (stage2-units-aggregate.cli.test.ts, spawn-windows-hide.test.ts, ...); a diff
// confined there used to run only lint and skip every test that covers it.
test('computeScopes routes a server/scripts diff to the server test step', () => {
  const scopes = computeScopes(['server/scripts/stage2-units-aggregate.ts'], { eventName: 'pull_request' });
  assert.equal(scopes.step_test_server, true);
});

// Defect D.
test('computeScopes routes a workflow diff to test:hooks', () => {
  const scopes = computeScopes(['.github/workflows/verify.yml'], { eventName: 'pull_request' });
  assert.equal(scopes.step_test_hooks, true);
});

// docker-files.test.mjs reads the compose files as text, so a diff of only one of
// them must schedule the step that runs it (#433).
test('computeScopes routes a docker-compose.yml diff to test:hooks', () => {
  const scopes = computeScopes(['docker-compose.yml'], { eventName: 'pull_request' });
  assert.equal(scopes.step_test_hooks, true);
});

// install-docs-address.test.mjs reads both install guides as text (#433).
for (const doc of ['INSTALL.md', 'docs/wiki/Installing-Castwright.md']) {
  test(`computeScopes routes a ${doc} diff to test:hooks`, () => {
    const scopes = computeScopes([doc], { eventName: 'pull_request' });
    assert.equal(scopes.step_test_hooks, true);
  });
}

// A root lockfile touches ZERO steps via stepTouchedByDiff — computeShared is
// a separate global override. Without `shared`, a dependency bump runs nothing.
test('computeScopes sets shared for a root lockfile diff', () => {
  const scopes = computeScopes(['package-lock.json'], { eventName: 'pull_request' });
  assert.equal(scopes.shared, true);
});

// ops-21 (#2152): .github/actions/** is a computeShared member, and `shared`
// is a disjunct on EVERY step (ci-scope.mjs's computeScopes loop) — so an
// actions-only diff must flip `shared` AND every single step_* key, not just
// test:hooks's own glob match. Derived from STEPS so a future STEPS[]
// addition can't silently exempt itself from this assertion.
test('computeScopes routes an actions-only diff to shared and every step', () => {
  const scopes = computeScopes(['.github/actions/setup/action.yml'], {
    eventName: 'pull_request',
  });
  assert.equal(scopes.shared, true);
  for (const step of STEPS) {
    assert.equal(scopes[slugFor(step.name)], true, `${slugFor(step.name)} must be true`);
  }
});

// workflow_dispatch has no PR base to diff. An empty file list is not an
// error, so the fail-safe does not fire — without this branch the documented
// clean-room full-battery run becomes a green no-op.
test('computeScopes emits all-true for workflow_dispatch', () => {
  const scopes = computeScopes([], { eventName: 'workflow_dispatch' });
  for (const [key, value] of Object.entries(scopes)) {
    assert.equal(value, true, `${key} must be true on workflow_dispatch`);
  }
});

test('computeScopes is all-false for an unrelated diff on a PR', () => {
  const scopes = computeScopes(['README.md'], { eventName: 'pull_request' });
  assert.equal(scopes.step_test_hooks, false);
  assert.equal(scopes.shared, false);
});

// #2853/#2867: verify.yml's server-tests job forces a full (non-`--changed`)
// run off this key rather than trusting `--changed`, since neither lockfile
// is in either vitest config's forceRerunTriggers.
test('computeScopes sets lockfile_touched for a server lockfile diff', () => {
  const scopes = computeScopes(['server/package-lock.json'], { eventName: 'pull_request' });
  assert.equal(scopes.lockfile_touched, true);
});

// The root lockfile already flips `shared` (computeShared) — lockfile_touched
// must also be true here, since it shares CI_ONLY's `shared || fn(files)`
// formula, so verify.yml can rely on one key for either lockfile.
test('computeScopes sets lockfile_touched for a root lockfile diff', () => {
  const scopes = computeScopes(['package-lock.json'], { eventName: 'pull_request' });
  assert.equal(scopes.lockfile_touched, true);
});

test('computeScopes leaves lockfile_touched false for a non-lockfile diff', () => {
  const scopes = computeScopes(['server/src/foo.ts'], { eventName: 'pull_request' });
  assert.equal(scopes.lockfile_touched, false);
});

test('render emits GITHUB_OUTPUT lines plus the ok sentinel', () => {
  const out = render({ step_test_hooks: true, shared: false });
  assert.match(out, /^scopes=\{.*\}$/m);
  assert.match(out, /^ok=true$/m);
  const json = JSON.parse(out.match(/^scopes=(.*)$/m)[1]);
  assert.equal(json.step_test_hooks, true);
  assert.equal(json.shared, false);
});

// M10: a thrown error must degrade to all-true + exit 0 — never to all-false
// and never to a non-zero exit. A crash that skipped every leg would produce
// a green required check that ran nothing, which is the whole failure class
// this design exists to close.
//
// Trigger: passing a non-array as argv makes `argv.find(...)` throw a
// TypeError inside the try block. In-process, no subprocess needed.
test('main fails SAFE: all-true and exit 0 when computation throws', () => {
  const chunks = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (s) => {
    chunks.push(s);
    return true;
  };
  process.stderr.write = () => true;

  let code;
  try {
    code = main({}, {});
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }

  assert.equal(code, 0, 'must exit 0');
  const out = chunks.join('');
  assert.match(out, /^ok=true$/m);
  const json = JSON.parse(out.match(/^scopes=(.*)$/m)[1]);
  assert.ok(Object.keys(json).length > 0, 'must emit keys, not an empty object');
  assert.ok(
    Object.values(json).every(Boolean),
    'every key must be true — degrading to all-FALSE would skip every leg',
  );
});

// #4875 — src/mocks/no-real-home-path.test.ts scans e2e/** (the mock app is
// seeded from the e2e URL seams), so an e2e-only diff must schedule step_test.
test('computeScopes routes an e2e-only diff to the frontend test step (#4875)', () => {
  const scopes = computeScopes(['e2e/responsive/workspace-path-overflow.spec.ts'], {
    eventName: 'pull_request',
  });
  assert.equal(scopes.step_test, true);
});

// The `docker` key gates verify.yml's image build and smoke test (#433). One
// path per pattern; computeShared is false for each, so only the key's own
// matcher can turn it on.
for (const path of [
  'Dockerfile',
  '.dockerignore',
  'docker-compose.yml',
  'docker-compose.lan.yml',
  'docker/smoke.sh',
  'scripts/build-release-zip.mjs',
  'scripts/setup-lan-certs.mjs',
  'scripts/lib/is-main-module.mjs',
  'server/tts-sidecar/requirements/base.txt',
  'server/tts-sidecar/scripts/install-coqui.mjs',
  'server/tts-sidecar/python-tag.txt',
  'server/tts-sidecar/start.sh',
  'server/package-lock.json',
  '.github/workflows/verify.yml',
  'server/src/bind-host.ts',
  'server/src/loopback.ts',
  'server/src/lan-auth.ts',
  'server/src/routes/export-lan.ts',
  'scripts/sync-docs-to-public.mjs',
  'scripts/clear-stale-vite-lock.mjs',
  'docs/local-llm.md',
  'LICENSE',
  'NOTICE',
  'vite.config.ts',
  'server/package.json',
  // Plan 307 (#433): the first-load install the smoke test drives.
  'server/src/tts/venv-bootstrap.ts',
  'server/src/ffmpeg/install-bootstrap.ts',
  'server/src/tts/sidecar-supervisor.ts',
  'server/src/diagnostics/venv.ts',
  'server/src/routes/setup-readiness.ts',
  'server/src/routes/setup-diagnosis.ts',
  'server/src/routes/models-status.ts',
  'server/src/index.ts',
  'server/src/app.ts',
  'server/src/container.ts',
  'server/src/routes/venv-bootstrap.ts',
  'server/src/routes/ffmpeg-install.ts',
  'server/src/routes/kokoro-install.ts',
  'server/src/routes/lan-cert.ts',
  'server/src/routes/cert-root.ts',
  'server/src/tts/runtime-rebuild.ts',
  'server/src/tts/venv-core-package.ts',
  'server/src/tts/python-discovery.ts',
  'server/src/tts/install-bootstrap-shared.ts',
  'server/src/tts/kokoro-install-bootstrap.ts',
  'server/src/tts/kokoro-install-detect.ts',
  'server/src/tts/spawn-sidecar.ts',
  'server/src/diagnostics/ffmpeg.ts',
  // The engine the smoke test starts and makes speak, and the boot park.
  'server/tts-sidecar/main.py',
  'server/tts-sidecar/parent_watch.py',
  'server/tts-sidecar/version.py',
  'server/src/tts/runtime-park.ts',
]) {
  test(`computeScopes routes ${path} to the docker leg`, () => {
    const scopes = computeScopes([path], { eventName: 'pull_request' });
    assert.equal(scopes.shared, false);
    assert.equal(scopes.docker, true, `${path} must build and smoke-test the image`);
  });
}

for (const path of ['server/tts-sidecar/tests/test_smoke.py', 'server/tts-sidecar/conftest.py']) {
  test(`computeScopes leaves docker false for ${path} alone`, () => {
    const scopes = computeScopes([path], { eventName: 'pull_request' });
    assert.equal(scopes.docker, false);
  });
}

test('computeScopes leaves docker false for src/App.tsx', () => {
  const scopes = computeScopes(['src/App.tsx'], { eventName: 'pull_request' });
  assert.equal(scopes.docker, false);
});

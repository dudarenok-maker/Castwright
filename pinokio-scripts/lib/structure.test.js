// Structural / activation invariants for the Pinokio launcher — the defense-in-depth
// net for the silent-activation bug class the pure-logic specs can't see.
//
// menu.test.js / resolve-release.test.js / write-env.test.js exercise pure
// functions; they never load the REAL root pinokio.js and never touch the
// on-disk layout. So the failures that got Castwright delisted twice all
// shipped green: the reserved 'pinokio' folder name and the stale '1.0' schema
// version (2026-07-11), and any future drift between a menu href and the script
// it points at. These tests load pinokio.js for real and assert the layout.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

const LAUNCHER_DIR = path.resolve(__dirname, '..'); //         .../pinokio-scripts
const REPO_ROOT = path.resolve(__dirname, '..', '..'); //      repo root (holds pinokio.js)
const LAUNCHER_NAME = path.basename(LAUNCHER_DIR);

// Folder names the current Pinokio runtime reserves internally. A launcher
// subtree named one of these renders the Install screen but silently fails to
// auto-fire the default menu item on first activation (confirmed on-box
// 2026-07-11). Keep this list in sync if Pinokio frees 'pinokio' in a later release.
const RESERVED_DIR_NAMES = ['pinokio'];

// The script schema version every shipping Pinokio app declares (comfy /
// flux-webui / dia / forge). NOT the app release version — that lives in
// package.json. Bump deliberately here if Pinokio advances the schema.
const EXPECTED_SCHEMA_VERSION = '7.0';

const LIFECYCLE_SCRIPTS = ['install', 'start', 'stop', 'update', 'reset'];

// Every state pinokio.js's menu() branches on. stubInfo mirrors the three
// runtime accessors it reads (exists / running / local). running() answers per
// script: `running` is start.js, the others are named for their script.
const STATES = [
  { installed: false, running: false, url: null },
  { installed: true, running: false, url: null },
  { installed: true, running: true, url: null }, // startup window: running, URL not captured yet
  { installed: true, running: true, url: 'http://localhost:8080' },
  { installed: false, running: false, url: null, installing: true },
  { installed: true, running: false, url: null, updating: true },
  { installed: true, running: false, url: null, resetting: true },
];
const stubInfo = (s) => ({
  exists: () => s.installed, // pinokio.js needs node_modules, server/.env, dist/ and the completion marker (or the pre-change migration)
  running: (script) =>
    Boolean(
      {
        'pinokio-scripts/start.js': s.running,
        'pinokio-scripts/install.js': s.installing,
        'pinokio-scripts/update.js': s.updating,
        'pinokio-scripts/reset.js': s.resetting,
      }[script],
    ),
  local: () => (s.running ? { url: s.url } : null),
});

const app = require(path.join(REPO_ROOT, 'pinokio.js')); // also proves the require('./<launcher>/lib/menu.js') resolves

test('launcher folder is not a name Pinokio reserves internally', () => {
  assert.ok(
    !RESERVED_DIR_NAMES.includes(LAUNCHER_NAME),
    `launcher dir "${LAUNCHER_NAME}" is reserved by Pinokio — rename it (broke the Install button, 2026-07-11)`,
  );
});

test('pinokio.js declares the current Pinokio script schema version', () => {
  assert.equal(app.version, EXPECTED_SCHEMA_VERSION);
});

test('pinokio.js exposes the metadata + async menu Pinokio activates', () => {
  assert.equal(typeof app.title, 'string');
  assert.equal(typeof app.description, 'string');
  assert.equal(typeof app.icon, 'string');
  assert.equal(typeof app.menu, 'function');
});

test('every state yields a default item so the Install/Start auto-fires', async () => {
  for (const state of STATES) {
    const items = await app.menu({}, stubInfo(state));
    assert.ok(Array.isArray(items) && items.length > 0, `empty menu for ${JSON.stringify(state)}`);
    assert.ok(
      items.some((i) => i.default === true),
      `no default item for ${JSON.stringify(state)} — nothing auto-fires`,
    );
  }
});

test('every menu href pointing at a launcher script resolves to a real file', async () => {
  const scriptHrefs = new Set();
  for (const state of STATES) {
    for (const item of await app.menu({}, stubInfo(state))) {
      // skip the captured web-UI URL href; keep only local .js script paths
      if (typeof item.href === 'string' && item.href.endsWith('.js')) scriptHrefs.add(item.href);
    }
  }
  // If the states stop reaching a menu branch, its hrefs drop out of this check.
  assert.deepEqual(
    [...scriptHrefs].sort(),
    LIFECYCLE_SCRIPTS.map((s) => `${LAUNCHER_NAME}/${s}.js`).sort(),
    'the states must reach every lifecycle script',
  );
  for (const href of scriptHrefs) {
    assert.ok(
      href.startsWith(`${LAUNCHER_NAME}/`),
      `href "${href}" must live under the launcher dir "${LAUNCHER_NAME}/"`,
    );
    assert.ok(existsSync(path.join(REPO_ROOT, href)), `menu href points at a missing file: ${href}`);
  }
});

test('all five lifecycle scripts exist in the launcher dir', () => {
  for (const s of LIFECYCLE_SCRIPTS) {
    assert.ok(existsSync(path.join(LAUNCHER_DIR, `${s}.js`)), `missing ${LAUNCHER_NAME}/${s}.js`);
  }
});

test('icon path declared in pinokio.js resolves to a committed asset', () => {
  assert.ok(existsSync(path.join(REPO_ROOT, app.icon)), `pinokio.js icon missing on disk: ${app.icon}`);
});

test('install and update fetch the cover fonts after the build, best-effort (#4013)', () => {
  for (const name of ['install', 'update']) {
    const steps = require(path.join(LAUNCHER_DIR, `${name}.js`)).run.map((s) => s.params);
    const fonts = steps.findIndex(
      (p) => p.message === 'node dist/cover/font-install-cli.js --best-effort',
    );
    // Both scripts have two build steps: the helper one and its fallback (#6548).
    const suffix = name === 'install' ? ' --retry-action Install' : '';
    for (const message of [`node pinokio-scripts/lib/run-step.js build${suffix}`, 'npm run build']) {
      const build = steps.findIndex((p) => p.message === message);
      assert.ok(build >= 0 && fonts > build, `${name}.js: the font step must follow "${message}"`);
    }
    assert.equal(steps[fonts].path, '../server');
    assert.equal(steps[fonts].conda.path, '../env');
  }
});

// #6460 — both npm ci steps go through the lock-retry helper. install.js keeps a
// guarded bare `npm ci` because a fresh install runs main's install.js against the
// latest published release, which may not ship the helper yet.
const HELPER = 'node pinokio-scripts/lib/npm-ci-retry.js';
const NPM_CI_PAIRS = [
  [HELPER, 'npm ci --include=dev'],
  [`${HELPER} --prefix server`, 'npm --prefix server ci --include=dev'],
];
// install.js tells the helper which button to name if a lock never clears.
const INSTALL_PAIRS = NPM_CI_PAIRS.map(([helper, fallback]) => [
  `${helper} --retry-action Install`,
  fallback,
]);
const HELPER_EXISTS =
  "exists('lib/npm-ci-retry.js') || exists('pinokio-scripts/lib/npm-ci-retry.js')";
const scriptSteps = (name) => require(path.join(LAUNCHER_DIR, `${name}.js`)).run;
const bareNpmCi = (step) => /\bnpm\b.*\bci\b/.test(step.params.message) && !step.params.message.startsWith('node ');

test('update.js runs both npm ci steps through the retry helper (#6460)', () => {
  const steps = scriptSteps('update');
  for (const [helper] of NPM_CI_PAIRS) {
    const step = steps.find((s) => s.params.message === helper);
    assert.ok(step, `update.js: no "${helper}" step`);
    assert.equal(step.when, undefined);
    assert.equal(step.params.path, '..');
    assert.deepEqual(step.params.env, { NODE_ENV: '' });
  }
  assert.deepEqual(steps.filter(bareNpmCi).map((s) => s.params.message), [], 'update.js runs a bare npm ci');
});

test('install.js runs the retry helper when the checked-out release has it (#6460)', () => {
  const steps = scriptSteps('install');
  for (const [helper] of INSTALL_PAIRS) {
    const step = steps.find((s) => s.params.message === helper);
    assert.ok(step, `install.js: no "${helper}" step`);
    assert.equal(step.when, `{{${HELPER_EXISTS}}}`);
    assert.equal(step.params.path, '..');
    assert.deepEqual(step.params.env, { NODE_ENV: '' });
  }
});

test('install.js falls back to bare npm ci, under the negated condition, next to each helper step (#6460)', () => {
  const steps = scriptSteps('install');
  for (const [helper, fallback] of INSTALL_PAIRS) {
    const at = steps.findIndex((s) => s.params.message === helper);
    const step = steps[at + 1];
    assert.ok(at >= 0 && step, `install.js: no step after "${helper}"`);
    assert.equal(step.params.message, fallback);
    assert.equal(step.when, `{{!(${HELPER_EXISTS})}}`);
    assert.deepEqual(step.params, { ...steps[at].params, message: fallback });
  }
  assert.deepEqual(
    steps.filter(bareNpmCi).map((s) => s.params.message),
    NPM_CI_PAIRS.map(([, fallback]) => fallback),
    'install.js has a bare npm ci outside the guarded fallbacks',
  );
});

// #6548 — Pinokio reads no exit code, so Install and Update run these steps through
// run-step.js, which prints the line that stops them. Same fallback rule as npm ci above.
const STEP_HELPER_EXISTS =
  "exists('lib/run-step.js') || exists('pinokio-scripts/lib/run-step.js')";
const BUILD_STEP = ['build', 'npm run build'];
const VENV_STEP = ['venv', 'node server/tts-sidecar/scripts/bootstrap-venv.mjs python'];
const LAN_CERTS_STEP = ['lan-certs', 'node scripts/setup-lan-certs.mjs --best-effort'];
const stepPairs = (steps, suffix) =>
  steps.map(([name, fallback]) => [
    name,
    `node pinokio-scripts/lib/run-step.js ${name}${suffix}`,
    fallback,
  ]);
// Update has no certificate step, and the helper's default button is already Update.
const STEP_PAIRS = {
  install: stepPairs([BUILD_STEP, VENV_STEP, LAN_CERTS_STEP], ' --retry-action Install'),
  update: stepPairs([BUILD_STEP, VENV_STEP], ''),
};

test('install.js and update.js run their build, venv and certificate steps through run-step.js, with a bare fallback next to each (#6548)', () => {
  for (const [script, pairs] of Object.entries(STEP_PAIRS)) {
    const steps = scriptSteps(script);
    for (const [, helper, fallback] of pairs) {
      const at = steps.findIndex((s) => s.params.message === helper);
      assert.ok(at >= 0, `${script}.js: no "${helper}" step`);
      assert.equal(steps[at].method, 'shell.run');
      assert.equal(steps[at].when, `{{${STEP_HELPER_EXISTS}}}`);
      assert.equal(steps[at].params.path, '..');
      const next = steps[at + 1];
      assert.ok(next, `${script}.js: no step after "${helper}"`);
      assert.equal(next.method, 'shell.run');
      assert.equal(next.when, `{{!(${STEP_HELPER_EXISTS})}}`, `${script}.js: "${fallback}" fallback condition`);
      assert.deepEqual(next.params, { ...steps[at].params, message: fallback });
    }
  }
});

test('install.js and update.js have no bare build, venv or certificate step outside the guarded fallbacks (#6548)', () => {
  for (const [script, pairs] of Object.entries(STEP_PAIRS)) {
    const bare = scriptSteps(script)
      .map((s) => s.params.message)
      .filter((m) => m && !m.includes('run-step.js'))
      .filter((m) => /npm run build|bootstrap-venv\.mjs|setup-lan-certs\.mjs/.test(m));
    assert.deepEqual(
      bare,
      pairs.map(([, , fallback]) => fallback),
      `${script}.js`,
    );
  }
});
test('run-step.js runs the same commands as the install.js fallbacks (#6548)', () => {
  const { STEPS } = require('./run-step.js');
  for (const [name, , fallback] of STEP_PAIRS.install) {
    assert.equal([STEPS[name].command, ...STEPS[name].args].join(' '), fallback, name);
  }
});

// #6538 — Install and Reset maintain the two files the menu reads. The names come
// from pinokio.js's own source, so a rename on one side only goes red.
const PINOKIO_SOURCE = readFileSync(path.join(REPO_ROOT, 'pinokio.js'), 'utf8');
const rootFile = (constant) => {
  const found = PINOKIO_SOURCE.match(new RegExp(`^const ${constant} = '([^']+)';`, 'm'));
  assert.ok(found, `pinokio.js: no ${constant} constant`);
  return `../${found[1]}`;
};
const MARKER_PATH = rootFile('MARKER');
const STARTED_PATH = rootFile('STARTED');
const assertRemoves = (step, file, label) => {
  assert.equal(step.method, 'fs.rm', label);
  assert.equal(step.params.path, file, label);
};
// Pinokio ignores an empty fs.write and creates no file.
const assertWrites = (step, file, label) => {
  assert.equal(step.method, 'fs.write', label);
  assert.equal(step.params.path, file, label);
  assert.ok(typeof step.params.text === 'string' && step.params.text.length > 0, `${label}: empty text`);
};
const writesOf = (steps, file) => steps.filter((s) => s.method === 'fs.write' && s.params.path === file);

test('install.js removes any old marker first, then records that an install began (#6538)', () => {
  const steps = scriptSteps('install');
  assertRemoves(steps[0], MARKER_PATH, 'install.js step 0 must remove the marker');
  assertWrites(steps[1], STARTED_PATH, 'install.js step 1 must write the started file');
});

test('install.js writes the marker as its very last step and nowhere else (#6538)', () => {
  const steps = scriptSteps('install');
  assertWrites(steps.at(-1), MARKER_PATH, 'the last install.js step must write the marker');
  assert.equal(writesOf(steps, MARKER_PATH).length, 1, 'only the last step may write the marker');
});

test('reset.js removes the marker first, records that it began, then reinstalls (#6538)', () => {
  const steps = scriptSteps('reset');
  assertRemoves(steps[1], MARKER_PATH, 'reset.js step 1 must remove the marker');
  assertWrites(steps[2], STARTED_PATH, 'reset.js step 2 must write the started file');
  assert.equal(writesOf(steps, MARKER_PATH).length, 0, 'reset.js must not write the marker');
  assert.equal(steps.at(-1).method, 'script.start');
  assert.deepEqual(steps.at(-1).params, { uri: 'install.js' });
});

// #6562 — a computer this release cannot run on is refused while its runtime is still there.
test('reset.js runs the guard first, before every step that removes or writes (#6562)', () => {
  const steps = scriptSteps('reset');
  assert.equal(steps[0].method, 'shell.run', 'reset.js step 0 must be the guard');
  assert.equal(steps[0].when, undefined);
  assert.deepEqual(steps[0].params, {
    path: '..',
    conda: { path: 'env', python: '3.12' },
    message: 'node pinokio-scripts/lib/reset-guard.js',
  });
  assert.ok(existsSync(path.join(LAUNCHER_DIR, 'lib', 'reset-guard.js')));
  const changing = steps.flatMap((s, i) => (['fs.rm', 'fs.write'].includes(s.method) ? [i] : []));
  assert.ok(changing.length > 0 && Math.min(...changing) > 0, 'a step changes the app before the guard');
});

test('install.js and reset.js use exactly the file names pinokio.js reads (#6538)', () => {
  for (const name of ['install', 'reset']) {
    const used = scriptSteps(name)
      .filter((s) => ['fs.write', 'fs.rm'].includes(s.method) && s.params.path.includes('castwright'))
      .map((s) => s.params.path);
    assert.deepEqual([...new Set(used)].sort(), [STARTED_PATH, MARKER_PATH].sort(), `${name}.js`);
  }
});

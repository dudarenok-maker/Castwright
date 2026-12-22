// Guards release.yml's `docker-image` job (ops-2, #433; plan 306 task 6). It
// cannot run before a real release, so these static checks are its only test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');
const doc = yaml.load(read('.github/workflows/release.yml'));

function imageJob() {
  const job = doc.jobs['docker-image'];
  assert.ok(job, 'release.yml has no `docker-image` job');
  return job;
}
const runOf = (step) => String(step.run ?? '');
const indexOfRun = (steps, needle) => steps.findIndex((s) => runOf(s).includes(needle));

test('docker-image needs publish, so an image failure cannot hold back a release', () => {
  assert.deepEqual([].concat(imageJob().needs), ['publish']);
  assert.equal(imageJob()['timeout-minutes'], 60);
});

test('publish does not wait on docker-image, directly or through another job', () => {
  const seen = new Set();
  const walk = (name) => {
    for (const dep of [].concat(doc.jobs[name].needs ?? [])) {
      seen.add(dep);
      walk(dep);
    }
  };
  walk('publish');
  assert.ok(!seen.has('docker-image'), 'publish must not depend on docker-image');
});

test('only docker-image can write packages', () => {
  assert.deepEqual(imageJob().permissions, { contents: 'read', packages: 'write' });
  assert.notEqual(doc.permissions, 'write-all');
  assert.equal(doc.permissions?.packages, undefined, 'workflow-level packages permission');
  for (const [name, job] of Object.entries(doc.jobs)) {
    if (name === 'docker-image') continue;
    assert.notEqual(job.permissions, 'write-all', `${name} has write-all`);
    assert.notEqual(job.permissions?.packages, 'write', `${name} can write packages`);
  }
});

test('every push comes after a smoke test that can fail the job', () => {
  const job = imageJob();
  const { steps } = job;
  const smoke = indexOfRun(steps, 'bash docker/smoke.sh "$IMAGE:$TAG"');
  assert.ok(smoke >= 0, 'smoke step missing');
  const build = indexOfRun(steps, 'docker build ');
  assert.ok(build >= 0 && build < smoke, 'the image must be built before the smoke test');
  const pushes = steps.flatMap((s, i) => (runOf(s).includes('docker push') ? [i] : []));
  assert.equal(pushes.length, 2, 'expected a version push and a latest push');
  for (const i of pushes)
    assert.ok(i > smoke, `push step "${steps[i].name}" is before the smoke test`);
  assert.equal(runOf(steps[smoke]).trim(), 'bash docker/smoke.sh "$IMAGE:$TAG"');
  assert.ok(!('if' in steps[smoke]), 'smoke step must not be skippable');
  assert.ok(!('continue-on-error' in job), 'job must not set continue-on-error');
  for (const s of steps) assert.ok(!('continue-on-error' in s), `${s.name}: continue-on-error`);
});

test('latest is pushed only for a tag without a "-" suffix', () => {
  const { steps } = imageJob();
  const version = steps.filter((s) => runOf(s).includes('docker push "$IMAGE:$TAG"'));
  const latest = steps.filter((s) => runOf(s).includes('docker push "$IMAGE:latest"'));
  assert.equal(version.length, 1);
  assert.equal(latest.length, 1);
  assert.ok(!('if' in version[0]), 'the version tag is always pushed');
  assert.equal(latest[0].if, "${{ !contains(github.ref_name, '-') }}");
  // No other step may move `latest`.
  assert.equal(steps.filter((s) => runOf(s).includes(':latest')).length, 1);
});

test('the pushed image name is the one docker-compose.yml pulls', () => {
  const m = /^\s*image:\s*\$\{CASTWRIGHT_IMAGE:-(\S+):latest\}\s*$/m.exec(
    read('docker-compose.yml'),
  );
  assert.ok(m, 'castwright image default not found in docker-compose.yml');
  assert.equal(imageJob().env.IMAGE, m[1]);
  assert.equal(imageJob().env.TAG, '${{ github.ref_name }}');
});

test('the image gets the companion APK and the OCI labels', () => {
  const { steps } = imageJob();
  const download = steps.findIndex((s) =>
    String(s.uses ?? '').startsWith('actions/download-artifact'),
  );
  assert.ok(download >= 0, 'download step missing');
  assert.deepEqual(steps[download].with, { name: 'companion-apk', path: 'companion-apk' });
  const i = indexOfRun(steps, 'docker build ');
  assert.ok(i > download, 'the APK must be downloaded before the build');
  const build = runOf(steps[i]);
  for (const part of [
    '--build-arg "COMPANION_APK_SRC=companion-apk/castwright-$TAG.apk"',
    '--label "org.opencontainers.image.source=https://github.com/dudarenok-maker/Castwright"',
    '--label "org.opencontainers.image.version=$TAG"',
    '--label "org.opencontainers.image.revision=$GITHUB_SHA"',
    '--label "org.opencontainers.image.licenses=FSL-1.1-ALv2"',
    '-t "$IMAGE:$TAG"',
  ]) {
    assert.ok(build.includes(part), `docker build lacks ${part}`);
  }
});

test('GHCR login passes GITHUB_TOKEN on stdin, before the first push', () => {
  const { steps } = imageJob();
  const login = indexOfRun(steps, 'docker login ghcr.io');
  assert.ok(login >= 0, 'login step missing');
  assert.match(runOf(steps[login]), /\| docker login ghcr\.io .*--password-stdin/);
  assert.equal(steps[login].env.GH_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
  assert.ok(login < indexOfRun(steps, 'docker push'), 'login must come before the push');
});

test('the companion-apk artifact outlives a day, so the image job can be re-run', () => {
  const upload = doc.jobs['companion-apk-build'].steps.find(
    (s) => s.with?.name === 'companion-apk',
  );
  assert.ok(upload, 'companion-apk upload step missing');
  assert.equal(upload.with['retention-days'], 7);
});

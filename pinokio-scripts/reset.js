// Castwright — Pinokio reset. Remove derived runtime (venv, node_modules, dist),
// then reinstall from scratch. Does NOT touch server/.env or workspace/ (user data).
// Native `fs.rm` is the idiomatic, cross-platform reset primitive. script.start uri
// is sibling-relative to this script's dir (pinokio-scripts/), so 'install.js'.
// The guard runs before anything is changed (#6562): a computer setup would refuse
// keeps its runtime and stays marked as installed. See lib/reset-guard.js.
// After it the install marker goes, then the "started" file is written (#6538), so a
// Reset run from a release that includes this change never reads as installed when it
// stops half-way, even on a pre-marker install.
//
// This script lives in pinokio-scripts/, one level below the app root — every fs.rm
// `path` is resolved relative to THIS script's own directory (per Pinokio's
// "distributed file URI" rule), so each target needs a `../` prefix to reach
// the app root instead of pinokio-scripts/ (see install.js's header comment). The
// script.start uri is unaffected — sibling-relative resolution is correct as-is.
module.exports = {
  run: [
    // `path: '..'` runs it from the app root, like every shell step (see update.js).
    {
      method: 'shell.run',
      params: {
        path: '..',
        conda: { path: 'env', python: '3.12' },
        message: 'node pinokio-scripts/lib/reset-guard.js',
      },
    },
    { method: 'fs.rm', params: { path: '../.castwright-installed' } },
    {
      method: 'fs.write',
      params: { path: '../.castwright-install-started', text: 'an install or reset has begun\n' },
    },
    { method: 'fs.rm', params: { path: '../server/tts-sidecar/.venv' } },
    { method: 'fs.rm', params: { path: '../node_modules' } },
    { method: 'fs.rm', params: { path: '../server/node_modules' } },
    { method: 'fs.rm', params: { path: '../dist' } },
    { method: 'fs.rm', params: { path: '../server/dist' } },
    { method: 'script.start', params: { uri: 'install.js' } },
  ],
};

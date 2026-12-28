// The files that tell a user how to set the voice engine up (#6602). Shared by the
// text check and the test that each of them selects test:hooks.
export const MANUAL_SETUP_FILES = [
  'INSTALL.md',
  'docs/wiki/Installing-Castwright.md',
  'docs/wiki/Troubleshooting.md',
  'server/tts-sidecar/README.md',
  'server/tts-sidecar/start.ps1',
  'server/tts-sidecar/start.sh',
  // The three engine installers print this one.
  'server/tts-sidecar/scripts/venv-hint.mjs',
  // The developer test runners build the same .venv the app uses.
  'server/tts-sidecar/run-tests.ps1',
  'server/tts-sidecar/run-golden-tests.ps1',
  'scripts/run-sidecar-tests.mjs',
  'server/src/tts/venv-bootstrap.ts',
  'src/components/venv-bootstrap.tsx',
];

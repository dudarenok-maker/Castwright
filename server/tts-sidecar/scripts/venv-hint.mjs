// venv-hint.mjs -- what an engine installer prints when the sidecar venv has no
// python. Shared by install-coqui / install-qwen3 / install-whisper.

/* The advice lines printed under the FAIL line when the venv python is absent.
   With SIDECAR_VENV_DIR set the venv lives outside the release folder and a
   hand-built .venv would be ignored, so the advice is the launcher's. */
export function venvMissingHint(env = process.env) {
  if (env.SIDECAR_VENV_DIR) {
    return [
      'This install keeps its voice-engine venv at the path above (SIDECAR_VENV_DIR).',
      'Reinstall or repair from the launcher, then re-run.',
    ];
  }
  const win = process.platform === 'win32';
  return [
    'Set it up from the Castwright folder, then re-run:',
    win
      ? '  node server\\tts-sidecar\\scripts\\bootstrap-venv.mjs py -3.12'
      : '  node server/tts-sidecar/scripts/bootstrap-venv.mjs python3.12',
    win
      ? 'For the CPU only, first run: $env:ACCELERATOR = "cpu"'
      : 'For the CPU only, put ACCELERATOR=cpu in front of the command.',
    'If server/tts-sidecar/.venv already exists, delete it first.',
  ];
}

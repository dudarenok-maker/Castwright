// venv-hint.mjs -- what an engine installer prints when the sidecar venv has no
// python. Shared by install-coqui / install-qwen3 / install-whisper.

/* The advice lines printed under the FAIL line when the venv python is absent.
   With SIDECAR_VENV_DIR set the venv lives outside the release folder and a
   hand-built .venv would be ignored, so the advice is the in-app setup. */
export function venvMissingHint(env = process.env, platform = process.platform) {
  if (env.SIDECAR_VENV_DIR) {
    return [
      'This install keeps its voice-engine venv at the path above (SIDECAR_VENV_DIR).',
      'Start Castwright, open Admin, then Open Model Manager, and press',
      'Set up the voice engine runtime (or Rebuild the runtime, if that is the button shown).',
      'Then re-run.',
    ];
  }
  const win = platform === 'win32';
  return [
    'Set it up from the Castwright folder, then re-run:',
    win
      ? '  node server\\tts-sidecar\\scripts\\bootstrap-venv.mjs py -3.12'
      : '  node server/tts-sidecar/scripts/bootstrap-venv.mjs python3.12',
    win
      ? 'For the CPU only, first run: $env:ACCELERATOR = "cpu"'
      : 'For the CPU only, put ACCELERATOR=cpu in front of the command.',
    ...(platform === 'linux'
      ? ['NVIDIA card but no lspci, or WSL: put ACCELERATOR=nvidia in front of the command.']
      : []),
    'If server/tts-sidecar/.venv already exists, delete it first.',
  ];
}

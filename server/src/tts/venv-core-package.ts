/* fs-21 wave 4 — a pip install interrupted after `python -m venv` succeeds
   leaves python present but packages incomplete. The check lives beside
   runtimeState() (#433), which also needs it. */
export { venvCorePackageInstalled } from '../diagnostics/venv.js';

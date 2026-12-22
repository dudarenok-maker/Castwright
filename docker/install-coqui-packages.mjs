// Image build only: install Coqui's Python packages without its 1.8 GB weights,
// using the same steps and check as the Model Manager's installer.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  COQUI_VERIFY_CODE,
  coquiPipInstallSteps,
  findVenvPython,
} from '../server/tts-sidecar/scripts/install-coqui.mjs';
import { writeSanitizedConstraintsFile } from '../server/tts-sidecar/scripts/pip-constraints.mjs';

const python = findVenvPython();
const constraints = writeSanitizedConstraintsFile(
  join('server', 'tts-sidecar', 'requirements', 'base.txt'),
);
const commands = [
  ...coquiPipInstallSteps(constraints).map((s) => s.args),
  ['-c', COQUI_VERIFY_CODE],
];
for (const args of commands) {
  const { status } = spawnSync(python, args, {
    cwd: 'server/tts-sidecar',
    stdio: 'inherit',
    env: { ...process.env, COQUI_TOS_AGREED: '1' },
  });
  if (status !== 0) process.exit(1);
}

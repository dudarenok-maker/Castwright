/* #6319 — Whisper on the graphics card needs one library that is not part of the
   runtime (whisper-gpu-library.ts). When the setting asks for the card, the
   server installs it without a click, after boot and after a runtime job, and
   says where Whisper stands meanwhile. */

import { setAfterRuntimeInstalled } from './venv-bootstrap.js';
import { getWhisperInstall } from './whisper-install-bootstrap.js';
import { whisperWantsGpu } from './whisper-gpu-library.js';

export interface WhisperGpuNotice {
  status: 'missing' | 'installing' | 'installed' | 'failed' | 'not-working';
  message: string;
}

/** Start the library install when it is wanted and missing. Never rejects, and
    does not wait for the install. */
export async function ensureWhisperGpuLibrary(
  deps: { isShuttingDown?: () => boolean } = {},
): Promise<void> {
  try {
    const install = getWhisperInstall();
    if (!install || !whisperWantsGpu()) return;
    const { state, gpuLibrary } = await install.detect();
    if (deps.isShuttingDown?.() || state !== 'ready' || gpuLibrary !== 'missing') return;
    install.startGpuLibrary();
  } catch (err) {
    console.warn('[whisper-install] the graphics card library was not started', err);
  }
}

/** For server start: run `boot` (called at once), then look for the library,
    whether or not boot started an engine. Every later runtime job does the same. */
export async function ensureWhisperGpuLibraryAfterBoot(
  boot: () => Promise<unknown>,
  isShuttingDown: () => boolean = () => false,
): Promise<void> {
  const ensure = (): void => void ensureWhisperGpuLibrary({ isShuttingDown });
  setAfterRuntimeInstalled(ensure);
  try {
    await boot();
  } finally {
    ensure();
  }
}

/** What to say about the library, or null. `asrGpuReady` is the voice engine's
    own answer: true when Whisper can use the card (it may have found a CUDA 12
    toolkit), null when it cannot say. Never rejects. */
export async function getWhisperGpuNotice(health: {
  asrGpuReady?: boolean | null;
}): Promise<WhisperGpuNotice | null> {
  try {
    const install = getWhisperInstall();
    if (!install || !whisperWantsGpu()) return null;
    const onCard = health.asrGpuReady === true;
    const step = install.getActiveJob()?.libraryStep ?? null;
    if (step === 'running') {
      return {
        status: 'installing',
        message:
          'Downloading what Whisper needs to run on the graphics card (about 600 MB).' +
          (onCard ? '' : ' Until it is done, Whisper runs on the CPU.'),
      };
    }
    const { state, gpuLibrary } = await install.detect();
    if (step === 'failed' && gpuLibrary === 'missing') {
      return {
        status: 'failed',
        message:
          (onCard
            ? 'The graphics card library for Whisper could not be installed.'
            : 'Whisper runs on the CPU, because its graphics card library could not be installed.') +
          ' Check your internet connection and free disk space, then try again.',
      };
    }
    if (gpuLibrary === 'missing' && state === 'ready' && !onCard) {
      return {
        status: 'missing',
        message:
          'Whisper is set to run on the graphics card, but it needs one more download (about 600 MB). Until then it runs on the CPU.',
      };
    }
    if (gpuLibrary === 'present' && health.asrGpuReady === false) {
      return {
        status: 'not-working',
        message:
          'Whisper runs on the CPU, because it could not use the graphics card. The server log has the details.',
      };
    }
    if (step === 'done') {
      return { status: 'installed', message: 'Whisper can use the graphics card now.' };
    }
    return null;
  } catch (err) {
    console.warn('[whisper-install] could not read the graphics card library state', err);
    return null;
  }
}

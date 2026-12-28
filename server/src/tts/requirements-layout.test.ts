import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  TORCH_VERSION,
  TORCHAUDIO_VERSION,
  TORCH_CUDA_BUILD,
  TORCH_CUDA_INDEX,
  NVIDIA_CUDA_PACKAGES,
  // @ts-expect-error — standalone install script ships no .d.ts.
} from '../../tts-sidecar/scripts/cuda-packages.mjs';
// @ts-expect-error — standalone install script ships no .d.ts.
import { installRecipe } from '../../tts-sidecar/scripts/accelerator-profile.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); // server/src/tts
const REQ = join(HERE, '..', '..', 'tts-sidecar', 'requirements');
const read = (f: string) => readFileSync(join(REQ, f), 'utf8');
const requirementLines = (text: string) =>
  text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const torchLines = (f: string) => requirementLines(read(f)).filter((l) => /^(torch|torchaudio)==/.test(l));
/* /^qwen-tts\b/ also matches qwen-tts-hf, so absence is checked on parsed names. */
const packageNames = (text: string) =>
  text.split(/\r?\n/).map((l) => l.trim().split(/[=<>!~;[\s]/)[0].toLowerCase().replaceAll('_', '-'));

describe('layered requirements (base + nvidia/cpu/amd overlays)', () => {
  it('every profile overlay -r includes base.txt', () => {
    for (const f of ['nvidia-cuda.txt', 'cpu.txt', 'amd-rocm.txt']) {
      expect(read(f)).toMatch(/^-r base\.txt/m);
    }
  });

  it('base.txt has vendor-neutral deps, no torch/onnxruntime', () => {
    const b = read('base.txt');
    expect(b).toMatch(/fastapi/);
    expect(b).toMatch(/faster-whisper/);
    expect(b).not.toMatch(/onnxruntime/);
    expect(b).not.toMatch(/^torch/m);
  });

  // Re-tier: Qwen is now standard on GPU profiles (nvidia/amd); Coqui is opt-in
  // (removed from the overlay, installed on demand from the Model Manager). Kokoro
  // is PLAIN (no [gpu] extra): onnxruntime-gpu is installed by the nvidia ORT swap
  // (install-ort.mjs), not the overlay — preserving the 2026-06-16 fix.
  it('nvidia overlay: qwen-tts-hf standard, coqui-tts opt-in, pinned torch 2.14.1+cu132 + plain kokoro-onnx', () => {
    const n = read('nvidia-cuda.txt');
    expect(n).not.toMatch(/^coqui-tts/m);   // re-tiered: Coqui is opt-in now
    expect(n).toMatch(/^qwen-tts-hf==0\.1\.1\.post1$/m); // Qwen is standard on GPU profiles
    expect(packageNames(n)).not.toContain('qwen-tts'); // shares its folder with qwen-tts-hf
    // torch/torchaudio MUST stay top-level lines of this overlay (not moved into an `-r` include):
    // older releases' in-app upgrade reads exactly these lines for the CUDA-index pre-install, and
    // the upgrade's load-planner (candidate-planner.ts) refuses the candidate otherwise (#5809).
    // Note that the raw bytes of these files, comments included, feed the upgrade's req-hash.
    expect(torchLines('nvidia-cuda.txt')).toEqual([
      'torch==2.14.1+cu132 ; sys_platform != "darwin"',
      'torchaudio==2.11.1+cu132 ; sys_platform != "darwin"',
      'torch==2.11.0 ; sys_platform == "darwin"',
      'torchaudio==2.11.0 ; sys_platform == "darwin"',
    ]);
    expect(n).toMatch(/^kokoro-onnx\b/m);
    expect(n).not.toMatch(/^kokoro-onnx\[gpu\]/m); // anchored: a requirement line, not the explanatory comment
    expect(n).not.toMatch(/^onnxruntime-gpu/m); // swap-only; never in the shared overlay
  });

  it('requirements.txt shim points at the nvidia-cuda overlay (sole legacy default)', () => {
    const shim = readFileSync(join(REQ, '..', 'requirements.txt'), 'utf8');
    expect(shim).toMatch(/^-r requirements\/nvidia-cuda\.txt/m);
  });

  // #6319: cuda-packages.mjs repeats these versions because no script may read a
  // requirements file when an older updater calls it.
  it('cuda-packages.mjs has the versions nvidia-cuda.txt pins', () => {
    const nonMac = torchLines('nvidia-cuda.txt')
      .filter((l) => l.includes('!= "darwin"'))
      .map((l) => l.split(';')[0].trim());
    expect(nonMac).toEqual([
      `torch==${TORCH_VERSION}+${TORCH_CUDA_BUILD}`,
      `torchaudio==${TORCHAUDIO_VERSION}+${TORCH_CUDA_BUILD}`,
    ]);
    expect(installRecipe('nvidia', 'linux').torchPreinstall.wheels).toEqual([
      ...nonMac,
      ...NVIDIA_CUDA_PACKAGES,
      '--index-url',
      TORCH_CUDA_INDEX,
    ]);
  });

  it('manual.txt adds the cu132 index to the nvidia overlay; the two files old updaters read have none', () => {
    expect(requirementLines(read('manual.txt'))).toEqual([
      `--extra-index-url ${TORCH_CUDA_INDEX}`,
      '-r nvidia-cuda.txt',
    ]);
    for (const f of ['nvidia-cuda.txt', join('..', 'requirements.txt')]) {
      expect(requirementLines(read(f)).filter((l) => l.includes('index-url'))).toEqual([]);
    }
  });

  // #6602 — a runtime pip-installed by hand has no stamp and no onnxruntime-gpu,
  // so Kokoro ran on the CPU. Whatever a user reads names the setup script.
  it.each([
    'server/src/tts/venv-bootstrap.ts',
    'server/tts-sidecar/scripts/install-coqui.mjs',
    'server/tts-sidecar/scripts/install-qwen3.mjs',
    'server/tts-sidecar/scripts/install-whisper.mjs',
    'server/tts-sidecar/start.ps1',
    'server/tts-sidecar/start.sh',
    'src/components/venv-bootstrap.tsx',
    'INSTALL.md',
    'docs/wiki/Installing-Castwright.md',
    'docs/wiki/Troubleshooting.md',
    'server/tts-sidecar/README.md',
  ])('%s sets the runtime up with bootstrap-venv.mjs, not a hand-made venv', (file) => {
    const source = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
    expect(source).toMatch(/scripts[\\/]+bootstrap-venv\.mjs/);
    expect(source).toContain('ACCELERATOR');
    expect(source).not.toMatch(/-m venv \.venv|requirements[\\/]+manual\.txt/);
  });

  // The developer test harness still builds its venv by hand, and says what a
  // machine without the card uses.
  it.each([
    'server/tts-sidecar/run-tests.ps1',
    'server/tts-sidecar/run-golden-tests.ps1',
    'scripts/run-sidecar-tests.mjs',
  ])('%s names cpu.txt beside the manual.txt command', (file) => {
    const source = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
    expect(source).toContain('Without an NVIDIA card, use requirements/cpu.txt instead.');
  });

  it('base.txt caps CTranslate2 below 5: Whisper on the GPU depends on its cuBLAS 12', () => {
    expect(requirementLines(read('base.txt'))).toContain('ctranslate2<5');
  });

  // Re-tier: cpu overlay drops Coqui (opt-in); Qwen is GPU-only standard so it is
  // absent here too. Kokoro + torch remain; plain kokoro-onnx + explicit onnxruntime
  // (no [gpu] extra), no [codec].
  it('cpu overlay: coqui-tts opt-in (absent), qwen-tts-hf GPU-only (absent), pinned torch 2.14.1 + plain kokoro-onnx', () => {
    const c = read('cpu.txt');
    expect(c).not.toMatch(/^coqui-tts/m);   // opt-in
    expect(packageNames(c)).not.toContain('qwen-tts'); // Qwen is GPU-only standard
    expect(packageNames(c)).not.toContain('qwen-tts-hf');
    expect(c).not.toMatch(/^kokoro-onnx\[gpu\]/m);
    expect(c).toMatch(/^kokoro-onnx/m);
    expect(c).toMatch(/^onnxruntime\b/m);
    expect(torchLines('cpu.txt')).toEqual([
      'torch==2.14.1 ; sys_platform != "darwin"',
      'torchaudio==2.11.1 ; sys_platform != "darwin"',
      'torch==2.11.0 ; sys_platform == "darwin"',
      'torchaudio==2.11.0 ; sys_platform == "darwin"',
    ]);
  });

  // Re-tier: amd overlay drops Coqui (opt-in) and adds qwen-tts-hf (standard on GPU
  // profiles). torch (ROCm wheel) is pre-installed separately; plain kokoro-onnx,
  // no [codec], no torch pin.
  it('amd overlay: qwen-tts-hf standard, coqui-tts opt-in (absent), plain kokoro-onnx, NO torch pin / [gpu]', () => {
    const a = read('amd-rocm.txt');
    expect(a).not.toMatch(/^coqui-tts/m);
    expect(a).toMatch(/^qwen-tts-hf==0\.1\.1\.post1$/m);
    expect(packageNames(a)).not.toContain('qwen-tts');
    expect(a).not.toMatch(/^kokoro-onnx\[gpu\]/m);
    expect(a).toMatch(/^kokoro-onnx/m);
    expect(a).not.toMatch(/^torch==/m); // torch is the ROCm wheel, pre-installed
  });
});

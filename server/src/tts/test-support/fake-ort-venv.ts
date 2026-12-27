/* A fake venv on disk, holding only the files the ONNX Runtime checks read (#6170). */

import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const NVIDIA_DISTS = [
  'nvidia_cudnn_cu13',
  'nvidia_cublas',
  'nvidia_cufft',
  'nvidia_cuda_runtime',
  'nvidia_cuda_nvrtc',
  'nvidia_nvjitlink',
];

function addDist(sitePackages: string, name: string, version: string): void {
  const dir = join(sitePackages, `${name}-${version}.dist-info`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'METADATA'), `Metadata-Version: 2.1\nVersion: ${version}\n`);
  writeFileSync(join(dir, 'INSTALLER'), 'pip\n');
}

/** `owner`: which build's files are in `onnxruntime/`. 'gutted' keeps only the
 *  CUDA provider DLL; 'empty' has no `onnxruntime/` at all. */
export function fakeOrtVenv({
  owner = 'gpu',
  plainDist = false,
  nvidia = NVIDIA_DISTS,
}: {
  owner?: 'gpu' | 'plain' | 'gutted' | 'empty';
  plainDist?: boolean;
  nvidia?: string[];
} = {}): string {
  const venv = mkdtempSync(join(tmpdir(), 'ort-venv-'));
  const sp = join(venv, 'Lib', 'site-packages');
  mkdirSync(sp, { recursive: true });
  if (owner === 'empty') return venv;
  const capi = join(sp, 'onnxruntime', 'capi');
  mkdirSync(capi, { recursive: true });
  if (owner === 'gutted') {
    writeFileSync(join(capi, 'onnxruntime_providers_cuda.dll'), '');
    return venv;
  }
  writeFileSync(join(sp, 'onnxruntime', '__init__.py'), '');
  writeFileSync(join(capi, 'onnxruntime_pybind11_state.pyd'), '');
  const pkg = owner === 'gpu' ? 'onnxruntime-gpu' : 'onnxruntime';
  writeFileSync(join(capi, 'build_and_package_info.py'), `package_name = '${pkg}'\n`);
  if (owner === 'gpu') {
    addDist(sp, 'onnxruntime_gpu', '1.32.0');
    for (const name of nvidia) addDist(sp, name, '1.0.0');
  }
  if (owner === 'plain' || plainDist) addDist(sp, 'onnxruntime', '1.32.0');
  return venv;
}

/** A torch dist-info in `sitePackages`, such as version '2.11.0+cu128'. */
export function addTorch(sitePackages: string, version: string): void {
  addDist(sitePackages, 'torch', version);
}

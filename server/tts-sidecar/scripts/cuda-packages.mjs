// cuda-packages.mjs — the versions an NVIDIA install pre-installs together (#6319).
// PyTorch and the NVIDIA libraries must change together, and these have to equal
// what torch was built with. They live here, not in the requirements files,
// because no script may read those when an older updater calls it; a test keeps
// this file equal to requirements/nvidia-cuda.txt.
// No imports: part of the frozen cross-release import graph (see accelerator-profile.mjs).

export const TORCH_VERSION = '2.14.1';
export const TORCHAUDIO_VERSION = '2.11.1';
export const TORCH_CUDA_BUILD = 'cu132';
export const TORCH_CUDA_INDEX = 'https://download.pytorch.org/whl/cu132';

/** cuDNN first. All six are exact pins: they are what torch 2.14.1+cu132 uses.
 *  cuDNN must EQUAL the version torch was built with: with another one Kokoro's
 *  first line fails with CUDNN_STATUS_SUBLIBRARY_VERSION_MISMATCH and ONNX
 *  Runtime moves it to the CPU. On a torch bump read the versions from the Linux
 *  +cu132 wheel: cuDNN from its `Requires-Dist`, the others from the
 *  `cuda-toolkit` version it names. */
export const NVIDIA_CUDA_PACKAGES = [
  'nvidia-cudnn-cu13==9.24.0.43',
  'nvidia-cublas==13.4.1.3',
  'nvidia-cufft==12.2.0.57',
  'nvidia-cuda-runtime==13.2.86',
  'nvidia-cuda-nvrtc==13.2.86',
  'nvidia-nvjitlink==13.2.86',
];

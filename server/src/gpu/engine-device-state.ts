/* Last-known per-engine (kokoro/coqui/qwen) runtime device, mirroring
   vram-state.ts's cache shape. Populated from the sidecar's side-14 `devices`
   map (server/src/routes/sidecar-health.ts) every REACHABLE health poll — an
   unreachable poll must not downgrade a known-good reading, so `undefined` is
   a no-op and only `null` (an old sidecar, or a malformed body) resets to
   'unknown'. Consumed synchronously by engine-device.ts's engineDeviceIsGpu()
   so the GPU semaphore and the pre-load eviction guard both read the same
   ground truth. */

import { TRACKED_ENGINES, type TrackedEngine } from './tracked-engines.js';

export type EngineDeviceFamily = 'cuda' | 'rocm' | 'directml' | 'mps' | 'cpu' | 'unknown';

/** #2013 — the wire-level device family names + map, defined HERE rather than
    in `routes/sidecar-health.ts` (which used to own them and export them back
    to this module) so that `server/src/gpu/` never imports from a route
    module, not even `import type` — CLAUDE.md "Conventions worth preserving"
    is explicit that a type-only import still closes the cycle. Rebuilding it
    is a straight relocation: `routes/sidecar-health.ts` now imports these
    from here instead (routes/ -> gpu/ is the allowed direction), and re-
    exports them under the same names so `routes/info.ts` (the other
    consumer) needed no change. */
export type SidecarDeviceFamily = 'cuda' | 'rocm' | 'directml' | 'mps' | 'cpu';
export type SidecarDeviceMap = Record<TrackedEngine, SidecarDeviceFamily | null>;

/** #6340 — the word that starts a human GPU line. ROCm torch answers through
    the `torch.cuda` API, so only the devices map tells an AMD card apart. With every engine off
    the card the map can't name the vendor, so the line says 'GPU'; an old
    sidecar without a map keeps 'cuda'. */
export function gpuLineLabel(
  devices: SidecarDeviceMap | null | undefined,
): 'cuda' | 'rocm' | 'GPU' {
  if (!devices) return 'cuda';
  const families = Object.values(devices);
  if (families.includes('rocm')) return 'rocm';
  return families.includes('cuda') ? 'cuda' : 'GPU';
}

function emptyState(): Record<TrackedEngine, EngineDeviceFamily> {
  return { kokoro: 'unknown', coqui: 'unknown', qwen: 'unknown' };
}

let lastKnown: Record<TrackedEngine, EngineDeviceFamily> = emptyState();

function isTrackedEngine(engine: string): engine is TrackedEngine {
  return (TRACKED_ENGINES as readonly string[]).includes(engine);
}

/** Update from a health poll. `undefined` = unreachable poll (no-op, keeps
    prior state). `null` = reachable but no usable devices map (old sidecar,
    or a body `normaliseDevices` rejected) — resets every engine to
    'unknown', never silently invents a family. A concrete map's per-engine
    `null` slot (a family `normaliseDevices` couldn't recognize) also maps to
    'unknown'. */
export function setLastKnownEngineDevices(devices: SidecarDeviceMap | null | undefined): void {
  if (devices === undefined) return;
  if (devices === null) {
    lastKnown = emptyState();
    return;
  }
  const next = emptyState();
  for (const engine of TRACKED_ENGINES) {
    next[engine] = devices[engine] ?? 'unknown';
  }
  lastKnown = next;
}

/** Synchronous read. Any engine outside {kokoro, coqui, qwen} (e.g. the
    cloud-only 'gemini') always reads back 'unknown' — matches
    engineDeviceIsGpu's existing "no registered device knob" convention. */
export function getLastKnownEngineDevice(engine: string): EngineDeviceFamily {
  return isTrackedEngine(engine) ? lastKnown[engine] : 'unknown';
}

export function _resetEngineDevicesForTests(): void {
  lastKnown = emptyState();
}

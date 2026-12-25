#!/usr/bin/env node
/* Generate HTTPS certs for LAN access (mobile + tablet support, plan 81).

   Why this exists: mobile browsers — iOS Safari especially — flag every
   http://192.168.x.x URL as "Not Secure" and gate clipboard / file-picker
   / service-worker / mic / camera APIs behind secure contexts. mkcert is
   the canonical "my own LAN, my own devices" pattern: one-time root CA
   on the dev box, one-time per-device install of the public-half root,
   then every LAN HTTPS URL is trusted with no warning.

   This script:
     1. Probes for the `mkcert` CLI. Missing → prints per-OS install steps
        and exits 1.
     2. Runs `mkcert -install` (idempotent — adds the root CA to the OS
        trust store if not already there).
     3. Enumerates LAN IPv4 addresses (same logic as enumerateLanUrls).
     4. Calls `mkcert -cert-file .run/certs/lan-cert.pem
        -key-file .run/certs/lan-key.pem localhost 127.0.0.1 <lan ip 1>
        <lan ip 2> ...` to produce a single cert that covers loopback +
        every LAN interface.

   The output cert is read by:
     - `vite.config.ts` (via vite-plugin-mkcert when VITE_HTTPS=1 —
        independent code path, the plugin manages its own certs).
     - `server/src/index.ts` (when LAN_HTTPS=1 — reads these cert files
        directly to feed https.createServer).

   Cross-platform: Windows / macOS / Linux. */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { networkInterfaces, platform } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectlyInvoked } from './lib/is-main-module.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
/* Write certs where the SERVER reads them: it uses resolveRunDir(repoRoot), which
   honours APP_RUN_DIR so a versioned-dir install (fs-1) parks .run in a shared
   sibling OUTSIDE releases/vX.Y.Z/. Mirror that here or a versioned install would
   generate certs the server never finds (they'd land in the release dir's .run). */
const runDir = process.env.APP_RUN_DIR ? resolve(process.env.APP_RUN_DIR) : resolve(repoRoot, '.run');
const certDir = resolve(runDir, 'certs');
const certFile = resolve(certDir, 'lan-cert.pem');
const keyFile = resolve(certDir, 'lan-key.pem');

function info(msg) {
  process.stdout.write(`[setup-lan-certs] ${msg}\n`);
}
function warn(msg, silent) {
  if (!silent) process.stderr.write(`[setup-lan-certs] [FAIL] ${msg}\n`);
}

function tryMkcertVersion() {
  try {
    return execFileSync('mkcert', ['-version'], {
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

function mkcertInstallInstructions() {
  switch (platform()) {
    case 'win32':
      return [
        '  Option A (scoop):  scoop bucket add extras && scoop install mkcert',
        '  Option B (choco):  choco install mkcert',
        '  Option C (winget): winget install FiloSottile.mkcert',
      ].join('\n');
    case 'darwin':
      return '  brew install mkcert nss';
    default:
      return [
        '  Debian/Ubuntu: sudo apt install libnss3-tools && curl -JLO "https://dl.filippo.io/mkcert/latest?for=linux/amd64" && chmod +x mkcert-* && sudo mv mkcert-* /usr/local/bin/mkcert',
        '  Fedora:        sudo dnf install nss-tools mkcert',
        '  Arch:          sudo pacman -S mkcert',
      ].join('\n');
  }
}

export function enumerateLanIps() {
  const ips = [];
  const ifaces = networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const iface of list) {
      if (iface.internal) continue;
      if (iface.family !== 'IPv4') continue;
      if (iface.address.startsWith('169.254.')) continue;
      ips.push(iface.address);
    }
  }
  return ips;
}

/** The mkcert SAN list: localhost + loopback + the friendly hostnames
    (castwright.local / castwright.dev.local) + every detected LAN IPv4.
    An unused SAN is inert (unlike an mDNS answer, where returning every
    interface actively misdirects a client — see scripts/mdns-responder.mjs's
    primaryLanIp(), which deliberately does NOT reuse enumerateLanIps() for
    that reason). Extracted as a pure function so the hosts list is
    unit-testable without invoking the real mkcert binary. */
export function buildCertHosts(ips) {
  return ['localhost', '127.0.0.1', 'castwright.local', 'castwright.dev.local', ...ips];
}

/** Generate the LAN mkcert cert/key. NON-FATAL: returns the {certFile, keyFile,
 *  lanIps} descriptor on success, or `null` on any failure (mkcert not on PATH,
 *  `-install` failed, generation failed) so automated callers (prod-boot
 *  auto-provision, install scripts) degrade gracefully to HTTP instead of
 *  crashing. Set `silent` to suppress the guidance/FAIL output. */
export async function setupLanCerts({ silent = false } = {}) {
  const log = silent ? () => {} : info;
  const version = tryMkcertVersion();
  if (!version) {
    if (!silent) {
      process.stderr.write('\n[setup-lan-certs] mkcert is not on PATH.\n\n');
      process.stderr.write('Install it once with one of:\n');
      process.stderr.write(`${mkcertInstallInstructions()}\n\n`);
      process.stderr.write('Then re-run this script (or restart the app).\n');
    }
    return null;
  }
  log(`mkcert detected: ${version}`);

  try {
    execFileSync('mkcert', ['-install'], {
      stdio: silent ? 'ignore' : 'inherit',
      timeout: 30_000,
      windowsHide: true,
    });
  } catch (err) {
    warn(`mkcert -install failed: ${err?.message ?? err}`, silent);
    return null;
  }

  let ips;
  try {
    mkdirSync(certDir, { recursive: true });
    ips = enumerateLanIps();
  } catch (err) {
    warn(`cannot make the certificate folder or list this machine's addresses: ${err?.message ?? err}`, silent);
    return null;
  }

  const hosts = buildCertHosts(ips);
  log(`generating cert for hosts: ${hosts.join(', ')}`);

  try {
    execFileSync('mkcert', ['-cert-file', certFile, '-key-file', keyFile, ...hosts], {
      stdio: silent ? 'ignore' : 'inherit',
      timeout: 30_000,
      windowsHide: true,
    });
  } catch (err) {
    warn(`mkcert cert generation failed: ${err?.message ?? err}`, silent);
    return null;
  }

  if (!existsSync(certFile) || !existsSync(keyFile)) {
    warn(`mkcert reported success but cert files are missing at ${certDir}`, silent);
    return null;
  }
  log(`cert: ${certFile}`);
  log(`key:  ${keyFile}`);
  return { certFile, keyFile, lanIps: ips };
}

// CLI entrypoint. Exits NON-ZERO on failure by default so callers that infer
// success from the exit code (server/src/routes/lan-cert.ts's regenerate route,
// which spawns this script) keep working. Pass --best-effort for install flows
// (Pinokio install.js) where a missing mkcert must NOT abort the install — there
// it exits 0 and the server simply falls back to loopback HTTP. See
// scripts/lib/is-main-module.mjs — replaces the naive `file://${argv[1]}`
// form (always false on Windows) and the basename fallback with the
// shared, junction-safe check (#2291).
if (isDirectlyInvoked(import.meta.url)) {
  const bestEffort = process.argv.includes('--best-effort');
  const result = await setupLanCerts();
  if (!result && !bestEffort) process.exit(1);
}

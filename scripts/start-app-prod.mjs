#!/usr/bin/env node
// Production launcher: starts the Node server with NODE_ENV=production so it
// serves the built frontend (dist/) at :8080. The TTS sidecar is spawned by
// the server itself (plan 43, gated on autoStartSidecar). Cross-platform —
// runs on Windows, macOS, Linux. Logs to logs/server.log + .err.log, PID at
// .run/server.pid (forward slashes — Node's fs handles both).
//
// LAN mode (companion app, plan 188): when server/.env has LAN_HTTPS=1 (or
// `npm run start:lan` injects it via cross-env), the server flips to HTTPS on
// :8443 bound to 0.0.0.0 (see server/src/index.ts + bind-host.ts). The
// launcher must therefore health-check the SAME port/protocol the server will
// actually bind, or it false-FAILs waiting on :8080 while the server is up on
// :8443. resolveLaunchTarget() mirrors the server's selection so the two agree.

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectlyInvoked } from './lib/is-main-module.mjs';
import { enforceNodeRuntime } from './lib/node-runtime-guard.mjs';
import { REPORT_EXCLUSION_FLAGS, withReportExclusionNodeOptions } from './lib/report-exclusion.mjs';
import { pidIsAlive } from './lib/pid-alive.mjs';
import { pruneDeadServerOwners, readServerOwner } from './lib/server-owner.mjs';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const serverDir = resolve(repoRoot, 'server');
/* runDir / logDir default to repoRoot but honour APP_RUN_DIR / APP_LOG_DIR so a
   versioned-dir install (fs-1) parks server.pid + logs in a shared sibling
   OUTSIDE releases/vX.Y.Z/ — the restarter waits on this server.pid across the
   swap, so it must NOT live inside the dir being replaced. Mirror of the
   resolveRunDir/resolveLogDir helper in server/src/app-dirs.ts (this script is
   plain ESM and can't import the compiled server module). */
const runDir = process.env.APP_RUN_DIR ? resolve(process.env.APP_RUN_DIR) : resolve(repoRoot, '.run');
const logDir = process.env.APP_LOG_DIR ? resolve(process.env.APP_LOG_DIR) : resolve(repoRoot, 'logs');
const distIndex = resolve(repoRoot, 'dist', 'index.html');
const serverEntry = resolve(serverDir, 'dist', 'index.js');
const pkgVersion = JSON.parse(
  readFileSync(resolve(repoRoot, 'package.json'), 'utf8'),
).version;

/** Env for the server child. APP_LOG_DIR / APP_RUN_DIR are passed as the
 *  launcher's already-resolved absolute dirs: the child runs with cwd=server/,
 *  so a relative value would resolve against server/ there but against the repo
 *  root here, splitting server.log from node-reports/ (#4054). Exported for
 *  unit testing. NODE_OPTIONS also gets the report-exclusion flags, appended:
 *  the EPUB/MOBI parse worker inherits the command-line flags by default
 *  `execArgv` inheritance (an explicit `execArgv` there would undo that), and
 *  a Worker reads NODE_OPTIONS, not the parent's command line, so any other
 *  one stays covered (#4054). */
export function serverChildEnv(baseEnv, { logDir, runDir }) {
  return {
    ...withReportExclusionNodeOptions(baseEnv),
    NODE_ENV: 'production',
    APP_LOG_DIR: logDir,
    APP_RUN_DIR: runDir,
  };
}

/** The one-line Castwright startup banner. Exported for unit testing. */
export function bannerLine(version) {
  return `Castwright v${version} — Any book, performed by a full cast.`;
}

/* Written by vite.config.ts's buildManifestPlugin (`vite build` only) to the
   repo root — deliberately NOT inside dist/, which express.static serves
   verbatim in prod (would leak the git branch + dirty-tree flag beyond what
   the app footer shows). Missing/unparsable (e.g. a build from before this
   file existed) degrades to null rather than throwing. */
function readBuildManifest() {
  const manifestPath = resolve(repoRoot, 'build-manifest.json');
  if (!existsSync(manifestPath)) return null;
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
}

/** Format the build-manifest.json provenance line. Exported for unit testing. */
export function formatBuildManifestLine(manifest) {
  if (!manifest) {
    return '[BUILD] unknown — build-manifest.json missing, run "npm run build" to populate it';
  }
  const sha = manifest.dirty ? `${manifest.sha}*` : manifest.sha;
  const built = manifest.buildTime ? new Date(manifest.buildTime).toLocaleString() : 'unknown time';
  return `[BUILD] ${sha} (${manifest.branch}) — built ${built}`;
}

function printBanner() {
  info(`\n${bannerLine(pkgVersion)}`);
  info(formatBuildManifestLine(readBuildManifest()));
  info('');
}

const HEALTH_TIMEOUT_MS = 60_000;

/* Pure: which port/protocol will the server actually bind? Mirrors
   server/src/index.ts (PORT ?? 8080, LAN_HTTPS_PORT ?? 8443) and
   routes/export-lan.ts isLanHttpsEnabled() (LAN_HTTPS === '1'). Exported so
   scripts/tests/start-app-prod.test.mjs can pin the contract without spawning. */
export function resolveLaunchTarget(env = process.env, certsPresent = true) {
  /* The launcher always spawns the server with NODE_ENV=production, so LAN HTTPS is
     REQUESTED unless explicitly disabled (LAN_HTTPS=0) — mirroring the server's
     isLanHttpsEnabled() production default. It only takes EFFECT when the mkcert
     certs exist; otherwise the server degrades to loopback HTTP (index.ts), so the
     launcher must health-check :8080, not :8443. */
  // Unset → prod default on (the launcher always spawns NODE_ENV=production); an
  // explicit value must be exactly '1' (mirrors the server's isLanHttpsEnabled, so
  // LAN_HTTPS=false disables rather than being read as ON).
  const lanRequested = env.LAN_HTTPS === undefined || env.LAN_HTTPS === '1';
  const lanHttps = lanRequested && certsPresent;
  const httpPort = Number(env.PORT ?? 8080);
  const lanPort = Number(env.LAN_HTTPS_PORT ?? 8443);
  return {
    lanHttps,
    port: lanHttps ? lanPort : httpPort,
    protocol: lanHttps ? 'https' : 'http',
  };
}

/* Best-effort mkcert cert provisioning for the production LAN-HTTPS default. Runs
   on first launch of any install path that uses this launcher; no-op when LAN is
   explicitly disabled or certs already exist. Never throws — a missing mkcert
   degrades to loopback HTTP, it does not block startup. */
async function maybeProvisionLanCerts(certPath, keyPath) {
  // Skip when LAN is not requested — unset means the prod default (provision), but any
  // EXPLICIT value other than '1' (0/false/off) is an opt-out, so don't run mkcert
  // (which would modify the system trust store) for a feature the operator disabled.
  if (process.env.LAN_HTTPS !== undefined && process.env.LAN_HTTPS !== '1') return;
  if (existsSync(certPath) && existsSync(keyPath)) return; // already provisioned
  try {
    const { setupLanCerts } = await import('./setup-lan-certs.mjs');
    const res = await setupLanCerts({ silent: false });
    info(
      res
        ? '[cert] LAN certs provisioned via mkcert — serving HTTPS for phone/tablet access.'
        : '[cert] LAN certs not provisioned (mkcert unavailable) — serving plain HTTP, by default on this computer only. ' +
            'Install mkcert + run "npm run install:cert-mobile" to enable phone/tablet access.',
    );
  } catch (err) {
    info(`[cert] LAN cert provisioning skipped: ${err?.message ?? err}`);
  }
}

/* Load server/.env into process.env so the launcher sees the SAME LAN_HTTPS /
   PORT / LAN_HTTPS_PORT the server will read on boot. The server re-loads it
   itself (cwd-relative process.loadEnvFile), so this is purely to keep the
   launcher's health-check port in sync. A value injected on the CLI (start:lan
   does `cross-env LAN_HTTPS=1`) takes precedence over the file. */
function loadServerEnv() {
  const cliLanHttps = process.env.LAN_HTTPS; // start:lan's cross-env injection, if any
  const envPath = resolve(serverDir, '.env');
  if (existsSync(envPath)) {
    try {
      process.loadEnvFile(envPath);
    } catch {
      /* unreadable/malformed .env — fall back to whatever is already in env */
    }
  }
  if (cliLanHttps !== undefined) process.env.LAN_HTTPS = cliLanHttps;
}

function info(msg) {
  process.stdout.write(`${msg}\n`);
}
function fail(msg) {
  process.stderr.write(`[FAIL] ${msg}\n`);
  process.exit(1);
}

/* Exported for scripts/tests/start-app-prod.test.mjs. */
export function probePort(port) {
  return new Promise((resolveProbe) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    const done = (ok) => {
      sock.destroy();
      resolveProbe(ok);
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    // A process held up past the limit runs this timer before it reads the
    // network, so give a finished connect one more loop turn to count (#6509).
    sock.setTimeout(500, () => setImmediate(done, false));
  });
}

// Inline mirror of server resolveRootCaPath() (the script is plain ESM and can't
// import the compiled server module): env MKCERT_CAROOT -> `mkcert -CAROOT` ->
// per-OS default (honoring LOCALAPPDATA / XDG_DATA_HOME). Returns the rootCA.pem
// path or null when mkcert isn't installed.
function findRootCa() {
  const tryDir = (dir) => (dir && existsSync(join(dir, 'rootCA.pem')) ? join(dir, 'rootCA.pem') : null);
  if (process.env.MKCERT_CAROOT) {
    const p = tryDir(process.env.MKCERT_CAROOT);
    if (p) return p;
  }
  try {
    const out = execFileSync('mkcert', ['-CAROOT'], { encoding: 'utf8', windowsHide: true }).trim();
    const p = tryDir(out);
    if (p) return p;
  } catch {
    /* mkcert absent */
  }
  let def;
  if (process.platform === 'win32')
    def = join(process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local'), 'mkcert');
  else if (process.platform === 'darwin')
    def = join(os.homedir(), 'Library', 'Application Support', 'mkcert');
  else def = join(process.env.XDG_DATA_HOME || join(os.homedir(), '.local', 'share'), 'mkcert');
  return tryDir(def);
}

function getJson(scheme, port, agent) {
  const lib = scheme === 'https' ? https : http;
  return new Promise((resolveP) => {
    const req = lib.get(
      { host: 'localhost', port, path: '/api/health', agent, timeout: 4000, servername: 'localhost' },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            resolveP(JSON.parse(body));
          } catch {
            resolveP(null);
          }
        });
      },
    );
    req.on('error', () => resolveP(null));
    req.on('timeout', () => {
      req.destroy();
      resolveP(null);
    });
  });
}

// Probe /api/health and return the parsed JSON, or null on failure. For the LAN
// HTTPS flow we validate the self-signed cert properly against the mkcert root CA
// (NO TLS bypass); if mkcert isn't installed, fall back to a plain-HTTP loopback
// probe rather than disabling verification.
async function probeServed(port, useHttps) {
  if (!useHttps) return getJson('http', port);
  const ca = findRootCa();
  if (!ca) return getJson('http', port); // mkcert absent -> plain HTTP loopback, never TLS-disable
  const agent = new https.Agent({ ca: readFileSync(ca), rejectUnauthorized: true });
  return getJson('https', port, agent);
}

function realpathWithFallback(p) {
  try {
    return realpathSync(p);
  } catch {
    return p; // path doesn't exist (yet) or isn't resolvable — fall back to the raw string
  }
}

/* Windows filesystems are case-insensitive but case-PRESERVING, so the same
   directory can come back spelled two different ways: this launcher derives
   its own runDir off a realpathed import.meta.url (always canonical drive
   letter), while a server started via Pinokio's `cd server && node
   dist/index.js`, or the manual `node dist/index.js` workaround #3030's own
   body describes, inherits whatever case the invoking shell happened to type.
   A raw string compare would then treat a server's OWN already-running
   instance as foreign and spawn a duplicate onto the same workspace — the
   same class of bug as #2291 (see scripts/lib/is-main-module.mjs), just for
   directory identity instead of module identity. Real path first (also
   collapses a worktree junction to its target), THEN lowercase on win32 —
   exported so tests can inject a stub and pin the behaviour without touching
   the real filesystem. */
export function defaultNormalizePathForCompare(p) {
  const real = realpathWithFallback(p);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/* Whether an /api/health response describes THIS worktree's own server
   instance rather than some other Castwright install (e.g. a sibling
   worktree's server, or a foreign box) that happens to answer on a port we
   probed. Compares runDir, NOT cwd (Castwright#3030 round 2): resolveRunDir
   honours APP_RUN_DIR, which a versioned-dir (fs-1) install sets IDENTICALLY
   across every release version (root `launch.mjs`'s planLaunch) — so an
   in-progress upgrade restart (restart-after-upgrade.mjs launching the NEW
   release while the OLD release's server may still be shutting down) still
   recognizes the old release's server as its own, even though the two
   releases' server/ cwd differ. A bare checkout/worktree has no APP_RUN_DIR
   override, so runDir defaults to <that worktree's own repoRoot>/.run —
   distinct per worktree, which is what lets this launcher tell a sibling
   worktree's own server apart from its own already-running instance.
   Exported for scripts/tests/start-app-prod.test.mjs. */
export function isOwnServerInstance(served, ownRunDir, { normalize = defaultNormalizePathForCompare } = {}) {
  const servedRunDir = served?.configLoad?.runDir;
  if (typeof servedRunDir !== 'string') return false;
  return normalize(servedRunDir) === normalize(ownRunDir);
}

/* Whether a readable /api/health body names a runDir other than ours. A body
   that is missing, or names none, says nothing, so it never overrides a marker.
   It does override one: a dead server's marker can outlive it (Windows kills the
   server without running its release; stop-app.mjs and the next boot prune it,
   but a reused pid keeps it alive in the meantime), so a body that names another
   runDir outvotes it on the target and alternate ports. */
function healthNamesOtherRunDir(served, ownRunDir) {
  return typeof served?.configLoad?.runDir === 'string' && !isOwnServerInstance(served, ownRunDir);
}

/* Is THIS worktree's own server the one serving `port`? Answered from the owner
   marker the server writes for the port it actually bound (#3264,
   lib/server-owner.mjs), with no /api/health request, so it works when the
   server is on HTTPS and findRootCa() comes up empty. Identity comes from the
   marker's LOCATION: it sits in this checkout's own runDir. It counts only if
   the marker parses for this port, its pid is alive AND the port accepts a TCP
   connect. The marker is not always removed: on Windows a stop kills the
   server without running its release, so stop-app.mjs prunes it after the
   kill and the next server boot prunes dead pids' markers. Residual: a leftover
   marker whose pid was reused before either ran, while a foreign process holds
   the same port, reads as ours here. In decideLaunchAction (target and
   alternate ports, and the pre-spawn rebound scan) a readable /api/health
   naming another runDir overrides it. The post-spawn scan instead passes
   `ownerPid`, the pid of the server this launcher just spawned: the marker
   must record exactly that pid, so a stale marker on another port (reused pid,
   foreign listener, answering /api/health or not) can never be taken for the
   child. Exported for scripts/tests/start-app-prod.test.mjs. */
export async function confirmOwnServerFromMarker(
  port,
  runDir,
  {
    probePort: probePortFn = probePort,
    pidIsAlive: pidIsAliveFn = pidIsAlive,
    readServerOwner: readServerOwnerFn = readServerOwner,
    ownerPid = null,
  } = {},
) {
  const owner = readServerOwnerFn(runDir, port);
  if (!owner || !pidIsAliveFn(owner.pid)) return false;
  if (ownerPid !== null && owner.pid !== ownerPid) return false;
  return probePortFn(port);
}

/* Single pass over [startPort, startPort + maxPorts) looking for THIS
   worktree's own server, confirmed by IDENTITY (the owner marker in runDir),
   not merely a socket accepting a connection — a listening socket at a
   candidate port could belong to a completely different process. `deadline`,
   when given, additionally aborts the scan (returning null) before starting a
   new candidate once time is up, so a caller's overall timeout budget can't be
   blown open-ended by a slow multi-candidate pass (Castwright#3030 round 3,
   finding N8). `_lanHttps` is unused since #3264 (no network probe left to
   pick a protocol for); it stays so the signature callers use is unchanged.

   `probeServedFn`, when given, adds /api/health to the candidate check, as
   decideLaunchAction does for the target and alternate ports: a marker that
   confirms still loses to a readable body naming another runDir, and a listening
   port with NO confirming marker is ours only if its body names our runDir (a
   server started before the marker existed). Only the pre-spawn scan passes it;
   waitForOwnServer's post-spawn scan stays marker-only, since the child it just
   spawned always writes a marker, and passes `ownerPid` (that child's pid) so
   only a marker recording it counts. Exported for
   scripts/tests/start-app-prod.test.mjs. */
export async function scanForOwnServer(
  startPort,
  maxPorts,
  lanHttps,
  runDir,
  deadline = Infinity,
  probeServedFn = null,
  ownerPid = null,
) {
  for (let i = 0; i < maxPorts; i += 1) {
    if (Date.now() >= deadline) return null;
    const candidate = startPort + i;
    const marked = await confirmOwnServerFromMarker(candidate, runDir, { ownerPid });
    if (!probeServedFn) {
      if (marked) return candidate;
      continue;
    }
    if (!marked && !(await probePort(candidate))) continue;
    const served = await probeServedFn(candidate, lanHttps).catch(() => null);
    if (marked ? !healthNamesOtherRunDir(served, runDir) : isOwnServerInstance(served, runDir)) return candidate;
  }
  return null;
}

/* Wait for THIS worktree's OWN server to become reachable at `startPort`
   (maxPorts=1, the ordinary case) or somewhere in
   [startPort, startPort + maxPorts) (maxPorts>1, only reachable when a
   rebind is genuinely possible — see main()'s mayHaveRebound).

   The ordinary (maxPorts=1) case deliberately stays a BARE TCP-connect,
   exactly matching this launcher's pre-#3030 behaviour: nothing else could
   plausibly have taken the one port this launcher itself confirmed free a
   moment ago (short of the same vanishingly rare race this file has always
   tolerated), so identity confirmation buys nothing there and only adds a
   dependency this path never needed before. When that dependency was an
   /api/health probe, every ordinary boot went through its TLS-cert resolution
   (findRootCa()) and, on hardware where cert FILES exist but the mkcert CA is
   not independently discoverable, timed out for a server that was actually
   healthy (Castwright#3030 round 3, finding N2).

   Only the maxPorts>1 (rebind-possible) case needs identity confirmation,
   which comes from the owner marker, not a network probe (#3264) —
   there, multiple candidates are plausible and a bare "something is
   listening" can't tell this worktree's own child apart from a different
   process that happens to occupy one of the scanned ports. Per the
   auto-rebind design of record
   (docs/superpowers/specs/2026-07-14-srv60-auto-rebind-port-design.md), "the
   ACTUAL bound port... becomes the single source of truth" every consumer
   must read — not a port a consumer merely asked for or guessed
   (Castwright#3030 round 2, finding F1). Exported for
   scripts/tests/start-app-prod.test.mjs. */
export async function waitForOwnServer({ startPort, maxPorts = 1, timeoutMs, lanHttps, runDir, ownerPid = null }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (maxPorts === 1) {
      if (await probePort(startPort)) return startPort;
    } else {
      const found = await scanForOwnServer(startPort, maxPorts, lanHttps, runDir, deadline, null, ownerPid);
      if (found !== null) return found;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

/* The lines main() prints when this worktree's own server already serves the
   target port. `served` is its /api/health body, or null when none could be
   read, which only costs the missing-server/.env warning. */
function ownServerOnTargetSkip(port, url, served) {
  const lines = [];
  if (served?.configLoad?.envLoaded === false) {
    lines.push(
      `[WARN] server on :${port} is running WITHOUT server/.env ` +
        `(cwd=${served.configLoad.cwd}) — on DEFAULTS. Stop it and relaunch from server/.`,
    );
  }
  lines.push(`[SKIP] server already listening on :${port} — leaving it alone`);
  lines.push(`[READY] ${url}`);
  return { kind: 'skip', messageLines: lines };
}

/* Everything main() must decide BEFORE spawning, extracted so it is
   unit-testable with injected probe functions rather than only reachable by
   spawning the real launcher (Castwright#3030 round 4, finding R5 — this
   file's pre-spawn orchestration had zero automated coverage, which is
   exactly how round 4's finding R1 survived rounds 1-3 unnoticed). Probe
   functions default to the real ones (network, and the owner-marker read);
   tests inject fakes.

   On the target port and the alternate port, "is that our own server?" is
   answered from the owner marker first (confirmOwnServerFromMarker, #3264), so
   a healthy own server that /api/health cannot be read from (HTTPS with mkcert
   unreachable) is still recognised. Without a confirming marker the
   /api/health answer decides, which covers a server started before the marker
   existed. The rebound scan below does the same per candidate.

   Before any of that it prunes the markers of dead processes: a server stopped
   by something that never ran its release (`npm run stop`, a manual kill, a
   crash) leaves one, and a reused pid would make it read as ours.

   Returns one of:
     { kind: 'fail', message }                                   — main() should fail(message)
     { kind: 'skip', messageLines: string[] }                    — main() should print each line, then exit(0)
     { kind: 'proceed', mayHaveRebound, infoMessage: string|null } — main() should proceed to spawn

   The stale-own-instance scan (Castwright#3030 round 3's finding N1, fixed
   properly in round 4's finding R1) runs UNCONDITIONALLY — regardless of
   whether the target port is currently free or foreign-occupied — because a
   stale copy of THIS worktree's own server can be sitting in the rebind
   window from an EARLIER launch even after whatever foreign occupant caused
   that earlier rebind has since gone away: target port genuinely free now,
   but a rebound copy of this worktree's OWN server is still running on
   :port+N from before. Scoping the scan to only the "currently foreign"
   branch (round 3's shape) missed exactly that case — the launcher would
   see the target free and spawn a SECOND copy of its own server against one
   WORKSPACE_DIR, with no cross-process lock
   (server/src/workspace/file-lock.ts's mutex is in-process only). */
export async function decideLaunchAction({
  port,
  altPort,
  lanHttps,
  runDir,
  url,
  probePort: probePortFn = probePort,
  probeServed: probeServedFn = probeServed,
  scanForOwnServer: scanForOwnServerFn = scanForOwnServer,
  confirmOwnServerFromMarker: confirmOwnServerFromMarkerFn = confirmOwnServerFromMarker,
  pruneOwners = pruneDeadServerOwners,
}) {
  pruneOwners(runDir);
  let mayHaveRebound = false;
  let foreignOccupantCwd = null;

  const alreadyUp = await probePortFn(port);
  if (alreadyUp) {
    let served;
    if (await confirmOwnServerFromMarkerFn(port, runDir)) {
      // Best-effort: an unreadable health answer leaves the marker deciding.
      served = await probeServedFn(port, lanHttps).catch(() => null);
      if (!healthNamesOtherRunDir(served, runDir)) return ownServerOnTargetSkip(port, url, served);
    } else {
      served = await probeServedFn(port, lanHttps);
      if (!served) {
        return {
          kind: 'fail',
          message:
            `Port :${port} is occupied by a process that does not answer /api/health — ` +
            `likely a stale or foreign server. Run "npm run stop:prod" and retry.`,
        };
      }
      if (isOwnServerInstance(served, runDir)) return ownServerOnTargetSkip(port, url, served);
    }
    /* A DIFFERENT Castwright install (e.g. a sibling worktree's own server)
       answers on our target port — not a duplicate of this worktree's own
       instance, so don't refuse to start outright. */
    mayHaveRebound = true;
    foreignOccupantCwd = served.configLoad?.cwd ?? 'unknown';
  }

  const stalePort = await scanForOwnServerFn(port + 1, 19, lanHttps, runDir, Date.now() + 5000, probeServedFn);
  if (stalePort !== null) {
    return {
      kind: 'skip',
      messageLines: [
        `[SKIP] this worktree's own server is already listening on :${stalePort} ` +
          `(rebound off :${port}) — leaving it alone. Run "npm run stop:prod" first to relaunch cleanly.`,
      ],
    };
  }

  /* A prior launch of THIS worktree's own server may have bound the OTHER
     port — e.g. it started loopback HTTP :8080 because certs were absent,
     and now certs exist so our target is :8443. Probing only the target
     would miss that running server and spawn a duplicate (two servers, one
     stale pid file). Detect a live instance of THIS worktree's own server on
     the alternate port and leave it alone — a sibling worktree's (or any
     other install's) own server answering there is not a reason to skip. The
     owner marker identifies it (#3264); /api/health is asked only when no
     marker does, as for a server started before the marker existed. */
  if (altPort !== port && (await probePortFn(altPort))) {
    const altHttps = altPort === Number(process.env.LAN_HTTPS_PORT ?? 8443);
    const altIsOwn = (await confirmOwnServerFromMarkerFn(altPort, runDir))
      ? !healthNamesOtherRunDir(await probeServedFn(altPort, altHttps).catch(() => null), runDir)
      : isOwnServerInstance(await probeServedFn(altPort, altHttps), runDir);
    if (altIsOwn) {
      return {
        kind: 'skip',
        messageLines: [
          `[SKIP] a Castwright server is already listening on :${altPort} — leaving it alone. ` +
            `Run "npm run stop:prod" first to relaunch on :${port}.`,
        ],
      };
    }
  }

  return {
    kind: 'proceed',
    mayHaveRebound,
    // Deferred to this final, definitely-proceeding point (rather than printed the
    // moment a foreign occupant was found) so it can never say "starting anyway"
    // right before a later check decides to skip after all (Castwright#3030
    // round 3, finding N7).
    infoMessage: mayHaveRebound
      ? `[INFO] a different Castwright server (cwd=${foreignOccupantCwd}) is already listening on ` +
        `:${port} — not this worktree's own instance. Starting anyway; this worktree's server will ` +
        `bind the next free port.`
      : null,
  };
}

async function main() {
  // #4443 — first, before anything below can open a loopback socket (probePort
  // is the 127.0.0.1 connect that crashes an affected Windows Node). The
  // server's own guard writes to logs/server.err.log, which a launcher user
  // never sees; this one lands on the console and in logs/node-refused.log
  // (the in-app upgrade restarts this launcher with stdio ignored).
  enforceNodeRuntime();
  mkdirSync(runDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  loadServerEnv();
  /* Mirror the server's effective-LAN check (index.ts): certs live at
     <runDir>/certs/lan-{cert,key}.pem (app-dirs.ts resolveLanCertPaths). If LAN is
     requested but they're missing, the server serves loopback HTTP, so health-check
     the port that will actually bind. */
  const certsDir = resolve(runDir, 'certs');
  const certPath = resolve(certsDir, 'lan-cert.pem');
  const keyPath = resolve(certsDir, 'lan-key.pem');
  /* LAN HTTPS is the production default, so auto-provision mkcert certs on first
     launch — this is the UNIVERSAL hook every non-Pinokio prod start goes through
     (native installer, manual `npm run start:prod`, versioned-install restart), so
     phone/tablet listening + pairing work out of the box, not just under Pinokio.
     Best-effort + non-fatal: mkcert missing → setupLanCerts() returns null and the
     server serves loopback HTTP with a one-command fix hint. */
  await maybeProvisionLanCerts(certPath, keyPath);
  const certsPresent = existsSync(certPath) && existsSync(keyPath);
  const { lanHttps, port, protocol } = resolveLaunchTarget(process.env, certsPresent);
  const url = `${protocol}://localhost:${port}/`;

  if (!existsSync(distIndex)) {
    fail(
      `Frontend bundle missing at dist/index.html. Run "npm run build" before "npm run start:prod".`,
    );
  }
  if (!existsSync(serverEntry)) {
    fail(
      `Server bundle missing at server/dist/index.js. Run "npm run build" before "npm run start:prod".`,
    );
  }

  printBanner();

  const altPort = port === Number(process.env.LAN_HTTPS_PORT ?? 8443)
    ? Number(process.env.PORT ?? 8080)
    : Number(process.env.LAN_HTTPS_PORT ?? 8443);

  const decision = await decideLaunchAction({ port, altPort, lanHttps, runDir, url });
  if (decision.kind === 'fail') {
    fail(decision.message);
  }
  if (decision.kind === 'skip') {
    for (const line of decision.messageLines) info(line);
    process.exit(0);
  }
  const { mayHaveRebound, infoMessage } = decision;
  if (infoMessage) info(infoMessage);

  const outLog = openSync(resolve(logDir, 'server.log'), 'a');
  const errLog = openSync(resolve(logDir, 'server.err.log'), 'a');

  /* Spawn the built server directly with the current Node binary instead of going
     through `npm.cmd` — on Node >=20.6 spawning a `.cmd` without `shell: true`
     throws EINVAL on Windows (the CVE-2024-27980 mitigation), which broke
     `npm run start:prod`. Running `node dist/index.js` with cwd=server is simpler
     and ALSO guarantees `process.loadEnvFile('.env')` resolves server/.env
     (it's cwd-relative) — so prod gets the same WORKSPACE_DIR / analyzer / GPU
     tuning the dev server reads. detached + unref so the server outlives this
     launcher and the console window that double-clicked the .bat. */
  const child = spawn(process.execPath, [...REPORT_EXCLUSION_FLAGS, 'dist/index.js'], {
    cwd: serverDir,
    env: serverChildEnv(process.env, { logDir, runDir }),
    stdio: ['ignore', outLog, errLog],
    detached: true,
    windowsHide: true,
  });

  if (typeof child.pid !== 'number') {
    fail('Failed to spawn server process.');
  }

  writeFileSync(resolve(runDir, 'server.pid'), String(child.pid), 'utf8');
  info(
    `[START] server pid=${child.pid} -> logs/server.log ` +
      `(NODE_ENV=production${lanHttps ? ', LAN_HTTPS=1' : ''})`,
  );

  child.unref();

  // Mirrors listenWithAutoRebind's own 20-port window (server/src/crash-logging.ts)
  // ONLY when a rebind is actually possible (mayHaveRebound) — the ordinary
  // case still confirms the single port we asked for, unchanged.
  const boundPort = await waitForOwnServer({
    startPort: port,
    maxPorts: mayHaveRebound ? 20 : 1,
    timeoutMs: HEALTH_TIMEOUT_MS,
    lanHttps,
    runDir,
    // spawn() above runs node directly (no shell/wrapper), so child.pid is the
    // server's process.pid, which is what its owner marker records.
    ownerPid: child.pid,
  });
  if (boundPort === null) {
    fail(
      mayHaveRebound
        ? `This worktree's server did not become reachable on :${port}–:${port + 19} within ` +
            `${HEALTH_TIMEOUT_MS / 1000}s. Tail logs/server.err.log for details.`
        : `Server did not start listening on :${port} within ${HEALTH_TIMEOUT_MS / 1000}s. ` +
            `Tail logs/server.err.log for details.`,
    );
  }

  const boundUrl = `${protocol}://localhost:${boundPort}/`;
  info(`[OK] server on :${boundPort}${lanHttps ? ' (LAN HTTPS)' : ''}`);
  info(`[READY] ${boundUrl}  (stop with "npm run stop:prod")`);
  process.exit(0);
}

// CLI guard — only run main() when invoked directly, not when imported by
// tests. See scripts/lib/is-main-module.mjs — an un-realpathed comparison
// misses when the invocation crosses a symlink/junction (#2291).
const invokedDirectly = isDirectlyInvoked(import.meta.url);
if (invokedDirectly) await main();

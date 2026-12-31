import { defineConfig, loadEnv, type PluginOption } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import mkcert from 'vite-plugin-mkcert';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mockCoverPlugin } from './src/mocks/vite-mock-cover-plugin';

// Plan 124 — build-version footer. Capture version + git provenance ONCE here
// (this callback runs at vite start / per `vite build`) and inject them as
// compile-time constants via `define` below, read by src/lib/build-info.ts.
// Each git call is isolated in its own try/catch so a build from a tarball
// without a `.git` dir degrades to sentinels ('unknown' / 'local') instead of
// throwing. NOTE: on the dev server these are frozen at vite-start — commit
// while `npm run dev` is running and the footer keeps the old SHA until you
// restart Vite (HMR does not re-run this config). `vite build` is always fresh.
function gitOutput(cmd: string): string | null {
  try {
    return execSync(cmd, {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

export function buildInfoRaw() {
  const version = (createRequire(import.meta.url)('./package.json') as { version: string }).version;
  const gitSha = gitOutput('git rev-parse --short HEAD') ?? 'unknown';
  const gitBranch = gitOutput('git rev-parse --abbrev-ref HEAD') ?? 'local';
  const status = gitOutput('git status --porcelain');
  const gitDirty = status === null ? false : status.length > 0;
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const buildTime = `${hh}:${mm}`;
  return { version, gitSha, gitBranch, gitDirty, buildTime, buildTimeIso: now.toISOString() };
}

// #4566: pinned stamp for the e2e build (VITE_PIN_BUILD_STAMP=1 in .env.e2e), so the
// stats visual baselines stop embedding version / SHA / branch / clock time.
export const PINNED_BUILD_INFO: ReturnType<typeof buildInfoRaw> = {
  version: '0.0.0-e2e',
  gitSha: 'e2e0000',
  gitBranch: 'e2e',
  gitDirty: false,
  buildTime: '00:00',
  buildTimeIso: '1970-01-01T00:00:00.000Z',
};

// Exported so src/lib/vite-build-info.test.ts can prove an unpinned build carries
// package.json's version (every e2e run pins, so nothing else exercises that path).
export function selectBuildInfo(env: Record<string, string | undefined>) {
  return env.VITE_PIN_BUILD_STAMP === '1' ? PINNED_BUILD_INFO : buildInfoRaw();
}

function buildInfoConstants(info: ReturnType<typeof buildInfoRaw>) {
  return {
    __APP_VERSION__: JSON.stringify(info.version),
    __GIT_SHA__: JSON.stringify(info.gitSha),
    __GIT_BRANCH__: JSON.stringify(info.gitBranch),
    __GIT_DIRTY__: JSON.stringify(info.gitDirty), // boolean literal true/false
    __BUILD_TIME__: JSON.stringify(info.buildTime),
  };
}

// scripts/start-app-prod.mjs is a plain Node launcher — it can't import the
// compile-time __GIT_SHA__ etc. constants baked into the frontend bundle, so
// it has no way to tell the user which commit/when the build it's serving was
// built from. Write the same provenance to a small JSON file it CAN read.
// Deliberately written to the repo root, NOT dist/ — anything under dist/ is
// served verbatim by express.static (server/src/frontend-static.ts), which
// would turn this into a public GET exposing the git branch name and
// dirty-tree flag beyond what the prod footer intentionally shows (its
// `!opts.dev` branch reduces to `version (sha)` only). `apply: 'build'` skips
// this for `npm run dev` (no build to report on).
function buildManifestPlugin(info: ReturnType<typeof buildInfoRaw>): PluginOption {
  return {
    name: 'castwright-build-manifest',
    apply: 'build',
    closeBundle() {
      writeFileSync(
        resolve(process.cwd(), 'build-manifest.json'),
        `${JSON.stringify(
          {
            version: info.version,
            sha: info.gitSha,
            branch: info.gitBranch,
            dirty: info.gitDirty,
            buildTime: info.buildTimeIso,
          },
          null,
          2,
        )}\n`,
      );
    },
  };
}

// Vite config — replaces the manual <script> tag ordering in index.html.
// Vite resolves ESM imports, transpiles JSX/TSX via SWC, serves HMR.
//
// VITE_PORT / VITE_API_PORT can override the dev-server port and the proxy
// target so multiple worktrees can run `npm run dev` in parallel without
// fighting over :5173. `scripts/wt-new.mjs` writes these into per-worktree
// .env.local files. Stock ports apply when both are unset.
//
// VITE_HTTPS=1 (set by `npm run dev:lan`) flips Vite into HTTPS mode via
// vite-plugin-mkcert, which auto-installs the mkcert binary on first run
// and generates a per-user local CA + per-host certs. Combined with the
// CLI flag `--host 0.0.0.0` (also set by dev:lan), the dev server becomes
// reachable from any device on the LAN at https://<lan-ip>:5173 with no
// browser warning once the device has trusted the mkcert root CA (see
// `npm run install:cert-mobile` for the per-device install flow). Default
// dev path (`npm run dev`) stays HTTP-on-loopback and is unaffected.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const vitePort = Number(env.VITE_PORT ?? 5173);
  // VITE_HTTPS=1 is set by both `npm run dev:lan` and start-app.ps1's LAN path
  // (only when LAN HTTPS is requested -- LAN_HTTPS=1 from server/.env or the
  // shell, or, with LAN_HTTPS unset, NODE_ENV=production -- AND both cert files
  // exist), and is meant to coincide with the Node server running LAN HTTPS —
  // but nothing here enforces it: the server binds HTTPS on LAN_HTTPS_PORT
  // (default 8443) only when LAN HTTPS is requested (LAN_HTTPS=1, or
  // NODE_ENV=production with LAN_HTTPS unset) and certs exist, and a
  // stray VITE_HTTPS in a root env file or the shell flips this too. It is the
  // LAN signal Vite actually receives — LAN_HTTPS lives in server/.env, which
  // loadEnv (root-scoped) never reads — so the proxy target keys off useHttps,
  // not LAN_HTTPS. start-app.ps1 checks the proxy's scheme and port against the
  // server's before reporting READY.
  const useHttps = env.VITE_HTTPS === '1' || process.env.VITE_HTTPS === '1';
  // In LAN HTTPS dev the server binds HTTPS on LAN_HTTPS_PORT (default 8443), so
  // the dev proxy must target https://…:<that port>, not the plain-HTTP :8080
  // default — otherwise every /api + /audio call from the Vite frontend hits a
  // dead port. The 8443 default here only matches an unchanged LAN_HTTPS_PORT:
  // a custom one needs VITE_API_PORT to match (this file never reads server/.env).
  // `secure: false` accepts the local mkcert/LAN cert on the loopback hop.
  // Loopback dev (no VITE_HTTPS) keeps http://…:8080. VITE_API_PORT/PORT still
  // override.
  const apiPort = Number(env.VITE_API_PORT ?? env.PORT ?? (useHttps ? 8443 : 8080));
  const apiTarget = `${useHttps ? 'https' : 'http'}://localhost:${apiPort}`;
  // ops-20: Tailwind v4 runs through its dedicated Vite plugin rather than the
  // `@tailwindcss/postcss` PostCSS pass (which executed inside vite:css). The
  // Vite plugin hooks the pipeline directly, so postcss.config.js is gone.
  const buildInfo = selectBuildInfo(env);
  const plugins: PluginOption[] = [react(), tailwindcss(), buildManifestPlugin(buildInfo)];
  // #5968 — mock mode has no server to hold an uploaded cover; serve it from here.
  if (env.VITE_USE_MOCKS === 'true') plugins.push(mockCoverPlugin());
  // ops (castwright-local-hostnames) — castwright.dev.local joins the
  // plugin's default localhost + detected-IP SAN list (additive — confirmed
  // against the plugin's own README: "Custom hosts, default value is
  // `localhost` + `local ip addrs`").
  if (useHttps) plugins.push(mkcert({ hosts: ['castwright.dev.local'] }));
  return {
    plugins,
    root: '.',
    // Plan 124 — compile-time build-version constants (see buildInfoRaw).
    define: buildInfoConstants(buildInfo),
    server: {
      // Bind to IPv4 loopback by default. Vite 5 defaults to host:'localhost',
      // and on Node 18+ that resolves to ::1 (IPv6) only — Chrome on Windows
      // then burns its Happy-Eyeballs IPv4 timeout before falling back, so
      // the first paint stalls for several seconds. Pinning to 127.0.0.1
      // matches the Node + TTS sidecars (both loopback-only) and removes
      // the stall. `npm run dev:lan` overrides via CLI `--host 0.0.0.0`
      // for LAN access from mobile / tablet devices.
      host: '127.0.0.1',
      port: vitePort,
      open: !useHttps, // skip auto-open in LAN mode — user is on a mobile device
      // ops (castwright-local-hostnames) — Vite 8's DNS-rebinding guard only
      // allows localhost/IP-literal Host headers by default; a bare hostname
      // needs to be listed explicitly. Only set in LAN mode — plain `npm run
      // dev` (loopback-only) is untouched.
      allowedHosts: useHttps ? ['castwright.dev.local'] : undefined,
      proxy: {
        '/api': { target: apiTarget, changeOrigin: true, secure: false },
        '/audio': { target: apiTarget, changeOrigin: true, secure: false },
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: true,
      /* Plan 89 C5 — route code-split via React.lazy in src/routes/index.tsx
         already produces per-view chunks. The manualChunks groups below
         pull big shared vendor libs into their own chunks so lazy view
         chunks stay small and a warm browser cache can keep vendor code
         pinned across navigations. Touching this list? Run
         `npm run build` and inspect `dist/assets/` — the listen / cast /
         manuscript bundles should NOT pull in the manuscript editor's
         transitive deps when they themselves don't import it. */
      rollupOptions: {
        output: {
          /* Plan 89 C5 — collapse the react runtime + everything that
             transitively depends on it into a single `react` chunk so the
             vendor↔react cross-references can't form a circular chunk
             graph. The smaller per-view bundles depend on this chunk
             stably across navigations. `vendor` carries the long tail
             of utility libs that don't reach into the react runtime.

             fe-19 (Vite 8 / Rolldown): the function-form `manualChunks`
             this replaced is deprecated under Rolldown. ops-19: migrated to
             `codeSplitting.groups` — the `advancedChunks` key it briefly used
             is itself now deprecated in favour of `codeSplitting`, which takes
             the same `{ groups }` shape. Groups are first-match-wins in order,
             so the `react` group (matched on the same node_modules paths the
             old predicate used) must precede the `vendor` catch-all. The app
             code falls through both (neither matches a non-node_modules id)
             and keeps Rolldown's default per-entry/lazy chunking. */
          codeSplitting: {
            groups: [
              {
                name: 'react',
                test: /node_modules\/(?:react\/|react-dom\/|react-is|react-router|react-redux|scheduler|use-sync-external-store|@reduxjs\/toolkit|redux\/|redux-thunk|redux-persist|immer\/|reselect|hoist-non-react-statics)/,
              },
              // #6565: index.html preloads `vendor`, so a library that is only
              // ever `await import()`ed stays out of it and gets its own chunk.
              { name: 'vendor', test: /node_modules\/(?!html-to-image\/)/ },
            ],
          },
        },
      },
    },
  };
});

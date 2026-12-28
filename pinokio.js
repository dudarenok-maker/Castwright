// Castwright — Pinokio entry-point. Thin: derives state from Pinokio's runtime
// accessors and delegates ordering to the unit-tested pinokio-scripts/lib/menu.js.
// Accessor shapes below match shipping Pinokio apps (TRELLIS/comfy/facefusion);
// confirmed on-box in the regression plan acceptance matrix.
//
// This file lives at the repo root and MUST be genuine CommonJS: Pinokio's own
// kernel loads app scripts via a plain synchronous `require(filepath)`
// (pinokiocomputer/pinokiod kernel/loader.js `requireJS`), which cannot load
// an ES module. The root package.json is "type": "commonjs" for exactly this
// reason — see docs/features/archive/218-pinokio-installer.md.
const fs = require('node:fs');
const path = require('node:path');
const buildMenu = require('./pinokio-scripts/lib/menu.js');

// MARKER: an Install ran to its last step. STARTED: an Install or Reset by scripts that
// know about the marker has begun. A folder with neither predates both files.
const MARKER = '.castwright-installed';
const STARTED = '.castwright-install-started';

module.exports = {
  version: '7.0',
  title: 'Castwright',
  description: 'Any book, performed by a full cast — effortlessly.',
  icon: 'public/icon-512.png',
  menu: async (kernel, info) => {
    const installing = info.running('pinokio-scripts/install.js');
    const updating = info.running('pinokio-scripts/update.js');
    const resetting = info.running('pinokio-scripts/reset.js');
    const built = info.exists('node_modules') && info.exists('server/.env') && info.exists('dist');
    const marked = info.exists(MARKER);
    const preMarker = !marked && !info.exists(STARTED);
    const installed = built && (marked || preMarker);
    // Migrate a pre-marker install. Never while a script runs: only Install's last step
    // may mark an install that is in progress.
    if (built && preMarker && !installing && !updating && !resetting) {
      try {
        fs.writeFileSync(path.join(__dirname, MARKER), 'installed before the marker existed\n');
      } catch {
        // Read-only folder or file lock: the folder still reads as installed.
      }
    }
    // start.js runs the server in the FOREGROUND under Pinokio with `daemon: true`,
    // so Pinokio tracks it: info.running() is the idiomatic running-check.
    const running = info.running('pinokio-scripts/start.js');
    // info.local is a FUNCTION keyed by the script that set the local, not a
    // property. start.js does local.set({ url }).
    const local = info.local('pinokio-scripts/start.js');
    const url = (local && local.url) || null;
    return buildMenu({ installed, running, url, installing, updating, resetting });
  },
};

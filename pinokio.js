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
const buildMenu = require('./pinokio-scripts/lib/menu.js');

module.exports = {
  version: '7.0',
  title: 'Castwright',
  description: 'Any book, performed by a full cast — effortlessly.',
  icon: 'public/icon-512.png',
  menu: async (kernel, info) => {
    const installed = info.exists('node_modules') && info.exists('server/.env');
    // start.js runs the server in the FOREGROUND under Pinokio with `daemon: true`,
    // so Pinokio tracks it: info.running() is the idiomatic running-check.
    const running = info.running('pinokio-scripts/start.js');
    // info.local is a FUNCTION keyed by the script that set the local, not a
    // property. start.js does local.set({ url }).
    const local = info.local('pinokio-scripts/start.js');
    const url = (local && local.url) || null;
    const installing = info.running('pinokio-scripts/install.js');
    const updating = info.running('pinokio-scripts/update.js');
    const resetting = info.running('pinokio-scripts/reset.js');
    return buildMenu({ installed, running, url, installing, updating, resetting });
  },
};

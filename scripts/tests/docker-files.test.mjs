// Static guards on the Docker files (ops-2, #433, plan 306). No Docker needed.
// The compose files are read line by line, never YAML-parsed: `!reset` breaks
// plain parsers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const lines = (path) => read(path).split(/\r?\n/);
/** Lines with whole-line and trailing `#` comments removed. */
const codeLines = (path) => lines(path).map((l) => l.replace(/(^|\s)#.*$/, ''));

const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.cpu.yml', 'docker-compose.lan.yml'];

/** Dockerfile instructions: comment lines dropped, continued lines joined. */
function instructions() {
  return lines('Dockerfile')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n')
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Every entry under any `ports:` key, in flow (`[...]`) or block (`- x`) form. */
function publishedPorts(path) {
  const code = codeLines(path);
  const unquote = (s) => s.trim().replace(/^([\u0027\u0022])(.*)\1$/, '$2');
  const ports = [];
  code.forEach((line, i) => {
    const key = /^(\s*)ports\s*:(.*)$/.exec(line);
    if (!key) return;
    const [, indent, rest] = key;
    const value = rest.trim().replace(/^!(reset|override)\s*/, '');
    if (value) {
      const flow = /^\[(.*)\]$/.exec(value);
      // Anything else (an alias, a multi-line list) is reported as a bad entry.
      if (!flow) ports.push(value);
      else ports.push(...flow[1].split(',').map(unquote).filter(Boolean));
      return;
    }
    for (const next of code.slice(i + 1)) {
      if (!next.trim()) continue;
      const depth = next.length - next.trimStart().length;
      const item = next.trimStart().startsWith('- ');
      if (depth < indent.length || (depth === indent.length && !item)) break;
      ports.push(unquote(next.trimStart().replace(/^- /, '')));
    }
  });
  return ports;
}

test('every published port in the compose files is bound to 127.0.0.1', () => {
  assert.ok(publishedPorts('docker-compose.yml').length > 0, 'no published port was found');
  for (const file of COMPOSE_FILES) {
    for (const port of publishedPorts(file)) {
      assert.ok(port.startsWith('127.0.0.1:'), `${file} publishes "${port}" beyond this machine`);
    }
  }
});

test('the Dockerfile ENV sets neither BIND_HOST nor LAN_HTTPS', () => {
  const env = instructions().filter((l) => /^ENV\s/i.test(l));
  assert.ok(
    env.some((l) => l.includes('CASTWRIGHT_CONTAINER=1')),
    'the ENV instructions were not found',
  );
  for (const line of env) {
    assert.doesNotMatch(line, /\b(BIND_HOST|LAN_HTTPS)\b/);
  }
});

test('the image keeps every mkcert run away from the system trust store', () => {
  // The app's own certificate button runs mkcert too, as a user with no sudo.
  assert.ok(
    instructions().some((l) => /^ENV\s.*\bTRUST_STORES=nss\b/i.test(l)),
    'the Dockerfile ENV does not set TRUST_STORES=nss',
  );
});

test('.dockerignore keeps keys, cloned voices and local state out of the image', () => {
  const ignored = new Set(lines('.dockerignore').map((l) => l.trim()));
  for (const entry of [
    '**/.env',
    'server/tts-sidecar/voices',
    'server/tts-sidecar/.venv',
    'server/workspace',
    'server/audio',
    'server/handoff',
    '.run',
  ]) {
    assert.ok(ignored.has(entry), `.dockerignore does not list ${entry}`);
  }
});

test('the entrypoint creates every folder the Dockerfile links into /data', () => {
  const linked = instructions().flatMap((l) =>
    [...l.matchAll(/\bln\s+-\w+\s+\/data\/([\w./-]+)/g)].map((m) => m[1]),
  );
  assert.ok(linked.length >= 4, `expected the /data links, found: ${linked.join(', ')}`);

  const created = new Set();
  for (const line of codeLines('docker/entrypoint.sh')) {
    if (!/^\s*install\s+-d\s/.test(line)) continue;
    for (const [, braced, plain] of line.matchAll(/\/data\/(?:\{([^}]*)\}|([\w./-]+))/g)) {
      for (const folder of braced ? braced.split(',') : [plain]) created.add(folder);
    }
  }
  for (const folder of linked) {
    assert.ok(created.has(folder), `the entrypoint does not create /data/${folder}`);
  }
});

test('the entrypoint creates an account for a PUID that has none', () => {
  const code = codeLines('docker/entrypoint.sh');
  assert.ok(
    code.some((l) => /^uid="\$\{PUID:-\d+\}"/.test(l)),
    'uid does not come from PUID',
  );
  assert.ok(
    code.some((l) => /getent passwd "\$uid".*\|\|\s*useradd\s.*--uid "\$uid"/.test(l)),
    'no useradd for a PUID without an account',
  );
});

test("the Dockerfile's Python matches python-tag.txt and its Node satisfies engines", () => {
  const code = instructions().join('\n');

  const tag = /^cp(\d)(\d+)$/.exec(read('server/tts-sidecar/python-tag.txt').trim());
  assert.ok(tag, 'python-tag.txt is not a cpXY tag');
  const pythons = new Set(code.match(/\bpython3\.\d+/g));
  assert.deepEqual([...pythons], [`python${tag[1]}.${tag[2]}`]);

  const minimum = /^>=(\d+)(\.\d+)*$/.exec(JSON.parse(read('package.json')).engines.node);
  assert.ok(minimum, 'engines.node is no longer a plain ">=x.y.z" range; update this test');
  const nodes = [...code.matchAll(/^FROM\s+node:(\d+)/gim)].map((m) => Number(m[1]));
  assert.ok(nodes.length > 0, 'no node base image was found');
  for (const major of nodes) {
    assert.ok(major >= Number(minimum[1]), `node:${major} is below engines.node`);
  }
});

test('docker/*.sh have no CR', () => {
  const scripts = readdirSync(join(ROOT, 'docker')).filter((f) => f.endsWith('.sh'));
  assert.ok(scripts.length > 0, 'no shell scripts were found');
  for (const script of scripts) {
    assert.ok(!read(`docker/${script}`).includes('\r'), `docker/${script} contains a CR`);
  }
});

/**
 * The code lines of each entry under the top-level `services:` key, by service
 * name. Lines outside every service are listed under ''.
 */
function serviceBlocks(path) {
  const blocks = new Map([['', []]]);
  let inServices = false;
  let service = '';
  let childIndent;
  for (const line of codeLines(path)) {
    if (line.trim()) {
      const depth = line.length - line.trimStart().length;
      if (depth === 0) {
        inServices = /^services\s*:\s*$/.test(line);
        service = '';
        childIndent = undefined;
      } else if (inServices && depth <= (childIndent ??= depth)) {
        service = line.trim().split(':')[0];
        if (!blocks.has(service)) blocks.set(service, []);
      }
    }
    blocks.get(service).push(line);
  }
  return blocks;
}

test('only castwright uses network_mode, with LAN mode on and BIND_HOST dropped', () => {
  for (const file of COMPOSE_FILES) {
    for (const [service, code] of serviceBlocks(file)) {
      if (!code.some((l) => /\bnetwork_mode\b/.test(l))) continue;
      assert.equal(
        service,
        'castwright',
        `${file} sets network_mode outside the castwright service (in "${service}")`,
      );
      for (const required of [/^\s*LAN_HTTPS:\s*'1'\s*$/, /^\s*BIND_HOST:\s*!reset null\s*$/]) {
        assert.ok(
          code.some((l) => required.test(l)),
          `${file} sets network_mode without a line matching ${required} on castwright`,
        );
      }
    }
  }
});

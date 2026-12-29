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

const COMPOSE_FILES = [
  'docker-compose.yml',
  'docker-compose.cpu.yml',
  'docker-compose.lan.yml',
  'docker-compose.amd.yml',
];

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
    if (!/^\s*"\$\{run\[@\]\}" mkdir -p\s/.test(line)) continue;
    for (const [, braced, plain] of line.matchAll(/\/data\/(?:\{([^}]*)\}|([\w./-]+))/g)) {
      for (const folder of braced ? braced.split(',') : [plain]) created.add(folder);
    }
  }
  for (const folder of linked) {
    assert.ok(created.has(folder), `the entrypoint does not create /data/${folder}`);
  }
});

/* A link planted at a folder name must not hand its target to the app user. */
test('the entrypoint creates and corrects nothing as root through a link', () => {
  const code = codeLines('docker/entrypoint.sh').join('\n');
  assert.doesNotMatch(code, /\binstall\s+-d\b/);
  assert.doesNotMatch(code, /^\s*mkdir\b.*\/data/m, 'root creates a folder under /data');
  assert.match(
    code,
    /do own "\$path"; done \\\n\s*< <\(find \/data -mindepth 1 -maxdepth 1 /,
    'the direct children of /data are not corrected',
  );
  assert.match(code, /own\(\) \{\n\s*chown -h "\$uid:\$gid" "\$1"/, 'own() follows links');
});

/** The entrypoint's code with continued lines joined, one command per line. */
const entrypointCommands = () =>
  codeLines('docker/entrypoint.sh')
    .join('\n')
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

/* A read-only mount inside /data must not stop every start under `set -e`. */
test('a folder under /data that cannot be changed warns and does not stop the start', () => {
  const changes = entrypointCommands().filter((l) => /(^|\s)(chown|mkdir -p \/data)/.test(l));
  assert.ok(changes.length >= 4, `expected the chown and mkdir commands, found: ${changes}`);
  for (const line of changes) assert.match(line, /\|\|\s*(echo \u0022WARNING: |true$)/, line);
  const own = changes.find((l) => l.startsWith('chown -h'));
  assert.match(own, /WARNING: cannot give \$1 /, 'the warning does not name the folder');
});

/* A volume mounted at one of these starts out root-owned. A link anywhere in the
   path would hand its target to the app user, so realpath must be the path. */
test('the entrypoint corrects the nested folders, never through a link', () => {
  const commands = entrypointCommands();
  const made = commands.find((l) => l.startsWith('"${run[@]}" mkdir -p /data/'));
  const nested = /\/data\/\{([^}]*)\}/.exec(made)[1].split(',').filter((f) => f.includes('/'));
  assert.ok(nested.length >= 4, `expected the nested folders, found: ${nested}`);

  const loop = commands.findIndex((l) => /^for path in \/data\/\{/.test(l));
  assert.ok(loop >= 0, 'no loop over the nested folders');
  assert.deepEqual(/\{(.*)\}/.exec(commands[loop])[1].split(',').sort(), nested.sort());
  assert.equal(commands[loop + 1], '[ -d "$path" ] && [ "$(realpath "$path")" = "$path" ] || continue');
  assert.match(commands[loop + 2], /\|\| own "\$path"$/);
  assert.equal(commands[loop + 3], 'done');
  assert.ok(loop < commands.indexOf(made), 'the owner is corrected after the folders are made');
});

/* `docker exec` gets the image ENV: a root shell with HOME=/data would run a
   .bashrc the app user can write. */
test('only the commands run as the app user have HOME=/data', () => {
  assert.equal(imageEnv().get('HOME'), undefined, 'the image ENV sets HOME for root too');
  const commands = entrypointCommands();
  assert.match(commands.find((l) => l.startsWith('run=(setpriv ')), / env HOME=\/data\)$/);
  assert.equal(commands.filter((l) => /\bHOME=/.test(l)).length, 1, 'HOME is set somewhere else too');
});

/* The app user owns /data, so nothing there may be run or read by root. */
test('only the app, after privileges are dropped, has /data/bin on PATH', () => {
  assert.doesNotMatch(imageEnv().get('PATH') ?? '', /\/data/, 'the image PATH reaches /data');
  const code = codeLines('docker/entrypoint.sh')
    .map((l) => l.trim())
    .filter(Boolean);
  assert.deepEqual(
    code.filter((l) => l.includes('/data/bin') && !l.startsWith('"${run[@]}" mkdir')),
    ['exec "${run[@]}" env PATH="/data/bin:$PATH" "$@"'],
  );
  assert.equal(code.at(-1), 'exec "${run[@]}" env PATH="/data/bin:$PATH" "$@"');
});

test('the health check reads no curlrc', () => {
  const check = instructions().find((l) => /^HEALTHCHECK\s/i.test(l));
  const calls = check.match(/\bcurl\s+\S+/g) ?? [];
  assert.equal(calls.length, 2);
  for (const call of calls) assert.equal(call, 'curl -q', '-q works only as the first option');
});

test('the health check goes through no proxy', () => {
  const check = instructions().find((l) => /^HEALTHCHECK\s/i.test(l));
  const calls = check.split('||');
  assert.equal(calls.length, 2);
  for (const call of calls) assert.ok(call.includes("--noproxy '*'"), call);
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

test('the bundled Ollama starts only with the ollama profile, and castwright runs without it', () => {
  const blocks = serviceBlocks('docker-compose.yml');
  assert.ok(
    blocks.get('ollama').some((l) => /^\s*profiles:\s*\[\s*ollama\s*\]\s*$/.test(l)),
    'the ollama service is not behind the ollama profile',
  );
  const castwright = blocks.get('castwright').join('\n');
  assert.match(castwright, /depends_on:\s*\n\s*ollama:/, 'castwright no longer depends on ollama');
  assert.match(castwright, /required:\s*false/, 'the dependency on ollama is not optional');
  assert.match(castwright, /extra_hosts:\s*\['host\.docker\.internal:host-gateway'\]/);
});

test('OLLAMA_URL from .env wins in every compose file that sets it', () => {
  const set = COMPOSE_FILES.flatMap((file) =>
    codeLines(file)
      .filter((l) => /\bOLLAMA_URL\s*:/.test(l))
      .map((l) => [file, l.trim()]),
  );
  assert.ok(set.length >= 2, 'expected the base and LAN files to set OLLAMA_URL');
  for (const [file, line] of set) {
    assert.match(line, /^OLLAMA_URL: \$\{OLLAMA_URL:-http:\/\/[^}]+\}$/, `${file}: ${line}`);
  }
});

test('no compose file sets ACCELERATOR', () => {
  for (const file of COMPOSE_FILES) {
    for (const line of codeLines(file)) assert.doesNotMatch(line, /\bACCELERATOR\b/, file);
  }
});

test('the AMD file passes both graphics devices, with no NVIDIA reservation', () => {
  const blocks = serviceBlocks('docker-compose.amd.yml');
  for (const service of ['castwright', 'ollama']) {
    const code = blocks.get(service)?.join('\n') ?? '';
    for (const device of ['/dev/kfd', '/dev/dri']) {
      assert.ok(code.includes(`${device}:${device}`), `${service} is not given ${device}`);
    }
    assert.match(code, /deploy:\s*!reset null/, `${service} keeps the NVIDIA reservation`);
  }
  assert.match(blocks.get('ollama').join('\n'), /image:\s*ollama\/ollama:rocm\s*$/m);
});

test('the entrypoint refuses to start as anyone but root', () => {
  assert.match(
    codeLines('docker/entrypoint.sh').join('\n'),
    /if \[ "\$\(id -u\)" != 0 \]; then\n[^\n]*>&2\n\s*exit 1\n\s*fi/,
  );
});

test('the entrypoint keeps the groups that own the graphics devices', () => {
  const code = codeLines('docker/entrypoint.sh');
  const run = code.find((l) => /^run=\(setpriv\s/.test(l));
  assert.ok(run, 'the setpriv command was not found');
  assert.doesNotMatch(run, /--clear-groups/, 'the graphics groups are dropped');
  assert.match(run, /"\$\{supplementary\[@\]\}"/);
  const text = code.join('\n');
  assert.match(text, /supplementary=\(--groups /);
  assert.match(text, /supplementary=\(--clear-groups\)/);
  assert.match(text, /\[ "\$group" = 0 \] \|\|/, 'group 0 is not excluded');
});

test('the entrypoint guards every graphics device path', () => {
  const code = codeLines('docker/entrypoint.sh').filter((l) => l.trim());
  const uses = code.flatMap((l, i) => (/\/dev\/(kfd|dri|nvidia)/.test(l) ? [i] : []));
  assert.ok(uses.length > 0, 'no device path was found');
  const named = uses.map((i) => code[i]).join(' ');
  for (const path of ['/dev/kfd', '/dev/dri/renderD*', '/dev/nvidia*']) {
    assert.ok(named.includes(path), `the entrypoint does not look at ${path}`);
  }
  for (const i of uses) {
    const loop = /^\s*for (\w+) in /.exec(code[i]);
    assert.ok(loop, `a device path is used outside a loop: ${code[i].trim()}`);
    assert.equal(code[i + 1].trim(), `[ -e "$${loop[1]}" ] || continue`, 'the path is not guarded');
  }
});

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

/** Every `KEY=value` the Dockerfile's ENV instructions set, the last one winning. */
function imageEnv() {
  const env = new Map();
  for (const line of instructions().filter((l) => /^ENV\s/i.test(l))) {
    for (const [, key, value] of line.matchAll(/\b([A-Z_][A-Z0-9_]*)=(\S+)/g)) env.set(key, value);
  }
  return env;
}

test('the image installs no ffmpeg', () => {
  const installs = instructions().filter((l) => /apt-get install/.test(l));
  assert.ok(installs.length > 0, 'no apt-get install line was found');
  for (const line of installs) assert.doesNotMatch(line, /\bffmpeg\b/);
});

test('the image installs the libraries AMD torch needs', () => {
  const packages = instructions()
    .filter((l) => /apt-get install/.test(l))
    .flatMap((l) => l.split(/\s+/));
  for (const name of ['libatomic1', 'libnuma1']) {
    assert.ok(packages.includes(name), `the image does not install ${name}`);
  }
});

test('the image bakes no voice engine runtime', () => {
  assert.doesNotMatch(instructions().join('\n'), /bootstrap-venv|install-coqui|\bpip\s+install\b/);
});

test('the image keeps the runtime, ffmpeg and the version list where the app expects them', () => {
  const env = imageEnv();
  assert.equal(env.get('SIDECAR_VENV_DIR'), '/data/venv');
  assert.equal(env.get('PIP_NO_CACHE_DIR'), '1');
  assert.equal(env.get('PIP_CONSTRAINT'), '/app/docker/constraints.txt');
});

test('the version list is copied to the PIP_CONSTRAINT path', () => {
  const target = imageEnv().get('PIP_CONSTRAINT');
  assert.ok(
    instructions().includes(`COPY docker/constraints.txt ${target}`),
    `nothing copies docker/constraints.txt to ${target}`,
  );
});

test('the version list leaves out the packages that differ per card', () => {
  const names = codeLines('docker/constraints.txt')
    .map((l) => l.trim().split(/[=<>!~@;[\s]/)[0].toLowerCase())
    .filter(Boolean);
  assert.ok(names.length > 50, `only ${names.length} packages are listed`);
  for (const name of names) {
    assert.doesNotMatch(name, /^(torch|torchaudio|triton.*|nvidia-.*|cuda-.*)$/);
  }
});

test('CI fails an image above 600 MB unpacked', () => {
  const job = /^ {2}docker:\n((?: {4}.*\n|\n)*)/m.exec(read('.github/workflows/verify.yml').replace(/\r/g, ''));
  assert.ok(job, 'job `docker` not found');
  const step = /- name: Check the image size\n((?: {8}.*\n)*)/.exec(job[1]);
  assert.ok(step, 'no image size step in the docker job');
  assert.match(step[1], /--entrypoint du castwright:ci -sxk \//, 'the unpacked size is not measured');
  assert.match(step[1], /-le \$\(\(600 \* 1000 \* 1000 \/ 1024\)\)/);
  assert.match(step[1], /exit 1/);
  assert.doesNotMatch(step[1], /\|\|\s*true/);
});

test('the smoke test kills the container during the runtime install and checks it was unfinished', () => {
  const code = codeLines('docker/smoke.sh').join('\n');
  const stage = /^echo "2\/7[\s\S]*?^echo "3\/7/m.exec(code);
  assert.ok(stage, 'stage 2/7 was not found');
  assert.match(
    stage[0],
    /bootstrap[\s\S]*sleep 30\n\s*docker kill "\$name"[\s\S]*test -d \/data\/venv[\s\S]*! test -e \/data\/venv\/\.venv-stamp\.json[\s\S]*bootstrap/,
  );
});

test('the smoke test passes ACCELERATOR only when it is set', () => {
  const code = codeLines('docker/smoke.sh').join('\n');
  assert.match(code, /\$\{ACCELERATOR:\+-e "ACCELERATOR=\$ACCELERATOR"\}/);
  assert.equal(code.match(/-e \u0022?ACCELERATOR/g).length, 1, 'ACCELERATOR is passed somewhere else too');
});

test('a manual run of verify.yml smoke-tests the NVIDIA runtime, a pull request does not', () => {
  assert.match(
    read('.github/workflows/verify.yml'),
    /ACCELERATOR: \$\{\{ github\.event_name == 'workflow_dispatch' && 'nvidia' \|\| '' \}\}/,
  );
});

test('the version list holds the Transformers 5 set, with the Qwen version the app installs', () => {
  const list = lines('docker/constraints.txt').map((l) => l.trim());
  const qwen = lines('server/tts-sidecar/requirements/nvidia-cuda.txt')
    .map((l) => l.trim())
    .find((l) => l.startsWith('qwen-tts-hf=='));
  assert.equal(qwen, 'qwen-tts-hf==0.1.1.post1');
  for (const line of ['transformers==5.15.1', 'huggingface_hub==1.33.0', qwen]) {
    assert.ok(list.includes(line), `docker/constraints.txt has no line "${line}"`);
  }
  assert.ok(!list.some((l) => /^qwen[-_]tts(?![-_]hf)/.test(l)), 'docker/constraints.txt names qwen-tts');
});

/* Both packages own the qwen_tts folder: uninstalling the old one once the new one
   is installed deletes the new one's files (#1228). The install scripts are
   checked in server/src/tts/install-qwen3-helpers.test.ts. */
test('no Docker file uninstalls qwen-tts', () => {
  const uninstallsQwen = /\buninstall\b[^;\n]*(?:\n\s*)?[^;\n]*\bqwen[-_]tts(?![-_]hf)/;
  const files = readdirSync(join(ROOT, 'docker'), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
  assert.ok(files.length > 0);
  for (const file of [join(ROOT, 'Dockerfile'), ...files]) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), uninstallsQwen, file);
  }
});

import { afterEach, describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collapseHomePath,
  expandHomePath,
  jobForClient,
  pathForClient,
  textForClient,
} from './lan-paths.js';

const w = (home: string) => ({ home, platform: 'win32' as const });
const l = (home: string) => ({ home, platform: 'linux' as const });

describe('collapseHomePath (#4446)', () => {
  it('exact home -> ~', () => {
    expect(collapseHomePath('C:\\Users\\ann', w('C:\\Users\\ann'))).toBe('~');
    expect(collapseHomePath('/home/ann', l('/home/ann'))).toBe('~');
  });
  it('child on win32 with backslash', () => {
    expect(collapseHomePath('C:\\Users\\ann\\books', w('C:\\Users\\ann'))).toBe('~\\books');
  });
  it('child with / on win32 keeps original separators', () => {
    expect(collapseHomePath('C:\\Users\\ann/books/x', w('C:\\Users\\ann'))).toBe('~/books/x');
  });
  it('case-insensitive on win32', () => {
    expect(collapseHomePath('c:\\users\\ANN\\books', w('C:\\Users\\ann'))).toBe('~\\books');
  });
  it('case-sensitive on linux', () => {
    expect(collapseHomePath('/home/Ann/books', l('/home/ann'))).toBe('/home/Ann/books');
  });
  it('ann/anna boundary', () => {
    expect(collapseHomePath('C:\\Users\\anna\\x', w('C:\\Users\\ann'))).toBe('C:\\Users\\anna\\x');
    expect(collapseHomePath('/home/anna/x', l('/home/ann'))).toBe('/home/anna/x');
  });
  it('trailing separator on home', () => {
    expect(collapseHomePath('C:\\Users\\ann\\x', w('C:\\Users\\ann\\'))).toBe('~\\x');
    expect(collapseHomePath('/home/ann/x', l('/home/ann/'))).toBe('~/x');
    expect(collapseHomePath('/home/ann', l('/home/ann/'))).toBe('~');
  });
  it('backslash is not a separator on linux', () => {
    expect(collapseHomePath('/home/ann\\x', l('/home/ann'))).toBe('/home/ann\\x');
  });
  it('not under home -> unchanged', () => {
    expect(collapseHomePath('D:\\books', w('C:\\Users\\ann'))).toBe('D:\\books');
    expect(collapseHomePath('/mnt/books', l('/home/ann'))).toBe('/mnt/books');
  });
  it('empty home -> unchanged', () => {
    expect(collapseHomePath('/x/y', l(''))).toBe('/x/y');
  });
});

describe('expandHomePath (#4446)', () => {
  it('~ alone -> home', () => {
    expect(expandHomePath('~', w('C:\\Users\\ann'))).toBe('C:\\Users\\ann');
    expect(expandHomePath('~', l('/home/ann'))).toBe('/home/ann');
  });
  it('~/x on both platforms', () => {
    expect(expandHomePath('~/x', l('/home/ann'))).toBe('/home/ann/x');
    expect(expandHomePath('~/x', w('C:\\Users\\ann'))).toBe('C:\\Users\\ann/x');
  });
  it('~\\x expands on win32 only', () => {
    expect(expandHomePath('~\\x', w('C:\\Users\\ann'))).toBe('C:\\Users\\ann\\x');
    expect(expandHomePath('~\\x', l('/home/ann'))).toBe('~\\x');
  });
  it('~user/x, a~b and absolute paths are unchanged', () => {
    expect(expandHomePath('~user/x', l('/home/ann'))).toBe('~user/x');
    expect(expandHomePath('a~b', l('/home/ann'))).toBe('a~b');
    expect(expandHomePath('D:\\books', w('C:\\Users\\ann'))).toBe('D:\\books');
    expect(expandHomePath('/mnt/books', l('/home/ann'))).toBe('/mnt/books');
  });
  it('empty home -> unchanged', () => {
    expect(expandHomePath('~/x', l(''))).toBe('~/x');
  });
  it('trailing separator on home is trimmed before joining', () => {
    expect(expandHomePath('~', l('/home/ann/'))).toBe('/home/ann');
    expect(expandHomePath('~/x', l('/home/ann/'))).toBe('/home/ann/x');
    expect(expandHomePath('~', w('C:\\Users\\ann\\'))).toBe('C:\\Users\\ann');
    expect(expandHomePath('~\\x', w('C:\\Users\\ann\\'))).toBe('C:\\Users\\ann\\x');
    expect(expandHomePath('~/x', w('C:\\Users\\ann\\/'))).toBe('C:\\Users\\ann/x');
    expect(expandHomePath('~/x', l('/home/ann\\'))).toBe('/home/ann\\/x');
    expect(expandHomePath('~', l('/'))).toBe('/');
  });
  it('round-trips collapseHomePath for under-home paths on both platforms', () => {
    const wp = 'C:\\Users\\ann\\Audiobooks\\Lib';
    expect(expandHomePath(collapseHomePath(wp, w('C:\\Users\\ann')), w('C:\\Users\\ann'))).toBe(wp);
    const lp = '/home/ann/Audiobooks/Lib';
    expect(expandHomePath(collapseHomePath(lp, l('/home/ann')), l('/home/ann'))).toBe(lp);
  });
});

describe('separator-insensitive home matching (#4446 review)', () => {
  const lan = { ip: '192.168.1.50', socket: { remoteAddress: '192.168.1.50' }, headers: {} } as any;
  const wh = 'C:\\Users\\you';

  it('collapseHomePath matches forward-slash and doubled-backslash spellings on win32', () => {
    expect(collapseHomePath('C:/Users/you/Sync', w(wh))).toBe('~/Sync');
    expect(collapseHomePath('C:\\\\Users\\\\you\\\\venv', w(wh))).toBe('~\\\\venv');
    expect(collapseHomePath('c:/users/YOU', w(wh))).toBe('~');
  });
  it('collapseHomePath keeps the ann/anna boundary across spellings', () => {
    expect(collapseHomePath('C:/Users/youa/x', w(wh))).toBe('C:/Users/youa/x');
    expect(collapseHomePath('C:\\\\Users\\\\youa\\\\x', w(wh))).toBe('C:\\\\Users\\\\youa\\\\x');
  });
  it('collapseHomePath on linux tolerates repeated / but not backslash', () => {
    expect(collapseHomePath('/home//ann/x', l('/home/ann'))).toBe('~/x');
    expect(collapseHomePath('\\home\\ann\\x', l('/home/ann'))).toBe('\\home\\ann\\x');
  });
  it('textForClient collapses Python repr (doubled backslash) and forward-slash text', () => {
    const o = { home: wh, platform: 'win32' as const };
    expect(textForClient(lan, "No such file or directory: 'C:\\\\Users\\\\you\\\\venv'", o))
      .toBe("No such file or directory: '~\\\\venv'");
    expect(textForClient(lan, 'FileNotFoundError: C:/Users/you/x.wav', o)).toBe('FileNotFoundError: ~/x.wav');
    expect(textForClient(lan, 'plain C:\\Users\\you\\x', o)).toBe('plain ~\\x');
    expect(textForClient(lan, 'C:\\Users\\youa\\x', o)).toBe('C:\\Users\\youa\\x');
  });
  it('textForClient on linux does not treat backslash as a separator', () => {
    const o = { home: '/home/ann', platform: 'linux' as const };
    expect(textForClient(lan, 'open /home/ann/x and /home//ann/y', o)).toBe('open ~/x and ~/y');
    expect(textForClient(lan, '/home\\ann/x', o)).toBe('/home\\ann/x');
  });
  it('textForClient leaves a sibling that merely shares the home prefix (win32)', () => {
    const o = { home: 'C:\\Users\\ann', platform: 'win32' as const };
    for (const sib of ['C:\\Users\\ann-x\\foo', 'C:\\Users\\ann.old\\foo', 'C:\\Users\\ann_x', 'C:\\Users\\ann+x']) {
      expect(textForClient(lan, `open ${sib}`, o)).toBe(`open ${sib}`);
      expect(collapseHomePath(sib, w(o.home))).toBe(sib);
    }
  });
  it('textForClient collapses home before whitespace, quotes, closers and punctuation', () => {
    const o = { home: 'C:\\Users\\ann', platform: 'win32' as const };
    for (const [tail, out] of [
      [' is missing', '~ is missing'],
      ["'", "~'"],
      ['"', '~"'],
      ['`', '~`'],
      [')', '~)'],
      [']', '~]'],
      ['}', '~}'],
      [':', '~:'],
      [',', '~,'],
      [';', '~;'],
      ['\\', '~\\'],
      ['/', '~/'],
      ['', '~'],
    ]) {
      expect(textForClient(lan, `in C:\\Users\\ann${tail}`, o)).toBe(`in ${out}`);
    }
  });
  it('textForClient collapses home before sentence-ending punctuation and keeps it', () => {
    const o = { home: 'C:\\Users\\ann', platform: 'win32' as const };
    for (const [tail, out] of [
      ['.', '~.'],
      ['...', '~...'],
      ['!', '~!'],
      ['?', '~?'],
      ['?!', '~?!'],
      ['. Next', '~. Next'],
      ['.)', '~.)'],
      ['."', '~."'],
      ['.,', '~.,'],
      ['.\nnext', '~.\nnext'],
    ]) {
      expect(textForClient(lan, `failed in C:\\Users\\ann${tail}`, o)).toBe(`failed in ${out}`);
    }
    const l = { home: '/home/ann', platform: 'linux' as const };
    expect(textForClient(lan, 'failed in /home/ann.', l)).toBe('failed in ~.');
  });
  it('textForClient still leaves a sibling when the dot is followed by a name character', () => {
    const o = { home: 'C:\\Users\\ann', platform: 'win32' as const };
    for (const sib of ['C:\\Users\\ann.old', 'C:\\Users\\ann.old\\x', 'C:\\Users\\ann!x', 'C:\\Users\\ann-x', 'C:\\Users\\ann_x', 'C:\\Users\\ann+x']) {
      expect(textForClient(lan, `open ${sib}`, o)).toBe(`open ${sib}`);
    }
  });
  it('textForClient on linux leaves a sibling and a backslash-continued name', () => {
    const o = { home: '/home/ann', platform: 'linux' as const };
    expect(textForClient(lan, 'see /home/ann-x/foo and /home/ann.old/foo', o))
      .toBe('see /home/ann-x/foo and /home/ann.old/foo');
    expect(textForClient(lan, '/home/ann\\x', o)).toBe('/home/ann\\x');
    expect(textForClient(lan, "'/home/ann'", o)).toBe("'~'");
  });
  /* Real `dir /x` pairs; the resolver stands in for the filesystem so every shape is
     deterministic on any OS (the win32-only test below uses the real one). A prefix not
     in the table resolves to itself, like a path that does not exist. */
  const fakeFs = (table: Record<string, string>) => {
    const key = (p: string) => p.split(/[\\/]+/).join('\\').toLowerCase();
    const map = new Map(Object.entries(table).map(([k, v]) => [key(k), v]));
    /* like the real resolver, the longest prefix in the table is rewritten and the rest kept */
    return (p: string) => {
      const parts = p.split(/[\\/]+/);
      for (let n = parts.length; n > 0; n--) {
        const hit = map.get(key(parts.slice(0, n).join('\\')));
        if (hit !== undefined) return [hit, ...parts.slice(n)].join('\\');
      }
      return p;
    };
  };
  describe('8.3 short spelling of a home segment (win32)', () => {
    const at = (home: string, hint: string, table: Record<string, string>) => ({
      home,
      platform: 'win32' as const,
      shortPaths: [hint],
      resolve: fakeFs(table),
    });
    const temp = '\\AppData\\Local\\Temp';
    const real: [string, string][] = [
      ['Jordan Example', 'JORDAN~1'],
      ['firstname.lastname', 'FIRSTN~1.LAS'],
      ['firstname.lastname', 'FI8B6D~1.LAS'],
      ['john.q.smith', 'JOHNQ~1.SMI'],
      ['mary-jane.watson', 'MARY-J~1.WAT'],
      ['jo.smith', 'JO1CC0~1.SMI'],
      ['Zoë.Smith', 'ZO5721~1.SMI'],
      ['josé', 'JOS~1'],
      ['Müller', 'MLLER~1'],
      ['André', 'ANDR~1'],
      ['Søren', 'SREN~1'],
      ['François', 'FRANOI~1'],
      ['José García', 'JOSGAR~1'],
      ['Björn Ek', 'BJRNEK~1'],
      ['Ana Núñez', 'ANANEZ~1'],
      ['renée.dupont', 'RENE~1.DUP'],
      ['j.smith', 'JCA64~1.SMI'],
      ['x.abcd', 'X8B92~1.ABC'],
      ['ab.cdefgh', 'ABA3E4~1.CDE'],
    ];
    it.each(real)('collapses the real alias of %s (%s) in both helpers', (long, short) => {
      const home = `C:\\Users\\${long}`;
      const o = at(home, `C:\\Users\\${short}${temp}`, { [`C:\\Users\\${short}`]: home });
      expect(collapseHomePath(`C:\\Users\\${short}${temp}\\OllamaSetup.exe`, o)).toBe(`~${temp}\\OllamaSetup.exe`);
      expect(collapseHomePath(`c:/users/${short.toLowerCase()}/x`, o)).toBe('~/x');
      expect(textForClient(lan, `[WinError 5] Access is denied: 'C:\\\\Users\\\\${short}\\\\x'`, o))
        .toBe("[WinError 5] Access is denied: '~\\\\x'");
    });
    it('never collapses a sibling or the alias without its extension', () => {
      const home = 'C:\\Users\\john.smith';
      const o = at(home, `C:\\Users\\JOHN~1.SMI${temp}`, { 'C:\\Users\\JOHN~1.SMI': home });
      expect(collapseHomePath('C:\\Users\\JOHN~2.SMI\\x', o)).toBe('C:\\Users\\JOHN~2.SMI\\x');
      expect(collapseHomePath('C:\\Users\\JOHN~1\\x', o)).toBe('C:\\Users\\JOHN~1\\x');
      expect(textForClient(lan, 'open C:\\Users\\JOHN~2.SMI\\x', o)).toBe('open C:\\Users\\JOHN~2.SMI\\x');
    });
    it('collapses no short form when no alias resolves to home', () => {
      const home = 'C:\\Users\\Jordan Example';
      const x = 'C:\\Users\\JORDAN~1\\x';
      const cases: Record<string, string>[] = [{}, { 'C:\\Users\\JORDAN~1': 'C:\\Users\\Someone Else' }];
      for (const table of cases) {
        expect(collapseHomePath(x, at(home, `C:\\Users\\JORDAN~1${temp}`, table))).toBe(x);
      }
      for (const hint of ['C:\\Users\\Jordan Example\\Temp', 'D:\\Temp', 'C:\\Users']) {
        expect(collapseHomePath(x, at(home, hint, { 'C:\\Users\\JORDAN~1': home }))).toBe(x);
      }
    });
    it('never throws when the resolver does', () => {
      const o = {
        home: 'C:\\Users\\Müller',
        platform: 'win32' as const,
        shortPaths: ['C:\\Users\\MLLER~1\\Temp'],
        resolve: () => {
          throw new Error('EPERM');
        },
      };
      expect(collapseHomePath('C:\\Users\\MLLER~1\\x', o)).toBe('C:\\Users\\MLLER~1\\x');
      expect(collapseHomePath('C:\\Users\\Müller\\x', o)).toBe('~\\x');
    });
    it.skipIf(process.platform !== 'win32')(
      'follows a depth-changing junction to a hint whose tail does not exist (real fs)',
      (ctx) => {
        const parent = mkdtempSync(join(tmpdir(), 'lanp-'));
        try {
          const realUsers = join(parent, 'R');
          const longHome = join(realUsers, 'Long Home Name');
          mkdirSync(longHome, { recursive: true });
          mkdirSync(join(parent, 'C'));
          symlinkSync(realUsers, join(parent, 'C', 'Users'), 'junction'); // one level shallower
          const dir = execFileSync('cmd', ['/u', '/c', 'dir', '/x', '/ad', realUsers], { encoding: 'utf16le', windowsHide: true });
          const m = /(\S+~\d+\S*)\s+Long Home Name/i.exec(dir);
          if (!m) return ctx.skip('8.3 name generation is disabled on this volume');
          const home = join(parent, 'C', 'Users', 'Long Home Name');
          // the hint is spelled through the junction and its tail does not exist, so its depth
          // below home is only known once the existing prefix is resolved
          const alias = join(parent, 'C', 'Users', m[1]);
          const o = { home, platform: 'win32' as const, shortPaths: [join(alias, 'no-such', 'Temp')] };
          expect(collapseHomePath(join(alias, 'x'), o)).toBe('~\\x');
          expect(collapseHomePath(`${alias}0\\x`, o)).not.toMatch(/^~/);
        } finally {
          rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
      },
    );
    describe('a relocated profile (the alias is checked against the RESOLVED home)', () => {
      const realHome = 'D:\\Profiles\\Jordan Example';
      it('collapses the alias when C:\\Users is a junction to another folder', () => {
        const home = 'C:\\Users\\Jordan Example';
        const o = at(home, `C:\\Users\\JORDAN~1${temp}`, { [home]: realHome, 'C:\\Users\\JORDAN~1': realHome });
        expect(collapseHomePath(`C:\\Users\\JORDAN~1${temp}\\OllamaSetup.exe`, o)).toBe(`~${temp}\\OllamaSetup.exe`);
        expect(collapseHomePath(`${realHome}\\x`, o)).toBe('~\\x');
        expect(collapseHomePath('C:\\Users\\JORDAN~2\\x', o)).toBe('C:\\Users\\JORDAN~2\\x');
      });
      it('collapses the alias when the profile folder is itself a junction', () => {
        const home = 'C:\\Users\\Jordan Example';
        const o = at(home, `C:\\Users\\JORDAN~1${temp}`, { [home]: 'D:\\Mike', 'C:\\Users\\JORDAN~1': 'D:\\Mike' });
        expect(collapseHomePath('C:\\Users\\JORDAN~1\\x', o)).toBe('~\\x');
        expect(collapseHomePath('C:\\Users\\JORDAN~2\\x', o)).toBe('C:\\Users\\JORDAN~2\\x');
      });
      it('collapses the alias when home itself is spelled with an 8.3 ancestor', () => {
        const home = 'C:\\LONGPA~1\\José García';
        const longReal = 'C:\\LongPathDir\\José García';
        const o = at(home, `C:\\LONGPA~1\\JOSGAR~1${temp}`, { [home]: longReal, 'C:\\LONGPA~1\\JOSGAR~1': longReal });
        expect(collapseHomePath('C:\\LONGPA~1\\JOSGAR~1\\x', o)).toBe('~\\x');
        expect(collapseHomePath('C:\\LONGPA~1\\José García\\x', o)).toBe('~\\x');
        expect(collapseHomePath(`${longReal}\\x`, o)).toBe('~\\x');
      });
      it.each([
        ['shallower', 'D:\\Jordan Example', 'D:\\JORDAN~1', 'D:\\JORDAN~2'],
        ['deeper', 'D:\\a\\b\\Jordan Example', 'D:\\a\\b\\JORDAN~1', 'D:\\a\\b\\JORDAN~2'],
      ])('collapses the alias when the junction target is %s than C:\\Users', (_n, rHome, alias, sibling) => {
        const home = 'C:\\Users\\Jordan Example';
        const hint = `${alias}${temp}`;
        const o = at(home, hint, { [home]: rHome, [alias]: rHome });
        expect(collapseHomePath(`${alias}${temp}\\OllamaSetup.exe`, o)).toBe(`~${temp}\\OllamaSetup.exe`);
        expect(collapseHomePath(`${rHome}\\x`, o)).toBe('~\\x');
        expect(collapseHomePath(`${sibling}\\x`, o)).toBe(`${sibling}\\x`);
        expect(collapseHomePath(`${alias}0\\x`, o)).toBe(`${alias}0\\x`);
      });
      it('does not mix spellings: a junction elsewhere into home never collapses a lookalike', () => {
        const home = 'C:\\DD\\Users\\mike';
        const o = at(home, `C:\\DD\\J\\link${temp}`, { [home]: 'E:\\real\\mike', 'C:\\DD\\J\\link': 'E:\\real\\mike' });
        expect(collapseHomePath('C:\\DD\\J\\link\\secret.txt', o)).toBe('~\\secret.txt');
        expect(collapseHomePath('C:\\DD\\Users\\link\\secret.txt', o)).toBe('C:\\DD\\Users\\link\\secret.txt');
        expect(collapseHomePath('C:\\DD\\J\\mike\\secret.txt', o)).toBe('C:\\DD\\J\\mike\\secret.txt');
      });
    });
    it.skipIf(process.platform !== 'win32')('matches the alias the OS itself assigns to a non-ASCII profile', (ctx) => {
      const parent = mkdtempSync(join(tmpdir(), 'lanp-'));
      try {
        const home = join(parent, 'José García');
        mkdirSync(home);
        // `/u` = UTF-16 output, so the non-ASCII name survives the OEM code page
        const dir = execFileSync('cmd', ['/u', '/c', 'dir', '/x', '/ad', parent], { encoding: 'utf16le', windowsHide: true });
        const m = /(\S+~\d+\S*)\s+José García/i.exec(dir);
        if (!m) return ctx.skip('8.3 name generation is disabled on this volume');
        const o = { home, platform: 'win32' as const, shortPaths: [join(parent, m[1], 'Temp')] };
        expect(collapseHomePath(join(parent, m[1], 'x'), o)).toBe('~\\x');
        expect(collapseHomePath(`${join(parent, m[1])}0\\x`, o)).not.toMatch(/^~/);
      } finally {
        rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });
  });
});

const peer = { ip: '172.18.0.1', socket: { remoteAddress: '172.18.0.1' }, headers: {} } as any;

describe('in a container the home folder is the data volume (#433)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('leaves paths unchanged', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    vi.stubEnv('HOME', '/data');
    const message = 'put ffmpeg in /data/bin, then delete /data/venv';
    expect(textForClient(peer, message, l('/data'))).toBe(message);
    expect(collapseHomePath('/data/bin', l('/data'))).toBe('/data/bin');
    const here = join(homedir(), 'venv');
    expect(pathForClient(peer, here)).toBe(here);
    expect(jobForClient(peer, { error: `no space: ${here}` }).error).toBe(`no space: ${here}`);
  });

  it('still hides the home folder outside a container', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '');
    expect(textForClient(peer, 'see /data/venv', l('/data'))).toBe('see ~/venv');
    expect(collapseHomePath('/data/bin', l('/data'))).toBe('~/bin');
  });
});

describe('textForClient: a home folder is matched only where a path starts (#433)', () => {
  it.each([
    '/srv/data/books',
    '/srv//data/books',
    './data/books',
    'venv/data/books',
  ])('leaves %s alone', (text) => {
    expect(textForClient(peer, text, l('/data'))).toBe(text);
  });

  it('does the same for a rooted home on win32', () => {
    expect(textForClient(peer, 'D:\\srv\\data\\books', w('\\data'))).toBe('D:\\srv\\data\\books');
    expect(textForClient(peer, 'see \\data\\books', w('\\data'))).toBe('see ~\\books');
  });

  it.each([
    ['/data/books', '~/books'],
    ['open "/data/books"', 'open "~/books"'],
    ['--prefix=/data/x', '--prefix=~/x'],
    ['cwd:/data', 'cwd:~'],
    ['(/data/x)', '(~/x)'],
    ['file:///data/x', 'file:~/x'],
    ['gcc -I/data/include -L/data/lib', 'gcc -I~/include -L~/lib'],
    ['\x1b[31m/data/x', '\x1b[31m~/x'],
  ])('still collapses %s', (text, expected) => {
    expect(textForClient(peer, text, l('/data'))).toBe(expected);
  });

  it('still collapses a drive-letter home wherever it stands', () => {
    const o = w('C:\\Users\\ann');
    expect(textForClient(peer, '-IC:\\Users\\ann\\inc', o)).toBe('-I~\\inc');
    expect(textForClient(peer, '\\\\.\\C:\\Users\\ann\\x', o)).toBe('\\\\.\\~\\x');
  });
});

describe('a home folder reached through a link is matched resolved too (#6264)', () => {
  afterEach(() => vi.unstubAllEnvs());

  /* Node resolves links in its own paths, so messages name the real folder. */
  const linked = (platform: 'linux' | 'darwin', real: string) => ({
    home: '/home/ann',
    platform,
    resolve: (p: string) => (p === '/home/ann' ? real : p),
  });

  it.each([
    ['linux', '/mnt/data/home/ann'],
    ['linux', '/var/home/ann'],
    ['darwin', '/Volumes/disk/ann'],
  ] as const)('%s: hides %s', (platform, real) => {
    const o = linked(platform, real);
    expect(textForClient(peer, `pip failed at ${real}/castwright/x`, o)).toBe(
      'pip failed at ~/castwright/x',
    );
    expect(collapseHomePath(`${real}/castwright/x`, o)).toBe('~/castwright/x');
    expect(textForClient(peer, 'see /home/ann/x', o)).toBe('see ~/x');
    expect(collapseHomePath('/home/ann/x', o)).toBe('~/x');
  });

  it.each([
    ['linux', '/home/Ann', '/home/ann'],
    ['darwin', '/Users/Ann', '/Users/ann'],
  ] as const)('%s: matches a resolved home that differs only in letter case', (platform, home, real) => {
    const o = { home, platform, resolve: (p: string) => (p === home ? real : p) };
    expect(textForClient(peer, `pip failed at ${real}/castwright/x`, o)).toBe(
      'pip failed at ~/castwright/x',
    );
    expect(collapseHomePath(`${real}/castwright/x`, o)).toBe('~/castwright/x');
    expect(textForClient(peer, `see ${home}/x`, o)).toBe('see ~/x');
    expect(collapseHomePath(`${home}/x`, o)).toBe('~/x');
  });

  it('tries the longest spelling first', () => {
    /* The real home sits below the written one, which would otherwise match first. */
    const o = linked('linux', '/home/ann/home');
    expect(textForClient(peer, 'see /home/ann/home/x', o)).toBe('see ~/x');
    expect(collapseHomePath('/home/ann/home/x', o)).toBe('~/x');
  });

  it('keeps the leading boundary for the resolved home', () => {
    const o = linked('linux', '/data/ann');
    expect(textForClient(peer, 'see /srv/data/ann/x', o)).toBe('see /srv/data/ann/x');
  });

  it('leaves it alone in a container', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    const o = linked('linux', '/mnt/data/home/ann');
    expect(textForClient(peer, '/mnt/data/home/ann/x', o)).toBe('/mnt/data/home/ann/x');
    expect(collapseHomePath('/mnt/data/home/ann/x', o)).toBe('/mnt/data/home/ann/x');
  });
});

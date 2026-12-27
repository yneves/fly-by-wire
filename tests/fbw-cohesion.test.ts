import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ControlTower, FBW_MINOR_VERSION, FBW_VERSION, getCurrentHostId } from '../src/index.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const GIT_FLY_BIN = path.join(REPO_ROOT, 'bin', 'git-fly.ts');
const FBW_BIN = path.join(REPO_ROOT, 'bin', 'fbw.ts');

const CANONICAL_COMMANDS = [
  'init',
  'hooks',
  'verify',
  'attest',
  'map-check',
  'map-sync',
  'prove',
  'check',
  'compile',
  'run',
  'trace',
  'lane',
  'tower',
  'airspace',
] as const;

describe('Cross-artifact cohesion gate (v2.3 git-fly-first SSOT, subtraction ledger, CLI symmetry, docs)', () => {
  it('enforces single-source-of-truth version parity across code, git-fly/fbw CLIs, package.json, and SPEC', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      version: string;
      bin: Record<string, string>;
      exports: Record<string, string>;
      files: string[];
    };

    expect(pkg.version).toBe(FBW_VERSION);
    expect(FBW_VERSION.startsWith(FBW_MINOR_VERSION.slice(1))).toBe(true);

    // Both `git-fly` (primary) and `fbw` (alias) match SSOT
    for (const binPath of [GIT_FLY_BIN, FBW_BIN]) {
      const cliVersionRaw = execFileSync(process.execPath, [binPath, '--version', '--json'], { encoding: 'utf8' });
      const cliVersion = JSON.parse(cliVersionRaw) as { name: string; version: string; minor: string };
      expect(cliVersion).toEqual({ name: '@yneves/fbw', version: FBW_VERSION, minor: FBW_MINOR_VERSION });
    }

    // `git-fly` is primary binary and executable; `fbw` remains a compatible alias
    expect(Object.keys(pkg.bin)[0]).toBe('git-fly');
    expect(pkg.bin['git-fly']).toBe('./bin/git-fly.ts');
    expect(pkg.bin['fbw']).toBe('./bin/fbw.ts');
    expect(fs.statSync(path.join(REPO_ROOT, 'bin/git-fly.ts')).mode & 0o111).not.toBe(0);
    expect(fs.statSync(path.join(REPO_ROOT, 'bin/fbw.ts')).mode & 0o111).not.toBe(0);

    // Subpath exports resolve to real files on disk (and ./mcp is removed)
    expect(pkg.exports['./mcp']).toBeUndefined();
    for (const key of ['.', './git-native', './init', './runtime', './trace']) {
      const target = pkg.exports[key];
      expect(target, `Missing package.json export "${key}"`).toBeTruthy();
      expect(fs.existsSync(path.join(REPO_ROOT, String(target)))).toBe(true);
    }

    // SPEC.md matches current minor version
    const spec = fs.readFileSync(path.join(REPO_ROOT, 'SPEC.md'), 'utf8');
    expect(spec).toContain(`Specification ${FBW_MINOR_VERSION}`);
    expect(spec).not.toContain('Specification v2.0');
    expect(spec).not.toContain('Specification v2.1');
    expect(spec).not.toContain('Specification v2.2');
    expect(spec).not.toContain('Specification v2.3');
    expect(spec).not.toContain('Specification v2.4');
  });

  it('enforces subtraction ledger: IDE plugins & MCP server are completely removed across disk, CLI, package, CI, and docs', () => {
    for (const deletedPath of ['plugin', '.claude-plugin', '.mcp.json', 'src/mcp.ts']) {
      expect(fs.existsSync(path.join(REPO_ROOT, deletedPath)), `Deleted path resurrected: ${deletedPath}`).toBe(false);
    }

    // `git fly mcp` must exit non-zero as an unknown subcommand
    expect(() => execFileSync(process.execPath, [GIT_FLY_BIN, 'mcp'], { stdio: 'pipe' })).toThrow();

    // Zero leftover MCP or IDE plugin references across core surfaces
    const bannedPattern = /\bmcp\b|claude-plugin|lock-guard\.sh|PreToolUse|fly-by-wire-mcp|FBW_MCP_TOOLS|handleMcpRequest/i;
    const surfaces = [
      'package.json',
      'README.md',
      'SPEC.md',
      '.github/workflows/ci.yml',
      'src/cli.ts',
      'src/index.ts',
      'src/types.ts',
      'examples/repo.map.fbw',
      'examples/reuse-flight.fbw',
    ];
    for (const rel of surfaces) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(content, `${rel} contains banned plugin/MCP reference`).not.toMatch(bannedPattern);
      expect(content, `${rel} leaked local developer home path`).not.toContain('/Users/');
      expect(content, `${rel} contains dead plugin:// URI`).not.toContain('plugin://');
    }
  });

  it('enforces git-fly-first CLI command symmetry across --help, README.md, and SPEC.md', () => {
    const helpOut = execFileSync(process.execPath, [GIT_FLY_BIN, '--help'], { encoding: 'utf8' });
    expect(helpOut).toContain(`git fly — Fly-by-Wire ${FBW_MINOR_VERSION} (${FBW_VERSION})`);

    const docsToCheck = ['SPEC.md', 'README.md'];
    for (const cmd of CANONICAL_COMMANDS) {
      expect(helpOut, `CLI --help missing "${cmd}"`).toContain(`git fly ${cmd}`);
      for (const rel of docsToCheck) {
        const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
        expect(content, `${rel} missing "git fly ${cmd}"`).toContain(`git fly ${cmd}`);
      }
    }

    for (const rel of docsToCheck) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(content, `${rel} contains legacy events.ndjson`).not.toContain('events.ndjson');
    }

    // No legacy `fbw <subcommand>` invocations anywhere in docs, CLI, init, tower, airspace-runtime, or examples
    const legacyFbwSubcmd = /\bfbw (init|hooks|verify|map-check|map-sync|prove|check|compile|run|trace|tower|airspace)\b/;
    const gitFlyFirstFiles = [
      'README.md',
      'SPEC.md',
      'src/cli.ts',
      'src/init.ts',
      'src/tower.ts',
      'src/airspace-runtime.ts',
      'examples/repo.map.fbw',
      'examples/proven-flight.fbw',
      'examples/reuse-flight.fbw',
      'examples/airspace.fbw',
    ];
    for (const rel of gitFlyFirstFiles) {
      const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(text, `${rel} still emits/documents legacy "fbw <subcmd>" instead of "git fly <subcmd>"`).not.toMatch(
        legacyFbwSubcmd
      );
    }

    // Tower missing-arg errors interpolate progName (`git fly`)
    try {
      execFileSync(process.execPath, [GIT_FLY_BIN, 'tower', 'notam'], { stdio: 'pipe', encoding: 'utf8' });
      expect.unreachable('git fly tower notam without message should fail');
    } catch (err) {
      const stderr = String((err as { stderr?: Buffer | string }).stderr ?? '');
      expect(stderr).toContain('git fly tower notam requires a message string');
    }
    try {
      execFileSync(process.execPath, [GIT_FLY_BIN, 'tower', 'release'], { stdio: 'pipe', encoding: 'utf8' });
      expect.unreachable('git fly tower release without target should fail');
    } catch (err) {
      const stderr = String((err as { stderr?: Buffer | string }).stderr ?? '');
      expect(stderr).toContain('git fly tower release requires a flightId or clearanceId');
    }

    // No stale hardcoded @yneves/fbw v2.0 banners in src/
    for (const ent of fs.readdirSync(path.join(REPO_ROOT, 'src'))) {
      if (!ent.endsWith('.ts')) continue;
      const src = fs.readFileSync(path.join(REPO_ROOT, 'src', ent), 'utf8');
      expect(src, `src/${ent} has stale @yneves/fbw v2.0 banner`).not.toMatch(/@yneves\/fbw v2\.0\b/);
    }
  });

  it('executes git fly tower release and git fly airspace run end-to-end via CLI', () => {
    // 1. git fly tower release
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-cohere-tower-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: repo, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: repo, stdio: 'pipe' });
      fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

      const tower = new ControlTower(repo);
      const req = tower.requestClearance({
        flightId: 'flight-cli-release',
        flightName: 'cli_release_test',
        irHash: '0'.repeat(64),
        mapHash: null,
        zones: ['core'],
        upstreamZones: [],
        baseSha: 'HEAD',
      });
      expect(req.decision).toBe('CLEARED');

      const relRaw = execFileSync(
        process.execPath,
        [GIT_FLY_BIN, 'tower', 'release', 'flight-cli-release', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      );
      const relPayload = JSON.parse(relRaw) as { ok: boolean; released: { flightId: string } | null };
      expect(relPayload.ok).toBe(true);
      expect(relPayload.released?.flightId).toBe('flight-cli-release');
      expect(tower.getStatus().clearances).toHaveLength(0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }

    // 2. git fly airspace run rejects invalid adapter
    expect(() =>
      execFileSync(
        process.execPath,
        [GIT_FLY_BIN, 'airspace', 'run', path.join(REPO_ROOT, 'examples/airspace.fbw'), '--adapter', 'invalid-adapter'],
        { stdio: 'pipe' }
      )
    ).toThrow();

    // 3. git fly <mission.airspace.fbw> shorthand happy path
    const airRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-cohere-airspace-'));
    try {
      const mkAirport = (name: string): void => {
        const dir = path.join(airRoot, 'repos', name);
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src/index.ts'), `export const ${name} = 1;\n`, 'utf8');
        fs.writeFileSync(
          path.join(dir, 'repo.map.fbw'),
          `map ${name}_map {\n  zone core ["src/index.ts"] tier contract\n  beacon det kind det covers [core]\n  beacon cold kind cold covers [core]\n}\n`,
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'repo.envelope.fbw'),
          `envelope repo {\n  tension <= 2\n  measure <= 200 loc\n  budget <= $10.00\n  vote >= 2 dissimilar\n}\n`,
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'flight.fbw'),
          `flight update_${name} in repo {\n  destination ok on ${name}_map {\n    reach [core]\n    require beacons [det, cold]\n    intent "Airspace dry-run leg ${name}"\n    exclude ["none"]\n  }\n  lane l {\n    agent "shell"\n    owns ["src/index.ts"]\n    budget $1.00\n    cmd "true"\n  }\n  vote v {\n    quorum unanimous\n    channel det "true" beacon det\n    channel cold "true" beacon cold blind\n  }\n  sequence {\n    bar 1: l\n    bar 2: v\n    bar 3: ~soak(0s) >> land(serial)\n  }\n}\n`,
          'utf8'
        );
        execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
        execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: dir, stdio: 'pipe' });
        execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: dir, stdio: 'pipe' });
        execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
      };
      mkAirport('core');
      mkAirport('app');
      const missionPath = path.join(airRoot, 'mission.airspace.fbw');
      fs.writeFileSync(
        missionPath,
        `airspace demo_air {
  airport core repo "./repos/core" map "repo.map.fbw" envelope "repo.envelope.fbw"
  airport app  repo "./repos/app"  map "repo.map.fbw" envelope "repo.envelope.fbw"
    depends [core via "pkg:@demo/core"]
}
mission ship_demo over demo_air {
  budget <= $20.00
  max_go_arounds <= 1
  slot_ttl 5m
  leg core_leg on core {
    flight "flight.fbw"
    airway expand_only
    compat_cmd "true"
    budget $5.00
  }
  leg app_leg on app {
    flight "flight.fbw"
    airway leaf
    budget $5.00
  }
  schedule auto_waves(mode: topological)
}
`,
        'utf8'
      );

      const okAirRaw = execFileSync(
        process.execPath,
        [
          GIT_FLY_BIN,
          missionPath,
          '--root',
          airRoot,
          '--adapter',
          'dry-run',
          '--strict-map',
          '--require-proof',
          '--no-soak',
          '--json',
        ],
        { encoding: 'utf8' }
      );
      const okPayload = JSON.parse(okAirRaw) as { status: string; slotOrder: string[] };
      expect(okPayload.status).toBe('LANDED');
      expect(okPayload.slotOrder).toEqual(['core', 'app']);
    } finally {
      fs.rmSync(airRoot, { recursive: true, force: true });
    }
  });

  it('enforces pre-publish OPSEC, privacy, and professionalism gate across all tracked files and Tower Git refs', () => {
    // 1. Dynamically resolve local runtime identifiers (never hardcoded in tracked code)
    const runtimeUser = os.userInfo().username;
    const rawHost = os.hostname();
    const shortHost = rawHost.replace(/\.local$/i, '');
    let gitEmail = '';
    try {
      gitEmail = execFileSync('git', ['config', '--get', 'user.email'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    } catch {}

    const trackedFiles = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split(/\r?\n/)
      .filter((rel) => rel.length > 0 && rel !== 'pnpm-lock.yaml');

    const ALLOWED_EMAIL_DOMAINS = new Set(['example.com', 'fly-by-wire.local', 'fbw.local']);
    const informalTermRe = new RegExp(`\\b${['dog', 'food'].join('')}\\w*\\b`, 'i');
    const disclosureRe = new RegExp(
      `\\b(?:${['api', 'token'].join('_')}|${['private', 'ipv4'].join('_')}|${['secret', 'key'].join('_')}|${['cs', 'rf'].join('')}|${['p', 'ii'].join('')}|email)\\s*:\\s*\\d+`,
      'i'
    );
    const structuralRules: readonly RegExp[] = [
      /\/(?:Users|home)\/[A-Za-z0-9._-]+\//,
      /[A-Z]:\\Users\\[A-Za-z0-9._-]+\\/,
      /\/Applications\/[^\s'"`]+\.app\//,
      /~\/code\//,
      /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})\b/,
      /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,})\b/,
      /-----BEGIN (?:RSA|OPENSSH|EC|PGP) PRIVATE KEY-----/,
      disclosureRe,
      informalTermRe,
    ];
    const emailRe = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

    const violations: string[] = [];
    for (const rel of trackedFiles) {
      const abs = path.join(REPO_ROOT, rel);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      const content = fs.readFileSync(abs, 'utf8');

      for (const pat of structuralRules) {
        if (pat.test(content)) {
          violations.push(rel);
          break;
        }
      }

      const contentLower = content.toLowerCase();
      if (gitEmail && contentLower.includes(gitEmail.toLowerCase())) {
        violations.push(rel);
      }

      if (runtimeUser.length >= 3) {
        const userHomeRe = new RegExp(`(?:/Users/|/home/|C:\\\\\\\\Users\\\\\\\\)${runtimeUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
        if (userHomeRe.test(content)) violations.push(rel);
      }

      if (shortHost.length >= 5 && !/^(localhost|runner|github|ubuntu|macos)/i.test(shortHost)) {
        if (contentLower.includes(rawHost.toLowerCase()) || contentLower.includes(shortHost.toLowerCase())) {
          violations.push(rel);
        }
      }

      for (const match of content.matchAll(emailRe)) {
        const domain = (match[1] ?? '').toLowerCase();
        if (!ALLOWED_EMAIL_DOMAINS.has(domain)) {
          violations.push(rel);
          break;
        }
      }
    }

    // Binary compliance assertion (zero sensitive-category disclosures)
    expect([...new Set(violations)]).toEqual([]);

    // 2. Runtime host ID hides raw machine hostname and Tower Git ref never stores absolute local paths
    const prevHostId = process.env['FBW_HOST_ID'];
    delete process.env['FBW_HOST_ID'];
    try {
      const derivedHost = getCurrentHostId();
      expect(derivedHost).toMatch(/^host-[0-9a-f]{12}$/);
      if (shortHost.length >= 4) {
        expect(derivedHost.toLowerCase()).not.toContain(shortHost.toLowerCase());
      }
    } finally {
      if (prevHostId !== undefined) process.env['FBW_HOST_ID'] = prevHostId;
    }

    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-opsec-tower-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: tmpRepo, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: tmpRepo, stdio: 'pipe' });
      fs.writeFileSync(path.join(tmpRepo, 'README.md'), 'ok\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: tmpRepo, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, stdio: 'pipe' });

      const tower = new ControlTower(tmpRepo);
      const clr = tower.requestClearance({
        flightId: 'opsec-check',
        flightName: 'opsec_check',
        irHash: '0'.repeat(64),
        mapHash: null,
        zones: ['README.md'],
        upstreamZones: [],
        baseSha: 'HEAD',
      });
      expect(clr.decision).toBe('CLEARED');
      const refPayload = execFileSync('git', ['show', 'refs/fbw/tower'], { cwd: tmpRepo, encoding: 'utf8' });
      const parsedRef = JSON.parse(refPayload) as { repoRoot: string };
      expect(parsedRef.repoRoot).toBe('.');
      expect(refPayload).not.toContain(tmpRepo);
      expect(refPayload.toLowerCase()).not.toContain(rawHost.toLowerCase());
      if (shortHost.length >= 5 && !/^(localhost|runner|github|ubuntu|macos)/i.test(shortHost)) {
        expect(refPayload.toLowerCase()).not.toContain(shortHost.toLowerCase());
      }
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }

    // 3. Live repository refs/fbw/tower (when present) must also be sanitized (zero hostnames or local paths)
    let liveTowerOid = '';
    try {
      liveTowerOid = execFileSync('git', ['rev-parse', '--verify', 'refs/fbw/tower'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {}
    if (liveTowerOid) {
      let liveTowerPayload = '';
      try {
        liveTowerPayload = execFileSync('git', ['show', `${liveTowerOid}:tower-state.json`], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch {
        liveTowerPayload = execFileSync('git', ['show', liveTowerOid], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      }
      const liveParsed = JSON.parse(liveTowerPayload) as { repoRoot: string };
      expect(liveParsed.repoRoot).toBe('.');
      expect(liveTowerPayload).not.toMatch(/\/(?:Users|home)\/[A-Za-z0-9._-]+\//);
      expect(liveTowerPayload).not.toMatch(/[A-Z]:\\Users\\[A-Za-z0-9._-]+\\/);
      if (shortHost.length >= 5 && !/^(localhost|runner|github|ubuntu|macos)/i.test(shortHost)) {
        expect(liveTowerPayload.toLowerCase()).not.toContain(rawHost.toLowerCase());
        expect(liveTowerPayload.toLowerCase()).not.toContain(shortHost.toLowerCase());
      }
      if (gitEmail) {
        expect(liveTowerPayload.toLowerCase()).not.toContain(gitEmail.toLowerCase());
      }
    }
  });
});

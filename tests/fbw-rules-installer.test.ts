import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlTower, FBW_VERSION } from '../src/index.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const RULE_PATH = path.join(REPO_ROOT, 'rules', 'git-fly.md');
const INSTALLER_PATH = path.join(REPO_ROOT, 'scripts', 'install-git-fly.sh');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Generic git fly rules & portable end-to-end installer', () => {
  it('ships valid, token-budgeted generic rules/git-fly.md with zero leaks or legacy refs', () => {
    expect(fs.existsSync(RULE_PATH)).toBe(true);
    const buf = fs.readFileSync(RULE_PATH);
    expect(buf.length).toBeLessThanOrEqual(4000);

    const text = buf.toString('utf8');
    // Valid Antigravity snake_case YAML frontmatter for ~/.gemini/config/rules/*.md
    expect(text).toMatch(/^---\r?\ntrigger: always_on\r?\ndescription: ".+"\r?\n---\r?\n/);
    expect(text).toContain('Tier 0');
    expect(text).toContain('Tier 1');
    expect(text).toContain('Tier 2');
    expect(text).toContain('git fly tower clear');
    expect(text).toContain('git fly tower renew');
    expect(text).toContain('git fly tower run');
    expect(text).toContain('git fly tower release');
    expect(text).toContain('--wait');
    expect(text).toContain('git fly prove');
    expect(text).toContain('git fly verify');
    expect(text).toContain('--lease-ttl');
    expect(text).not.toContain('/Users/');
    expect(text).not.toMatch(/\bmcp\b|claude-plugin|lock-guard\.sh|PreToolUse/i);
    expect(text).not.toMatch(/\bfbw (init|hooks|verify|map-check|map-sync|prove|check|compile|run|trace|tower|airspace)\b/);
  });

  it('installs shims, global/repo rules, bootstraps a repo, enforces Tower HOLD + lock hooks, and cleanly uninstalls', () => {
    expect(fs.statSync(INSTALLER_PATH).mode & 0o111).not.toBe(0);

    const fakeHome = makeTempDir('git-fly-home-');
    const binDir = path.join(fakeHome, '.local', 'bin');
    const repo = makeTempDir('git-fly-repo-');

    // Seed pre-existing user instructions in Claude & Codex files to prove non-destructive preservation
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.claude', 'CLAUDE.md'), '# Existing Claude Rules\nKeep me.\n', 'utf8');
    fs.writeFileSync(path.join(fakeHome, '.codex', 'AGENTS.md'), '# Existing Codex Rules\nKeep me too.\n', 'utf8');

    // Seed a real Git repo with a code file + locked spec file
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: repo, stdio: 'pipe' });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests', 'spec'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const answer = 42;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tests', 'spec', 'contract.test.ts'), 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    const env = {
      ...process.env,
      HOME: fakeHome,
      PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
    };

    // 1. Run end-to-end installer
    const out = execFileSync(
      INSTALLER_PATH,
      ['--bin-dir', binDir, '--all-rules', '--repo-rules', repo, '--init', repo],
      { env, encoding: 'utf8' }
    );
    expect(out).toContain(`@yneves/fbw ${FBW_VERSION}`);

    // Verify byte-identical Antigravity global & repo rules
    const agyRule = path.join(fakeHome, '.gemini', 'config', 'rules', 'git-fly.md');
    const repoRule = path.join(repo, '.agents', 'rules', 'git-fly.md');
    expect(fs.readFileSync(agyRule, 'utf8')).toBe(fs.readFileSync(RULE_PATH, 'utf8'));
    expect(fs.readFileSync(repoRule, 'utf8')).toBe(fs.readFileSync(RULE_PATH, 'utf8'));

    // Verify Claude & Codex files preserved user lines + stripped YAML frontmatter
    const claudeMd = fs.readFileSync(path.join(fakeHome, '.claude', 'CLAUDE.md'), 'utf8');
    const codexMd = fs.readFileSync(path.join(fakeHome, '.codex', 'AGENTS.md'), 'utf8');
    expect(claudeMd).toContain('Keep me.');
    expect(claudeMd).toContain('<!-- fbw:git-fly:start -->');
    expect(claudeMd).not.toContain('trigger: always_on');
    expect(codexMd).toContain('Keep me too.');
    expect(codexMd).toContain('<!-- fbw:git-fly:start -->');

    // 2. Idempotent re-run must not duplicate marker blocks
    execFileSync(INSTALLER_PATH, ['--bin-dir', binDir, '--all-rules'], { env, encoding: 'utf8' });
    const claudeAfter = fs.readFileSync(path.join(fakeHome, '.claude', 'CLAUDE.md'), 'utf8');
    expect(claudeAfter.match(/<!-- fbw:git-fly:start -->/g)).toHaveLength(1);

    // 3. Installed `git fly` shim works natively via Git subcommand dispatch
    const verJson = JSON.parse(execFileSync('git', ['fly', '--version', '--json'], { env, encoding: 'utf8' })) as {
      version: string;
    };
    expect(verJson.version).toBe(FBW_VERSION);

    // 4. Mutual exclusion via live CLI `git fly tower clear` -> CLEARED -> HOLD -> release -> CLEARED
    const firstCli = JSON.parse(
      execFileSync(
        'git',
        ['fly', 'tower', 'clear', 'agent-1', '--zones', 'src_core', '--lease-ttl', '60000', '--repo', repo, '--json'],
        { env, encoding: 'utf8' }
      )
    ) as { decision: string };
    expect(firstCli.decision).toBe('CLEARED');

    let secondHeld = false;
    try {
      execFileSync(
        'git',
        ['fly', 'tower', 'clear', 'agent-2', '--zones', 'src_core', '--lease-ttl', '60000', '--repo', repo, '--json'],
        { env, encoding: 'utf8', stdio: 'pipe' }
      );
    } catch (err) {
      const stdout = String((err as { stdout?: Buffer | string }).stdout ?? '');
      const parsed = JSON.parse(stdout) as { decision: string; blockers: { flightId: string }[] };
      expect(parsed.decision).toBe('HOLD');
      expect(parsed.blockers.map((b) => b.flightId)).toContain('agent-1');
      secondHeld = true;
    }
    expect(secondHeld).toBe(true);

    // Disjoint zone clears concurrently
    const thirdCli = JSON.parse(
      execFileSync(
        'git',
        ['fly', 'tower', 'clear', 'agent-3', '--zones', 'docs', '--lease-ttl', '60000', '--repo', repo, '--json'],
        { env, encoding: 'utf8' }
      )
    ) as { decision: string };
    expect(thirdCli.decision).toBe('CLEARED');

    execFileSync('git', ['fly', 'tower', 'release', 'agent-1', '--repo', repo, '--json'], { env, encoding: 'utf8' });
    execFileSync('git', ['fly', 'tower', 'release', 'agent-3', '--repo', repo, '--json'], { env, encoding: 'utf8' });
    expect(new ControlTower(repo).getStatus().clearances).toHaveLength(0);

    // 5. Installed pre-commit hook blocks staged edit to locked spec file
    fs.writeFileSync(path.join(repo, 'tests', 'spec', 'contract.test.ts'), 'export const ok = false;\n', 'utf8');
    execFileSync('git', ['add', 'tests/spec/contract.test.ts'], { cwd: repo, env, stdio: 'pipe' });
    expect(() => execFileSync('git', ['commit', '-m', 'touch locked spec'], { cwd: repo, env, stdio: 'pipe' })).toThrow();
    execFileSync('git', ['checkout', '--', 'tests/spec/contract.test.ts'], { cwd: repo, env, stdio: 'pipe' });
    execFileSync('git', ['reset', 'HEAD', 'tests/spec/contract.test.ts'], { cwd: repo, env, stdio: 'pipe' });

    // 6. Clean uninstall removes shims + AGY/repo rule files and strips ONLY managed blocks
    execFileSync(INSTALLER_PATH, ['--bin-dir', binDir, '--uninstall', '--all-rules', '--repo-rules', repo], {
      env,
      encoding: 'utf8',
    });
    expect(fs.existsSync(path.join(binDir, 'git-fly'))).toBe(false);
    expect(fs.existsSync(path.join(binDir, 'fbw'))).toBe(false);
    expect(fs.existsSync(agyRule)).toBe(false);
    expect(fs.existsSync(repoRule)).toBe(false);
    const claudeCleaned = fs.readFileSync(path.join(fakeHome, '.claude', 'CLAUDE.md'), 'utf8');
    expect(claudeCleaned).toContain('Keep me.');
    expect(claudeCleaned).not.toContain('fbw:git-fly:start');
    const codexCleaned = fs.readFileSync(path.join(fakeHome, '.codex', 'AGENTS.md'), 'utf8');
    expect(codexCleaned).toContain('Keep me too.');
    expect(codexCleaned).not.toContain('fbw:git-fly:start');
  });

  it('supports path-prefix overlap, sibling parallelism, --wait handoff, renew, and auto-releasing tower run', async () => {
    const repo = makeTempDir('git-fly-coord-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: repo, stdio: 'pipe' });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const b = 2;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    const tower = new ControlTower(repo);
    // 1. Disjoint sibling files clear concurrently; ancestor dir overlaps child file; auth vs auth_v2 stays disjoint
    const c1 = tower.requestClearance({
      flightId: 'lane-a',
      flightName: 'lane-a',
      irHash: '0'.repeat(64),
      mapHash: null,
      zones: ['src/a.ts', 'auth'],
      upstreamZones: [],
      baseSha: 'HEAD',
      ttlMs: 60_000,
    });
    expect(c1.decision).toBe('CLEARED');

    const c2 = tower.requestClearance({
      flightId: 'lane-b',
      flightName: 'lane-b',
      irHash: '0'.repeat(64),
      mapHash: null,
      zones: ['src/b.ts', 'auth_v2'],
      upstreamZones: [],
      baseSha: 'HEAD',
      ttlMs: 60_000,
    });
    expect(c2.decision).toBe('CLEARED');

    const ancestorHold = tower.requestClearance({
      flightId: 'lane-parent',
      flightName: 'lane-parent',
      irHash: '0'.repeat(64),
      mapHash: null,
      zones: ['src'],
      upstreamZones: [],
      baseSha: 'HEAD',
      ttlMs: 60_000,
    });
    expect(ancestorHold.decision).toBe('HOLD');
    expect(ancestorHold.blockers.map((b) => b.flightId).sort()).toEqual(['lane-a', 'lane-b']);

    // 2. CLI `tower renew` extends TTL
    const beforeExp = c1.clearance!.expiresAtMs;
    const cliBin = path.join(REPO_ROOT, 'bin', 'git-fly.ts');
    const renewOut = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'renew', 'lane-a', '--lease-ttl', '120000', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; clearance: { expiresAtMs: number } };
    expect(renewOut.ok).toBe(true);
    expect(renewOut.clearance.expiresAtMs).toBeGreaterThan(beforeExp);

    // 3. CLI `tower clear --wait` acquires automatically once blockers release
    const waitPromise = new Promise<{ code: number; stdout: string }>((resolve) => {
      execFile(
        process.execPath,
        [
          cliBin,
          'tower',
          'clear',
          'lane-parent',
          '--zones',
          'src',
          '--lease-ttl',
          '60000',
          '--wait',
          '--wait-timeout',
          '5000',
          '--poll-ms',
          '50',
          '--repo',
          repo,
          '--json',
        ],
        (err, stdout) => {
          resolve({ code: err ? 1 : 0, stdout });
        }
      );
    });
    setTimeout(() => {
      tower.releaseClearance('lane-a', 'RELEASED');
      tower.releaseClearance('lane-b', 'RELEASED');
    }, 150);
    const waited = await waitPromise;
    expect(waited.code).toBe(0);
    const waitedJson = JSON.parse(waited.stdout) as { decision: string; clearance: { flightId: string } };
    expect(waitedJson.decision).toBe('CLEARED');
    expect(waitedJson.clearance.flightId).toBe('lane-parent');

    // 4. CLI `tower run` waits for blocker, runs command, propagates non-zero exit, and ALWAYS releases clearance
    const runPromise = new Promise<{ code: number }>((resolve) => {
      execFile(
        process.execPath,
        [
          cliBin,
          'tower',
          'run',
          'land-step',
          '--zones',
          'src/a.ts',
          '--lease-ttl',
          '60000',
          '--wait-timeout',
          '5000',
          '--poll-ms',
          '50',
          '--repo',
          repo,
          '--',
          process.execPath,
          '-e',
          'process.exit(7)',
        ],
        (err) => {
          const exitCode = (err as { code?: number } | null)?.code ?? 0;
          resolve({ code: typeof exitCode === 'number' ? exitCode : 1 });
        }
      );
    });
    setTimeout(() => {
      tower.releaseClearance('lane-parent', 'RELEASED');
    }, 150);
    const runRes = await runPromise;
    expect(runRes.code).toBe(7);
    expect(tower.getStatus().clearances).toHaveLength(0);
  });
});

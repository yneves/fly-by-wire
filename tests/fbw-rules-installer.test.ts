import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildGitSshMuxEnv,
  ControlTower,
  FBW_VERSION,
  GitNativeTowerStore,
  GitRemoteCasTowerStore,
  isBlanketTopLevelZone,
  readCommitReceiptNote,
  verifyCommit,
  verifyReceiptSignature,
} from '../src/index.ts';
import { listRepoFiles, matchGlob } from '../src/globs.ts';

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
    expect(text).toContain('git fly tower land');
    expect(text).toContain('git fly tower release');
    expect(text).toContain('--replace');
    expect(text).toContain('--wait');
    expect(text).toContain('git fly prove');
    expect(text).toContain('git fly verify');
    expect(text).toContain('git fly attest');
    expect(text).toContain('git fly init --attest');
    expect(text).toContain('.fly/repo.map.fbw');
    expect(text).toContain('.fly/repo.envelope.fbw');
    expect(text).toContain('--attest --sign');
    expect(text).toContain('.fly/gates.json');
    expect(text).toContain('.fly/allowed_signers');
    expect(text).toContain('--require-signed');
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
    expect(fs.existsSync(path.join(repo, '.fly', 'repo.map.fbw'))).toBe(true);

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
        ['fly', 'tower', 'clear', 'agent-2', '--zones', 'src_core', '--lease-ttl', '60000', '--no-wait', '--repo', repo, '--json'],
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

  it('closes all 11 retrospective defects (P0-1..P2-3): LOC exclusions, waiters/fairness, idempotent release, --replace, exclusions, worktree repoRoot, heartbeat, tower land, tower log, defaults', async () => {
    const cliBin = path.join(REPO_ROOT, 'bin', 'git-fly.ts');
    const repo = makeTempDir('git-fly-retro-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: repo, stdio: 'pipe' });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'fbw'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const b = 2;\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'src/generated.ts fbw-ignore-loc\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'fbw', 'repo.envelope.fbw'),
      'envelope repo {\n  tension <= 3\n  measure <= 20 loc\n  budget <= $25.00\n  vote >= 2 dissimilar\n}\n',
      'utf8'
    );
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    // P0-1: pre-commit excludes dist/, lockfiles, and .gitattributes fbw-ignore-loc; advisory by default, strict with --strict-loc
    fs.writeFileSync(path.join(repo, 'dist', 'bundle.js'), Array.from({ length: 100 }, (_, i) => `const x${i}=${i};`).join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'generated.ts'), Array.from({ length: 100 }, (_, i) => `export const g${i}=${i};`).join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    execFileSync('git', ['add', 'dist/bundle.js', 'src/generated.ts', 'src/a.ts'], { cwd: repo, stdio: 'pipe' });
    const locIgnoredJson = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'hooks', 'pre-commit', '--repo', repo, '--strict-loc', '--json'], { encoding: 'utf8' })
    ) as { ok: boolean; warnings?: string[] };
    expect(locIgnoredJson.ok).toBe(true);

    // Real code > 20 LOC: advisory pass by default, hard-block with --strict-loc
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), Array.from({ length: 40 }, (_, i) => `export const a${i}=${i};`).join('\n') + '\n', 'utf8');
    execFileSync('git', ['add', 'src/a.ts'], { cwd: repo, stdio: 'pipe' });
    const advisoryJson = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'hooks', 'pre-commit', '--repo', repo, '--json'], { encoding: 'utf8' })
    ) as { ok: boolean; warnings?: string[] };
    expect(advisoryJson.ok).toBe(true);
    expect(advisoryJson.warnings?.length).toBe(1);

    let strictBlocked = false;
    try {
      execFileSync(process.execPath, [cliBin, 'hooks', 'pre-commit', '--repo', repo, '--strict-loc', '--json'], { stdio: 'pipe' });
    } catch {
      strictBlocked = true;
    }
    expect(strictBlocked).toBe(true);
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['clean', '-fd'], { cwd: repo, stdio: 'pipe' });

    // P1-2: Linked worktree never poisons canonical TowerState.repoRoot
    const wtDir = path.join(makeTempDir('git-fly-wt-'), 'linked-lane');
    execFileSync('git', ['worktree', 'add', '-b', 'wt-test', wtDir], { cwd: repo, stdio: 'pipe' });
    try {
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'clear', 'wt-flight', '--zones', 'src/a.ts', '--lease-ttl', '60000', '--repo', wtDir],
        { encoding: 'utf8' }
      );
      const st = JSON.parse(
        execFileSync(process.execPath, [cliBin, 'tower', 'status', '--repo', repo, '--json'], { encoding: 'utf8' })
      ) as { repoRoot: string };
      expect(fs.realpathSync(st.repoRoot)).toBe(fs.realpathSync(repo));
      execFileSync(process.execPath, [cliBin, 'tower', 'release', 'wt-flight', '--repo', repo], { encoding: 'utf8' });
    } finally {
      execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repo, stdio: 'pipe' });
    }

    // P0-3: Idempotent `tower release` exits 0 when missing/expired (`--strict` exits 1), and `tower renew --zones` re-acquires
    const idemRel = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'release', 'already-gone', '--repo', repo, '--json'], { encoding: 'utf8' })
    ) as { ok: boolean; alreadyReleased: boolean };
    expect(idemRel.ok).toBe(true);
    expect(idemRel.alreadyReleased).toBe(true);

    let strictRelFailed = false;
    try {
      execFileSync(process.execPath, [cliBin, 'tower', 'release', 'already-gone', '--strict', '--repo', repo], { stdio: 'pipe' });
    } catch {
      strictRelFailed = true;
    }
    expect(strictRelFailed).toBe(true);

    const reacq = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'renew', 'expired-id', '--zones', 'src/a.ts', '--lease-ttl', '60000', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; reacquired: boolean; clearance: { flightId: string } };
    expect(reacq.ok).toBe(true);
    expect(reacq.reacquired).toBe(true);
    expect(reacq.clearance.flightId).toBe('expired-id');

    // P0-4: `tower run --replace` atomically hands off without self-deadlock
    execFileSync(
      process.execPath,
      [
        cliBin,
        'tower',
        'run',
        'land-expired-id',
        '--replace',
        'expired-id',
        '--zones',
        'src/a.ts',
        '--lease-ttl',
        '60000',
        '--no-wait',
        '--repo',
        repo,
        '--',
        process.execPath,
        '-e',
        'process.exit(0)',
      ],
      { encoding: 'utf8' }
    );
    expect(new ControlTower(repo).getStatus().clearances).toHaveLength(0);

    // P2-1: Default TTL is 5m (~300000ms), blanket dir warns on stderr, and `tower clear` waits by default
    const blanketRes = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
      execFile(
        process.execPath,
        [cliBin, 'tower', 'clear', 'default-ttl-flight', '--zones', 'src', '--repo', repo],
        (err, stdout, stderr) => resolve({ stdout, stderr, code: err ? 1 : 0 })
      );
    });
    expect(blanketRes.code).toBe(0);
    expect(blanketRes.stderr).toContain('[ADVISORY]');
    const ttlState = new ControlTower(repo).getStatus().clearances[0]!;
    const ttlDelta = ttlState.expiresAtMs - Date.parse(ttlState.acquiredAt);
    expect(ttlDelta).toBeGreaterThanOrEqual(290_000);
    expect(ttlDelta).toBeLessThanOrEqual(310_000);

    // P0-2 + P2-3: Active waiter visibility, renewal warning, blocker-renewed diagnostic, and fairness cap
    const waiterProc = new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [
          cliBin,
          'tower',
          'clear',
          'starved-peer',
          '--zones',
          'src/a.ts',
          '--wait-timeout',
          '4000',
          '--poll-ms',
          '50',
          '--repo',
          repo,
        ],
        (err, _stdout, stderr) => resolve({ code: err ? 1 : 0, stderr })
      );
    });
    await new Promise((r) => setTimeout(r, 250));
    const renewWithWaiter = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
      execFile(
        process.execPath,
        [cliBin, 'tower', 'renew', 'default-ttl-flight', '--lease-ttl', '60000', '--repo', repo],
        (err, stdout, stderr) => resolve({ stdout, stderr, code: err ? 1 : 0 })
      );
    });
    expect(renewWithWaiter.code).toBe(0);
    expect(renewWithWaiter.stderr).toContain('[WAITERS]');

    // Fairness cap blocks renewal when max-hold exceeded while waiters queue
    let fairnessBlocked = false;
    try {
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'renew', 'default-ttl-flight', '--lease-ttl', '60000', '--max-hold', '1', '--repo', repo],
        { stdio: 'pipe' }
      );
    } catch (err) {
      expect(String((err as { stderr?: Buffer | string }).stderr ?? '')).toContain('Fairness cap reached');
      fairnessBlocked = true;
    }
    expect(fairnessBlocked).toBe(true);

    await new Promise((r) => setTimeout(r, 150));
    execFileSync(process.execPath, [cliBin, 'tower', 'release', 'default-ttl-flight', '--repo', repo], { encoding: 'utf8' });
    const waiterDone = await waiterProc;
    expect(waiterDone.code).toBe(0);
    expect(waiterDone.stderr).toContain('[WAITING]');
    expect(waiterDone.stderr).toContain('[WAITING: BLOCKER RENEWED]');
    execFileSync(process.execPath, [cliBin, 'tower', 'release', 'starved-peer', '--repo', repo], { encoding: 'utf8' });

    // P1-3: `tower run` lease heartbeat keeps clearance alive across child running longer than TTL
    const hbRes = await new Promise<{ code: number }>((resolve) => {
      execFile(
        process.execPath,
        [
          cliBin,
          'tower',
          'run',
          'hb-flight',
          '--zones',
          'src/a.ts',
          '--lease-ttl',
          '1500',
          '--repo',
          repo,
          '--',
          process.execPath,
          '-e',
          'setTimeout(() => process.exit(0), 2200)',
        ],
        (err) => resolve({ code: err ? 1 : 0 })
      );
    });
    expect(hbRes.code).toBe(0);
    // Verify log recorded at least one RENEWED event for hb-flight (P2-2: `tower log`!)
    const hbLog = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'log', '--flight', 'hb-flight', '--limit', '10', '--repo', repo, '--json'], {
        encoding: 'utf8',
      })
    ) as Array<{ type: string; data: { decision?: string } }>;
    expect(hbLog.some((e) => e.type === 'CLEARANCE_GRANTED' && e.data.decision === 'RENEWED')).toBe(true);
    expect(new ControlTower(repo).getStatus().clearances).toHaveLength(0);

    // P1-4: Argv-safe `tower land` commits Perl/shell metacharacters literally and stages ONLY --zones files
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 42;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const b = 999;\n', 'utf8');
    execFileSync(
      process.execPath,
      [cliBin, 'tower', 'clear', 'edit-a', '--zones', 'src/a.ts', '--lease-ttl', '60000', '--repo', repo],
      { encoding: 'utf8' }
    );
    const weirdMsg = 'fix(vm): preserve $^S ${^LAST_FH} $(echo nope) `uname`';
    const landOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cliBin,
          'tower',
          'land',
          'land-a',
          '--replace',
          'edit-a',
          '--zones',
          'src/a.ts',
          '--message',
          weirdMsg,
          '--no-rebase',
          '--repo',
          repo,
          '--json',
        ],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; sha: string };
    expect(landOut.ok).toBe(true);
    expect(execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(weirdMsg);
    // Unclaimed dirty file src/b.ts must remain unstaged & uncommitted
    expect(execFileSync('git', ['status', '--short'], { cwd: repo, encoding: 'utf8' })).toContain('M src/b.ts');
    expect(new ControlTower(repo).getStatus().clearances).toHaveLength(0);

    // P1-4b: `tower land` cleanly runs `git rebase --abort` on remote conflict and releases clearance
    const bareRemote = makeTempDir('git-fly-bare-');
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareRemote, stdio: 'pipe' });
    const cloneA = makeTempDir('git-fly-clone-a-');
    const cloneB = makeTempDir('git-fly-clone-b-');
    execFileSync('git', ['clone', bareRemote, cloneA], { stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: cloneA, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: cloneA, stdio: 'pipe' });
    fs.writeFileSync(path.join(cloneA, 'conflict.txt'), 'line1\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: cloneA, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'seed'], { cwd: cloneA, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: cloneA, stdio: 'pipe' });

    execFileSync('git', ['clone', bareRemote, cloneB], { stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: cloneB, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: cloneB, stdio: 'pipe' });

    // Diverging edits on same line in cloneA (pushed) vs cloneB (landed)
    fs.writeFileSync(path.join(cloneA, 'conflict.txt'), 'from-A\n', 'utf8');
    execFileSync('git', ['commit', '-am', 'update from A'], { cwd: cloneA, stdio: 'pipe' });
    execFileSync('git', ['push'], { cwd: cloneA, stdio: 'pipe' });

    fs.writeFileSync(path.join(cloneB, 'conflict.txt'), 'from-B\n', 'utf8');
    let conflictLandFailed = false;
    try {
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'land', 'land-conflict', '--zones', 'conflict.txt', '--message', 'from B', '--push', '--repo', cloneB, '--json'],
        { stdio: 'pipe', encoding: 'utf8' }
      );
    } catch (err) {
      const parsed = JSON.parse(String((err as { stdout?: Buffer | string }).stdout ?? '{}')) as {
        ok: boolean;
        abortedRebase: boolean;
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.abortedRebase).toBe(true);
      conflictLandFailed = true;
    }
    expect(conflictLandFailed).toBe(true);
    // Repo must NOT be left stuck mid-rebase and tower lock must be released
    expect(fs.existsSync(path.join(cloneB, '.git', 'rebase-merge'))).toBe(false);
    expect(fs.existsSync(path.join(cloneB, '.git', 'rebase-apply'))).toBe(false);
    expect(new ControlTower(cloneB).getStatus().clearances).toHaveLength(0);

    // P1-1: Native fail-closed exclusion via ~/.config/git-fly/exclude & FBW_EXCLUDE_PATHS + installer local block preservation
    const exclHome = makeTempDir('git-fly-excl-home-');
    const exclRepo = makeTempDir('git-fly-excl-repo-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: exclRepo, stdio: 'pipe' });
    fs.mkdirSync(path.join(exclHome, '.config', 'git-fly'), { recursive: true });
    fs.writeFileSync(path.join(exclHome, '.config', 'git-fly', 'exclude'), `${exclRepo}\n`, 'utf8');
    let excludedBlocked = false;
    try {
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'clear', 'blocked', '--zones', 'src/a.ts', '--repo', exclRepo],
        { env: { ...process.env, HOME: exclHome }, stdio: 'pipe' }
      );
    } catch (err) {
      expect(String((err as { stderr?: Buffer | string }).stderr ?? '')).toContain('E_EXCLUDED_REPO');
      excludedBlocked = true;
    }
    expect(excludedBlocked).toBe(true);
    expect(fs.existsSync(path.join(exclRepo, '.git', 'fbw-tower'))).toBe(false);

    // Installer preserves <!-- fbw:local:start --> ... <!-- fbw:local:end --> on upgrade
    const localBlock = '<!-- fbw:local:start -->\n## Local Exclusions\n- Never run in excluded client repos.\n<!-- fbw:local:end -->\n';
    const instRule = path.join(exclHome, '.gemini', 'config', 'rules', 'git-fly.md');
    fs.mkdirSync(path.dirname(instRule), { recursive: true });
    fs.writeFileSync(instRule, `${fs.readFileSync(RULE_PATH, 'utf8')}\n${localBlock}`, 'utf8');
    execFileSync(INSTALLER_PATH, ['--home', exclHome, '--agy'], {
      env: { ...process.env, HOME: exclHome, PATH: `${path.join(exclHome, '.local', 'bin')}:${process.env['PATH'] ?? ''}` },
      encoding: 'utf8',
    });
    const upgraded = fs.readFileSync(instRule, 'utf8');
    expect(upgraded).toContain('<!-- fbw:local:start -->');
    expect(upgraded).toContain('Never run in excluded client repos.');

    // Round 2 regression tests for G1..G6:
    // G1: `tower land` uses `--only -- <zones>` so pre-staged unrelated files are NEVER committed, and intent-added files are cleaned on failure
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const b = 777;\n', 'utf8');
    execFileSync('git', ['add', 'src/b.ts'], { cwd: repo, stdio: 'pipe' }); // unrelated pre-staged file in index!
    fs.writeFileSync(path.join(repo, 'src', 'new-only.ts'), 'export const n = 1;\n', 'utf8');
    const isolatedLand = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'land', 'land-only-new', '--zones', 'src/new-only.ts', '--message', 'feat: isolated new file', '--no-rebase', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean };
    expect(isolatedLand.ok).toBe(true);
    const committedFiles = execFileSync('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], { cwd: repo, encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(committedFiles).toEqual(['src/new-only.ts']);
    // Unrelated pre-staged src/b.ts remains staged and uncommitted!
    expect(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('src/b.ts');
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: repo, stdio: 'pipe' });

    // G2: `-z` numstat & check-attr correctly ignore renamed generated/dist files and non-ASCII ignored paths under --strict-loc
    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'dist', 'old.js'), Array.from({ length: 40 }, (_, i) => `const o${i}=${i};`).join('\n') + '\n', 'utf8');
    execFileSync('git', ['add', 'dist/old.js'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'seed dist/old.js'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['mv', 'dist/old.js', 'dist/new.js'], { cwd: repo, stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, 'dist', 'new.js'), Array.from({ length: 60 }, (_, i) => `const o${i}=${i};`).join('\n') + '\n', 'utf8');
    execFileSync('git', ['add', 'dist/new.js'], { cwd: repo, stdio: 'pipe' });
    const renamedCheck = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'hooks', 'pre-commit', '--repo', repo, '--strict-loc', '--json'], { encoding: 'utf8' })
    ) as { ok: boolean };
    expect(renamedCheck.ok).toBe(true);
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: repo, stdio: 'pipe' });

    // G3: Linked worktree located outside an excluded repo still fails closed with E_EXCLUDED_REPO, and airspace --root is checked
    execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: exclRepo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: exclRepo, stdio: 'pipe' });
    fs.writeFileSync(path.join(exclRepo, 'README.md'), 'excluded\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: exclRepo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: exclRepo, stdio: 'pipe' });
    const exclWt = path.join(makeTempDir('git-fly-excl-wt-'), 'outside-wt');
    execFileSync('git', ['worktree', 'add', '-b', 'wt-excl', exclWt], { cwd: exclRepo, stdio: 'pipe' });
    try {
      let wtBlocked = false;
      try {
        execFileSync(
          process.execPath,
          [cliBin, 'tower', 'clear', 'blocked-wt', '--zones', 'README.md', '--repo', exclWt],
          { env: { ...process.env, HOME: exclHome }, stdio: 'pipe' }
        );
      } catch (err) {
        expect(String((err as { stderr?: Buffer | string }).stderr ?? '')).toContain('E_EXCLUDED_REPO');
        wtBlocked = true;
      }
      expect(wtBlocked).toBe(true);
      expect(fs.existsSync(path.join(exclRepo, '.git', 'fbw-tower'))).toBe(false);
    } finally {
      execFileSync('git', ['worktree', 'remove', '--force', exclWt], { cwd: exclRepo, stdio: 'pipe' });
    }
    let airspaceRootBlocked = false;
    try {
      execFileSync(
        process.execPath,
        [cliBin, 'airspace', 'check', path.join(REPO_ROOT, 'examples', 'airspace.fbw'), '--root', exclRepo],
        { env: { ...process.env, HOME: exclHome }, stdio: 'pipe' }
      );
    } catch (err) {
      expect(String((err as { stderr?: Buffer | string }).stderr ?? '')).toContain('E_EXCLUDED_REPO');
      airspaceRootBlocked = true;
    }
    expect(airspaceRootBlocked).toBe(true);

    // G4: isBlanketTopLevelZone detects `.`, `./`, `src/**`, `tests/*` while allowing narrow leaf paths
    expect(isBlanketTopLevelZone('.')).toBe(true);
    expect(isBlanketTopLevelZone('./')).toBe(true);
    expect(isBlanketTopLevelZone('src/**')).toBe(true);
    expect(isBlanketTopLevelZone('tests/*')).toBe(true);
    expect(isBlanketTopLevelZone('src/tower.ts')).toBe(false);

    // G5 + G6: waitForClearance throttles waiter upserts AND GitNativeTowerStore.withTransaction skips disk writes on no-op HOLD polls
    const throttleStore = new GitNativeTowerStore(repo);
    const throttleTower = new ControlTower(repo, throttleStore);
    throttleTower.requestClearance({
      flightId: 'hold-blocker',
      flightName: 'hold-blocker',
      irHash: '0'.repeat(64),
      mapHash: null,
      zones: ['src/a.ts'],
      upstreamZones: [],
      baseSha: 'HEAD',
      ttlMs: 60_000,
    });
    const renameSpy = vi.spyOn(fs, 'renameSync');
    try {
      let pollAttempts = 0;
      const waitThrottleRes = await throttleTower.waitForClearance(
        {
          flightId: 'throttled-waiter',
          flightName: 'throttled-waiter',
          irHash: '0'.repeat(64),
          mapHash: null,
          zones: ['src/a.ts'],
          upstreamZones: [],
          baseSha: 'HEAD',
          ttlMs: 60_000,
        },
        {
          timeoutMs: 800,
          pollMs: 40,
          onHold: () => {
            pollAttempts += 1;
          },
        }
      );
      expect(waitThrottleRes.decision).toBe('HOLD');
      expect(pollAttempts).toBeGreaterThanOrEqual(5);
      // Across >=5 HOLD poll ticks, state.json is written ONLY twice: 1 initial waiter register + 1 finally waiter removal (0 per-tick writes)
      const stateWrites = renameSpy.mock.calls.filter((args) => args[1] === throttleStore.statePath).length;
      expect(stateWrites).toBe(2);
    } finally {
      renameSpy.mockRestore();
      throttleTower.releaseClearance('hold-blocker', 'RELEASED');
    }
  }, 30_000);

  it('implements all 7 next-gen improvements: lane open/list/land/clean, owner/pid/handoff, zero-DSL receipts, lazy CLI startup, map-sync --apply, tower fleet, and tower check', async () => {
    const cliBin = path.join(REPO_ROOT, 'bin', 'git-fly.ts');
    const repo = makeTempDir('git-fly-nextgen-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: repo, stdio: 'pipe' });
    fs.mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'app'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests', 'spec'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'fbw'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'core', 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'app', 'main.ts'), 'export const app = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tests', 'spec', 'lock.test.ts'), 'export const locked = true;\n', 'utf8');
    const mapFile = path.join(repo, 'fbw', 'repo.map.fbw');
    fs.writeFileSync(
      mapFile,
      `map nextgen_map {
  zone core [
    "src/core/math.ts"
  ] tier contract
  zone app [
    "src/app/main.ts"
  ] tier internal
  zone specs [
    "tests/spec/lock.test.ts"
  ] tier contract restricted

  beacon unit_suite kind det covers [core, app]
}
`,
      'utf8'
    );
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    // #2 Session ownership, dead-PID reaping & atomic handoff
    execFileSync(
      process.execPath,
      [cliBin, 'tower', 'clear', 'owned-1', '--zones', 'src/core/math.ts', '--owner', 'sess-A', '--lease-ttl', '60000', '--repo', repo],
      { encoding: 'utf8' }
    );
    // Wrong owner cannot renew, release, or --replace
    expect(() =>
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'renew', 'owned-1', '--owner', 'sess-B', '--repo', repo],
        { stdio: 'pipe' }
      )
    ).toThrow();
    expect(() =>
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'release', 'owned-1', '--owner', 'sess-B', '--repo', repo],
        { stdio: 'pipe' }
      )
    ).toThrow();
    expect(() =>
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'clear', 'stealer', '--replace', 'owned-1', '--zones', 'src/core/math.ts', '--owner', 'sess-B', '--no-wait', '--repo', repo],
        { stdio: 'pipe' }
      )
    ).toThrow();

    // Atomic parent-to-child handoff
    const handoffRes = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'handoff', 'owned-1', '--to', 'child-1', '--owner', 'sess-A', '--to-owner', 'sess-child', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; fromFlightId: string; clearance: { flightId: string; owner: string } };
    expect(handoffRes.ok).toBe(true);
    expect(handoffRes.fromFlightId).toBe('owned-1');
    expect(handoffRes.clearance.flightId).toBe('child-1');
    expect(handoffRes.clearance.owner).toBe('sess-child');

    // #7 Fast pre-edit clearance probe (`tower check`): asymmetric coverage + owner/flight filters
    const checkOk = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'check', 'src/core/math.ts', '--flight', 'child-1', '--owner', 'sess-child', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; covered: string[]; uncovered: string[] };
    expect(checkOk.ok).toBe(true);
    expect(checkOk.covered).toEqual(['src/core/math.ts']);
    // Parent dir `src/core` is NOT covered by a clearance holding only leaf file `src/core/math.ts`
    let parentUncovered = false;
    try {
      execFileSync(process.execPath, [cliBin, 'tower', 'check', 'src/core', '--repo', repo, '--json'], { stdio: 'pipe' });
    } catch {
      parentUncovered = true;
    }
    expect(parentUncovered).toBe(true);

    // Release owned clearance via FBW_SESSION_ID env var
    execFileSync(process.execPath, [cliBin, 'tower', 'release', 'child-1', '--repo', repo], {
      env: { ...process.env, FBW_SESSION_ID: 'sess-child' },
      encoding: 'utf8',
    });

    // Dead-PID clearance is automatically reaped on read/status
    execFileSync(
      process.execPath,
      [cliBin, 'tower', 'clear', 'dead-holder', '--zones', 'src/app/main.ts', '--pid', '99999999', '--lease-ttl', '60000', '--repo', repo],
      { encoding: 'utf8' }
    );
    expect(new ControlTower(repo).getStatus().clearances).toHaveLength(0);

    // #5 Auto-applying `git fly map-sync --apply`: adds unmapped file + missing non-restricted depends edge, refuses restricted edges
    fs.writeFileSync(path.join(repo, 'src', 'core', 'util.ts'), 'export const sub = (a: number, b: number) => a - b;\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src', 'app', 'main.ts'),
      "import { add } from '../core/math.ts';\nexport const app = add(1, 2);\n",
      'utf8'
    );
    const applyRes = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'map-sync', mapFile, '--repo', repo, '--apply', '--json'], { encoding: 'utf8' })
    ) as { ok: boolean; changed: boolean; filesAdded: Array<{ file: string; zone: string }>; dependsAdded: Array<{ fromZone: string; toZone: string }> };
    expect(applyRes.ok).toBe(true);
    expect(applyRes.changed).toBe(true);
    expect(applyRes.filesAdded).toEqual([{ file: 'src/core/util.ts', zone: 'core' }]);
    expect(applyRes.dependsAdded).toEqual([{ fromZone: 'app', toZone: 'core' }]);
    // Strict map-check now passes cleanly!
    const mapCheckAfter = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'map-check', mapFile, '--repo', repo, '--strict', '--json'], { encoding: 'utf8' })
    ) as { ok: boolean };
    expect(mapCheckAfter.ok).toBe(true);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'sync map'], { cwd: repo, stdio: 'pipe' });

    // #3 Zero-DSL proof receipts on `tower land` + `git fly verify HEAD`
    fs.writeFileSync(path.join(repo, 'src', 'core', 'util.ts'), 'export const sub = (a: number, b: number) => a - b + 0;\n', 'utf8');
    const receiptLand = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cliBin,
          'tower',
          'land',
          'rcpt-1',
          '--zones',
          'src/core/util.ts',
          '--message',
          'chore: receipt land',
          '--verify-cmd',
          'true',
          '--audit-hash',
          'a1b2c3d4e5f6',
          '--no-rebase',
          '--repo',
          repo,
          '--json',
        ],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; receipt: boolean; sha: string };
    expect(receiptLand.ok).toBe(true);
    expect(receiptLand.receipt).toBe(true);
    const verifiedReceipt = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'verify', 'HEAD', '--repo', repo, '--json'], { encoding: 'utf8' })
    ) as { ok: boolean; results: Array<{ ok: boolean; hasNote: boolean; receipt?: { schema: string; auditHash: string } }> };
    expect(verifiedReceipt.ok).toBe(true);
    expect(verifiedReceipt.results[0]?.hasNote).toBe(true);
    expect(verifiedReceipt.results[0]?.receipt?.schema).toBe('fbw-receipt/v1');
    expect(verifiedReceipt.results[0]?.receipt?.auditHash).toBe('a1b2c3d4e5f6');

    // #1 Ad-hoc worktree lanes (`git fly lane open|list|land|clean`)
    const opened = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'lane', 'open', 'lane-alpha', '--zones', 'src/app/main.ts', '--owner', 'sess-L', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; lane: { id: string; worktreePath: string; branch: string } };
    expect(opened.ok).toBe(true);
    expect(fs.existsSync(opened.lane.worktreePath)).toBe(true);

    const listed = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'lane', 'list', '--repo', repo, '--json'], { encoding: 'utf8' })
    ) as { lanes: Array<{ id: string; clearanceActive: boolean }> };
    expect(listed.lanes).toHaveLength(1);
    expect(listed.lanes[0]?.id).toBe('lane-alpha');
    expect(listed.lanes[0]?.clearanceActive).toBe(true);

    // Edit inside isolated lane worktree (main repo stays untouched until `lane land`!)
    fs.writeFileSync(
      path.join(opened.lane.worktreePath, 'src', 'app', 'main.ts'),
      "import { add } from '../core/math.ts';\nexport const app = add(10, 20);\n",
      'utf8'
    );
    expect(fs.readFileSync(path.join(repo, 'src', 'app', 'main.ts'), 'utf8')).toContain('add(1, 2)');

    const landedLane = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cliBin,
          'lane',
          'land',
          'lane-alpha',
          '--message',
          'feat(app): bump add inputs',
          '--verify-cmd',
          'true',
          '--audit-hash',
          'feedface1234',
          '--owner',
          'sess-L',
          '--no-rebase',
          '--repo',
          repo,
          '--json',
        ],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; sha: string; receipt: boolean };
    expect(landedLane.ok).toBe(true);
    expect(landedLane.receipt).toBe(true);
    // Main repo now has the landed change, worktree is cleaned, clearance is released!
    expect(fs.readFileSync(path.join(repo, 'src', 'app', 'main.ts'), 'utf8')).toContain('add(10, 20)');
    expect(fs.existsSync(opened.lane.worktreePath)).toBe(false);
    expect(new ControlTower(repo).getStatus().clearances).toHaveLength(0);

    // `lane open` + `lane clean` cleans up abandoned lane cleanly
    const opened2 = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'lane', 'open', 'lane-abandon', '--zones', 'src/core/math.ts', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; lane: { worktreePath: string } };
    expect(opened2.ok).toBe(true);
    const cleaned2 = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'lane', 'clean', 'lane-abandon', '--repo', repo, '--json'], { encoding: 'utf8' })
    ) as { ok: boolean; cleaned: boolean };
    expect(cleaned2.ok).toBe(true);
    expect(fs.existsSync(opened2.lane.worktreePath)).toBe(false);
    expect(new ControlTower(repo).getStatus().clearances).toHaveLength(0);

    // #6 Cross-repo fleet dashboard (`git fly tower fleet`) skips excluded repos and reports active clearances
    const fleetRoot = makeTempDir('git-fly-fleet-');
    const fleetRepoA = path.join(fleetRoot, 'repo-a');
    const fleetRepoExcl = path.join(fleetRoot, 'excluded-client');
    for (const d of [fleetRepoA, fleetRepoExcl]) {
      fs.mkdirSync(d, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: d, stdio: 'pipe' });
    }
    execFileSync(
      process.execPath,
      [cliBin, 'tower', 'clear', 'fleet-flight', '--zones', 'README.md', '--lease-ttl', '60000', '--repo', fleetRepoA],
      { encoding: 'utf8' }
    );
    const fleetJson = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'fleet', '--root', fleetRoot, '--all', '--json'], {
        env: { ...process.env, FBW_EXCLUDE_PATHS: fleetRepoExcl },
        encoding: 'utf8',
      })
    ) as { totalRepos: number; repos: Array<{ repoRoot: string; clearances: Array<{ flightId: string }> }> };
    expect(fleetJson.totalRepos).toBe(1);
    expect(fleetJson.repos[0]?.clearances[0]?.flightId).toBe('fleet-flight');
    execFileSync(process.execPath, [cliBin, 'tower', 'release', 'fleet-flight', '--repo', fleetRepoA], { encoding: 'utf8' });

    // #4 Lazy-loaded CLI verification: `src/cli.ts` has ZERO eager static imports of heavy prover/airspace/compiler modules
    const cliSource = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli.ts'), 'utf8');
    expect(cliSource).not.toMatch(/^import\s+.*from\s+['"]\.\/(?:prover|airspace-prover|airspace-runtime|exporters|runtime|parser|ir|map)\.ts['"]/m);
  }, 30_000);

  it('closes Round 1 verification gaps (G1-G7): --bind-pid, automatic map receipts, new-zone/2-pass/syntax-general map-sync --apply, lane land failure retention, fail-fast ownership, and runtime lazy-load hooks', () => {
    const cliBin = path.join(REPO_ROOT, 'bin', 'git-fly.ts');
    const repo = makeTempDir('git-fly-r2-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: repo, stdio: 'pipe' });
    fs.mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'app'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests', 'spec'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'fbw'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'core', 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'app', 'main.ts'), "import { add } from '../core/math.ts';\nexport const app = add(1, 2);\n", 'utf8');
    fs.writeFileSync(path.join(repo, 'tests', 'spec', 'lock.test.ts'), 'export const locked = true;\n', 'utf8');
    const mapFile = path.join(repo, 'fbw', 'repo.map.fbw');
    // Intentionally uses single-string glob, single-ident depends, and trailing `# comment` (G6)
    fs.writeFileSync(
      mapFile,
      `map r2_map {
  zone core "src/core/math.ts" tier contract # core comment
  zone app "src/app/main.ts" tier internal depends core # app comment
  zone specs "tests/spec/lock.test.ts" tier contract restricted

  beacon unit_suite kind det covers [core, app]
}
`,
      'utf8'
    );
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    // G1: `--bind-pid` populates clearance.ownerPid with a positive integer
    const bindRes = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'clear', 'bind-1', '--zones', 'src/core/math.ts', '--bind-pid', '--lease-ttl', '60000', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { decision: string; clearance: { ownerPid: number | null } };
    expect(bindRes.decision).toBe('CLEARED');
    expect(typeof bindRes.clearance.ownerPid).toBe('number');
    expect(bindRes.clearance.ownerPid!).toBeGreaterThan(0);
    // Child exited so dead-PID reap removes it on next read
    expect(new ControlTower(repo).getStatus().clearances).toHaveLength(0);

    // G5: Ownership mismatch fails fast WITHOUT `--no-wait` (must not stall for 180s)
    execFileSync(
      process.execPath,
      [cliBin, 'tower', 'clear', 'owned-fast', '--zones', 'src/core/math.ts', '--owner', 'sess-A', '--lease-ttl', '60000', '--repo', repo],
      { encoding: 'utf8' }
    );
    const t0 = Date.now();
    let ownerFailFast = false;
    try {
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'clear', 'stealer-wait', '--replace', 'owned-fast', '--zones', 'src/core/math.ts', '--owner', 'sess-B', '--repo', repo],
        { stdio: 'pipe', timeout: 5000 }
      );
    } catch {
      ownerFailFast = true;
    }
    expect(ownerFailFast).toBe(true);
    expect(Date.now() - t0).toBeLessThan(4000);
    execFileSync(process.execPath, [cliBin, 'tower', 'release', 'owned-fast', '--owner', 'sess-A', '--repo', repo], { encoding: 'utf8' });

    // G2: Automatic receipt & FBW-Clearance / FBW-Map-Hash trailers when fbw/repo.map.fbw exists (no --receipt/--verify-cmd/--audit-hash)
    fs.writeFileSync(path.join(repo, 'src', 'core', 'math.ts'), 'export const add = (a: number, b: number) => a + b + 0;\n', 'utf8');
    const autoTowerLand = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'land', 'auto-rcpt', '--zones', 'src/core/math.ts', '--message', 'chore: auto map receipt', '--no-rebase', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; receipt: boolean; sha: string };
    expect(autoTowerLand.ok).toBe(true);
    expect(autoTowerLand.receipt).toBe(true);
    const autoCommitBody = execFileSync('git', ['log', '-1', '--format=%B'], { cwd: repo, encoding: 'utf8' });
    expect(autoCommitBody).toContain('FBW-Clearance:');
    expect(autoCommitBody).toContain('FBW-Map-Hash:');
    const autoVerified = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'verify', 'HEAD', '--repo', repo, '--json'], { encoding: 'utf8' })
    ) as { ok: boolean; results: Array<{ hasNote: boolean; receipt?: { schema: string; mapHash: string | null } }> };
    expect(autoVerified.ok).toBe(true);
    expect(autoVerified.results[0]?.hasNote).toBe(true);
    expect(autoVerified.results[0]?.receipt?.schema).toBe('fbw-receipt/v1');
    expect(autoVerified.results[0]?.receipt?.mapHash).toMatch(/^[0-9a-f]{64}$/);

    // G4: `lane land` failure preserves active clearance and original ownerPid (does NOT drop clearance or clobber PID)
    const laneOpen = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'lane', 'open', 'lane-keep', '--zones', 'src/app/main.ts', '--owner', 'sess-K', '--pid', String(process.pid), '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; lane: { worktreePath: string } };
    expect(laneOpen.ok).toBe(true);
    fs.writeFileSync(
      path.join(laneOpen.lane.worktreePath, 'src', 'app', 'main.ts'),
      "import { add } from '../core/math.ts';\nexport const app = add(5, 6);\n",
      'utf8'
    );
    let laneVerifyFailed = false;
    try {
      execFileSync(
        process.execPath,
        [cliBin, 'lane', 'land', 'lane-keep', '--message', 'feat: fail gate', '--verify-cmd', 'exit 1', '--owner', 'sess-K', '--no-rebase', '--repo', repo, '--json'],
        { stdio: 'pipe' }
      );
    } catch {
      laneVerifyFailed = true;
    }
    expect(laneVerifyFailed).toBe(true);
    // Worktree & active clearance with original ownerPid MUST still be intact!
    expect(fs.existsSync(laneOpen.lane.worktreePath)).toBe(true);
    const activeAfterFail = new ControlTower(repo).getStatus().clearances.find((c) => c.flightId === 'lane-keep');
    expect(activeAfterFail).toBeDefined();
    expect(activeAfterFail?.ownerPid).toBe(process.pid);

    // Now succeed `lane land` WITHOUT receipt flags -> automatic map receipt (G2) + clean release!
    const laneAutoLand = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'lane', 'land', 'lane-keep', '--message', 'feat: lane auto receipt', '--owner', 'sess-K', '--no-rebase', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; receipt: boolean };
    expect(laneAutoLand.ok).toBe(true);
    expect(laneAutoLand.receipt).toBe(true);
    const laneVerified = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'verify', 'HEAD', '--repo', repo, '--json'], { encoding: 'utf8' })
    ) as { ok: boolean; results: Array<{ hasNote: boolean; receipt?: { schema: string; mapHash: string | null } }> };
    expect(laneVerified.ok).toBe(true);
    expect(laneVerified.results[0]?.receipt?.schema).toBe('fbw-receipt/v1');
    expect(laneVerified.results[0]?.receipt?.mapHash).toMatch(/^[0-9a-f]{64}$/);
    expect(new ControlTower(repo).getStatus().clearances).toHaveLength(0);

    // G3 & G6: `map-sync --apply` patches single-glob zone + single-ident depends + trailing `#` comment,
    // creates a NEW non-restricted zone for unmatched `tools/cli.ts`, discovers 2nd-pass depends from `tools/cli.ts` -> `core`,
    // and passes strict `map-check`!
    fs.mkdirSync(path.join(repo, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'core', 'extra.ts'), 'export const mul = (a: number, b: number) => a * b;\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'tools', 'helper.ts'),
      "import { mul } from '../src/core/extra.ts';\nexport const h = mul(2, 3);\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'app', 'main.ts'),
      "import { add } from '../core/math.ts';\nimport { h } from '../../tools/helper.ts';\nexport const app = add(5, h);\n",
      'utf8'
    );
    const syncApply = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'map-sync', mapFile, '--repo', repo, '--apply', '--json'], { encoding: 'utf8' })
    ) as {
      ok: boolean;
      filesAdded: Array<{ file: string; zone: string }>;
      dependsAdded: Array<{ fromZone: string; toZone: string }>;
    };
    expect(syncApply.ok).toBe(true);
    expect(syncApply.filesAdded).toContainEqual({ file: 'src/core/extra.ts', zone: 'core' });
    expect(syncApply.filesAdded).toContainEqual({ file: 'tools/helper.ts', zone: 'tools' });
    expect(syncApply.dependsAdded).toContainEqual({ fromZone: 'tools', toZone: 'core' });
    expect(syncApply.dependsAdded).toContainEqual({ fromZone: 'app', toZone: 'tools' });
    const strictCheck = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'map-check', mapFile, '--repo', repo, '--strict', '--json'], { encoding: 'utf8' })
    ) as { ok: boolean };
    expect(strictCheck.ok).toBe(true);

    // G6b: `map-sync --apply` MUST refuse edges involving `restricted` zones
    fs.writeFileSync(
      path.join(repo, 'src', 'app', 'main.ts'),
      "import { locked } from '../../tests/spec/lock.test.ts';\nexport const app = locked;\n",
      'utf8'
    );
    const restrictedRun = spawnSync(
      process.execPath,
      [cliBin, 'map-sync', mapFile, '--repo', repo, '--apply', '--json'],
      { encoding: 'utf8' }
    );
    expect(restrictedRun.status).not.toBe(0);
    const restrictedPayload = JSON.parse(restrictedRun.stdout) as {
      ok: boolean;
      skippedRestricted: Array<{ kind: string; detail: string }>;
    };
    expect(restrictedPayload.ok).toBe(false);
    expect(restrictedPayload.skippedRestricted.length).toBeGreaterThanOrEqual(1);

    // G8 & G9: `map-sync --apply` cleanly patches multiline bracketed zones with inline/trailing `#` AND `//` comments (containing `,`, `"`, `]`, `}`) and hyphenated zone names
    const commentRepo = makeTempDir('git-fly-g8-comments-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: commentRepo, stdio: 'pipe' });
    fs.mkdirSync(path.join(commentRepo, 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(commentRepo, 'src', 'app'), { recursive: true });
    fs.mkdirSync(path.join(commentRepo, 'fbw'), { recursive: true });
    fs.writeFileSync(path.join(commentRepo, 'src', 'core', 'a.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(commentRepo, 'src', 'core', 'b.ts'), 'export const b = 2;\n', 'utf8');
    fs.writeFileSync(path.join(commentRepo, 'src', 'app', 'x.ts'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(commentRepo, 'src', 'app', 'y.ts'), 'export const y = 2;\n', 'utf8');
    const commentMap = path.join(commentRepo, 'fbw', 'repo.map.fbw');
    fs.writeFileSync(
      commentMap,
      `map comment_map {
  zone core-v1 [
    "src/core/a.ts" // inline // comment, with "quotes", ], }
  ] tier contract

  zone app [
    "src/app/x.ts" # inline # comment on last glob
    // trailing // comment, with ], } before closing bracket
    # trailing # comment line before closing bracket
  ] tier internal
}
`,
      'utf8'
    );
    const commentSync = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'map-sync', commentMap, '--repo', commentRepo, '--apply', '--json'], { encoding: 'utf8' })
    ) as { ok: boolean; filesAdded: Array<{ file: string; zone: string }> };
    expect(commentSync.ok).toBe(true);
    expect(commentSync.filesAdded).toContainEqual({ file: 'src/core/b.ts', zone: 'core-v1' });
    expect(commentSync.filesAdded).toContainEqual({ file: 'src/app/y.ts', zone: 'app' });
    const patchedText = fs.readFileSync(commentMap, 'utf8');
    expect(patchedText).toContain('// inline // comment, with "quotes", ], }');
    expect(patchedText).toContain('# inline # comment on last glob');
    expect(patchedText).toContain('// trailing // comment, with ], } before closing bracket');
    expect(patchedText).toContain('# trailing # comment line before closing bracket');
    const commentStrict = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'map-check', commentMap, '--repo', commentRepo, '--strict', '--json'], { encoding: 'utf8' })
    ) as { ok: boolean };
    expect(commentStrict.ok).toBe(true);

    // G7: Runtime module-load probe via `node:module` `registerHooks` confirms `--version`, `tower status`, `tower check`, and `hooks status`
    // NEVER eagerly load `src/map.ts`, `src/prover.ts`, `src/airspace-prover.ts`, `src/airspace-runtime.ts`, `src/exporters.ts`, or `src/parser.ts`!
    const probeScript = `
      import { registerHooks } from 'node:module';
      const loaded = new Set();
      registerHooks({
        load(url, context, nextLoad) {
          if (url.includes('/src/')) loaded.add(url.split('/src/')[1]);
          return nextLoad(url, context);
        },
      });
      const { main } = await import(${JSON.stringify(path.join(REPO_ROOT, 'src', 'cli.ts'))});
      const args = JSON.parse(process.env.FBW_PROBE_ARGS || '[]');
      await main(['node', 'git-fly', ...args]);
      process.stderr.write('__LOADED__=' + JSON.stringify([...loaded].sort()) + '\\n');
    `;
    const heavyForbidden = ['map.ts', 'prover.ts', 'airspace-prover.ts', 'airspace-runtime.ts', 'exporters.ts', 'parser.ts'];
    const checkLoadedFor = (cliArgs: string[]): string[] => {
      const sp = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', probeScript],
        { encoding: 'utf8', env: { ...process.env, FBW_PROBE_ARGS: JSON.stringify(cliArgs) } }
      );
      const m = sp.stderr.match(/__LOADED__=(\[[^\n]*\])/);
      expect(m, `Missing __LOADED__ marker for ${cliArgs.join(' ')}: ${sp.stderr}`).not.toBeNull();
      return JSON.parse(m![1]!) as string[];
    };
    for (const cliArgs of [
      ['--version'],
      ['tower', 'status', '--repo', repo],
      ['tower', 'check', 'src/core/math.ts', '--repo', repo],
      ['hooks', 'status', '--repo', repo],
    ]) {
      const mods = checkLoadedFor(cliArgs);
      for (const forbidden of heavyForbidden) {
        expect(mods, `Command "${cliArgs.join(' ')}" eagerly loaded ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it('coordinates end-to-end across two machines (Host A <-> Host B) over a shared remote: host-scoped PID safety, tower remote auto/local precedence, concurrent refs/notes/fbw merge, and remote fleet', () => {
    const cliBin = path.join(REPO_ROOT, 'bin', 'git-fly.ts');
    const root = makeTempDir('git-fly-multi-host-');
    const bareRemote = path.join(root, 'origin.git');
    const hostARepo = path.join(root, 'host-a-clone');
    const hostBRepo = path.join(root, 'host-b-clone');
    const localOnlyRepo = path.join(root, 'scratch-local');

    execFileSync('git', ['init', '--bare', '-b', 'main', bareRemote], { stdio: 'pipe' });
    execFileSync('git', ['clone', bareRemote, hostARepo], { stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'host-a@example.com'], { cwd: hostARepo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Host A'], { cwd: hostARepo, stdio: 'pipe' });
    fs.mkdirSync(path.join(hostARepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(hostARepo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(hostARepo, 'src', 'b.ts'), 'export const b = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: hostARepo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: hostARepo, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: hostARepo, stdio: 'pipe' });

    execFileSync('git', ['clone', bareRemote, hostBRepo], { stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'host-b@example.com'], { cwd: hostBRepo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Host B'], { cwd: hostBRepo, stdio: 'pipe' });

    fs.mkdirSync(localOnlyRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: localOnlyRepo, stdio: 'pipe' });

    const hostAEnv = { ...process.env, FBW_HOST_ID: 'host-a' };
    const hostBEnv = { ...process.env, FBW_HOST_ID: 'host-b' };

    // 1. Configure `git fly tower remote origin` on Host A and `auto` on Host B; verify precedence & local-only fallback
    const hostACfg = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'remote', 'origin', '--repo', hostARepo, '--json'], {
        encoding: 'utf8',
        env: hostAEnv,
      })
    ) as { ok: boolean; mode: string; remote: string | null; source: string };
    expect(hostACfg).toMatchObject({ ok: true, mode: 'remote', remote: 'origin', source: 'repo-config' });

    const hostBCfg = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'remote', 'auto', '--repo', hostBRepo, '--json'], {
        encoding: 'utf8',
        env: hostBEnv,
      })
    ) as { ok: boolean; mode: string; remote: string | null; source: string };
    expect(hostBCfg).toMatchObject({ ok: true, mode: 'remote', remote: 'origin', source: 'repo-config' });

    // Local-only repo without `origin` resolves `auto` -> local cleanly
    const scratchAuto = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'remote', '--repo', localOnlyRepo, '--json'], {
        encoding: 'utf8',
        env: { ...hostBEnv, FBW_TOWER_REMOTE: 'auto' },
      })
    ) as { mode: string; remote: string | null; source: string };
    expect(scratchAuto).toMatchObject({ mode: 'local', remote: null, source: 'env' });

    // `--local` overrides repo-config remote for offline work
    const localOverride = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'remote', '--local', '--repo', hostARepo, '--json'], {
        encoding: 'utf8',
        env: hostAEnv,
      })
    ) as { mode: string; remote: string | null; source: string };
    expect(localOverride).toMatchObject({ mode: 'local', remote: null, source: 'cli-local' });

    // 2. Cross-host PID safety: Host A claims src/a.ts with a PID that does NOT exist on Host B (`99999998`, host=host-a)
    // Host B MUST NOT reap Host A's clearance, MUST get HOLD on src/a.ts, and MUST get CLEARED on disjoint src/b.ts!
    const hostAClr = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'clear', 'host-a-edit', '--zones', 'src/a.ts', '--pid', '99999998', '--owner', 'sess-a', '--lease-ttl', '60000', '--repo', hostARepo, '--json'],
        { encoding: 'utf8', env: hostAEnv }
      )
    ) as { decision: string; clearance: { ownerHost: string; ownerPid: number } };
    expect(hostAClr.decision).toBe('CLEARED');
    expect(hostAClr.clearance.ownerHost).toBe('host-a');
    expect(hostAClr.clearance.ownerPid).toBe(99999998);

    // Remote refs/fbw/tower commit must sanitize repoRoot to "." (never leaking local absolute filesystem paths)
    const remoteStateRaw = execFileSync('git', ['show', 'refs/fbw/tower:tower-state.json'], {
      cwd: bareRemote,
      encoding: 'utf8',
    });
    const remoteState = JSON.parse(remoteStateRaw) as { repoRoot: string };
    expect(remoteState.repoRoot).toBe('.');
    expect(remoteStateRaw).not.toContain(hostARepo);

    // Host B reads remote Tower (auto-resolved via repo config, zero `--remote` flag needed!) -> Host A's clearance stays ALIVE!
    const hostBStatus = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'status', '--repo', hostBRepo, '--json'], {
        encoding: 'utf8',
        env: hostBEnv,
      })
    ) as { clearances: Array<{ flightId: string; ownerHost: string }> };
    expect(hostBStatus.clearances).toHaveLength(1);
    expect(hostBStatus.clearances[0]?.flightId).toBe('host-a-edit');
    expect(hostBStatus.clearances[0]?.ownerHost).toBe('host-a');

    // Host B overlapping claim on src/a.ts MUST HOLD (no-wait) and mention @host-a in text output!
    const hostBHold = spawnSync(
      process.execPath,
      [cliBin, 'tower', 'clear', 'host-b-overlap', '--zones', 'src/a.ts', '--no-wait', '--repo', hostBRepo],
      { encoding: 'utf8', env: hostBEnv }
    );
    expect(hostBHold.status).toBe(1);
    expect(hostBHold.stderr).toContain('host-a-edit@host-a');

    // Host B disjoint claim on src/b.ts MUST succeed in parallel!
    const hostBClr = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'tower', 'clear', 'host-b-edit', '--zones', 'src/b.ts', '--owner', 'sess-b', '--lease-ttl', '60000', '--repo', hostBRepo, '--json'],
        { encoding: 'utf8', env: hostBEnv }
      )
    ) as { decision: string; clearance: { ownerHost: string } };
    expect(hostBClr.decision).toBe('CLEARED');
    expect(hostBClr.clearance.ownerHost).toBe('host-b');

    // Same-host dead PID IS reaped: when Host A itself checks status, its own dead PID `99999998` IS reaped while Host B's live clearance stays!
    const hostAStatusAfter = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'status', '--repo', hostARepo, '--json'], {
        encoding: 'utf8',
        env: hostAEnv,
      })
    ) as { clearances: Array<{ flightId: string; ownerHost: string }> };
    expect(hostAStatusAfter.clearances).toHaveLength(1);
    expect(hostAStatusAfter.clearances[0]?.flightId).toBe('host-b-edit');
    expect(hostAStatusAfter.clearances[0]?.ownerHost).toBe('host-b');

    // 3. Remote-aware `tower fleet` shows Host B's remote clearance from Host A's scan (and `--local` stays local)
    const fleetRemote = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'fleet', '--root', root, '--json'], {
        encoding: 'utf8',
        env: hostAEnv,
      })
    ) as { repos: Array<{ repoRoot: string; towerMode: string; remote: string | null; clearances: Array<{ flightId: string }> }> };
    const hostAEntry = fleetRemote.repos.find((r) => r.repoRoot.endsWith('host-a-clone'));
    expect(hostAEntry?.towerMode).toBe('remote');
    expect(hostAEntry?.remote).toBe('origin');
    expect(hostAEntry?.clearances.map((c) => c.flightId)).toContain('host-b-edit');

    const fleetLocal = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'fleet', '--root', root, '--local', '--all', '--json'], {
        encoding: 'utf8',
        env: hostAEnv,
      })
    ) as { repos: Array<{ towerMode: string; remote: string | null }> };
    expect(fleetLocal.repos.every((r) => r.towerMode === 'local' && r.remote === null)).toBe(true);

    // 4. End-to-end concurrent landing + `refs/notes/fbw` auto-sync + cross-host `git fly verify HEAD --remote origin`
    // Host A lands src/a.ts via `tower land --push --receipt`
    fs.writeFileSync(path.join(hostARepo, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
    const hostALand = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cliBin,
          'tower',
          'land',
          'host-a-land-1',
          '--zones',
          'src/a.ts',
          '--message',
          'feat(a): update from host a',
          '--receipt',
          '--audit-hash',
          'aaaa1111bbbb',
          '--push',
          '--repo',
          hostARepo,
          '--json',
        ],
        { encoding: 'utf8', env: hostAEnv }
      )
    ) as { ok: boolean; pushed: boolean; notesSynced: boolean; sha: string };
    expect(hostALand.ok).toBe(true);
    expect(hostALand.pushed).toBe(true);
    expect(hostALand.notesSynced).toBe(true);

    // Release Host B's earlier `host-b-edit` clearance before opening a lane on src/b.ts
    execFileSync(process.execPath, [cliBin, 'tower', 'release', 'host-b-edit', '--owner', 'sess-b', '--repo', hostBRepo], {
      encoding: 'utf8',
      env: hostBEnv,
    });

    // Host B opens a lane on src/b.ts, edits in isolated worktree, and lands via `lane land --push --receipt`
    // (automatically rebases onto Host A's pushed commit, merges & pushes `refs/notes/fbw` without non-FF conflict!)
    const hostBLaneOpen = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'lane', 'open', 'host-b-lane-b', '--zones', 'src/b.ts', '--owner', 'sess-b', '--repo', hostBRepo, '--json'],
        { encoding: 'utf8', env: hostBEnv }
      )
    ) as { ok: boolean; lane: { worktreePath: string } };
    expect(hostBLaneOpen.ok).toBe(true);
    fs.writeFileSync(path.join(hostBLaneOpen.lane.worktreePath, 'src', 'b.ts'), 'export const b = 2;\n', 'utf8');
    const hostBLaneLand = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cliBin,
          'lane',
          'land',
          'host-b-lane-b',
          '--message',
          'feat(b): update from host b lane',
          '--receipt',
          '--audit-hash',
          'cccc2222dddd',
          '--owner',
          'sess-b',
          '--push',
          '--repo',
          hostBRepo,
          '--json',
        ],
        { encoding: 'utf8', env: hostBEnv }
      )
    ) as { ok: boolean; pushed: boolean; notesSynced: boolean };
    expect(hostBLaneLand.ok).toBe(true);
    expect(hostBLaneLand.pushed).toBe(true);
    expect(hostBLaneLand.notesSynced).toBe(true);

    // Host A pulls Host B's commit and verifies BOTH commits' receipts via `git fly verify HEAD~1..HEAD --remote origin`!
    execFileSync('git', ['pull', '--rebase'], { cwd: hostARepo, stdio: 'pipe' });
    const verifiedBoth = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'verify', 'HEAD~2..HEAD', '--remote', 'origin', '--repo', hostARepo, '--json'],
        { encoding: 'utf8', env: hostAEnv }
      )
    ) as { ok: boolean; commitsChecked: number; results: Array<{ ok: boolean; hasNote: boolean; receipt?: { auditHash: string } }> };
    expect(verifiedBoth.ok).toBe(true);
    expect(verifiedBoth.commitsChecked).toBe(2);
    expect(verifiedBoth.results.every((r) => r.ok && r.hasNote)).toBe(true);
    expect(verifiedBoth.results.map((r) => r.receipt?.auditHash).sort()).toEqual(['aaaa1111bbbb', 'cccc2222dddd']);

    // 5. Foreign-host waiter with nonexistent local PID is NOT reaped when peer checks status
    const hostBRemoteTower = new ControlTower(hostBRepo, new GitRemoteCasTowerStore(hostBRepo, { remote: 'origin' }));
    hostBRemoteTower.store.withTransaction((st) => ({
      state: {
        ...st,
        seq: st.seq + 1,
        waiters: [
          {
            id: 'wtr-foreign-1',
            flightId: 'host-b-waiting',
            zones: ['src/a.ts'],
            pid: 99999997,
            host: 'host-b',
            since: new Date().toISOString(),
            sinceMs: Date.now(),
            expiresAtMs: Date.now() + 30_000,
          },
        ],
      },
      result: undefined,
    }));
    const hostAReadsWaiter = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'status', '--repo', hostARepo, '--json'], {
        encoding: 'utf8',
        env: hostAEnv,
      })
    ) as { waiters: Array<{ id: string; host: string }> };
    expect(hostAReadsWaiter.waiters).toHaveLength(1);
    expect(hostAReadsWaiter.waiters[0]?.id).toBe('wtr-foreign-1');
    expect(hostAReadsWaiter.waiters[0]?.host).toBe('host-b');

    // G5: Text `tower status` renders `@host-b` for foreign-host waiter
    const hostAStatusText = execFileSync(process.execPath, [cliBin, 'tower', 'status', '--repo', hostARepo], {
      encoding: 'utf8',
      env: hostAEnv,
    });
    expect(hostAStatusText).toContain('host-b-waiting@host-b');

    // G7a: Same-host dead-PID waiter IS reaped when Host B checks status!
    const hostBReapsOwnWaiter = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'status', '--repo', hostBRepo, '--json'], {
        encoding: 'utf8',
        env: hostBEnv,
      })
    ) as { waiters: Array<{ id: string }> };
    expect(hostBReapsOwnWaiter.waiters).toHaveLength(0);

    // G7b: Legacy remote clearance/waiter lacking `ownerHost`/`host` is NEVER reaped via local PID check
    hostBRemoteTower.store.withTransaction((st) => ({
      state: {
        ...st,
        seq: st.seq + 1,
        clearances: [
          {
            id: 'clr-legacy-remote',
            flightId: 'legacy-remote-flight',
            flightName: 'legacy-remote-flight',
            irHash: '0'.repeat(64),
            mapHash: null,
            baseSha: 'HEAD',
            zones: ['src/legacy.ts'],
            upstreamZones: [],
            acquiredAt: new Date().toISOString(),
            ownerPid: 99999996,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            expiresAtMs: Date.now() + 60_000,
            missionId: null,
          },
        ],
        waiters: [
          {
            id: 'wtr-legacy-remote',
            flightId: 'legacy-remote-waiter',
            zones: ['src/legacy.ts'],
            pid: 99999995,
            since: new Date().toISOString(),
            sinceMs: Date.now(),
            expiresAtMs: Date.now() + 30_000,
          },
        ],
      },
      result: undefined,
    }));
    const legacyPreserved = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'status', '--repo', hostARepo, '--json'], {
        encoding: 'utf8',
        env: hostAEnv,
      })
    ) as { clearances: Array<{ flightId: string }>; waiters: Array<{ id: string }> };
    expect(legacyPreserved.clearances.map((c) => c.flightId)).toContain('legacy-remote-flight');
    expect(legacyPreserved.waiters.map((w) => w.id)).toContain('wtr-legacy-remote');

    // G7c + G6: `git fly verify --fetch-notes` honors configured non-`origin` remote (no `--remote` flag!)
    execFileSync('git', ['remote', 'rename', 'origin', 'upstream'], { cwd: hostBRepo, stdio: 'pipe' });
    execFileSync(process.execPath, [cliBin, 'tower', 'remote', 'upstream', '--repo', hostBRepo], {
      encoding: 'utf8',
      env: hostBEnv,
    });
    // Wipe local refs/notes/fbw on Host B to prove `--fetch-notes` fetches from configured `upstream`
    try {
      execFileSync('git', ['update-ref', '-d', 'refs/notes/fbw'], { cwd: hostBRepo, stdio: 'pipe' });
    } catch {}
    const verifyFetchNotes = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'verify', 'HEAD', '--fetch-notes', '--repo', hostBRepo, '--json'], {
        encoding: 'utf8',
        env: hostBEnv,
      })
    ) as { ok: boolean; results: Array<{ ok: boolean; hasNote: boolean; receipt?: { auditHash: string } }> };
    expect(verifyFetchNotes.ok).toBe(true);
    expect(verifyFetchNotes.results[0]?.hasNote).toBe(true);
    expect(verifyFetchNotes.results[0]?.receipt?.auditHash).toBe('cccc2222dddd');

    // G7d + G3: Unreachable remote fails fast on attempt 1 with actionable `pass --local to work offline` guidance
    execFileSync('git', ['remote', 'add', 'dead', path.join(root, 'does-not-exist.git')], { cwd: hostARepo, stdio: 'pipe' });
    const unreachableRun = spawnSync(
      process.execPath,
      [cliBin, 'tower', 'status', '--remote', 'dead', '--repo', hostARepo],
      { encoding: 'utf8', env: hostAEnv, timeout: 5000 }
    );
    expect(unreachableRun.status).toBe(1);
    expect(unreachableRun.stderr).toContain('pass --local to work offline');
    expect(unreachableRun.stderr).not.toContain('after 8 attempts');

    // G7e + G1 + G7f: `install-git-fly.sh --remote auto` sets global `fbw.towerRemote=auto` under isolated `--home`,
    // AND repo-local `tower remote off` cleanly shadows that global setting!
    const fakeHome = makeTempDir('git-fly-remote-home-');
    execFileSync(INSTALLER_PATH, ['--home', fakeHome, '--agy', '--remote', 'auto'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: fakeHome },
    });
    const globalAutoRead = execFileSync('git', ['config', '--global', '--get', 'fbw.towerRemote'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: fakeHome },
    }).trim();
    expect(globalAutoRead).toBe('auto');

    // In a fresh clone under fakeHome, global `auto` resolves to `origin`, then `tower remote off` shadows it to `local`!
    const shadowRepo = path.join(root, 'shadow-clone');
    execFileSync('git', ['clone', bareRemote, shadowRepo], { stdio: 'pipe' });
    const beforeOff = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'remote', '--repo', shadowRepo, '--json'], {
        encoding: 'utf8',
        env: { ...hostAEnv, HOME: fakeHome },
      })
    ) as { mode: string; remote: string | null; source: string };
    expect(beforeOff).toMatchObject({ mode: 'remote', remote: 'origin', source: 'global-config' });

    const afterOff = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'tower', 'remote', 'off', '--repo', shadowRepo, '--json'], {
        encoding: 'utf8',
        env: { ...hostAEnv, HOME: fakeHome },
      })
    ) as { ok: boolean; mode: string; remote: string | null; source: string };
    expect(afterOff).toMatchObject({ ok: true, mode: 'local', remote: null, source: 'repo-config' });

    // G2: `hooks pre-push --remote origin --local` honors `--local` override without hitting dead/remote Tower
    const prePushLocal = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'hooks', 'pre-push', '--remote', 'dead', '--local', '--repo', hostARepo, '--json'],
        { encoding: 'utf8', env: hostAEnv }
      )
    ) as { ok: boolean };
    expect(prePushLocal.ok).toBe(true);

    // G4: `handoffClearance` accepts `ownerHost` in `TowerHandoffOptions`
    const localTower = new ControlTower(localOnlyRepo);
    localTower.requestClearance({
      flightId: 'h-parent',
      flightName: 'h-parent',
      irHash: '0'.repeat(64),
      mapHash: null,
      baseSha: 'HEAD',
      zones: ['src/x.ts'],
      upstreamZones: [],
      owner: 'p1',
    });
    const handed = localTower.handoffClearance('h-parent', 'h-child', { owner: 'p1', ownerHost: 'custom-host-z' });
    expect(handed.ok).toBe(true);
    expect(handed.clearance?.ownerHost).toBe('custom-host-z');
    localTower.releaseClearance('h-child', 'RELEASED', null, [], { force: true });
  }, 30_000);

  it('supports opt-in signed attestations (git fly attest, .fly/gates.json paths + zone/downstream scoping, tower/lane land --attest --sign) and fail-closed verify --require-signed', () => {
    const cliBin = path.join(REPO_ROOT, 'bin', 'git-fly.ts');
    const root = makeTempDir('git-fly-attest-');
    const bareRemote = path.join(root, 'origin.git');
    const repo = path.join(root, 'dev');
    const ciClone = path.join(root, 'ci-runner');
    const keyDir = path.join(root, 'keys');
    fs.mkdirSync(keyDir, { recursive: true });

    // Generate ephemeral trusted & untrusted OpenSSH ed25519 keys
    const trustedKey = path.join(keyDir, 'trusted_ed25519');
    const untrustedKey = path.join(keyDir, 'untrusted_ed25519');
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'yuri@studio', '-f', trustedKey], { stdio: 'pipe' });
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'rogue@evil', '-f', untrustedKey], { stdio: 'pipe' });
    const trustedPub = fs.readFileSync(`${trustedKey}.pub`, 'utf8').trim();

    execFileSync('git', ['init', '--bare', '-b', 'main', bareRemote], { stdio: 'pipe' });
    execFileSync('git', ['clone', bareRemote, repo], { stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'yuri@studio'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Yuri'], { cwd: repo, stdio: 'pipe' });

    fs.mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'app'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.fly'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'core', 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'app', 'main.ts'), "import { add } from '../core/math.ts';\nexport const v = add(1, 2);\n", 'utf8');
    fs.writeFileSync(
      path.join(repo, '.fly', 'repo.map.fbw'),
      `map attest_map {
  zone core ["src/core/math.ts"] tier contract
  zone app ["src/app/main.ts"] tier internal depends [core]
  beacon unit kind det covers [core, app]
}
`,
      'utf8'
    );
    fs.writeFileSync(path.join(repo, '.fly', 'allowed_signers'), `yuri@studio ${trustedPub}\n`, 'utf8');
    fs.writeFileSync(
      path.join(repo, '.fly', 'gates.json'),
      JSON.stringify(
        {
          schema: 'fbw-gates/v1',
          signers: '.fly/allowed_signers',
          map: '.fly/repo.map.fbw',
          requireSigned: true,
          gates: [
            { id: 'docs-check', paths: ['**/*.md'], cmd: 'test -f README.md && test ! -f dirty-untracked.tmp' },
            { id: 'core-check', zones: ['core'], cmd: 'test -f src/core/math.ts && test ! -f dirty-untracked.tmp' },
            { id: 'app-check', zones: ['app'], cmd: 'test -f src/app/main.ts && test ! -f dirty-untracked.tmp' },
          ],
        },
        null,
        2
      ),
      'utf8'
    );
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init repo with map & gates'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repo, stdio: 'pipe' });

    // 1. Clean-worktree proof + path-only gate selection: leave dirty file in working dir, edit README.md only
    fs.writeFileSync(path.join(repo, 'dirty-untracked.tmp'), 'dirty!', 'utf8');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Demo v2\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'docs: update readme'], { cwd: repo, stdio: 'pipe' });

    const docsAttest = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'attest', 'HEAD', '--sign', '--sign-key', trustedKey, '--principal', 'yuri@studio', '--env-tag', 'mac/node24', '--push-notes', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; signed: boolean; notesSynced: boolean; gatesRun: Array<{ id: string; exitCode: number }> };
    expect(docsAttest.ok).toBe(true);
    expect(docsAttest.signed).toBe(true);
    expect(docsAttest.notesSynced).toBe(true);
    // Only docs-check ran (core-check & app-check skipped!) AND dirty-untracked.tmp did NOT leak into detached worktree!
    expect(docsAttest.gatesRun.map((g) => g.id)).toEqual(['docs-check']);
    execFileSync('git', ['push'], { cwd: repo, stdio: 'pipe' });

    // CI runner clone verifies HEAD using ONLY `git fly verify --fetch-notes --require-signed`!
    execFileSync('git', ['clone', bareRemote, ciClone], { stdio: 'pipe' });
    const ciVerifyDocs = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'verify', 'HEAD', '--fetch-notes', '--require-signed', '--repo', ciClone, '--json'], {
        encoding: 'utf8',
      })
    ) as { ok: boolean; results: Array<{ ok: boolean; checks: Array<{ name: string; status: string }> }> };
    expect(ciVerifyDocs.ok).toBe(true);
    expect(ciVerifyDocs.results[0]?.checks.some((c) => c.name === 'attestation_signature' && c.status === 'PASS')).toBe(true);
    expect(ciVerifyDocs.results[0]?.checks.some((c) => c.name === 'attestation_gates' && c.status === 'PASS')).toBe(true);

    // 2. Causal zone + downstream propagation via `tower land --attest --sign --push`:
    // Editing `src/core/math.ts` (zone `core`) MUST run BOTH `core-check` AND downstream `app-check` (skipping `docs-check`)!
    fs.writeFileSync(path.join(repo, 'src', 'core', 'math.ts'), 'export const add = (a: number, b: number) => a + b + 0;\n', 'utf8');
    const landCore = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cliBin,
          'tower',
          'land',
          'land-core-1',
          '--zones',
          'src/core/math.ts',
          '--message',
          'feat(core): touch core',
          '--attest',
          '--sign',
          '--sign-key',
          trustedKey,
          '--principal',
          'yuri@studio',
          '--push',
          '--local',
          '--repo',
          repo,
          '--json',
        ],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; pushed: boolean; notesSynced: boolean };
    expect(landCore.ok).toBe(true);
    expect(landCore.pushed).toBe(true);
    expect(landCore.notesSynced).toBe(true);

    execFileSync('git', ['pull', '--rebase'], { cwd: ciClone, stdio: 'pipe' });
    const ciVerifyCore = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'verify', 'HEAD', '--fetch-notes', '--require-signed', '--repo', ciClone, '--json'], {
        encoding: 'utf8',
      })
    ) as { ok: boolean; results: Array<{ receipt?: { gates?: Array<{ id: string }> } }> };
    expect(ciVerifyCore.ok).toBe(true);
    expect(ciVerifyCore.results[0]?.receipt?.gates?.map((g) => g.id).sort()).toEqual(['app-check', 'core-check']);

    // 3. `lane land --attest --sign --push` on `src/app/main.ts` (leaf zone `app` -> only `app-check` required!)
    const laneOpen = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'lane', 'open', 'lane-app-attest', '--zones', 'src/app/main.ts', '--local', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; lane: { worktreePath: string } };
    expect(laneOpen.ok).toBe(true);
    fs.writeFileSync(
      path.join(laneOpen.lane.worktreePath, 'src', 'app', 'main.ts'),
      "import { add } from '../core/math.ts';\nexport const v = add(3, 4);\n",
      'utf8'
    );
    const laneLanded = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cliBin,
          'lane',
          'land',
          'lane-app-attest',
          '--message',
          'feat(app): bump add args',
          '--attest',
          '--sign',
          '--sign-key',
          trustedKey,
          '--principal',
          'yuri@studio',
          '--push',
          '--local',
          '--repo',
          repo,
          '--json',
        ],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; pushed: boolean; notesSynced: boolean };
    expect(laneLanded.ok).toBe(true);
    expect(laneLanded.pushed).toBe(true);
    expect(laneLanded.notesSynced).toBe(true);

    execFileSync('git', ['pull', '--rebase'], { cwd: ciClone, stdio: 'pipe' });
    const ciVerifyLane = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'verify', 'HEAD', '--fetch-notes', '--require-signed', '--repo', ciClone, '--json'], {
        encoding: 'utf8',
      })
    ) as { ok: boolean; results: Array<{ receipt?: { gates?: Array<{ id: string }> } }> };
    expect(ciVerifyLane.ok).toBe(true);
    expect(ciVerifyLane.results[0]?.receipt?.gates?.map((g) => g.id)).toEqual(['app-check']);

    // 4. Anti-forgery fail-closed checks:
    // (a) Unsigned receipt (`--no-sign`) MUST fail `--require-signed`
    fs.writeFileSync(path.join(repo, 'README.md'), '# Demo v3 unsigned\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'docs: unsigned commit'], { cwd: repo, stdio: 'pipe' });
    execFileSync(process.execPath, [cliBin, 'attest', 'HEAD', '--no-sign', '--repo', repo], { stdio: 'pipe' });
    const unsignedFail = spawnSync(process.execPath, [cliBin, 'verify', 'HEAD', '--require-signed', '--repo', repo, '--json'], {
      encoding: 'utf8',
    });
    expect(unsignedFail.status).toBe(1);
    expect(unsignedFail.stdout).toContain('unsigned');

    // (b) Untrusted signer key MUST fail `--require-signed`
    execFileSync(
      process.execPath,
      [cliBin, 'attest', 'HEAD', '--sign', '--sign-key', untrustedKey, '--principal', 'yuri@studio', '--repo', repo],
      { stdio: 'pipe' }
    );
    const untrustedFail = spawnSync(process.execPath, [cliBin, 'verify', 'HEAD', '--require-signed', '--repo', repo, '--json'], {
      encoding: 'utf8',
    });
    expect(untrustedFail.status).toBe(1);
    expect(untrustedFail.stdout).toContain('SSH signature verification failed');

    // (c) Replaying a valid signed note from commit A onto commit B (different treeSha) MUST fail!
    const validNoteRaw = execFileSync('git', ['notes', '--ref=refs/notes/fbw', 'show', 'HEAD~1'], { cwd: repo, encoding: 'utf8' });
    execFileSync('git', ['notes', '--ref=refs/notes/fbw', 'add', '-f', '-F', '-', 'HEAD'], {
      cwd: repo,
      input: validNoteRaw,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const replayFail = spawnSync(process.execPath, [cliBin, 'verify', 'HEAD', '--require-signed', '--repo', repo, '--json'], {
      encoding: 'utf8',
    });
    expect(replayFail.status).toBe(1);
    expect(replayFail.stdout).toContain('treeSha');

    // (d) Bypassing `.fly/gates.json` by signing `--cmd "true"` MUST fail gate policy (`missing required gate`)
    execFileSync(
      process.execPath,
      [cliBin, 'attest', 'HEAD', '--cmd', 'true', '--sign', '--sign-key', trustedKey, '--principal', 'yuri@studio', '--repo', repo],
      { stdio: 'pipe' }
    );
    const missingGateFail = spawnSync(process.execPath, [cliBin, 'verify', 'HEAD', '--require-signed', '--repo', repo, '--json'], {
      encoding: 'utf8',
    });
    expect(missingGateFail.status).toBe(1);
    expect(missingGateFail.stdout).toContain('missing required gate');

    // (e) `--require-cmd` passes for matching signed command and fails for different command
    const emptyGates = path.join(repo, '.fly', 'empty-gates.json');
    fs.writeFileSync(emptyGates, JSON.stringify({ schema: 'fbw-gates/v1', signers: '.fly/allowed_signers', gates: [] }), 'utf8');
    const reqCmdOk = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'verify', 'HEAD', '--require-signed', '--require-cmd', 'true', '--gates', emptyGates, '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean };
    expect(reqCmdOk.ok).toBe(true);
    const reqCmdFail = spawnSync(
      process.execPath,
      [cliBin, 'verify', 'HEAD', '--require-signed', '--require-cmd', 'pnpm run verify', '--gates', emptyGates, '--repo', repo, '--json'],
      { encoding: 'utf8' }
    );
    expect(reqCmdFail.status).toBe(1);
    expect(reqCmdFail.stdout).toContain('does not attest required command');

    // (f) Tampered gate command in `.fly/gates.json` after signing MUST fail (`cmdSha256 mismatch`)
    execFileSync(
      process.execPath,
      [cliBin, 'attest', 'HEAD', '--sign', '--sign-key', trustedKey, '--principal', 'yuri@studio', '--repo', repo],
      { stdio: 'pipe' }
    );
    const tamperedGates = path.join(repo, '.fly', 'tampered-gates.json');
    fs.writeFileSync(
      tamperedGates,
      JSON.stringify({
        schema: 'fbw-gates/v1',
        signers: '.fly/allowed_signers',
        requireSigned: true,
        gates: [{ id: 'docs-check', paths: ['**/*.md'], cmd: 'echo DIFFERENT_CMD' }],
      }),
      'utf8'
    );
    const cmdMismatchFail = spawnSync(
      process.execPath,
      [cliBin, 'verify', 'HEAD', '--require-signed', '--gates', tamperedGates, '--repo', repo, '--json'],
      { encoding: 'utf8' }
    );
    expect(cmdMismatchFail.status).toBe(1);
    expect(cmdMismatchFail.stdout).toContain('cmdSha256 mismatch');

    // (g) Programmatic `verifyCommit` honors `gatesConfigPath` & `matchTree: true`, and `verifyReceiptSignature` rejects `signer !== signature.principal`
    const docsOnlyGates = path.join(repo, '.fly', 'docs-only-gates.json');
    fs.writeFileSync(
      docsOnlyGates,
      JSON.stringify({
        schema: 'fbw-gates/v1',
        signers: '.fly/allowed_signers',
        requireSigned: true,
        gates: [{ id: 'docs-check', paths: ['**/*.md'], cmd: 'test -f README.md && test ! -f dirty-untracked.tmp' }],
      }),
      'utf8'
    );
    const progOk = verifyCommit(repo, 'HEAD', {
      requireSigned: true,
      gatesConfigPath: '.fly/docs-only-gates.json',
      matchTree: true,
    });
    expect(progOk.ok).toBe(true);
    expect(progOk.checks.some((c) => c.name === 'attestation_tree' && c.status === 'PASS')).toBe(true);
    const validReceipt = readCommitReceiptNote(repo, 'HEAD');
    expect(validReceipt).not.toBeNull();
    const signerMismatch = verifyReceiptSignature(
      { ...validReceipt!, signer: 'other@studio' },
      path.join(repo, '.fly', 'allowed_signers')
    );
    expect(signerMismatch.ok).toBe(false);
    expect(signerMismatch.error).toContain('does not match signature principal');
  }, 30_000);

  it('handles multi-refspec rebase, lock-free concurrent remote-CAS fetches, transient transport retries, and external worktree lane adopt', async () => {
    const cliBin = path.join(REPO_ROOT, 'bin', 'git-fly.ts');
    const bare = makeTempDir('fbw-retro2-bare-');
    const repo = makeTempDir('fbw-retro2-repo-');
    const peer = makeTempDir('fbw-retro2-peer-');

    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare, stdio: 'pipe' });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: repo, stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, 'app.txt'), 'v1\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'peer.txt'), 'p1\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repo, stdio: 'pipe' });

    // Configure an extra fetch refspec (+refs/notes/fbw:refs/notes/fbw) that previously caused
    // bare `git pull --rebase --autostash` to abort with `fatal: Cannot rebase onto multiple branches.`
    execFileSync('git', ['config', '--add', 'remote.origin.fetch', '+refs/notes/fbw:refs/notes/fbw'], { cwd: repo, stdio: 'pipe' });

    // Advance origin/main from a peer clone so tower land MUST actually rebase!
    execFileSync('git', ['clone', bare, peer], { stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'peer@example.com'], { cwd: peer, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Peer'], { cwd: peer, stdio: 'pipe' });
    fs.writeFileSync(path.join(peer, 'peer.txt'), 'p2\n', 'utf8');
    execFileSync('git', ['add', 'peer.txt'], { cwd: peer, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'peer update'], { cwd: peer, stdio: 'pipe' });
    execFileSync('git', ['push', 'origin', 'main'], { cwd: peer, stdio: 'pipe' });

    // (1) tower land succeeds with explicit upstream rebase despite extra fetch refspec
    fs.writeFileSync(path.join(repo, 'app.txt'), 'v2\n', 'utf8');
    const landRes = spawnSync(
      'node',
      [cliBin, 'tower', 'land', 'land-multiref', '--zones', 'app.txt', '--message', 'feat: explicit upstream rebase', '--push', '--local', '--repo', repo],
      { encoding: 'utf8' }
    );
    expect(landRes.status, `tower land failed: ${landRes.stderr}\n${landRes.stdout}`).toBe(0);
    expect(landRes.stdout).toContain('[LANDED]');

    // (2) Lock-free concurrent GitRemoteCasTowerStore reads/writes from 6 parallel child processes
    const seedStore = new GitRemoteCasTowerStore(repo, { remote: 'origin', retryBaseDelayMs: 5 });
    const seedTower = new ControlTower(repo, seedStore);
    seedTower.requestClearance({
      flightId: 'seed',
      flightName: 'seed',
      irHash: '0'.repeat(64),
      mapHash: null,
      zones: ['seed.txt'],
      upstreamZones: [],
      baseSha: '0'.repeat(40),
      ttlMs: 300_000,
    });
    seedTower.releaseClearance('seed', 'RELEASED');

    const parallelProcs = Array.from({ length: 6 }, (_, idx) =>
      new Promise<{ code: number | null; stderr: string }>((resolve) => {
        execFile(
          'node',
          [cliBin, 'tower', 'status', '--remote', 'origin', '--repo', repo, '--json'],
          { encoding: 'utf8' },
          (err, _stdout, stderr) => {
            resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stderr: `${stderr ?? ''} ${idx}` });
          }
        );
      })
    );
    const parallelResults = await Promise.all(parallelProcs);
    for (const r of parallelResults) {
      expect(r.code, `parallel remote-CAS status failed: ${r.stderr}`).toBe(0);
    }
    const leakedTmpRefs = execFileSync('git', ['for-each-ref', 'refs/fbw/tmp/'], { cwd: repo, encoding: 'utf8' }).trim();
    expect(leakedTmpRefs).toBe('');

    // (3) Transient SSH/network error triggers bounded retry and recovers; permanent error fails fast
    const flakyBinDir = makeTempDir('fbw-flaky-git-');
    const counterFile = path.join(flakyBinDir, 'count.txt');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const flakyGit = path.join(flakyBinDir, 'git');
    fs.writeFileSync(
      flakyGit,
      [
        '#!/usr/bin/env bash',
        `if [ "$1" = "fetch" ]; then`,
        `  c=0; [ -f "${counterFile}" ] && c=$(cat "${counterFile}")`,
        `  c=$((c + 1)); echo "$c" > "${counterFile}"`,
        `  if [ "$c" -eq 1 ]; then echo "Connection closed by 192.0.2.1 port 22" >&2; exit 128; fi`,
        `fi`,
        `exec "${realGit}" "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const origPath = process.env['PATH'] ?? '';
    process.env['PATH'] = `${flakyBinDir}:${origPath}`;
    try {
      const retryStore = new GitRemoteCasTowerStore(repo, { remote: 'origin', transportRetries: 3, retryBaseDelayMs: 5 });
      const st = retryStore.readState();
      expect(st.schema).toBe('fbw-tower/v2');
      expect(Number(fs.readFileSync(counterFile, 'utf8').trim())).toBe(2);

      // Permanent auth error fails fast on attempt 1 without retrying
      const permCounterFile = path.join(flakyBinDir, 'perm-count.txt');
      fs.writeFileSync(
        flakyGit,
        [
          '#!/usr/bin/env bash',
          `if [ "$1" = "fetch" ]; then`,
          `  c=0; [ -f "${permCounterFile}" ] && c=$(cat "${permCounterFile}")`,
          `  c=$((c + 1)); echo "$c" > "${permCounterFile}"`,
          `  echo "Permission denied (publickey)." >&2; exit 128`,
          `fi`,
          `exec "${realGit}" "$@"`,
          '',
        ].join('\n'),
        { mode: 0o755 }
      );
      const permStore = new GitRemoteCasTowerStore(repo, { remote: 'origin', transportRetries: 3, retryBaseDelayMs: 5 });
      expect(() => permStore.readState()).toThrow(/Cannot reach Git remote.*Permission denied/i);
      expect(Number(fs.readFileSync(permCounterFile, 'utf8').trim())).toBe(1);
    } finally {
      process.env['PATH'] = origPath;
    }

    // (5) External linked git worktree adoption via `git fly lane adopt`, `lane land`, and `lane clean`
    // Rejects adopting a subdirectory of the primary repository (must be an actual linked worktree)
    const primarySubdir = path.join(repo, 'sub');
    fs.mkdirSync(primarySubdir, { recursive: true });
    const badAdopt = spawnSync(
      'node',
      [cliBin, 'lane', 'adopt', 'bad-sub', '--worktree', primarySubdir, '--zones', 'app.txt', '--local', '--repo', repo, '--json'],
      { encoding: 'utf8' }
    );
    expect(badAdopt.status).toBe(1);
    expect(badAdopt.stdout).toContain('Cannot adopt primary repository path');

    const extWt = path.join(makeTempDir('fbw-ext-wt-parent-'), 'rast-wt-worker-1');
    execFileSync('git', ['worktree', 'add', '-b', 'ext-worker-1', extWt, 'HEAD'], { cwd: repo, stdio: 'pipe' });
    fs.writeFileSync(path.join(extWt, 'worker.txt'), 'from external worktree\n', 'utf8');
    execFileSync('git', ['add', 'worker.txt'], { cwd: extWt, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'ext worker commit'], { cwd: extWt, stdio: 'pipe' });

    const adoptRes = spawnSync(
      'node',
      [cliBin, 'lane', 'adopt', 'ext-w1', '--worktree', extWt, '--zones', 'worker.txt', '--local', '--repo', repo, '--json'],
      { encoding: 'utf8' }
    );
    expect(adoptRes.status, `lane adopt failed: ${adoptRes.stderr}\n${adoptRes.stdout}`).toBe(0);
    const adopted = JSON.parse(adoptRes.stdout) as { ok: boolean; lane: { adopted?: boolean; worktreePath: string } };
    expect(adopted.ok).toBe(true);
    expect(adopted.lane.adopted).toBe(true);

    // Advance peer again so lane land also exercises explicit upstream rebase with extra fetch refspec!
    execFileSync('git', ['pull', '--rebase', 'origin', 'main'], { cwd: peer, stdio: 'pipe' });
    fs.writeFileSync(path.join(peer, 'peer.txt'), 'p3\n', 'utf8');
    execFileSync('git', ['add', 'peer.txt'], { cwd: peer, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'peer update 3'], { cwd: peer, stdio: 'pipe' });
    execFileSync('git', ['push', 'origin', 'main'], { cwd: peer, stdio: 'pipe' });

    const laneLandRes = spawnSync(
      'node',
      [cliBin, 'lane', 'land', 'ext-w1', '--message', 'feat: land adopted worktree', '--push', '--local', '--repo', repo, '--json'],
      { encoding: 'utf8' }
    );
    expect(laneLandRes.status, `lane land failed: ${laneLandRes.stderr}\n${laneLandRes.stdout}`).toBe(0);
    expect(fs.existsSync(path.join(repo, 'worker.txt'))).toBe(true);
    // Adopted external worktree is preserved on disk unless --force is passed
    expect(fs.existsSync(extWt)).toBe(true);

    // Re-adopt and verify `lane clean` without --force preserves external worktree
    const adopt2 = spawnSync(
      'node',
      [cliBin, 'lane', 'adopt', 'ext-w2', '--worktree', extWt, '--zones', 'worker.txt', '--local', '--repo', repo, '--json'],
      { encoding: 'utf8' }
    );
    expect(adopt2.status).toBe(0);
    const clean2 = spawnSync(
      'node',
      [cliBin, 'lane', 'clean', 'ext-w2', '--local', '--repo', repo, '--json'],
      { encoding: 'utf8' }
    );
    expect(clean2.status).toBe(0);
    const clean2Json = JSON.parse(clean2.stdout) as { ok: boolean; worktreePreserved: boolean };
    expect(clean2Json.worktreePreserved).toBe(true);
    expect(fs.existsSync(extWt)).toBe(true);

    // Cleanup external worktree
    execFileSync('git', ['worktree', 'remove', '--force', extWt], { cwd: repo, stdio: 'pipe' });
  }, 30_000);

  it('supports maxRetries=16 CAS contention bursts, git fly tower list alias, and skips ignored/unmatched pathspecs in tower land', () => {
    const cliBin = path.join(REPO_ROOT, 'bin', 'git-fly.ts');
    const bare = makeTempDir('fbw-retro3-bare-');
    const repo = makeTempDir('fbw-retro3-repo-');

    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare, stdio: 'pipe' });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: repo, stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.lock\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', '.gitignore', 'tracked.txt'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repo, stdio: 'pipe' });

    // (1) Default maxRetries === 16 and survives 10 consecutive CAS push rejections before succeeding on attempt 11
    const defaultStore = new GitRemoteCasTowerStore(repo, { remote: 'origin' });
    expect(defaultStore.maxRetries).toBe(16);

    const burstBinDir = makeTempDir('fbw-cas-burst-');
    const pushCountFile = path.join(burstBinDir, 'push-count.txt');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const burstGit = path.join(burstBinDir, 'git');
    fs.writeFileSync(
      burstGit,
      [
        '#!/usr/bin/env bash',
        `if [ "$1" = "push" ]; then`,
        `  c=0; [ -f "${pushCountFile}" ] && c=$(cat "${pushCountFile}")`,
        `  c=$((c + 1)); echo "$c" > "${pushCountFile}"`,
        `  if [ "$c" -le 10 ]; then`,
        `    echo "! [remote rejected] refs/fbw/tower (cannot lock ref 'refs/fbw/tower': stale info)" >&2`,
        `    exit 1`,
        `  fi`,
        `fi`,
        `exec "${realGit}" "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const origPath = process.env['PATH'] ?? '';
    process.env['PATH'] = `${burstBinDir}:${origPath}`;
    try {
      const burstStore = new GitRemoteCasTowerStore(repo, { remote: 'origin', retryBaseDelayMs: 0 });
      const burstTower = new ControlTower(repo, burstStore);
      const dec = burstTower.requestClearance({
        flightId: 'burst-11',
        flightName: 'burst-11',
        irHash: '0'.repeat(64),
        mapHash: null,
        zones: ['tracked.txt'],
        upstreamZones: [],
        baseSha: '0'.repeat(40),
        ttlMs: 300_000,
      });
      expect(dec.decision).toBe('CLEARED');
      expect(Number(fs.readFileSync(pushCountFile, 'utf8').trim())).toBe(11);
    } finally {
      process.env['PATH'] = origPath;
    }

    // (2) `git fly tower list` returns the exact same schema as `git fly tower status`
    const statusRes = spawnSync('node', [cliBin, 'tower', 'status', '--local', '--repo', repo, '--json'], { encoding: 'utf8' });
    const listRes = spawnSync('node', [cliBin, 'tower', 'list', '--local', '--repo', repo, '--json'], { encoding: 'utf8' });
    expect(statusRes.status).toBe(0);
    expect(listRes.status).toBe(0);
    const { updatedAt: _sUp, ...statusRest } = JSON.parse(statusRes.stdout) as Record<string, unknown>;
    const { updatedAt: _lUp, ...listRest } = JSON.parse(listRes.stdout) as Record<string, unknown>;
    expect(listRest).toEqual(statusRest);

    // (3) `git fly tower land` skips ignored/unmatched pathspecs when other zones are valid, and fails closed when 0 zones match
    fs.writeFileSync(path.join(repo, 'ignored.lock'), 'ignored-content\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v2\n', 'utf8');

    const onlyIgnored = spawnSync(
      'node',
      [cliBin, 'tower', 'land', 'land-only-ignored', '--zones', 'ignored.lock', '--message', 'should fail', '--local', '--no-rebase', '--repo', repo],
      { encoding: 'utf8' }
    );
    expect(onlyIgnored.status).toBe(1);
    expect(onlyIgnored.stderr).toContain('No tracked or unignored files matched');

    const mixedLand = spawnSync(
      'node',
      [cliBin, 'tower', 'land', 'land-mixed-ignored', '--zones', 'tracked.txt,ignored.lock', '--message', 'feat: skip ignored lock', '--local', '--no-rebase', '--repo', repo],
      { encoding: 'utf8' }
    );
    expect(mixedLand.status, `mixed land failed: ${mixedLand.stderr}\n${mixedLand.stdout}`).toBe(0);
    expect(mixedLand.stdout).toContain('[LANDED]');
    expect(mixedLand.stderr).toContain('skipping unmatched/ignored pathspec(s): [ignored.lock]');
    const committedFiles = execFileSync('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], { cwd: repo, encoding: 'utf8' })
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(committedFiles).toEqual(['tracked.txt']);

    // (4) listRepoFiles skips Rust/Python/build artifact directories (target/, build/, __pycache__, .venv, vendor)
    fs.mkdirSync(path.join(repo, 'target', 'debug', 'deps'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'target', 'debug', 'deps', 'huge.rs'), 'fn main() {}\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'build'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'build', 'gen.js'), 'export const x = 1;\n', 'utf8');
    fs.mkdirSync(path.join(repo, '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(repo, '__pycache__', 'mod.pyc'), 'x', 'utf8');
    const listed = listRepoFiles(repo);
    expect(listed).toContain('tracked.txt');
    expect(listed.some((f) => f.startsWith('target/') || f.startsWith('build/') || f.startsWith('__pycache__/'))).toBe(false);
    expect(matchGlob('tracked.txt', 'tracked.txt')).toBe(true);
    expect(matchGlob('**/*.txt', 'tracked.txt')).toBe(true);
    expect(matchGlob('**/*.rs', 'tracked.txt')).toBe(false);

    // (5) OpenSSH ControlMaster multiplexing helper respects opt-outs, existing GIT_SSH_COMMAND, and macOS sun_path <= 104B
    const muxEnv = buildGitSshMuxEnv({ HOME: makeTempDir('fbw-mux-home-') });
    const sshCmd = muxEnv['GIT_SSH_COMMAND'] ?? '';
    expect(sshCmd).toContain('ControlMaster=auto');
    expect(sshCmd).toContain('ControlPersist=120');
    const cpMatch = sshCmd.match(/ControlPath=(\S+)/);
    expect(cpMatch).not.toBeNull();
    const expandedPath = (cpMatch?.[1] ?? '').replace('%C', 'a'.repeat(40));
    expect(Buffer.byteLength(expandedPath, 'utf8')).toBeLessThanOrEqual(104);

    // Long HOME falls back to /tmp/fbw-ssh-<uid>/s-%C to stay <= 104B
    const longHomeMux = buildGitSshMuxEnv({ HOME: `/Users/${'x'.repeat(80)}` });
    const longCp = (longHomeMux['GIT_SSH_COMMAND'] ?? '').match(/ControlPath=(\S+)/)?.[1] ?? '';
    expect(Buffer.byteLength(longCp.replace('%C', 'a'.repeat(40)), 'utf8')).toBeLessThanOrEqual(104);

    // Respects FBW_NO_SSH_MUX=1 and preserves existing GIT_SSH_COMMAND
    const optedOut = buildGitSshMuxEnv({ HOME: '/tmp', FBW_NO_SSH_MUX: '1' });
    expect(optedOut['GIT_SSH_COMMAND']).toBeUndefined();
    const customSsh = buildGitSshMuxEnv({ HOME: '/tmp', GIT_SSH_COMMAND: 'ssh -i /custom/key' });
    expect(customSsh['GIT_SSH_COMMAND']).toBe('ssh -i /custom/key');

    // (6) ControlTower.requestClearance preserves existing same-flight ownerPid atomically without prior getStatus()
    const pidTower = new ControlTower(repo);
    const firstDec = pidTower.requestClearance({
      flightId: 'pid-preserve-flight',
      flightName: 'pid-preserve-flight',
      irHash: '0'.repeat(64),
      mapHash: null,
      zones: ['tracked.txt'],
      upstreamZones: [],
      baseSha: '0'.repeat(40),
      ttlMs: 300_000,
      ownerPid: process.pid,
    });
    expect(firstDec.decision).toBe('CLEARED');
    const secondDec = pidTower.requestClearance({
      flightId: 'pid-preserve-flight',
      flightName: 'pid-preserve-flight',
      irHash: '0'.repeat(64),
      mapHash: null,
      zones: ['tracked.txt'],
      upstreamZones: [],
      baseSha: '0'.repeat(40),
      ttlMs: 300_000,
    });
    expect(secondDec.decision).toBe('CLEARED');
    expect(secondDec.clearance?.ownerPid).toBe(process.pid);
    pidTower.releaseClearance('pid-preserve-flight', 'RELEASED');
  }, 20_000);

  it('closes Retro 4 defects: OpenSSH ControlPath <=100B with mktemp suffix for long HOME, transport vs rebase messaging, feature-branch --push upstream, and subdir map-check', () => {
    const cliBin = path.join(REPO_ROOT, 'bin', 'git-fly.ts');

    // (1) P0: buildGitSshMuxEnv uses short /tmp/gf-<uid> (<=75B expanded, <=100B with 17B mktemp), tightens 0o700, and rejects symlinks
    const longHome = '/opt/workspaces/profiles/alt-01';
    const longHomeMux = buildGitSshMuxEnv({ HOME: longHome });
    expect(longHomeMux['GIT_SSH_COMMAND']).toBeDefined();
    const cpMatch = /ControlPath=(\S+)/.exec(longHomeMux['GIT_SSH_COMMAND']!);
    expect(cpMatch).not.toBeNull();
    const cpBase = cpMatch![1]!.replace('%C', '');
    // Expanded ControlPath <= 75B and + 57B (%C + mktemp) <= 100B (macOS sun_path max 103)
    expect(Buffer.byteLength(cpBase, 'utf8') + 40).toBeLessThanOrEqual(75);
    expect(Buffer.byteLength(cpBase, 'utf8') + 57).toBeLessThanOrEqual(100);
    expect(cpMatch![1]).toContain('/tmp/gf-');

    const root = makeTempDir('git-fly-retro4-');
    // Symlink fallback -> cleanly falls back to non-muxed SSH (no GIT_SSH_COMMAND injected)
    const realTarget = path.join(root, 'real-dir');
    const symDir = path.join(root, 'sym-dir');
    fs.mkdirSync(realTarget, { recursive: true, mode: 0o700 });
    fs.symlinkSync(realTarget, symDir);
    const symFallback = buildGitSshMuxEnv({ FBW_SSH_MUX_DIR: symDir });
    expect(symFallback['GIT_SSH_COMMAND']).toBeUndefined();
    // Permissive existing dir is tightened to 0o700
    const permDir = path.join('/tmp', `gf-perm-${process.pid}-${Date.now() % 10000}`);
    try {
      fs.mkdirSync(permDir, { recursive: true, mode: 0o755 });
      fs.chmodSync(permDir, 0o755);
      const permMux = buildGitSshMuxEnv({ FBW_SSH_MUX_DIR: permDir });
      expect(permMux['GIT_SSH_COMMAND']).toContain(permDir);
      expect(fs.lstatSync(permDir).mode & 0o077).toBe(0);
    } finally {
      fs.rmSync(permDir, { recursive: true, force: true });
    }

    // (2) P1: tower land --push auto-sets upstream on a feature branch without @{u}
    const bareRemote = path.join(root, 'origin.git');
    const repo = path.join(root, 'dev');
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRemote], { stdio: 'pipe' });
    execFileSync('git', ['clone', bareRemote, repo], { stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: repo, stdio: 'pipe' });
    fs.mkdirSync(path.join(repo, 'src', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.fly'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'sub', 'a.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, '.fly', 'repo.map.fbw'),
      'map retro4_map {\n  zone core ["src/sub/a.ts"] tier internal\n  beacon unit kind det covers [core]\n}\n',
      'utf8'
    );
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repo, stdio: 'pipe' });

    // Create feature branch with NO upstream tracking ref
    execFileSync('git', ['checkout', '-b', 'feat/no-upstream'], { cwd: repo, stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, 'src', 'sub', 'a.ts'), 'export const a = 2;\n', 'utf8');
    const landFeat = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cliBin,
          'tower',
          'land',
          'land-feat-branch',
          '--zones',
          'src/sub/a.ts',
          '--message',
          'feat: push without pre-set upstream',
          '--push',
          '--local',
          '--repo',
          repo,
          '--json',
        ],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; pushed: boolean };
    expect(landFeat.ok).toBe(true);
    expect(landFeat.pushed).toBe(true);
    const remoteBranch = execFileSync('git', ['ls-remote', '--heads', bareRemote, 'feat/no-upstream'], { encoding: 'utf8' });
    expect(remoteBranch).toContain('refs/heads/feat/no-upstream');

    // (3) P1: map-check run from a subdirectory auto-resolves Git toplevel instead of E_MAP_EMPTY_ZONE
    const subCheck = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'map-check', path.join(repo, '.fly', 'repo.map.fbw'), '--strict', '--json'], {
        cwd: path.join(repo, 'src', 'sub'),
        encoding: 'utf8',
      })
    ) as { ok: boolean; grounding?: { files?: number } };
    expect(subCheck.ok).toBe(true);

    // (4) P1: tower land transport failure during pull --rebase reports transportError=true (not fake rebase conflict)
    execFileSync('git', ['checkout', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['remote', 'set-url', 'origin', 'ssh://invalid-host.invalid/nonexistent.git'], { cwd: repo, stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, 'src', 'sub', 'a.ts'), 'export const a = 3;\n', 'utf8');
    const transportFail = spawnSync(
      process.execPath,
      [
        cliBin,
        'tower',
        'land',
        'land-transport-fail',
        '--zones',
        'src/sub/a.ts',
        '--message',
        'feat: trigger transport error',
        '--local',
        '--repo',
        repo,
        '--json',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GIT_SSH_COMMAND: 'sh -c "echo \'Could not read from remote repository.\' >&2; exit 128"' },
      }
    );
    expect(transportFail.status).toBe(1);
    const parsedFail = JSON.parse(transportFail.stdout) as { ok: boolean; step: string; transportError?: boolean };
    expect(parsedFail.ok).toBe(false);
    expect(parsedFail.transportError).toBe(true);
    expect(parsedFail.step).toContain('transport');

    // (4b) Non-JSON mode (!opts.json) for tower land ALSO classifies transport errors (not dead code!)
    fs.writeFileSync(path.join(repo, 'src', 'sub', 'a.ts'), 'export const a = 4;\n', 'utf8');
    const towerNonJsonFail = spawnSync(
      process.execPath,
      [
        cliBin,
        'tower',
        'land',
        'land-transport-nonjson',
        '--zones',
        'src/sub/a.ts',
        '--message',
        'feat: trigger non-json transport error',
        '--local',
        '--repo',
        repo,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GIT_SSH_COMMAND: 'sh -c "echo \'Host key verification failed.\' >&2; exit 128"' },
      }
    );
    expect(towerNonJsonFail.status).toBe(1);
    expect(towerNonJsonFail.stderr).toContain('Git transport/SSH error');
    expect(towerNonJsonFail.stderr).not.toContain('Rebase failed and was cleanly aborted');

    // (4c) Non-JSON mode (!opts.json) for lane land ALSO classifies transport errors
    const laneOpenRes = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, 'lane', 'open', 'lane-transport-nonjson', '--zones', 'src/sub/a.ts', '--local', '--repo', repo, '--json'],
        { encoding: 'utf8' }
      )
    ) as { ok: boolean; lane: { worktreePath: string } };
    expect(laneOpenRes.ok).toBe(true);
    fs.writeFileSync(path.join(laneOpenRes.lane.worktreePath, 'src', 'sub', 'a.ts'), 'export const a = 5;\n', 'utf8');
    const laneNonJsonFail = spawnSync(
      process.execPath,
      [
        cliBin,
        'lane',
        'land',
        'lane-transport-nonjson',
        '--message',
        'feat: trigger lane non-json transport error',
        '--local',
        '--repo',
        repo,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GIT_SSH_COMMAND: 'sh -c "echo \'Permission denied (publickey).\' >&2; exit 128"' },
      }
    );
    expect(laneNonJsonFail.status).toBe(1);
    expect(laneNonJsonFail.stderr).toContain('Git transport/SSH error');
    execFileSync(process.execPath, [cliBin, 'lane', 'clean', 'lane-transport-nonjson', '--force', '--local', '--repo', repo], {
      stdio: 'pipe',
    });
  }, 20_000);
});

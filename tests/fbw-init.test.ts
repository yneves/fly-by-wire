import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_PRESETS,
  compileFlightFile,
  DEFAULT_FBW_DIR,
  defaultColdAgentFor,
  initRepository,
  proveFlight,
  resolveEffectiveFbwDir,
  validateSafeFbwDir,
} from '../src/index.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const GIT_FLY_BIN = path.join(REPO_ROOT, 'bin', 'git-fly.ts');

const tempDirs: string[] = [];

function makeTempGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'fbw-test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'FBW Test'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

function writeRel(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('git fly init — repo bootstrap & agent presets', () => {
  it('bootstraps an existing multi-folder TypeScript repo into a strictly grounded map & PROVEN starter flight', () => {
    const repo = makeTempGitRepo('fbw-init-clean-');
    writeRel(repo, 'src/types.ts', 'export interface Item { id: string }\n');
    writeRel(repo, 'src/core/calc.ts', "import type { Item } from '../types.ts';\nexport const idOf = (x: Item) => x.id;\n");
    writeRel(repo, 'src/api/handler.ts', "import { idOf } from '../core/calc.ts';\nexport const handle = () => idOf({ id: '1' });\n");
    writeRel(repo, 'tests/spec/contract.test.ts', "import { handle } from '../../src/api/handler.ts';\nexport const ok = handle() === '1';\n");

    const res = initRepository({ repoRoot: repo, agent: 'agy' });
    expect(res.ok).toBe(true);
    expect(res.agent).toBe('agy');
    expect(res.coldAgent).toBe('claude');
    expect(res.groundingFileCount).toBe(4);
    expect(res.undeclaredEdges).toBe(0);
    expect(res.zones).toContain('specs');
    expect(res.filesWritten).toContain('.fly/repo.map.fbw');
    expect(res.filesWritten).toContain('.fly/repo.envelope.fbw');
    expect(res.filesWritten).toContain('.fly/starter-flight.fbw');
    expect(res.filesWritten).toContain('.fly/adapters/run-lane.sh');
    expect(res.filesWritten).toContain('.fly/adapters/cold-audit.sh');
    expect(res.filesWritten).toContain('.gitignore');

    // Generated files promote `git fly` first (never legacy `fbw <subcmd>`)
    const genMap = fs.readFileSync(path.join(repo, '.fly/repo.map.fbw'), 'utf8');
    const genFlight = fs.readFileSync(path.join(repo, '.fly/starter-flight.fbw'), 'utf8');
    expect(genMap).toContain('git fly map-check');
    expect(genMap).toContain('git fly map-sync');
    expect(genMap).not.toMatch(/\bfbw (map-check|map-sync|prove|run)\b/);
    expect(genFlight).toContain('git fly prove');
    expect(genFlight).toContain('git fly run');
    expect(genFlight).not.toMatch(/\bfbw (map-check|map-sync|prove|run)\b/);

    // Re-running without --force preserves existing files
    const second = initRepository({ repoRoot: repo, agent: 'claude' });
    expect(second.filesWritten).toHaveLength(0);
    expect(second.filesSkipped.length).toBeGreaterThanOrEqual(6);

    // Re-running with --force updates presets
    const forced = initRepository({ repoRoot: repo, agent: 'grok', coldAgent: 'claude', force: true });
    expect(forced.agent).toBe('grok');
    expect(forced.coldAgent).toBe('claude');
    expect(fs.readFileSync(path.join(repo, '.fly/adapters/run-lane.sh'), 'utf8')).toContain('XAI_API_KEY');

    // Starter flight compiles & proves PROVEN against generated map + envelope
    const ir = compileFlightFile(path.join(repo, '.fly/starter-flight.fbw'), {
      repoRoot: repo,
      envelopePath: path.join(repo, '.fly/repo.envelope.fbw'),
      mapPath: path.join(repo, '.fly/repo.map.fbw'),
      prove: true,
      strictMap: true,
    });
    const proof = proveFlight(ir, ir.map ?? null, { repoRoot: repo, strictMap: true });
    expect(proof.status).toBe('PROVEN');
  });

  it('condenses circular imports in legacy repos via Tarjan SCC into an acyclic grounded map', () => {
    const repo = makeTempGitRepo('fbw-init-cyclic-');
    writeRel(repo, 'src/alpha/a.ts', "import { b } from '../beta/b.ts';\nexport const a = () => b;\n");
    writeRel(repo, 'src/beta/b.ts', "import { a } from '../alpha/a.ts';\nexport const b = () => a;\n");
    writeRel(repo, 'map/entry.ts', "import { a } from '../src/alpha/a.ts';\nexport const run = () => a;\n");

    const res = initRepository({ repoRoot: repo, agent: 'claude' });
    expect(res.ok).toBe(true);
    expect(res.undeclaredEdges).toBe(0);
    // Coupled SCC merged into a single acyclic zone, and reserved folder name "map" escaped to "z_map"
    expect(res.zones.some((z) => z.startsWith('coupled_'))).toBe(true);
    expect(res.zones).toContain('z_map');

    // Verify CLI map-check --strict passes cleanly on the synthesized map
    const cliOut = execFileSync(
      process.execPath,
      [GIT_FLY_BIN, 'map-check', path.join(repo, '.fly/repo.map.fbw'), '--repo', repo, '--strict', '--json'],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(cliOut) as { ok: boolean; grounding: { undeclaredEdges: unknown[] } };
    expect(parsed.ok).toBe(true);
    expect(parsed.grounding.undeclaredEdges).toHaveLength(0);
  });

  it('supports every agent preset with dissimilar cold-audit defaults and CLI git fly init --json', () => {
    for (const preset of AGENT_PRESETS) {
      const cold = defaultColdAgentFor(preset);
      if (preset !== 'shell') {
        expect(cold).not.toBe(preset);
      }
      const repo = makeTempGitRepo(`fbw-preset-${preset}-`);
      writeRel(repo, 'src/index.ts', 'export const hello = 1;\n');
      const out = execFileSync(
        process.execPath,
        [GIT_FLY_BIN, 'init', '--repo', repo, '--agent', preset, '--json'],
        { encoding: 'utf8' }
      );
      const res = JSON.parse(out) as { ok: boolean; agent: string; coldAgent: string };
      expect(res.ok).toBe(true);
      expect(res.agent).toBe(preset);
      expect(res.coldAgent).toBe(cold);
      const mode = fs.statSync(path.join(repo, '.fly/adapters/run-lane.sh')).mode & 0o111;
      expect(mode).not.toBe(0);
    }
  });

  it('emits real backend invocations for every non-shell coldAgent (including codex) and rejects outDir path traversal', () => {
    for (const coldPreset of ['agy', 'claude', 'grok', 'codex'] as const) {
      const repo = makeTempGitRepo(`fbw-cold-${coldPreset}-`);
      writeRel(repo, 'src/index.ts', 'export const ok = true;\n');
      initRepository({ repoRoot: repo, agent: 'shell', coldAgent: coldPreset });
      const script = fs.readFileSync(path.join(repo, '.fly/adapters/cold-audit.sh'), 'utf8');
      expect(script, `coldAgent=${coldPreset} must not emit placeholder`).not.toContain('placeholder');
      expect(script).toContain('COLD_AUDIT_PASS');
      expect(script).not.toMatch(/\/Applications\/[^\s'"]+\.app\//);
      if (coldPreset === 'codex') expect(script).toContain('exec "$PROMPT"');
      const runLaneScript = fs.readFileSync(path.join(repo, '.fly/adapters/run-lane.sh'), 'utf8');
      expect(runLaneScript).not.toMatch(/\/Applications\/[^\s'"]+\.app\//);
      const presetsRaw = fs.readFileSync(path.join(repo, '.fly/adapters/presets.json'), 'utf8');
      expect(presetsRaw).not.toMatch(/\/Applications\/[^\s'"]+\.app\//);
    }

    const repo = makeTempGitRepo('fbw-traversal-');
    writeRel(repo, 'src/index.ts', 'export const ok = true;\n');
    const escapedDir = path.resolve(repo, '../fbw-escaped-probe');
    expect(() => initRepository({ repoRoot: repo, outDir: '../fbw-escaped-probe' })).toThrow(/escapes|relative/i);
    expect(() => initRepository({ repoRoot: repo, outDir: '/tmp/fbw-abs-escape' })).toThrow(/escapes|relative/i);
    expect(() => validateSafeFbwDir('.git')).toThrow(/Invalid fbwDir/);
    expect(validateSafeFbwDir('.fly')).toBe('.fly');
    expect(fs.existsSync(escapedDir)).toBe(false);

    // Default dir is .fly with automatic fallback for legacy fbw/ repos
    const freshRepo = makeTempGitRepo('fbw-dir-fresh-');
    expect(DEFAULT_FBW_DIR).toBe('.fly');
    expect(resolveEffectiveFbwDir(freshRepo)).toBe('.fly');
    writeRel(freshRepo, 'fbw/repo.map.fbw', 'map legacy {\n  zone app {\n    paths ["src/**"]\n  }\n}\n');
    expect(resolveEffectiveFbwDir(freshRepo)).toBe('fbw');
    writeRel(freshRepo, '.fly/repo.map.fbw', 'map modern {\n  zone app {\n    paths ["src/**"]\n  }\n}\n');
    expect(resolveEffectiveFbwDir(freshRepo)).toBe('.fly');
    expect(resolveEffectiveFbwDir(freshRepo, 'fbw')).toBe('fbw');
  });

  it('bootstraps .fly/gates.json, .fly/allowed_signers, and thin CI workflow via git fly init --attest --ci-verify', () => {
    const repo = makeTempGitRepo('fbw-init-attest-');
    writeRel(repo, 'package.json', JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2));
    writeRel(repo, 'src/index.ts', 'export const v = 1;\n');
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-init-key-'));
    tempDirs.push(keyDir);
    const privKey = path.join(keyDir, 'id_ed25519');
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', privKey, '-C', 'dev@example.com'], { stdio: 'pipe' });

    const out = execFileSync(
      'node',
      [
        GIT_FLY_BIN,
        'init',
        '--repo',
        repo,
        '--attest',
        '--ci-verify',
        '--sign-key',
        `${privKey}.pub`,
        '--principal',
        'dev@example.com',
        '--json',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const parsed = JSON.parse(out) as {
      ok: boolean;
      attestBootstrapped?: boolean;
      ciVerifyWritten?: boolean;
      filesWritten: string[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.attestBootstrapped).toBe(true);
    expect(parsed.ciVerifyWritten).toBe(true);
    expect(parsed.filesWritten).toContain('.fly/gates.json');
    expect(parsed.filesWritten).toContain('.fly/allowed_signers');
    expect(parsed.filesWritten).toContain('.github/workflows/fbw-verify.yml');
    expect(fs.existsSync(path.join(repo, '.fbw'))).toBe(false);

    const gatesJson = JSON.parse(fs.readFileSync(path.join(repo, '.fly/gates.json'), 'utf8')) as {
      schema: string;
      signers: string;
      requireSigned: boolean;
      gates: Array<{ id: string; cmd: string }>;
    };
    expect(gatesJson.schema).toBe('fbw-gates/v1');
    expect(gatesJson.signers).toBe('.fly/allowed_signers');
    expect(gatesJson.requireSigned).toBe(true);
    expect(gatesJson.gates[0]?.cmd).toBe('npm test');

    const gitignore = fs.readFileSync(path.join(repo, '.gitignore'), 'utf8');
    expect(gitignore).toContain('.fly/runs/');
    expect(gitignore).toContain('.fly/airspace-runs/');
    expect(gitignore).toContain('.fly/learnings/');
    expect(gitignore).not.toContain('.fbw');

    const ciYml = fs.readFileSync(path.join(repo, '.github/workflows/fbw-verify.yml'), 'utf8');
    expect(ciYml).toContain('verify HEAD --fetch-notes --require-signed');

    // Idempotent second run without --force skips existing policy files
    const out2 = execFileSync('node', [GIT_FLY_BIN, 'init', '--repo', repo, '--attest', '--ci-verify', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed2 = JSON.parse(out2) as { filesSkipped: string[] };
    expect(parsed2.filesSkipped).toContain('.fly/gates.json');
    expect(parsed2.filesSkipped).toContain('.fly/allowed_signers');
    expect(parsed2.filesSkipped).toContain('.github/workflows/fbw-verify.yml');

    // End-to-end: commit bootstrapped files, run git fly attest --sign, and verify --require-signed
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'bootstrap attest'], { cwd: repo, stdio: 'pipe' });

    const attestOut = execFileSync(
      'node',
      [GIT_FLY_BIN, 'attest', 'HEAD', '--sign', '--sign-key', privKey, '--principal', 'dev@example.com', '--repo', repo, '--json'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const att = JSON.parse(attestOut) as { ok: boolean; signed: boolean };
    expect(att.ok).toBe(true);
    expect(att.signed).toBe(true);

    const verOut = execFileSync(
      'node',
      [GIT_FLY_BIN, 'verify', 'HEAD', '--require-signed', '--repo', repo, '--json'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const ver = JSON.parse(verOut) as { ok: boolean };
    expect(ver.ok).toBe(true);
  }, 20_000);
});

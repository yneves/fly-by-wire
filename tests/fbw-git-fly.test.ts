import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkMap,
  compileFlightFile,
  computeProofHash,
  ControlTower,
  FBW_NOTES_REF,
  FBW_VERSION,
  formatFbwTrailers,
  getGitHooksStatus,
  GitRemoteCasTowerStore,
  groundMapToRepo,
  handleMcpRequest,
  initRepository,
  installGitHooks,
  parseFbwTrailers,
  parsePrePushStdinCommits,
  parseSource,
  proveFlight,
  readCommitProofNote,
  runFlight,
  runPreCommitGuard,
  runPrePushGuard,
  uninstallGitHooks,
  verifyCommit,
  verifyCommitRange,
  writeCommitProofNote,
} from '../src/index.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const GIT_FLY_BIN = path.join(REPO_ROOT, 'bin', 'git-fly.ts');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(prefix: string): string {
  const dir = makeTempDir(prefix);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'git-fly-test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Git Fly Test'], { cwd: dir, stdio: 'pipe' });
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

describe('git fly v2.2 — Native Git Plumbing, Polyglot T0, Proof-Carrying Commits, Remote CAS & Hooks', () => {
  it('1. dispatches native git-fly CLI (--version, help, and direct <flight.fbw> shorthand)', () => {
    const verRaw = execFileSync(process.execPath, [GIT_FLY_BIN, '--version', '--json'], { encoding: 'utf8' });
    const ver = JSON.parse(verRaw) as { name: string; version: string; minor: string };
    expect(ver.version).toBe(FBW_VERSION);

    const helpOut = execFileSync(process.execPath, [GIT_FLY_BIN, '--help'], { encoding: 'utf8' });
    expect(helpOut).toContain('git fly --version');
    expect(helpOut).toContain('git fly verify');
    expect(helpOut).toContain('git fly hooks');

    const shorthandOut = execFileSync(
      process.execPath,
      [
        GIT_FLY_BIN,
        path.join(REPO_ROOT, 'examples/proven-flight.fbw'),
        '--envelope',
        path.join(REPO_ROOT, 'examples/repo.envelope.fbw'),
        '--map',
        path.join(REPO_ROOT, 'examples/repo.map.fbw'),
        '--repo',
        REPO_ROOT,
        '--strict-map',
        '--require-proof',
        '--adapter',
        'dry-run',
        '--no-soak',
        '--json',
      ],
      { encoding: 'utf8' }
    );
    const runRes = JSON.parse(shorthandOut) as { status: string };
    expect(runRes.status).toBe('LANDED');
  });

  it('2. grounds polyglot T0 imports across Python, Go, and Rust repos (and catches undeclared drift)', () => {
    // 2a. Python
    const pyRepo = makeTempGitRepo('git-fly-py-');
    writeRel(pyRepo, 'core/models.py', '"""from api import illegal_docstring_ref"""\n# import api.handler\nVALUE = 42\n');
    writeRel(pyRepo, 'api/handler.py', 'from ..core.models import VALUE\nfrom core import models\ndef get(): return VALUE\n');
    const pyInit = initRepository({ repoRoot: pyRepo, agent: 'shell' });
    expect(pyInit.ok).toBe(true);
    expect(pyInit.groundingFileCount).toBe(2);
    expect(pyInit.undeclaredEdges).toBe(0);

    const pyMapAst = parseSource(fs.readFileSync(path.join(pyRepo, 'fbw/repo.map.fbw'), 'utf8')).maps[0];
    expect(pyMapAst).toBeDefined();
    const pyChecked = checkMap(pyMapAst);
    expect(pyChecked.ok).toBe(true);
    if (pyChecked.ok) {
      expect(groundMapToRepo(pyChecked.compiledMap, pyRepo, { strict: true }).ok).toBe(true);
      // Introduce undeclared reverse import core -> api
      writeRel(pyRepo, 'core/models.py', 'from api.handler import get\nVALUE = 42\n');
      const pyDrift = groundMapToRepo(pyChecked.compiledMap, pyRepo, { strict: true });
      expect(pyDrift.ok).toBe(false);
      expect(pyDrift.undeclaredEdges.length).toBeGreaterThanOrEqual(1);
    }

    // 2b. Go
    const goRepo = makeTempGitRepo('git-fly-go-');
    writeRel(goRepo, 'go.mod', 'module github.com/acme/demo\n\ngo 1.23\n');
    writeRel(goRepo, 'internal/auth/auth.go', 'package auth\n\n// import "github.com/acme/demo/cmd/server"\nfunc Ok() bool { return true }\n');
    writeRel(
      goRepo,
      'cmd/server/main.go',
      'package main\n\nimport (\n\t"fmt"\n\t"github.com/acme/demo/internal/auth"\n)\nfunc main() { fmt.Println(auth.Ok()) }\n'
    );
    const goInit = initRepository({ repoRoot: goRepo, agent: 'shell' });
    expect(goInit.ok).toBe(true);
    expect(goInit.groundingFileCount).toBe(2);
    expect(goInit.undeclaredEdges).toBe(0);

    const goMapAst = parseSource(fs.readFileSync(path.join(goRepo, 'fbw/repo.map.fbw'), 'utf8')).maps[0];
    const goChecked = checkMap(goMapAst);
    expect(goChecked.ok).toBe(true);
    if (goChecked.ok) {
      expect(groundMapToRepo(goChecked.compiledMap, goRepo, { strict: true }).observedEdges.length).toBe(1);
      writeRel(goRepo, 'internal/auth/auth.go', 'package auth\nimport "github.com/acme/demo/cmd/server"\nfunc Ok() bool { return true }\n');
      expect(groundMapToRepo(goChecked.compiledMap, goRepo, { strict: true }).ok).toBe(false);
    }

    // 2c. Rust
    const rsRepo = makeTempGitRepo('git-fly-rs-');
    writeRel(rsRepo, 'src/core/mod.rs', '/* use crate::api::serve; */\npub fn ping() -> u8 { 1 }\n');
    writeRel(rsRepo, 'src/api/mod.rs', 'use crate::core::ping;\npub fn serve() -> u8 { ping() }\n');
    const rsInit = initRepository({ repoRoot: rsRepo, agent: 'shell' });
    expect(rsInit.ok).toBe(true);
    expect(rsInit.groundingFileCount).toBe(2);
    expect(rsInit.undeclaredEdges).toBe(0);

    const rsMapAst = parseSource(fs.readFileSync(path.join(rsRepo, 'fbw/repo.map.fbw'), 'utf8')).maps[0];
    const rsChecked = checkMap(rsMapAst);
    expect(rsChecked.ok).toBe(true);
    if (rsChecked.ok) {
      expect(groundMapToRepo(rsChecked.compiledMap, rsRepo, { strict: true }).observedEdges.length).toBe(1);
      writeRel(rsRepo, 'src/core/mod.rs', 'use crate::api::serve;\npub fn ping() -> u8 { serve() }\n');
      expect(groundMapToRepo(rsChecked.compiledMap, rsRepo, { strict: true }).ok).toBe(false);
    }
  });

  it('3. stamps FBW-* trailers + refs/notes/fbw on landed commits and verifies / catches tampering offline', async () => {
    const repo = makeTempGitRepo('git-fly-proof-commit-');
    writeRel(repo, 'src/app.ts', 'export const version = 1;\n');
    writeRel(repo, 'tests/spec/app.test.ts', "import { version } from '../../src/app.ts';\nexport const ok = version >= 1;\n");
    writeRel(
      repo,
      'fbw/repo.map.fbw',
      `map demo_map {
  zone app ["src/app.ts"] tier internal
  zone specs ["tests/spec/**"] tier contract depends [app] restricted
  beacon det kind det covers [app]
  beacon cold kind cold covers [app]
}
`
    );
    writeRel(
      repo,
      'fbw/repo.envelope.fbw',
      `envelope repo {
  tension <= 2
  measure <= 200 loc
  budget <= $10.00
  vote >= 2 dissimilar
  lock "tests/spec/**"
}
`
    );
    writeRel(
      repo,
      'fbw/flight.fbw',
      `flight ship_app in repo {
  destination app_v2 on demo_map {
    reach [app]
    preserve [specs]
    require beacons [det, cold]
    intent "Update app version with proof-carrying commit"
    exclude ["tests/spec/**"]
  }
  lane bump {
    agent "shell"
    owns ["src/app.ts"]
    budget $1.00
    cmd "printf 'export const version = 2;\\n' > src/app.ts"
  }
  vote verify {
    quorum unanimous
    channel det "true" beacon det
    channel cold "true" beacon cold blind
  }
  sequence {
    bar 1: bump
    bar 2: verify
    bar 3: ~soak(0s) >> land(serial, packet: ast)
  }
}
`
    );
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: repo, stdio: 'pipe' });

    const ir = compileFlightFile(path.join(repo, 'fbw/flight.fbw'), {
      repoRoot: repo,
      envelopePath: path.join(repo, 'fbw/repo.envelope.fbw'),
      mapPath: path.join(repo, 'fbw/repo.map.fbw'),
      prove: true,
      strictMap: true,
    });
    const res = await runFlight(ir, {
      repoRoot: repo,
      compiledMap: ir.map ?? null,
      adapter: 'shell',
      applyToRepo: true,
      noSoak: true,
      strictMap: true,
      requireProof: true,
      tower: 'local',
      gitNotes: true,
    });
    expect(res.status).toBe('LANDED');

    // Inspect Git trailers and refs/notes/fbw on landed HEAD
    const headMsg = execFileSync('git', ['show', '-s', '--format=%B', 'HEAD'], { cwd: repo, encoding: 'utf8' });
    const trailers = parseFbwTrailers(headMsg);
    expect(trailers.flight).toBe('ship_app');
    expect(trailers.lane).toBe('bump');
    expect(trailers.irHash).toBe(ir.irHash);
    expect(trailers.proofHash).toBe(ir.proof?.proofHash);
    expect(trailers.theorems).toBe('T0-T6 PROVEN');

    const note = readCommitProofNote(repo, 'HEAD');
    expect(note).not.toBeNull();
    expect(note?.schema).toBe('fbw-commit-proof/v1');
    expect(note?.flight).toBe('ship_app');
    expect(note?.proofHash).toBe(ir.proof?.proofHash);
    expect(note?.voteSummary).toContain('det=PASS');

    // CLI `git fly verify HEAD --require-proof --json` passes cleanly
    const cliVerifyRaw = execFileSync(
      process.execPath,
      [GIT_FLY_BIN, 'verify', 'HEAD', '--repo', repo, '--require-proof', '--json'],
      { encoding: 'utf8' }
    );
    const cliVerify = JSON.parse(cliVerifyRaw) as { ok: boolean; provenCommits: number; mapGrounded: boolean };
    expect(cliVerify.ok).toBe(true);
    expect(cliVerify.provenCommits).toBe(1);
    expect(cliVerify.mapGrounded).toBe(true);

    // Tamper proof note -> verifyCommit MUST catch forgery!
    if (note) {
      writeCommitProofNote(repo, 'HEAD', { ...note, proofHash: '0'.repeat(64) });
      const tampered = verifyCommit(repo, 'HEAD', { locks: ['tests/spec/**'], requireProof: true });
      expect(tampered.ok).toBe(false);
      expect(tampered.errors.some((e) => e.includes('mismatch'))).toBe(true);
    }

    // Direct locked spec edit without override fails verifyCommit; with FBW-Override: lock + allowOverride passes
    writeRel(repo, 'tests/spec/app.test.ts', "import { version } from '../../src/app.ts';\nexport const ok = version === 2;\n");
    execFileSync('git', ['add', 'tests/spec/app.test.ts'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'chore: update spec'], { cwd: repo, stdio: 'pipe' });
    expect(verifyCommit(repo, 'HEAD', { locks: ['tests/spec/**'] }).ok).toBe(false);

    execFileSync('git', ['commit', '--amend', '-m', 'chore: update spec\n\nFBW-Override: lock'], { cwd: repo, stdio: 'pipe' });
    expect(verifyCommit(repo, 'HEAD', { locks: ['tests/spec/**'], allowOverride: true }).ok).toBe(true);
    expect(FBW_NOTES_REF).toBe('refs/notes/fbw');
  });

  it('4. coordinates two independent clones via serverless Git Remote CAS Control Tower (refs/fbw/tower)', () => {
    const bare = makeTempDir('git-fly-bare-');
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare, stdio: 'pipe' });

    const seed = makeTempGitRepo('git-fly-seed-');
    writeRel(seed, 'README.md', '# demo\n');
    execFileSync('git', ['add', '.'], { cwd: seed, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: seed, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: seed, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seed, stdio: 'pipe' });

    const cloneA = makeTempDir('git-fly-cloneA-');
    const cloneB = makeTempDir('git-fly-cloneB-');
    execFileSync('git', ['clone', bare, cloneA], { stdio: 'pipe' });
    execFileSync('git', ['clone', bare, cloneB], { stdio: 'pipe' });

    const towerA = new ControlTower(cloneA, new GitRemoteCasTowerStore(cloneA, { remote: 'origin' }));
    const towerB = new ControlTower(cloneB, new GitRemoteCasTowerStore(cloneB, { remote: 'origin' }));

    // Clone A clears zone [auth] via pure Git CAS push to origin refs/fbw/tower
    const c1 = towerA.requestClearance({
      flightId: 'flight-a',
      flightName: 'auth_fix',
      irHash: 'a'.repeat(64),
      mapHash: null,
      zones: ['auth'],
      upstreamZones: [],
      baseSha: 'HEAD',
    });
    expect(c1.decision).toBe('CLEARED');

    // Clone B immediately sees Clone A's clearance and is HELD on overlapping [auth]
    const c2Overlap = towerB.requestClearance({
      flightId: 'flight-b-overlap',
      flightName: 'auth_refactor',
      irHash: 'b'.repeat(64),
      mapHash: null,
      zones: ['auth'],
      upstreamZones: [],
      baseSha: 'HEAD',
    });
    expect(c2Overlap.decision).toBe('HOLD');
    expect(c2Overlap.blockers.map((b) => b.flightId)).toEqual(['flight-a']);

    // Clone B clears disjoint [billing] concurrently -> pushed as 2nd commit on refs/fbw/tower!
    const c2Disjoint = towerB.requestClearance({
      flightId: 'flight-b-billing',
      flightName: 'billing_fix',
      irHash: 'c'.repeat(64),
      mapHash: null,
      zones: ['billing'],
      upstreamZones: [],
      baseSha: 'HEAD',
    });
    expect(c2Disjoint.decision).toBe('CLEARED');

    // Bare remote has a real 2-commit immutable history on refs/fbw/tower
    const refLogCount = execFileSync('git', ['rev-list', '--count', 'refs/fbw/tower'], { cwd: bare, encoding: 'utf8' }).trim();
    expect(Number(refLogCount)).toBe(2);

    // CLI `git fly tower status --remote origin --json` from Clone A shows BOTH active clearances
    const cliStatusRaw = execFileSync(
      process.execPath,
      [GIT_FLY_BIN, 'tower', 'status', '--repo', cloneA, '--remote', 'origin', '--json'],
      { encoding: 'utf8' }
    );
    const cliStatus = JSON.parse(cliStatusRaw) as { clearances: { flightId: string }[] };
    expect(cliStatus.clearances.map((c) => c.flightId).sort()).toEqual(['flight-a', 'flight-b-billing']);

    // Release Clone A -> Clone B can now acquire [auth]
    towerA.releaseClearance('flight-a', 'LANDED', null, ['auth']);
    const c3 = towerB.requestClearance({
      flightId: 'flight-b-auth-retry',
      flightName: 'auth_refactor',
      irHash: 'd'.repeat(64),
      mapHash: null,
      zones: ['auth'],
      upstreamZones: [],
      baseSha: 'HEAD',
    });
    expect(c3.decision).toBe('CLEARED');
  });

  it('5. installs Git hooks + .gitattributes, enforces pre-commit/pre-push guards, and exposes MCP tools', async () => {
    const repo = makeTempGitRepo('git-fly-hooks-');
    writeRel(repo, 'src/core.ts', 'export const x = 1;\n');
    writeRel(repo, 'tests/spec/core.test.ts', "import { x } from '../../src/core.ts';\nexport const ok = x === 1;\n");
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    // `initRepository` with installHooks + syncGitAttributes
    const initRes = initRepository({ repoRoot: repo, agent: 'agy', installHooks: true, syncGitAttributes: true });
    expect(initRes.ok).toBe(true);
    expect(initRes.hooksInstalled).toEqual(['pre-commit', 'pre-push']);
    expect(initRes.gitAttributesUpdated).toBe(true);

    // Git natively reads fbw-lock attribute via `git check-attr`!
    const attrOut = execFileSync('git', ['check-attr', 'fbw-lock', 'tests/spec/core.test.ts'], {
      cwd: repo,
      encoding: 'utf8',
    });
    expect(attrOut).toContain('fbw-lock: true');

    const statusBefore = getGitHooksStatus(repo);
    expect(statusBefore.preCommitInstalled).toBe(true);
    expect(statusBefore.prePushInstalled).toBe(true);
    expect(statusBefore.gitAttributesManaged).toBe(true);

    // Stage locked spec edit -> pre-commit MUST FAIL
    writeRel(repo, 'tests/spec/core.test.ts', "import { x } from '../../src/core.ts';\nexport const ok = x === 999;\n");
    execFileSync('git', ['add', 'tests/spec/core.test.ts'], { cwd: repo, stdio: 'pipe' });
    const blocked = runPreCommitGuard(repo, { locks: ['tests/spec/**'], measureLoc: 200 });
    expect(blocked.ok).toBe(false);
    expect(blocked.errors[0]).toContain('tests/spec/core.test.ts');

    // Unstage locked edit, stage clean unlocked edit -> pre-commit PASSES, then commit it
    execFileSync('git', ['checkout', '--', 'tests/spec/core.test.ts'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['reset', 'HEAD', 'tests/spec/core.test.ts'], { cwd: repo, stdio: 'pipe' });
    writeRel(repo, 'src/core.ts', 'export const x = 2;\n');
    execFileSync('git', ['add', 'src/core.ts'], { cwd: repo, stdio: 'pipe' });
    const clean = runPreCommitGuard(repo, { locks: ['tests/spec/**'], measureLoc: 200 });
    expect(clean.ok).toBe(true);
    execFileSync('git', ['commit', '-m', 'feat: bump x'], { cwd: repo, stdio: 'pipe' });

    // Tower FREEZE NOTAM blocks pre-push
    const tower = new ControlTower(repo);
    tower.postNotam({ kind: 'FREEZE', flightId: null, headSha: null, zones: ['src_core'], summary: 'Release freeze' });
    const frozenPush = runPrePushGuard(repo, { locks: ['tests/spec/**'] });
    expect(frozenPush.ok).toBe(false);
    expect(frozenPush.errors[0]).toContain('FREEZE');

    // MCP tools `fbw_hooks_install` + `fbw_verify_commit`
    const mcpHooksStatus = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: { name: 'fbw_hooks_install', arguments: { action: 'status', repoRoot: repo } },
    });
    const stPayload = JSON.parse((mcpHooksStatus?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as {
      preCommitInstalled: boolean;
    };
    expect(stPayload.preCommitInstalled).toBe(true);

    const mcpVerify = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 32,
      method: 'tools/call',
      params: { name: 'fbw_verify_commit', arguments: { range: 'HEAD', repoRoot: repo } },
    });
    const vPayload = JSON.parse((mcpVerify?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as {
      ok: boolean;
      commitsChecked: number;
    };
    expect(vPayload.ok).toBe(true);
    expect(vPayload.commitsChecked).toBe(1);

    // Clean uninstall removes managed hooks
    const un = uninstallGitHooks(repo);
    expect(un.removed.sort()).toEqual(['pre-commit', 'pre-push']);
    expect(getGitHooksStatus(repo).preCommitInstalled).toBe(false);
    expect(verifyCommitRange(repo, 'HEAD').ok).toBe(true);
  });

  it('6. closes Round 1 blind-verify security & edge-case findings (FIND-01..FIND-11)', async () => {
    // FIND-01: Reject shell injection & path traversal in fbwDir
    const r01 = makeTempGitRepo('git-fly-f01-');
    writeRel(r01, 'src/a.ts', 'export const a = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: r01, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: r01, stdio: 'pipe' });
    expect(() => installGitHooks({ repoRoot: r01, fbwDir: 'fbw$(touch /tmp/pwn)' })).toThrow(/E_CLI|Invalid fbwDir/);
    expect(() => installGitHooks({ repoRoot: r01, fbwDir: '../outside' })).toThrow(/E_CLI|Invalid fbwDir/);
    const mcpBadDir = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'fbw_hooks_install', arguments: { action: 'install', repoRoot: r01, fbwDir: 'fbw;id' } },
    });
    expect((mcpBadDir?.result as { isError?: boolean }).isError).toBe(true);

    // FIND-02: Reject Git option/helper injection in remote, ref, rev, and range
    expect(() => new GitRemoteCasTowerStore(r01, { remote: '--upload-pack=touch /tmp/pwn' })).toThrow(/Invalid Git remote/);
    expect(() => new GitRemoteCasTowerStore(r01, { remote: 'ext::sh -c id' })).toThrow(/Invalid Git remote/);
    expect(() => new GitRemoteCasTowerStore(r01, { remote: 'origin', ref: '--evil' })).toThrow(/Invalid Git ref/);
    expect(() => verifyCommit(r01, '--all')).toThrow(/Invalid Git revision/);
    expect(() => verifyCommitRange(r01, 'HEAD..--all')).toThrow(/Invalid Git revision/);
    expect(() => readCommitProofNote(r01, '--help')).toThrow(/Invalid Git revision/);

    // FIND-03: Remote CAS pushes use --no-verify (no pre-push recursion or FREEZE self-lockout),
    // and runPrePushGuard checks BOTH local and remote FREEZE read-only without mutating/pushing
    const bare03 = makeTempDir('git-fly-f03-bare-');
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare03, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', bare03], { cwd: r01, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: r01, stdio: 'pipe' });
    installGitHooks({ repoRoot: r01, fbwDir: 'fbw' });
    const remoteTower = new ControlTower(r01, new GitRemoteCasTowerStore(r01, { remote: 'origin' }));
    remoteTower.postNotam({ kind: 'FREEZE', flightId: null, headSha: null, zones: ['core'], summary: 'Remote freeze' });
    // Second remote Tower op MUST NOT be blocked by own pre-push hook!
    const clrAfterFreeze = remoteTower.requestClearance({
      flightId: 'f03-clr',
      flightName: 'f03',
      irHash: 'a'.repeat(64),
      mapHash: null,
      zones: ['other'],
      upstreamZones: [],
      baseSha: 'HEAD',
      ttlMs: 1,
    });
    expect(clrAfterFreeze.decision).toBe('CLEARED');
    // Remote freeze blocks pre-push cleanly
    expect(runPrePushGuard(r01, { remote: 'origin' }).ok).toBe(false);
    // Separate repo with ONLY local FREEZE and clean remote MUST STILL block pre-push when remote='origin'
    const r03Local = makeTempGitRepo('git-fly-f03-local-');
    writeRel(r03Local, 'src/a.ts', 'export const a = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: r03Local, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: r03Local, stdio: 'pipe' });
    const bareClean = makeTempDir('git-fly-f03-clean-');
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareClean, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', bareClean], { cwd: r03Local, stdio: 'pipe' });
    new ControlTower(r03Local).postNotam({ kind: 'FREEZE', flightId: null, headSha: null, zones: ['core'], summary: 'Local freeze' });
    const localBlocked = runPrePushGuard(r03Local, { remote: 'origin' });
    expect(localBlocked.ok).toBe(false);
    expect(localBlocked.errors[0]).toContain('local:');

    // FIND-04: Merge-commit lock bypass, null/stolen proof, 1-char hash prefix, corrupt note, body-prose override, provenCommits
    const r04 = makeTempGitRepo('git-fly-f04-');
    writeRel(r04, 'src/a.ts', 'export const a = 1;\n');
    writeRel(r04, 'tests/spec/a.test.ts', 'export const ok = true;\n');
    execFileSync('git', ['add', '.'], { cwd: r04, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: r04, stdio: 'pipe' });
    execFileSync('git', ['checkout', '-b', 'sneaky'], { cwd: r04, stdio: 'pipe' });
    writeRel(r04, 'tests/spec/a.test.ts', 'export const ok = false;\n');
    execFileSync('git', ['add', '.'], { cwd: r04, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'sneaky lock change'], { cwd: r04, stdio: 'pipe' });
    execFileSync('git', ['checkout', 'main'], { cwd: r04, stdio: 'pipe' });
    writeRel(r04, 'src/a.ts', 'export const a = 2;\n');
    execFileSync('git', ['add', '.'], { cwd: r04, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'main change'], { cwd: r04, stdio: 'pipe' });
    execFileSync('git', ['merge', '--no-ff', 'sneaky', '-m', 'merge sneaky'], { cwd: r04, stdio: 'pipe' });
    const mergeCheck = verifyCommit(r04, 'HEAD', { locks: ['tests/spec/**'] });
    expect(mergeCheck.ok).toBe(false);
    expect(mergeCheck.filesChanged).toContain('tests/spec/a.test.ts');

    // Body-prose FBW-Override: lock must NOT bypass lock checks
    writeRel(r04, 'tests/spec/a.test.ts', 'export const ok = 3;\n');
    execFileSync('git', ['add', '.'], { cwd: r04, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'chore: body spoof\n\nFBW-Override: lock\n\nStill body prose after it.'], { cwd: r04, stdio: 'pipe' });
    expect(verifyCommit(r04, 'HEAD', { locks: ['tests/spec/**'], allowOverride: true }).ok).toBe(false);
    expect(parseFbwTrailers('chore: no blank line\nFBW-Override: lock').override).toBeUndefined();

    // Null proof, stolen cross-flight proof, 1-char hash prefix, corrupt note missing laneOwns, trailers-only provenCommits
    writeRel(r04, 'src/a.ts', 'export const a = 3;\n');
    execFileSync('git', ['add', '.'], { cwd: r04, stdio: 'pipe' });
    const fakeIrHash = 'd'.repeat(64);
    const otherIr = compileFlightFile(path.join(REPO_ROOT, 'examples/proven-flight.fbw'), {
      repoRoot: REPO_ROOT,
      envelopePath: path.join(REPO_ROOT, 'examples/repo.envelope.fbw'),
      mapPath: path.join(REPO_ROOT, 'examples/repo.map.fbw'),
      prove: true,
      strictMap: true,
    });
    const stolenProof = proveFlight(otherIr, otherIr.map ?? null, { repoRoot: REPO_ROOT, strictMap: true });
    execFileSync(
      'git',
      ['commit', '-m', `feat: spoof\n\nFBW-Flight: my_flight\nFBW-IR-Hash: d\nFBW-Proof-Hash: ${stolenProof.proofHash}`],
      { cwd: r04, stdio: 'pipe' }
    );
    // Trailers without note must NOT increment provenCommits
    expect(verifyCommitRange(r04, 'HEAD').provenCommits).toBe(0);
    // Corrupt note omitting laneOwns must FAIL cleanly without TypeError
    execFileSync('git', ['notes', `--ref=${FBW_NOTES_REF}`, 'add', '-f', '-m', '{"schema":"fbw-commit-proof/v1","flight":"my_flight","irHash":"' + fakeIrHash + '"}', 'HEAD'], { cwd: r04, stdio: 'pipe' });
    const corruptCheck = verifyCommit(r04, 'HEAD');
    expect(corruptCheck.ok).toBe(false);
    expect(corruptCheck.errors[0]).toContain('corrupt proof note');
    // Stolen proof from another flight + 1-char irHash prefix MUST FAIL
    writeCommitProofNote(r04, 'HEAD', {
      schema: 'fbw-commit-proof/v1',
      flight: 'my_flight',
      lane: 'work',
      bar: 1,
      irHash: fakeIrHash,
      proofHash: stolenProof.proofHash,
      mapName: null,
      mapHash: null,
      theorems: 'T0-T6 PROVEN',
      voteSummary: 'det=PASS',
      blastTier: 'T1-internal-narrow',
      laneOwns: ['src/a.ts'],
      files: ['src/a.ts'],
      loc: 1,
      goArounds: 0,
      landedAt: new Date().toISOString(),
      proof: stolenProof,
    });
    const stolenCheck = verifyCommit(r04, 'HEAD', { requireProof: true });
    expect(stolenCheck.ok).toBe(false);
    expect(stolenCheck.errors.some((e) => e.includes('irHash') && e.includes('embedded proof flight'))).toBe(true);
    // Null proof under requireProof=true MUST FAIL
    writeCommitProofNote(r04, 'HEAD', {
      schema: 'fbw-commit-proof/v1',
      flight: 'my_flight',
      lane: 'work',
      bar: 1,
      irHash: fakeIrHash,
      proofHash: null,
      mapName: null,
      mapHash: null,
      theorems: 'UNPROVEN',
      voteSummary: 'none',
      blastTier: 'T0-none',
      laneOwns: ['src/a.ts'],
      files: ['src/a.ts'],
      loc: 1,
      goArounds: 0,
      landedAt: new Date().toISOString(),
      proof: null,
    });
    expect(verifyCommit(r04, 'HEAD', { requireProof: true }).ok).toBe(false);

    // FIND-05: pre-push verifies EVERY commit in stdin push tuple, not just HEAD
    const r05 = makeTempGitRepo('git-fly-f05-');
    writeRel(r05, 'src/a.ts', 'export const a = 1;\n');
    writeRel(r05, 'tests/spec/a.test.ts', 'export const ok = true;\n');
    execFileSync('git', ['add', '.'], { cwd: r05, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: r05, stdio: 'pipe' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r05, encoding: 'utf8' }).trim();
    writeRel(r05, 'tests/spec/a.test.ts', 'export const ok = false;\n');
    execFileSync('git', ['add', '.'], { cwd: r05, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'commit A touches locked spec'], { cwd: r05, stdio: 'pipe' });
    writeRel(r05, 'src/a.ts', 'export const a = 2;\n');
    execFileSync('git', ['add', '.'], { cwd: r05, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'commit B benign HEAD'], { cwd: r05, stdio: 'pipe' });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r05, encoding: 'utf8' }).trim();
    const multiPush = runPrePushGuard(r05, {
      locks: ['tests/spec/**'],
      stdinText: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n`,
    });
    expect(multiPush.ok).toBe(false);
    expect(multiPush.errors[0]).toContain('tests/spec/a.test.ts');

    // FIND-06: Polyglot parser accuracy (multi-line Python/Rust, src/ layout, Go non-nested comments/backtick/root/multi-zone, Rust char & r#"..."# raw strings)
    const pyEdge = makeTempGitRepo('git-fly-f06-py-');
    writeRel(pyEdge, 'src/topmod.py', 'VAL = 1\n');
    writeRel(pyEdge, 'pkg/submod.py', 'SUB = 2\n');
    writeRel(pyEdge, 'app/main.py', 'from topmod import (\n    VAL,\n)\nfrom pkg import (\n    submod,\n)\n');
    const pyEdgeMap = parseSource(`map m {\n  zone top ["src/**"] tier contract\n  zone sub ["pkg/**"] tier internal\n  zone app ["app/**"] tier internal depends [top, sub]\n}\n`).maps[0];
    const pyEdgeChecked = checkMap(pyEdgeMap);
    expect(pyEdgeChecked.ok).toBe(true);
    if (pyEdgeChecked.ok) {
      const g = groundMapToRepo(pyEdgeChecked.compiledMap, pyEdge, { strict: true });
      expect(g.ok).toBe(true);
      expect(g.observedEdges.length).toBe(2);
    }

    const goEdge = makeTempGitRepo('git-fly-f06-go-');
    writeRel(goEdge, 'go.mod', 'module example.com/app // module comment\n');
    writeRel(goEdge, 'root.go', 'package app\nconst Quote = \'"\'\n/* import "example.com/app/cmd" */\n');
    writeRel(goEdge, 'pkg/a.go', 'package pkg\nconst A = 1\n');
    writeRel(goEdge, 'pkg/b.go', 'package pkg\nconst B = 2\n');
    writeRel(goEdge, 'cmd/main.go', 'package main\n/* outer /* still comment */\nimport (\n\t`example.com/app`\n\t"example.com/app/pkg"\n)\n');
    const goEdgeMap = parseSource(`map m {\n  zone root ["root.go"] tier contract\n  zone pkg_a ["pkg/a.go"] tier internal\n  zone pkg_b ["pkg/b.go"] tier internal\n  zone cmd ["cmd/**"] tier internal depends [root, pkg_a, pkg_b]\n}\n`).maps[0];
    const goEdgeChecked = checkMap(goEdgeMap);
    expect(goEdgeChecked.ok).toBe(true);
    if (goEdgeChecked.ok) {
      const g = groundMapToRepo(goEdgeChecked.compiledMap, goEdge, { strict: true });
      expect(g.ok).toBe(true);
      expect(g.observedEdges.length).toBe(3);
    }

    const rsEdge = makeTempGitRepo('git-fly-f06-rs-');
    writeRel(rsEdge, 'crates/app/src/core/mod.rs', 'pub fn f<\'a>(_s: &\'a str) -> char {\n  let _q = \'"\';\n  let _raw = r#"use crate::api::x; /*"#;\n  /* use crate::api::bad; */\n  _q\n}\n');
    writeRel(rsEdge, 'crates/app/src/api/sub/deep.rs', 'use super::super::super::core::f;\nuse crate::{\n  core::{self},\n};\n');
    const rsEdgeMap = parseSource(`map m {\n  zone core ["crates/app/src/core/**"] tier contract\n  zone api ["crates/app/src/api/**"] tier internal depends [core]\n}\n`).maps[0];
    const rsEdgeChecked = checkMap(rsEdgeMap);
    expect(rsEdgeChecked.ok).toBe(true);
    if (rsEdgeChecked.ok) {
      const g = groundMapToRepo(rsEdgeChecked.compiledMap, rsEdge, { strict: true });
      expect(g.ok).toBe(true);
      expect(g.observedEdges.length).toBe(1);
    }

    // FIND-07: initRepository({ syncGitAttributes: true }) WITHOUT installHooks MUST NOT install hooks
    const r07 = makeTempGitRepo('git-fly-f07-');
    writeRel(r07, 'src/a.ts', 'export const a = 1;\n');
    const initOnlyAttr = initRepository({ repoRoot: r07, agent: 'shell', syncGitAttributes: true });
    expect(initOnlyAttr.gitAttributesUpdated).toBe(true);
    expect(initOnlyAttr.hooksInstalled).toBeUndefined();
    expect(getGitHooksStatus(r07).preCommitInstalled).toBe(false);
    expect(getGitHooksStatus(r07).prePushInstalled).toBe(false);

    // FIND-08: Explicit nonexistent --envelope / --map fail closed in CLI and MCP
    expect(() =>
      execFileSync(process.execPath, [GIT_FLY_BIN, 'verify', 'HEAD', '--repo', r01, '--envelope', 'does-not-exist.fbw'], {
        stdio: 'pipe',
      })
    ).toThrow();
    const mcpMissingEnv = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'fbw_verify_commit', arguments: { repoRoot: r01, envelopePath: 'missing.envelope.fbw' } },
    });
    expect((mcpMissingEnv?.result as { isError?: boolean }).isError).toBe(true);

    // FIND-09: T0-none blastTier round-trips cleanly through formatFbwTrailers/parseFbwTrailers
    const formattedT0 = formatFbwTrailers({ flight: 'f', irHash: 'a'.repeat(64), blastTier: 'T0-none' });
    expect(parseFbwTrailers(formattedT0).blastTier).toBe('T0-none');

    // FIND-10: Hook install/uninstall preserves surrounding user commands outside markers
    const r10 = makeTempGitRepo('git-fly-f10-');
    installGitHooks({ repoRoot: r10 });
    const hookFile = path.join(r10, '.git/hooks/pre-commit');
    const orig = fs.readFileSync(hookFile, 'utf8');
    fs.writeFileSync(hookFile, `#!/bin/sh\n# user before\necho BEFORE\n${orig.replace('#!/bin/sh\n', '')}echo AFTER\n`, 'utf8');
    // Reinstall updates only managed block
    installGitHooks({ repoRoot: r10, fbwDir: 'custom_fbw' });
    const afterReinstall = fs.readFileSync(hookFile, 'utf8');
    expect(afterReinstall).toContain('echo BEFORE');
    expect(afterReinstall).toContain('echo AFTER');
    expect(afterReinstall).toContain("'custom_fbw'");
    // Uninstall strips only managed block and keeps user hook intact
    uninstallGitHooks(r10);
    expect(fs.existsSync(hookFile)).toBe(true);
    const afterUninstall = fs.readFileSync(hookFile, 'utf8');
    expect(afterUninstall).toContain('echo BEFORE');
    expect(afterUninstall).toContain('echo AFTER');
    expect(afterUninstall).not.toContain('git-fly managed hook');
  }, 20_000);

  it('7. closes Round 2 blind-verify findings (FIND-04, FIND-05, FIND-06, FIND-12, FIND-13)', () => {
    // FIND-05: New-branch push (40-zero remoteSha) AND live `git push` verify ALL unpushed commits
    const bare05 = makeTempDir('git-fly-r2-f05-bare-');
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare05, stdio: 'pipe' });
    const r05 = makeTempGitRepo('git-fly-r2-f05-work-');
    writeRel(r05, 'src/a.ts', 'export const a = 1;\n');
    writeRel(r05, 'tests/spec/a.test.ts', 'export const ok = true;\n');
    writeRel(r05, 'fbw/repo.envelope.fbw', 'envelope repo { tension <= 2 measure <= 200 loc budget <= $10.00 vote >= 2 dissimilar lock "tests/spec/**" }\n');
    execFileSync('git', ['add', '.'], { cwd: r05, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: r05, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', bare05], { cwd: r05, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: r05, stdio: 'pipe' });
    execFileSync('git', ['checkout', '-b', 'sneaky-branch'], { cwd: r05, stdio: 'pipe' });
    writeRel(r05, 'tests/spec/a.test.ts', 'export const ok = false;\n');
    execFileSync('git', ['add', '.'], { cwd: r05, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'commit A tampers locked spec'], { cwd: r05, stdio: 'pipe' });
    writeRel(r05, 'src/a.ts', 'export const a = 2;\n');
    execFileSync('git', ['add', '.'], { cwd: r05, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'commit B benign HEAD'], { cwd: r05, stdio: 'pipe' });
    const sneakyHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r05, encoding: 'utf8' }).trim();
    const zeroSha = '0'.repeat(40);
    const parsedNewBranchCommits = parsePrePushStdinCommits(r05, `refs/heads/sneaky-branch ${sneakyHead} refs/heads/sneaky-branch ${zeroSha}\n`);
    expect(parsedNewBranchCommits).toHaveLength(2);
    // Live `git push` with installed pre-push hook MUST FAIL on new-branch push!
    installGitHooks({ repoRoot: r05, fbwDir: 'fbw' });
    expect(() => execFileSync('git', ['push', 'origin', 'sneaky-branch'], { cwd: r05, stdio: 'pipe' })).toThrow();

    // FIND-04: Reject forged 1-theorem proof AND empty laneOwns: [] on non-empty commit
    const r04 = makeTempGitRepo('git-fly-r2-f04-');
    writeRel(r04, 'src/a.ts', 'export const a = 1;\n');
    const irHash = 'b'.repeat(64);
    const forgedProofCore = {
      schemaVersion: 'flight-proof/v1' as const,
      flight: 'forged_flight',
      irHash,
      mapName: null,
      mapHash: null,
      destination: null,
      status: 'PROVEN' as const,
      bounds: {
        statesExplored: 1,
        maxStatesLimit: 1000,
        maxSteps: 1,
        maxLaneAttempts: 1,
        worstCaseCostMicro: 1_000_000,
        worstCaseCostUsd: 1,
        envelopeBudgetUsd: 10,
      },
      theorems: [{ id: 'T1_TERMINATION' as const, formula: 'AF term', status: 'PROVEN' as const, evidence: 'forged' }],
      witnessTrace: ['bar 1 -> LAND'],
      counterexamples: [],
    };
    const forgedProof = { ...forgedProofCore, proofHash: computeProofHash(forgedProofCore) };
    execFileSync('git', ['add', '.'], { cwd: r04, stdio: 'pipe' });
    execFileSync(
      'git',
      ['commit', '-m', `feat: forged\n\nFBW-Flight: forged_flight\nFBW-Lane: work\nFBW-IR-Hash: ${irHash}\nFBW-Proof-Hash: ${forgedProof.proofHash}`],
      { cwd: r04, stdio: 'pipe' }
    );
    writeCommitProofNote(r04, 'HEAD', {
      schema: 'fbw-commit-proof/v1',
      flight: 'forged_flight',
      lane: 'work',
      bar: 1,
      irHash,
      proofHash: forgedProof.proofHash,
      mapName: null,
      mapHash: null,
      theorems: 'T1 PROVEN',
      voteSummary: 'det=PASS',
      blastTier: 'T1-internal-narrow',
      laneOwns: [],
      files: ['src/a.ts'],
      loc: 1,
      goArounds: 0,
      landedAt: new Date().toISOString(),
      proof: forgedProof,
    });
    const forgedRes = verifyCommit(r04, 'HEAD', { requireProof: true });
    expect(forgedRes.ok).toBe(false);
    expect(forgedRes.errors.some((e) => e.includes('missing required PROVEN theorem'))).toBe(true);
    expect(forgedRes.errors.some((e) => e.includes('empty laneOwns'))).toBe(true);

    // FIND-06: Go raw backtick string + semicolon multi-import; Rust '\'' char literal + self::/mod isolation; Python r"""path\\""" + `;` imports
    const goR2 = makeTempGitRepo('git-fly-r2-go-');
    writeRel(goR2, 'go.mod', 'module example.com/r2\n');
    writeRel(goR2, 'internal/a/a.go', 'package a\nconst Tpl = `\nimport "example.com/r2/internal/secret"\nimport (\n`\n');
    writeRel(goR2, 'internal/b/b.go', 'package b\nconst B = 1\n');
    writeRel(goR2, 'internal/secret/s.go', 'package secret\nconst S = 1\n');
    writeRel(goR2, 'cmd/main.go', 'package main\nimport ("example.com/r2/internal/a"; "example.com/r2/internal/b")\n');
    const goR2Map = checkMap(
      parseSource(
        `map m {\n  zone a ["internal/a/**"] tier internal\n  zone b ["internal/b/**"] tier internal\n  zone secret ["internal/secret/**"] tier contract\n  zone cmd ["cmd/**"] tier internal depends [a, b]\n}\n`
      ).maps[0]
    );
    expect(goR2Map.ok).toBe(true);
    if (goR2Map.ok) {
      const g = groundMapToRepo(goR2Map.compiledMap, goR2, { strict: true });
      expect(g.ok).toBe(true);
      expect(g.observedEdges.length).toBe(2);
    }

    const rsR2 = makeTempGitRepo('git-fly-r2-rs-');
    writeRel(rsR2, 'src/core/mod.rs', 'pub fn ok() -> u8 { 1 }\n');
    writeRel(rsR2, 'src/api/mod.rs', 'pub mod sub;\npub mod other;\n');
    writeRel(rsR2, 'src/api/other.rs', 'pub fn o() -> u8 { 2 }\n');
    writeRel(
      rsR2,
      'src/api/sub.rs',
      `pub const CHARS: [char; 2] = ['\\'', '"'];\nuse self::other::o;\nuse crate::core::ok;\n`
    );
    const rsR2Map = checkMap(
      parseSource(
        `map m {\n  zone core ["src/core/**"] tier contract\n  zone api_sub ["src/api/sub.rs"] tier internal depends [core]\n  zone api_mod ["src/api/mod.rs", "src/api/other.rs"] tier internal depends [api_sub]\n}\n`
      ).maps[0]
    );
    expect(rsR2Map.ok).toBe(true);
    if (rsR2Map.ok) {
      const g = groundMapToRepo(rsR2Map.compiledMap, rsR2, { strict: true });
      expect(g.ok).toBe(true);
      expect(g.observedEdges.map((e) => `${e.fromZone}->${e.toZone}`).sort()).toEqual(['api_mod->api_sub', 'api_sub->core']);
    }

    const pyR2 = makeTempGitRepo('git-fly-r2-py-');
    writeRel(pyR2, 'secret/b.py', 'B = 1\n');
    writeRel(pyR2, 'app/a.py', 'DOC = r"""path\\\\"""\nimport os; from secret import b\n');
    const pyR2Map = checkMap(
      parseSource(`map m {\n  zone secret ["secret/**"] tier contract\n  zone app ["app/**"] tier internal\n}\n`).maps[0]
    );
    expect(pyR2Map.ok).toBe(true);
    if (pyR2Map.ok) {
      const g = groundMapToRepo(pyR2Map.compiledMap, pyR2, { strict: true });
      expect(g.ok).toBe(false);
      expect(g.undeclaredEdges.length).toBe(1);
    }

    // FIND-12: Dotted/relative remote path like `../bare.git` works cleanly for GitRemoteCasTowerStore + remote FREEZE
    const parent12 = makeTempDir('git-fly-r2-f12-');
    const bare12 = path.join(parent12, 'bare.git');
    const work12 = path.join(parent12, 'work');
    fs.mkdirSync(bare12, { recursive: true });
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare12, stdio: 'pipe' });
    fs.mkdirSync(work12, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: work12, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: work12, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: work12, stdio: 'pipe' });
    writeRel(work12, 'README.md', '# f12\n');
    execFileSync('git', ['add', '.'], { cwd: work12, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: work12, stdio: 'pipe' });
    const relStore = new GitRemoteCasTowerStore(work12, { remote: '../bare.git' });
    const relTower = new ControlTower(work12, relStore);
    relTower.postNotam({ kind: 'FREEZE', flightId: null, headSha: null, zones: ['all'], summary: 'Dotted remote freeze' });
    expect(relTower.getStatus().notams.some((n) => n.kind === 'FREEZE')).toBe(true);
    const dottedPush = runPrePushGuard(work12, { remote: '../bare.git' });
    expect(dottedPush.ok).toBe(false);
    expect(dottedPush.errors[0]).toContain('Dotted remote freeze');

    // FIND-13: Lowercase RFC-822 trailer (`signed-off-by:`) alongside `FBW-Override: lock` still parses cleanly
    const r13 = makeTempGitRepo('git-fly-r2-f13-');
    writeRel(r13, 'tests/spec/a.test.ts', 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: r13, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'chore: spec update\n\nsigned-off-by: Alice <a@b.c>\nFBW-Override: lock'], { cwd: r13, stdio: 'pipe' });
    const lowerTrailerRes = verifyCommit(r13, 'HEAD', { locks: ['tests/spec/**'], allowOverride: true });
    expect(lowerTrailerRes.ok).toBe(true);
    expect(lowerTrailerRes.trailers.override).toBe('lock');
  }, 20_000);

  it('8. closes Round 3 blind-verify findings (FIND-15..FIND-19)', async () => {
    // FIND-15: `theorems: [null]` in refs/notes/fbw returns structured FAIL instead of throwing TypeError
    const r15 = makeTempGitRepo('git-fly-r3-f15-');
    writeRel(r15, 'src/a.ts', 'export const a = 1;\n');
    const irHash15 = 'c'.repeat(64);
    const badTheoremsCore = {
      schemaVersion: 'flight-proof/v1' as const,
      flight: 'null_thm',
      irHash: irHash15,
      mapName: null,
      mapHash: null,
      destination: null,
      status: 'PROVEN' as const,
      bounds: {
        statesExplored: 1,
        maxStatesLimit: 1000,
        maxSteps: 1,
        maxLaneAttempts: 1,
        worstCaseCostMicro: 1_000_000,
        worstCaseCostUsd: 1,
        envelopeBudgetUsd: 10,
      },
      theorems: [null as unknown as { id: 'T1_TERMINATION'; formula: string; status: 'PROVEN'; evidence: string }],
      witnessTrace: ['bar 1 -> LAND'],
      counterexamples: [],
    };
    const badTheoremsProof = { ...badTheoremsCore, proofHash: computeProofHash(badTheoremsCore) };
    execFileSync('git', ['add', '.'], { cwd: r15, stdio: 'pipe' });
    execFileSync(
      'git',
      ['commit', '-m', `feat: null thm\n\nFBW-Flight: null_thm\nFBW-Lane: work\nFBW-IR-Hash: ${irHash15}\nFBW-Proof-Hash: ${badTheoremsProof.proofHash}`],
      { cwd: r15, stdio: 'pipe' }
    );
    writeCommitProofNote(r15, 'HEAD', {
      schema: 'fbw-commit-proof/v1',
      flight: 'null_thm',
      lane: 'work',
      bar: 1,
      irHash: irHash15,
      proofHash: badTheoremsProof.proofHash,
      mapName: null,
      mapHash: null,
      theorems: 'T1-T6 PROVEN',
      voteSummary: 'det=PASS',
      blastTier: 'T1-internal-narrow',
      laneOwns: ['src/a.ts'],
      files: ['src/a.ts'],
      loc: 1,
      goArounds: 0,
      landedAt: new Date().toISOString(),
      proof: badTheoremsProof,
    });
    const res15 = verifyCommit(r15, 'HEAD', { requireProof: true });
    expect(res15.ok).toBe(false);
    expect(res15.errors.some((e) => e.includes('missing or non-PROVEN theorem'))).toBe(true);

    // FIND-16: IR compiled with groundMap:false still stamps live-reproved T0_MAP_GROUNDING proof on land
    const r16 = makeTempGitRepo('git-fly-r3-f16-');
    writeRel(r16, 'src/app.ts', 'export const v = 1;\n');
    writeRel(
      r16,
      'fbw/repo.map.fbw',
      `map m16 {\n  zone app ["src/app.ts"] tier internal\n  beacon det kind det covers [app]\n  beacon cold kind cold covers [app]\n}\n`
    );
    writeRel(r16, 'fbw/repo.envelope.fbw', `envelope repo {\n  tension <= 2\n  measure <= 200 loc\n  budget <= $10.00\n  vote >= 2 dissimilar\n}\n`);
    writeRel(
      r16,
      'fbw/flight.fbw',
      `flight f16 in repo {\n  destination d16 on m16 {\n    reach [app]\n    require beacons [det, cold]\n    intent "Reproved T0 note check"\n    exclude ["none"]\n  }\n  lane w { agent "shell" owns ["src/app.ts"] budget $1.00 cmd "printf 'export const v = 2;\\n' > src/app.ts" }\n  vote v { quorum unanimous channel det "true" beacon det channel cold "true" beacon cold blind }\n  sequence { bar 1: w bar 2: v bar 3: ~soak(0s) >> land(serial, packet: diff) }\n}\n`
    );
    execFileSync('git', ['add', '.'], { cwd: r16, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: r16, stdio: 'pipe' });
    const irNoGround = compileFlightFile(path.join(r16, 'fbw/flight.fbw'), {
      repoRoot: r16,
      envelopePath: path.join(r16, 'fbw/repo.envelope.fbw'),
      mapPath: path.join(r16, 'fbw/repo.map.fbw'),
      prove: true,
      groundMap: false,
    });
    expect(irNoGround.proof?.theorems.some((t) => t.id === 'T0_MAP_GROUNDING')).toBe(false);
    const run16 = await runFlight(irNoGround, {
      repoRoot: r16,
      compiledMap: irNoGround.map ?? null,
      adapter: 'shell',
      applyToRepo: true,
      noSoak: true,
      strictMap: true,
      requireProof: true,
      tower: 'local',
      gitNotes: true,
    });
    expect(run16.status).toBe('LANDED');
    const verified16 = verifyCommit(r16, 'HEAD', { requireProof: true });
    expect(verified16.ok).toBe(true);
    expect(verified16.note?.proof?.theorems.some((t) => t.id === 'T0_MAP_GROUNDING' && t.status === 'PROVEN')).toBe(true);

    // FIND-17: Rust `use super::*`, `use crate::*`, and same-line `#[attr]` `use`/`mod` are grounded
    const r17 = makeTempGitRepo('git-fly-r3-f17-');
    writeRel(r17, 'src/lib.rs', '#[cfg(test)] pub mod hidden;\npub fn root_fn() -> u8 { 1 }\n');
    writeRel(r17, 'src/hidden.rs', 'pub fn h() -> u8 { 2 }\n');
    writeRel(r17, 'src/a/mod.rs', 'pub fn parent_fn() -> u8 { 3 }\n');
    writeRel(r17, 'src/a/sub/mod.rs', 'use super::*;\n#[allow(unused_imports)] use crate::*;\n');
    const rs17Map = checkMap(
      parseSource(
        `map m {\n  zone hidden ["src/hidden.rs"] tier contract\n  zone root ["src/lib.rs"] tier internal depends [hidden]\n  zone parent ["src/a/mod.rs"] tier internal\n  zone sub ["src/a/sub/mod.rs"] tier internal depends [parent, root]\n}\n`
      ).maps[0]
    );
    expect(rs17Map.ok).toBe(true);
    if (rs17Map.ok) {
      const g17 = groundMapToRepo(rs17Map.compiledMap, r17, { strict: true });
      expect(g17.ok).toBe(true);
      expect(g17.observedEdges.map((e) => `${e.fromZone}->${e.toZone}`).sort()).toEqual([
        'root->hidden',
        'sub->parent',
        'sub->root',
      ]);
    }

    // FIND-18: Empty-value sibling trailer (`Cc: `) and case-insensitive `fbw-override: lock` parse cleanly
    const r18 = makeTempGitRepo('git-fly-r3-f18-');
    writeRel(r18, 'tests/spec/a.test.ts', 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: r18, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'chore: spec\n\nCc: \nfbw-override: lock'], { cwd: r18, stdio: 'pipe' });
    const res18 = verifyCommit(r18, 'HEAD', { locks: ['tests/spec/**'], allowOverride: true });
    expect(res18.ok).toBe(true);
    expect(res18.trailers.override).toBe('lock');

    // FIND-19: Annotated tag pointing to a non-commit blob object is skipped cleanly by pre-push stdin parser
    const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: r18,
      input: 'raw blob payload\n',
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['tag', '-a', 'blob-tag', '-m', 'tag on blob', blobSha], { cwd: r18, stdio: 'pipe' });
    const tagSha = execFileSync('git', ['rev-parse', 'refs/tags/blob-tag'], { cwd: r18, encoding: 'utf8' }).trim();
    const zero40 = '0'.repeat(40);
    expect(parsePrePushStdinCommits(r18, `refs/tags/blob-tag ${tagSha} refs/tags/blob-tag ${zero40}\n`)).toEqual([]);
    const tagPush = runPrePushGuard(r18, {
      locks: ['tests/spec/**'],
      stdinText: `refs/tags/blob-tag ${tagSha} refs/tags/blob-tag ${zero40}\n`,
    });
    expect(tagPush.ok).toBe(true);
  }, 20_000);

  it('9. closes Round 4 blind-verify findings (FIND-20..FIND-26)', async () => {
    // FIND-20: Rust inline `mod tests { use super::*; use super::super::core::ping; }` emits api->core and NOT api->root
    const r20 = makeTempGitRepo('git-fly-r4-f20-');
    writeRel(r20, 'src/lib.rs', 'pub mod core;\npub mod api;\n');
    writeRel(r20, 'src/core/mod.rs', 'pub fn ping() -> u8 { 1 }\n');
    writeRel(
      r20,
      'src/api/mod.rs',
      `pub fn ok() -> u8 { 2 }\n#[cfg(test)]\nmod tests {\n  use super::*;\n  use super::super::core::ping;\n  #[test]\n  fn t() { let _ = (ok(), ping()); }\n}\n`
    );
    const rs20Map = checkMap(
      parseSource(
        `map m {\n  zone core ["src/core/**"] tier contract\n  zone api ["src/api/**"] tier internal depends [core]\n  zone root ["src/lib.rs"] tier internal depends [core, api]\n}\n`
      ).maps[0]
    );
    expect(rs20Map.ok).toBe(true);
    if (rs20Map.ok) {
      const g20 = groundMapToRepo(rs20Map.compiledMap, r20, { strict: true });
      expect(g20.ok).toBe(true);
      const edges20 = g20.observedEdges.map((e) => `${e.fromZone}->${e.toZone}`).sort();
      expect(edges20).toContain('api->core');
      expect(edges20).not.toContain('api->root');
    }

    // FIND-21: Concurrent multi-process writeCommitProofNote retains 100% of notes (0 lost notes)
    const r21 = makeTempGitRepo('git-fly-r4-f21-');
    const shas21: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      writeRel(r21, 'src/n.ts', `export const n = ${i};\n`);
      execFileSync('git', ['add', '.'], { cwd: r21, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', `commit ${i}`], { cwd: r21, stdio: 'pipe' });
      shas21.push(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r21, encoding: 'utf8' }).trim());
    }
    const indexUrl = new URL('../src/index.ts', import.meta.url).href;
    await Promise.all(
      shas21.map(
        (sha, idx) =>
          new Promise<void>((resolve, reject) => {
            const code = `import { writeCommitProofNote } from ${JSON.stringify(indexUrl)}; writeCommitProofNote(${JSON.stringify(r21)}, ${JSON.stringify(sha)}, { schema: 'fbw-commit-proof/v1', flight: 'f_${idx}', lane: 'w', bar: 1, irHash: '${String(idx).padStart(64, 'a')}', proofHash: null, mapName: null, mapHash: null, theorems: 'T1-T6 PROVEN', voteSummary: 'det=PASS', blastTier: 'T1-internal-narrow', laneOwns: ['src/n.ts'], files: ['src/n.ts'], loc: 1, goArounds: 0, landedAt: new Date().toISOString(), proof: null });`;
            const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'pipe' });
            let errOut = '';
            child.stderr.on('data', (d) => {
              errOut += String(d);
            });
            child.on('close', (c) => (c === 0 ? resolve() : reject(new Error(errOut || `exit ${c}`))));
          })
      )
    );
    for (let i = 0; i < shas21.length; i += 1) {
      const n = readCommitProofNote(r21, shas21[i]!);
      expect(n?.flight).toBe(`f_${i}`);
    }

    // FIND-22: runFlight succeeds with installed git-fly hooks even when map has an empty zone under strictMap:false
    const r22 = makeTempGitRepo('git-fly-r4-f22-');
    writeRel(r22, 'src/app.ts', 'export const v = 1;\n');
    writeRel(
      r22,
      'fbw/repo.map.fbw',
      `map m22 {\n  zone app ["src/app.ts"] tier internal\n  zone future ["future/**"] tier internal\n  beacon det kind det covers [app]\n  beacon cold kind cold covers [app]\n}\n`
    );
    writeRel(r22, 'fbw/repo.envelope.fbw', 'envelope repo { tension <= 2 measure <= 200 loc budget <= $10.00 vote >= 2 dissimilar }\n');
    writeRel(
      r22,
      'fbw/flight.fbw',
      `flight f22 in repo {\n  destination d22 on m22 {\n    reach [app]\n    require beacons [det, cold]\n    intent "Flight with hooks installed"\n    exclude ["none"]\n  }\n  lane w { agent "shell" owns ["src/app.ts"] budget $1.00 cmd "printf 'export const v = 2;\\n' > src/app.ts" }\n  vote v { quorum unanimous channel det "true" beacon det channel cold "true" beacon cold blind }\n  sequence { bar 1: w bar 2: v bar 3: ~soak(0s) >> land(serial, packet: diff) }\n}\n`
    );
    execFileSync('git', ['add', '.'], { cwd: r22, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: r22, stdio: 'pipe' });
    installGitHooks({ repoRoot: r22, fbwDir: 'fbw' });
    const ir22 = compileFlightFile(path.join(r22, 'fbw/flight.fbw'), {
      repoRoot: r22,
      envelopePath: path.join(r22, 'fbw/repo.envelope.fbw'),
      mapPath: path.join(r22, 'fbw/repo.map.fbw'),
      prove: true,
      strictMap: false,
    });
    const res22 = await runFlight(ir22, {
      repoRoot: r22,
      compiledMap: ir22.map ?? null,
      adapter: 'shell',
      applyToRepo: true,
      noSoak: true,
      strictMap: false,
      requireProof: true,
      tower: 'local',
      gitNotes: true,
    });
    expect(res22.status).toBe('LANDED');
    expect(verifyCommit(r22, 'HEAD', { requireProof: true }).ok).toBe(true);

    // FIND-23: Python bare relative `from .. import SHARED` / `*` resolves __init__.py, and Rust `use crate::*` resolves src/main.rs
    const py23 = makeTempGitRepo('git-fly-r4-f23-py-');
    writeRel(py23, 'pkg/__init__.py', 'SHARED = 1\n');
    writeRel(py23, 'pkg/api/handler.py', 'from .. import SHARED\n');
    const py23Map = checkMap(
      parseSource(`map m {\n  zone root ["pkg/__init__.py"] tier contract\n  zone api ["pkg/api/**"] tier internal\n}\n`).maps[0]
    );
    expect(py23Map.ok).toBe(true);
    if (py23Map.ok) {
      const gPy23 = groundMapToRepo(py23Map.compiledMap, py23, { strict: true });
      expect(gPy23.ok).toBe(false);
      expect(gPy23.undeclaredEdges.length).toBe(1);
    }

    const rs23 = makeTempGitRepo('git-fly-r4-f23-rs-');
    writeRel(rs23, 'src/main.rs', 'mod sub;\npub const X: u8 = 1;\nfn main() {}\n');
    writeRel(rs23, 'src/sub.rs', 'use crate::*;\n');
    const rs23Map = checkMap(
      parseSource(`map m {\n  zone bin ["src/main.rs"] tier contract\n  zone sub ["src/sub.rs"] tier internal\n}\n`).maps[0]
    );
    expect(rs23Map.ok).toBe(true);
    if (rs23Map.ok) {
      const gRs23 = groundMapToRepo(rs23Map.compiledMap, rs23, { strict: true });
      expect(gRs23.ok).toBe(false);
      expect(gRs23.undeclaredEdges.some((e) => e.fromZone === 'sub' && e.toZone === 'bin')).toBe(true);
    }

    // FIND-24: initRepository rejects unsafe outDir upfront (zero files created), preserves existing envelope locks in .gitattributes, and shell-quotes single-quoted filenames
    const r24 = makeTempGitRepo('git-fly-r4-f24-');
    writeRel(r24, "src/it's.ts", 'export const ok = 1;\n');
    expect(() => initRepository({ repoRoot: r24, outDir: 'fbw$(id)', installHooks: true })).toThrow(/Invalid fbwDir/);
    expect(fs.existsSync(path.join(r24, 'fbw$(id)'))).toBe(false);
    writeRel(r24, 'fbw/repo.envelope.fbw', 'envelope repo {\n  tension <= 2\n  measure <= 200 loc\n  budget <= $10.00\n  vote >= 2 dissimilar\n  lock "contracts/**"\n}\n');
    const init24 = initRepository({ repoRoot: r24, agent: 'shell', syncGitAttributes: true });
    expect(init24.ok).toBe(true);
    expect(fs.readFileSync(path.join(r24, '.gitattributes'), 'utf8')).toContain('contracts/** fbw-lock=true');
    const starter24 = fs.readFileSync(path.join(r24, 'fbw/starter-flight.fbw'), 'utf8');
    const parsedStarter24 = parseSource(starter24);
    expect(parsedStarter24.flights[0]?.lanes[0]?.cmd).toContain(`it'"'"'s.ts`);

    // FIND-25: Custom opts.ref in GitRemoteCasTowerStore stays isolated and does NOT pollute refs/fbw/tower
    const bare25 = makeTempDir('git-fly-r4-f25-bare-');
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare25, stdio: 'pipe' });
    const w25 = makeTempGitRepo('git-fly-r4-f25-work-');
    writeRel(w25, 'README.md', '# f25\n');
    execFileSync('git', ['add', '.'], { cwd: w25, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: w25, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', bare25], { cwd: w25, stdio: 'pipe' });
    const towerCustomA = new ControlTower(w25, new GitRemoteCasTowerStore(w25, { remote: 'origin', ref: 'refs/fbw/tower-a' }));
    const towerCustomB = new ControlTower(w25, new GitRemoteCasTowerStore(w25, { remote: 'origin', ref: 'refs/fbw/tower-b' }));
    towerCustomA.postNotam({ kind: 'ADVISORY', flightId: null, headSha: null, zones: ['a'], summary: 'Only A' });
    towerCustomB.postNotam({ kind: 'ADVISORY', flightId: null, headSha: null, zones: ['b'], summary: 'Only B' });
    expect(towerCustomA.getStatus().notams.map((n) => n.summary)).toEqual(['Only A']);
    expect(towerCustomB.getStatus().notams.map((n) => n.summary)).toEqual(['Only B']);
    expect(() => execFileSync('git', ['show-ref', '--verify', 'refs/fbw/tower'], { cwd: w25, stdio: 'pipe' })).toThrow();

    // FIND-26: Greenfield `initRepository({ installHooks: true })` passes `runPreCommitGuard` on initial commit
    const r26 = makeTempGitRepo('git-fly-r4-f26-');
    const greenInit = initRepository({ repoRoot: r26, agent: 'shell', installHooks: true });
    expect(greenInit.ok).toBe(true);
    execFileSync('git', ['add', 'fbw'], { cwd: r26, stdio: 'pipe' });
    const greenMapAst = parseSource(fs.readFileSync(path.join(r26, 'fbw/repo.map.fbw'), 'utf8')).maps[0];
    const greenMap = checkMap(greenMapAst);
    expect(greenMap.ok).toBe(true);
    if (greenMap.ok) {
      expect(runPreCommitGuard(r26, { compiledMap: greenMap.compiledMap, locks: ['tests/spec/**'] }).ok).toBe(true);
    }
    // Live initial git commit with installed pre-commit hook succeeds cleanly!
    expect(() => execFileSync('git', ['commit', '-m', 'chore: bootstrap fbw'], { cwd: r26, stdio: 'pipe' })).not.toThrow();
  }, 25_000);
});

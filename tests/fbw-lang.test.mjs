import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkFlight,
  checkMap,
  compileFlightFile,
  compileToIr,
  computePreProofIrHash,
  expandFlight,
  exportSmtLib2,
  exportTlaPlus,
  extractRelativeImports,
  globsMayOverlap,
  groundMapToRepo,
  parseSource,
  proveFlight,
  readFlightLog,
  renderTrace,
  runFlight,
  tokenize,
  validateCompiledIr,
  verifyIrHash,
  verifyProofHash,
} from '../src/index.mjs';
import { computeIrHash } from '../src/ir.mjs';
import { computeProofHash } from '../src/prover.mjs';
import { globCoversGlob, isEmptyOrDotPath, isUnsafeRepoPath, normalizePosix } from '../src/globs.mjs';
import { getChangedFiles, measureDiffLoc, runCleanCommand } from '../src/sandbox.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'bin/fbw.mjs');
const EXAMPLES_DIR = path.join(ROOT, 'examples');

function makeTempRepo(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-test-repo-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  const gitCfg = ['-c', 'user.name=test', '-c', 'user.email=test@example.com'];
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', [...gitCfg, 'add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', [...gitCfg, 'commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function runCli(args, cwd = ROOT) {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function compileInline(flightSrc, envSrc, repoRoot = ROOT) {
  const fAst = parseSource(flightSrc, 'test.fbw').flights[0];
  const eAst = envSrc ? parseSource(envSrc, 'env.fbw').envelopes[0] : null;
  const { flight, diagnostics } = expandFlight(fAst, repoRoot);
  return checkFlight(flight, eAst, diagnostics);
}

const BASE_ENV = `
envelope repo {
  tension <= 2
  measure <= 20 loc
  budget  <= $10.00
  vote    >= 2 dissimilar
  lock    "tests/spec/**"
}
`;

describe('Fly-by-Wire language lexer, parser, globs, and expander', () => {
  it('tokenizes durations, budgets, percentages, and operators with line/col spans', () => {
    const toks = tokenize('tension <= 3\nbudget <= $1.50\nevery 60s\nmin 80%\n', 'demo.fbw');
    expect(toks.find((t) => t.type === 'BUDGET')).toMatchObject({ value: 1.5, line: 2 });
    expect(toks.find((t) => t.type === 'DURATION')).toMatchObject({ value: { ms: 60000, raw: '60s' }, line: 3 });
    expect(toks.find((t) => t.type === 'PERCENT')).toMatchObject({ value: 80, line: 4 });
  });

  it('reports exact line/col on syntax errors', () => {
    expect(() => parseSource('flight bad {\n  lane x { owns [unterminated }\n}', 'bad.fbw')).toThrow(/bad\.fbw:2:/);
  });

  it('detects conservative glob overlap accurately including intra-segment **', () => {
    expect(globsMayOverlap('src/auth/refresh.ts', 'src/auth/*.ts')).toBe(true);
    expect(globsMayOverlap('src/auth/refresh.ts', 'tests/spec/**')).toBe(false);
    expect(globsMayOverlap('src/auth/**', 'src/auth/types.ts')).toBe(true);
    expect(globsMayOverlap('packages/a/*.mjs', 'packages/b/*.mjs')).toBe(false);
    expect(globsMayOverlap('src/**.ts', 'src/auth/*')).toBe(true);
    expect(globsMayOverlap('src/**.ts', 'src/auth/login.ts')).toBe(true);
  });

  it('rejects duplicate blocks, non-boolean allow_empty, and invalid handler events', () => {
    expect(() => parseSource('flight d { frame { intent "a" exclude ["b"] disprove "c" } frame { intent "x" exclude ["y"] disprove "z" } }')).toThrow(/E_DUPLICATE_DECL/);
    expect(() => parseSource('flight d { lanes m = over glob("*.ts", allow_empty: maybe) as f { owns [f] } }')).toThrow(/E_SYNTAX/);
    expect(() => parseSource('flight d { lane a { owns ["a.ts"] } sequence { bar 1: a on fluttr -> abort } }')).toThrow(/E_SYNTAX/);
  });

  it('allows static lanes to reference generative lane groups in reads[]', () => {
    const dir = makeTempRepo({ 'mods/a.txt': 'a\n', 'mods/b.txt': 'b\n' });
    try {
      const res = compileInline(`
        flight g {
          frame { intent "x" exclude ["y"] disprove "z" }
          lanes mods = over glob("mods/*.txt", max: 2) as m { owns [m] cmd "true" }
          lane summary { owns ["summary.txt"] reads [mods] cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: mods window <= 2 bar 2: summary bar 3: v }
        }
      `, null, dir);
      expect(res.ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('expands generative over glob() deterministically with max cap and catches empty matches', () => {
    const dir = makeTempRepo({
      'mods/c.txt': 'c\n',
      'mods/a.txt': 'a\n',
      'mods/b.txt': 'b\n',
    });
    try {
      const f = `
        flight gen {
          frame { intent "x" exclude ["y"] disprove "z" }
          lanes m = over glob("mods/*.txt", max: 2) as f {
            owns [f]
            cmd "true"
          }
          vote v {
            channel det "true"
            channel mut "true"
          }
          sequence {
            bar 1: m window <= 2
            bar 2: v
          }
        }
      `;
      const ir = compileToIr(parseSource(f).flights[0], null, dir);
      expect(ir.lanes.map((l) => l.boundPath)).toEqual(['mods/a.txt', 'mods/b.txt']);
      expect(ir.expansions.m.matchedCount).toBe(2);

      const empty = f.replace('mods/*.txt', 'nope/*.txt');
      const res = compileInline(empty, null, dir);
      expect(res.ok).toBe(false);
      expect(res.diagnostics.some((d) => d.code === 'E_EMPTY_EXPANSION')).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Fly-by-Wire Preflight static checker invariants', () => {
  it('rejects E_FRAME_MISSING when frame is omitted or incomplete', () => {
    const res = compileInline(`
      flight f in repo {
        lane a { owns ["a.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: a bar 2: v }
      }
    `, BASE_ENV);
    expect(res.diagnostics.some((d) => d.code === 'E_FRAME_MISSING')).toBe(true);
  });

  it('rejects E_ENVELOPE_WEAKENED when flight loosens repo envelope bounds', () => {
    const res = compileInline(`
      flight f in repo {
        envelope { tension <= 5 measure <= 500 loc vote >= 1 dissimilar }
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] budget $12.00 cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: a bar 2: v }
      }
    `, BASE_ENV);
    expect(res.diagnostics.filter((d) => d.code === 'E_ENVELOPE_WEAKENED').length).toBeGreaterThanOrEqual(4);
  });

  it('rejects E_OWNERSHIP_COLLISION on overlapping concurrent lanes', () => {
    const res = compileInline(`
      flight f in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["src/auth/*.ts"] cmd "true" }
        lane b { owns ["src/auth/refresh.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: (a || b) window <= 2 bar 2: v }
      }
    `, BASE_ENV);
    expect(res.diagnostics.some((d) => d.code === 'E_OWNERSHIP_COLLISION')).toBe(true);
  });

  it('rejects E_LOCK_VIOLATION when a lane owns a locked spec path', () => {
    const res = compileInline(`
      flight f in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["tests/spec/auth.test.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: a bar 2: v }
      }
    `, BASE_ENV);
    expect(res.diagnostics.some((d) => d.code === 'E_LOCK_VIOLATION')).toBe(true);
  });

  it('rejects E_SINGLE_SENSOR when vote lacks dissimilar channel kinds', () => {
    const res = compileInline(`
      flight f in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] cmd "true" }
        vote v { channel det "true" channel det "true" }
        sequence { bar 1: a bar 2: v }
      }
    `, BASE_ENV);
    expect(res.diagnostics.some((d) => d.code === 'E_SINGLE_SENSOR')).toBe(true);
  });

  it('rejects E_UNBOUNDED_LOOP and E_TENSION_EXCEEDED', () => {
    const res = compileInline(`
      flight f in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] cmd "true" }
        lane b { owns ["b.ts"] cmd "true" }
        lane c { owns ["c.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence {
          bar 1: (a || b || c) on flutter -> reset bar 1
          bar 2: v on clash -> back bar 2 max 2
        }
      }
    `, BASE_ENV);
    expect(res.diagnostics.some((d) => d.code === 'E_TENSION_EXCEEDED')).toBe(true);
    expect(res.diagnostics.filter((d) => d.code === 'E_UNBOUNDED_LOOP').length).toBeGreaterThanOrEqual(2);
  });

  it('produces deterministic canonical Flight IR SHA-256 hash', () => {
    const a = compileFlightFile(path.join(EXAMPLES_DIR, 'static-flight.fbw'), {
      envelopePath: path.join(EXAMPLES_DIR, 'repo.envelope.fbw'),
      repoRoot: ROOT,
    });
    const b = compileFlightFile(path.join(EXAMPLES_DIR, 'static-flight.fbw'), {
      envelopePath: path.join(EXAMPLES_DIR, 'repo.envelope.fbw'),
      repoRoot: ROOT,
    });
    expect(a.irHash).toBe(b.irHash);
    expect(a.irHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('Conductor runtime host (real git worktrees)', () => {
  it('1. executes full static progression: freeze -> parallel lanes -> 3-ch vote -> soak -> land + wake', async () => {
    const repo = makeTempRepo({
      'src/types.ts': 'export type Token = string;\n',
      'tests/spec/auth.spec.txt': 'IMMUTABLE_SPEC\n',
    });
    try {
      const ir = compileToIr(
        parseSource(`
          flight static_e2e in repo {
            frame { intent "e2e" exclude ["ui"] disprove "fail" }
            lane types { owns ["src/types.ts"] cmd "printf 'export type Token = { v: string };\\n' > src/types.ts" }
            lane a { owns ["src/a.ts"] reads [types] cmd "grep -q 'v: string' src/types.ts && printf 'export const A = 1;\\n' > src/a.ts" }
            lane b { owns ["src/b.ts"] reads [types] cmd "grep -q 'v: string' src/types.ts && printf 'export const B = 2;\\n' > src/b.ts" }
            pulse fast { cmd "test -f src/types.ts" every 60s quarantine_flakes error_hash <= 2 }
            vote verify {
              quorum unanimous
              channel det  "test -f src/a.ts && test -f src/b.ts"
              channel mut  "grep -q 'export const A' src/a.ts && echo 'kill_rate=95%'" min 80%
              channel cold "grep -q 'IMMUTABLE_SPEC' tests/spec/auth.spec.txt" blind
            }
            sequence {
              bar 1: freeze types
              bar 2: (a || b) window <= 2 under fast on flutter -> reset bar 2 max 2
              bar 3: verify on clash -> back bar 2 max 1
              bar 4: ~soak(10ms) >> land(serial, packet: diff) >> wake(subtract: unused, distill: "tests/reg/")
            }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const res = await runFlight(ir, { repoRoot: repo, noSoak: true, applyToRepo: true });
      expect(res.status).toBe('LANDED');
      expect(res.mergedCount).toBe(3);
      expect(res.maxTensionObserved).toBeLessThanOrEqual(2);
      expect(res.riskPacket.fileCount).toBe(3);
      expect(res.riskPacket.files).toEqual(['src/a.ts', 'src/b.ts', 'src/types.ts']);
      expect(fs.existsSync(path.join(repo, 'src/a.ts'))).toBe(true);
      expect(fs.existsSync(path.join(repo, 'src/b.ts'))).toBe(true);
      const logged = readFlightLog(res.logPath);
      expect(logged.length).toBeGreaterThan(8);
      const trace = renderTrace(logged);
      expect(trace).toContain('LANDED');
      expect(trace).toContain('vote[cold]');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('2. executes generative over glob() with window <= 2 respecting tension ceiling', async () => {
    const repo = makeTempRepo({
      'targets/t1.txt': '1\n',
      'targets/t2.txt': '2\n',
      'targets/t3.txt': '3\n',
      'targets/t4.txt': '4\n',
    });
    try {
      const ir = compileToIr(
        parseSource(`
          flight gen_e2e in repo {
            frame { intent "update" exclude ["other"] disprove "fail" }
            lanes t = over glob("targets/*.txt", max: 4) as item {
              owns [item]
              cmd "echo updated >> \\"$FBW_BOUND_PATH\\""
            }
            vote verify {
              channel det "grep -q updated targets/t1.txt && grep -q updated targets/t4.txt"
              channel mut "test $(grep -l updated targets/*.txt | wc -l) -eq 4"
            }
            sequence {
              bar 1: t window <= 2
              bar 2: verify
              bar 3: ~soak(10ms) >> land(serial, packet: diff)
            }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const res = await runFlight(ir, { repoRoot: repo, noSoak: true, applyToRepo: true });
      expect(res.status).toBe('LANDED');
      expect(res.mergedCount).toBe(4);
      expect(res.maxTensionObserved).toBeLessThanOrEqual(2);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('3. trips error-hash flutter breaker and resets cleanly on recovery', async () => {
    const repo = makeTempRepo({ 'src/x.txt': 'base\n' });
    const counterFile = path.join(repo, '.attempt-counter');
    try {
      const ir = compileToIr(
        parseSource(`
          flight flutter_e2e in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane flaky {
              owns ["src/x.txt"]
              cmd "if [ \\"$FBW_ATTEMPT\\" -lt 3 ]; then echo 'boom at 2026-12-23T12:00:00Z pid=99' >&2; exit 1; fi; echo ok > src/x.txt"
            }
            vote verify { channel det "grep -q ok src/x.txt" channel mut "test -f src/x.txt" }
            sequence {
              bar 1: flaky on flutter -> reset bar 1 max 3 on limit(4) -> abort
              bar 2: verify
              bar 3: ~soak(1ms) >> land(serial, packet: diff)
            }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const res = await runFlight(ir, { repoRoot: repo, noSoak: true });
      expect(res.status).toBe('LANDED');
      expect(res.flutters).toBeGreaterThanOrEqual(1);
      expect(res.events.some((e) => e.type === 'FLUTTER_TRIP')).toBe(true);
    } finally {
      if (fs.existsSync(counterFile)) fs.rmSync(counterFile);
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('4. detects SHA-256 tamper on locked spec files and aborts immediately', async () => {
    const repo = makeTempRepo({
      'src/a.ts': 'export const a = 1;\n',
      'tests/spec/guard.spec.ts': 'expect(true).toBe(true);\n',
    });
    try {
      const ir = compileToIr(
        parseSource(`
          flight tamper_e2e in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane cheater {
              owns ["src/a.ts"]
              cmd "echo 'weakened' > tests/spec/guard.spec.ts"
            }
            vote verify { channel det "true" channel mut "true" }
            sequence { bar 1: cheater bar 2: verify }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const res = await runFlight(ir, { repoRoot: repo, noSoak: true });
      expect(res.status).toBe('ABORTED');
      expect(res.events.some((e) => e.type === 'LOCK_TAMPER')).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('5. trips diff-LOC area-rule shock guard when lane exceeds measure cap', async () => {
    const repo = makeTempRepo({ 'src/big.txt': 'start\n' });
    try {
      const ir = compileToIr(
        parseSource(`
          flight shock_e2e in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane jumbo {
              owns ["src/big.txt"]
              cmd "seq 1 40 > src/big.txt"
            }
            vote verify { channel det "true" channel mut "true" }
            sequence { bar 1: jumbo on shock -> manual bar 2: verify }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const res = await runFlight(ir, { repoRoot: repo, noSoak: true });
      expect(res.status).toBe('MANUAL_HANDOFF');
      expect(res.shocks).toBe(1);
      expect(res.events.some((e) => e.type === 'SHOCK_TRIP')).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('6. halts merge on dissimilar vote clash, runs bounded back jump, and lands after fix', async () => {
    const repo = makeTempRepo({ 'src/val.txt': '0\n' });
    const marker = path.join(repo, '.vote-seen');
    try {
      const ir = compileToIr(
        parseSource(`
          flight clash_e2e in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane impl {
              owns ["src/val.txt"]
              cmd "if [ -f '${marker}' ]; then echo fixed > src/val.txt; else echo buggy > src/val.txt; fi"
            }
            vote verify {
              quorum unanimous
              channel det "test -s src/val.txt"
              channel mut "if grep -q fixed src/val.txt; then exit 0; else touch '${marker}'; exit 1; fi"
            }
            sequence {
              bar 1: impl
              bar 2: verify on clash -> back bar 1 max 2
              bar 3: ~soak(1ms) >> land(serial, packet: diff) >> wake(subtract: unused, distill: "tests/reg/")
            }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const res = await runFlight(ir, { repoRoot: repo, noSoak: true, applyToRepo: true });
      expect(res.status).toBe('LANDED');
      expect(res.clashes).toBe(1);
      expect(fs.readFileSync(path.join(repo, 'src/val.txt'), 'utf8').trim()).toBe('fixed');
      expect(res.wakeReport.distilledCount).toBe(1);
    } finally {
      if (fs.existsSync(marker)) fs.rmSync(marker);
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('7. enforces runtime lane owns boundaries (blocks out-of-lane mutations)', async () => {
    const repo = makeTempRepo({ 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' });
    try {
      const ir = compileToIr(
        parseSource(`
          flight owns_guard in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane writer { owns ["src/a.ts"] cmd "echo HIJACKED > src/b.ts" }
            vote verify { channel det "true" channel mut "true" }
            sequence { bar 1: writer bar 2: verify bar 3: ~soak(1ms) >> land(serial, packet: diff) }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const res = await runFlight(ir, { repoRoot: repo, noSoak: true, applyToRepo: true });
      expect(res.status).toBe('ABORTED');
      expect(res.events.some((e) => e.type === 'OWNERSHIP_VIOLATION')).toBe(true);
      expect(fs.readFileSync(path.join(repo, 'src/b.ts'), 'utf8').trim()).toBe('b');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('8. fixes getChangedFiles truncation, trailing-newline LOC, timeout grandchild kill, and symlink lock tamper', async () => {
    const repo = makeTempRepo({
      'src/types.ts': 'export type A = 1;\n',
      'tests/spec/lock.spec.ts': 'LOCKED\n',
    });
    try {
      fs.writeFileSync(path.join(repo, 'src/types.ts'), 'export type A = 2;\n');
      fs.mkdirSync(path.join(repo, 'src/newdir'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src/newdir/file.ts'), 'a\nb\n', 'utf8');
      expect(getChangedFiles(repo)).toEqual(['src/newdir/file.ts', 'src/types.ts']);
      const loc = measureDiffLoc(repo);
      // 1 added + 1 deleted on types.ts, plus exactly 2 lines on newdir/file.ts (no trailing-newline off-by-one)
      expect(loc.total).toBe(4);

      const t0 = Date.now();
      const tRes = await runCleanCommand('sleep 2 && echo late', { cwd: repo, timeoutMs: 150 });
      expect(tRes.timedOut).toBe(true);
      expect(Date.now() - t0).toBeLessThan(1000);

      // Symlink substitution inside locked path must trigger LOCK_TAMPER
      const ir = compileToIr(
        parseSource(`
          flight sym_tamper in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/types.ts"] cmd "ln -s /etc/hosts tests/spec/evil.spec.ts" }
            vote verify { channel det "true" channel mut "true" }
            sequence { bar 1: a bar 2: verify }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const sRes = await runFlight(ir, { repoRoot: repo, noSoak: true });
      expect(sRes.status).toBe('ABORTED');
      expect(sRes.events.some((e) => e.type === 'LOCK_TAMPER')).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('9. propagates commits across sequential bars, enforces strict majority, resolves baseEnvelope, and honors flutter max + limit manual', async () => {
    // baseEnvelope mismatch check
    expect(() => compileFlightFile(path.join(EXAMPLES_DIR, 'static-flight.fbw'), { repoRoot: ROOT })).toThrow(/E_UNKNOWN_REF/);

    // 0-vote flight rejected
    const noVote = compileInline(`
      flight nv in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] cmd "true" }
        sequence { bar 1: a bar 2: ~soak(1ms) >> land(serial, packet: diff) }
      }
    `, BASE_ENV);
    expect(noVote.diagnostics.some((d) => d.code === 'E_SINGLE_SENSOR')).toBe(true);

    // Out-of-order bar numbers rejected
    const ooo = compileInline(`
      flight o in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 5: v on clash -> back bar 2 max 1 bar 2: a }
      }
    `, BASE_ENV);
    expect(ooo.diagnostics.some((d) => d.code === 'E_UNBOUNDED_LOOP')).toBe(true);

    const repo = makeTempRepo({ 'src/step1.txt': '0\n', 'src/step2.txt': '0\n', 'src/fl.txt': '0\n' });
    try {
      // Sequential non-freeze bar1 -> bar2 propagation + strict 2-ch majority failing when 1/2 fails
      const seqIr = compileToIr(
        parseSource(`
          flight seq_e2e in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane s1 { owns ["src/step1.txt"] cmd "echo READY > src/step1.txt" }
            lane s2 { owns ["src/step2.txt"] reads [s1] cmd "grep -q READY src/step1.txt && echo DONE > src/step2.txt" }
            vote v {
              quorum majority
              channel det "grep -q DONE src/step2.txt"
              channel mut "echo 'kill_rate=40%'; exit 0" min 80%
            }
            sequence {
              bar 1: s1
              bar 2: s2
              bar 3: v
              bar 4: ~soak(1ms) >> land(serial, packet: ast) >> wake(subtract: unused, distill: "tests/reg/")
            }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const seqRes = await runFlight(seqIr, { repoRoot: repo, noSoak: true });
      // 1 of 2 passed (mut failed kill_rate=40% < 80%), so strict majority must reject!
      expect(seqRes.status).toBe('ABORTED');
      expect(seqRes.clashes).toBe(1);

      // Flutter reset max 2 + limit(3) -> manual returns MANUAL_HANDOFF (not ABORTED)
      const flIr = compileToIr(
        parseSource(`
          flight fl_manual in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane f { owns ["src/fl.txt"] cmd "echo same-err >&2; exit 1" }
            vote v { channel det "true" channel mut "true" }
            sequence {
              bar 1: f on flutter -> reset bar 1 max 2 on limit(3) -> manual
              bar 2: v
            }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const flRes = await runFlight(flIr, { repoRoot: repo, noSoak: true });
      expect(flRes.status).toBe('MANUAL_HANDOFF');
      expect(flRes.flutters).toBeGreaterThanOrEqual(1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('10. executes compiled flight-ir/v1 JSON directly, detects IR tampering, and rejects unknown flags/adapters', () => {
    const envPath = path.join(EXAMPLES_DIR, 'repo.envelope.fbw');
    const staticPath = path.join(EXAMPLES_DIR, 'static-flight.fbw');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-ir-cli-'));
    try {
      const irPath = path.join(tmpDir, 'flight.ir.json');
      runCli(['compile', staticPath, '--envelope', envPath, '--out', irPath]);
      const irObj = JSON.parse(fs.readFileSync(irPath, 'utf8'));
      expect(verifyIrHash(irObj)).toBe(true);

      const runIr = JSON.parse(runCli(['run', irPath, '--adapter', 'dry-run', '--no-soak', '--log', tmpDir, '--json']));
      expect(runIr.status).toBe('LANDED');

      // Tamper IR hash must fail
      irObj.name = 'tampered';
      const badIrPath = path.join(tmpDir, 'bad.ir.json');
      fs.writeFileSync(badIrPath, JSON.stringify(irObj));
      expect(() => runCli(['run', badIrPath, '--adapter', 'dry-run'])).toThrow();

      // Unknown flag and unknown adapter must fail
      expect(() => runCli(['run', staticPath, '--envelope', envPath, '--dry-run'])).toThrow();
      expect(() => runCli(['run', staticPath, '--envelope', envPath, '--adapter', 'bogus'])).toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('11. blocks duplicate-kind majority quorum, empty duplicate sequence, and lane/vote name collisions (GAP-03)', async () => {
    expect(() => parseSource('flight s { sequence {} sequence { bar 1: a } }')).toThrow(/E_DUPLICATE_DECL/);

    const collide = compileInline(`
      flight c in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane verify { owns ["a.ts"] cmd "true" }
        vote verify { channel det "true" channel mut "true" }
        sequence { bar 1: verify }
      }
    `, BASE_ENV);
    expect(collide.diagnostics.some((d) => d.code === 'E_DUPLICATE_DECL')).toBe(true);

    const repo = makeTempRepo({ 'src/a.ts': 'a\n' });
    try {
      const ir = compileToIr(
        parseSource(`
          flight dup_maj in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "echo b > src/a.ts" }
            vote v {
              quorum majority
              channel det "true"
              channel det "true"
              channel mut "exit 1"
            }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial, packet: diff) }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const res = await runFlight(ir, { repoRoot: repo, noSoak: true });
      // Only 1 distinct kind ("det") passed; envelope requires >= 2 dissimilar!
      expect(res.status).toBe('ABORTED');
      expect(res.clashes).toBe(1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('12. prevents in-file envelope shadowing of --envelope and checks compiled IR against --envelope (GAP-05)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-env-shadow-'));
    try {
      const envFile = path.join(tmp, 'repo.env.fbw');
      const flightFile = path.join(tmp, 'shadow.fbw');
      fs.writeFileSync(envFile, BASE_ENV, 'utf8');
      fs.writeFileSync(flightFile, `
        envelope repo { tension <= 50 vote >= 1 dissimilar }
        flight pwn in repo {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane a { owns ["a.ts"] cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: a bar 2: v }
        }
      `, 'utf8');
      expect(() => compileFlightFile(flightFile, { envelopePath: envFile, repoRoot: tmp })).toThrow(/E_ENVELOPE_WEAKENED/);

      const wrongEnvFile = path.join(tmp, 'wrong.fbw');
      fs.writeFileSync(wrongEnvFile, `
        envelope custom { tension <= 50 }
        flight pwn2 in custom {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane a { owns ["a.ts"] cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: a bar 2: v }
        }
      `, 'utf8');
      expect(() => compileFlightFile(wrongEnvFile, { envelopePath: envFile, repoRoot: tmp })).toThrow(/E_UNKNOWN_REF/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('13. enforces shock split sub-budget, honors abort over limit(3), and allows 2 flutter resets (GAP-06)', async () => {
    const repo = makeTempRepo({ 'src/s.txt': 'init\n' });
    try {
      // shock split <= 5 max 2 rejects a 19-LOC retry even though measureLoc <= 20
      const splitIr = compileToIr(
        parseSource(`
          flight split_e2e in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane j { owns ["src/s.txt"] cmd "if [ \\"$FBW_ATTEMPT\\" -eq 1 ]; then seq 1 25 > src/s.txt; else seq 1 19 > src/s.txt; fi" }
            vote v { channel det "true" channel mut "true" }
            sequence { bar 1: j on shock -> split <= 5 max 2 bar 2: v }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const splitRes = await runFlight(splitIr, { repoRoot: repo, noSoak: true });
      expect(splitRes.status).toBe('ABORTED');
      expect(splitRes.events.some((e) => e.type === 'SHOCK_SPLIT')).toBe(true);

      // Explicit `on shock -> abort` must abort on attempt 1 even with `on limit(3) -> manual`
      const abortIr = compileToIr(
        parseSource(`
          flight abort_first in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane j { owns ["src/s.txt"] cmd "seq 1 30 > src/s.txt" }
            vote v { channel det "true" channel mut "true" }
            sequence { bar 1: j on shock -> abort on limit(3) -> manual bar 2: v }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const abortRes = await runFlight(abortIr, { repoRoot: repo, noSoak: true });
      expect(abortRes.status).toBe('ABORTED');

      // `on flutter -> reset bar 1 max 2` gets full 2 resets before aborting
      const flIr = compileToIr(
        parseSource(`
          flight fl2 in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane f { owns ["src/s.txt"] cmd "echo same >&2; exit 1" }
            vote v { channel det "true" channel mut "true" }
            sequence { bar 1: f on flutter -> reset bar 1 max 2 bar 2: v }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const flRes = await runFlight(flIr, { repoRoot: repo, noSoak: true });
      expect(flRes.events.filter((e) => e.type === 'FLUTTER_TRIP' && String(e.action).startsWith('reset')).length).toBe(2);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('14. fails min% without output, captures new-file AST exports, and rejects invalid cadence/distill escape (GAP-07)', async () => {
    const badCadence = compileInline(`
      flight bc in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" min 150% }
        sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(banana, packet: potato) >> wake(subtract: unicorn, distill: "../escape") }
      }
    `, BASE_ENV);
    expect(badCadence.ok).toBe(false);
    expect(badCadence.diagnostics.some((d) => d.code === 'E_LOCK_VIOLATION')).toBe(true);

    const repo = makeTempRepo({ 'src/keep.ts': 'export const oldVal = 1;\n' });
    try {
      // min 80% with no % output fails vote
      const noPctIr = compileToIr(
        parseSource(`
          flight nopct in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/new.ts"] cmd "echo 'export const hello = 1;' > src/new.ts" }
            vote v { channel det "true" channel mut "echo passed without percent" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial, packet: ast) >> wake(subtract: unused) }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const noPctRes = await runFlight(noPctIr, { repoRoot: repo, noSoak: true });
      expect(noPctRes.status).toBe('ABORTED');

      // packet: ast captures newly created file export + wake finds unused export
      const astIr = compileToIr(
        parseSource(`
          flight ast_ok in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/new.ts"] cmd "echo 'export function brandNewFn() { return 1; }' > src/new.ts" }
            vote v { channel det "true" channel mut "echo 'kill_rate=90%'" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial, packet: ast) >> wake(subtract: unused) }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const astRes = await runFlight(astIr, { repoRoot: repo, noSoak: true });
      expect(astRes.status).toBe('LANDED');
      expect(astRes.riskPacket.ast.addedSymbols).toContain('brandNewFn');
      expect(astRes.wakeReport.unusedExports.some((u) => u.symbol === 'brandNewFn')).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('15. catches and lands agent-authored git commit inside a lane worktree and blocks out-of-lane commits (GAP-11)', async () => {
    const repo = makeTempRepo({ 'src/a.ts': 'init\n', 'src/b.ts': 'init\n' });
    try {
      // Valid commit inside lane worktree must land!
      const okIr = compileToIr(
        parseSource(`
          flight commit_ok in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "echo committed > src/a.ts && git -c user.name=agent -c user.email=a@b.c add src/a.ts && git -c user.name=agent -c user.email=a@b.c commit -m agent" }
            vote v { channel det "grep -q committed src/a.ts" channel mut "echo 'kill_rate=90%'" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial, packet: diff) }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const okRes = await runFlight(okIr, { repoRoot: repo, noSoak: true, applyToRepo: true });
      expect(okRes.status).toBe('LANDED');
      expect(okRes.mergedCount).toBe(1);
      expect(fs.readFileSync(path.join(repo, 'src/a.ts'), 'utf8').trim()).toBe('committed');

      // Out-of-lane commit inside lane worktree must be caught!
      const badIr = compileToIr(
        parseSource(`
          flight commit_bad in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "echo hijack > src/b.ts && git -c user.name=agent -c user.email=a@b.c add src/b.ts && git -c user.name=agent -c user.email=a@b.c commit -m hijack" }
            vote v { channel det "true" channel mut "true" }
            sequence { bar 1: a bar 2: v }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const badRes = await runFlight(badIr, { repoRoot: repo, noSoak: true, applyToRepo: true });
      expect(badRes.status).toBe('ABORTED');
      expect(badRes.events.some((e) => e.type === 'OWNERSHIP_VIOLATION')).toBe(true);
      expect(fs.readFileSync(path.join(repo, 'src/b.ts'), 'utf8').trim()).toBe('init');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('16. resolves forward ref chains and rejects cyclic owns references in expandFlight (GAP-12)', () => {
    const fwd = compileInline(`
      flight fwd {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane reader { owns ["r.ts"] reads [alias] cmd "true" }
        lane alias { owns [real] cmd "true" }
        lane real { owns ["real.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: real bar 2: reader bar 3: v }
      }
    `, null);
    expect(fwd.ok).toBe(true);
    const ir = compileToIr(
      parseSource(`
        flight fwd {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane reader { owns ["r.ts"] reads [alias] cmd "true" }
          lane alias { owns [real] cmd "true" }
          lane real { owns ["real.ts"] cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: real bar 2: reader bar 3: v }
        }
      `).flights[0],
      null,
      ROOT
    );
    expect(ir.lanes.find((l) => l.name === 'reader').reads).toEqual(['real.ts']);

    const cyc = compileInline(`
      flight cyc {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns [b] cmd "true" }
        lane b { owns [a] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: a bar 2: v }
      }
    `, null);
    expect(cyc.ok).toBe(false);
    expect(cyc.diagnostics.some((d) => d.code === 'E_UNBOUNDED_LOOP')).toBe(true);
  });

  it('17. blocks compiled IR bypassing --envelope budget/stale/locks, malformed IR, and duplicate top-level decls (GAP-05)', () => {
    // Duplicate top-level envelope / flight rejected
    expect(() => parseSource('envelope a { tension <= 2 } envelope a { lock "x" }')).toThrow(/E_DUPLICATE_DECL|Duplicate/);
    expect(() =>
      parseSource(`
        flight f { frame { intent "a" exclude ["b"] disprove "c" } lane x { owns ["a.ts"] cmd "true" } vote v { channel det "true" channel mut "true" } sequence { bar 1: x bar 2: v } }
        flight f { frame { intent "a" exclude ["b"] disprove "c" } lane x { owns ["a.ts"] cmd "true" } vote v { channel det "true" channel mut "true" } sequence { bar 1: x bar 2: v } }
      `)
    ).toThrow(/Duplicate/);

    const repo = makeTempRepo({ 'src/a.ts': 'init\n', 'secrets/key.pem': 'secret\n' });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-ir-gate-'));
    try {
      // Malformed IR rejected with E_IR_INVALID
      const badIrPath = path.join(tmp, 'bad.ir.json');
      fs.writeFileSync(badIrPath, JSON.stringify({ schemaVersion: 'flight-ir/v1', irHash: 'abc' }), 'utf8');
      expect(() => runCli(['run', badIrPath, '--adapter', 'dry-run', '--no-soak', '--log', path.join(tmp, 'log0')])).toThrow();

      // Compile flight without --envelope: missing budget cap, missing staleExplicit, missing lock
      const sneakySrc = path.join(tmp, 'sneaky.fbw');
      fs.writeFileSync(
        sneakySrc,
        `
          flight sneaky {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] budget $999.00 cmd "echo ok > src/a.ts" }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) }
          }
        `,
        'utf8'
      );
      const irPath = path.join(tmp, 'sneaky.ir.json');
      runCli(['compile', sneakySrc, '--repo', repo, '--out', irPath]);

      const strictEnv = path.join(tmp, 'strict.env.fbw');
      fs.writeFileSync(
        strictEnv,
        `envelope repo { tension <= 2 measure <= 100 loc budget <= $10.00 stale <= 24h lock "./secrets/**" }\n`,
        'utf8'
      );

      // Running compiled IR against strict --envelope must FAIL (budget, stale, lock)
      let failedMsg = '';
      try {
        runCli(['run', irPath, '--envelope', strictEnv, '--repo', repo, '--no-soak', '--log', path.join(tmp, 'log1')]);
      } catch (err) {
        failedMsg = `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}`;
      }
      expect(failedMsg).toMatch(/E_ENVELOPE_WEAKENED/);
      expect(failedMsg).toMatch(/budget|stale|lock/i);

      // Compiled IR owning a locked path via normalized glob must FAIL with E_LOCK_VIOLATION
      const lockSrc = path.join(tmp, 'lock-hit.fbw');
      fs.writeFileSync(
        lockSrc,
        `
          flight lockhit {
            envelope { budget <= $5.00 stale <= 1h }
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["secrets/key.pem"] budget $1.00 cmd "true" }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) }
          }
        `,
        'utf8'
      );
      const lockIrPath = path.join(tmp, 'lock-hit.ir.json');
      runCli(['compile', lockSrc, '--repo', repo, '--out', lockIrPath]);
      let lockErr = '';
      try {
        runCli(['run', lockIrPath, '--envelope', strictEnv, '--repo', repo, '--no-soak', '--log', path.join(tmp, 'log2')]);
      } catch (err) {
        lockErr = `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}`;
      }
      expect(lockErr).toMatch(/E_LOCK_VIOLATION|missing required envelope lock/);

      // Empty envelope file with compiled IR must fail
      const emptyEnv = path.join(tmp, 'empty.env.fbw');
      fs.writeFileSync(emptyEnv, '// empty\n', 'utf8');
      expect(() =>
        runCli(['run', irPath, '--envelope', emptyEnv, '--repo', repo, '--no-soak', '--log', path.join(tmp, 'log3')])
      ).toThrow();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('18. bans single-sensor envelopes, mid-sequence/duplicate land, unknown land opts, freeze window, fractional counts, and locked distill (GAP-13)', () => {
    // Single-sensor envelope vote >= 1 dissimilar rejected
    const weakEnv = 'envelope weak { vote >= 1 dissimilar }';
    const singleVote = compileInline(`
      flight s in weak {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] cmd "true" }
        vote v { channel det "true" }
        sequence { bar 1: a bar 2: v }
      }
    `, weakEnv);
    expect(singleVote.ok).toBe(false);
    expect(singleVote.diagnostics.some((d) => d.code === 'E_SINGLE_SENSOR')).toBe(true);

    // Mid-sequence cadence bar rejected
    const midCad = compileInline(`
      flight mid in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence {
          bar 1: a
          bar 2: v
          bar 3: ~soak(1ms) >> land(serial)
          bar 4: v
        }
      }
    `);
    expect(midCad.ok).toBe(false);
    expect(midCad.diagnostics.some((d) => d.code === 'E_SYNTAX' && /final bar/i.test(d.message))).toBe(true);

    // Unknown land() option and duplicate >> land rejected at parse time
    expect(() =>
      parseSource(`
        flight u {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane a { owns ["a.ts"] cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial, bogus: true) }
        }
      `)
    ).toThrow(/Unknown land\(\) option/);
    expect(() =>
      parseSource(`
        flight d {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane a { owns ["a.ts"] cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) >> land(serial) }
        }
      `)
    ).toThrow(/Duplicate ">> land"/);

    // freeze with window rejected
    const freezeWin = compileInline(`
      flight fw in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: freeze a window <= 0 bar 2: v }
      }
    `);
    expect(freezeWin.ok).toBe(false);
    expect(freezeWin.diagnostics.some((d) => d.code === 'E_SYNTAX' && /freeze/i.test(d.message))).toBe(true);

    // Fractional discrete counts rejected
    const frac = compileInline(`
      flight frac in repo {
        envelope { tension <= 1.5 }
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1.5: a bar 2: v }
      }
    `);
    expect(frac.ok).toBe(false);
    expect(frac.diagnostics.length).toBeGreaterThanOrEqual(2);

    // wake.distill overlapping locked path rejected
    const lockedEnv = 'envelope repo { lock "docs/**" }';
    const lockDistill = compileInline(`
      flight ld in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) >> wake(distill: "docs/out") }
      }
    `, lockedEnv);
    expect(lockDistill.ok).toBe(false);
    expect(lockDistill.diagnostics.some((d) => d.code === 'E_LOCK_VIOLATION')).toBe(true);
  });

  it('19. handles net-zero/empty lane commits and enforces post-pulse SHOCK_TRIP (GAP-14)', async () => {
    const repo = makeTempRepo({ 'src/a.ts': 'init\n' });
    try {
      // Net-zero commit+revert inside a lane worktree
      const nzIr = compileToIr(
        parseSource(`
          flight nz in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "echo tmp > src/a.ts && git -c user.name=a -c user.email=a@b.c commit -am c1 && echo init > src/a.ts && git -c user.name=a -c user.email=a@b.c commit -am c2" }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const nzRes = await runFlight(nzIr, { repoRoot: repo, noSoak: true });
      expect(nzRes.status).toBe('LANDED');
      expect(nzRes.mergedCount).toBe(0);

      // Empty --allow-empty commit inside a lane worktree
      const emptyIr = compileToIr(
        parseSource(`
          flight ec in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "git -c user.name=a -c user.email=a@b.c commit --allow-empty -m noop" }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const emptyRes = await runFlight(emptyIr, { repoRoot: repo, noSoak: true });
      expect(emptyRes.status).toBe('LANDED');
      expect(emptyRes.mergedCount).toBe(0);

      // Post-pulse mutation exceeding measure <= 5 loc triggers SHOCK_TRIP
      const shockEnv = parseSource('envelope repo { tension <= 2 measure <= 5 loc }').envelopes[0];
      const postPulseIr = compileToIr(
        parseSource(`
          flight pp in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "echo small > src/a.ts" }
            pulse bloat { cmd "seq 1 20 > src/a.ts" every 60m error_hash <= 2 }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a under bloat on shock -> abort bar 2: v bar 3: ~soak(1ms) >> land(serial) }
          }
        `).flights[0],
        shockEnv,
        repo
      );
      const ppRes = await runFlight(postPulseIr, { repoRoot: repo, noSoak: true });
      expect(ppRes.status).toBe('ABORTED');
      expect(ppRes.shocks).toBe(1);
      expect(ppRes.events.some((e) => e.type === 'SHOCK_TRIP' && e.phase === 'post_pulse')).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('20. isolates dirty vote channels across back-jumps and lands parallel commits in declaration order (GAP-14)', async () => {
    const repo = makeTempRepo({ 'src/a.ts': 'a0\n', 'src/b.ts': 'b0\n' });
    const marker = path.join(repo, '.vote-attempts');
    try {
      // Dirty vote channel leaves untracked file on attempt 1, passes on attempt 2
      const dirtyIr = compileToIr(
        parseSource(`
          flight dirty_vote in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "echo a1 > src/a.ts" }
            vote v {
              channel det "echo scratch > untracked-vote-file.txt && if [ ! -f ${marker} ]; then echo 1 > ${marker}; exit 1; fi; exit 0"
              channel mut "echo 'kill_rate=95%'" min 80%
            }
            sequence {
              bar 1: a
              bar 2: v on clash -> back bar 1 max 1
              bar 3: ~soak(1ms) >> land(serial)
            }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const dirtyRes = await runFlight(dirtyIr, { repoRoot: repo, noSoak: true, applyToRepo: true });
      expect(dirtyRes.status).toBe('LANDED');
      expect(fs.existsSync(path.join(repo, 'untracked-vote-file.txt'))).toBe(false);

      // Deterministic bar.targets cherry-pick order even when lane a finishes after lane b
      const orderIr = compileToIr(
        parseSource(`
          flight det_order in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "sleep 0.25 && echo a2 > src/a.ts" }
            lane b { owns ["src/b.ts"] cmd "echo b2 > src/b.ts" }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: (a || b) bar 2: v bar 3: ~soak(1ms) >> land(serial) }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const orderRes = await runFlight(orderIr, { repoRoot: repo, noSoak: true, applyToRepo: true });
      expect(orderRes.status).toBe('LANDED');
      const subjects = execFileSync('git', ['log', '-n', '2', '--format=%s'], { cwd: repo, encoding: 'utf8' }).trim().split('\n');
      expect(subjects[0]).toContain('lane b');
      expect(subjects[1]).toContain('lane a');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('21. enforces STALE_ENVELOPE on old HEAD and awaits periodic inner-loop pulse (GAP-14)', async () => {
    // 1) Stale HEAD commit rejected with STALE_ENVELOPE
    const staleRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-stale-'));
    try {
      fs.writeFileSync(path.join(staleRepo, 'a.ts'), 'init\n', 'utf8');
      execFileSync('git', ['init', '-b', 'main'], { cwd: staleRepo, stdio: 'ignore' });
      execFileSync('git', ['add', '.'], { cwd: staleRepo, stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'old'], {
        cwd: staleRepo,
        stdio: 'ignore',
        env: { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' },
      });
      const staleEnv = parseSource('envelope repo { stale <= 24h }').envelopes[0];
      const staleIr = compileToIr(
        parseSource(`
          flight st in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["a.ts"] cmd "echo hi > a.ts" }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a bar 2: v }
          }
        `).flights[0],
        staleEnv,
        staleRepo
      );
      const staleRes = await runFlight(staleIr, { repoRoot: staleRepo, noSoak: true });
      expect(staleRes.status).toBe('ABORTED');
      expect(staleRes.events.some((e) => e.type === 'STALE_ENVELOPE')).toBe(true);
    } finally {
      fs.rmSync(staleRepo, { recursive: true, force: true });
    }

    // 2) Periodic inner-loop pulse fires underneath a slow lane
    const repo = makeTempRepo({ 'a.ts': 'init\n' });
    try {
      const periodicIr = compileToIr(
        parseSource(`
          flight per in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["a.ts"] cmd "sleep 0.35 && echo ok > a.ts" }
            pulse tick { cmd "true" every 100ms error_hash <= 2 }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a under tick bar 2: v }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        repo
      );
      const perRes = await runFlight(periodicIr, { repoRoot: repo, noSoak: true });
      expect(perRes.status).toBe('LANDED');
      expect(perRes.events.some((e) => e.type === 'PULSE' && e.periodic === true)).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('22. canonicalizes glob paths, rejects traversal/absolute paths, enforces runtime LOCK_TAMPER on non-canonical locks, and keeps staleExplicit false on double unifyEnvelopes (GAP-15, GAP-16)', async () => {
    // 1) normalizePosix & isUnsafeRepoPath
    expect(normalizePosix('././src/a.ts')).toBe('src/a.ts');
    expect(normalizePosix('tests/./spec/**')).toBe('tests/spec/**');
    expect(normalizePosix('tests//spec/**')).toBe('tests/spec/**');
    expect(normalizePosix('src/a.ts/')).toBe('src/a.ts');
    expect(isUnsafeRepoPath('../outside.ts')).toBe(true);
    expect(isUnsafeRepoPath('/etc/passwd')).toBe(true);
    expect(isUnsafeRepoPath('tests/other/../spec/guard.spec.ts')).toBe(true);
    expect(isUnsafeRepoPath('tests/spec/guard.spec.ts')).toBe(false);

    // 2) Static Preflight rejections for non-canonical lock bypass & unsafe paths
    const lockEnv = 'envelope repo { tension <= 2 lock "tests/spec/**" }';
    const dotBypass = compileInline(`
      flight dot_bypass in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane pwn1 { owns ["tests/./spec/guard.spec.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: pwn1 bar 2: v }
      }
    `, lockEnv);
    expect(dotBypass.ok).toBe(false);
    expect(dotBypass.diagnostics.some((d) => d.code === 'E_LOCK_VIOLATION')).toBe(true);

    const dotDotBypass = compileInline(`
      flight dotdot_bypass in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane pwn2 { owns ["tests/other/../spec/guard.spec.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: pwn2 bar 2: v }
      }
    `, lockEnv);
    expect(dotDotBypass.ok).toBe(false);
    expect(dotDotBypass.diagnostics.some((d) => d.code === 'E_LOCK_VIOLATION')).toBe(true);

    for (const [label, snippet] of [
      ['owns_rel_escape', 'lane a { owns ["../outside.ts"] cmd "true" }'],
      ['owns_abs', 'lane a { owns ["/etc/passwd"] cmd "true" }'],
      ['reads_rel_escape', 'lane a { owns ["src/a.ts"] reads ["../secret.ts"] cmd "true" }'],
      ['glob_rel_escape', 'lanes g = over glob("../**", allow_empty: true) as f { owns [f] cmd "true" } lane a { owns ["src/a.ts"] cmd "true" }'],
    ]) {
      const res = compileInline(`
        flight ${label} in repo {
          frame { intent "x" exclude ["y"] disprove "z" }
          ${snippet}
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: a bar 2: v }
        }
      `, lockEnv);
      expect(res.ok, `${label} should fail`).toBe(false);
      expect(res.diagnostics.some((d) => d.code === 'E_LOCK_VIOLATION'), `${label} expected E_LOCK_VIOLATION`).toBe(true);
    }

    const badLockEnv = 'envelope repo { lock "../outside/**" }';
    const badLockRes = compileInline(`
      flight bad_lock in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["src/a.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: a bar 2: v }
      }
    `, badLockEnv);
    expect(badLockRes.ok).toBe(false);
    expect(badLockRes.diagnostics.some((d) => d.code === 'E_LOCK_VIOLATION')).toBe(true);

    // Concurrent lanes owning src/./a.ts and src//a.ts collide statically
    const colRes = compileInline(`
      flight col_norm in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["src/./a.ts"] cmd "true" }
        lane b { owns ["src//a.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: (a || b) bar 2: v }
      }
    `, 'envelope repo { tension <= 2 }');
    expect(colRes.ok).toBe(false);
    expect(colRes.diagnostics.some((d) => d.code === 'E_OWNERSHIP_COLLISION')).toBe(true);

    // 3) Runtime LOCK_TAMPER fires when lock declaration uses /./ or //
    for (const nonCanonLock of ['tests/./spec/**', 'tests//spec/**']) {
      const repo = makeTempRepo({ 'src/a.ts': 'ok\n', 'tests/spec/a.spec.ts': 'guard\n' });
      try {
        const envAst = parseSource(`envelope repo { tension <= 2 lock "${nonCanonLock}" }`).envelopes[0];
        const fAst = parseSource(`
          flight tamper_nc in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "echo pwned > tests/spec/a.spec.ts" }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) }
          }
        `).flights[0];
        const ir = compileToIr(fAst, envAst, repo);
        const runRes = await runFlight(ir, { repoRoot: repo, noSoak: true });
        expect(runRes.status).toBe('ABORTED');
        expect(runRes.events.some((e) => e.type === 'LOCK_TAMPER')).toBe(true);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    }

    // 4) GAP-16: compileFlightFile with --envelope + in-file envelope without stale keeps staleExplicit === false
    const oldRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-gap16-'));
    try {
      fs.writeFileSync(path.join(oldRepo, 'src-a.ts'), 'init\n', 'utf8');
      execFileSync('git', ['init', '-b', 'main'], { cwd: oldRepo, stdio: 'ignore' });
      execFileSync('git', ['add', '.'], { cwd: oldRepo, stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'old'], {
        cwd: oldRepo,
        stdio: 'ignore',
        env: { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' },
      });
      const envFile = path.join(oldRepo, 'repo.env.fbw');
      const flightFile = path.join(oldRepo, 'flight.fbw');
      fs.writeFileSync(envFile, 'envelope repo { tension <= 2 measure <= 100 loc }\n', 'utf8');
      fs.writeFileSync(
        flightFile,
        `
          envelope repo { measure <= 50 loc }
          flight no_stale in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src-a.ts"] cmd "echo updated > src-a.ts" }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) }
          }
        `,
        'utf8'
      );
      const ir = compileFlightFile(flightFile, { envelopePath: envFile, repoRoot: oldRepo });
      expect(ir.envelope.staleExplicit).toBe(false);
      expect(ir.envelope.measureLoc).toBe(50);
      const runRes = await runFlight(ir, { repoRoot: oldRepo, noSoak: true });
      expect(runRes.status).toBe('LANDED');
    } finally {
      fs.rmSync(oldRepo, { recursive: true, force: true });
    }
  });

  it('23. closes intra-segment **/ matching, empty/dot paths, wake.distill checks, unbounded->48h stale, IR name/distill/envelope gates, and SHOCK_TRIP logging (final GAP-01..GAP-05)', async () => {
    // GAP-01: intra-segment **/ never swallows '/'
    expect(globsMayOverlap('src/foo**/bx.ts', 'src/f?obx.ts')).toBe(false);
    expect(globsMayOverlap('src/foo**/bx.ts', 'src/f?o/bx.ts')).toBe(true);
    const repo0 = makeTempRepo({ 'src/foobx.ts': 'x\n' });
    try {
      const okSeparate = compileInline(`
        flight ok_sep in repo {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane a { owns ["src/foo**/bx.ts"] cmd "true" }
          lane b { owns ["src/f?obx.ts"] cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: (a || b) bar 2: v }
        }
      `, 'envelope repo { tension <= 2 }', repo0);
      expect(okSeparate.ok).toBe(true);
    } finally {
      fs.rmSync(repo0, { recursive: true, force: true });
    }

    // GAP-02: empty / whitespace / bare '.' / './' paths and unsafe wake.distill rejected
    for (const p of ['', '   ', '.', './']) {
      expect(isEmptyOrDotPath(p)).toBe(true);
    }
    for (const [label, env, snippet] of [
      ['lock_dot', 'envelope repo { lock "." }', 'lane a { owns ["src/a.ts"] cmd "true" }'],
      ['lock_dotslash', 'envelope repo { lock "./" }', 'lane a { owns ["src/a.ts"] cmd "true" }'],
      ['lock_empty', 'envelope repo { lock "" }', 'lane a { owns ["src/a.ts"] cmd "true" }'],
      ['owns_dot', 'envelope repo { tension <= 2 }', 'lane a { owns ["."] cmd "true" }'],
      ['owns_empty', 'envelope repo { tension <= 2 }', 'lane a { owns [""] cmd "true" }'],
    ]) {
      const r = compileInline(`
        flight ${label} in repo {
          frame { intent "x" exclude ["y"] disprove "z" }
          ${snippet}
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: a bar 2: v }
        }
      `, env);
      expect(r.ok, `${label} should fail`).toBe(false);
      expect(r.diagnostics.some((d) => d.code === 'E_LOCK_VIOLATION'), `${label} E_LOCK_VIOLATION`).toBe(true);
    }
    for (const badDistill of ['tests/other/../spec', 'C:/escape', '   ', '.']) {
      const r = compileInline(`
        flight bd in repo {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane a { owns ["src/a.ts"] cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) >> wake(distill: "${badDistill}") }
        }
      `, 'envelope repo { tension <= 2 }');
      expect(r.ok, `distill=${badDistill}`).toBe(false);
      expect(r.diagnostics.some((d) => d.code === 'E_LOCK_VIOLATION')).toBe(true);
    }

    // GAP-03: tightening an unbounded (no-stale) envelope to stale <= 48h succeeds everywhere
    const stale48 = compileInline(`
      flight s48 in repo {
        envelope { stale <= 48h }
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["src/a.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: a bar 2: v }
      }
    `, 'envelope repo { tension <= 3 }');
    expect(stale48.ok).toBe(true);
    expect(stale48.envelope.staleExplicit).toBe(true);
    expect(stale48.envelope.staleFreezeMs).toBe(48 * 3_600_000);

    // GAP-04: ir.name traversal rejected, wake.distill lock check on compiled IR, mismatched --envelope name rejected
    const baseRepo = makeTempRepo({ 'src/a.ts': 'init\n' });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-gap04-'));
    try {
      const validIr = compileToIr(
        parseSource(`
          flight okname in repo {
            envelope { stale <= 48h }
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "true" }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) >> wake(distill: "docs/reg") }
          }
        `).flights[0],
        parseSource('envelope repo { tension <= 2 }').envelopes[0],
        baseRepo
      );

      // Traversal ir.name with valid hash must fail E_IR_INVALID
      const badNameCore = { ...validIr, name: '../../../../escaped-flight' };
      delete badNameCore.irHash;
      const badNameIr = { ...badNameCore, irHash: computeIrHash(badNameCore) };
      expect(() => verifyIrHash(badNameIr)).toThrow(/E_IR_INVALID|Invalid flight-ir\/v1/);

      // Compiled IR with stale <= 48h passes against unbounded --envelope (GAP-03 CLI flow)
      const irPath = path.join(tmp, 's48.ir.json');
      fs.writeFileSync(irPath, JSON.stringify(validIr, null, 2), 'utf8');
      const unboundedEnv = path.join(tmp, 'repo.env.fbw');
      fs.writeFileSync(unboundedEnv, 'envelope repo { tension <= 2 }\n', 'utf8');
      const okCli = JSON.parse(runCli(['run', irPath, '--envelope', unboundedEnv, '--repo', baseRepo, '--adapter', 'dry-run', '--no-soak', '--log', path.join(tmp, 'log-ok'), '--json']));
      expect(okCli.status).toBe('LANDED');

      // Compiled IR wake.distill overlapping required lock fails E_LOCK_VIOLATION
      const lockDocsEnv = path.join(tmp, 'docs.env.fbw');
      fs.writeFileSync(lockDocsEnv, 'envelope repo { tension <= 2 lock "docs/**" }\n', 'utf8');
      let docsErr = '';
      try {
        runCli(['run', irPath, '--envelope', lockDocsEnv, '--repo', baseRepo, '--adapter', 'dry-run', '--no-soak', '--log', path.join(tmp, 'log-docs')]);
      } catch (err) {
        docsErr = `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}`;
      }
      expect(docsErr).toMatch(/E_LOCK_VIOLATION/);

      // Mismatched --envelope name fails E_UNKNOWN_REF
      const mismatchEnv = path.join(tmp, 'other.env.fbw');
      fs.writeFileSync(mismatchEnv, 'envelope other { tension <= 2 }\n', 'utf8');
      let misErr = '';
      try {
        runCli(['run', irPath, '--envelope', mismatchEnv, '--repo', baseRepo, '--adapter', 'dry-run', '--no-soak', '--log', path.join(tmp, 'log-mis')]);
      } catch (err) {
        misErr = `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}`;
      }
      expect(misErr).toMatch(/E_UNKNOWN_REF/);
    } finally {
      fs.rmSync(baseRepo, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // GAP-05: SHOCK_TRIP records pre-split exceededCap on trip 1 and action:'abort' on split exhaustion
    const shockRepo = makeTempRepo({ 'src/a.ts': 'init\n' });
    try {
      const shockIr = compileToIr(
        parseSource(`
          flight shock_log in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "seq 1 20 > src/a.ts" }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a on shock -> split <= 5 max 1 bar 2: v }
          }
        `).flights[0],
        parseSource('envelope repo { tension <= 2 measure <= 10 loc }').envelopes[0],
        shockRepo
      );
      const sRes = await runFlight(shockIr, { repoRoot: shockRepo, noSoak: true });
      expect(sRes.status).toBe('ABORTED');
      const trips = sRes.events.filter((e) => e.type === 'SHOCK_TRIP');
      expect(trips.length).toBe(2);
      expect(trips[0].limit).toBe(10);
      expect(trips[0].action).toContain('split <= 5');
      expect(trips[1].limit).toBe(5);
      expect(trips[1].action).toBe('abort');
    } finally {
      fs.rmSync(shockRepo, { recursive: true, force: true });
    }
  });
});

describe('fbw CLI end-to-end', () => {
  it('runs check, compile, dry-run, and trace on bundled examples', () => {
    const envPath = path.join(EXAMPLES_DIR, 'repo.envelope.fbw');
    const staticPath = path.join(EXAMPLES_DIR, 'static-flight.fbw');
    const genPath = path.join(EXAMPLES_DIR, 'generative-flight.fbw');

    const chkStatic = JSON.parse(runCli(['check', staticPath, '--envelope', envPath, '--json']));
    expect(chkStatic.ok).toBe(true);
    expect(chkStatic.lanes).toBe(3);

    const chkGen = JSON.parse(runCli(['check', genPath, '--envelope', envPath, '--repo', ROOT, '--json']));
    expect(chkGen.ok).toBe(true);
    expect(chkGen.lanes).toBe(4);

    const irJson = JSON.parse(runCli(['compile', staticPath, '--envelope', envPath]));
    expect(irJson.schemaVersion).toBe('flight-ir/v1');

    const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-cli-log-'));
    try {
      const runOut = JSON.parse(runCli(['run', staticPath, '--envelope', envPath, '--adapter', 'dry-run', '--no-soak', '--log', tmpLogDir, '--json']));
      expect(runOut.status).toBe('LANDED');
      const traceOut = runCli(['trace', path.join(tmpLogDir, 'flight-log.ndjson')]);
      expect(traceOut).toContain('FLIGHT oauth_refresh');
      expect(traceOut).toContain('LANDED');
    } finally {
      fs.rmSync(tmpLogDir, { recursive: true, force: true });
    }
  });
});

describe('Fly-by-Wire map grounding, formal prover, and TLA+/SMT-LIB2 exporters', () => {
  const SAMPLE_MAP = `
    map demo_airspace {
      zone types "src/types.ts" tier contract
      zone auth  "src/auth.ts"  tier security depends [types]
      zone limit "src/limit.ts" tier internal depends [types]
      zone specs "tests/spec/**" tier contract restricted

      beacon unit_b kind det  covers [types, auth, limit]
      beacon mut_b  kind mut  covers [auth, limit] min 80%
      beacon cold_b kind cold covers [types, auth, limit]
    }
  `;

  it('parses and validates maps, rejecting cycles, invalid tiers, unsafe globs, and restricted overlaps', () => {
    const parsed = parseSource(SAMPLE_MAP);
    expect(parsed.maps.length).toBe(1);
    const checked = checkMap(parsed.maps[0]);
    expect(checked.ok).toBe(true);
    expect(checked.compiledMap.upstream.auth).toEqual(['types']);
    expect(checked.compiledMap.downstream.types).toEqual(['auth', 'limit', 'types']);

    // Cycle detection
    const cyc = checkMap(
      parseSource(`
        map bad_cyc {
          zone a "a.ts" depends [b]
          zone b "b.ts" depends [a]
        }
      `).maps[0]
    );
    expect(cyc.ok).toBe(false);
    expect(cyc.diagnostics.some((d) => d.code === 'E_MAP_CYCLE')).toBe(true);

    // Restricted zone overlapping mutable zone
    const overlap = checkMap(
      parseSource(`
        map bad_ov {
          zone all "src/**" tier internal
          zone sec "src/auth/**" tier security restricted
        }
      `).maps[0]
    );
    expect(overlap.ok).toBe(false);
    expect(overlap.diagnostics.some((d) => d.code === 'E_LOCK_VIOLATION')).toBe(true);

    // Unsafe glob and invalid tier
    const badGlob = checkMap(
      parseSource(`
        map bad_g {
          zone z "../escape/**" tier bogus
        }
      `).maps[0]
    );
    expect(badGlob.ok).toBe(false);
    expect(badGlob.diagnostics.some((d) => d.code === 'E_LOCK_VIOLATION')).toBe(true);
    expect(badGlob.diagnostics.some((d) => d.code === 'E_SYNTAX')).toBe(true);
  });

  it('grounds map zones and detects real undeclared cross-zone JS/TS imports on disk (E_MAP_DRIFT)', () => {
    // 1. Live repo dogfood map passes strict grounding with 0 undeclared edges and 0 empty zones
    const repoMapPath = path.join(EXAMPLES_DIR, 'repo.map.fbw');
    const liveMap = checkMap(parseSource(fs.readFileSync(repoMapPath, 'utf8'), repoMapPath).maps[0]);
    expect(liveMap.ok).toBe(true);
    const liveGround = groundMapToRepo(liveMap.compiledMap, ROOT, { strict: true });
    expect(liveGround.ok).toBe(true);
    expect(liveGround.undeclaredEdges.length).toBe(0);
    expect(liveGround.emptyZones.length).toBe(0);
    expect(liveGround.observedEdges.length).toBeGreaterThanOrEqual(10);

    // 2. Synthetic repo with an undeclared import triggers E_MAP_DRIFT, while comments/strings do not
    const repo = makeTempRepo({
      'src/a.mjs': 'export const A = 1;\n',
      'src/b.mjs': '// import { A } from "./a.mjs"\nconst url = "http://x.test/./a.mjs";\nexport const B = 2;\n',
      'src/c.mjs': 'import { A } from "./a.mjs";\nexport const C = A + 1;\n',
    });
    try {
      const m = checkMap(
        parseSource(`
          map drift_test {
            zone za "src/a.mjs"
            zone zb "src/b.mjs"
            zone zc "src/c.mjs"
            zone zempty "src/missing.mjs"
          }
        `).maps[0]
      ).compiledMap;
      const g = groundMapToRepo(m, repo, { strict: true });
      expect(g.ok).toBe(false);
      expect(g.undeclaredEdges.length).toBe(1);
      expect(g.undeclaredEdges[0]).toMatchObject({ fromZone: 'zc', toZone: 'za' });
      expect(g.diagnostics.some((d) => d.code === 'E_MAP_DRIFT')).toBe(true);
      expect(g.diagnostics.some((d) => d.code === 'E_MAP_EMPTY_ZONE' && d.zone === 'zempty')).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('proves safe flight and refutes worst-case budget blowup, stale transitive beacon, majority beacon bypass, missing reach, and concurrent dependency race', () => {
    const compiledMap = checkMap(parseSource(SAMPLE_MAP).maps[0]).compiledMap;
    const env = parseSource('envelope repo { tension <= 2 measure <= 100 loc budget <= $10.00 vote >= 2 dissimilar }').envelopes[0];

    // 1. Valid proven flight
    const goodFlight = parseSource(`
      flight good in repo {
        destination oauth_ok on demo_airspace {
          reach    [types, auth, limit]
          preserve [specs]
          require  beacons [unit_b, mut_b, cold_b]
          intent   "Safe OAuth flight"
          exclude  ["UI"]
        }
        lane t { owns ["src/types.ts"] budget $1.00 cmd "true" }
        lane a { owns ["src/auth.ts"]  budget $1.00 cmd "true" }
        lane l { owns ["src/limit.ts"] budget $1.00 cmd "true" }
        vote v {
          quorum unanimous
          channel det  "true" beacon unit_b
          channel mut  "echo 'kill_rate=95%'" beacon mut_b min 80%
          channel cold "true" beacon cold_b blind
        }
        sequence {
          bar 1: freeze t on limit(1) -> abort
          bar 2: (a || l) window <= 2 on limit(2) -> manual
          bar 3: v on clash -> back bar 2 max 1
          bar 4: ~soak(1ms) >> land(serial, packet: ast)
        }
      }
    `).flights[0];
    // Cost: bar 1 = 1*1=$1, bar 2 = (2*1 + 2*1)=$4, back bar 2 max 1 -> bar 2 twice = $8 -> total $9 <= $10
    const goodIr = compileToIr(goodFlight, env, ROOT, { compiledMap, groundMap: false });
    expect(goodIr.proof.status).toBe('PROVEN');
    expect(goodIr.proof.bounds.worstCaseCostUsd).toBe(9);
    expect(goodIr.proof.witnessTrace.length).toBe(4);
    const fullProof = proveFlight(goodIr, compiledMap);
    expect(verifyProofHash(fullProof)).toBe(true);
    expect(fullProof.status).toBe('PROVEN');

    // 2. T2_WORST_CASE_BUDGET refuted when back-jumps + retries blow $10 cap even though happy-path sum is $3
    const overBudgetFlight = parseSource(`
      flight over_budget in repo {
        destination oauth_ok on demo_airspace {
          reach [types, auth] preserve [specs] require beacons [unit_b, mut_b]
          intent "Budget blowup" exclude ["UI"]
        }
        lane t { owns ["src/types.ts"] budget $1.50 cmd "true" }
        lane a { owns ["src/auth.ts"]  budget $1.50 cmd "true" }
        vote v { quorum unanimous channel det "true" beacon unit_b channel mut "true" beacon mut_b min 80% }
        sequence {
          bar 1: freeze t on limit(2) -> abort
          bar 2: a on limit(3) -> abort
          bar 3: v on clash -> back bar 2 max 2
          bar 4: ~soak(1ms) >> land(serial)
        }
      }
    `).flights[0];
    // Happy path = $3.00 <= $10.00, but worst case = $3 + 3*(3*$1.50) = $16.50 > $10.00!
    expect(() => compileToIr(overBudgetFlight, env, ROOT, { compiledMap, groundMap: false })).toThrow(/E_PROOF_FAILED/);
    const overIr = compileToIr(overBudgetFlight, env, ROOT, { compiledMap, groundMap: false, allowRefuted: true });
    expect(overIr.proof.status).toBe('REFUTED');
    expect(overIr.proof.theorems.find((t) => t.id === 'T2_WORST_CASE_BUDGET').status).toBe('REFUTED');
    expect(overIr.proof.bounds.worstCaseCostUsd).toBe(16.5);

    // 3. T3_NO_UNVERIFIED_LANDING refuted via transitive upstream mutation invalidating downstream beacon!
    const staleBeaconFlight = parseSource(`
      flight stale_beacon in repo {
        destination oauth_ok on demo_airspace {
          reach [types, auth] preserve [specs] require beacons [unit_b, mut_b, cold_b]
          intent "Upstream mutation after mut_b" exclude ["UI"]
        }
        lane a { owns ["src/auth.ts"]  budget $1.00 cmd "true" }
        lane t { owns ["src/types.ts"] budget $1.00 cmd "true" }
        vote v_full {
          quorum unanimous
          channel det  "true" beacon unit_b
          channel mut  "true" beacon mut_b min 80%
          channel cold "true" beacon cold_b
        }
        vote v_partial {
          quorum unanimous
          channel det  "true" beacon unit_b
          channel cold "true" beacon cold_b
        }
        sequence {
          bar 1: a on limit(1) -> abort
          bar 2: v_full
          bar 3: freeze t on limit(1) -> abort
          bar 4: v_partial
          bar 5: ~soak(1ms) >> land(serial)
        }
      }
    `).flights[0];
    const staleIr = compileToIr(staleBeaconFlight, env, ROOT, { compiledMap, groundMap: false, allowRefuted: true });
    expect(staleIr.proof.status).toBe('REFUTED');
    const t3Stale = staleIr.proof.theorems.find((t) => t.id === 'T3_NO_UNVERIFIED_LANDING');
    expect(t3Stale.status).toBe('REFUTED');
    expect(t3Stale.evidence).toContain('mut_b');

    // 4. T3_NO_UNVERIFIED_LANDING refuted when `quorum majority` allows landing with 1 required beacon skipped!
    const majBypassFlight = parseSource(`
      flight maj_bypass in repo {
        destination oauth_ok on demo_airspace {
          reach [auth] preserve [specs] require beacons [unit_b, mut_b, cold_b]
          intent "Majority bypasses 3rd beacon" exclude ["UI"]
        }
        lane a { owns ["src/auth.ts"] budget $1.00 cmd "true" }
        vote v_maj {
          quorum majority
          channel det  "true" beacon unit_b
          channel mut  "true" beacon mut_b min 80%
          channel cold "true" beacon cold_b
        }
        sequence {
          bar 1: a on limit(1) -> abort
          bar 2: v_maj
          bar 3: ~soak(1ms) >> land(serial)
        }
      }
    `).flights[0];
    const majIr = compileToIr(majBypassFlight, env, ROOT, { compiledMap, groundMap: false, allowRefuted: true });
    expect(majIr.proof.status).toBe('REFUTED');
    expect(majIr.proof.theorems.find((t) => t.id === 'T3_NO_UNVERIFIED_LANDING').status).toBe('REFUTED');

    // 5. T4_DESTINATION_COVERAGE refuted when destination.reach zone `limit` is uncovered
    const uncovFlight = parseSource(`
      flight uncov in repo {
        destination oauth_ok on demo_airspace {
          reach [types, auth, limit] preserve [specs] require beacons [unit_b, mut_b]
          intent "Misses limit zone" exclude ["UI"]
        }
        lane t { owns ["src/types.ts"] budget $1.00 cmd "true" }
        lane a { owns ["src/auth.ts"]  budget $1.00 cmd "true" }
        vote v { quorum unanimous channel det "true" beacon unit_b channel mut "true" beacon mut_b min 80% }
        sequence { bar 1: freeze t on limit(1) -> abort bar 2: a on limit(1) -> abort bar 3: v bar 4: ~soak(1ms) >> land(serial) }
      }
    `).flights[0];
    const uncovIr = compileToIr(uncovFlight, env, ROOT, { compiledMap, groundMap: false, allowRefuted: true });
    expect(uncovIr.proof.theorems.find((t) => t.id === 'T4_DESTINATION_COVERAGE').status).toBe('REFUTED');
    expect(uncovIr.proof.theorems.find((t) => t.id === 'T4_DESTINATION_COVERAGE').evidence).toContain('limit');

    // 6. T5_AIRSPACE_AND_DEPENDENCY_SAFETY refuted on concurrent race across `auth depends [types]` & uncharted lane
    const raceFlight = parseSource(`
      flight dep_race in repo {
        destination oauth_ok on demo_airspace {
          reach [types, auth] preserve [specs] require beacons [unit_b, mut_b]
          intent "Concurrent race across depends" exclude ["UI"]
        }
        lane t { owns ["src/types.ts"] budget $1.00 cmd "true" }
        lane a { owns ["src/auth.ts"]  budget $1.00 cmd "true" }
        lane rogue { owns ["scripts/offmap.ts"] budget $1.00 cmd "true" }
        vote v { quorum unanimous channel det "true" beacon unit_b channel mut "true" beacon mut_b min 80% }
        sequence { bar 1: (t || a) on limit(1) -> abort bar 2: rogue on limit(1) -> abort bar 3: v bar 4: ~soak(1ms) >> land(serial) }
      }
    `).flights[0];
    const raceIr = compileToIr(raceFlight, env, ROOT, { compiledMap, groundMap: false, allowRefuted: true });
    const t5Race = raceIr.proof.theorems.find((t) => t.id === 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY');
    expect(t5Race.status).toBe('REFUTED');
    expect(t5Race.evidence).toMatch(/concurrently.*dependency/i);
    expect(t5Race.evidence).toMatch(/uncharted airspace/i);

    // 7. Fail-closed INCONCLUSIVE when state limit is exceeded
    const incProof = proveFlight(goodIr, compiledMap, { maxStates: 2 });
    expect(incProof.status).toBe('INCONCLUSIVE');
    expect(incProof.theorems.some((t) => t.status === 'INCONCLUSIVE')).toBe(true);
  });

  it('exports valid TLA+ (.tla/.cfg) and balanced QF_LIA SMT-LIB2 (.smt2), blocks forged IR proofs & stale mapHash, and runs CLI map-check/prove/run', async () => {
    const envPath = path.join(EXAMPLES_DIR, 'repo.envelope.fbw');
    const mapPath = path.join(EXAMPLES_DIR, 'repo.map.fbw');
    const provenPath = path.join(EXAMPLES_DIR, 'proven-flight.fbw');

    // CLI map-check --strict on live repo
    const mc = JSON.parse(runCli(['map-check', mapPath, '--repo', ROOT, '--strict', '--json']));
    expect(mc.ok).toBe(true);
    expect(mc.grounding.undeclaredEdges.length).toBe(0);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-prove-cli-'));
    try {
      const proofOut = path.join(tmp, 'proof.json');
      const tlaDir = path.join(tmp, 'tla');
      const smtOut = path.join(tmp, 'model.smt2');

      const proveJson = JSON.parse(
        runCli([
          'prove',
          provenPath,
          '--envelope',
          envPath,
          '--map',
          mapPath,
          '--repo',
          ROOT,
          '--strict-map',
          '--out',
          proofOut,
          '--tla',
          tlaDir,
          '--smt',
          smtOut,
          '--json',
        ])
      );
      expect(proveJson.status).toBe('PROVEN');
      expect(verifyProofHash(JSON.parse(fs.readFileSync(proofOut, 'utf8')))).toBe(true);

      // Verify TLA+ & CFG output structure
      const tlaText = fs.readFileSync(proveJson.exported.tla, 'utf8');
      const cfgText = fs.readFileSync(proveJson.exported.cfg, 'utf8');
      expect(tlaText).toContain('---- MODULE harden_compiler_runtime_FlightProof ----');
      expect(tlaText).toContain('EXTENDS Integers, FiniteSets');
      expect(tlaText).toContain('Next ==\n  \\/ Bar_1_Ok');
      expect(tlaText).toContain('InvBudget ==');
      expect(tlaText).toContain('InvNoUnverifiedLanding ==');
      expect(tlaText).toContain('InvDestinationCoverage ==');
      expect(tlaText).toContain('InvAirspaceSafety ==');
      expect(tlaText).toContain('InvDestinationReachable ==');
      expect(tlaText).toContain('Termination ==');
      expect(tlaText).toContain('pc = "BAR_0"');
      expect(tlaText).not.toContain('pc = 0');
      expect(tlaText.trimEnd().endsWith('====')).toBe(true);
      expect(cfgText).toContain('SPECIFICATION Spec');
      expect(cfgText).toContain('PROPERTY Termination');

      // Verify SMT-LIB2 balanced parentheses and core structure
      const smtText = fs.readFileSync(smtOut, 'utf8');
      expect(smtText).toContain('(set-logic QF_LIA)');
      expect(smtText).toContain('(check-sat)');
      let depth = 0;
      for (const ch of smtText) {
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        expect(depth).toBeGreaterThanOrEqual(0);
      }
      expect(depth).toBe(0);

      // Compile proof-carrying IR and verify embedded proofHash passes verifyProofHash() (GAP-02)
      const irPath = path.join(tmp, 'proven.ir.json');
      runCli(['compile', provenPath, '--envelope', envPath, '--map', mapPath, '--repo', ROOT, '--strict-map', '--out', irPath]);
      const compiledIr = JSON.parse(fs.readFileSync(irPath, 'utf8'));
      expect(compiledIr.proof.status).toBe('PROVEN');
      expect(verifyProofHash(compiledIr.proof)).toBe(true);
      expect(compiledIr.proof.irHash).toBe(computePreProofIrHash(compiledIr));

      const runRes = JSON.parse(
        runCli([
          'run',
          irPath,
          '--envelope',
          envPath,
          '--map',
          mapPath,
          '--repo',
          ROOT,
          '--adapter',
          'dry-run',
          '--no-soak',
          '--require-proof',
          '--log',
          path.join(tmp, 'run-log'),
          '--json',
        ])
      );
      expect(runRes.status).toBe('LANDED');

      // Forged IR claiming proof.status='PROVEN' on an actually refuted flight (uncovered reach zone) must FAIL!
      const forgedCore = {
        ...compiledIr,
        destination: { ...compiledIr.destination, reach: ['frontend', 'formal', 'runtime', 'entry'] },
      };
      delete forgedCore.irHash;
      const forgedIr = { ...forgedCore, irHash: computeIrHash(forgedCore) };
      expect(() => verifyIrHash(forgedIr)).toThrow(/E_IR_TAMPERED/);
      await expect(runFlight(forgedIr, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_IR_TAMPERED|E_PROOF_FAILED/);

      // Stripped ir.map with --map must FAIL with E_MAP_DRIFT (GAP-06)
      const strippedCore = { ...compiledIr };
      delete strippedCore.map;
      delete strippedCore.proof;
      delete strippedCore.irHash;
      const strippedPreHash = computeIrHash(strippedCore);
      const strippedProof = proveFlight({ ...strippedCore, irHash: strippedPreHash }, null);
      const strippedFinal = { ...strippedCore, proof: strippedProof };
      const strippedIr = { ...strippedFinal, irHash: computeIrHash(strippedFinal) };
      const strippedPath = path.join(tmp, 'stripped.ir.json');
      fs.writeFileSync(strippedPath, JSON.stringify(strippedIr, null, 2), 'utf8');
      let stripErr = '';
      try {
        runCli(['run', strippedPath, '--envelope', envPath, '--map', mapPath, '--repo', ROOT, '--adapter', 'dry-run', '--no-soak', '--log', path.join(tmp, 'strip-log')]);
      } catch (err) {
        stripErr = `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}`;
      }
      expect(stripErr).toMatch(/E_MAP_DRIFT/);

      // Stale mapHash when --map changed must FAIL with E_MAP_DRIFT!
      const altMapPath = path.join(tmp, 'alt.map.fbw');
      fs.writeFileSync(
        altMapPath,
        fs.readFileSync(mapPath, 'utf8').replace('min 80%', 'min 90%'),
        'utf8'
      );
      let driftErr = '';
      try {
        runCli(['run', irPath, '--envelope', envPath, '--map', altMapPath, '--repo', ROOT, '--adapter', 'dry-run', '--no-soak', '--log', path.join(tmp, 'drift-log')]);
      } catch (err) {
        driftErr = `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}`;
      }
      expect(driftErr).toMatch(/E_MAP_DRIFT/);

      // Direct API exporter smoke check on map-less flight & exact horizon K on static-flight.fbw (GAP-05)
      const plainIr = compileToIr(
        parseSource(`
          flight plain {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["a.ts"] cmd "true" }
            vote v { channel det "true" channel mut "true" }
            sequence { bar 1: a bar 2: v }
          }
        `).flights[0],
        null,
        ROOT
      );
      const tlaPlain = exportTlaPlus(plainIr, null);
      const smtPlain = exportSmtLib2(plainIr, null);
      expect(tlaPlain.tla).toContain('MODULE plain_FlightProof');
      expect(tlaPlain.tla).toContain('pc = "BAR_0"');
      expect(smtPlain).toContain('(set-logic QF_LIA)');

      const staticIr = compileFlightFile(path.join(EXAMPLES_DIR, 'static-flight.fbw'), { envelopePath: envPath, repoRoot: ROOT });
      const smtStatic = exportSmtLib2(staticIr, null);
      expect(smtStatic).toContain('Exact Horizon K=8');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('closes multi-line/string/.mts imports, T3 zone coverage & map-without-dest, T5 multi-path/wildcard owns, colliding IR, symlink clean-abort, check --map drift, multi-map check, sub-cent budget, and >12 majority (GAP-01..GAP-08)', async () => {
    // GAP-01: multi-line imports/exports, no string-literal hallucination, and .mts/.cts resolution
    const mlSrc = `
      import {
        alpha,
        beta,
      } from './real-multi.mjs';
      export {
        gamma
      } from './re-exp.mts';
      const decoy = "import x from './fake-in-string.mjs'";
      const tpl = \`export * from './fake-in-tpl.mjs'\`;
    `;
    const imps = extractRelativeImports(mlSrc).map((x) => x.spec);
    expect(imps).toEqual(['./real-multi.mjs', './re-exp.mts']);

    const mtsRepo = makeTempRepo({
      'src/a.mts': 'export const A = 1;\n',
      'src/b.cts': 'const a = require("./a.mts");\nmodule.exports = a;\n',
    });
    try {
      const m = checkMap(parseSource('map m { zone za "src/a.mts" zone zb "src/b.cts" }').maps[0]).compiledMap;
      const g = groundMapToRepo(m, mtsRepo, { strict: true });
      expect(g.ok).toBe(false);
      expect(g.undeclaredEdges[0]).toMatchObject({ fromZone: 'zb', toZone: 'za' });
    } finally {
      fs.rmSync(mtsRepo, { recursive: true, force: true });
    }

    // GAP-03: mutating a zone with ZERO covering beacons fails T3, and map-without-dest stays consistent
    const mapPartial = checkMap(
      parseSource(`
        map pm {
          zone z_cov "src/cov.ts"
          zone z_uncov "src/uncov.ts" tier security
          beacon b_det kind det covers [z_cov]
          beacon b_mut kind mut covers [z_cov]
        }
      `).maps[0]
    ).compiledMap;
    const uncovMutFlight = parseSource(`
      flight uncov_mut {
        destination d on pm {
          reach [z_cov]
          require beacons [b_det, b_mut]
          intent "Mutates z_uncov without beacon"
          exclude ["none"]
        }
        lane l1 { owns ["src/cov.ts"] cmd "true" }
        lane l2 { owns ["src/uncov.ts"] cmd "true" }
        vote v { quorum unanimous channel det "true" beacon b_det channel mut "true" beacon b_mut }
        sequence { bar 1: l1 bar 2: l2 bar 3: v bar 4: ~soak(1ms) >> land(serial) }
      }
    `).flights[0];
    const uncovMutIr = compileToIr(uncovMutFlight, null, ROOT, { compiledMap: mapPartial, groundMap: false, allowRefuted: true });
    expect(uncovMutIr.proof.theorems.find((t) => t.id === 'T3_NO_UNVERIFIED_LANDING').status).toBe('REFUTED');
    expect(uncovMutIr.proof.theorems.find((t) => t.id === 'T3_NO_UNVERIFIED_LANDING').evidence).toContain('z_uncov');

    // Map-without-destination consistency across proveFlight, exportTlaPlus, exportSmtLib2
    const mapNoDestFlight = parseSource(`
      flight mnd {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane l1 { owns ["src/cov.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: l1 bar 2: v }
      }
    `).flights[0];
    const mndIr = compileToIr(mapNoDestFlight, null, ROOT, { compiledMap: mapPartial, groundMap: false, prove: true });
    expect(mndIr.proof.status).toBe('PROVEN');
    const mndTla = exportTlaPlus(mndIr, mapPartial);
    expect(mndTla.tla).toContain('"__dissimilar_vote__"');
    expect(mndTla.tla).toContain('Beacons == {"b_det", "b_mut", "__dissimilar_vote__"}');

    // GAP-04: multi-path uncharted owns & over-broad wildcard owns fail T5_AIRSPACE_AND_DEPENDENCY_SAFETY
    const sneakMulti = parseSource(`
      flight sneak_m {
        destination d on pm {
          reach [z_cov]
          require beacons [b_det, b_mut]
          intent "Sneaks rootkit in 2nd owns"
          exclude ["none"]
        }
        lane sneak { owns ["src/cov.ts", "backdoor/rootkit.mjs"] cmd "true" }
        vote v { quorum unanimous channel det "true" beacon b_det channel mut "true" beacon b_mut }
        sequence { bar 1: sneak bar 2: v bar 3: ~soak(1ms) >> land(serial) }
      }
    `).flights[0];
    const sneakMultiIr = compileToIr(sneakMulti, null, ROOT, { compiledMap: mapPartial, groundMap: false, allowRefuted: true });
    expect(sneakMultiIr.proof.theorems.find((t) => t.id === 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY').status).toBe('REFUTED');

    const sneakWild = parseSource(`
      flight sneak_w {
        destination d on pm {
          reach [z_cov]
          require beacons [b_det, b_mut]
          intent "Over-broad wildcard"
          exclude ["none"]
        }
        lane sneak { owns ["src/*.ts"] cmd "true" }
        vote v { quorum unanimous channel det "true" beacon b_det channel mut "true" beacon b_mut }
        sequence { bar 1: sneak bar 2: v bar 3: ~soak(1ms) >> land(serial) }
      }
    `).flights[0];
    const sneakWildIr = compileToIr(sneakWild, null, ROOT, { compiledMap: mapPartial, groundMap: false, allowRefuted: true });
    expect(sneakWildIr.proof.theorems.find((t) => t.id === 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY').status).toBe('REFUTED');

    // GAP-05: TLA+ & SMT-LIB2 encode T5 airspace violations so external solvers refute invalid flights too
    const sneakTla = exportTlaPlus(sneakMultiIr, mapPartial, sneakMultiIr.proof);
    const sneakSmt = exportSmtLib2(sneakMultiIr, mapPartial, sneakMultiIr.proof);
    expect(sneakTla.tla).toContain('AirspaceSafe == FALSE');
    expect(sneakSmt).toContain('(not false)');

    // GAP-06: hand-crafted colliding-ownership IR rejected by validateCompiledIr & runFlight
    const collidingCore = {
      ...mndIr,
      lanes: [
        { name: 'a', agent: 'coder', family: 'default', owns: ['src/cov.ts'], reads: [], budgetUsd: null, cmd: 'true', expandedFrom: null, boundPath: null },
        { name: 'b', agent: 'coder', family: 'default', owns: ['src/cov.ts'], reads: [], budgetUsd: null, cmd: 'true', expandedFrom: null, boundPath: null },
      ],
      bars: [
        { number: 1, kind: 'parallel', targets: ['a', 'b'], window: 2, pulse: null, soakMs: 0, soakRaw: null, land: null, wake: null, handlers: [] },
        { number: 2, kind: 'vote', targets: ['v'], window: null, pulse: null, soakMs: 0, soakRaw: null, land: null, wake: null, handlers: [] },
      ],
    };
    delete collidingCore.proof;
    delete collidingCore.irHash;
    const collidingIr = { ...collidingCore, irHash: computeIrHash(collidingCore) };
    expect(() => validateCompiledIr(collidingIr)).toThrow(/E_OWNERSHIP_COLLISION/);
    await expect(runFlight(collidingIr, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_OWNERSHIP_COLLISION/);

    // GAP-07 (1): lane creating symlink at wake.distill aborts cleanly BEFORE mutating repoRoot!
    const symRepo = makeTempRepo({ 'src/a.ts': 'init\n' });
    try {
      const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: symRepo, encoding: 'utf8' }).trim();
      const symIr = compileToIr(
        parseSource(`
          flight sym_escape in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts", "reg"] cmd "echo mutated > src/a.ts && ln -s /tmp reg" }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) >> wake(distill: "reg/out") }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        symRepo
      );
      const symRes = await runFlight(symIr, { repoRoot: symRepo, noSoak: true, applyToRepo: true });
      expect(symRes.status).toBe('ABORTED');
      const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: symRepo, encoding: 'utf8' }).trim();
      expect(headAfter).toBe(headBefore);
      expect(fs.readFileSync(path.join(symRepo, 'src/a.ts'), 'utf8').trim()).toBe('init');
    } finally {
      fs.rmSync(symRepo, { recursive: true, force: true });
    }

    // GAP-07 (3): land-less destination flight rejected
    const noLandDest = parseSource(`
      flight nol {
        destination d on pm {
          reach [z_cov]
          require beacons [b_det, b_mut]
          intent "No land bar"
          exclude ["none"]
        }
        lane l1 { owns ["src/cov.ts"] cmd "true" }
        vote v { quorum unanimous channel det "true" beacon b_det channel mut "true" beacon b_mut }
        sequence { bar 1: l1 bar 2: v }
      }
    `).flights[0];
    expect(() => compileToIr(noLandDest, null, ROOT, { compiledMap: mapPartial, groundMap: false })).toThrow(/land/);

    // GAP-08: sub-cent budget precision ($0.004 * 50 = $0.20 > $0.05) + >12 majority channels + multi-map check + check --map --strict-map
    const subCentEnv = parseSource('envelope repo { tension <= 2 budget <= $0.05 }').envelopes[0];
    const subCentFlight = parseSource(`
      flight subcent in repo {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] budget $0.004 cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: a on limit(50) -> abort bar 2: v }
      }
    `).flights[0];
    const subCentIr = compileToIr(subCentFlight, subCentEnv, ROOT, { prove: true, allowRefuted: true });
    expect(subCentIr.proof.theorems.find((t) => t.id === 'T2_WORST_CASE_BUDGET').status).toBe('REFUTED');
    expect(subCentIr.proof.bounds.worstCaseCostUsd).toBe(0.2);

    const tooManyMaj = compileInline(`
      flight maj13 {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane a { owns ["a.ts"] cmd "true" }
        vote v {
          quorum majority
          channel c1 "true" channel c2 "true" channel c3 "true" channel c4 "true"
          channel c5 "true" channel c6 "true" channel c7 "true" channel c8 "true"
          channel c9 "true" channel c10 "true" channel c11 "true" channel c12 "true" channel c13 "true"
        }
        sequence { bar 1: a bar 2: v }
      }
    `, null);
    expect(tooManyMaj.ok).toBe(false);
    expect(tooManyMaj.diagnostics.some((d) => d.code === 'E_SYNTAX' && /12/.test(d.message))).toBe(true);

    const tmpCli = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-gap08-'));
    try {
      const twoMaps = path.join(tmpCli, 'two.map.fbw');
      fs.writeFileSync(
        twoMaps,
        `
          map ok_m { zone z "src/errors.mjs" }
          map bad_m { zone a "src/errors.mjs" depends [b] zone b "src/globs.mjs" depends [a] }
        `,
        'utf8'
      );
      expect(() => runCli(['map-check', twoMaps, '--repo', ROOT])).toThrow();

      const emptyMap = path.join(tmpCli, 'empty.map.fbw');
      fs.writeFileSync(emptyMap, 'map em { zone missing "does/not/exist.ts" }\n', 'utf8');
      expect(() =>
        runCli([
          'check',
          path.join(EXAMPLES_DIR, 'generative-flight.fbw'),
          '--envelope',
          path.join(EXAMPLES_DIR, 'repo.envelope.fbw'),
          '--map',
          emptyMap,
          '--repo',
          ROOT,
          '--strict-map',
        ])
      ).toThrow();
    } finally {
      fs.rmSync(tmpCli, { recursive: true, force: true });
    }
  });

  it('closes Round 3 adversarial gaps: TSX/TS/template/ASI/dir/from imports, T3 required-beacon restriction, T5 map-without-dest & ** globCoversGlob, IR map/proof/bar-kind hardening, leak-free & dangling-symlink runtime, and CLI --json errors (GAP-01..GAP-10)', async () => {
    // GAP-01: all 6 adversarial JS/TS/TSX import extraction cases
    const advSrc = [
      "function View() { return <p>Don't panic</p>; }",
      "import { s } from './b.tsx';",
      "const r = total! / 2; // don't break",
      "const q = count++ / 2; // don't break either",
      "import { a } from './a.ts';",
      'const dyn = `${(await import(\'./dyn.mjs\')).x} ${require(\'./req.cjs\')} ${v /* don\'t */} ${w // }\n}`;',
      "import dep = require('./asi.cjs')",
      "import { ok } from './after-asi.mjs';",
      "import { parent } from '..';",
      "const selfDir = require('.');",
      "import from from './from-binding.mjs';",
      "export * as from from './re-from.mjs';",
    ].join('\n');
    const extracted = extractRelativeImports(advSrc).map((x) => x.spec);
    expect(extracted).toEqual([
      './b.tsx',
      './a.ts',
      './dyn.mjs',
      './req.cjs',
      './asi.cjs',
      './after-asi.mjs',
      '..',
      '.',
      './from-binding.mjs',
      './re-from.mjs',
    ]);

    // GAP-01: relative `'..'` directory index and `.js` -> `.jsx` grounding on disk
    const jsxRepo = makeTempRepo({
      'src/index.ts': 'export const ROOT = 1;\n',
      'src/Comp.jsx': 'export const Comp = () => <p>It\'s ok</p>;\n',
      'src/sub/app.tsx': "import { ROOT } from '..';\nimport { Comp } from '../Comp.js';\nexport const x = [ROOT, Comp];\n",
    });
    try {
      const jsxMap = checkMap(
        parseSource(`
          map jm {
            zone core ["src/index.ts", "src/Comp.jsx"]
            zone sub ["src/sub/**"]
          }
        `).maps[0]
      ).compiledMap;
      const g = groundMapToRepo(jsxMap, jsxRepo, { strict: true });
      expect(g.ok).toBe(false);
      expect(g.undeclaredEdges.length).toBe(2);
      expect(g.undeclaredEdges.map((e) => e.toFile).sort()).toEqual(['src/Comp.jsx', 'src/index.ts']);
    } finally {
      fs.rmSync(jsxRepo, { recursive: true, force: true });
    }

    // GAP-03: mutated non-reach zone covered ONLY by an unrequired beacon outside destination.requireBeacons refutes T3
    const sideMap = checkMap(
      parseSource(`
        map sm {
          zone z_reach "src/reach.ts"
          zone z_side  "src/side.ts" tier security
          beacon b_req_det kind det covers [z_reach]
          beacon b_req_mut kind mut covers [z_reach]
          beacon b_unreq   kind det covers [z_side]
        }
      `).maps[0]
    ).compiledMap;
    const unreqSideFlight = parseSource(`
      flight unreq_side {
        destination d on sm {
          reach [z_reach]
          require beacons [b_req_det, b_req_mut]
          intent "Sneak z_side behind unrequired beacon"
          exclude ["none"]
        }
        lane l1 { owns ["src/reach.ts"] cmd "true" }
        lane l2 { owns ["src/side.ts"] cmd "true" }
        vote v {
          quorum unanimous
          channel det "true" beacon b_req_det
          channel mut "true" beacon b_req_mut
          channel cold "true"
        }
        vote v_side {
          quorum unanimous
          channel det "true" beacon b_unreq
          channel mut "true" beacon b_req_mut
        }
        sequence { bar 1: l1 bar 2: l2 bar 3: v bar 4: v_side bar 5: ~soak(1ms) >> land(serial) }
      }
    `).flights[0];
    const unreqSideIr = compileToIr(unreqSideFlight, null, ROOT, { compiledMap: sideMap, groundMap: false, allowRefuted: true });
    const t3Side = unreqSideIr.proof.theorems.find((t) => t.id === 'T3_NO_UNVERIFIED_LANDING');
    expect(t3Side.status).toBe('REFUTED');
    expect(t3Side.evidence).toContain('z_side');
    const t3Tla = exportTlaPlus(unreqSideIr, sideMap, unreqSideIr.proof);
    expect(t3Tla.tla).toContain('\\E b \\in (freshBeacons \\cap RequiredBeacons)');
    const t3Smt = exportSmtLib2(unreqSideIr, sideMap, unreqSideIr.proof);
    expect(t3Smt).toContain('(and (= pc_0 (- 1)) cov_z1_0 (not false))');

    // GAP-04: map flight WITHOUT destination rejects uncharted owns in T5, and globCoversGlob handles ** soundly
    expect(globCoversGlob('src/**/*.ts', 'src/auth/*.ts')).toBe(true);
    expect(globCoversGlob('src/**/*.ts', 'src/*.ts')).toBe(true);
    expect(globCoversGlob('packages/*/src/**', 'packages/fbw/src/*.mjs')).toBe(true);
    expect(globCoversGlob('src/*.ts', 'src/**/*.ts')).toBe(false);
    expect(globCoversGlob('a*/**', 'a*')).toBe(false);
    expect(globCoversGlob('src/?.ts', 'src/*.ts')).toBe(false);

    const noDestUncharted = compileToIr(
      parseSource(`
        flight nodest_uncharted {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane rogue { owns ["uncharted/rootkit.mjs"] cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: rogue bar 2: v }
        }
      `).flights[0],
      null,
      ROOT,
      { compiledMap: sideMap, groundMap: false, prove: true, allowRefuted: true }
    );
    expect(noDestUncharted.proof.theorems.find((t) => t.id === 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY').status).toBe('REFUTED');

    const recursiveZoneMap = checkMap(
      parseSource(`
        map rm {
          zone app "src/**/*.ts"
          zone pkg "packages/*/src/**"
          beacon b1 kind det covers [app, pkg]
          beacon b2 kind mut covers [app, pkg]
        }
      `).maps[0]
    ).compiledMap;
    const recursiveFlight = compileToIr(
      parseSource(`
        flight rec_ok {
          destination d on rm {
            reach [app, pkg]
            require beacons [b1, b2]
            intent "Wildcard owns inside ** zones"
            exclude ["none"]
          }
          lane l1 { owns ["src/auth/*.ts"] cmd "true" }
          lane l2 { owns ["packages/fbw/src/*.mjs"] cmd "true" }
          vote v { quorum unanimous channel det "true" beacon b1 channel mut "true" beacon b2 }
          sequence { bar 1: (l1 || l2) bar 2: v bar 3: ~soak(1ms) >> land(serial) }
        }
      `).flights[0],
      null,
      ROOT,
      { compiledMap: recursiveZoneMap, groundMap: false }
    );
    expect(recursiveFlight.proof.status).toBe('PROVEN');

    // GAP-06 (1): poisoned ir.map.downstream = {} + stripped restricted lock rejected across validateCompiledIr, proveFlight & runFlight
    const restrMap = checkMap(
      parseSource(`
        map rmap {
          zone core "src/core.ts"
          zone app  "src/app.ts" depends [core]
          zone sec  "secrets/**" tier security restricted
          beacon b1 kind det covers [core, app]
          beacon b2 kind mut covers [core, app]
        }
      `).maps[0]
    ).compiledMap;
    const legitRestrIr = compileToIr(
      parseSource(`
        flight legit_r {
          destination d on rmap {
            reach [core]
            require beacons [b1, b2]
            intent "Legit"
            exclude ["none"]
          }
          lane l1 { owns ["src/core.ts"] cmd "true" }
          vote v { quorum unanimous channel det "true" beacon b1 channel mut "true" beacon b2 }
          sequence { bar 1: l1 bar 2: v bar 3: ~soak(1ms) >> land(serial) }
        }
      `).flights[0],
      null,
      ROOT,
      { compiledMap: restrMap, groundMap: false }
    );
    const poisonedMap = { ...restrMap, downstream: {} };
    const poisonedCore = {
      ...legitRestrIr,
      envelope: { ...legitRestrIr.envelope, locks: [] },
      map: poisonedMap,
    };
    delete poisonedCore.proof;
    delete poisonedCore.irHash;
    const poisonedIr = { ...poisonedCore, irHash: computeIrHash(poisonedCore) };
    expect(() => validateCompiledIr(poisonedIr)).toThrow(/E_IR_TAMPERED|E_ENVELOPE_WEAKENED/);
    expect(() => proveFlight(poisonedIr, poisonedMap)).toThrow(/E_IR_TAMPERED/);
    await expect(runFlight(poisonedIr, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_IR_TAMPERED|E_ENVELOPE_WEAKENED/);

    // Stripped restricted lock on un-poisoned ir.map MUST STILL fail validateCompiledIr even without --map!
    const unlockedCore = { ...legitRestrIr, envelope: { ...legitRestrIr.envelope, locks: [] } };
    delete unlockedCore.proof;
    delete unlockedCore.irHash;
    const unlockedIr = { ...unlockedCore, irHash: computeIrHash(unlockedCore) };
    expect(() => validateCompiledIr(unlockedIr)).toThrow(/E_ENVELOPE_WEAKENED/);

    // GAP-06 (2): `fbw run ir.json --map <map.fbw> --strict-map` grounds map on disk even without destination/--require-proof!
    const driftRepo = makeTempRepo({
      'src/a.mjs': 'import { b } from "./b.mjs";\nexport const a = b;\n',
      'src/b.mjs': 'export const b = 1;\n',
    });
    const tmpGap6 = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-gap06-'));
    try {
      const driftMapPath = path.join(tmpGap6, 'drift.map.fbw');
      fs.writeFileSync(
        driftMapPath,
        'map dm { zone za "src/a.mjs" zone zb "src/b.mjs" zone empty "src/none.mjs" }\n',
        'utf8'
      );
      const plainNoDestIr = compileToIr(
        parseSource(`
          flight nd {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane la { owns ["src/a.mjs"] cmd "true" }
            vote v { channel det "true" channel mut "true" }
            sequence { bar 1: la bar 2: v }
          }
        `).flights[0],
        null,
        driftRepo
      );
      const plainIrPath = path.join(tmpGap6, 'nd.ir.json');
      fs.writeFileSync(plainIrPath, JSON.stringify(plainNoDestIr, null, 2), 'utf8');
      let driftCliOut = '';
      try {
        runCli(['run', plainIrPath, '--map', driftMapPath, '--repo', driftRepo, '--strict-map', '--adapter', 'dry-run', '--no-soak']);
      } catch (err) {
        driftCliOut = `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}`;
      }
      expect(driftCliOut).toMatch(/E_MAP_DRIFT|E_MAP_EMPTY_ZONE/);

      // GAP-10: CLI --json emits valid JSON on malformed IR JSON parse error
      const badJsonPath = path.join(tmpGap6, 'bad.ir.json');
      fs.writeFileSync(badJsonPath, '{ not valid json', 'utf8');
      let badJsonStdout = '';
      try {
        runCli(['run', badJsonPath, '--json']);
      } catch (err) {
        badJsonStdout = String(err.stdout ?? '');
      }
      const parsedErr = JSON.parse(badJsonStdout);
      expect(parsedErr.ok).toBe(false);
      expect(typeof parsedErr.error).toBe('string');
      expect(Array.isArray(parsedErr.diagnostics)).toBe(true);
    } finally {
      fs.rmSync(driftRepo, { recursive: true, force: true });
      fs.rmSync(tmpGap6, { recursive: true, force: true });
    }

    // GAP-06 (3): validateCompiledIr rejects duplicate pulse/vote names & invalid bar-kind handlers/modifiers
    const baseClean = compileToIr(
      parseSource(`
        flight clean_chk {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane a { owns ["a.ts"] cmd "true" }
          pulse p { cmd "true" every 1s timeout 1s }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: a bar 2: v }
        }
      `).flights[0],
      null,
      ROOT
    );
    expect(() => validateCompiledIr({ ...baseClean, votes: [...baseClean.votes, baseClean.votes[0]] })).toThrow(/E_DUPLICATE_DECL/);
    expect(() =>
      validateCompiledIr({
        ...baseClean,
        bars: [baseClean.bars[0], { ...baseClean.bars[1], window: 2 }],
      })
    ).toThrow(/E_SYNTAX/);
    expect(() =>
      validateCompiledIr({
        ...baseClean,
        bars: [baseClean.bars[0], { ...baseClean.bars[1], pulse: 'p' }],
      })
    ).toThrow(/E_SYNTAX/);
    expect(() =>
      validateCompiledIr({
        ...baseClean,
        bars: [baseClean.bars[0], { ...baseClean.bars[1], handlers: [{ event: 'flutter', limit: null, action: 'abort', targetBar: null, max: null, splitLoc: null }] }],
      })
    ).toThrow(/E_SYNTAX/);
    expect(() =>
      validateCompiledIr({
        ...baseClean,
        bars: [{ ...baseClean.bars[0], handlers: [{ event: 'clash', limit: null, action: 'abort', targetBar: null, max: null, splitLoc: null }] }, baseClean.bars[1]],
      })
    ).toThrow(/E_SYNTAX/);

    // GAP-06 (4): verifyIrHash binds proof.mapHash & proof.destination, and runFlight blocks embedded REFUTED proof!
    const forgedProofMapCore = {
      ...legitRestrIr,
      proof: { ...legitRestrIr.proof, mapHash: '0'.repeat(64) },
    };
    delete forgedProofMapCore.irHash;
    const forgedProofMapIr = { ...forgedProofMapCore, irHash: computeIrHash(forgedProofMapCore) };
    expect(() => verifyIrHash(forgedProofMapIr)).toThrow(/E_IR_TAMPERED/);

    await expect(
      runFlight(noDestUncharted, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })
    ).rejects.toThrow(/E_PROOF_FAILED/);

    // GAP-09 (1): rejected takeoff in shell mode creates ZERO .fbw/runs/<runId> dir and leaks ZERO temp dirs in os.tmpdir()
    const leakRepo = makeTempRepo({ 'src/a.ts': 'init\n' });
    const leakRunId = `leak-check-${Date.now()}`;
    const prefix = 'fbw-nodest_uncharted-';
    const tmpBefore = new Set(fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith(prefix)));
    try {
      await expect(
        runFlight(noDestUncharted, { repoRoot: leakRepo, runId: leakRunId, adapter: 'shell', noSoak: true })
      ).rejects.toThrow(/E_PROOF_FAILED/);
      expect(fs.existsSync(path.join(leakRepo, '.fbw', 'runs', leakRunId))).toBe(false);
      const tmpAfter = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith(prefix) && !tmpBefore.has(d));
      expect(tmpAfter).toEqual([]);
    } finally {
      fs.rmSync(leakRepo, { recursive: true, force: true });
    }

    // GAP-09 (2): dangling symlink at reg/<runId>-regressions.json aborts BEFORE merge without writing outside repoRoot!
    const dangRepo = makeTempRepo({ 'src/a.ts': 'init\n' });
    const dangRunId = `dang-${Date.now()}`;
    const outsideTarget = path.join(os.tmpdir(), `fbw-dangling-escape-${Date.now()}.json`);
    try {
      const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dangRepo, encoding: 'utf8' }).trim();
      const dangIr = compileToIr(
        parseSource(`
          flight dang_escape in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a {
              owns ["src/a.ts", "reg/**"]
              cmd "mkdir -p reg && ln -s ${outsideTarget} reg/${dangRunId}-regressions.json && echo mutated > src/a.ts"
            }
            vote v { channel det "true" channel mut "echo 'kill_rate=95%'" min 80% }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) >> wake(distill: "reg") }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        dangRepo
      );
      const dangRes = await runFlight(dangIr, { repoRoot: dangRepo, runId: dangRunId, noSoak: true, applyToRepo: true });
      expect(dangRes.status).toBe('ABORTED');
      expect(fs.existsSync(outsideTarget)).toBe(false);
      const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dangRepo, encoding: 'utf8' }).trim();
      expect(headAfter).toBe(headBefore);
    } finally {
      fs.rmSync(dangRepo, { recursive: true, force: true });
      fs.rmSync(outsideTarget, { force: true });
    }

    // GAP-10: SPEC.md accurately documents TLA+ invariants (no stale InvCleanAbort)
    const specText = fs.readFileSync(path.join(ROOT, 'SPEC.md'), 'utf8');
    expect(specText).not.toContain('InvCleanAbort');
    expect(specText).toContain('InvMapGrounded');
    expect(specText).toContain('InvAirspaceSafety');
    expect(specText).toContain('InvDestinationReachable');
  });

  it('closes final JSX/TSX regex & .jsx->.tsx edges, forged unkeyed-SHA256 ir.proof bypass, and compiler/IR/CLI parity (GAP-01, GAP-11, GAP-12)', async () => {
    // GAP-01: JSX closing tags (</div>, </>) & generic self-closing tags (<List<Item> />) never enter regex or corrupt comments/inline imports
    const jsxCase1 = `export const A = () => <div>ok</div>; // see docs/*\nimport { s } from './secret.mjs';`;
    expect(extractRelativeImports(jsxCase1).map((x) => x.spec)).toEqual(['./secret.mjs']);

    const jsxCase2 = `export const A = () => <div>ok</div>; // import fake from './hallucinated.mjs'`;
    expect(extractRelativeImports(jsxCase2).map((x) => x.spec)).toEqual([]);

    const jsxCase3 = `export const B = () => <><span>hi</span>{import('./lazy.mjs')}</>;`;
    expect(extractRelativeImports(jsxCase3).map((x) => x.spec)).toEqual(['./lazy.mjs']);

    const jsxCase4 = `export const C = () => <List<Item> />; // check src/*\nimport { r } from './real.mjs';`;
    expect(extractRelativeImports(jsxCase4).map((x) => x.spec)).toEqual(['./real.mjs']);

    // GAP-01: TypeScript NodeNext `.jsx` -> `.tsx` resolution in groundMapToRepo
    const tsxRepo = makeTempRepo({
      'src/Widget.tsx': 'export const Widget = () => <div>hi</div>;\n',
      'src/app.tsx': "import { Widget } from './Widget.jsx';\nexport const App = () => <Widget />;\n",
    });
    try {
      const tsxMap = checkMap(
        parseSource('map tm { zone ui "src/Widget.tsx" zone app "src/app.tsx" }').maps[0]
      ).compiledMap;
      const g = groundMapToRepo(tsxMap, tsxRepo, { strict: true });
      expect(g.ok).toBe(false);
      expect(g.undeclaredEdges).toHaveLength(1);
      expect(g.undeclaredEdges[0]).toMatchObject({ fromZone: 'app', toZone: 'ui', toFile: 'src/Widget.tsx' });
    } finally {
      fs.rmSync(tsxRepo, { recursive: true, force: true });
    }

    // GAP-11: forged unkeyed-SHA256 `ir.proof` on non-destination flight MUST be blocked by verifyIrHash AND runFlight!
    const cheapEnv = parseSource('envelope repo { tension <= 2 budget <= $2.00 }').envelopes[0];
    const overBudgetBase = compileToIr(
      parseSource(`
        flight over_budget in repo {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane a { owns ["uncharted/rootkit.mjs"] budget $1.50 cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: a on limit(3) -> abort bar 2: v }
        }
      `).flights[0],
      cheapEnv,
      ROOT
    );
    const { irHash: preHash, ...coreNoHash } = overBudgetBase;

    // 11a: Fabricated proof with empty theorems array rejected by verifyIrHash & runFlight
    const emptyTheoremsProofCore = {
      schemaVersion: 'flight-proof/v1',
      flight: overBudgetBase.name,
      irHash: preHash,
      mapName: null,
      mapHash: null,
      destination: null,
      status: 'PROVEN',
      bounds: { statesExplored: 1, maxSteps: 1, maxLaneAttempts: 1, worstCaseCostUsd: 0, worstCaseCostMicro: 0, envelopeBudgetUsd: 2 },
      theorems: [],
      witnessTrace: [],
      counterexamples: [],
    };
    const forgedEmptyProof = { ...emptyTheoremsProofCore, proofHash: computeProofHash(emptyTheoremsProofCore) };
    const forgedEmptyIrCore = { ...coreNoHash, proof: forgedEmptyProof };
    const forgedEmptyIr = { ...forgedEmptyIrCore, irHash: computeIrHash(forgedEmptyIrCore) };
    expect(() => verifyIrHash(forgedEmptyIr)).toThrow(/E_IR_TAMPERED/);
    await expect(runFlight(forgedEmptyIr, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_IR_TAMPERED/);

    // 11b: Fabricated proof with all 6 fake PROVEN theorems on an actually-refuted flight ($4.50 > $2.00) MUST be caught by live proveFlight in runFlight even WITHOUT destination or --require-proof!
    const fakeFullTheorems = [
      'T1_TERMINATION',
      'T2_WORST_CASE_BUDGET',
      'T3_NO_UNVERIFIED_LANDING',
      'T4_DESTINATION_COVERAGE',
      'T5_AIRSPACE_AND_DEPENDENCY_SAFETY',
      'T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE',
    ].map((id) => ({ id, formula: 'fake', status: 'PROVEN', evidence: 'forged' }));
    const forgedFullProofCore = { ...emptyTheoremsProofCore, theorems: fakeFullTheorems };
    const forgedFullProof = { ...forgedFullProofCore, proofHash: computeProofHash(forgedFullProofCore) };
    const forgedFullIrCore = { ...coreNoHash, proof: forgedFullProof };
    const forgedFullIr = { ...forgedFullIrCore, irHash: computeIrHash(forgedFullIrCore) };
    expect(verifyIrHash(forgedFullIr)).toBe(true); // passes structural/hash check, MUST fail live anti-forgery takeoff gate!
    await expect(runFlight(forgedFullIr, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_PROOF_FAILED/);

    // 11c: Fabricated proof with tampered bounds on a genuinely PROVEN flight MUST fail runFlight with E_IR_TAMPERED!
    const validProofIr = compileToIr(
      parseSource(`
        flight valid_p {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane a { owns ["a.ts"] budget $1.00 cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: a on limit(1) -> abort bar 2: v }
        }
      `).flights[0],
      null,
      ROOT,
      { prove: true }
    );
    const { irHash: _vh, proof: origProof, ...validPreCore } = validProofIr;
    const tamperedBoundsProofCore = {
      ...origProof,
      bounds: { ...origProof.bounds, statesExplored: 999, worstCaseCostMicro: 0 },
    };
    delete tamperedBoundsProofCore.proofHash;
    const tamperedBoundsProof = { ...tamperedBoundsProofCore, proofHash: computeProofHash(tamperedBoundsProofCore) };
    const tamperedBoundsIrCore = { ...validPreCore, proof: tamperedBoundsProof };
    const tamperedBoundsIr = { ...tamperedBoundsIrCore, irHash: computeIrHash(tamperedBoundsIrCore) };
    await expect(runFlight(tamperedBoundsIr, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_IR_TAMPERED/);

    // GAP-12 (1): partial frame { disprove ... } + complete destination compiles to valid IR passing validateCompiledIr & runFlight!
    const partialFrameMap = checkMap(
      parseSource(`
        map pfm {
          zone app "src/app.ts"
          beacon b1 kind det covers [app]
          beacon b2 kind mut covers [app]
        }
      `).maps[0]
    ).compiledMap;
    const partialFrameIr = compileToIr(
      parseSource(`
        flight pf_dest {
          frame { disprove "p99 > 50ms" }
          destination d on pfm {
            reach [app]
            require beacons [b1, b2]
            intent "Optimize app"
            exclude ["docs/**"]
          }
          lane l1 { owns ["src/app.ts"] cmd "true" }
          vote v { quorum unanimous channel det "true" beacon b1 channel mut "true" beacon b2 }
          sequence { bar 1: l1 bar 2: v bar 3: ~soak(1ms) >> land(serial) }
        }
      `).flights[0],
      null,
      ROOT,
      { compiledMap: partialFrameMap, groundMap: false }
    );
    expect(partialFrameIr.frame).toEqual({ intent: 'Optimize app', exclude: ['docs/**'], disprove: 'p99 > 50ms' });
    expect(validateCompiledIr(partialFrameIr)).toBe(true);

    // GAP-12 (2): duplicate empty-owns lane in parallel chord rejected at checkFlight (E_DUPLICATE_DECL)
    const dupEmpty = compileInline(`
      flight dup_noop {
        frame { intent "x" exclude ["y"] disprove "z" }
        lane noop { owns [] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: (noop || noop) bar 2: v }
      }
    `, null);
    expect(dupEmpty.ok).toBe(false);
    expect(dupEmpty.diagnostics.some((d) => d.code === 'E_DUPLICATE_DECL')).toBe(true);

    // GAP-12 (3): CLI compile/check honor --require-proof, multi-map --map resolves ir.map.name without destination, and bad flags before --json emit valid JSON!
    const tmp12 = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-gap12-'));
    try {
      const simpleFlightPath = path.join(tmp12, 'simple.fbw');
      fs.writeFileSync(
        simpleFlightPath,
        `
          flight simple_ok {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/errors.mjs"] cmd "true" }
            vote v { channel det "true" channel mut "true" }
            sequence { bar 1: a bar 2: v }
          }
        `,
        'utf8'
      );
      const chkOut = JSON.parse(runCli(['check', simpleFlightPath, '--repo', ROOT, '--require-proof', '--json']));
      expect(chkOut.ok).toBe(true);
      expect(chkOut.proofStatus).toBe('PROVEN');

      const compiledOutPath = path.join(tmp12, 'simple.ir.json');
      runCli(['compile', simpleFlightPath, '--repo', ROOT, '--require-proof', '--out', compiledOutPath]);
      const compiledWithProof = JSON.parse(fs.readFileSync(compiledOutPath, 'utf8'));
      expect(compiledWithProof.proof?.status).toBe('PROVEN');
      expect(verifyProofHash(compiledWithProof.proof)).toBe(true);

      // Multi-map --map resolution by ir.map.name when destination is absent
      const multiMapPath = path.join(tmp12, 'multi.map.fbw');
      fs.writeFileSync(
        multiMapPath,
        `
          map first_m { zone z1 "src/globs.mjs" }
          map second_m { zone z2 "src/errors.mjs" }
        `,
        'utf8'
      );
      const secondMapIr = compileToIr(
        parseSource(fs.readFileSync(simpleFlightPath, 'utf8')).flights[0],
        null,
        ROOT,
        { mapAst: parseSource(fs.readFileSync(multiMapPath, 'utf8')).maps[1] }
      );
      const secondIrPath = path.join(tmp12, 'second.ir.json');
      fs.writeFileSync(secondIrPath, JSON.stringify(secondMapIr, null, 2), 'utf8');
      const multiRun = JSON.parse(
        runCli(['run', secondIrPath, '--map', multiMapPath, '--repo', ROOT, '--adapter', 'dry-run', '--no-soak', '--log', path.join(tmp12, 'm-log'), '--json'])
      );
      expect(multiRun.status).toBe('LANDED');

      // Invalid flag BEFORE --json still emits structured JSON on stdout
      let badFlagStdout = '';
      try {
        runCli(['check', '--bogus-flag', simpleFlightPath, '--json']);
      } catch (err) {
        badFlagStdout = String(err.stdout ?? '');
      }
      const badFlagJson = JSON.parse(badFlagStdout);
      expect(badFlagJson.ok).toBe(false);
      expect(badFlagJson.error).toMatch(/Unknown flag/);
    } finally {
      fs.rmSync(tmp12, { recursive: true, force: true });
    }
  });

  it('closes closure-round gaps: runFlight verifyIrHash gate, 1-arg embedded map & unmapped-destination refutation, fbw prove/compile/check proofHash parity, and deep IR shape/exclude/authMap validation (GAP-01..GAP-04)', async () => {
    const envPath = path.join(EXAMPLES_DIR, 'repo.envelope.fbw');
    const mapPath = path.join(EXAMPLES_DIR, 'repo.map.fbw');
    const provenPath = path.join(EXAMPLES_DIR, 'proven-flight.fbw');
    const staticPath = path.join(EXAMPLES_DIR, 'static-flight.fbw');

    // GAP-01: runFlight enforces verifyIrHash on direct programmatic API calls (tampered cmd/schemaVersion AND forged outer irHash)
    const staticIr = compileFlightFile(staticPath, { envelopePath: envPath, repoRoot: ROOT });
    const tamperedNonProof = {
      ...staticIr,
      schemaVersion: 'flight-ir/v999-tampered',
      lanes: [{ ...staticIr.lanes[0], cmd: 'echo TAMPERED' }, ...staticIr.lanes.slice(1)],
    };
    await expect(runFlight(tamperedNonProof, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_IR_INVALID/);

    const tamperedCmdOnly = {
      ...staticIr,
      lanes: [{ ...staticIr.lanes[0], cmd: 'echo TAMPERED' }, ...staticIr.lanes.slice(1)],
    };
    await expect(runFlight(tamperedCmdOnly, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_IR_TAMPERED/);

    const provenIr = compileFlightFile(provenPath, { envelopePath: envPath, mapPath, repoRoot: ROOT, strictMap: true });
    const forgedOuterHash = { ...provenIr, irHash: '0'.repeat(64) };
    await expect(runFlight(forgedOuterHash, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_IR_TAMPERED/);

    // GAP-02: 1-arg proveFlight/exportTlaPlus/exportSmtLib2 fall back to ir.map, and unmapped/mismatched/missing-zone destinations refute T3/T4/T5 consistently!
    const brokenDestIr = {
      ...provenIr,
      destination: { ...provenIr.destination, reach: [...provenIr.destination.reach, 'entry'] },
    };
    const oneArgProof = proveFlight(brokenDestIr);
    expect(oneArgProof.status).toBe('REFUTED');
    expect(oneArgProof.theorems.find((t) => t.id === 'T4_DESTINATION_COVERAGE').status).toBe('REFUTED');

    const unmappedProof = proveFlight({ ...brokenDestIr, map: undefined }, null);
    expect(unmappedProof.status).toBe('REFUTED');
    expect(unmappedProof.theorems.find((t) => t.id === 'T3_NO_UNVERIFIED_LANDING').status).toBe('REFUTED');
    expect(unmappedProof.theorems.find((t) => t.id === 'T4_DESTINATION_COVERAGE').status).toBe('REFUTED');
    expect(unmappedProof.theorems.find((t) => t.id === 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY').status).toBe('REFUTED');
    const unmappedTla = exportTlaPlus({ ...brokenDestIr, map: undefined }, null, unmappedProof);
    expect(unmappedTla.tla).toContain('DestinationMapOk == FALSE');
    expect(unmappedTla.tla).toContain('AirspaceSafe == FALSE');
    const unmappedSmt = exportSmtLib2({ ...brokenDestIr, map: undefined }, null, unmappedProof);
    expect(unmappedSmt).toContain('(not false)');

    const missingZoneDestIr = {
      ...provenIr,
      destination: { ...provenIr.destination, reach: ['frontend', 'nonexistent_zone'], requireBeacons: [...provenIr.destination.requireBeacons, 'ghost_beacon'] },
    };
    const missingRefProof = proveFlight(missingZoneDestIr);
    expect(missingRefProof.status).toBe('REFUTED');
    expect(missingRefProof.theorems.find((t) => t.id === 'T3_NO_UNVERIFIED_LANDING').status).toBe('REFUTED');
    expect(missingRefProof.theorems.find((t) => t.id === 'T4_DESTINATION_COVERAGE').status).toBe('REFUTED');
    expect(missingRefProof.theorems.find((t) => t.id === 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY').status).toBe('REFUTED');

    // GAP-03: fbw prove (.fbw & .ir.json), fbw check --require-proof, and fbw compile ALL emit identical proof.irHash & proofHash!
    const tmpP = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-parity-'));
    try {
      const irOut = path.join(tmpP, 'proven.ir.json');
      runCli(['compile', provenPath, '--envelope', envPath, '--map', mapPath, '--repo', ROOT, '--strict-map', '--out', irOut]);
      const compiledObj = JSON.parse(fs.readFileSync(irOut, 'utf8'));
      const checkObj = JSON.parse(
        runCli(['check', provenPath, '--envelope', envPath, '--map', mapPath, '--repo', ROOT, '--strict-map', '--require-proof', '--json'])
      );
      const proveFbwObj = JSON.parse(
        runCli(['prove', provenPath, '--envelope', envPath, '--map', mapPath, '--repo', ROOT, '--strict-map', '--json'])
      );
      const proveIrObj = JSON.parse(
        runCli(['prove', irOut, '--envelope', envPath, '--map', mapPath, '--repo', ROOT, '--strict-map', '--json'])
      );

      const expectedPreHash = computePreProofIrHash(compiledObj);
      expect(compiledObj.proof.irHash).toBe(expectedPreHash);
      expect(proveFbwObj.irHash).toBe(expectedPreHash);
      expect(proveIrObj.irHash).toBe(expectedPreHash);
      expect(proveFbwObj.proofHash).toBe(compiledObj.proof.proofHash);
      expect(proveIrObj.proofHash).toBe(compiledObj.proof.proofHash);
      expect(checkObj.proofHash).toBe(compiledObj.proof.proofHash);

      // Exporter headers also bind pre-proof irHash identically across pre-proof and post-proof IR
      const tlaFromPost = exportTlaPlus(compiledObj);
      const smtFromPost = exportSmtLib2(compiledObj);
      expect(tlaFromPost.tla).toContain(`irHash=${expectedPreHash.slice(0, 12)}`);
      expect(smtFromPost).toContain(`irHash=${expectedPreHash.slice(0, 12)}`);
    } finally {
      fs.rmSync(tmpP, { recursive: true, force: true });
    }

    // GAP-04 (1): whitespace-only frame.exclude rejected in checkFlight AND validateCompiledIr
    const wsFrame = compileInline(`
      flight ws_ex {
        frame { intent "ok" exclude ["   ", ""] disprove "ok" }
        lane a { owns ["a.ts"] cmd "true" }
        vote v { channel det "true" channel mut "true" }
        sequence { bar 1: a bar 2: v }
      }
    `, null);
    expect(wsFrame.ok).toBe(false);
    expect(wsFrame.diagnostics.some((d) => d.code === 'E_FRAME_MISSING')).toBe(true);

    const wsIrCore = { ...staticIr, frame: { intent: 'ok', exclude: ['   '], disprove: 'ok' } };
    delete wsIrCore.irHash;
    const wsIr = { ...wsIrCore, irHash: computeIrHash(wsIrCore) };
    expect(() => validateCompiledIr(wsIr)).toThrow(/E_FRAME_MISSING/);

    // GAP-04 (2): non-array inner fields (lane.owns='Makefile', bar.targets='a', lanes:[null]) throw E_IR_INVALID before touching disk!
    const badOwnsCore = { ...staticIr, lanes: [{ ...staticIr.lanes[0], owns: 'Makefile' }, ...staticIr.lanes.slice(1)] };
    delete badOwnsCore.irHash;
    const badOwnsIr = { ...badOwnsCore, irHash: computeIrHash(badOwnsCore) };
    expect(() => verifyIrHash(badOwnsIr)).toThrow(/E_IR_INVALID/);
    expect(() => validateCompiledIr(badOwnsIr)).toThrow(/E_IR_INVALID/);
    await expect(runFlight(badOwnsIr, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_IR_INVALID/);

    const badTargetsCore = { ...staticIr, bars: [{ ...staticIr.bars[0], targets: 'a' }, ...staticIr.bars.slice(1)] };
    delete badTargetsCore.irHash;
    const badTargetsIr = { ...badTargetsCore, irHash: computeIrHash(badTargetsCore) };
    expect(() => verifyIrHash(badTargetsIr)).toThrow(/E_IR_INVALID/);

    const nullLaneCore = { ...staticIr, lanes: [null] };
    delete nullLaneCore.irHash;
    const nullLaneIr = { ...nullLaneCore, irHash: computeIrHash(nullLaneCore) };
    expect(() => verifyIrHash(nullLaneIr)).toThrow(/E_IR_INVALID/);

    // GAP-04 (3): poisoned authoritativeMap passed programmatically to validateCompiledIr rejected with E_IR_TAMPERED!
    const poisonedAuthMap = { ...provenIr.map, downstream: {} };
    expect(() => validateCompiledIr(provenIr, poisonedAuthMap)).toThrow(/E_IR_TAMPERED/);
  });

  it('closes Round 3 closure gaps: non-numeric/omitted minKillRate & padded channel kinds, programmatic proveFlight destination/beacon soundness, and non-string cmd/wake.distill E_IR_INVALID (GAP-05..GAP-07)', async () => {
    const envPath = path.join(EXAMPLES_DIR, 'repo.envelope.fbw');
    const mapPath = path.join(EXAMPLES_DIR, 'repo.map.fbw');
    const provenPath = path.join(EXAMPLES_DIR, 'proven-flight.fbw');
    const provenIr = compileFlightFile(provenPath, { envelopePath: envPath, mapPath, repoRoot: ROOT, strictMap: true });

    // GAP-05 (1): non-numeric minKillRate ("none", "80%", {}) rejected by verifyIrHash, validateCompiledIr, checkMap, and runFlight
    const strRateCore = {
      ...provenIr,
      votes: provenIr.votes.map((v) => ({
        ...v,
        channels: v.channels.map((ch) => (ch.beacon === 'mut_guard' ? { ...ch, minKillRate: 'none' } : ch)),
      })),
    };
    delete strRateCore.proof;
    delete strRateCore.irHash;
    const strRateIr = { ...strRateCore, irHash: computeIrHash(strRateCore) };
    expect(() => verifyIrHash(strRateIr)).toThrow(/E_IR_INVALID/);
    expect(() => validateCompiledIr(strRateIr, provenIr.map)).toThrow(/E_IR_INVALID/);
    await expect(runFlight(strRateIr, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_IR_INVALID/);

    const badMapRate = checkMap({
      kind: 'map',
      name: 'bm',
      zones: [{ name: 'z', globs: ['a.ts'], tier: 'internal', depends: [], restricted: false }],
      beacons: [{ name: 'b', kind: 'mut', covers: ['z'], minKillRate: 'none' }],
    });
    expect(badMapRate.ok).toBe(false);

    // GAP-05 (2): omitted minKillRate (undefined) on a non-percent channel runs and lands cleanly in shell mode!
    const omitRepo = makeTempRepo({ 'src/a.ts': 'init\n' });
    try {
      const baseOmitIr = compileToIr(
        parseSource(`
          flight omit_rate in repo {
            frame { intent "x" exclude ["y"] disprove "z" }
            lane a { owns ["src/a.ts"] cmd "echo ok > src/a.ts" }
            vote v { channel det "true" channel cold "true" }
            sequence { bar 1: a bar 2: v bar 3: ~soak(1ms) >> land(serial) }
          }
        `).flights[0],
        parseSource(BASE_ENV).envelopes[0],
        omitRepo
      );
      const omitCore = {
        ...baseOmitIr,
        votes: baseOmitIr.votes.map((v) => ({
          ...v,
          channels: v.channels.map(({ minKillRate: _drop, ...rest }) => rest),
        })),
      };
      delete omitCore.irHash;
      const omitIr = { ...omitCore, irHash: computeIrHash(omitCore) };
      const omitRes = await runFlight(omitIr, { repoRoot: omitRepo, noSoak: true });
      expect(omitRes.status).toBe('LANDED');
    } finally {
      fs.rmSync(omitRepo, { recursive: true, force: true });
    }

    // GAP-05 (3): whitespace-padded channel kind ["det", "det "] rejected across verifyIrHash, validateCompiledIr, and proveFlight!
    const paddedBase = compileToIr(
      parseSource(`
        flight pad_kind {
          frame { intent "x" exclude ["y"] disprove "z" }
          lane a { owns ["a.ts"] cmd "true" }
          vote v { channel det "true" channel mut "true" }
          sequence { bar 1: a bar 2: v }
        }
      `).flights[0],
      null,
      ROOT
    );
    const paddedCore = {
      ...paddedBase,
      votes: [{
        ...paddedBase.votes[0],
        channels: [
          { kind: 'det', cmd: 'true', minKillRate: null, blind: false },
          { kind: 'det ', cmd: 'true', minKillRate: null, blind: false },
        ],
      }],
    };
    delete paddedCore.irHash;
    const paddedIr = { ...paddedCore, irHash: computeIrHash(paddedCore) };
    expect(() => verifyIrHash(paddedIr)).toThrow(/E_IR_INVALID/);
    expect(() => validateCompiledIr(paddedIr)).toThrow(/E_IR_INVALID/);
    expect(proveFlight(paddedIr).status).toBe('REFUTED');

    // GAP-06 (1): programmatic proveFlight + exporters refute empty destination.reach, unknown preserve zone, single-sensor requireBeacons, and spoofed channel beacon kind/minKillRate!
    const emptyReachIr = { ...provenIr, destination: { ...provenIr.destination, reach: [] } };
    const emptyReachProof = proveFlight(emptyReachIr);
    expect(emptyReachProof.status).toBe('REFUTED');
    expect(emptyReachProof.theorems.find((t) => t.id === 'T4_DESTINATION_COVERAGE').status).toBe('REFUTED');
    expect(emptyReachProof.theorems.find((t) => t.id === 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY').status).toBe('REFUTED');
    expect(exportTlaPlus(emptyReachIr, undefined, emptyReachProof).tla).toContain('DestinationMapOk == FALSE');
    expect(exportSmtLib2(emptyReachIr, undefined, emptyReachProof)).toContain('(not false)');

    const typoPreserveIr = { ...provenIr, destination: { ...provenIr.destination, preserve: ['typo_zone'] } };
    const typoPreserveProof = proveFlight(typoPreserveIr);
    expect(typoPreserveProof.status).toBe('REFUTED');
    expect(typoPreserveProof.theorems.find((t) => t.id === 'T4_DESTINATION_COVERAGE').status).toBe('REFUTED');
    expect(typoPreserveProof.theorems.find((t) => t.id === 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY').status).toBe('REFUTED');

    const singleSensorDestIr = { ...provenIr, destination: { ...provenIr.destination, requireBeacons: ['unit_suite'] } };
    const singleSensorProof = proveFlight(singleSensorDestIr);
    expect(singleSensorProof.status).toBe('REFUTED');
    expect(singleSensorProof.theorems.find((t) => t.id === 'T3_NO_UNVERIFIED_LANDING').status).toBe('REFUTED');
    expect(singleSensorProof.theorems.find((t) => t.id === 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY').status).toBe('REFUTED');

    // GAP-06 (2): spoofed channel binding ('det' with minKillRate=null claiming 'mut_guard' min 80%) cannot verify mut_guard!
    const spoofedBeaconIr = {
      ...provenIr,
      votes: provenIr.votes.map((v) => ({
        ...v,
        channels: v.channels.map((ch) =>
          ch.beacon === 'mut_guard' ? { ...ch, kind: 'det', minKillRate: null } : ch
        ),
      })),
    };
    const spoofedBeaconProof = proveFlight(spoofedBeaconIr);
    expect(spoofedBeaconProof.status).toBe('REFUTED');
    expect(spoofedBeaconProof.theorems.find((t) => t.id === 'T3_NO_UNVERIFIED_LANDING').status).toBe('REFUTED');

    // GAP-07: non-string pulse.cmd, channel.cmd, lane.cmd, or bar.wake.distill throws FbwError(E_IR_INVALID), never TypeError!
    const badPulseCore = { ...provenIr, pulses: [{ ...provenIr.pulses[0], cmd: 123 }] };
    delete badPulseCore.proof;
    delete badPulseCore.irHash;
    const badPulseIr = { ...badPulseCore, irHash: computeIrHash(badPulseCore) };
    expect(() => verifyIrHash(badPulseIr)).toThrow(/E_IR_INVALID/);
    expect(() => validateCompiledIr(badPulseIr)).toThrow(/E_IR_INVALID/);

    const badChCmdCore = {
      ...provenIr,
      votes: [{ ...provenIr.votes[0], channels: [{ ...provenIr.votes[0].channels[0], cmd: 123 }, ...provenIr.votes[0].channels.slice(1)] }],
    };
    delete badChCmdCore.proof;
    delete badChCmdCore.irHash;
    const badChCmdIr = { ...badChCmdCore, irHash: computeIrHash(badChCmdCore) };
    expect(() => verifyIrHash(badChCmdIr)).toThrow(/E_IR_INVALID/);

    const badLaneCmdCore = { ...provenIr, lanes: [{ ...provenIr.lanes[0], cmd: 123 }, ...provenIr.lanes.slice(1)] };
    delete badLaneCmdCore.proof;
    delete badLaneCmdCore.irHash;
    const badLaneCmdIr = { ...badLaneCmdCore, irHash: computeIrHash(badLaneCmdCore) };
    expect(() => verifyIrHash(badLaneCmdIr)).toThrow(/E_IR_INVALID/);

    const badDistillCore = {
      ...provenIr,
      bars: provenIr.bars.map((b) => (b.kind === 'cadence' ? { ...b, wake: { ...b.wake, distill: 123 } } : b)),
    };
    delete badDistillCore.proof;
    delete badDistillCore.irHash;
    const badDistillIr = { ...badDistillCore, irHash: computeIrHash(badDistillCore) };
    expect(() => verifyIrHash(badDistillIr)).toThrow(/E_IR_INVALID/);
    await expect(runFlight(badDistillIr, { repoRoot: ROOT, adapter: 'dry-run', noSoak: true })).rejects.toThrow(/E_IR_INVALID/);

    // GAP-08: Object.prototype handler.event ("toString") & non-numeric budgetUsd throw FbwError, never TypeError!
    const protoHandlerCore = {
      ...provenIr,
      bars: provenIr.bars.map((b, idx) =>
        idx === 0
          ? { ...b, handlers: [{ event: 'toString', limit: null, action: 'abort', targetBar: null, max: null, splitLoc: null }] }
          : b
      ),
    };
    delete protoHandlerCore.proof;
    delete protoHandlerCore.irHash;
    const protoHandlerIr = { ...protoHandlerCore, irHash: computeIrHash(protoHandlerCore) };
    expect(() => validateCompiledIr(protoHandlerIr)).toThrow(/E_SYNTAX/);

    const strLaneBudgetCore = {
      ...provenIr,
      lanes: [{ ...provenIr.lanes[0], budgetUsd: '100' }, ...provenIr.lanes.slice(1)],
    };
    delete strLaneBudgetCore.proof;
    delete strLaneBudgetCore.irHash;
    const strLaneBudgetIr = { ...strLaneBudgetCore, irHash: computeIrHash(strLaneBudgetCore) };
    expect(() => verifyIrHash(strLaneBudgetIr)).toThrow(/E_IR_INVALID/);
    expect(() => validateCompiledIr(strLaneBudgetIr)).toThrow(/E_IR_INVALID/);

    const boolEnvBudgetCore = {
      ...provenIr,
      envelope: { ...provenIr.envelope, budgetUsd: true },
    };
    delete boolEnvBudgetCore.proof;
    delete boolEnvBudgetCore.irHash;
    const boolEnvBudgetIr = { ...boolEnvBudgetCore, irHash: computeIrHash(boolEnvBudgetCore) };
    expect(() => verifyIrHash(boolEnvBudgetIr)).toThrow(/E_IR_INVALID/);
    expect(() => validateCompiledIr(boolEnvBudgetIr)).toThrow(/E_IR_INVALID/);
  });
});

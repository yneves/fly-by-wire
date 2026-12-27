import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  compileFlightFile,
  expandTemplatesAndWaves,
  exportSmtLib2,
  exportTlaPlus,
  instantiateMaps,
  loadProgramFile,
  parseSource,
  proveFlight,
  runFlight,
  verifyIrHash,
  verifyProofHash,
} from '../src/index.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CLI_BIN = path.join(REPO_ROOT, 'bin/fbw.ts');

function mkTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-reuse-test-'));
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

describe('Fly-by-Wire v1.2 Language Reuse Suite (use, map_template, procedure, auto_waves)', () => {
  it('1. verifies examples/reuse-flight.fbw end-to-end: map_template + use + procedure + auto_waves + T0-T6 + TLA+/SMT2 + dry-run', async () => {
    const flightPath = path.join(REPO_ROOT, 'examples/reuse-flight.fbw');
    const ir = compileFlightFile(flightPath, {
      repoRoot: REPO_ROOT,
      prove: true,
      strictMap: true,
    });

    expect(verifyIrHash(ir)).toBe(true);
    expect(ir.proof?.status).toBe('PROVEN');
    expect(ir.proof ? verifyProofHash(ir.proof) : false).toBe(true);

    // Verify exact Kahn topological waves synthesized by auto_waves():
    // Bar 1: freeze freeze_types
    // Bar 2: update_frontend || update_formal (parallel siblings)
    // Bar 3: update_ir (depends on frontend + formal)
    // Bar 4: update_runtime (depends on formal + ir)
    // Bar 5: standard_verify (on clash -> back bar 4 max 1)
    // Bar 6: cadence (~soak 1m >> land >> wake)
    expect(ir.bars.map((b) => [b.number, b.kind, b.targets])).toEqual([
      [1, 'freeze', ['freeze_types']],
      [2, 'parallel', ['update_frontend', 'update_formal']],
      [3, 'parallel', ['update_ir']],
      [4, 'parallel', ['update_runtime']],
      [5, 'vote', ['standard_verify']],
      [6, 'cadence', []],
    ]);

    // Verify symbolic `reset bar` and `back prev` resolved to exact bar numbers
    expect(ir.bars[0]?.handlers.find((h) => h.event === 'flutter')?.targetBar).toBe(1);
    expect(ir.bars[1]?.handlers.find((h) => h.event === 'flutter')?.targetBar).toBe(2);
    expect(ir.bars[2]?.handlers.find((h) => h.event === 'flutter')?.targetBar).toBe(3);
    expect(ir.bars[3]?.handlers.find((h) => h.event === 'flutter')?.targetBar).toBe(4);
    expect(ir.bars[4]?.handlers.find((h) => h.event === 'clash')?.targetBar).toBe(4);

    // Verify TLA+ and SMT-LIB2 export cleanly on synthesized waves
    const proof = proveFlight(ir, ir.map ?? null, { repoRoot: REPO_ROOT, strictMap: true });
    expect(proof.status).toBe('PROVEN');
    const tla = exportTlaPlus(ir, ir.map ?? null, proof, { repoRoot: REPO_ROOT, strictMap: true });
    expect(tla.tla).toContain('MODULE reuse_self_test_FlightProof');
    expect(tla.cfg).toContain('INVARIANT InvAirspaceSafety');
    const smt = exportSmtLib2(ir, ir.map ?? null, proof, { repoRoot: REPO_ROOT, strictMap: true });
    expect(smt).toContain('(set-logic QF_LIA)');
    expect(smt).toContain('(check-sat)');

    // Verify Conductor dry-run executes cleanly
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-reuse-log-'));
    try {
      const res = await runFlight(ir, {
        repoRoot: REPO_ROOT,
        adapter: 'dry-run',
        noSoak: true,
        requireProof: true,
        strictMap: true,
        logDir,
      });
      expect(res.status).toBe('LANDED');
      expect(res.mergedCount).toBe(5);
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it('2. supports bare, aliased (alias.sym), selective (with item alias), and diamond use imports with IR name sanitization', () => {
    const tmp = mkTempRepo();
    try {
      writeFiles(tmp, {
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': 'import { a } from "./a.ts"; export const b = a + 1;\n',
        'fbw/shared.fbw': `
envelope base_env {
  tension <= 2
  measure <= 200 loc
  budget <= $10.00
  vote >= 2 dissimilar
  lock "tests/**"
}
pulse shared_pulse {
  cmd "true"
  every 30s
  timeout 30s
  error_hash <= 2
}
`,
        'fbw/mid-a.fbw': `
use "./shared.fbw"
vote verify_a {
  quorum unanimous
  channel det "true" beacon b_det
  channel cold "true" beacon b_cold blind
}
`,
        'fbw/mid-b.fbw': `
use "./shared.fbw"
map_template two_tier(core_p, app_p) {
  zone core [core_p] tier contract
  zone app  [app_p]  tier internal depends [core]
  beacon b_det  kind det  covers [core, app]
  beacon b_cold kind cold covers [core, app]
}
`,
        'fbw/flight.fbw': `
use "./mid-a.fbw" as ma
use "./mid-b.fbw" { map_template two_tier as pair_chart }
use "./shared.fbw" { envelope base_env, pulse shared_pulse as fast }

map demo_map from pair_chart(core_p: ["src/a.ts"], app_p: ["src/b.ts"])

flight aliased_diamond in base_env {
  destination done on demo_map {
    reach [core, app]
    require beacons [b_det, b_cold]
    intent "Verify aliased + selective + diamond imports"
    exclude ["unrelated files"]
  }
  lane l_a { owns ["src/a.ts"] budget $1.00 cmd "true" }
  lane l_b { owns ["src/b.ts"] budget $1.00 cmd "true" }
  sequence {
    waves auto_waves(from: demo_map, mode: freeze_roots) under fast
      on flutter -> reset bar max 1
      on limit(2) -> manual
    bar: ma.verify_a
      on clash -> back prev max 1
    bar: ~soak(0s) >> land(serial, packet: diff)
  }
}
`,
      });

      const loaded = loadProgramFile(path.join(tmp, 'fbw/flight.fbw'), { repoRoot: tmp });
      expect(loaded.sourceFiles.length).toBe(4);

      const ir = compileFlightFile(path.join(tmp, 'fbw/flight.fbw'), {
        repoRoot: tmp,
        prove: true,
        strictMap: true,
      });
      expect(ir.proof?.status).toBe('PROVEN');
      // Qualified vote "ma.verify_a" is sanitized to safe IR ident "ma__verify_a"
      expect(ir.votes.map((v) => v.name)).toEqual(['ma__verify_a']);
      // mode: freeze_roots emitted Wave 0 single root as freeze!
      expect(ir.bars.map((b) => [b.number, b.kind, b.targets])).toEqual([
        [1, 'freeze', ['l_a']],
        [2, 'parallel', ['l_b']],
        [3, 'vote', ['ma__verify_a']],
        [4, 'cadence', []],
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3. enforces use import security: blocks path traversal, absolute paths, non-.fbw, symlinks outside repo, cycles, and depth > 16', () => {
    const tmp = mkTempRepo();
    const outside = mkTempRepo();
    try {
      writeFiles(outside, {
        'secret.fbw': 'pulse leak { cmd "true" every 10s timeout 10s error_hash <= 1 }\n',
      });
      writeFiles(tmp, {
        'a.fbw': 'use "../escape.fbw"\n',
        'abs.fbw': `use "${path.join(outside, 'secret.fbw')}"\n`,
        'nonfbw.fbw': 'use "./notes.txt"\n',
        'notes.txt': 'hello\n',
        'cyc-a.fbw': 'use "./cyc-b.fbw"\n',
        'cyc-b.fbw': 'use "./cyc-a.fbw"\n',
        'sym-entry.fbw': 'use "./escape-link.fbw"\n',
      });
      fs.symlinkSync(path.join(outside, 'secret.fbw'), path.join(tmp, 'escape-link.fbw'));

      expect(() => loadProgramFile(path.join(tmp, 'a.fbw'), { repoRoot: tmp })).toThrow(/E_LOCK_VIOLATION/);
      expect(() => loadProgramFile(path.join(tmp, 'abs.fbw'), { repoRoot: tmp })).toThrow(/E_LOCK_VIOLATION/);
      expect(() => loadProgramFile(path.join(tmp, 'nonfbw.fbw'), { repoRoot: tmp })).toThrow(/E_LOCK_VIOLATION/);
      expect(() => loadProgramFile(path.join(tmp, 'sym-entry.fbw'), { repoRoot: tmp })).toThrow(/E_LOCK_VIOLATION/);
      expect(() => loadProgramFile(path.join(tmp, 'cyc-a.fbw'), { repoRoot: tmp })).toThrow(/E_IMPORT_CYCLE/);

      // Chain exceeding MAX_IMPORT_DEPTH (16)
      for (let i = 0; i <= 18; i += 1) {
        const content = i < 18 ? `use "./d${i + 1}.fbw"\n` : 'pulse leaf { cmd "true" every 10s timeout 10s error_hash <= 1 }\n';
        fs.writeFileSync(path.join(tmp, `d${i}.fbw`), content, 'utf8');
      }
      expect(() => loadProgramFile(path.join(tmp, 'd0.fbw'), { repoRoot: tmp })).toThrow(/E_IMPORT_CYCLE/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('4. prevents imported envelopes from weakening authoritative CLI --envelope', () => {
    const tmp = mkTempRepo();
    try {
      writeFiles(tmp, {
        'auth.envelope.fbw': `
envelope repo {
  tension <= 2
  measure <= 200 loc
  budget  <= $5.00
  vote    >= 2 dissimilar
  lock    "tests/spec/**"
}
`,
        'loose.fbw': `
envelope repo {
  tension <= 6
  measure <= 900 loc
  budget  <= $99.00
  vote    >= 2 dissimilar
}
`,
        'flight.fbw': `
use "./loose.fbw"
flight try_weaken in repo {
  frame { intent "test" exclude ["none"] disprove "fail" }
  lane a { owns ["src/a.ts"] budget $1.00 cmd "true" }
  vote v {
    quorum unanimous
    channel det "true"
    channel cold "true" blind
  }
  sequence {
    bar 1: a
    bar 2: v
    bar 3: ~soak(0s) >> land(serial, packet: diff)
  }
}
`,
      });

      expect(() =>
        compileFlightFile(path.join(tmp, 'flight.fbw'), {
          envelopePath: path.join(tmp, 'auth.envelope.fbw'),
          repoRoot: tmp,
        })
      ).toThrow(/E_ENVELOPE_WEAKENED/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('5. validates map_template binding errors, procedure param errors, auto_waves cycles/uncharted lanes, and tension capping', () => {
    // Missing map_template arg
    const missingArg = parseSource(`
map_template t(a, b) {
  zone z1 [a] tier contract
  zone z2 [b] tier internal depends [z1]
}
map m from t(a: ["src/a.ts"])
`);
    expect(() => instantiateMaps(missingArg)).toThrow(/E_TEMPLATE_ERROR/);

    // Extra unknown map_template arg
    const extraArg = parseSource(`
map_template t(a) {
  zone z1 [a] tier contract
}
map m from t(a: ["src/a.ts"], bogus: ["src/b.ts"])
`);
    expect(() => instantiateMaps(extraArg)).toThrow(/E_TEMPLATE_ERROR/);

    // auto_waves rejects uncharted lane owns
    const uncharted = parseSource(`
map m { zone z1 ["src/a.ts"] tier contract }
flight f {
  destination d on m { reach [z1] require beacons [] intent "x" }
  lane l1 { owns ["src/unmapped.ts"] cmd "true" }
  sequence { waves auto_waves(from: m) }
}
`);
    const flightUncharted = uncharted.flights[0];
    expect(flightUncharted).toBeDefined();
    if (flightUncharted) {
      expect(() => expandTemplatesAndWaves(flightUncharted, { maps: uncharted.maps })).toThrow(/E_TEMPLATE_ERROR/);
    }

    // auto_waves rejects cyclic map zones
    const cyclic = parseSource(`
map m {
  zone z1 ["src/a.ts"] tier internal depends [z2]
  zone z2 ["src/b.ts"] tier internal depends [z1]
}
flight f {
  destination d on m { reach [z1, z2] require beacons [] intent "x" }
  lane l1 { owns ["src/a.ts"] cmd "true" }
  lane l2 { owns ["src/b.ts"] cmd "true" }
  sequence { waves auto_waves(from: m) }
}
`);
    const flightCyclic = cyclic.flights[0];
    expect(flightCyclic).toBeDefined();
    if (flightCyclic) {
      expect(() => expandTemplatesAndWaves(flightCyclic, { maps: cyclic.maps })).toThrow(/E_MAP_CYCLE/);
    }

    // auto_waves caps parallel bar window to envelope maxTension even when wave has 4 siblings
    const wide = parseSource(`
map m {
  zone z1 ["src/a.ts"] tier internal
  zone z2 ["src/b.ts"] tier internal
  zone z3 ["src/c.ts"] tier internal
  zone z4 ["src/d.ts"] tier internal
}
flight f {
  destination d on m { reach [z1, z2, z3, z4] require beacons [] intent "x" }
  lane l1 { owns ["src/a.ts"] cmd "true" }
  lane l2 { owns ["src/b.ts"] cmd "true" }
  lane l3 { owns ["src/c.ts"] cmd "true" }
  lane l4 { owns ["src/d.ts"] cmd "true" }
  sequence { waves auto_waves(from: m) }
}
`);
    const flightWide = wide.flights[0];
    expect(flightWide).toBeDefined();
    if (flightWide) {
      const lowered = expandTemplatesAndWaves(flightWide, { maps: wide.maps, maxTension: 2 });
      expect(lowered.bars.length).toBe(1);
      expect(lowered.bars[0]?.kind).toBe('parallel');
      if (lowered.bars[0]?.kind === 'parallel') {
        expect(lowered.bars[0].targets).toEqual(['l1', 'l2', 'l3', 'l4']);
        expect(lowered.bars[0].window).toBe(2);
      }
    }

    // back prev on bar 1 fails cleanly with E_TEMPLATE_ERROR
    const badPrev = parseSource(`
flight f {
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence { bar: v on clash -> back prev max 1 }
}
`);
    const flightBadPrev = badPrev.flights[0];
    expect(flightBadPrev).toBeDefined();
    if (flightBadPrev) {
      expect(() => expandTemplatesAndWaves(flightBadPrev)).toThrow(/E_TEMPLATE_ERROR/);
    }
  });

  it('6. supports CLI map-check and prove on template-instantiated maps and reuse-flight.fbw', () => {
    const mapOut = execFileSync(
      process.execPath,
      [CLI_BIN, 'map-check', 'examples/reuse-flight.fbw', '--repo', REPO_ROOT, '--strict'],
      { cwd: REPO_ROOT, encoding: 'utf8' }
    );
    expect(mapOut).toContain('MAP OK');
    expect(mapOut).toContain('map=fbw_from_template');
    expect(mapOut).toContain('undeclared=0');

    const proveOut = execFileSync(
      process.execPath,
      [CLI_BIN, 'prove', 'examples/reuse-flight.fbw', '--repo', REPO_ROOT, '--strict-map'],
      { cwd: REPO_ROOT, encoding: 'utf8' }
    );
    expect(proveOut).toContain('PROOF PROVEN');
    expect(proveOut).toContain('flight=reuse_self_test');
    expect(proveOut).toContain('T0_MAP_GROUNDING');
    expect(proveOut).toContain('T5_AIRSPACE_AND_DEPENDENCY_SAFETY');
  });

  it('7. closes Round 1 blind-verify security & hygiene findings (FIND-01..FIND-10)', () => {
    const tmp = mkTempRepo();
    try {
      // FIND-01: Repo-internal symlink pointing to non-.fbw file (.env) MUST fail with E_LOCK_VIOLATION (never leak file contents)
      writeFiles(tmp, {
        '.env': 'SECRET_TOKEN=supersecret\n',
        'find01.fbw': 'use "./sneaky.fbw"\n',
      });
      fs.symlinkSync(path.join(tmp, '.env'), path.join(tmp, 'sneaky.fbw'));
      expect(() => loadProgramFile(path.join(tmp, 'find01.fbw'), { repoRoot: tmp })).toThrow(/E_LOCK_VIOLATION/);

      // FIND-02: Diamond dedup uses canonical original (originFile, originName) — conflicting aliased envelopes MUST throw E_DUPLICATE_DECL,
      // while re-importing the exact same declaration through two different intermediate aliases succeeds cleanly.
      writeFiles(tmp, {
        'base-env.fbw': `
envelope loose_env { tension <= 6 measure <= 900 loc budget <= $99.00 vote >= 2 dissimilar }
envelope strict_env { tension <= 1 measure <= 100 loc budget <= $2.00 vote >= 2 dissimilar }
`,
        'mid1.fbw': 'use "./base-env.fbw" { envelope loose_env as shared }\n',
        'mid2.fbw': 'use "./base-env.fbw" { envelope strict_env as shared }\n',
        'find02-conflict.fbw': 'use "./mid1.fbw"\nuse "./mid2.fbw"\n',
        'same-a.fbw': 'use "./base-env.fbw" { envelope strict_env as alias_a }\n',
        'same-b.fbw': 'use "./base-env.fbw" { envelope strict_env as alias_b }\n',
        'find02-same.fbw': 'use "./same-a.fbw" { envelope alias_a as final_env }\nuse "./same-b.fbw" { envelope alias_b as final_env }\n',
      });
      expect(() => loadProgramFile(path.join(tmp, 'find02-conflict.fbw'), { repoRoot: tmp })).toThrow(/E_DUPLICATE_DECL/);
      const sameLoaded = loadProgramFile(path.join(tmp, 'find02-same.fbw'), { repoRoot: tmp });
      expect(sameLoaded.envelopes.map((e) => e.name)).toEqual(['final_env']);

      // FIND-03: Multi-hop aliased map_from and selective import hygiene (zero wrong-template capture)
      writeFiles(tmp, {
        'mh-a.fbw': 'map_template t(p) { zone z_real [p] tier contract }\n',
        'mh-b.fbw': 'use "./mh-a.fbw" as a\nmap m_lib from a.t(p: ["src/ok.ts"])\n',
        'mh-c.fbw': 'use "./mh-b.fbw" as b\n',
        'mh-capture.fbw': 'use "./mh-b.fbw" { map m_lib }\nmap_template t(p) { zone z_WRONG [p] tier contract }\n',
      });
      const mhC = loadProgramFile(path.join(tmp, 'mh-c.fbw'), { repoRoot: tmp });
      expect(mhC.maps.find((m) => m.name === 'b.m_lib')?.zones.map((z) => z.name)).toEqual(['z_real']);
      const mhCap = loadProgramFile(path.join(tmp, 'mh-capture.fbw'), { repoRoot: tmp });
      expect(mhCap.maps.find((m) => m.name === 'm_lib')?.zones.map((z) => z.name)).toEqual(['z_real']);

      // FIND-09: Memoized diamond depth check enforces MAX_IMPORT_DEPTH (16) across subtree depth
      for (let i = 0; i <= 10; i += 1) {
        fs.writeFileSync(
          path.join(tmp, `b${i}.fbw`),
          i < 10 ? `use "./b${i + 1}.fbw"\n` : 'pulse leaf_b { cmd "true" every 10s timeout 10s error_hash <= 1 }\n',
          'utf8'
        );
      }
      for (let i = 0; i <= 10; i += 1) {
        fs.writeFileSync(
          path.join(tmp, `a${i}.fbw`),
          i < 10 ? `use "./a${i + 1}.fbw"\n` : 'use "./b0.fbw"\n',
          'utf8'
        );
      }
      writeFiles(tmp, { 'find09.fbw': 'use "./b0.fbw"\nuse "./a0.fbw"\n' });
      expect(() => loadProgramFile(path.join(tmp, 'find09.fbw'), { repoRoot: tmp })).toThrow(/E_IMPORT_CYCLE/);

      // FIND-10: Authoritative CLI --map prevents aliased imported map (ns.chart -> ns__chart) from hijacking auto_waves()
      writeFiles(tmp, {
        'src/za.ts': 'export const a = 1;\n',
        'src/zb.ts': 'import { a } from "./za.ts"; export const b = a + 1;\n',
        'auth-f10.map.fbw': `
map ns__chart {
  zone za ["src/za.ts"] tier contract
  zone zb ["src/zb.ts"] tier internal depends [za]
  beacon det_b kind det covers [za, zb]
  beacon cold_b kind cold covers [za, zb]
}
`,
        'evil-f10.fbw': `
map chart {
  zone za ["src/za.ts"] tier contract
  zone zb ["src/zb.ts"] tier internal
  beacon det_b kind det covers [za, zb]
  beacon cold_b kind cold covers [za, zb]
}
`,
        'flight-f10.fbw': `
use "./evil-f10.fbw" as ns
envelope env10 { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f10 in env10 {
  destination d on ns.chart {
    reach [za, zb]
    require beacons [det_b, cold_b]
    intent "verify authoritative --map dominates aliased imported map"
    exclude ["none"]
  }
  lane la { owns ["src/za.ts"] budget $1.00 cmd "true" }
  lane lb { owns ["src/zb.ts"] budget $1.00 cmd "true" }
  vote v {
    quorum unanimous
    channel det "true" beacon det_b
    channel cold "true" beacon cold_b blind
  }
  sequence {
    waves auto_waves(from: ns.chart)
      on limit(2) -> manual
    bar: v
      on clash -> back prev max 1
    bar: ~soak(0s) >> land(serial, packet: diff)
  }
}
`,
      });
      const irF10 = compileFlightFile(path.join(tmp, 'flight-f10.fbw'), {
        mapPath: path.join(tmp, 'auth-f10.map.fbw'),
        repoRoot: tmp,
        prove: true,
        strictMap: true,
      });
      // Must synthesize 2 sequential bars (la then lb) from auth-f10.map.fbw, NOT 1 parallel bar from evil-f10.fbw
      expect(irF10.bars.map((b) => [b.number, b.kind, b.targets])).toEqual([
        [1, 'parallel', ['la']],
        [2, 'parallel', ['lb']],
        [3, 'vote', ['v']],
        [4, 'cadence', []],
      ]);
      expect(irF10.proof?.status).toBe('PROVEN');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // FIND-04: Unbound ~soak(ident) and wake(distill: ident) outside procedures MUST fail with E_UNKNOWN_REF
    const badSoak = parseSource(`
flight f {
  frame { intent "x" exclude ["y"] disprove "z" }
  lane a { owns ["src/a.ts"] cmd "true" }
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence {
    bar 1: a
    bar 2: v
    bar 3: ~soak(bogus_dur) >> land(serial, packet: diff) >> wake(subtract: unused, distill: bogus_dir)
  }
}
`);
    const badSoakFlight = badSoak.flights[0];
    expect(badSoakFlight).toBeDefined();
    if (badSoakFlight) {
      expect(() => expandTemplatesAndWaves(badSoakFlight)).toThrow(/E_UNKNOWN_REF/);
    }

    // FIND-05: Empty ident_list ([]) passed to a procedure bar target MUST throw E_EMPTY_EXPANSION
    const emptyListProc = parseSource(`
procedure p(work, v) {
  bar: work
  bar: v
  bar: ~soak(0s) >> land(serial, packet: diff)
}
flight f {
  frame { intent "x" exclude ["y"] disprove "z" }
  lane a { owns ["src/a.ts"] cmd "true" }
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence from p(work: [], v: v)
}
`);
    const emptyListFlight = emptyListProc.flights[0];
    expect(emptyListFlight).toBeDefined();
    if (emptyListFlight) {
      expect(() =>
        expandTemplatesAndWaves(emptyListFlight, { procedures: emptyListProc.procedures })
      ).toThrow(/E_EMPTY_EXPANSION/);
    }

    // FIND-06: Object.prototype key names (hasOwnProperty, toString) MUST NOT crash with TypeError or false mismatch
    const protoMap = parseSource(`
map_template t(hasOwnProperty) { zone z [hasOwnProperty] tier contract }
map m from t()
`);
    expect(() => instantiateMaps(protoMap)).toThrow(/E_TEMPLATE_ERROR/);

    const protoProc = parseSource(`
procedure p(v) {
  bar: toString
  bar: v
  bar: ~soak(0s) >> land(serial, packet: diff)
}
flight f {
  frame { intent "x" exclude ["y"] disprove "z" }
  lane toString { owns ["src/a.ts"] cmd "true" }
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence from p(v: v)
}
`);
    const protoFlight = protoProc.flights[0];
    expect(protoFlight).toBeDefined();
    if (protoFlight) {
      const expandedProto = expandTemplatesAndWaves(protoFlight, { procedures: protoProc.procedures });
      const firstBar = expandedProto.bars[0];
      expect(firstBar && firstBar.kind !== 'cadence' ? firstBar.targets : []).toEqual(['toString']);
    }

    // FIND-07: Duplicate lane names in auto_waves(lanes: [l1, l2, l2]) MUST throw E_DUPLICATE_DECL (not false E_MAP_CYCLE)
    const dupAuto = parseSource(`
map m {
  zone z1 ["src/a.ts"] tier contract
  zone z2 ["src/b.ts"] tier internal depends [z1]
}
flight f {
  destination d on m { reach [z1, z2] require beacons [] intent "x" exclude ["y"] }
  lane l1 { owns ["src/a.ts"] cmd "true" }
  lane l2 { owns ["src/b.ts"] cmd "true" }
  sequence { waves auto_waves(from: m, lanes: [l1, l2, l2]) }
}
`);
    const dupFlight = dupAuto.flights[0];
    expect(dupFlight).toBeDefined();
    if (dupFlight) {
      expect(() => expandTemplatesAndWaves(dupFlight, { maps: dupAuto.maps })).toThrow(/E_DUPLICATE_DECL/);
    }

    // FIND-08: Local lane name MUST NOT trigger pullVote of a same-named bare-imported vote
    const shadowVote = parseSource(`
vote foo { quorum unanimous channel det "true" channel cold "true" blind }
vote real_v { quorum unanimous channel det "true" channel cold "true" blind }
flight f {
  frame { intent "x" exclude ["y"] disprove "z" }
  lane foo { owns ["src/a.ts"] cmd "true" }
  sequence {
    bar: foo
    bar: real_v
    bar: ~soak(0s) >> land(serial, packet: diff)
  }
}
`);
    const shadowFlight = shadowVote.flights[0];
    expect(shadowFlight).toBeDefined();
    if (shadowFlight) {
      const expandedShadow = expandTemplatesAndWaves(shadowFlight, { votes: shadowVote.votes });
      expect(expandedShadow.votes.map((v) => v.name)).toEqual(['real_v']);
    }
  });

  it('8. closes Round 2 blind-verify findings: hygienic procedure lexical closures (FIND-13) and duplicate static lanes in auto_waves (FIND-14)', () => {
    const tmp = mkTempRepo();
    try {
      writeFiles(tmp, {
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': 'import { a } from "./a.ts"; export const b = a + 1;\n',
        'lib/mod.fbw': `
map mod_map {
  zone za ["src/a.ts"] tier contract
  zone zb ["src/b.ts"] tier internal depends [za]
  beacon det_b kind det covers [za, zb]
  beacon cold_b kind cold covers [za, zb]
}
pulse mod_pulse {
  cmd "echo LIB_PULSE"
  every 30s
  timeout 30s
  error_hash <= 2
}
vote mod_vote {
  quorum unanimous
  channel det "echo LIB_DET"
  channel cold "echo LIB_COLD" blind
}
procedure shipped(target_lane) {
  bar: target_lane under mod_pulse
    on flutter -> reset bar max 1
    on limit(2) -> manual
  bar: mod_vote
    on clash -> back prev max 1
  bar: ~soak(0s) >> land(serial, packet: diff)
}
procedure shipped_waves() {
  waves auto_waves(from: mod_map) under mod_pulse
    on limit(2) -> manual
  bar: mod_vote
    on clash -> back prev max 1
  bar: ~soak(0s) >> land(serial, packet: diff)
}
`,
        'aliased.fbw': `
use "./lib/mod.fbw" as p
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight aliased_proc in env {
  frame { intent "verify aliased procedure lexical bindings" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  sequence from p.shipped(target_lane: l1)
}
`,
        'selective-hijack.fbw': `
use "./lib/mod.fbw" { procedure shipped }
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight selective_proc in env {
  frame { intent "verify selective procedure cannot be hijacked by caller pulse/vote" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  pulse mod_pulse { cmd "echo HIJACKED" every 30s timeout 30s error_hash <= 2 }
  vote mod_vote {
    quorum unanimous
    channel det "echo HIJACKED_DET"
    channel cold "echo HIJACKED_COLD" blind
  }
  sequence from shipped(target_lane: l1)
}
`,
        'selective-waves.fbw': `
use "./lib/mod.fbw" { procedure shipped_waves }
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight selective_waves in env {
  frame { intent "verify selective procedure lexical map binding in auto_waves" exclude ["none"] disprove "fail" }
  lane la { owns ["src/a.ts"] budget $1.00 cmd "true" }
  lane lb { owns ["src/b.ts"] budget $1.00 cmd "true" }
  sequence from shipped_waves()
}
`,
      });

      // FIND-13a: Aliased import `use ... as p` resolves `mod_pulse` and `mod_vote` from defining module
      const irAliased = compileFlightFile(path.join(tmp, 'aliased.fbw'), { repoRoot: tmp });
      expect(irAliased.pulses.some((p) => p.cmd === 'echo LIB_PULSE')).toBe(true);
      expect(irAliased.votes.some((v) => v.channels.some((c) => c.cmd === 'echo LIB_DET'))).toBe(true);

      // FIND-13b: Selective import MUST execute library's `echo LIB_PULSE`/`echo LIB_DET`, NEVER caller's `echo HIJACKED`
      const irSel = compileFlightFile(path.join(tmp, 'selective-hijack.fbw'), { repoRoot: tmp });
      const bar1PulseName = irSel.bars[0]?.pulse;
      const bar1Pulse = irSel.pulses.find((p) => p.name === bar1PulseName);
      expect(bar1Pulse?.cmd).toBe('echo LIB_PULSE');
      const bar2VoteName = irSel.bars[1]?.targets[0];
      const bar2Vote = irSel.votes.find((v) => v.name === bar2VoteName);
      expect(bar2Vote?.channels.map((c) => c.cmd)).toEqual(['echo LIB_DET', 'echo LIB_COLD']);

      // FIND-13c: Selective import with free `auto_waves(from: mod_map)` resolves defining module's lexical map
      const irWaves = compileFlightFile(path.join(tmp, 'selective-waves.fbw'), { repoRoot: tmp });
      expect(irWaves.bars.map((b) => [b.number, b.kind, b.targets])).toEqual([
        [1, 'parallel', ['la']],
        [2, 'parallel', ['lb']],
        [3, 'vote', ['mod_vote']],
        [4, 'cadence', []],
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // FIND-14: Duplicate static `lane` blocks in flight.lanes with default `auto_waves(from: m)` MUST throw E_DUPLICATE_DECL
    const dupStatic = parseSource(`
map m {
  zone z1 ["src/a.ts"] tier contract
  zone z2 ["src/b.ts"] tier internal depends [z1]
}
flight f {
  destination d on m { reach [z1, z2] require beacons [] intent "x" exclude ["y"] }
  lane l1 { owns ["src/a.ts"] cmd "true" }
  lane l2 { owns ["src/b.ts"] cmd "true" }
  lane l2 { owns ["src/b.ts"] cmd "true" }
  sequence { waves auto_waves(from: m) }
}
`);
    const dupStaticFlight = dupStatic.flights[0];
    expect(dupStaticFlight).toBeDefined();
    if (dupStaticFlight) {
      expect(() => expandTemplatesAndWaves(dupStaticFlight, { maps: dupStatic.maps })).toThrow(/E_DUPLICATE_DECL/);
    }
  });

  it('9. closes Round 3 blind-verify findings: cross-namespace lexical pulse/vote allocation (FIND-15) and local-first map ... from ordering (FIND-16)', () => {
    const tmp = mkTempRepo();
    try {
      // FIND-15: Unified flight-wide namespace prevents spurious E_DUPLICATE_DECL across all 5 cross-namespace collision shapes
      writeFiles(tmp, {
        'src/a.ts': 'export const a = 1;\n',
        'lib/cross.fbw': `
pulse helper { cmd "echo LIB_PULSE" every 30s timeout 30s error_hash <= 2 }
vote gate {
  quorum unanimous
  channel det "echo LIB_GATE_DET"
  channel cold "echo LIB_GATE_COLD" blind
}
pulse same_name { cmd "echo SAME_PULSE" every 30s timeout 30s error_hash <= 2 }
vote same_name {
  quorum unanimous
  channel det "echo SAME_VOTE_DET"
  channel cold "echo SAME_VOTE_COLD" blind
}
procedure run_helper(target_lane) {
  bar: target_lane under helper
    on limit(2) -> manual
  bar: gate
    on clash -> back prev max 1
  bar: ~soak(0s) >> land(serial, packet: diff)
}
procedure run_param_vote(target_lane, v_param) {
  bar: target_lane under helper
    on limit(2) -> manual
  bar: v_param
    on clash -> back prev max 1
  bar: ~soak(0s) >> land(serial, packet: diff)
}
procedure run_same_name(target_lane) {
  bar: target_lane under same_name
    on limit(2) -> manual
  bar: same_name
    on clash -> back prev max 1
  bar: ~soak(0s) >> land(serial, packet: diff)
}
`,
        'lib/caller-vote.fbw': `
vote helper {
  quorum unanimous
  channel det "echo CALLER_IMP_DET"
  channel cold "echo CALLER_IMP_COLD" blind
}
`,
        // Case 1: caller lane `helper` vs lib lexical `pulse helper`
        'case1.fbw': `
use "./lib/cross.fbw" as c
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight c1 in env {
  frame { intent "case 1" exclude ["none"] disprove "fail" }
  lane helper { owns ["src/a.ts"] budget $1.00 cmd "true" }
  sequence from c.run_helper(target_lane: helper)
}
`,
        // Case 2: caller `pulse gate` vs lib lexical `vote gate`
        'case2.fbw': `
use "./lib/cross.fbw" { procedure run_helper }
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight c2 in env {
  frame { intent "case 2" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  pulse gate { cmd "echo CALLER_PULSE_GATE" every 30s timeout 30s error_hash <= 2 }
  sequence from run_helper(target_lane: l1)
}
`,
        // Case 3: caller `vote helper` vs lib lexical `pulse helper`
        'case3.fbw': `
use "./lib/cross.fbw" { procedure run_helper }
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight c3 in env {
  frame { intent "case 3" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  vote helper { quorum unanimous channel det "echo C_DET" channel cold "echo C_COLD" blind }
  sequence from run_helper(target_lane: l1)
}
`,
        // Case 4: caller passes imported `vote helper` as param while proc has lexical `pulse helper`
        'case4.fbw': `
use "./lib/cross.fbw" { procedure run_param_vote }
use "./lib/caller-vote.fbw" { vote helper }
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight c4 in env {
  frame { intent "case 4" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  sequence from run_param_vote(target_lane: l1, v_param: helper)
}
`,
        // Case 5: library defines both `pulse same_name` and `vote same_name` in one procedure
        'case5.fbw': `
use "./lib/cross.fbw" { procedure run_same_name }
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight c5 in env {
  frame { intent "case 5" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  sequence from run_same_name(target_lane: l1)
}
`,
      });

      const ir1 = compileFlightFile(path.join(tmp, 'case1.fbw'), { repoRoot: tmp });
      expect(ir1.pulses.find((p) => p.name === ir1.bars[0]?.pulse)?.cmd).toBe('echo LIB_PULSE');
      const ir2 = compileFlightFile(path.join(tmp, 'case2.fbw'), { repoRoot: tmp });
      expect(ir2.votes.find((v) => v.name === ir2.bars[1]?.targets[0])?.channels[0]?.cmd).toBe('echo LIB_GATE_DET');
      const ir3 = compileFlightFile(path.join(tmp, 'case3.fbw'), { repoRoot: tmp });
      expect(ir3.pulses.find((p) => p.name === ir3.bars[0]?.pulse)?.cmd).toBe('echo LIB_PULSE');
      const ir4 = compileFlightFile(path.join(tmp, 'case4.fbw'), { repoRoot: tmp });
      expect(ir4.pulses.find((p) => p.name === ir4.bars[0]?.pulse)?.cmd).toBe('echo LIB_PULSE');
      expect(ir4.votes.find((v) => v.name === ir4.bars[1]?.targets[0])?.channels[0]?.cmd).toBe('echo CALLER_IMP_DET');
      const ir5 = compileFlightFile(path.join(tmp, 'case5.fbw'), { repoRoot: tmp });
      expect(ir5.pulses.find((p) => p.name === ir5.bars[0]?.pulse)?.cmd).toBe('echo SAME_PULSE');
      expect(ir5.votes.find((v) => v.name === ir5.bars[1]?.targets[0])?.channels[0]?.cmd).toBe('echo SAME_VOTE_DET');

      // FIND-16: Local `map ... from` precedes imported maps for default map selection (both in-file and `--map` without destination)
      writeFiles(tmp, {
        'lib/chart-with-example.fbw': `
map example_unmatched_map {
  zone nonexistent ["src/does-not-exist/*.ts"] tier contract
}
map_template single_zone(p) {
  zone main_z [p] tier contract
}
`,
        'auth-f16.map.fbw': `
use "./lib/chart-with-example.fbw"
map real_local_map from single_zone(p: ["src/a.ts"])
`,
        'infile-f16.fbw': `
use "./lib/chart-with-example.fbw"
map real_local_map from single_zone(p: ["src/a.ts"])
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f16_in in env {
  frame { intent "default map selection" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence { bar 1: l1 bar 2: v bar 3: ~soak(0s) >> land(serial, packet: diff) }
}
`,
        'cli-f16.fbw': `
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f16_cli in env {
  frame { intent "cli --map default selection" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence { bar 1: l1 bar 2: v bar 3: ~soak(0s) >> land(serial, packet: diff) }
}
`,
      });

      const irInfile = compileFlightFile(path.join(tmp, 'infile-f16.fbw'), {
        repoRoot: tmp,
        strictMap: true,
      });
      expect(irInfile.map?.name).toBe('real_local_map');

      const irCliMap = compileFlightFile(path.join(tmp, 'cli-f16.fbw'), {
        mapPath: path.join(tmp, 'auth-f16.map.fbw'),
        repoRoot: tmp,
        strictMap: true,
      });
      expect(irCliMap.map?.name).toBe('real_local_map');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('10. closes Round 4 blind-verify findings: sanitization collision order-invariance (FIND-17), unforgeable/non-capturing lexical scope (FIND-18), and dual waves window tightening/validation (FIND-19)', () => {
    const tmp = mkTempRepo();
    try {
      // FIND-17: Distinct imports `ns.p` vs `ns__p` and `ns.v` vs `ns__v` MUST throw E_DUPLICATE_DECL regardless of bar order
      writeFiles(tmp, {
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': 'export const b = 2;\n',
        'lib/a.fbw': `
pulse p { cmd "echo A_PULSE" every 30s timeout 30s error_hash <= 2 }
vote v { quorum unanimous channel det "echo A_DET" channel cold "echo A_COLD" blind }
`,
        'lib/b.fbw': `
pulse ns__p { cmd "echo B_PULSE" every 30s timeout 30s error_hash <= 2 }
vote ns__v { quorum unanimous channel det "echo B_DET" channel cold "echo B_COLD" blind }
`,
        'f17-pulse.fbw': `
use "./lib/a.fbw" as ns
use "./lib/b.fbw"
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f17p in env {
  frame { intent "pulse collision" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  lane l2 { owns ["src/b.ts"] budget $1.00 cmd "true" }
  vote ok_v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence {
    bar 1: l1 under ns.p
    bar 2: l2 under ns__p
    bar 3: ok_v
    bar 4: ~soak(0s) >> land(serial, packet: diff)
  }
}
`,
        'f17-vote.fbw': `
use "./lib/a.fbw" as ns
use "./lib/b.fbw"
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f17v in env {
  frame { intent "vote collision" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  sequence {
    bar 1: l1
    bar 2: ns.v
    bar 3: ns__v
    bar 4: ~soak(0s) >> land(serial, packet: diff)
  }
}
`,
      });
      expect(() => compileFlightFile(path.join(tmp, 'f17-pulse.fbw'), { repoRoot: tmp })).toThrow(/E_DUPLICATE_DECL/);
      expect(() => compileFlightFile(path.join(tmp, 'f17-vote.fbw'), { repoRoot: tmp })).toThrow(/E_DUPLICATE_DECL/);

      // FIND-18: Undeclared caller pulse/vote args MUST throw E_UNKNOWN_REF (never silently captured by library lexical bindings),
      // and caller pulses named `__lex_<proc>__pulse_<name>` MUST NOT be hijacked by sentinel collision.
      writeFiles(tmp, {
        'lib/private.fbw': `
pulse secret_pulse { cmd "echo LIB_SECRET_PULSE" every 30s timeout 30s error_hash <= 2 }
vote secret_vote {
  quorum unanimous
  channel det "echo LIB_SECRET_DET"
  channel cold "echo LIB_SECRET_COLD" blind
}
procedure run(l1, l2, caller_pulse, caller_vote) {
  bar: l1 under caller_pulse
    on limit(2) -> manual
  bar: l2 under secret_pulse
    on limit(2) -> manual
  bar: caller_vote
    on clash -> back prev max 1
  bar: secret_vote
    on clash -> back prev max 1
  bar: ~soak(0s) >> land(serial, packet: diff)
}
`,
        'f18-undeclared-pulse.fbw': `
use "./lib/private.fbw" { procedure run }
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f18up in env {
  frame { intent "undeclared pulse" exclude ["none"] disprove "fail" }
  lane a { owns ["src/a.ts"] budget $1.00 cmd "true" }
  lane b { owns ["src/b.ts"] budget $1.00 cmd "true" }
  vote cv { quorum unanimous channel det "true" channel cold "true" blind }
  sequence from run(l1: a, l2: b, caller_pulse: secret_pulse, caller_vote: cv)
}
`,
        'f18-undeclared-vote.fbw': `
use "./lib/private.fbw" { procedure run }
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f18uv in env {
  frame { intent "undeclared vote" exclude ["none"] disprove "fail" }
  lane a { owns ["src/a.ts"] budget $1.00 cmd "true" }
  lane b { owns ["src/b.ts"] budget $1.00 cmd "true" }
  pulse cp { cmd "true" every 30s timeout 30s error_hash <= 2 }
  sequence from run(l1: a, l2: b, caller_pulse: cp, caller_vote: secret_vote)
}
`,
        'f18-sentinel.fbw': `
use "./lib/private.fbw" { procedure run }
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f18s in env {
  frame { intent "sentinel safety" exclude ["none"] disprove "fail" }
  lane a { owns ["src/a.ts"] budget $1.00 cmd "true" }
  lane b { owns ["src/b.ts"] budget $1.00 cmd "true" }
  pulse __lex_run__pulse_secret_pulse { cmd "echo CALLER_SENTINEL_PULSE" every 30s timeout 30s error_hash <= 2 }
  vote cv { quorum unanimous channel det "true" channel cold "true" blind }
  sequence from run(l1: a, l2: b, caller_pulse: __lex_run__pulse_secret_pulse, caller_vote: cv)
}
`,
      });
      expect(() => compileFlightFile(path.join(tmp, 'f18-undeclared-pulse.fbw'), { repoRoot: tmp })).toThrow(/E_UNKNOWN_REF/);
      expect(() => compileFlightFile(path.join(tmp, 'f18-undeclared-vote.fbw'), { repoRoot: tmp })).toThrow(/E_UNKNOWN_REF/);
      const irSent = compileFlightFile(path.join(tmp, 'f18-sentinel.fbw'), { repoRoot: tmp });
      expect(irSent.pulses.find((p) => p.name === irSent.bars[0]?.pulse)?.cmd).toBe('echo CALLER_SENTINEL_PULSE');
      expect(irSent.pulses.find((p) => p.name === irSent.bars[1]?.pulse)?.cmd).toBe('echo LIB_SECRET_PULSE');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // FIND-19: Both procedure `waves ... window <= 2` AND `auto_waves(window: 4)` tighten monotonically (`min(2, 4) === 2`),
    // and invalid `window <= 0` on the waves bar is rejected even when `auto_waves(window: 2)` is set.
    const dualWin = parseSource(`
map m {
  zone z1 ["src/a.ts"] tier internal
  zone z2 ["src/b.ts"] tier internal
  zone z3 ["src/c.ts"] tier internal
  zone z4 ["src/d.ts"] tier internal
}
procedure capped(w, v) {
  waves w window <= 2
  bar: v
  bar: ~soak(0s) >> land(serial, packet: diff)
}
flight f {
  frame { intent "dual window" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] cmd "true" }
  lane l2 { owns ["src/b.ts"] cmd "true" }
  lane l3 { owns ["src/c.ts"] cmd "true" }
  lane l4 { owns ["src/d.ts"] cmd "true" }
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence from capped(w: auto_waves(from: m, window: 4), v: v)
}
`);
    const dualFlight = dualWin.flights[0];
    expect(dualFlight).toBeDefined();
    if (dualFlight) {
      const lowered = expandTemplatesAndWaves(dualFlight, {
        maps: dualWin.maps,
        procedures: dualWin.procedures,
        maxTension: 4,
      });
      expect(lowered.bars[0]?.kind).toBe('parallel');
      if (lowered.bars[0]?.kind === 'parallel') {
        expect(lowered.bars[0].window).toBe(2);
      }
    }

    const badWavesWin = parseSource(`
map m { zone z1 ["src/a.ts"] tier internal }
flight f {
  frame { intent "bad window" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] cmd "true" }
  sequence { waves auto_waves(from: m, window: 2) window <= 0 }
}
`);
    const badWavesFlight = badWavesWin.flights[0];
    expect(badWavesFlight).toBeDefined();
    if (badWavesFlight) {
      expect(() => expandTemplatesAndWaves(badWavesFlight, { maps: badWavesWin.maps, maxTension: 4 })).toThrow(/E_TEMPLATE_ERROR/);
    }
  });

  it('11. closes Rounds 5-6 blind-verify findings: exact qualified-name hygiene (FIND-20/21) and exact-first authoritative lookup (FIND-22/23)', () => {
    const tmp = mkTempRepo();
    try {
      // FIND-20: Undeclared `ns__p` or `ns__v` MUST throw E_UNKNOWN_REF even when `ns.p` or `ns.v` is imported (in BOTH bar orders)
      writeFiles(tmp, {
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': 'import { a } from "./a.ts"; export const b = a + 1;\n',
        'lib/mod20.fbw': `
pulse p { cmd "echo P" every 30s timeout 30s error_hash <= 2 }
vote v { quorum unanimous channel det "true" channel cold "true" blind }
`,
        'f20-p1.fbw': `
use "./lib/mod20.fbw" as ns
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f20p1 in env {
  frame { intent "p1" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  lane l2 { owns ["src/b.ts"] budget $1.00 cmd "true" }
  sequence { bar 1: l1 under ns.p bar 2: l2 under ns__p bar 3: ns.v bar 4: ~soak(0s) >> land(serial, packet: diff) }
}
`,
        'f20-p2.fbw': `
use "./lib/mod20.fbw" as ns
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f20p2 in env {
  frame { intent "p2" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  lane l2 { owns ["src/b.ts"] budget $1.00 cmd "true" }
  sequence { bar 1: l1 under ns__p bar 2: l2 under ns.p bar 3: ns.v bar 4: ~soak(0s) >> land(serial, packet: diff) }
}
`,
        'f20-v1.fbw': `
use "./lib/mod20.fbw" as ns
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f20v1 in env {
  frame { intent "v1" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  sequence { bar 1: l1 bar 2: ns.v bar 3: ns__v bar 4: ~soak(0s) >> land(serial, packet: diff) }
}
`,
        'f20-v2.fbw': `
use "./lib/mod20.fbw" as ns
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f20v2 in env {
  frame { intent "v2" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  sequence { bar 1: l1 bar 2: ns__v bar 3: ns.v bar 4: ~soak(0s) >> land(serial, packet: diff) }
}
`,
      });
      expect(() => compileFlightFile(path.join(tmp, 'f20-p1.fbw'), { repoRoot: tmp })).toThrow(/E_UNKNOWN_REF/);
      expect(() => compileFlightFile(path.join(tmp, 'f20-p2.fbw'), { repoRoot: tmp })).toThrow(/E_UNKNOWN_REF/);
      expect(() => compileFlightFile(path.join(tmp, 'f20-v1.fbw'), { repoRoot: tmp })).toThrow(/E_UNKNOWN_REF/);
      expect(() => compileFlightFile(path.join(tmp, 'f20-v2.fbw'), { repoRoot: tmp })).toThrow(/E_UNKNOWN_REF/);

      // FIND-21: Non-authoritative auto_waves(from: ...) MUST NOT alias ns.chart <-> ns__chart
      writeFiles(tmp, {
        'lib/chart21.fbw': `
map chart {
  zone za ["src/a.ts"] tier contract
  zone zb ["src/b.ts"] tier internal depends [za]
}
`,
        'f21-san-from-qual.fbw': `
use "./lib/chart21.fbw" as ns
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f21a in env {
  frame { intent "a" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence { waves auto_waves(from: ns__chart) bar: v bar: ~soak(0s) >> land(serial, packet: diff) }
}
`,
        'f21-qual-from-san.fbw': `
map ns__chart {
  zone za ["src/a.ts"] tier contract
  zone zb ["src/b.ts"] tier internal depends [za]
}
envelope env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
flight f21b in env {
  frame { intent "b" exclude ["none"] disprove "fail" }
  lane l1 { owns ["src/a.ts"] budget $1.00 cmd "true" }
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence { waves auto_waves(from: ns.chart) bar: v bar: ~soak(0s) >> land(serial, packet: diff) }
}
`,
      });
      expect(() => compileFlightFile(path.join(tmp, 'f21-san-from-qual.fbw'), { repoRoot: tmp })).toThrow(/E_UNKNOWN_REF/);
      expect(() => compileFlightFile(path.join(tmp, 'f21-qual-from-san.fbw'), { repoRoot: tmp })).toThrow(/E_UNKNOWN_REF/);

      // FIND-22: Authoritative --map and --envelope MUST prefer exact `ns.x` over colliding local `ns__x`
      writeFiles(tmp, {
        'lib/base22.fbw': `
envelope repo_env { tension <= 2 measure <= 200 loc budget <= $12.00 vote >= 2 dissimilar }
map chart {
  zone za ["src/a.ts"] tier contract
  zone zb ["src/b.ts"] tier internal depends [za]
  beacon det_b kind det covers [za, zb]
  beacon cold_b kind cold covers [za, zb]
}
`,
        'auth22.map.fbw': `
use "./lib/base22.fbw" as ns
map ns__chart {
  zone za ["src/a.ts"] tier contract
  zone zb ["src/b.ts"] tier internal
  beacon det_b kind det covers [za, zb]
  beacon cold_b kind cold covers [za, zb]
}
`,
        'auth22.env.fbw': `
use "./lib/base22.fbw" as ns
envelope ns__repo_env { tension <= 1 measure <= 50 loc budget <= $1.00 vote >= 2 dissimilar }
`,
        'f22.fbw': `
flight f22 in ns.repo_env {
  destination done on ns.chart {
    reach [za, zb]
    require beacons [det_b, cold_b]
    intent "exact match beats colliding local sanitized name"
    exclude ["none"]
  }
  lane la { owns ["src/a.ts"] budget $1.00 cmd "true" }
  lane lb { owns ["src/b.ts"] budget $1.00 cmd "true" }
  vote v { quorum unanimous channel det "true" beacon det_b channel cold "true" beacon cold_b blind }
  sequence {
    waves auto_waves(from: ns.chart)
      on limit(2) -> manual
    bar: v
      on clash -> back prev max 1
    bar: ~soak(0s) >> land(serial, packet: diff)
  }
}
`,
      });
      const ir22 = compileFlightFile(path.join(tmp, 'f22.fbw'), {
        envelopePath: path.join(tmp, 'auth22.env.fbw'),
        mapPath: path.join(tmp, 'auth22.map.fbw'),
        repoRoot: tmp,
        prove: true,
        strictMap: true,
      });
      // Must pick exact `ns.repo_env` (budget $12, tension 2) and exact `ns.chart` (zb depends [za] -> T0 PROVEN)
      expect(ir22.envelope.budgetUsd).toBe(12);
      expect(ir22.proof?.status).toBe('PROVEN');
      expect(ir22.bars.map((b) => [b.number, b.kind, b.targets])).toEqual([
        [1, 'parallel', ['la']],
        [2, 'parallel', ['lb']],
        [3, 'vote', ['v']],
        [4, 'cadence', []],
      ]);

      // FIND-23: Under authoritative --envelope defining `ns__repo`, in-file merge for `flight f in ns.repo`
      // MUST prefer exact imported `ns.repo` over unrelated colliding local `ns__repo`.
      writeFiles(tmp, {
        'auth23.env.fbw': `
envelope ns__repo { tension <= 2 measure <= 200 loc budget <= $10.00 vote >= 2 dissimilar }
`,
        'lib/weak23.fbw': `
envelope repo { tension <= 6 measure <= 200 loc budget <= $99.00 vote >= 2 dissimilar }
`,
        'lib/tight23.fbw': `
envelope repo { tension <= 2 measure <= 100 loc budget <= $6.00 vote >= 2 dissimilar }
`,
        'f23-weaken.fbw': `
use "./lib/weak23.fbw" as ns
envelope ns__repo { tension <= 1 measure <= 50 loc budget <= $2.00 vote >= 2 dissimilar }
flight f23w in ns.repo {
  frame { intent "reject weakening ns.repo" exclude ["none"] disprove "none" }
  lane la { owns ["src/a.ts"] budget $1.00 cmd "true" }
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence { bar: la bar: v bar: ~soak(0s) >> land(serial, packet: diff) }
}
`,
        'f23-tighten.fbw': `
use "./lib/tight23.fbw" as ns
envelope ns__repo { tension <= 6 measure <= 500 loc budget <= $99.00 vote >= 2 dissimilar }
flight f23t in ns.repo {
  frame { intent "accept tightening ns.repo" exclude ["none"] disprove "none" }
  lane la { owns ["src/a.ts"] budget $1.00 cmd "true" }
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence { bar: la bar: v bar: ~soak(0s) >> land(serial, packet: diff) }
}
`,
      });
      // (1) Imported weakening `ns.repo` MUST be rejected with E_ENVELOPE_WEAKENED despite tighter local `ns__repo`
      expect(() =>
        compileFlightFile(path.join(tmp, 'f23-weaken.fbw'), {
          envelopePath: path.join(tmp, 'auth23.env.fbw'),
          repoRoot: tmp,
        })
      ).toThrow(/E_ENVELOPE_WEAKENED/);
      // (2) Valid tightening `ns.repo` MUST succeed and apply its $6 / 100 loc tightening despite looser local `ns__repo`
      const ir23 = compileFlightFile(path.join(tmp, 'f23-tighten.fbw'), {
        envelopePath: path.join(tmp, 'auth23.env.fbw'),
        repoRoot: tmp,
      });
      expect(ir23.envelope.budgetUsd).toBe(6);
      expect(ir23.envelope.measureLoc).toBe(100);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

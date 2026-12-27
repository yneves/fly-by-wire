import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkMap,
  compileAirspaceFile,
  compileAirspaceMission,
  compileFlightFile,
  computeMapSyncReport,
  computePreProofAirspaceIrHash,
  ControlTower,
  deriveFlightZonesFromMap,
  exportAirspaceSmtLib2,
  exportAirspaceTlaPlus,
  HttpTowerClient,
  parseAirspaceSource,
  parseSource,
  proveAirspace,
  runAirspaceMission,
  runFlight,
  startTowerServer,
  verifyAirspaceIrHash,
  verifyAirspaceProofHash,
} from '../src/index.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const BIN = path.join(ROOT, 'bin', 'fbw.ts');

function git(args: readonly string[], cwd: string): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@fbw.local', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeGitRepo(prefix: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(['init', '-b', 'main'], dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(['add', '-A'], dir);
  git(['commit', '-m', 'init'], dir);
  return dir;
}

function makeCompiledMap(src: string) {
  const parsed = parseSource(src, 'repo.map.fbw');
  const m = parsed.maps[0];
  if (!m) throw new Error('Expected map');
  const checked = checkMap(m);
  if (!checked.ok) throw new Error(checked.diagnostics.map((d) => d.message).join('; '));
  return checked.compiledMap;
}

function compileInlineAirspace(src: string) {
  const p = parseAirspaceSource(src);
  const air = p.airspaces[0];
  const mis = p.missions[0];
  if (!air || !mis) throw new Error('Expected airspace and mission');
  return compileAirspaceMission(air, mis);
}

describe('Fly-by-Wire v2.0 Closed-Loop Air Traffic Control, Tower & Multi-Airport Airspace', () => {
  it('1. enforces Control Tower spatial/causal separation (CLEARED / HOLD / HOLD_FOR_WAKE), TTL expiry, and refs/fbw/tower mirroring', async () => {
    const repo = makeGitRepo('fbw-tower-sep-', {
      'src/contracts/types.ts': 'export type Money = number;\n',
      'src/billing/charge.ts': 'import type { Money } from "../contracts/types.ts";\nexport const charge = (m: Money) => m;\n',
      'src/onboarding/welcome.ts': 'export const welcome = () => "hi";\n',
    });
    try {
      const tower = new ControlTower(repo);
      const baseSha = git(['rev-parse', 'HEAD'], repo);

      // Flight 1 acquires zone billing (upstream: contracts)
      const c1 = tower.requestClearance({
        flightId: 'f1',
        flightName: 'billing_fix',
        irHash: 'a'.repeat(64),
        mapHash: 'm1',
        baseSha,
        zones: ['billing'],
        upstreamZones: ['contracts'],
        ttlMs: 60_000,
      });
      expect(c1.decision).toBe('CLEARED');
      expect(c1.clearance).not.toBeNull();

      // Verify refs/fbw/tower mirrors live Tower state inside Git
      const gitRefJson = git(['show', 'refs/fbw/tower'], repo);
      const parsedRef = JSON.parse(gitRefJson) as { clearances: Array<{ flightId: string }> };
      expect(parsedRef.clearances.map((c) => c.flightId)).toEqual(['f1']);

      // Flight 2 on disjoint zone onboarding -> CLEARED in parallel!
      const c2 = tower.requestClearance({
        flightId: 'f2',
        flightName: 'onboarding_copy',
        irHash: 'b'.repeat(64),
        mapHash: 'm1',
        baseSha,
        zones: ['onboarding'],
        upstreamZones: [],
        ttlMs: 60_000,
      });
      expect(c2.decision).toBe('CLEARED');

      // Flight 3 overlapping billing -> HOLD!
      const c3 = tower.requestClearance({
        flightId: 'f3',
        flightName: 'billing_clash',
        irHash: 'c'.repeat(64),
        mapHash: 'm1',
        baseSha,
        zones: ['billing'],
        upstreamZones: ['contracts'],
      });
      expect(c3.decision).toBe('HOLD');
      expect(c3.blockers.map((b) => b.flightId)).toEqual(['f1']);

      // Flight 4 trying to mutate upstream zone `contracts` while `billing` is airborne -> HOLD_FOR_WAKE!
      const c4 = tower.requestClearance({
        flightId: 'f4',
        flightName: 'contract_change',
        irHash: 'd'.repeat(64),
        mapHash: 'm1',
        baseSha,
        zones: ['contracts'],
        upstreamZones: [],
      });
      expect(c4.decision).toBe('HOLD_FOR_WAKE');
      expect(c4.blockers.map((b) => b.flightId)).toEqual(['f1']);

      // Release f1 with LANDED -> posts LANDED NOTAM and unblocks f4!
      tower.releaseClearance('f1', 'LANDED', baseSha, ['billing']);
      const statusAfterRelease = tower.getStatus();
      expect(statusAfterRelease.notams.some((n) => n.kind === 'LANDED' && n.flightId === 'f1')).toBe(true);

      const c4Retry = tower.requestClearance({
        flightId: 'f4',
        flightName: 'contract_change',
        irHash: 'd'.repeat(64),
        mapHash: 'm1',
        baseSha,
        zones: ['contracts'],
        upstreamZones: [],
        ttlMs: 1_000,
      });
      expect(c4Retry.decision).toBe('CLEARED');

      // Downstream f5 requesting billing while contracts is active -> HOLD_FOR_WAKE!
      const c5 = tower.requestClearance({
        flightId: 'f5',
        flightName: 'billing_after_contract',
        irHash: 'e'.repeat(64),
        mapHash: 'm1',
        baseSha,
        zones: ['billing'],
        upstreamZones: ['contracts'],
      });
      expect(c5.decision).toBe('HOLD_FOR_WAKE');

      // Wait for f4 1s TTL to expire -> automatic pruning unblocks f5!
      await new Promise<void>((r) => setTimeout(r, 1_100));
      const c5AfterExpiry = tower.requestClearance({
        flightId: 'f5',
        flightName: 'billing_after_contract',
        irHash: 'e'.repeat(64),
        mapHash: 'm1',
        baseSha,
        zones: ['billing'],
        upstreamZones: ['contracts'],
      });
      expect(c5AfterExpiry.decision).toBe('CLEARED');
      expect(tower.store.readLog().some((e) => e.type === 'CLEARANCE_EXPIRED' && e.flightId === 'f4')).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('2. executes closed-loop VFR GO_AROUND on real Git repo: disjoint rebase, causal T3 re-verification, and bounded abort', async () => {
    const mapText = `
map app_map {
  zone contracts ["src/contracts/**"] tier contract
  zone billing   ["src/billing/**"]   tier internal depends [contracts]
  zone docs      ["docs/**"]          tier docs
  beacon det_b   kind det  covers [contracts, billing, docs]
  beacon cold_b  kind cold covers [contracts, billing, docs]
}
`;
    const envText = `envelope repo { tension <= 2 measure <= 200 loc budget <= $10.00 vote >= 2 dissimilar }`;

    // Scenario A: Disjoint VFR commit lands on main while flight is airborne -> REBASE_OK + GO_AROUND (disjoint_rebase) + LANDED!
    const repoA = makeGitRepo('fbw-vfr-disjoint-', {
      'repo.map.fbw': mapText,
      'repo.envelope.fbw': envText,
      'src/contracts/types.ts': 'export type Amt = number;\n',
      'src/billing/charge.ts': 'import type { Amt } from "../contracts/types.ts";\nexport const charge = (a: Amt) => a;\n',
      'docs/README.md': '# Docs\n',
      'flight.fbw': `
flight disjoint_vfr_flight in repo {
  destination billing_done on app_map {
    reach [billing]
    require beacons [det_b, cold_b]
    intent "Update billing while VFR human commits to disjoint docs zone"
    exclude ["none"]
  }
  lane edit_billing {
    owns ["src/billing/charge.ts"]
    budget $1.00
    cmd "echo 'export const tax = 1;' >> src/billing/charge.ts && (cd '${'__MAIN_REPO__'}' && echo 'vfr doc edit' >> docs/README.md && git add docs/README.md && git -c user.name=vfr -c user.email=vfr@local commit -m 'vfr: doc update')"
  }
  vote verify {
    quorum unanimous
    channel det  "true" beacon det_b
    channel cold "true" beacon cold_b blind
  }
  sequence {
    bar 1: edit_billing on limit(2) -> abort
    bar 2: verify on clash -> abort
    bar 3: ~soak(0s) >> land(serial, packet: diff) >> wake(subtract: none)
  }
}
`,
    });
    try {
      // Patch __MAIN_REPO__ placeholder into flight.fbw
      const flightPathA = path.join(repoA, 'flight.fbw');
      fs.writeFileSync(flightPathA, fs.readFileSync(flightPathA, 'utf8').replaceAll('__MAIN_REPO__', repoA), 'utf8');
      git(['add', 'flight.fbw'], repoA);
      git(['commit', '-m', 'wire main repo path'], repoA);

      const irA = compileFlightFile(flightPathA, {
        repoRoot: repoA,
        mapPath: path.join(repoA, 'repo.map.fbw'),
        envelopePath: path.join(repoA, 'repo.envelope.fbw'),
        prove: true,
        strictMap: true,
      });
      const resA = await runFlight(irA, {
        repoRoot: repoA,
        compiledMap: irA.map ?? null,
        adapter: 'shell',
        applyToRepo: true,
        noSoak: true,
        strictMap: true,
        requireProof: true,
        tower: 'local',
        maxGoArounds: 2,
      });
      expect(resA.status).toBe('LANDED');
      expect(resA.goArounds).toBe(1);
      expect(resA.events.some((e) => e.type === 'GO_AROUND' && e.mode === 'disjoint_rebase' && e.reVerifiedVotes.length === 0)).toBe(true);
      expect(resA.wakeReport?.mapSync?.ok).toBe(true);
      // Both VFR doc update AND flight billing edit are present on main!
      expect(fs.readFileSync(path.join(repoA, 'docs/README.md'), 'utf8')).toContain('vfr doc edit');
      expect(fs.readFileSync(path.join(repoA, 'src/billing/charge.ts'), 'utf8')).toContain('export const tax = 1;');
      // Tower clearance cleanly released
      expect(new ControlTower(repoA).getStatus().clearances).toHaveLength(0);
    } finally {
      fs.rmSync(repoA, { recursive: true, force: true });
    }

    // Scenario B: Causal upstream VFR commit touches `contracts` -> GO_AROUND (causal_reverify) re-runs vote beacons!
    const voteCounterFile = path.join(os.tmpdir(), `fbw-vfr-vote-count-${Date.now()}.txt`);
    const repoB = makeGitRepo('fbw-vfr-causal-', {
      'repo.map.fbw': mapText,
      'repo.envelope.fbw': envText,
      'src/contracts/types.ts': 'export type Amt = number;\n',
      'src/billing/charge.ts': 'import type { Amt } from "../contracts/types.ts";\nexport const charge = (a: Amt) => a;\n',
      'docs/README.md': '# Docs\n',
      'flight.fbw': `
flight causal_vfr_flight in repo {
  destination billing_done on app_map {
    reach [billing]
    require beacons [det_b, cold_b]
    intent "Update billing while VFR human changes upstream contracts"
    exclude ["none"]
  }
  lane edit_billing {
    owns ["src/billing/charge.ts"]
    budget $1.00
    cmd "echo 'export const fee = 2;' >> src/billing/charge.ts && (cd '__MAIN_REPO__' && echo 'export type Currency = string;' >> src/contracts/types.ts && git add src/contracts/types.ts && git -c user.name=vfr -c user.email=vfr@local commit -m 'vfr: upstream contract expand')"
  }
  vote verify {
    quorum unanimous
    channel det  "echo det >> '__VOTE_COUNT__'" beacon det_b
    channel cold "echo cold >> '__VOTE_COUNT__'" beacon cold_b blind
  }
  sequence {
    bar 1: edit_billing on limit(2) -> abort
    bar 2: verify on clash -> abort
    bar 3: ~soak(0s) >> land(serial, packet: diff) >> wake(subtract: none)
  }
}
`,
    });
    try {
      const flightPathB = path.join(repoB, 'flight.fbw');
      fs.writeFileSync(
        flightPathB,
        fs
          .readFileSync(flightPathB, 'utf8')
          .replaceAll('__MAIN_REPO__', repoB)
          .replaceAll('__VOTE_COUNT__', voteCounterFile),
        'utf8'
      );
      git(['add', 'flight.fbw'], repoB);
      git(['commit', '-m', 'wire causal repo'], repoB);

      const irB = compileFlightFile(flightPathB, {
        repoRoot: repoB,
        mapPath: path.join(repoB, 'repo.map.fbw'),
        envelopePath: path.join(repoB, 'repo.envelope.fbw'),
        prove: true,
        strictMap: true,
      });

      // With maxGoArounds: 0 -> MUST abort cleanly with E_GO_AROUND_EXHAUSTED (T5 repo unmutated for flight changes!)
      const headBeforeZero = git(['rev-parse', 'HEAD'], repoB);
      const resZero = await runFlight(irB, {
        repoRoot: repoB,
        compiledMap: irB.map ?? null,
        adapter: 'shell',
        applyToRepo: true,
        noSoak: true,
        strictMap: true,
        requireProof: true,
        tower: 'local',
        maxGoArounds: 0,
      });
      expect(resZero.status).toBe('ABORTED');
      if (resZero.status === 'ABORTED') {
        expect(resZero.reason).toContain('E_GO_AROUND_EXHAUSTED');
      }
      expect(fs.readFileSync(path.join(repoB, 'src/billing/charge.ts'), 'utf8')).not.toContain('export const fee = 2;');

      // Reset to clean base and run with maxGoArounds: 2 -> causal_reverify re-runs vote beacons & lands!
      git(['reset', '--hard', headBeforeZero], repoB);
      if (fs.existsSync(voteCounterFile)) fs.unlinkSync(voteCounterFile);

      const resB = await runFlight(irB, {
        repoRoot: repoB,
        compiledMap: irB.map ?? null,
        adapter: 'shell',
        applyToRepo: true,
        noSoak: true,
        strictMap: true,
        requireProof: true,
        tower: 'local',
        maxGoArounds: 2,
      });
      expect(resB.status).toBe('LANDED');
      expect(resB.goArounds).toBe(1);
      expect(
        resB.events.some(
          (e) =>
            e.type === 'GO_AROUND' &&
            e.mode === 'causal_reverify' &&
            e.affectedZones.includes('contracts') &&
            e.reVerifiedVotes.includes('verify')
        )
      ).toBe(true);
      // Vote channels ran TWICE (initial bar 2 + T3 go-around re-verification): 4 lines total!
      const voteLines = fs.readFileSync(voteCounterFile, 'utf8').trim().split('\n');
      expect(voteLines.length).toBe(4);
      expect(fs.readFileSync(path.join(repoB, 'src/contracts/types.ts'), 'utf8')).toContain('Currency');
      expect(fs.readFileSync(path.join(repoB, 'src/billing/charge.ts'), 'utf8')).toContain('export const fee = 2;');
    } finally {
      fs.rmSync(repoB, { recursive: true, force: true });
      if (fs.existsSync(voteCounterFile)) fs.unlinkSync(voteCounterFile);
    }
  });

  it('3. runs closed-loop map-sync advisor detecting undeclared edges, unmapped code files, unused depends, and empty zones', () => {
    const repo = makeGitRepo('fbw-mapsync-', {
      'src/a.ts': 'export const A = 1;\n',
      'src/b.ts': 'import { A } from "./a.ts";\nexport const B = A + 1;\n',
      'src/orphan.ts': 'export const ORPHAN = 99;\n',
    });
    try {
      const m = makeCompiledMap(`
        map drift_map {
          zone za ["src/a.ts"] tier contract
          zone zb ["src/b.ts"] tier internal depends [zc]
          zone zc ["src/missing.ts"] tier internal
        }
      `);
      const report = computeMapSyncReport(m, repo);
      expect(report.ok).toBe(false);
      expect(report.undeclaredEdges).toHaveLength(1);
      expect(report.undeclaredEdges[0]).toMatchObject({ fromZone: 'zb', toZone: 'za' });
      expect(report.unmappedCodeFiles).toEqual(['src/orphan.ts']);
      expect(report.emptyZones).toEqual(['zc']);
      expect(report.unusedDeclaredEdges).toEqual([{ fromZone: 'zb', toZone: 'zc' }]);
      expect(report.suggestions.map((s) => s.kind).sort()).toEqual([
        'add_depend',
        'map_file',
        'remove_empty_zone',
        'remove_unused_depend',
      ]);

      // Self-verification on @yneves/fbw's own repo.map.fbw -> clean ok=true, 0 unmapped code files!
      const selfMapSrc = fs.readFileSync(path.join(ROOT, 'examples', 'repo.map.fbw'), 'utf8');
      const selfReport = computeMapSyncReport(makeCompiledMap(selfMapSrc), ROOT);
      expect(selfReport.ok).toBe(true);
      expect(selfReport.undeclaredEdges).toHaveLength(0);
      expect(selfReport.emptyZones).toHaveLength(0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('4. serves loopback HTTP Control Tower with timing-safe Bearer auth and typed HttpTowerClient', async () => {
    const repo = makeGitRepo('fbw-tower-http-', { 'src/a.ts': 'export const A = 1;\n' });
    const tower = new ControlTower(repo);
    const handle = await startTowerServer(tower, { host: '127.0.0.1', port: 0, token: 'secret-atc-token' });
    try {
      // Unauthenticated request rejected with 401
      const unauth = await fetch(`${handle.url}/status`);
      expect(unauth.status).toBe(401);

      const client = new HttpTowerClient(handle.url, 'secret-atc-token');
      const st0 = await client.getStatus();
      expect(st0.ok).toBe(true);
      expect(st0.state.clearances).toHaveLength(0);

      const c1 = await client.requestClearance({
        flightId: 'http-f1',
        flightName: 'f1',
        irHash: '1'.repeat(64),
        mapHash: null,
        baseSha: git(['rev-parse', 'HEAD'], repo),
        zones: ['core'],
        upstreamZones: [],
      });
      expect(c1.ok).toBe(true);
      expect(c1.decision).toBe('CLEARED');

      // Overlapping zone over HTTP -> HOLD (409 -> ok: false)
      const c2 = await client.requestClearance({
        flightId: 'http-f2',
        flightName: 'f2',
        irHash: '2'.repeat(64),
        mapHash: null,
        baseSha: git(['rev-parse', 'HEAD'], repo),
        zones: ['core'],
        upstreamZones: [],
      });
      expect(c2.ok).toBe(false);
      expect(c2.decision).toBe('HOLD');

      const n = await client.postNotam({
        kind: 'ADVISORY',
        flightId: 'http-f1',
        headSha: null,
        zones: ['core'],
        summary: 'Scheduled maintenance',
      });
      expect(n.ok).toBe(true);

      const rel = await client.releaseClearance('http-f1', 'LANDED', git(['rev-parse', 'HEAD'], repo), ['core']);
      expect(rel.ok).toBe(true);
      expect((await client.getStatus()).state.clearances).toHaveLength(0);
    } finally {
      await handle.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('5. compiles and proves examples/airspace.fbw (T7-T9), exports TLA+/SMT2, and refutes broken airways, over-budget, cycles, and tampering', () => {
    const ir = compileAirspaceFile(path.join(ROOT, 'examples', 'airspace.fbw'));
    expect(verifyAirspaceIrHash(ir).irHash).toBe(ir.irHash);
    expect(ir.mission.slotOrder).toEqual(['schemas', 'payments', 'web']);
    expect(ir.mission.waves.map((w) => w.legs)).toEqual([['schemas_expand'], ['payments_v2'], ['web_checkout']]);

    const proof = proveAirspace(ir);
    expect(proof.status).toBe('PROVEN');
    expect(verifyAirspaceProofHash(proof)).toBe(true);
    expect(proof.theorems.map((t) => [t.id, t.status])).toEqual([
      ['T7_BACKWARD_COMPAT_AIRWAY', 'PROVEN'],
      ['T8_DEADLOCK_FREE_SLOTS', 'PROVEN'],
      ['T9_MIXED_TRAFFIC_CONTAINMENT', 'PROVEN'],
    ]);
    expect(proof.bounds.worstCaseCostUsd).toBe(45);

    const tla = exportAirspaceTlaPlus(ir, proof);
    expect(tla.moduleName).toBe('checkout_v2_AirspaceProof');
    expect(tla.tla).toContain('InvBackwardCompatAirway');
    expect(tla.tla).toContain('InvDeadlockFreeSlots');
    expect(tla.tla).toContain('InvMixedTrafficContainment');
    expect(tla.cfg).toContain('Termination');

    const smt = exportAirspaceSmtLib2(ir, proof);
    expect(smt).toContain('(set-logic QF_LIA)');
    expect(smt).toContain('(check-sat)');

    // Refute T7: non-leaf upstream leg with no compat_cmd and no alternate!
    const badT7 = parseAirspaceSource(`
      airspace a {
        airport up repo "up" map "repo.map.fbw"
        airport dn repo "dn" map "repo.map.fbw" depends [up via "v1"]
      }
      mission m over a {
        budget <= $20.00
        leg l_up on up { flight "f.fbw" airway leaf budget $5.00 }
        leg l_dn on dn { flight "f.fbw" airway leaf budget $5.00 }
        schedule auto_waves
      }
    `);
    const badT7Air = badT7.airspaces[0];
    const badT7Mis = badT7.missions[0];
    expect(badT7Air && badT7Mis).toBeTruthy();
    if (!badT7Air || !badT7Mis) return;
    const badT7Ir = compileAirspaceMission(badT7Air, badT7Mis);
    const badT7Proof = proveAirspace(badT7Ir);
    expect(badT7Proof.status).toBe('REFUTED');
    expect(badT7Proof.theorems.find((t) => t.id === 'T7_BACKWARD_COMPAT_AIRWAY')?.status).toBe('REFUTED');

    // Refute T8: worst-case cost (including breaking_with_alternate rollback cost) exceeds budget!
    const badT8 = parseAirspaceSource(`
      airspace a {
        airport up repo "up" map "repo.map.fbw"
        airport dn repo "dn" map "repo.map.fbw" depends [up via "v1"]
      }
      mission m over a {
        budget <= $15.00
        leg l_up on up { flight "f.fbw" airway breaking_with_alternate alternate "rev.fbw" budget $10.00 }
        leg l_dn on dn { flight "f.fbw" airway leaf budget $5.00 }
        schedule auto_waves
      }
    `);
    const badT8Air = badT8.airspaces[0];
    const badT8Mis = badT8.missions[0];
    expect(badT8Air && badT8Mis).toBeTruthy();
    if (!badT8Air || !badT8Mis) return;
    const badT8Ir = compileAirspaceMission(badT8Air, badT8Mis);
    const badT8Proof = proveAirspace(badT8Ir);
    expect(badT8Proof.status).toBe('REFUTED');
    expect(badT8Proof.theorems.find((t) => t.id === 'T8_DEADLOCK_FREE_SLOTS')?.status).toBe('REFUTED');
    expect(badT8Proof.bounds.worstCaseCostUsd).toBe(25); // 10 (up) + 5 (dn) + 10 (rollback up) = $25 > $15

    // Reject airport dependency cycle -> E_AIRSPACE_CYCLE
    const cyc = parseAirspaceSource(`
      airspace c {
        airport a repo "a" map "repo.map.fbw" depends [b via "v1"]
        airport b repo "b" map "repo.map.fbw" depends [a via "v1"]
      }
      mission m over c {
        leg la on a { flight "f.fbw" airway leaf budget $1.00 }
        schedule auto_waves
      }
    `);
    const cycAir = cyc.airspaces[0];
    const cycMis = cyc.missions[0];
    expect(cycAir && cycMis).toBeTruthy();
    if (!cycAir || !cycMis) return;
    expect(() => compileAirspaceMission(cycAir, cycMis)).toThrow(/E_AIRSPACE_CYCLE/);

    // Reject path traversal in repo path -> E_LOCK_VIOLATION
    const trav = parseAirspaceSource(`
      airspace t {
        airport a repo "../../etc" map "repo.map.fbw"
      }
      mission m over t {
        leg la on a { flight "f.fbw" airway leaf budget $1.00 }
        schedule auto_waves
      }
    `);
    const travAir = trav.airspaces[0];
    const travMis = trav.missions[0];
    expect(travAir && travMis).toBeTruthy();
    if (!travAir || !travMis) return;
    expect(() => compileAirspaceMission(travAir, travMis)).toThrow(/E_LOCK_VIOLATION/);

    // Tampered IR hash rejected
    expect(() => verifyAirspaceIrHash({ ...ir, irHash: '0'.repeat(64) })).toThrow(/E_IR_TAMPERED/);
  });

  it('6. runs real 3-airport Git mission end-to-end: nominal LANDED, atomic EDCT HOLD rollback, and compensating alternate ROLLED_BACK', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-multi-airport-'));
    const initAirportRepo = (relDir: string, files: Record<string, string>): string => {
      const dir = path.join(ws, relDir);
      fs.mkdirSync(dir, { recursive: true });
      git(['init', '-b', 'main'], dir);
      for (const [f, c] of Object.entries(files)) {
        const abs = path.join(dir, f);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, c, 'utf8');
      }
      git(['add', '-A'], dir);
      git(['commit', '-m', 'init'], dir);
      return dir;
    };

    const envFbw = `envelope repo { tension <= 2 measure <= 200 loc budget <= $10.00 vote >= 2 dissimilar }`;
    const mapFbw = `
map airport_map {
  zone core ["src/**"] tier contract
  beacon det_b  kind det  covers [core]
  beacon cold_b kind cold covers [core]
}
`;
    const makeFlight = (name: string, cmd: string) => `
flight ${name} in repo {
  destination done on airport_map {
    reach [core]
    require beacons [det_b, cold_b]
    intent "Multi-airport leg ${name}"
    exclude ["none"]
  }
  lane work { owns ["src/index.ts"] budget $1.00 cmd "${cmd}" }
  vote verify {
    quorum unanimous
    channel det  "true" beacon det_b
    channel cold "true" beacon cold_b blind
  }
  sequence {
    bar 1: work on limit(1) -> abort
    bar 2: verify on clash -> abort
    bar 3: ~soak(0s) >> land(serial, packet: diff) >> wake(subtract: none)
  }
}
`;

    try {
      const schemasDir = initAirportRepo('repos/schemas', {
        'repo.envelope.fbw': envFbw,
        'repo.map.fbw': mapFbw,
        'src/index.ts': 'export const V = 1;\n',
        'flights/expand.fbw': makeFlight('schemas_expand', "echo 'export const V2 = 2;' >> src/index.ts"),
        'flights/revert.fbw': makeFlight('schemas_revert', "echo 'export const V = 1;' > src/index.ts"),
      });
      const paymentsDir = initAirportRepo('repos/payments', {
        'repo.envelope.fbw': envFbw,
        'repo.map.fbw': mapFbw,
        'src/index.ts': 'export const PAY = 1;\n',
        'flights/pay.fbw': makeFlight('payments_impl', "echo 'export const PAY2 = 2;' >> src/index.ts"),
        'flights/pay_fail.fbw': makeFlight('payments_fail', 'exit 1'),
      });
      const webDir = initAirportRepo('repos/web', {
        'repo.envelope.fbw': envFbw,
        'repo.map.fbw': mapFbw,
        'src/index.ts': 'export const WEB = 1;\n',
        'flights/web.fbw': makeFlight('web_ui', "echo 'export const WEB2 = 2;' >> src/index.ts"),
      });

      const airspaceGoodPath = path.join(ws, 'good.airspace.fbw');
      fs.writeFileSync(
        airspaceGoodPath,
        `
airspace demo {
  airport schemas  repo "repos/schemas"  map "repo.map.fbw" envelope "repo.envelope.fbw"
  airport payments repo "repos/payments" map "repo.map.fbw" envelope "repo.envelope.fbw" depends [schemas via "pkg:schemas"]
  airport web      repo "repos/web"      map "repo.map.fbw" envelope "repo.envelope.fbw" depends [payments via "api:pay"]
}
mission ship_all over demo {
  budget <= $20.00
  max_go_arounds <= 2
  slot_ttl 5m
  leg l_schemas on schemas {
    flight "flights/expand.fbw"
    airway expand_only
    compat_cmd "true"
    publish_cmd "mkdir -p dist && echo ok > dist/contract.json"
    artifact "dist/contract.json"
    alternate "flights/revert.fbw"
    budget $5.00
  }
  leg l_payments on payments {
    flight "flights/pay.fbw"
    airway expand_only
    compat_cmd "true"
    budget $5.00
  }
  leg l_web on web {
    flight "flights/web.fbw"
    airway leaf
    budget $5.00
  }
  schedule auto_waves(mode: topological)
}
`,
        'utf8'
      );

      const goodIr = compileAirspaceFile(airspaceGoodPath);

      // (A) Atomic EDCT Slot Hold: pre-hold `payments` -> mission MUST hold & release `schemas` slot atomically!
      const payTower = new ControlTower(paymentsDir);
      const blocker = payTower.requestClearance({
        flightId: 'other-pilot',
        flightName: 'other',
        irHash: 'f'.repeat(64),
        mapHash: null,
        baseSha: git(['rev-parse', 'HEAD'], paymentsDir),
        zones: ['core'],
        upstreamZones: [],
      });
      expect(blocker.decision).toBe('CLEARED');

      const heldRes = await runAirspaceMission(goodIr, {
        airspaceRoot: ws,
        adapter: 'shell',
        applyToRepo: true,
        noSoak: true,
        strictMap: true,
        requireProof: true,
      });
      expect(heldRes.status).toBe('ABORTED');
      expect(heldRes.reason).toContain('E_TOWER_HOLD');
      // `schemas` slot booked earlier in topological order MUST have been released cleanly!
      expect(new ControlTower(schemasDir).getStatus().clearances).toHaveLength(0);
      payTower.releaseClearance('other-pilot', 'RELEASED');

      // (B) Nominal 3-airport run -> LANDED across all 3 real Git repos!
      const landedRes = await runAirspaceMission(goodIr, {
        airspaceRoot: ws,
        adapter: 'shell',
        applyToRepo: true,
        noSoak: true,
        strictMap: true,
        requireProof: true,
      });
      expect(landedRes.status).toBe('LANDED');
      expect(landedRes.legs.every((l) => l.status === 'LANDED')).toBe(true);
      expect(fs.readFileSync(path.join(schemasDir, 'src/index.ts'), 'utf8')).toContain('V2 = 2');
      expect(fs.existsSync(path.join(schemasDir, 'dist/contract.json'))).toBe(true);
      expect(fs.readFileSync(path.join(paymentsDir, 'src/index.ts'), 'utf8')).toContain('PAY2 = 2');
      expect(fs.readFileSync(path.join(webDir, 'src/index.ts'), 'utf8')).toContain('WEB2 = 2');
      expect(new ControlTower(schemasDir).getStatus().clearances).toHaveLength(0);
      expect(new ControlTower(paymentsDir).getStatus().clearances).toHaveLength(0);
      expect(new ControlTower(webDir).getStatus().clearances).toHaveLength(0);

      // (C) Downstream failure triggers compensating `alternate` rollback flight on landed upstream `schemas`!
      const rollbackAirspacePath = path.join(ws, 'rollback.airspace.fbw');
      fs.writeFileSync(
        rollbackAirspacePath,
        `
airspace demo {
  airport schemas  repo "repos/schemas"  map "repo.map.fbw" envelope "repo.envelope.fbw"
  airport payments repo "repos/payments" map "repo.map.fbw" envelope "repo.envelope.fbw" depends [schemas via "pkg:schemas"]
}
mission rollback_test over demo {
  budget <= $20.00
  max_go_arounds <= 1
  slot_ttl 5m
  leg l_schemas on schemas {
    flight "flights/expand.fbw"
    airway breaking_with_alternate
    alternate "flights/revert.fbw"
    budget $5.00
  }
  leg l_payments on payments {
    flight "flights/pay_fail.fbw"
    airway leaf
    budget $5.00
  }
  schedule auto_waves
}
`,
        'utf8'
      );
      const rbIr = compileAirspaceFile(rollbackAirspacePath);
      const rbRes = await runAirspaceMission(rbIr, {
        airspaceRoot: ws,
        adapter: 'shell',
        applyToRepo: true,
        noSoak: true,
        strictMap: true,
        requireProof: true,
      });
      expect(rbRes.status).toBe('ROLLED_BACK');
      expect(rbRes.legs.find((l) => l.leg === 'l_schemas')?.status).toBe('ROLLED_BACK');
      expect(rbRes.legs.find((l) => l.leg === 'l_schemas')?.alternateStatus).toBe('LANDED');
      expect(rbRes.legs.find((l) => l.leg === 'l_payments')?.status).toBe('ABORTED');
      // `flights/revert.fbw` reverted `src/index.ts` cleanly!
      expect(fs.readFileSync(path.join(schemasDir, 'src/index.ts'), 'utf8').trim()).toBe('export const V = 1;');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, 20_000);

  it('7. supports v2.0 CLI subcommands: map-sync, tower status/notam, airspace check/prove/compile, and run --tower', () => {
    const syncOut = execFileSync(process.execPath, [BIN, 'map-sync', 'examples/repo.map.fbw', '--repo', '.', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    const syncJson = JSON.parse(syncOut) as { ok: boolean; undeclaredEdges: unknown[] };
    expect(syncJson.ok).toBe(true);
    expect(syncJson.undeclaredEdges).toHaveLength(0);

    const airProveOut = execFileSync(
      process.execPath,
      [BIN, 'airspace', 'prove', 'examples/airspace.fbw', '--json'],
      { cwd: ROOT, encoding: 'utf8' }
    );
    const airProof = JSON.parse(airProveOut) as { status: string; theorems: Array<{ id: string; status: string }> };
    expect(airProof.status).toBe('PROVEN');
    expect(airProof.theorems).toHaveLength(3);

    const tmpRepo = makeGitRepo('fbw-cli-tower-', { 'src/a.ts': 'export const X = 1;\n' });
    try {
      const notamOut = execFileSync(
        process.execPath,
        [BIN, 'tower', 'notam', 'Freeze auth zone', '--repo', tmpRepo, '--kind', 'FREEZE', '--zones', 'auth', '--json'],
        { cwd: ROOT, encoding: 'utf8' }
      );
      const notam = JSON.parse(notamOut) as { kind: string; zones: string[] };
      expect(notam.kind).toBe('FREEZE');
      expect(notam.zones).toEqual(['auth']);

      const stOut = execFileSync(process.execPath, [BIN, 'tower', 'status', '--repo', tmpRepo, '--json'], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      const st = JSON.parse(stOut) as { notams: unknown[] };
      expect(st.notams).toHaveLength(1);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('8. closes Round 1 blind-verify findings (FIND-01..FIND-10): anti-forgery, downstream/rename VFR, async runway lock, compat rollback, T8 rollback budget, wildcard zones, clearance hijack, IPv6/413/auth, bare after, and >32-leg BigInt mask', async () => {
    // FIND-01: Forged AirspaceIr (bogus irHash, forged isNonLeaf/upstream/slotOrder, forged REFUTED proof)
    const validIr = compileAirspaceFile(path.join(ROOT, 'examples', 'airspace.fbw'));
    await expect(runAirspaceMission({ ...validIr, irHash: '0'.repeat(64) }, { adapter: 'dry-run' })).rejects.toThrow(/E_IR_TAMPERED/);

    const forgedCore = {
      schema: validIr.schema,
      airspace: {
        ...validIr.airspace,
        airports: validIr.airspace.airports.map((a) => ({ ...a, upstream: [], downstream: [] })),
      },
      mission: {
        ...validIr.mission,
        slotOrder: [...validIr.mission.slotOrder].reverse(),
        legs: validIr.mission.legs.map((l) => ({ ...l, isNonLeaf: false })),
      },
    };
    const selfHashedForged = { ...forgedCore, irHash: computePreProofAirspaceIrHash(forgedCore) };
    expect(() => verifyAirspaceIrHash(selfHashedForged)).toThrow(/E_IR_TAMPERED/);
    expect(() => proveAirspace(selfHashedForged)).toThrow(/E_IR_TAMPERED/);

    const realProof = proveAirspace(validIr);
    const forgedRefutedProof = { ...realProof, status: 'REFUTED' as const };
    await expect(
      runAirspaceMission({ ...validIr, proof: forgedRefutedProof }, { adapter: 'dry-run', requireProof: true })
    ).rejects.toThrow(/E_IR_TAMPERED/);

    // FIND-02: Downstream VFR commit, git mv rename out of upstream zone, and rewound HEAD -> all GO_AROUND
    const repoVfr = makeGitRepo('fbw-f02-', {
      'src/contracts/types.ts': 'export type X = number;\n',
      'src/billing/charge.ts': 'import type { X } from "../contracts/types.ts";\nexport const c = (x: X) => x;\n',
      'docs/note.md': '# Note\n',
    });
    try {
      const m = makeCompiledMap(`
        map m2 {
          zone contracts ["src/contracts/**"] tier contract
          zone billing   ["src/billing/**"]   tier internal depends [contracts]
          zone docs      ["docs/**"]          tier docs
        }
      `);
      const tower = new ControlTower(repoVfr);
      const base1 = git(['rev-parse', 'HEAD'], repoVfr);

      // (a) VFR commits to downstream `billing` while flight owns upstream `contracts` -> GO_AROUND
      fs.appendFileSync(path.join(repoVfr, 'src/billing/charge.ts'), 'export const c2 = 2;\n');
      git(['add', '-A'], repoVfr);
      git(['commit', '-m', 'vfr downstream'], repoVfr);
      const assessDownstream = tower.checkTraffic({
        flightId: 'f-up',
        baseSha: base1,
        zones: ['contracts'],
        upstreamZones: [],
        locks: [],
        compiledMap: m,
        repoRoot: repoVfr,
      });
      expect(assessDownstream.status).toBe('GO_AROUND');
      expect(assessDownstream.affectedZones).toContain('billing');

      // (b) git mv src/contracts/types.ts -> docs/types.ts MUST NOT hide removed upstream file
      const base2 = git(['rev-parse', 'HEAD'], repoVfr);
      git(['mv', 'src/contracts/types.ts', 'docs/types.ts'], repoVfr);
      git(['commit', '-m', 'vfr rename out of contracts'], repoVfr);
      const assessRename = tower.checkTraffic({
        flightId: 'f-bill',
        baseSha: base2,
        zones: ['billing'],
        upstreamZones: ['contracts'],
        locks: [],
        compiledMap: m,
        repoRoot: repoVfr,
      });
      expect(assessRename.status).toBe('GO_AROUND');
      expect(assessRename.affectedZones).toContain('contracts');

      // (c) Rewound/non-ancestor HEAD -> GO_AROUND
      const base3 = git(['rev-parse', 'HEAD'], repoVfr);
      git(['reset', '--hard', base1], repoVfr);
      const assessRewind = tower.checkTraffic({
        flightId: 'f-rew',
        baseSha: base3,
        zones: ['billing'],
        upstreamZones: ['contracts'],
        locks: [],
        compiledMap: m,
        repoRoot: repoVfr,
      });
      expect(assessRewind.status).toBe('GO_AROUND');
      expect(assessRewind.changedZones).toContain('__history_rewritten__');

      // FIND-03: Concurrent in-process async withRunwayLock serializes without event-loop deadlock
      const order: string[] = [];
      const t0 = Date.now();
      await Promise.all([
        tower.withRunwayLock(async () => {
          order.push('a-start');
          await new Promise<void>((r) => setTimeout(r, 40));
          order.push('a-end');
        }),
        tower.withRunwayLock(async () => {
          order.push('b-start');
          await new Promise<void>((r) => setTimeout(r, 40));
          order.push('b-end');
        }),
      ]);
      expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
      expect(Date.now() - t0).toBeLessThan(2_000);

      // FIND-06: Leading-wildcard zone (*.json) MUST NOT falsely match src/billing/a.ts
      const wcMap = makeCompiledMap(`
        map wc {
          zone root_cfg   ["*.json"]           tier contract
          zone billing    ["src/billing/**"]   tier internal
          zone onboarding ["src/onboarding/**"] tier internal
        }
      `);
      expect(deriveFlightZonesFromMap([{ owns: ['src/billing/a.ts'] }], wcMap).zones).toEqual(['billing']);
      expect(deriveFlightZonesFromMap([{ owns: ['src/onboarding/b.ts'] }], wcMap).zones).toEqual(['onboarding']);

      // FIND-07: existingClearanceId hijack by another flight MUST be rejected (HOLD)
      const legit = tower.requestClearance({
        flightId: 'pilot-1',
        flightName: 'p1',
        irHash: 'a'.repeat(64),
        mapHash: null,
        baseSha: base1,
        zones: ['billing'],
        upstreamZones: [],
      });
      expect(legit.decision).toBe('CLEARED');
      const hijack = tower.requestClearance({
        flightId: 'hijacker-2',
        flightName: 'p2',
        irHash: 'b'.repeat(64),
        mapHash: null,
        baseSha: base1,
        zones: ['billing'],
        upstreamZones: [],
        existingClearanceId: legit.clearance?.id,
      });
      expect(hijack.decision).toBe('HOLD');
      expect(tower.getStatus().clearances[0]?.flightId).toBe('pilot-1');
      tower.releaseClearance('pilot-1', 'RELEASED');

      // FIND-08: IPv6 loopback ::1, HTTP 413 on >64KB body, non-loopback auth guard, empty token rejection
      await expect(startTowerServer(tower, { host: '0.0.0.0', port: 0 })).rejects.toThrow(/Bearer token/);
      await expect(startTowerServer(tower, { host: '127.0.0.1', port: 0, token: '' })).rejects.toThrow(/non-empty/);

      const ipv6Srv = await startTowerServer(tower, { host: '::1', port: 0, token: 'v6-secret' });
      try {
        expect(ipv6Srv.url).toMatch(/^http:\/\/\[::1\]:\d+$/);
        const okV6 = await fetch(`${ipv6Srv.url}/status`, { headers: { authorization: 'Bearer v6-secret' } });
        expect(okV6.status).toBe(200);
        const huge = await fetch(`${ipv6Srv.url}/notam`, {
          method: 'POST',
          headers: { authorization: 'Bearer v6-secret', 'content-type': 'application/json' },
          body: JSON.stringify({ summary: 'x'.repeat(70_000) }),
        });
        expect(huge.status).toBe(413);
      } finally {
        await ipv6Srv.close();
      }
    } finally {
      fs.rmSync(repoVfr, { recursive: true, force: true });
    }

    // FIND-04: (a) expand_only leg WITHOUT alternate whose compat_cmd fails MUST abort BEFORE mutating main!
    //          (b) expand_only leg WITH alternate whose publish_cmd fails AFTER landing MUST roll back main cleanly!
    const ws4 = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-f04-'));
    try {
      const sDir = path.join(ws4, 'repos/schemas');
      fs.mkdirSync(sDir, { recursive: true });
      git(['init', '-b', 'main'], sDir);
      const writeF = (rel: string, c: string) => {
        const abs = path.join(sDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, c, 'utf8');
      };
      writeF('repo.envelope.fbw', 'envelope repo { tension <= 2 measure <= 200 loc budget <= $10.00 vote >= 2 dissimilar }\n');
      writeF('repo.map.fbw', 'map m { zone core ["src/**"] tier contract beacon d kind det covers [core] beacon c kind cold covers [core] }\n');
      writeF('src/index.ts', 'export const SAFE = 1;\n');
      writeF(
        'flights/bad.fbw',
        `flight bad in repo { destination d on m { reach [core] require beacons [d, c] intent "x" exclude ["none"] } lane w { owns ["src/index.ts"] budget $1.00 cmd "echo 'export const BROKEN = 9;' >> src/index.ts" } vote v { quorum unanimous channel det "true" beacon d channel cold "true" beacon c blind } sequence { bar 1: w bar 2: v bar 3: ~soak(0s) >> land(serial, packet: diff) } }\n`
      );
      writeF(
        'flights/rev.fbw',
        `flight rev in repo { destination d on m { reach [core] require beacons [d, c] intent "r" exclude ["none"] } lane w { owns ["src/index.ts"] budget $1.00 cmd "echo 'export const SAFE = 1;' > src/index.ts" } vote v { quorum unanimous channel det "true" beacon d channel cold "true" beacon c blind } sequence { bar 1: w bar 2: v bar 3: ~soak(0s) >> land(serial, packet: diff) } }\n`
      );
      git(['add', '-A'], sDir);
      git(['commit', '-m', 'init'], sDir);
      const initHead4 = git(['rev-parse', 'HEAD'], sDir);

      // (a) expand_only WITHOUT alternate, compat_cmd fails -> main is NEVER mutated!
      const f04aParsed = parseAirspaceSource(`
        airspace a4 { airport schemas repo "repos/schemas" map "repo.map.fbw" envelope "repo.envelope.fbw" }
        mission m4a over a4 {
          budget <= $20.00
          leg l1 on schemas {
            flight "flights/bad.fbw"
            airway expand_only
            compat_cmd "exit 1"
            budget $5.00
          }
          schedule auto_waves
        }
      `);
      const f04aAir = f04aParsed.airspaces[0];
      const f04aMis = f04aParsed.missions[0];
      expect(f04aAir && f04aMis).toBeTruthy();
      if (f04aAir && f04aMis) {
        const f04aIr = compileAirspaceMission(f04aAir, f04aMis);
        expect(proveAirspace(f04aIr).status).toBe('PROVEN');
        const f04aRes = await runAirspaceMission(f04aIr, {
          airspaceRoot: ws4,
          adapter: 'shell',
          applyToRepo: true,
          noSoak: true,
          strictMap: true,
          requireProof: true,
        });
        expect(f04aRes.status).toBe('ABORTED');
        expect(f04aRes.reason).toContain('E_AIRWAY_BROKEN');
        expect(git(['rev-parse', 'HEAD'], sDir)).toBe(initHead4);
        expect(fs.readFileSync(path.join(sDir, 'src/index.ts'), 'utf8').trim()).toBe('export const SAFE = 1;');
        expect(new ControlTower(sDir).getStatus().clearances).toHaveLength(0);
      }

      // (b) expand_only WITH alternate whose publish_cmd fails AFTER landing -> rolled back cleanly!
      const f04bParsed = parseAirspaceSource(`
        airspace a4 { airport schemas repo "repos/schemas" map "repo.map.fbw" envelope "repo.envelope.fbw" }
        mission m4b over a4 {
          budget <= $20.00
          leg l1 on schemas {
            flight "flights/bad.fbw"
            airway expand_only
            compat_cmd "true"
            publish_cmd "exit 1"
            alternate "flights/rev.fbw"
            budget $5.00
          }
          schedule auto_waves
        }
      `);
      const f04bAir = f04bParsed.airspaces[0];
      const f04bMis = f04bParsed.missions[0];
      expect(f04bAir && f04bMis).toBeTruthy();
      if (f04bAir && f04bMis) {
        const f04bIr = compileAirspaceMission(f04bAir, f04bMis);
        const f04bRes = await runAirspaceMission(f04bIr, {
          airspaceRoot: ws4,
          adapter: 'shell',
          applyToRepo: true,
          noSoak: true,
          strictMap: true,
          requireProof: true,
        });
        expect(f04bRes.status).toBe('ROLLED_BACK');
        expect(f04bRes.legs[0]?.alternateStatus).toBe('LANDED');
        expect(fs.readFileSync(path.join(sDir, 'src/index.ts'), 'utf8').trim()).toBe('export const SAFE = 1;');
      }
    } finally {
      fs.rmSync(ws4, { recursive: true, force: true });
    }

    // FIND-05: expand_only + alternate rollback cost IS accounted in T8 budget bound
    const f05Parsed = parseAirspaceSource(`
      airspace a5 {
        airport up repo "up" map "repo.map.fbw"
        airport dn repo "dn" map "repo.map.fbw" depends [up via "v1"]
      }
      mission m5 over a5 {
        budget <= $20.00
        leg l1 on up { flight "f.fbw" airway expand_only compat_cmd "true" alternate "rev.fbw" budget $10.00 }
        leg l2 on dn { flight "f.fbw" airway leaf budget $5.00 }
        schedule auto_waves
      }
    `);
    const f05Air = f05Parsed.airspaces[0];
    const f05Mis = f05Parsed.missions[0];
    expect(f05Air && f05Mis).toBeTruthy();
    if (f05Air && f05Mis) {
      const p5 = proveAirspace(compileAirspaceMission(f05Air, f05Mis));
      expect(p5.status).toBe('REFUTED');
      expect(p5.bounds.worstCaseCostUsd).toBe(25);
    }

    // FIND-09: bare `after <ident>` parses cleanly matching SPEC.md
    const f09Parsed = parseAirspaceSource(`
      airspace a9 { airport a repo "a" map "repo.map.fbw" }
      mission m9 over a9 {
        leg l1 on a { flight "f1.fbw" airway expand_only compat_cmd "true" budget $1.00 }
        leg l2 on a { flight "f2.fbw" airway leaf after l1 budget $1.00 }
        schedule auto_waves
      }
    `);
    const f09Air = f09Parsed.airspaces[0];
    const f09Mis = f09Parsed.missions[0];
    expect(f09Air && f09Mis).toBeTruthy();
    if (f09Air && f09Mis) {
      const ir9 = compileAirspaceMission(f09Air, f09Mis);
      expect(ir9.mission.waves.map((w) => w.legs)).toEqual([['l1'], ['l2']]);
    }

    // FIND-10: 34-leg mission uses BigInt landedMask without 32-bit shift wraparound
    const airports34 = Array.from({ length: 34 }, (_, i) => `airport a${i} repo "r${i}" map "repo.map.fbw"`).join('\n');
    const legs34 = Array.from(
      { length: 34 },
      (_, i) =>
        `leg l${i} on a${i} { flight "f.fbw" airway leaf ${i === 0 ? 'alternate "rev.fbw" budget $100.00' : 'budget $1.00'} }`
    ).join('\n');
    const waves34 = Array.from({ length: 34 }, (_, i) => `wave ${i + 1}: l${i}`).join('\n');
    const f10Parsed = parseAirspaceSource(`
      airspace a34 { ${airports34} }
      mission m34 over a34 {
        budget <= $240.00
        max_go_arounds <= 0
        ${legs34}
        schedule { ${waves34} }
      }
    `);
    const f10Air = f10Parsed.airspaces[0];
    const f10Mis = f10Parsed.missions[0];
    expect(f10Air && f10Mis).toBeTruthy();
    if (f10Air && f10Mis) {
      const p34 = proveAirspace(compileAirspaceMission(f10Air, f10Mis));
      // leg 0 ($100 + $100 rollback) + legs 1..33 ($33) = $233 <= $240, NOT phantom double-counted leg 32!
      expect(p34.status).toBe('PROVEN');
      expect(p34.bounds.worstCaseCostUsd).toBe(233);
    }

    // FIND-11: Parallel wave alternate rollback cost MUST be charged in T8 (refutes $15 cap when $10+$5+$10=$25)
    const f11Parsed = parseAirspaceSource(`
      airspace a11 {
        airport a repo "a" map "repo.map.fbw"
        airport b repo "b" map "repo.map.fbw"
      }
      mission m11 over a11 {
        budget <= $15.00
        leg la on a { flight "f.fbw" airway leaf alternate "rev.fbw" budget $10.00 }
        leg lb on b { flight "f.fbw" airway leaf budget $5.00 }
        schedule auto_waves
      }
    `);
    const f11Air = f11Parsed.airspaces[0];
    const f11Mis = f11Parsed.missions[0];
    expect(f11Air && f11Mis).toBeTruthy();
    if (f11Air && f11Mis) {
      const p11 = proveAirspace(compileAirspaceMission(f11Air, f11Mis));
      expect(p11.status).toBe('REFUTED');
      expect(p11.bounds.worstCaseCostUsd).toBe(25);
    }

    // FIND-12: Zero-budget multi-wave mission longest-path DAG maxSteps covers full VFR -> FAIL path (K=5, not 4!)
    const f12Parsed = parseAirspaceSource(`
      airspace a12 {
        airport up repo "up" map "repo.map.fbw"
        airport dn repo "dn" map "repo.map.fbw" depends [up via "v1"]
      }
      mission m12 over a12 {
        max_go_arounds <= 1
        leg l1 on up { flight "f.fbw" airway expand_only compat_cmd "true" }
        leg l2 on dn { flight "f.fbw" airway leaf }
        schedule auto_waves
      }
    `);
    const f12Air = f12Parsed.airspaces[0];
    const f12Mis = f12Parsed.missions[0];
    expect(f12Air && f12Mis).toBeTruthy();
    if (f12Air && f12Mis) {
      const ir12 = compileAirspaceMission(f12Air, f12Mis);
      const p12 = proveAirspace(ir12);
      expect(p12.status).toBe('PROVEN');
      expect(p12.bounds.maxSteps).toBe(5);
      const smt12 = exportAirspaceSmtLib2(ir12, p12);
      expect(smt12).toContain('K=5');
    }

    // FIND-13: Non-string compatCmd / publishCmd in AirspaceIr throws clean FbwError('E_IR_INVALID')
    const badCompatCore = {
      schema: validIr.schema,
      airspace: validIr.airspace,
      mission: {
        ...validIr.mission,
        legs: validIr.mission.legs.map((l, idx) => (idx === 0 ? { ...l, compatCmd: 123 as unknown as string } : l)),
      },
    };
    const badCompatIr = { ...badCompatCore, irHash: computePreProofAirspaceIrHash(badCompatCore) };
    expect(() => verifyAirspaceIrHash(badCompatIr)).toThrow(/E_IR_INVALID/);

    // FIND-14: Overlapping synthetic __glob:* unmapped zones MUST conflict (HOLD) in ControlTower
    const repo14 = makeGitRepo('fbw-f14-', { 'scripts/deploy.ts': 'export const D = 1;\n' });
    try {
      const t14 = new ControlTower(repo14);
      const base14 = git(['rev-parse', 'HEAD'], repo14);
      const c14a = t14.requestClearance({
        flightId: 'g1',
        flightName: 'g1',
        irHash: 'a'.repeat(64),
        mapHash: null,
        baseSha: base14,
        zones: ['__glob:scripts/**'],
        upstreamZones: [],
      });
      expect(c14a.decision).toBe('CLEARED');
      const c14b = t14.requestClearance({
        flightId: 'g2',
        flightName: 'g2',
        irHash: 'b'.repeat(64),
        mapHash: null,
        baseSha: base14,
        zones: ['__glob:scripts/deploy.ts'],
        upstreamZones: [],
      });
      expect(c14b.decision).toBe('HOLD');
    } finally {
      fs.rmSync(repo14, { recursive: true, force: true });
    }
  }, 20_000);

  it('9. closes Round 3 blind-verify findings (FIND-15..FIND-18): non-apply compat/publish hygiene, upfront alternate validation, partial-rollback ABORTED status, and empty-zone/HTTP validation', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-r3-'));
    const mkAirport = (rel: string, files: Record<string, string>): string => {
      const dir = path.join(ws, rel);
      fs.mkdirSync(dir, { recursive: true });
      git(['init', '-b', 'main'], dir);
      for (const [f, c] of Object.entries(files)) {
        const abs = path.join(dir, f);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, c, 'utf8');
      }
      git(['add', '-A'], dir);
      git(['commit', '-m', 'init'], dir);
      return dir;
    };
    const envF = 'envelope repo { tension <= 2 measure <= 200 loc budget <= $10.00 vote >= 2 dissimilar }\n';
    const mapF = 'map m { zone core ["src/**"] tier contract beacon d kind det covers [core] beacon c kind cold covers [core] }\n';
    const mkFlight = (name: string, cmd: string) =>
      `flight ${name} in repo { destination d on m { reach [core] require beacons [d, c] intent "${name}" exclude ["none"] } lane w { owns ["src/index.ts"] budget $1.00 cmd "${cmd}" } vote v { quorum unanimous channel det "true" beacon d channel cold "true" beacon c blind } sequence { bar 1: w bar 2: v bar 3: ~soak(0s) >> land(serial, packet: diff) } }\n`;

    try {
      // FIND-15: applyToRepo: false MUST run compat_cmd in integrationWorktree AND MUST NOT execute publish_cmd in repoDir!
      const r15 = mkAirport('repos/r15', {
        'repo.envelope.fbw': envF,
        'repo.map.fbw': mapF,
        'src/index.ts': 'export const A = 1;\n',
        'flights/ok.fbw': mkFlight('f15', "echo 'export const B = 2;' >> src/index.ts"),
      });
      const res15a = await runAirspaceMission(
        compileInlineAirspace(`
        airspace a15 { airport r repo "repos/r15" map "repo.map.fbw" envelope "repo.envelope.fbw" }
        mission m15a over a15 {
          leg l1 on r { flight "flights/ok.fbw" airway expand_only compat_cmd "exit 1" publish_cmd "echo BAD > side.txt" budget $1.00 }
          schedule auto_waves
        }
      `),
        {
          airspaceRoot: ws,
          adapter: 'shell',
          applyToRepo: false,
          noSoak: true,
          strictMap: true,
          requireProof: true,
        }
      );
      expect(res15a.status).toBe('ABORTED');
      expect(res15a.reason).toContain('E_AIRWAY_BROKEN');
      expect(fs.existsSync(path.join(r15, 'side.txt'))).toBe(false);

      const res15b = await runAirspaceMission(
        compileInlineAirspace(`
        airspace a15 { airport r repo "repos/r15" map "repo.map.fbw" envelope "repo.envelope.fbw" }
        mission m15b over a15 {
          leg l1 on r { flight "flights/ok.fbw" airway expand_only compat_cmd "true" publish_cmd "echo MUTATED > side.txt" artifact "side.txt" budget $1.00 }
          schedule auto_waves
        }
      `),
        {
          airspaceRoot: ws,
          adapter: 'shell',
          applyToRepo: false,
          noSoak: true,
          strictMap: true,
          requireProof: true,
        }
      );
      expect(res15b.status).toBe('LANDED');
      expect(fs.existsSync(path.join(r15, 'side.txt'))).toBe(false);

      // FIND-16: Nonexistent alternatePath MUST fail upfront BEFORE Wave 1 mutates main!
      const r16u = mkAirport('repos/r16u', {
        'repo.envelope.fbw': envF,
        'repo.map.fbw': mapF,
        'src/index.ts': 'export const SAFE = 1;\n',
        'flights/up.fbw': mkFlight('up16', "echo 'export const BREAK = 9;' >> src/index.ts"),
      });
      mkAirport('repos/r16d', {
        'repo.envelope.fbw': envF,
        'repo.map.fbw': mapF,
        'src/index.ts': 'export const D = 1;\n',
        'flights/dn.fbw': mkFlight('dn16', 'exit 1'),
      });
      const init16 = git(['rev-parse', 'HEAD'], r16u);
      await expect(
        runAirspaceMission(
          compileInlineAirspace(`
        airspace a16 {
          airport up repo "repos/r16u" map "repo.map.fbw" envelope "repo.envelope.fbw"
          airport dn repo "repos/r16d" map "repo.map.fbw" envelope "repo.envelope.fbw" depends [up via "v1"]
        }
        mission m16 over a16 {
          leg l1 on up { flight "flights/up.fbw" airway breaking_with_alternate alternate "flights/DOES_NOT_EXIST.fbw" budget $2.00 }
          leg l2 on dn { flight "flights/dn.fbw" airway leaf budget $2.00 }
          schedule auto_waves
        }
      `),
          {
            airspaceRoot: ws,
            adapter: 'shell',
            applyToRepo: true,
            noSoak: true,
            strictMap: true,
            requireProof: true,
          }
        )
      ).rejects.toThrow();
      expect(git(['rev-parse', 'HEAD'], r16u)).toBe(init16);

      // FIND-17: Partial rollback failure across 2 upstream legs MUST return ABORTED (not ROLLED_BACK)!
      mkAirport('repos/c1', {
        'repo.envelope.fbw': envF,
        'repo.map.fbw': mapF,
        'src/index.ts': 'export const C1 = 1;\n',
        'flights/go.fbw': mkFlight('c1_go', "echo 'export const C1_B = 2;' >> src/index.ts"),
        'flights/rev.fbw': mkFlight('c1_rev', 'exit 1'),
      });
      mkAirport('repos/c2', {
        'repo.envelope.fbw': envF,
        'repo.map.fbw': mapF,
        'src/index.ts': 'export const C2 = 1;\n',
        'flights/go.fbw': mkFlight('c2_go', "echo 'export const C2_B = 2;' >> src/index.ts"),
        'flights/rev.fbw': mkFlight('c2_rev', "echo 'export const C2 = 1;' > src/index.ts"),
      });
      mkAirport('repos/c3', {
        'repo.envelope.fbw': envF,
        'repo.map.fbw': mapF,
        'src/index.ts': 'export const C3 = 1;\n',
        'flights/go.fbw': mkFlight('c3_fail', 'exit 1'),
      });
      const res17 = await runAirspaceMission(
        compileInlineAirspace(`
        airspace a17 {
          airport c1 repo "repos/c1" map "repo.map.fbw" envelope "repo.envelope.fbw"
          airport c2 repo "repos/c2" map "repo.map.fbw" envelope "repo.envelope.fbw" depends [c1 via "v1"]
          airport c3 repo "repos/c3" map "repo.map.fbw" envelope "repo.envelope.fbw" depends [c2 via "v2"]
        }
        mission m17 over a17 {
          budget <= $30.00
          leg l1 on c1 { flight "flights/go.fbw" airway breaking_with_alternate alternate "flights/rev.fbw" budget $2.00 }
          leg l2 on c2 { flight "flights/go.fbw" airway breaking_with_alternate alternate "flights/rev.fbw" budget $2.00 }
          leg l3 on c3 { flight "flights/go.fbw" airway leaf budget $2.00 }
          schedule auto_waves
        }
      `),
        {
          airspaceRoot: ws,
          adapter: 'shell',
          applyToRepo: true,
          noSoak: true,
          strictMap: true,
          requireProof: true,
        }
      );
      expect(res17.status).toBe('ABORTED');
      expect(res17.reason).toContain('rollback failed on [l1]');
      expect(res17.legs.find((l) => l.leg === 'l2')?.status).toBe('ROLLED_BACK');
      expect(res17.legs.find((l) => l.leg === 'l1')?.alternateStatus).toBe('ABORTED');

      // FIND-18: Empty-string zones MUST fall back to __repo_all__ (HOLD), and HTTP POST /clearance MUST return 400 on malformed upstreamZones/existingClearanceId
      const t18 = new ControlTower(r15);
      const base18 = git(['rev-parse', 'HEAD'], r15);
      const c18a = t18.requestClearance({
        flightId: 'f18-a',
        flightName: 'a',
        irHash: 'a'.repeat(64),
        mapHash: null,
        baseSha: base18,
        zones: ['billing'],
        upstreamZones: [],
      });
      expect(c18a.decision).toBe('CLEARED');
      const c18empty = t18.requestClearance({
        flightId: 'f18-empty',
        flightName: 'empty',
        irHash: 'b'.repeat(64),
        mapHash: null,
        baseSha: base18,
        zones: ['', '   '],
        upstreamZones: [],
      });
      expect(c18empty.decision).toBe('HOLD');

      const srv18 = await startTowerServer(t18, { host: '127.0.0.1', port: 0, token: 't18-tok' });
      try {
        const badUp = await fetch(`${srv18.url}/clearance`, {
          method: 'POST',
          headers: { authorization: 'Bearer t18-tok', 'content-type': 'application/json' },
          body: JSON.stringify({
            flightId: 'f18-http',
            flightName: 'h',
            irHash: 'c'.repeat(64),
            baseSha: base18,
            zones: ['web'],
            upstreamZones: 'billing',
          }),
        });
        expect(badUp.status).toBe(400);
        const badEx = await fetch(`${srv18.url}/clearance`, {
          method: 'POST',
          headers: { authorization: 'Bearer t18-tok', 'content-type': 'application/json' },
          body: JSON.stringify({
            flightId: 'f18-http2',
            flightName: 'h2',
            irHash: 'd'.repeat(64),
            baseSha: base18,
            zones: ['web'],
            existingClearanceId: 42,
          }),
        });
        expect(badEx.status).toBe(400);
      } finally {
        await srv18.close();
      }
      t18.releaseClearance('f18-a', 'RELEASED');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, 25_000);

  it('10. closes Round 4-6 blind-verify findings (FIND-19..FIND-27): wave worker try/catch rollback, preLandCmd without cadence land, forged proof parity, budget-free TLA+, --require-proof, symlinked roots, and REFUTED proof classification', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-r46-'));
    const mkAirport = (rel: string, files: Record<string, string>): string => {
      const dir = path.join(ws, rel);
      fs.mkdirSync(dir, { recursive: true });
      git(['init', '-b', 'main'], dir);
      for (const [f, c] of Object.entries(files)) {
        const abs = path.join(dir, f);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, c, 'utf8');
      }
      git(['add', '-A'], dir);
      git(['commit', '-m', 'init'], dir);
      return dir;
    };
    const envF = 'envelope repo { tension <= 2 measure <= 200 loc budget <= $10.00 vote >= 2 dissimilar }\n';
    const mapF = 'map m { zone core ["src/**"] tier contract beacon d kind det covers [core] beacon c kind cold covers [core] }\n';
    const mkFlight = (name: string, cmd: string) =>
      `flight ${name} in repo { destination d on m { reach [core] require beacons [d, c] intent "${name}" exclude ["none"] } lane w { owns ["src/index.ts"] budget $1.00 cmd "${cmd}" } vote v { quorum unanimous channel det "true" beacon d channel cold "true" beacon c blind } sequence { bar 1: w bar 2: v bar 3: ~soak(0s) >> land(serial, packet: diff) } }\n`;

    try {
      // FIND-19: Uncaught errors inside wave worker (e.g. symlink artifact E_LOCK_VIOLATION after landing)
      // MUST NOT bypass Step 5 compensating rollback!
      const r19 = mkAirport('repos/r19', {
        'repo.envelope.fbw': envF,
        'repo.map.fbw': mapF,
        'src/index.ts': 'export const SAFE19 = 1;\n',
        'flights/go.fbw': mkFlight('f19_go', "echo 'export const BROKEN19 = 9;' >> src/index.ts"),
        'flights/rev.fbw': mkFlight('f19_rev', "echo 'export const SAFE19 = 1;' > src/index.ts"),
      });
      const res19 = await runAirspaceMission(
        compileInlineAirspace(`
        airspace a19 { airport r repo "repos/r19" map "repo.map.fbw" envelope "repo.envelope.fbw" }
        mission m19 over a19 {
          budget <= $20.00
          leg l1 on r {
            flight "flights/go.fbw"
            airway expand_only
            compat_cmd "true"
            publish_cmd "ln -s /etc/hosts bad-art.txt"
            artifact "bad-art.txt"
            alternate "flights/rev.fbw"
            budget $2.00
          }
          schedule auto_waves
        }
      `),
        {
          airspaceRoot: ws,
          adapter: 'shell',
          applyToRepo: true,
          noSoak: true,
          strictMap: true,
          requireProof: true,
        }
      );
      expect(res19.status).toBe('ROLLED_BACK');
      expect(res19.legs[0]?.alternateStatus).toBe('LANDED');
      expect(fs.readFileSync(path.join(r19, 'src/index.ts'), 'utf8').trim()).toBe('export const SAFE19 = 1;');

      // FIND-20: (a) Mission leg flight lacking `>> land(...)` MUST be rejected upfront with E_AIRWAY_BROKEN;
      //          (b) Direct runFlight with preLandCmd on a flight lacking `>> land(...)` MUST still execute preLandCmd!
      const r20 = mkAirport('repos/r20', {
        'repo.envelope.fbw': envF,
        'repo.map.fbw': mapF,
        'src/index.ts': 'export const X20 = 1;\n',
        'flights/noland.fbw': `
flight noland in repo {
  frame { intent "no land" exclude ["none"] disprove "none" }
  lane w { owns ["src/index.ts"] budget $1.00 cmd "echo 'export const Y20 = 2;' >> src/index.ts" }
  vote v { quorum unanimous channel det "true" channel cold "true" blind }
  sequence { bar 1: w bar 2: v }
}
`,
      });
      await expect(
        runAirspaceMission(
          compileInlineAirspace(`
          airspace a20 { airport r repo "repos/r20" map "repo.map.fbw" envelope "repo.envelope.fbw" }
          mission m20 over a20 {
            leg l1 on r { flight "flights/noland.fbw" airway expand_only compat_cmd "exit 1" budget $1.00 }
            schedule auto_waves
          }
        `),
          { airspaceRoot: ws, adapter: 'shell', applyToRepo: true, noSoak: true }
        )
      ).rejects.toThrow(/E_AIRWAY_BROKEN/);

      const noLandIr = compileFlightFile(path.join(r20, 'flights/noland.fbw'), {
        repoRoot: r20,
        envelopePath: path.join(r20, 'repo.envelope.fbw'),
      });
      const noLandRun = await runFlight(noLandIr, {
        repoRoot: r20,
        adapter: 'shell',
        noSoak: true,
        preLandCmd: 'exit 1',
      });
      expect(noLandRun.status).toBe('ABORTED');
      if (noLandRun.status === 'ABORTED') {
        expect(noLandRun.reason).toContain('E_AIRWAY_BROKEN');
      }

      // FIND-21 & FIND-24: verifyAirspaceIrHash, airspace check, and airspace compile MUST reject
      // BOTH naive AND self-hashed forged embedded airspace-proof/v2 certificates!
      const ir21 = compileInlineAirspace(`
        airspace a21 {
          airport u repo "u" map "m.fbw"
          airport d repo "d" map "m.fbw" depends [u via "v1"]
        }
        mission m21 over a21 {
          leg l1 on u { flight "f.fbw" airway leaf budget $1.00 }
          leg l2 on d { flight "f.fbw" airway leaf budget $1.00 }
          schedule auto_waves
        }
      `);
      const realRefuted = proveAirspace(ir21);
      expect(realRefuted.status).toBe('REFUTED');
      expect(() =>
        verifyAirspaceIrHash({ ...ir21, proof: { ...realRefuted, status: 'PROVEN', proofHash: '0'.repeat(64) } })
      ).toThrow(/E_IR_TAMPERED/);

      const stableJson = (v: unknown): string => {
        if (v === null || typeof v !== 'object') return JSON.stringify(v);
        if (Array.isArray(v)) return `[${v.map((x) => stableJson(x)).join(',')}]`;
        const rec = v as Record<string, unknown>;
        return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
      };
      const forgedCore = {
        ...realRefuted,
        status: 'PROVEN' as const,
        theorems: realRefuted.theorems.map((t) => ({ ...t, status: 'PROVEN' as const })),
        counterexamples: [],
      };
      const { proofHash: _dropHash, ...forgedNoHash } = forgedCore;
      const forgedSelfHashedProof = {
        ...forgedNoHash,
        proofHash: crypto.createHash('sha256').update(stableJson(forgedNoHash)).digest('hex'),
      };
      expect(verifyAirspaceProofHash(forgedSelfHashedProof)).toBe(true);
      expect(() => verifyAirspaceIrHash({ ...ir21, proof: forgedSelfHashedProof })).toThrow(/E_IR_TAMPERED/);

      const forgedIrPath = path.join(ws, 'forged-t7.ir.json');
      fs.writeFileSync(forgedIrPath, `${JSON.stringify({ ...ir21, proof: forgedSelfHashedProof }, null, 2)}\n`, 'utf8');
      const forgedCheckRes = spawnSync(process.execPath, [BIN, 'airspace', 'check', forgedIrPath], {
        encoding: 'utf8',
      });
      expect(forgedCheckRes.status).not.toBe(0);
      expect(`${forgedCheckRes.stdout}${forgedCheckRes.stderr}`).toContain('E_IR_TAMPERED');

      const forgedCompileRes = spawnSync(
        process.execPath,
        [BIN, 'airspace', 'compile', forgedIrPath, '--out', path.join(ws, 'recompiled.ir.json')],
        { encoding: 'utf8' }
      );
      expect(forgedCompileRes.status).not.toBe(0);
      expect(`${forgedCompileRes.stdout}${forgedCompileRes.stderr}`).toContain('E_IR_TAMPERED');

      // FIND-23: fbw airspace check --require-proof MUST fail on refuted missions and emit proof metadata on valid ones
      const badT7Path = path.join(ws, 'bad-t7.airspace.fbw');
      fs.writeFileSync(
        badT7Path,
        `airspace a23 {
          airport u repo "u" map "m.fbw"
          airport d repo "d" map "m.fbw" depends [u via "v1"]
        }
        mission m23 over a23 {
          leg l1 on u { flight "f.fbw" airway leaf budget $1.00 }
          leg l2 on d { flight "f.fbw" airway leaf budget $1.00 }
          schedule auto_waves
        }\n`,
        'utf8'
      );
      const badCheckRes = spawnSync(process.execPath, [BIN, 'airspace', 'check', badT7Path, '--require-proof'], {
        encoding: 'utf8',
      });
      expect(badCheckRes.status).not.toBe(0);
      expect(`${badCheckRes.stdout}${badCheckRes.stderr}`).toContain('E_AIRSPACE_PROOF_FAILED');

      const goodCheckRes = spawnSync(
        process.execPath,
        [BIN, 'airspace', 'check', path.join(ROOT, 'examples', 'airspace.fbw'), '--require-proof', '--json'],
        { encoding: 'utf8' }
      );
      expect(goodCheckRes.status).toBe(0);
      const goodCheckJson = JSON.parse(goodCheckRes.stdout) as { ok: boolean; proofStatus: string; proofHash: string };
      expect(goodCheckJson.ok).toBe(true);
      expect(goodCheckJson.proofStatus).toBe('PROVEN');
      expect(goodCheckJson.proofHash).toMatch(/^[a-f0-9]{64}$/);

      // FIND-22: exportAirspaceTlaPlus for a budget-free mission MUST NOT write negative constants in .cfg!
      const ir22 = compileInlineAirspace(`
        airspace a22 { airport u repo "u" map "m.fbw" }
        mission no_budget over a22 {
          leg l1 on u { flight "f.fbw" airway leaf }
          schedule auto_waves
        }
      `);
      const tla22 = exportAirspaceTlaPlus(ir22, proveAirspace(ir22));
      expect(tla22.cfg).not.toContain('BudgetCapMicroUsd');
      expect(tla22.cfg).not.toContain('-1');
      expect(tla22.tla).toContain('HasBudgetCap == FALSE');

      // FIND-25 & FIND-26: symlinked workspace/repo root MUST allow repo "." and wake(distill: "./...")
      // while STILL rejecting real/dangling symlinks strictly inside the root!
      const symTarget = path.join(ws, 'real-sym-repo');
      fs.mkdirSync(symTarget, { recursive: true });
      git(['init', '-b', 'main'], symTarget);
      fs.mkdirSync(path.join(symTarget, 'src'), { recursive: true });
      fs.mkdirSync(path.join(symTarget, 'flights'), { recursive: true });
      fs.writeFileSync(path.join(symTarget, 'src/a.ts'), 'export const a = 1;\n', 'utf8');
      fs.writeFileSync(
        path.join(symTarget, 'repo.map.fbw'),
        `map sym_map {
          zone core ["src/a.ts"] tier internal
          beacon unit kind det covers [core]
          beacon cold_b kind cold covers [core]
        }\n`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(symTarget, 'repo.envelope.fbw'),
        `envelope sym_env { tension <= 2  measure <= 200 loc  budget <= $10.00  vote >= 2 dissimilar }\n`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(symTarget, 'flights/leg.fbw'),
        `flight sym_leg in sym_env {
          destination d on sym_map { reach [core] require beacons [unit, cold_b] intent "sym root test" exclude ["none"] }
          lane w { agent "c" owns ["src/a.ts"] budget $1.00 cmd "node -e \\"require('node:fs').writeFileSync('src/a.ts', 'export const a = 2;\\\\n')\\"" }
          vote v { quorum unanimous  channel det "true" beacon unit  channel cold "true" beacon cold_b blind }
          sequence {
            bar 1: w
            bar 2: v
            bar 3: ~soak(1s) >> land(serial, packet: ast) >> wake(subtract: unused, distill: "./docs/regressions")
          }
        }\n`,
        'utf8'
      );
      git(['add', '.'], symTarget);
      git(['commit', '-m', 'init sym repo'], symTarget);

      const symLinkRoot = path.join(ws, 'symlinked-root');
      fs.symlinkSync(symTarget, symLinkRoot, 'dir');

      const ir25 = compileInlineAirspace(`
        airspace sym_as {
          airport self repo "." map "repo.map.fbw" envelope "repo.envelope.fbw"
        }
        mission sym_m over sym_as {
          leg l1 on self { flight "flights/leg.fbw" airway leaf budget $2.00 }
          schedule auto_waves
        }
      `);
      const res25 = await runAirspaceMission(ir25, {
        airspaceRoot: symLinkRoot,
        adapter: 'shell',
        applyToRepo: true,
        noSoak: true,
      });
      expect(res25.status).toBe('LANDED');
      expect(fs.readFileSync(path.join(symTarget, 'src/a.ts'), 'utf8')).toContain('a = 2');

      // Verify real AND dangling symlinks strictly inside the symlinked root are STILL rejected!
      fs.symlinkSync('/etc/passwd', path.join(symTarget, 'escape-link'));
      const ir25Escape = compileInlineAirspace(`
        airspace sym_as_escape {
          airport self repo "." map "repo.map.fbw" envelope "repo.envelope.fbw"
        }
        mission sym_m_escape over sym_as_escape {
          leg l1 on self { flight "flights/leg.fbw" airway leaf artifact "escape-link" budget $2.00 }
          schedule auto_waves
        }
      `);
      const res25Escape = await runAirspaceMission(ir25Escape, {
        airspaceRoot: symLinkRoot,
        adapter: 'shell',
        applyToRepo: true,
        noSoak: true,
      });
      expect(res25Escape.status).toBe('ABORTED');
      expect(res25Escape.legs[0]?.reason ?? '').toContain('symlink');

      fs.symlinkSync('/nonexistent-dangling-target', path.join(symTarget, 'dangling-repo'));
      const ir25Dangling = compileInlineAirspace(`
        airspace sym_as_dangling {
          airport d repo "dangling-repo" map "repo.map.fbw"
        }
        mission sym_m_dangling over sym_as_dangling {
          leg l1 on d { flight "flights/leg.fbw" airway leaf budget $1.00 }
          schedule auto_waves
        }
      `);
      await expect(
        runAirspaceMission(ir25Dangling, { airspaceRoot: symLinkRoot, adapter: 'dry-run', noSoak: true })
      ).rejects.toThrow(/E_LOCK_VIOLATION/);

      // FIND-27: authentic untampered REFUTED embedded proof MUST throw E_AIRSPACE_PROOF_FAILED (not E_IR_TAMPERED),
      // while a tampered/forged proof still throws E_IR_TAMPERED!
      await expect(
        runAirspaceMission({ ...ir21, proof: realRefuted }, { airspaceRoot: ws, adapter: 'dry-run', noSoak: true })
      ).rejects.toThrow(/E_AIRSPACE_PROOF_FAILED/);
      await expect(
        runAirspaceMission({ ...ir21, proof: forgedSelfHashedProof }, { airspaceRoot: ws, adapter: 'dry-run', noSoak: true })
      ).rejects.toThrow(/E_IR_TAMPERED/);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, 25_000);
});

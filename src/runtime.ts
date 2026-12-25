import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDryRunAdapter, createHumanAdapter, createShellAdapter } from './adapters.ts';
import { FbwError } from './errors.ts';
import { formatFbwTrailers, writeCommitProofNote } from './git-native.ts';
import { matchGlob } from './globs.ts';
import { computePreProofIrHash, validateCompiledIr, verifyIrHash } from './ir.ts';
import { computeMapSyncReport, groundMapToRepo } from './map.ts';
import { proveFlight, verifyProofHash } from './prover.ts';
import { FlightRecorder } from './recorder.ts';
import { ControlTower, deriveFlightZonesFromMap, GitRemoteCasTowerStore } from './tower.ts';
import {
  createWorktree,
  extractAstSymbolsDelta,
  finalizeLaneCommit,
  findUnusedExports,
  getChangedFiles,
  getHeadAgeMs,
  git,
  hashError,
  measureDiffLoc,
  removeWorktree,
  runCleanCommand,
  snapshotLocks,
  verifyLocks,
} from './sandbox.ts';
import type {
  AstSymbolsDelta,
  BarIr,
  BlastTier,
  CommandResult,
  DiffLocMeasurement,
  FailureClass,
  FlightIr,
  HandlerEvent,
  HandlerIr,
  LaneIr,
  PulseIr,
  ResolvedBarKind,
  RiskPacket,
  RunFlightOptions,
  RunFlightResult,
  ShockPhase,
  TowerClearance,
  TowerController,
  VoteIr,
  WakeReport,
} from './types.ts';

interface LaneCommitRecord {
  readonly key: string;
  readonly bar: number;
  readonly lane: string;
  readonly sha: string | null;
  integratedSha?: string;
  integratedFullSha?: string;
  readonly worktree: string | null;
  readonly files: string[];
  readonly loc: number;
  readonly added: number;
  readonly deleted: number;
  readonly astDelta: AstSymbolsDelta;
  readonly kind: ResolvedBarKind;
}

interface BarCheckpoint {
  readonly ref: string | null;
  readonly commits: Map<string, LaneCommitRecord>;
}

type ExecuteLaneFailure = {
  readonly ok: false;
  readonly fatal: 'ABORTED' | 'MANUAL_HANDOFF';
  readonly reason: string;
};

type ExecuteLaneResult =
  | { readonly ok: true; readonly commitRecord: LaneCommitRecord }
  | ExecuteLaneFailure;

type ShockCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly retry: true }
  | { readonly ok: false; readonly retry: false; readonly result: ExecuteLaneFailure };

function classifyBlastTier(files: readonly string[], totalLoc: number): BlastTier {
  if (files.length === 0) return 'T0-none';
  if (files.some((f) => /(?:auth|security|schema|migration|crypto|nginx|contract)/i.test(f))) {
    return 'T3-contract-security';
  }
  if (totalLoc > 200 || files.length > 5) return 'T2-internal-broad';
  if (files.every((f) => /\.(?:md|txt|cff|bib)$/i.test(f))) return 'T0-docs';
  return 'T1-internal-narrow';
}

function findHandler(bar: BarIr, eventName: HandlerEvent): HandlerIr | null {
  return bar.handlers.find((h) => h.event === eventName) ?? null;
}

function parseKillRatePercent(output: string): number | null {
  const s = String(output ?? '');
  const named = s.match(/kill[_ -]?rate\s*[=:]\s*(\d+(?:\.\d+)?)\s*%/i);
  if (named?.[1] !== undefined) return Number(named[1]);
  const pct = s.match(/(\d+(?:\.\d+)?)\s*%/);
  return pct?.[1] !== undefined ? Number(pct[1]) : null;
}

function realpathDeepestAncestor(targetPath: string): string {
  let cur = path.resolve(targetPath);
  const tail: string[] = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const realBase = fs.realpathSync(cur);
  return path.join(realBase, ...tail);
}

function isRealPathInside(rootDir: string, targetDir: string): boolean {
  const realRoot = fs.realpathSync(path.resolve(rootDir));
  const realTarget = realpathDeepestAncestor(targetDir);
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function hasSymlinkComponentUnder(rootDir: string, relPath: string): boolean {
  const parts = String(relPath ?? '')
    .replaceAll('\\', '/')
    .split('/')
    .filter((p) => p.length > 0 && p !== '.');
  let cur: string;
  try {
    cur = fs.realpathSync(path.resolve(rootDir));
  } catch {
    cur = path.resolve(rootDir);
  }
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) {
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) return true;
      } catch {}
      break;
    }
    if (fs.lstatSync(cur).isSymbolicLink()) return true;
  }
  return false;
}

export async function runFlight(ir: FlightIr, opts: RunFlightOptions = {}): Promise<RunFlightResult> {
  const repoRoot = path.resolve(opts.repoRoot ?? process.cwd());
  const adapterName = opts.adapter ?? 'shell';
  if (adapterName !== 'shell' && adapterName !== 'dry-run') {
    throw new Error(`Unknown adapter "${String(adapterName)}" (expected "shell" or "dry-run")`);
  }
  const adapter = adapterName === 'dry-run' ? createDryRunAdapter() : createShellAdapter();
  const human = createHumanAdapter();
  const noSoak = Boolean(opts.noSoak);

  // 0. Cryptographically & structurally verify outer flight-ir/v1 integrity BEFORE using any IR fields or allocating logs/worktrees!
  verifyIrHash(ir);

  const safeNameRe = /^[A-Za-z_][A-Za-z0-9_-]*$/;
  if (!safeNameRe.test(String(ir.name ?? ''))) {
    throw new Error(`Invalid flight name "${ir.name}" (expected identifier matching /^[A-Za-z_][A-Za-z0-9_-]*$/)`);
  }
  const runId = opts.runId ?? `${ir.name}-${Date.now()}`;
  if (!/^[A-Za-z0-9_.-]+$/.test(String(runId)) || String(runId).includes('..')) {
    throw new Error(`Invalid runId "${runId}" (contains unsafe path characters)`);
  }
  const logDir = path.resolve(opts.logDir ?? path.join(repoRoot, '.fbw', 'runs', runId));
  if (!opts.logDir && !isRealPathInside(repoRoot, logDir)) {
    throw new Error(`Computed logDir "${logDir}" escapes repository root`);
  }
  const logPath = path.join(logDir, 'flight-log.ndjson');
  const isDry = adapterName === 'dry-run';

  // 1. Re-validate ALL static preflight invariants & embedded/authoritative map BEFORE allocating logs or temp dirs!
  validateCompiledIr(ir, opts.compiledMap ?? null);

  // 2. Verify any embedded flight-proof/v1 certificate structurally & cryptographically
  const activeMap = opts.compiledMap ?? ir.map ?? null;
  const embeddedProof = ir.proof ?? null;
  if (embeddedProof !== null) {
    if (embeddedProof.status !== 'PROVEN') {
      throw new FbwError(
        'E_PROOF_FAILED',
        `Flight "${ir.name}" carries a non-PROVEN flight-proof/v1 certificate (status=${embeddedProof.status})`
      );
    }
    const expectedMapHash = ir.map?.mapHash ?? null;
    const expectedDest = ir.destination?.name ?? null;
    if (
      !verifyProofHash(embeddedProof) ||
      embeddedProof.irHash !== computePreProofIrHash(ir) ||
      embeddedProof.flight !== ir.name ||
      (embeddedProof.mapHash ?? null) !== expectedMapHash ||
      (embeddedProof.destination ?? null) !== expectedDest ||
      !Array.isArray(embeddedProof.theorems) ||
      embeddedProof.theorems.length < 6 ||
      !embeddedProof.bounds ||
      typeof embeddedProof.bounds !== 'object' ||
      Array.isArray(embeddedProof.bounds) ||
      !embeddedProof.theorems.every((t) => t && t.status === 'PROVEN')
    ) {
      throw new FbwError('E_IR_TAMPERED', `Flight "${ir.name}" embedded flight-proof/v1 certificate failed integrity verification`);
    }
  }

  // 3. Anti-forgery live proof-carrying takeoff gate & mandatory map repo grounding BEFORE allocating logs or temp dirs!
  //    Always re-prove when destination, --require-proof, OR any embedded `ir.proof` is present!
  let activeProof = embeddedProof;
  if (ir.destination || opts.requireProof || embeddedProof !== null) {
    if (embeddedProof === null || embeddedProof.status !== 'PROVEN') {
      throw new FbwError('E_PROOF_FAILED', `Flight "${ir.name}" cannot take off without a PROVEN flight-proof/v1 certificate`);
    }
    const reproved = proveFlight(ir, activeMap, {
      repoRoot: opts.groundMap === false ? null : repoRoot,
      strictMap: Boolean(opts.strictMap),
    });
    if (reproved.status !== 'PROVEN') {
      const code = reproved.status === 'INCONCLUSIVE' ? 'E_PROOF_STATE_LIMIT' : 'E_PROOF_FAILED';
      const failed = reproved.theorems.find((t) => t.status !== 'PROVEN');
      throw new FbwError(code, `Flight "${ir.name}" failed live proof verification: [${failed?.id}] ${failed?.evidence}`);
    }
    const rb = reproved.bounds;
    const eb = embeddedProof.bounds;
    if (
      eb.statesExplored !== rb.statesExplored ||
      eb.maxSteps !== rb.maxSteps ||
      eb.maxLaneAttempts !== rb.maxLaneAttempts ||
      eb.worstCaseCostMicro !== rb.worstCaseCostMicro
    ) {
      throw new FbwError(
        'E_IR_TAMPERED',
        `Flight "${ir.name}" embedded flight-proof/v1 bounds disagree with live model checker (embedded states=${eb.statesExplored}/steps=${eb.maxSteps}/cost=${eb.worstCaseCostMicro}, live states=${rb.statesExplored}/steps=${rb.maxSteps}/cost=${rb.worstCaseCostMicro})`
      );
    }
    const embTheoremById = new Map(embeddedProof.theorems.map((t) => [t.id, t]));
    for (const rt of reproved.theorems) {
      if (rt.id === 'T0_MAP_GROUNDING') continue;
      const et = embTheoremById.get(rt.id);
      if (!et || et.status !== 'PROVEN') {
        throw new FbwError('E_IR_TAMPERED', `Flight "${ir.name}" embedded flight-proof/v1 omits or falsifies theorem "${rt.id}"`);
      }
    }
    // Retain live grounded proof so commits & refs/notes/fbw include T0_MAP_GROUNDING even for groundMap:false IRs
    activeProof = reproved;
  } else if (activeMap && opts.groundMap !== false) {
    const ground = groundMapToRepo(activeMap, repoRoot, { strict: Boolean(opts.strictMap) });
    if (!ground.ok) {
      const first = ground.diagnostics[0];
      throw new FbwError(first?.code ?? 'E_MAP_DRIFT', first?.message ?? 'Map grounding failed', first ?? null, ground.diagnostics);
    }
  }

  // 4. All preflight/proof/map takeoff gates passed: now initialize FlightRecorder and runtime state
  const recorder = new FlightRecorder(logPath);
  let tempRoot: string | null = null;
  const laneMap = new Map(ir.lanes.map((l) => [l.name, l]));
  const pulseMap = new Map(ir.pulses.map((p) => [p.name, p]));
  const voteMap = new Map(ir.votes.map((v) => [v.name, v]));

  let activeTension = 0;
  let maxTensionObserved = 0;
  let flutters = 0;
  let shocks = 0;
  let clashes = 0;
  const failureClasses: FailureClass[] = [];
  let laneCommits = new Map<string, LaneCommitRecord>();
  const barCheckpoints = new Map<number, BarCheckpoint>();
  let integrationWorktree: string | null = null;
  let integrationRef: string | null = null;
  const createdWorktrees: string[] = [];
  let wtSeq = 0;
  const backCounts = new Map<number, number>();
  const enforceStale = Boolean(opts.enforceStale || ir.envelope.staleExplicit);
  const tower: TowerController | null = opts.towerRemote
    ? new ControlTower(repoRoot, new GitRemoteCasTowerStore(repoRoot, { remote: opts.towerRemote }))
    : opts.tower === 'local'
      ? new ControlTower(repoRoot)
      : (opts.tower ?? null);
  const maxGoArounds = Math.max(0, Math.floor(opts.maxGoArounds ?? 2));
  let towerClearance: TowerClearance | null = null;
  let towerReleased = false;
  let goArounds = 0;
  let preLandCmdExecuted = false;
  let takeoffBaseSha: string | null = null;
  let flightZones: string[] = [];
  let flightUpstreamZones: string[] = [];
  let lastVoteSummary = '';

  const releaseTowerIfHeld = (outcome: 'LANDED' | 'ABORTED' | 'MANUAL_HANDOFF', landedSha: string | null): void => {
    if (!tower || !towerClearance || towerReleased) return;
    if (outcome === 'LANDED' && opts.retainPrebookedClearance) {
      towerReleased = true;
      if (landedSha) {
        tower.updateClearanceBase(runId, landedSha);
        tower.postNotam({
          kind: 'LANDED',
          flightId: runId,
          headSha: landedSha,
          zones: flightZones,
          summary: `Flight ${ir.name} landed ${landedSha.slice(0, 8)} (retaining mission slot ${towerClearance.id})`,
        });
      }
      return;
    }
    towerReleased = true;
    tower.releaseClearance(runId, outcome, landedSha, flightZones);
    recorder.emit('TOWER_RELEASE', {
      flightId: runId,
      clearanceId: towerClearance.id,
      outcome,
      landedSha,
      landedZones: flightZones,
    });
  };

  const cleanup = (): void => {
    if (tower && towerClearance && !towerReleased) {
      towerReleased = true;
      try {
        tower.releaseClearance(runId, 'ABORTED', null, []);
      } catch {}
    }
    for (const wt of createdWorktrees) {
      removeWorktree(repoRoot, wt);
    }
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  };

  const trackTension = (delta: number): void => {
    activeTension += delta;
    if (activeTension > maxTensionObserved) maxTensionObserved = activeTension;
  };

  const abortFlight = async (
    reason: string,
    status: 'ABORTED' | 'MANUAL_HANDOFF' = 'ABORTED'
  ): Promise<RunFlightResult> => {
    releaseTowerIfHeld(status, null);
    recorder.emit(status === 'MANUAL_HANDOFF' ? 'MANUAL' : 'ABORT', { reason });
    recorder.emit('COMPLETE', {
      status,
      mergedCount: 0,
      maxTensionObserved,
      flutters,
      shocks,
      clashes,
    });
    return {
      status,
      reason,
      logPath,
      irHash: ir.irHash,
      mergedCount: 0,
      maxTensionObserved,
      flutters,
      shocks,
      clashes,
      goArounds,
      towerClearanceId: towerClearance?.id ?? null,
      riskPacket: null,
      wakeReport: null,
      events: recorder.events,
    };
  };

  try {
    recorder.emit('PREFLIGHT', {
      flight: ir.name,
      irHash: ir.irHash,
      proofHash: ir.proof?.proofHash ?? null,
      destination: ir.destination?.name ?? null,
      adapter: adapter.name,
      tension: ir.envelope.tension,
      measureLoc: ir.envelope.measureLoc,
      locks: ir.envelope.locks,
      laneCount: ir.lanes.length,
      barCount: ir.bars.length,
    });

    if (!isDry) {
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `fbw-${ir.name}-`));
      integrationRef = git(['rev-parse', 'HEAD'], repoRoot);
      takeoffBaseSha = integrationRef;
      if (enforceStale && ir.envelope.staleFreezeMs > 0) {
        const headAgeMs = getHeadAgeMs(repoRoot);
        if (headAgeMs > ir.envelope.staleFreezeMs) {
          recorder.emit('STALE_ENVELOPE', { ageMs: headAgeMs, limitMs: ir.envelope.staleFreezeMs });
          return await abortFlight(
            `Base commit is stale (${Math.round(headAgeMs / 1000)}s > ${Math.round(ir.envelope.staleFreezeMs / 1000)}s)`
          );
        }
      }
      integrationWorktree = path.join(tempRoot, 'integration');
      createWorktree(repoRoot, integrationWorktree, integrationRef);
      createdWorktrees.push(integrationWorktree);
    }

    // Closed-loop ATC Pre-Takeoff Gate Hold & Zone Lease Acquisition
    if (tower) {
      const derived = deriveFlightZonesFromMap(ir.lanes, activeMap);
      flightZones = derived.zones;
      flightUpstreamZones = derived.upstreamZones;
      const waitDeadline = Date.now() + Math.max(0, opts.waitForClearanceMs ?? 0);
      let decision = tower.requestClearance({
        flightId: runId,
        flightName: ir.name,
        irHash: ir.irHash,
        mapHash: activeMap?.mapHash ?? null,
        baseSha: takeoffBaseSha ?? 'dry-run',
        zones: flightZones,
        upstreamZones: flightUpstreamZones,
        ttlMs: opts.leaseTtlMs,
        existingClearanceId: opts.prebookedClearanceId,
      });
      while (decision.decision !== 'CLEARED' && Date.now() < waitDeadline) {
        await new Promise<void>((r) => setTimeout(r, 50));
        if (!isDry) {
          const freshHead = git(['rev-parse', 'HEAD'], repoRoot);
          if (freshHead !== takeoffBaseSha && integrationWorktree !== null) {
            git(['reset', '--hard', freshHead], integrationWorktree);
            integrationRef = freshHead;
            takeoffBaseSha = freshHead;
          }
        }
        decision = tower.requestClearance({
          flightId: runId,
          flightName: ir.name,
          irHash: ir.irHash,
          mapHash: activeMap?.mapHash ?? null,
          baseSha: takeoffBaseSha ?? 'dry-run',
          zones: flightZones,
          upstreamZones: flightUpstreamZones,
          ttlMs: opts.leaseTtlMs,
          existingClearanceId: opts.prebookedClearanceId,
        });
      }
      recorder.emit('TOWER_CLEARANCE', {
        flightId: runId,
        decision: decision.decision,
        zones: flightZones,
        upstreamZones: flightUpstreamZones,
        clearanceId: decision.clearance?.id ?? null,
        blockers: decision.blockers.map((b) => b.flightId),
        reason: decision.reason,
      });
      if (decision.decision !== 'CLEARED' || !decision.clearance) {
        return await abortFlight(`[E_TOWER_HOLD] ${decision.reason}`);
      }
      towerClearance = decision.clearance;
    }

    async function evaluateVoteBar(
      bar: BarIr,
      vote: VoteIr,
      attemptNum: number
    ): Promise<{ readonly quorumOk: boolean; readonly failedChannels: string[] }> {
      const results: Array<{ readonly channel: string; readonly ok: boolean; readonly res: CommandResult }> = [];
      for (const ch of vote.channels) {
        let voteWt = repoRoot;
        if (!isDry && tempRoot !== null && integrationRef !== null) {
          wtSeq += 1;
          voteWt = path.join(tempRoot, `bar${bar.number}-vote-${ch.kind.replace(/[^a-zA-Z0-9_-]/g, '_')}-w${wtSeq}`);
          createWorktree(repoRoot, voteWt, integrationRef);
        }
        let res: CommandResult;
        try {
          res = await adapter.runChannel({
            channel: ch,
            worktree: voteWt,
            attempt: attemptNum,
          });
        } finally {
          if (!isDry) removeWorktree(repoRoot, voteWt);
        }
        let ok = res.exitCode === 0;
        let measuredKillRate: number | null = null;
        if (ok && ch.minKillRate !== null && ch.minKillRate !== undefined) {
          if (typeof ch.minKillRate !== 'number' || !Number.isFinite(ch.minKillRate)) {
            ok = false;
          } else if (!isDry) {
            measuredKillRate = parseKillRatePercent(`${res.stdout}\n${res.stderr}`);
            if (measuredKillRate === null || measuredKillRate < ch.minKillRate) {
              ok = false;
            }
          }
        }
        recorder.emit('VOTE_CHANNEL', {
          bar: bar.number,
          vote: vote.name,
          channel: ch.kind,
          kind: ch.kind,
          ok,
          killRate: measuredKillRate,
          durationMs: res.durationMs,
        });
        results.push({ channel: ch.kind, ok, res });
      }
      const passedCount = results.filter((r) => r.ok).length;
      const passedKinds = new Set(results.filter((r) => r.ok).map((r) => r.channel));
      const quorumOk =
        vote.quorum === 'unanimous'
          ? passedCount === results.length && passedKinds.size >= ir.envelope.minVoteChannels
          : passedCount >= Math.floor(results.length / 2) + 1 && passedKinds.size >= ir.envelope.minVoteChannels;
      if (quorumOk) {
        lastVoteSummary = results.map((r) => `${r.channel}=${r.ok ? 'PASS' : 'FAIL'}`).join(',');
      }
      return {
        quorumOk,
        failedChannels: results.filter((r) => !r.ok).map((r) => r.channel),
      };
    }

    async function executeLane(bar: BarIr, lane: LaneIr, pulse: PulseIr | null): Promise<ExecuteLaneResult> {
      const flutterHandler = findHandler(bar, 'flutter');
      const shockHandler = findHandler(bar, 'shock');
      const limitHandler = findHandler(bar, 'limit');
      const maxRepeatHash = pulse?.maxRepeatErrorHash ?? 2;
      const defaultMaxAttempts = Math.max(
        3,
        ((flutterHandler?.max ?? 0) + 1) * maxRepeatHash,
        (shockHandler?.max ?? 0) + 1
      );
      const maxAttempts = limitHandler?.limit ?? defaultMaxAttempts;
      const errorHashCounts = new Map<string, number>();
      let flutterResetsUsed = 0;
      let shockSplitsUsed = 0;
      let activeLocCap = ir.envelope.measureLoc;
      let feedback = '';

      trackTension(1);
      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const baseRef = integrationRef;
          recorder.emit('LANE_START', {
            bar: bar.number,
            lane: lane.name,
            attempt,
            tension: activeTension,
            maxTension: ir.envelope.tension,
          });

          let wt: string | null = null;
          let lockSnap: Map<string, string> | null = null;
          if (!isDry && tempRoot !== null && baseRef !== null) {
            wtSeq += 1;
            wt = path.join(tempRoot, `bar${bar.number}-${lane.name.replace(/[^a-zA-Z0-9_-]/g, '_')}-w${wtSeq}`);
            createWorktree(repoRoot, wt, baseRef);
            createdWorktrees.push(wt);
            lockSnap = snapshotLocks(wt, ir.envelope.locks);
          }

          // Serialized periodic inner-loop pulse underneath active lane subprocess
          let pulseTimer: ReturnType<typeof setInterval> | null = null;
          let pulseInFlight: Promise<void> | null = null;
          if (!isDry && pulse && wt !== null && pulse.everyMs > 0 && pulse.everyMs < 3_600_000) {
            const activeWt = wt;
            pulseTimer = setInterval(() => {
              if (pulseInFlight) return;
              pulseInFlight = (async () => {
                try {
                  const pRes = await adapter.runPulse({ pulse, lane, worktree: activeWt, attempt });
                  recorder.emit('PULSE', {
                    bar: bar.number,
                    lane: lane.name,
                    pulse: pulse.name,
                    periodic: true,
                    ok: pRes.exitCode === 0,
                    errorHash:
                      pRes.exitCode === 0 ? null : hashError(pRes.stderr || pRes.stdout || `exit ${pRes.exitCode}`),
                    durationMs: pRes.durationMs,
                  });
                } catch {} finally {
                  pulseInFlight = null;
                }
              })();
            }, Math.max(100, pulse.everyMs));
            pulseTimer.unref?.();
          }

          let runRes: CommandResult;
          try {
            runRes = await adapter.runLane({
              lane,
              worktree: wt ?? repoRoot,
              attempt,
              feedback,
              stage: bar.kind === 'freeze' ? 'freeze' : 'lane',
              maxLoc: activeLocCap,
            });
          } finally {
            if (pulseTimer) clearInterval(pulseTimer);
            if (pulseInFlight) await pulseInFlight;
          }

          // 1. Lock tamper detection (runs even if command failed)
          if (!isDry && wt !== null && lockSnap !== null) {
            const tampered = verifyLocks(wt, lockSnap, ir.envelope.locks);
            if (tampered.length > 0) {
              recorder.emit('LOCK_TAMPER', { bar: bar.number, lane: lane.name, files: tampered });
              failureClasses.push({ kind: 'lock_tamper', lane: lane.name, files: tampered.map((f) => f.file) });
              return {
                ok: false,
                fatal: 'ABORTED',
                reason: `Lock violation in lane "${lane.name}": ${tampered.map((t) => t.file).join(', ')}`,
              };
            }
          }

          // 2. Runtime lane ownership enforcement relative to baseRef (catches committed + uncommitted edits!)
          let changedFiles: string[] = [];
          if (!isDry && wt !== null && baseRef !== null) {
            changedFiles = getChangedFiles(wt, baseRef);
            const unauthorized = changedFiles.filter((fp) => !lane.owns.some((g) => matchGlob(g, fp)));
            if (unauthorized.length > 0) {
              recorder.emit('OWNERSHIP_VIOLATION', {
                bar: bar.number,
                lane: lane.name,
                files: unauthorized,
                allowed: lane.owns,
              });
              failureClasses.push({ kind: 'ownership_violation', lane: lane.name, files: unauthorized });
              return {
                ok: false,
                fatal: 'ABORTED',
                reason: `Ownership violation in lane "${lane.name}": modified [${unauthorized.join(', ')}] outside owns=[${lane.owns.join(', ')}]`,
              };
            }
          }

          const handleExhausted = async (fallbackReason: string): Promise<ExecuteLaneFailure> => {
            if (limitHandler?.action === 'manual') {
              await human.handoff({ reason: fallbackReason, bar: bar.number, lane: lane.name });
              return { ok: false, fatal: 'MANUAL_HANDOFF', reason: fallbackReason };
            }
            return { ok: false, fatal: 'ABORTED', reason: fallbackReason };
          };

          // 3. Error-hash flutter detector
          if (runRes.exitCode !== 0) {
            const errText = runRes.stderr || runRes.stdout || `exit ${runRes.exitCode}`;
            const h = hashError(errText);
            const count = (errorHashCounts.get(h) ?? 0) + 1;
            errorHashCounts.set(h, count);
            failureClasses.push({ kind: 'lane_error', lane: lane.name, errorHash: h });
            feedback = `attempt ${attempt} failed (${h}): ${errText.slice(0, 240)}`;

            if (count >= maxRepeatHash) {
              flutters += 1;
              if (
                flutterHandler?.action === 'reset' &&
                flutterResetsUsed < (flutterHandler.max ?? 1) &&
                attempt < maxAttempts
              ) {
                flutterResetsUsed += 1;
                errorHashCounts.clear();
                recorder.emit('FLUTTER_TRIP', {
                  bar: bar.number,
                  lane: lane.name,
                  errorHash: h,
                  count,
                  action: `reset bar ${bar.number} (${flutterResetsUsed}/${flutterHandler.max})`,
                });
                if (!isDry && wt !== null) removeWorktree(repoRoot, wt);
                feedback = `reset after repeat flutter hash=${h}`;
                continue;
              }
              const isManual =
                flutterHandler?.action === 'manual' ||
                (attempt >= maxAttempts && limitHandler?.action === 'manual');
              recorder.emit('FLUTTER_TRIP', {
                bar: bar.number,
                lane: lane.name,
                errorHash: h,
                count,
                action: isManual ? 'manual' : 'abort',
              });
              if (flutterHandler?.action === 'manual') {
                await human.handoff({ reason: `Flutter trip in "${lane.name}" (hash=${h})`, bar: bar.number, lane: lane.name });
                return { ok: false, fatal: 'MANUAL_HANDOFF', reason: `Flutter trip in "${lane.name}" (hash=${h})` };
              }
              if (attempt >= maxAttempts) {
                return handleExhausted(`Attempt limit (${maxAttempts}) reached after flutter in "${lane.name}" (hash=${h})`);
              }
              return { ok: false, fatal: 'ABORTED', reason: `Flutter trip in "${lane.name}" (hash=${h})` };
            }

            if (attempt < maxAttempts) {
              if (!isDry && wt !== null) removeWorktree(repoRoot, wt);
              continue;
            }
            return handleExhausted(`Lane "${lane.name}" exhausted ${maxAttempts} attempts`);
          }

          // 4. Area-rule diff-LOC shock check helper (used pre-pulse AND post-pulse!)
          let locInfo: DiffLocMeasurement = { added: 0, deleted: 0, total: 0 };
          let astDelta: AstSymbolsDelta = { addedSymbols: [], removedSymbols: [] };
          const checkShockGuard = async (phase: ShockPhase): Promise<ShockCheckResult> => {
            if (isDry || wt === null || baseRef === null) return { ok: true };
            locInfo = measureDiffLoc(wt, baseRef);
            if (locInfo.total > activeLocCap) {
              shocks += 1;
              const exceededCap = activeLocCap;
              const action = shockHandler?.action ?? 'abort';
              if (
                action === 'split' &&
                shockHandler !== null &&
                shockHandler.splitLoc !== null &&
                shockSplitsUsed < (shockHandler.max ?? 1) &&
                attempt < maxAttempts
              ) {
                shockSplitsUsed += 1;
                activeLocCap = Math.min(activeLocCap, shockHandler.splitLoc);
                recorder.emit('SHOCK_TRIP', {
                  bar: bar.number,
                  lane: lane.name,
                  phase,
                  loc: locInfo.total,
                  limit: exceededCap,
                  action: `split <= ${activeLocCap} (${shockSplitsUsed}/${shockHandler.max})`,
                });
                recorder.emit('SHOCK_SPLIT', {
                  bar: bar.number,
                  lane: lane.name,
                  phase,
                  splitLoc: activeLocCap,
                  splitAttempt: shockSplitsUsed,
                  maxSplits: shockHandler.max,
                });
                failureClasses.push({
                  kind: 'shock_split',
                  lane: lane.name,
                  phase,
                  loc: locInfo.total,
                  splitLoc: activeLocCap,
                });
                feedback = `split diff to <= ${activeLocCap} LOC (was ${locInfo.total} LOC)`;
                removeWorktree(repoRoot, wt);
                return { ok: false, retry: true };
              }
              const terminalAction =
                action === 'manual'
                  ? 'manual'
                  : (attempt >= maxAttempts && limitHandler?.action === 'manual' ? 'manual' : 'abort');
              recorder.emit('SHOCK_TRIP', {
                bar: bar.number,
                lane: lane.name,
                phase,
                loc: locInfo.total,
                limit: exceededCap,
                action: terminalAction,
              });
              failureClasses.push({ kind: 'shock', lane: lane.name, phase, loc: locInfo.total, limit: exceededCap });
              if (action === 'manual') {
                await human.handoff({
                  reason: `Shock trip in "${lane.name}": ${locInfo.total} LOC > ${exceededCap}`,
                  bar: bar.number,
                  lane: lane.name,
                });
                return {
                  ok: false,
                  retry: false,
                  result: {
                    ok: false,
                    fatal: 'MANUAL_HANDOFF',
                    reason: `Shock trip in "${lane.name}": ${locInfo.total} LOC > ${exceededCap}`,
                  },
                };
              }
              if (action === 'abort' && attempt < maxAttempts) {
                return {
                  ok: false,
                  retry: false,
                  result: {
                    ok: false,
                    fatal: 'ABORTED',
                    reason: `Shock trip in "${lane.name}": ${locInfo.total} LOC > ${exceededCap}`,
                  },
                };
              }
              if (attempt >= maxAttempts) {
                return {
                  ok: false,
                  retry: false,
                  result: await handleExhausted(
                    `Shock limit (${maxAttempts}) reached in "${lane.name}": ${locInfo.total} LOC > ${exceededCap}`
                  ),
                };
              }
              return {
                ok: false,
                retry: false,
                result: {
                  ok: false,
                  fatal: 'ABORTED',
                  reason: `Shock trip in "${lane.name}": ${locInfo.total} LOC > ${exceededCap}`,
                },
              };
            }
            astDelta = extractAstSymbolsDelta(wt, baseRef);
            return { ok: true };
          };

          const preShock = await checkShockGuard('pre_pulse');
          if (!preShock.ok) {
            if (preShock.retry) continue;
            return preShock.result;
          }

          // 5. Post-lane inner-loop pulse (with flake quarantine retry)
          if (pulse) {
            let pRes = await adapter.runPulse({ pulse, lane, worktree: wt ?? repoRoot, attempt });
            let pHash = pRes.exitCode === 0 ? null : hashError(pRes.stderr || pRes.stdout || `exit ${pRes.exitCode}`);
            recorder.emit('PULSE', {
              bar: bar.number,
              lane: lane.name,
              pulse: pulse.name,
              ok: pRes.exitCode === 0,
              errorHash: pHash,
              durationMs: pRes.durationMs,
            });
            if (pRes.exitCode !== 0 && pulse.quarantineFlakes) {
              const retryRes = await adapter.runPulse({ pulse, lane, worktree: wt ?? repoRoot, attempt });
              const retryHash =
                retryRes.exitCode === 0 ? null : hashError(retryRes.stderr || retryRes.stdout || `exit ${retryRes.exitCode}`);
              recorder.emit('PULSE', {
                bar: bar.number,
                lane: lane.name,
                pulse: pulse.name,
                ok: retryRes.exitCode === 0,
                quarantineRetry: true,
                errorHash: retryHash,
                durationMs: retryRes.durationMs,
              });
              pRes = retryRes;
              pHash = retryHash;
            }
            if (pRes.exitCode !== 0) {
              const hashKey = pHash ?? 'pulse-error';
              const count = (errorHashCounts.get(hashKey) ?? 0) + 1;
              errorHashCounts.set(hashKey, count);
              failureClasses.push({ kind: 'pulse_fail', lane: lane.name, pulse: pulse.name, errorHash: pHash });
              if (count >= maxRepeatHash) {
                flutters += 1;
                if (
                  flutterHandler?.action === 'reset' &&
                  flutterResetsUsed < (flutterHandler.max ?? 1) &&
                  attempt < maxAttempts
                ) {
                  flutterResetsUsed += 1;
                  errorHashCounts.clear();
                  recorder.emit('FLUTTER_TRIP', {
                    bar: bar.number,
                    lane: lane.name,
                    errorHash: pHash,
                    count,
                    action: `reset bar ${bar.number} (${flutterResetsUsed}/${flutterHandler.max})`,
                  });
                  if (!isDry && wt !== null) removeWorktree(repoRoot, wt);
                  feedback = `reset after pulse flutter hash=${pHash}`;
                  continue;
                }
                const isManual =
                  flutterHandler?.action === 'manual' ||
                  (attempt >= maxAttempts && limitHandler?.action === 'manual');
                recorder.emit('FLUTTER_TRIP', {
                  bar: bar.number,
                  lane: lane.name,
                  errorHash: pHash,
                  count,
                  action: isManual ? 'manual' : 'abort',
                });
                if (flutterHandler?.action === 'manual') {
                  return { ok: false, fatal: 'MANUAL_HANDOFF', reason: `Pulse flutter in "${lane.name}" (hash=${pHash})` };
                }
                if (attempt >= maxAttempts) {
                  return handleExhausted(`Pulse flutter limit (${maxAttempts}) reached in "${lane.name}" (hash=${pHash})`);
                }
                return { ok: false, fatal: 'ABORTED', reason: `Pulse flutter in "${lane.name}" (hash=${pHash})` };
              }
              if (attempt < maxAttempts) {
                if (!isDry && wt !== null) removeWorktree(repoRoot, wt);
                feedback = `pulse failed (${pHash})`;
                continue;
              }
              return handleExhausted(`Pulse "${pulse.name}" failed on "${lane.name}"`);
            }
          }

          // Re-verify locks, ownership, diff-LOC shock cap, and AST delta after pulse
          if (!isDry && pulse && wt !== null && lockSnap !== null && baseRef !== null) {
            const postTampered = verifyLocks(wt, lockSnap, ir.envelope.locks);
            if (postTampered.length > 0) {
              recorder.emit('LOCK_TAMPER', { bar: bar.number, lane: lane.name, files: postTampered });
              return { ok: false, fatal: 'ABORTED', reason: `Post-pulse lock violation in "${lane.name}"` };
            }
            changedFiles = getChangedFiles(wt, baseRef);
            const postUnauth = changedFiles.filter((fp) => !lane.owns.some((g) => matchGlob(g, fp)));
            if (postUnauth.length > 0) {
              recorder.emit('OWNERSHIP_VIOLATION', {
                bar: bar.number,
                lane: lane.name,
                files: postUnauth,
                allowed: lane.owns,
              });
              return {
                ok: false,
                fatal: 'ABORTED',
                reason: `Post-pulse ownership violation in "${lane.name}": [${postUnauth.join(', ')}]`,
              };
            }
            const postShock = await checkShockGuard('post_pulse');
            if (!postShock.ok) {
              if (postShock.retry) continue;
              return postShock.result;
            }
          }

          // 6. Finalize lane commit (squashes any agent-authored commits + dirty files onto baseRef!)
          let sha: string | null = null;
          if (!isDry && wt !== null && baseRef !== null) {
            const laneBlastTier = classifyBlastTier(changedFiles, locInfo.total);
            const theoremsLabel = activeProof
              ? activeProof.theorems.some((t) => t.id === 'T0_MAP_GROUNDING')
                ? 'T0-T6 PROVEN'
                : 'T1-T6 PROVEN'
              : undefined;
            const trailers = formatFbwTrailers({
              flight: ir.name,
              lane: lane.name,
              irHash: ir.irHash,
              proofHash: activeProof?.proofHash ?? null,
              mapHash: activeMap?.mapHash ?? null,
              theorems: theoremsLabel,
              blastTier: laneBlastTier,
            });
            sha = finalizeLaneCommit(wt, baseRef, `fbw(${ir.name}): bar ${bar.number} lane ${lane.name}\n\n${trailers}`);
          }

          const commitRecord: LaneCommitRecord = {
            key: `${bar.number}:${lane.name}`,
            bar: bar.number,
            lane: lane.name,
            sha,
            worktree: wt,
            files: changedFiles,
            loc: locInfo.total,
            added: locInfo.added,
            deleted: locInfo.deleted,
            astDelta,
            kind: bar.kind,
          };

          recorder.emit('LANE_DONE', {
            bar: bar.number,
            lane: lane.name,
            status: 'OK',
            loc: locInfo.total,
            commit: sha,
          });
          return { ok: true, commitRecord };
        }
        return { ok: false, fatal: 'ABORTED', reason: `Lane "${lane.name}" did not complete` };
      } finally {
        trackTension(-1);
      }
    }

    let riskPacket: RiskPacket | null = null;
    let wakeReport: WakeReport | null = null;
    let mergedCount = 0;

    for (let bi = 0; bi < ir.bars.length; bi += 1) {
      const bar = ir.bars[bi];
      if (!bar) continue;

      barCheckpoints.set(bar.number, {
        ref: integrationRef,
        commits: new Map(laneCommits),
      });

      recorder.emit('BAR_START', {
        bar: bar.number,
        kind: bar.kind,
        targets: bar.targets,
        pulse: bar.pulse,
        window: bar.window,
      });

      if (bar.kind === 'freeze') {
        const laneTarget = bar.targets[0];
        const lane = laneTarget !== undefined ? laneMap.get(laneTarget) : undefined;
        if (!lane) return await abortFlight(`Unknown freeze lane "${laneTarget ?? ''}"`);
        const pulse = bar.pulse ? (pulseMap.get(bar.pulse) ?? null) : null;
        const res = await executeLane(bar, lane, pulse);
        if (!res.ok) return await abortFlight(res.reason, res.fatal);
        if (!isDry && res.commitRecord.sha && integrationWorktree !== null) {
          try {
            git(['cherry-pick', res.commitRecord.sha], integrationWorktree);
            integrationRef = git(['rev-parse', 'HEAD'], integrationWorktree);
            res.commitRecord.integratedFullSha = integrationRef;
            res.commitRecord.integratedSha = git(['rev-parse', '--short', 'HEAD'], integrationWorktree);
          } catch {
            try {
              git(['cherry-pick', '--abort'], integrationWorktree);
            } catch {}
            return await abortFlight(`Conflict integrating freeze lane "${lane.name}"`);
          }
        }
        laneCommits.set(res.commitRecord.key, res.commitRecord);
        continue;
      }

      if (bar.kind === 'parallel') {
        const parallelBar = bar;
        const pulse = parallelBar.pulse ? (pulseMap.get(parallelBar.pulse) ?? null) : null;
        const windowCap = Math.min(parallelBar.window ?? parallelBar.targets.length, ir.envelope.tension);
        const queue: LaneIr[] = parallelBar.targets
          .map((name) => laneMap.get(name))
          .filter((l): l is LaneIr => l !== undefined);
        const failures: ExecuteLaneFailure[] = [];
        const successes: LaneCommitRecord[] = [];

        async function worker(): Promise<void> {
          while (queue.length > 0 && failures.length === 0) {
            const lane = queue.shift();
            if (!lane) break;
            const res = await executeLane(parallelBar, lane, pulse);
            if (!res.ok) failures.push(res);
            else successes.push(res.commitRecord);
          }
        }
        const workers = Array.from({ length: Math.min(windowCap, queue.length) }, () => worker());
        await Promise.all(workers);

        const firstFailure = failures[0];
        if (firstFailure) {
          return await abortFlight(firstFailure.reason, firstFailure.fatal);
        }

        // Cherry-pick parallel lane commits in deterministic bar.targets declaration order
        const targetOrder = new Map(bar.targets.map((t, i) => [t, i]));
        successes.sort((a, b) => (targetOrder.get(a.lane) ?? 0) - (targetOrder.get(b.lane) ?? 0));

        for (const rec of successes) {
          if (!isDry && rec.sha && integrationWorktree !== null) {
            try {
              git(['cherry-pick', rec.sha], integrationWorktree);
              integrationRef = git(['rev-parse', 'HEAD'], integrationWorktree);
              rec.integratedFullSha = integrationRef;
              rec.integratedSha = git(['rev-parse', '--short', 'HEAD'], integrationWorktree);
            } catch {
              try {
                git(['cherry-pick', '--abort'], integrationWorktree);
              } catch {}
              recorder.emit('MERGE', { bar: bar.number, lane: rec.lane, status: 'EJECTED_CONFLICT', commit: rec.sha });
              return await abortFlight(`Serial integration conflict on lane "${rec.lane}"`);
            }
          }
          laneCommits.set(rec.key, rec);
        }
        continue;
      }

      if (bar.kind === 'vote') {
        const voteName = bar.targets[0];
        const vote = voteName !== undefined ? voteMap.get(voteName) : undefined;
        if (!vote) return await abortFlight(`Unknown vote "${voteName ?? ''}"`);

        const { quorumOk, failedChannels } = await evaluateVoteBar(bar, vote, (backCounts.get(bar.number) ?? 0) + 1);

        if (!quorumOk) {
          clashes += 1;
          const clashHandler = findHandler(bar, 'clash');
          const used = backCounts.get(bar.number) ?? 0;
          failureClasses.push({
            kind: 'vote_clash',
            vote: vote.name,
            failed: failedChannels,
          });
          if (clashHandler?.action === 'back' && clashHandler.targetBar !== null && used < (clashHandler.max ?? 1)) {
            backCounts.set(bar.number, used + 1);
            const targetBarNum = clashHandler.targetBar;
            const targetIdx = ir.bars.findIndex((b) => b.number === targetBarNum);
            const ckpt = barCheckpoints.get(targetBarNum);
            if (!isDry && ckpt && ckpt.ref !== null && integrationWorktree !== null) {
              git(['reset', '--hard', ckpt.ref], integrationWorktree);
              git(['clean', '-fd'], integrationWorktree);
              integrationRef = ckpt.ref;
              laneCommits = new Map(ckpt.commits);
            } else if (ckpt) {
              laneCommits = new Map(ckpt.commits);
            }
            recorder.emit('VOTE_CLASH', {
              bar: bar.number,
              vote: vote.name,
              action: `back bar ${targetBarNum} (${used + 1}/${clashHandler.max})`,
            });
            bi = targetIdx - 1;
            continue;
          }
          recorder.emit('VOTE_CLASH', {
            bar: bar.number,
            vote: vote.name,
            action: clashHandler?.action === 'manual' ? 'manual' : 'abort',
          });
          return await abortFlight(
            `Vote "${vote.name}" clash (${failedChannels.join(', ')})`,
            clashHandler?.action === 'manual' ? 'MANUAL_HANDOFF' : 'ABORTED'
          );
        }
        continue;
      }

      if (bar.kind === 'cadence') {
        // Validate wake.distill AND final regression file path containment/symlinks in BOTH
        // repoRoot AND integrationWorktree (catches dir + dangling file symlinks created by a lane!)
        // BEFORE applying any git merge to repoRoot!
        if (bar.wake?.distill && !isDry) {
          const distillFileRel = path.posix.join(bar.wake.distill.replaceAll('\\', '/'), `${runId}-regressions.json`);
          if (
            hasSymlinkComponentUnder(repoRoot, bar.wake.distill) ||
            hasSymlinkComponentUnder(repoRoot, distillFileRel) ||
            !isRealPathInside(repoRoot, path.resolve(repoRoot, bar.wake.distill)) ||
            (integrationWorktree !== null &&
              (hasSymlinkComponentUnder(integrationWorktree, bar.wake.distill) ||
                hasSymlinkComponentUnder(integrationWorktree, distillFileRel) ||
                !isRealPathInside(integrationWorktree, path.resolve(integrationWorktree, bar.wake.distill))))
          ) {
            return await abortFlight(`Wake distill path "${bar.wake.distill}" escapes repository root or traverses a symlink`);
          }
        }

        recorder.emit('SOAK', {
          bar: bar.number,
          durationMs: bar.soakMs,
          durationRaw: bar.soakRaw,
          skipped: noSoak || isDry,
        });
        if (!noSoak && !isDry && bar.soakMs > 0) {
          await new Promise<void>((r) => setTimeout(r, bar.soakMs));
        }

        // Re-check staleFreezeMs AFTER ~soak sleep right before landing!
        if (enforceStale && !isDry && ir.envelope.staleFreezeMs > 0) {
          const baseAge = getHeadAgeMs(repoRoot);
          if (baseAge > ir.envelope.staleFreezeMs) {
            recorder.emit('STALE_ENVELOPE', { ageMs: baseAge, limitMs: ir.envelope.staleFreezeMs });
            return await abortFlight(
              `Target HEAD went stale before landing (${Math.round(baseAge / 1000)}s > ${Math.round(ir.envelope.staleFreezeMs / 1000)}s)`
            );
          }
        }

        const mergedFiles: string[] = [];
        let totalLoc = 0;
        let totalAdded = 0;
        let totalDeleted = 0;
        const addedSymbols: string[] = [];
        const removedSymbols: string[] = [];

        if (bar.land) {
          if (isDry) {
            for (const l of ir.lanes) {
              mergedCount += 1;
              mergedFiles.push(...l.owns);
              recorder.emit('MERGE', { bar: bar.number, lane: l.name, status: 'DRY_RUN_MERGED', commit: null });
            }
          } else {
            for (const info of laneCommits.values()) {
              if (!info.sha) {
                recorder.emit('MERGE', { bar: bar.number, lane: info.lane, status: 'NO_CHANGES', commit: null });
                continue;
              }
              mergedCount += 1;
              mergedFiles.push(...info.files);
              totalLoc += info.loc;
              totalAdded += info.added;
              totalDeleted += info.deleted;
              addedSymbols.push(...info.astDelta.addedSymbols);
              removedSymbols.push(...info.astDelta.removedSymbols);
              recorder.emit('MERGE', {
                bar: bar.number,
                lane: info.lane,
                status: info.kind === 'freeze' ? 'FROZEN_BASE' : 'MERGED',
                commit: info.integratedSha ?? info.sha,
              });
            }
            const attachProofNotes = (): void => {
              if (isDry || !opts.applyToRepo || opts.gitNotes === false) return;
              const landedAt = new Date().toISOString();
              const theoremsLabel = activeProof
                ? activeProof.theorems.some((t) => t.id === 'T0_MAP_GROUNDING')
                  ? 'T0-T6 PROVEN'
                  : 'T1-T6 PROVEN'
                : 'UNPROVEN';
              for (const info of laneCommits.values()) {
                const targetSha = info.integratedFullSha ?? info.sha;
                if (!targetSha) continue;
                const laneDef = laneMap.get(info.lane);
                writeCommitProofNote(repoRoot, targetSha, {
                  schema: 'fbw-commit-proof/v1',
                  flight: ir.name,
                  lane: info.lane,
                  bar: info.bar,
                  irHash: ir.irHash,
                  proofHash: activeProof?.proofHash ?? null,
                  mapName: activeMap?.name ?? null,
                  mapHash: activeMap?.mapHash ?? null,
                  theorems: theoremsLabel,
                  voteSummary: lastVoteSummary || 'none',
                  blastTier: classifyBlastTier(info.files, info.loc),
                  laneOwns: laneDef?.owns ?? [],
                  files: info.files,
                  loc: info.loc,
                  goArounds,
                  landedAt,
                  proof: activeProof,
                });
              }
            };
            if (opts.applyToRepo && integrationRef) {
              if (tower && takeoffBaseSha !== null && integrationWorktree !== null) {
                const activeTower = tower;
                const activeIntWt = integrationWorktree;
                const landOutcome = await activeTower.withRunwayLock(async (): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
                  while (true) {
                    const baseShaNow = takeoffBaseSha ?? '';
                    const traffic = activeTower.checkTraffic({
                      flightId: runId,
                      baseSha: baseShaNow,
                      zones: flightZones,
                      upstreamZones: flightUpstreamZones,
                      locks: ir.envelope.locks,
                      compiledMap: activeMap,
                      repoRoot,
                    });
                    if (traffic.status === 'CLEAR') {
                      if (!integrationRef) {
                        return { ok: false, reason: 'Missing integrationRef before fast-forward landing' };
                      }
                      if (opts.preLandCmd) {
                        preLandCmdExecuted = true;
                        const cRes = await runCleanCommand(opts.preLandCmd, { cwd: activeIntWt, timeoutMs: 60_000 });
                        if (cRes.exitCode !== 0) {
                          return {
                            ok: false,
                            reason: `[E_AIRWAY_BROKEN] Pre-land compat_cmd failed (exit ${cRes.exitCode}): ${(cRes.stderr || cRes.stdout).trim().slice(0, 200)}`,
                          };
                        }
                      }
                      try {
                        git(['merge', '--ff-only', integrationRef], repoRoot);
                      } catch (err) {
                        const message = err instanceof Error ? err.message : String(err);
                        return { ok: false, reason: `Cannot fast-forward target branch under Tower runway lock: ${message}` };
                      }
                      // Attach refs/notes/fbw atomically while holding the runway lock!
                      attachProofNotes();
                      return { ok: true };
                    }

                    recorder.emit('TOWER_NOTAM', {
                      notamId: `vfr-${goArounds + 1}`,
                      kind: 'VFR_TRAFFIC',
                      headSha: traffic.headSha,
                      zones: traffic.changedZones,
                      summary: traffic.reason,
                    });

                    if (goArounds >= maxGoArounds) {
                      return {
                        ok: false,
                        reason: `[E_GO_AROUND_EXHAUSTED] Exceeded max go-arounds (${maxGoArounds}): ${traffic.reason}`,
                      };
                    }
                    goArounds += 1;

                    // Rebase integrationWorktree onto live HEAD by replaying lane commits in deterministic order
                    try {
                      git(['reset', '--hard', traffic.headSha], activeIntWt);
                      git(['clean', '-fd'], activeIntWt);
                      for (const info of laneCommits.values()) {
                        if (!info.sha) continue;
                        git(['cherry-pick', info.sha], activeIntWt);
                        const fullPicked = git(['rev-parse', 'HEAD'], activeIntWt);
                        info.integratedFullSha = fullPicked;
                        info.integratedSha = fullPicked.slice(0, 7);
                      }
                      integrationRef = git(['rev-parse', 'HEAD'], activeIntWt);
                    } catch (err) {
                      try {
                        git(['cherry-pick', '--abort'], activeIntWt);
                      } catch {}
                      const msg = err instanceof Error ? err.message : String(err);
                      return { ok: false, reason: `Go-around rebase conflict against ${traffic.headSha.slice(0, 8)}: ${msg}` };
                    }

                    // Re-verify T0 map grounding on rebased worktree (blocks VFR map drift)
                    if (activeMap && opts.groundMap !== false) {
                      const reGround = groundMapToRepo(activeMap, activeIntWt, { strict: Boolean(opts.strictMap) });
                      if (!reGround.ok) {
                        const first = reGround.diagnostics[0];
                        return {
                          ok: false,
                          reason: `Go-around map re-grounding failed: [${first?.code ?? 'E_MAP_DRIFT'}] ${first?.message ?? 'Map drift detected'}`,
                        };
                      }
                    }

                    // Causal/sensitive VFR traffic invalidates T3 beacons: MUST re-run all vote bars on rebased tree!
                    const reVerifiedVotes: string[] = [];
                    if (traffic.status === 'GO_AROUND') {
                      for (const vBar of ir.bars) {
                        if (vBar.kind !== 'vote') continue;
                        const vName = vBar.targets[0];
                        const vDef = vName !== undefined ? voteMap.get(vName) : undefined;
                        if (!vDef) continue;
                        const vCheck = await evaluateVoteBar(vBar, vDef, goArounds + 1);
                        if (!vCheck.quorumOk) {
                          clashes += 1;
                          failureClasses.push({ kind: 'vote_clash', vote: vDef.name, failed: vCheck.failedChannels });
                          return {
                            ok: false,
                            reason: `Go-around T3 beacon re-verification failed on vote "${vDef.name}" (${vCheck.failedChannels.join(', ')})`,
                          };
                        }
                        reVerifiedVotes.push(vDef.name);
                      }
                    }

                    const prevSha = baseShaNow;
                    takeoffBaseSha = traffic.headSha;
                    activeTower.updateClearanceBase(runId, traffic.headSha);
                    recorder.emit('GO_AROUND', {
                      attempt: goArounds,
                      maxGoArounds,
                      mode: traffic.status === 'REBASE_OK' ? 'disjoint_rebase' : 'causal_reverify',
                      fromSha: prevSha,
                      toSha: traffic.headSha,
                      affectedZones: traffic.affectedZones,
                      reVerifiedVotes,
                    });
                  }
                });
                if (!landOutcome.ok) {
                  return await abortFlight(landOutcome.reason);
                }
              } else {
                if (opts.preLandCmd && integrationWorktree !== null) {
                  preLandCmdExecuted = true;
                  const cRes = await runCleanCommand(opts.preLandCmd, { cwd: integrationWorktree, timeoutMs: 60_000 });
                  if (cRes.exitCode !== 0) {
                    return await abortFlight(
                      `[E_AIRWAY_BROKEN] Pre-land compat_cmd failed (exit ${cRes.exitCode}): ${(cRes.stderr || cRes.stdout).trim().slice(0, 200)}`
                    );
                  }
                }
                try {
                  git(['merge', '--ff-only', integrationRef], repoRoot);
                } catch (err) {
                  const message = err instanceof Error ? err.message : String(err);
                  return await abortFlight(`Cannot fast-forward target branch: ${message}`);
                }
                attachProofNotes();
              }
            } else if (!isDry && !opts.applyToRepo && opts.preLandCmd && integrationWorktree !== null) {
              preLandCmdExecuted = true;
              const cRes = await runCleanCommand(opts.preLandCmd, { cwd: integrationWorktree, timeoutMs: 60_000 });
              if (cRes.exitCode !== 0) {
                return await abortFlight(
                  `[E_AIRWAY_BROKEN] Pre-land compat_cmd failed (exit ${cRes.exitCode}): ${(cRes.stderr || cRes.stdout).trim().slice(0, 200)}`
                );
              }
            }
          }

          const uniqueFiles = [...new Set(mergedFiles)].sort();
          const finalBlastTier = classifyBlastTier(uniqueFiles, totalLoc);
          riskPacket = {
            flight: ir.name,
            irHash: ir.irHash,
            packetMode: bar.land.packet,
            files: uniqueFiles,
            fileCount: uniqueFiles.length,
            totalLoc,
            added: totalAdded,
            deleted: totalDeleted,
            blastTier: finalBlastTier,
            mergedCount,
            ...(bar.land.packet === 'ast'
              ? {
                  ast: {
                    addedSymbols: [...new Set(addedSymbols)].sort(),
                    removedSymbols: [...new Set(removedSymbols)].sort(),
                  },
                }
              : {}),
          };
          recorder.emit('RISK_PACKET', riskPacket);
        }

        if (bar.wake) {
          let distilledPath: string | null = null;
          let distilledCount = 0;
          const uniqueFiles = [...new Set(mergedFiles)].sort();
          const unusedExports =
            bar.wake.subtract === 'unused' && !isDry && integrationWorktree !== null
              ? findUnusedExports(integrationWorktree, uniqueFiles)
              : [];
          if (bar.wake.distill && failureClasses.length > 0 && !isDry && opts.applyToRepo) {
            const targetDir = path.resolve(repoRoot, bar.wake.distill);
            if (hasSymlinkComponentUnder(repoRoot, bar.wake.distill) || !isRealPathInside(repoRoot, targetDir)) {
              return await abortFlight(`Wake distill path "${bar.wake.distill}" escapes repository root or traverses a symlink`);
            }
            fs.mkdirSync(targetDir, { recursive: true });
            distilledPath = path.join(targetDir, `${runId}-regressions.json`);
            const relDistilled = path.relative(repoRoot, distilledPath);
            if (
              relDistilled.startsWith('..') ||
              path.isAbsolute(relDistilled) ||
              hasSymlinkComponentUnder(repoRoot, relDistilled) ||
              !isRealPathInside(repoRoot, distilledPath)
            ) {
              return await abortFlight(`Wake distill output "${distilledPath}" escapes repository root or traverses a symlink`);
            }
            fs.writeFileSync(distilledPath, `${JSON.stringify({ flight: ir.name, failureClasses }, null, 2)}\n`, 'utf8');
            distilledCount = failureClasses.length;
          }
          const mapSync =
            activeMap && !isDry
              ? computeMapSyncReport(activeMap, opts.applyToRepo ? repoRoot : (integrationWorktree ?? repoRoot))
              : null;
          wakeReport = {
            subtract: bar.wake.subtract,
            netLoc: totalAdded - totalDeleted,
            linesAdded: totalAdded,
            linesDeleted: totalDeleted,
            unusedExports,
            distillTarget: bar.wake.distill,
            distilledCount,
            distilledPath,
            failureClasses,
            ...(mapSync ? { mapSync } : {}),
          };
          recorder.emit('WAKE', wakeReport);
        }
      }
    }

    if (!isDry && opts.preLandCmd && !preLandCmdExecuted && integrationWorktree !== null) {
      preLandCmdExecuted = true;
      const cRes = await runCleanCommand(opts.preLandCmd, { cwd: integrationWorktree, timeoutMs: 60_000 });
      if (cRes.exitCode !== 0) {
        return await abortFlight(
          `[E_AIRWAY_BROKEN] Pre-land compat_cmd failed (exit ${cRes.exitCode}): ${(cRes.stderr || cRes.stdout).trim().slice(0, 200)}`
        );
      }
    }

    const landedHeadSha = !isDry && opts.applyToRepo ? git(['rev-parse', 'HEAD'], repoRoot) : integrationRef;
    releaseTowerIfHeld('LANDED', landedHeadSha);

    recorder.emit('COMPLETE', {
      status: 'LANDED',
      mergedCount,
      maxTensionObserved,
      flutters,
      shocks,
      clashes,
    });

    return {
      status: 'LANDED',
      logPath,
      irHash: ir.irHash,
      mergedCount,
      maxTensionObserved,
      flutters,
      shocks,
      clashes,
      goArounds,
      towerClearanceId: towerClearance?.id ?? null,
      riskPacket,
      wakeReport,
      events: recorder.events,
    };
  } finally {
    cleanup();
  }
}

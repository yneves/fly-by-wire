import fs from 'node:fs';
import path from 'node:path';
import { proveAirspace, verifyAirspaceIrHash, verifyAirspaceProofHash } from './airspace-prover.ts';
import { FbwError } from './errors.ts';
import { compileFlightFile } from './ir.ts';
import { runFlight } from './runtime.ts';
import { git, runCleanCommand } from './sandbox.ts';
import { ControlTower, deriveFlightZonesFromMap } from './tower.ts';
import type {
  AirspaceIr,
  AirspaceLegRunResult,
  AirspaceRunOptions,
  AirspaceRunResult,
  CompiledAirport,
  CompiledMissionLeg,
  FlightIr,
  TowerClearance,
} from './types.ts';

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

function resolveContainedPath(rootDir: string, relPath: string, label: string): string {
  if (hasSymlinkComponentUnder(rootDir, relPath)) {
    throw new FbwError('E_LOCK_VIOLATION', `${label} "${relPath}" traverses a symlink outside containment`);
  }
  const resolved = path.resolve(rootDir, relPath);
  if (!isRealPathInside(rootDir, resolved)) {
    throw new FbwError('E_LOCK_VIOLATION', `${label} "${relPath}" escapes root "${rootDir}"`);
  }
  return resolved;
}

function appendAirspaceLog(logPath: string, entry: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, 'utf8');
}

/**
 * Multi-Airport En-Route Airspace Conductor (`git fly airspace run`).
 *
 * Guarantees:
 *   - Anti-forgery proof verification (T7-T9) before booking any airport slots.
 *   - Atomic topological EDCT slot booking (upstream -> downstream) across every
 *     target airport's ControlTower; any HOLD releases all booked slots immediately.
 *   - Wave-by-wave execution with per-leg compat_cmd (T7) and publish_cmd + artifact
 *     verification before clearing downstream airport legs.
 *   - Compensating rollback execution of declared `alternate` flights on partial abort.
 *   - Guaranteed Tower slot release in `finally`.
 */
export async function runAirspaceMission(
  rawIr: AirspaceIr,
  opts: AirspaceRunOptions = {}
): Promise<AirspaceRunResult> {
  // 0. Cryptographically & structurally verify outer airspace-ir/v2 integrity BEFORE any file/tower operations!
  const ir = verifyAirspaceIrHash(rawIr);
  const airspaceRoot = path.resolve(opts.airspaceRoot ?? process.cwd());
  const adapter = opts.adapter ?? 'shell';
  const isDry = adapter === 'dry-run';
  const runId = opts.runId ?? `${ir.mission.name}-${Date.now()}`;
  if (!/^[A-Za-z0-9_.-]+$/.test(runId) || runId.includes('..')) {
    throw new FbwError('E_CLI', `Invalid airspace runId "${runId}"`);
  }

  // 1. Live proof & anti-forgery verification (T7-T9) BEFORE mutating any repo or booking slots!
  const liveProof = proveAirspace(ir);
  const embeddedProof = ir.proof ?? null;
  if (embeddedProof !== null) {
    if (
      !verifyAirspaceProofHash(embeddedProof) ||
      embeddedProof.irHash !== ir.irHash ||
      embeddedProof.proofHash !== liveProof.proofHash
    ) {
      throw new FbwError(
        'E_IR_TAMPERED',
        `Mission "${ir.mission.name}" embedded airspace-proof/v2 failed integrity or live-prover parity check`
      );
    }
  }
  if ((opts.requireProof || embeddedProof !== null) && liveProof.status !== 'PROVEN') {
    const failed = liveProof.theorems.find((t) => t.status !== 'PROVEN');
    throw new FbwError(
      'E_AIRSPACE_PROOF_FAILED',
      `Mission "${ir.mission.name}" failed airworthiness proof: [${failed?.id ?? 'T7'}] ${failed?.evidence ?? 'REFUTED'}`
    );
  }

  const logDir = path.resolve(opts.logDir ?? path.join(airspaceRoot, '.fbw', 'airspace-runs', runId));
  if (!opts.logDir && !isRealPathInside(airspaceRoot, logDir)) {
    throw new FbwError('E_LOCK_VIOLATION', `Airspace logDir "${logDir}" escapes airspaceRoot`);
  }
  const logPath = path.join(logDir, 'airspace-log.ndjson');

  const airportByName = new Map<string, CompiledAirport>(ir.airspace.airports.map((a) => [a.name, a]));
  const legByName = new Map<string, CompiledMissionLeg>(ir.mission.legs.map((l) => [l.name, l]));

  // 2. Resolve and compile every airport + leg flight upfront so we know exact zones for EDCT slot booking!
  const airportRepos = new Map<string, string>();
  const airportTowers = new Map<string, ControlTower>();
  const compiledLegFlights = new Map<string, FlightIr>();
  const compiledAlternateFlights = new Map<string, FlightIr>();
  const airportRequestedZones = new Map<string, { readonly zones: Set<string>; readonly upstream: Set<string>; readonly mapHash: string | null }>();

  for (const airportName of ir.mission.slotOrder) {
    const airport = airportByName.get(airportName);
    if (!airport) throw new FbwError('E_UNKNOWN_REF', `Unknown airport "${airportName}"`);
    const repoDir = resolveContainedPath(airspaceRoot, airport.repo, `Airport "${airport.name}" repo`);
    airportRepos.set(airportName, repoDir);
    airportTowers.set(airportName, new ControlTower(repoDir));
    airportRequestedZones.set(airportName, { zones: new Set(), upstream: new Set(), mapHash: null });
  }

  for (const leg of ir.mission.legs) {
    const airport = airportByName.get(leg.airport);
    const repoDir = airportRepos.get(leg.airport);
    if (!airport || !repoDir) throw new FbwError('E_UNKNOWN_REF', `Unknown airport "${leg.airport}" for leg "${leg.name}"`);
    const flightFile = resolveContainedPath(repoDir, leg.flightPath, `Leg "${leg.name}" flight`);
    const mapFile = resolveContainedPath(repoDir, airport.mapPath, `Airport "${airport.name}" map`);
    const envFile = airport.envelopePath
      ? resolveContainedPath(repoDir, airport.envelopePath, `Airport "${airport.name}" envelope`)
      : null;

    const compiled = compileFlightFile(flightFile, {
      repoRoot: repoDir,
      mapPath: mapFile,
      envelopePath: envFile,
      prove: Boolean(opts.requireProof),
      strictMap: Boolean(opts.strictMap),
    });
    if (!compiled.bars.some((b) => b.kind === 'cadence' && b.land !== null)) {
      throw new FbwError(
        'E_AIRWAY_BROKEN',
        `Mission leg "${leg.name}" flight "${leg.flightPath}" must include a cadence >> land(...) bar before takeoff`
      );
    }
    compiledLegFlights.set(leg.name, compiled);

    // Upfront containment + compile + proof verification of every declared alternate rollback flight BEFORE takeoff (FIND-16)!
    if (leg.alternatePath !== null) {
      const altFile = resolveContainedPath(repoDir, leg.alternatePath, `Leg "${leg.name}" alternate`);
      const altCompiled = compileFlightFile(altFile, {
        repoRoot: repoDir,
        mapPath: mapFile,
        envelopePath: envFile,
        prove: Boolean(opts.requireProof),
        strictMap: Boolean(opts.strictMap),
      });
      if (!altCompiled.bars.some((b) => b.kind === 'cadence' && b.land !== null)) {
        throw new FbwError(
          'E_AIRWAY_BROKEN',
          `Mission leg "${leg.name}" alternate flight "${leg.alternatePath}" must include a cadence >> land(...) bar before takeoff`
        );
      }
      compiledAlternateFlights.set(leg.name, altCompiled);
    }

    const derived = deriveFlightZonesFromMap(compiled.lanes, compiled.map ?? null);
    const slotReq = airportRequestedZones.get(leg.airport);
    if (slotReq) {
      for (const z of derived.zones) slotReq.zones.add(z);
      for (const u of derived.upstreamZones) slotReq.upstream.add(u);
      airportRequestedZones.set(leg.airport, {
        zones: slotReq.zones,
        upstream: slotReq.upstream,
        mapHash: compiled.map?.mapHash ?? slotReq.mapHash,
      });
    }
  }

  appendAirspaceLog(logPath, {
    type: 'MISSION_START',
    mission: ir.mission.name,
    airspace: ir.airspace.name,
    irHash: ir.irHash,
    proofHash: liveProof.proofHash,
    slotOrder: ir.mission.slotOrder,
    adapter,
  });

  // 3. Atomic Topological EDCT Slot Booking (T8: upstream -> downstream; any HOLD releases all!)
  const bookedSlots = new Map<string, { readonly tower: ControlTower; readonly clearance: TowerClearance; readonly flightId: string }>();

  const releaseAllSlots = (outcome: 'LANDED' | 'ABORTED'): void => {
    for (const [airportName, slot] of bookedSlots.entries()) {
      try {
        slot.tower.releaseClearance(slot.flightId, outcome, null, []);
        appendAirspaceLog(logPath, {
          type: 'SLOT_RELEASED',
          airport: airportName,
          clearanceId: slot.clearance.id,
          outcome,
        });
      } catch {}
    }
    bookedSlots.clear();
  };

  try {
    for (const airportName of ir.mission.slotOrder) {
      const tower = airportTowers.get(airportName);
      const repoDir = airportRepos.get(airportName);
      const reqZones = airportRequestedZones.get(airportName);
      if (!tower || !repoDir || !reqZones) continue;

      let baseSha = 'dry-run';
      if (!isDry) {
        try {
          baseSha = git(['rev-parse', 'HEAD'], repoDir);
        } catch {
          baseSha = 'unborn';
        }
      }

      const slotFlightId = `${runId}-${airportName}`;
      const decision = tower.requestClearance({
        flightId: slotFlightId,
        flightName: `${ir.mission.name}:${airportName}`,
        irHash: ir.irHash,
        mapHash: reqZones.mapHash,
        baseSha,
        zones: [...reqZones.zones],
        upstreamZones: [...reqZones.upstream],
        ttlMs: ir.mission.slotTtlMs,
        missionId: runId,
      });

      appendAirspaceLog(logPath, {
        type: 'SLOT_DECISION',
        airport: airportName,
        decision: decision.decision,
        clearanceId: decision.clearance?.id ?? null,
        reason: decision.reason,
      });

      if (decision.decision !== 'CLEARED' || !decision.clearance) {
        releaseAllSlots('ABORTED');
        const reason = `[E_TOWER_HOLD] EDCT slot denied at airport "${airportName}": ${decision.reason}`;
        appendAirspaceLog(logPath, { type: 'MISSION_COMPLETE', status: 'ABORTED', reason });
        return {
          status: 'ABORTED',
          mission: ir.mission.name,
          airspace: ir.airspace.name,
          irHash: ir.irHash,
          proofHash: liveProof.proofHash,
          slotOrder: ir.mission.slotOrder,
          legs: ir.mission.legs.map((l) => ({
            leg: l.name,
            airport: l.airport,
            status: 'SKIPPED',
            goArounds: 0,
            compatOk: false,
            publishedArtifact: null,
            alternateStatus: null,
            reason: 'Skipped due to EDCT slot hold',
          })),
          logPath,
          reason,
        };
      }

      bookedSlots.set(airportName, { tower, clearance: decision.clearance, flightId: slotFlightId });
    }

    // 4. Wave-by-wave En-Route Execution
    const legResults = new Map<string, AirspaceLegRunResult>();
    const landedUpstreamOrder: CompiledMissionLeg[] = [];
    const remainingLegsByAirport = new Map<string, number>();
    for (const l of ir.mission.legs) {
      remainingLegsByAirport.set(l.airport, (remainingLegsByAirport.get(l.airport) ?? 0) + 1);
    }
    let abortReason: string | null = null;

    for (const wave of ir.mission.waves) {
      appendAirspaceLog(logPath, { type: 'WAVE_START', wave: wave.number, legs: wave.legs });

      const waveRuns = await Promise.all(
        wave.legs.map(async (legName): Promise<{ readonly result: AirspaceLegRunResult; readonly landedOnMain: boolean }> => {
          const leg = legByName.get(legName);
          const compiled = compiledLegFlights.get(legName);
          const repoDir = leg ? airportRepos.get(leg.airport) : undefined;
          const slot = leg ? bookedSlots.get(leg.airport) : undefined;
          if (!leg || !compiled || !repoDir || !slot) {
            return {
              landedOnMain: false,
              result: {
                leg: legName,
                airport: leg?.airport ?? 'unknown',
                status: 'ABORTED',
                goArounds: 0,
                compatOk: false,
                publishedArtifact: null,
                alternateStatus: null,
                reason: `Internal setup missing for leg "${legName}"`,
              },
            };
          }

          const remainingForAirport = remainingLegsByAirport.get(leg.airport) ?? 1;
          const retainSlotForLaterWave = remainingForAirport > 1;
          remainingLegsByAirport.set(leg.airport, remainingForAirport - 1);

          let slotReleased = false;
          const releaseAirportSlot = (outcome: 'LANDED' | 'ABORTED'): void => {
            if (slotReleased) return;
            if (outcome === 'LANDED' && retainSlotForLaterWave) return;
            slotReleased = true;
            bookedSlots.delete(leg.airport);
            let headSha: string | null = null;
            if (!isDry && outcome === 'LANDED') {
              try {
                headSha = git(['rev-parse', 'HEAD'], repoDir);
              } catch {}
            }
            try {
              slot.tower.releaseClearance(slot.flightId, outcome, headSha, []);
            } catch {}
          };

          let landedOnMain = false;
          let goArounds = 0;
          try {
            // Execute compat_cmd BEFORE fast-forwarding main inside runFlight's runway lock (FIND-04),
            // and retain the prebooked clearance across publish_cmd/artifact verification before releasing!
            const flightRes = await runFlight(compiled, {
              repoRoot: repoDir,
              compiledMap: compiled.map ?? null,
              adapter,
              runId: slot.flightId,
              logDir: path.join(logDir, 'legs', leg.name),
              noSoak: opts.noSoak ?? true,
              applyToRepo: opts.applyToRepo,
              strictMap: opts.strictMap,
              requireProof: opts.requireProof,
              tower: slot.tower,
              prebookedClearanceId: slot.clearance.id,
              retainPrebookedClearance: true,
              preLandCmd: leg.compatCmd,
              maxGoArounds: ir.mission.maxGoArounds,
              leaseTtlMs: ir.mission.slotTtlMs,
            });
            goArounds = flightRes.goArounds ?? 0;

            if (flightRes.status !== 'LANDED') {
              // runFlight released the clearance on ABORTED/MANUAL_HANDOFF and never fast-forwarded main!
              slotReleased = true;
              bookedSlots.delete(leg.airport);
              return {
                landedOnMain: false,
                result: {
                  leg: leg.name,
                  airport: leg.airport,
                  status: flightRes.status,
                  goArounds,
                  compatOk: false,
                  publishedArtifact: null,
                  alternateStatus: null,
                  reason: flightRes.reason,
                },
              };
            }

            landedOnMain = true;
            // compat_cmd already passed inside runFlight (in integrationWorktree) before landing!
            // Gate publish_cmd & artifact verification on `!isDry && Boolean(opts.applyToRepo)` so non-apply runs never mutate repoDir (FIND-15).
            const compatOk = true;
            let publishedArtifact: string | null = !isDry && opts.applyToRepo ? null : leg.artifact;
            if (!isDry && opts.applyToRepo && leg.publishCmd) {
              const pRes = await runCleanCommand(leg.publishCmd, { cwd: repoDir, timeoutMs: 60_000 });
              if (pRes.exitCode !== 0) {
                releaseAirportSlot('ABORTED');
                return {
                  landedOnMain: true,
                  result: {
                    leg: leg.name,
                    airport: leg.airport,
                    status: 'ABORTED',
                    goArounds,
                    compatOk,
                    publishedArtifact: null,
                    alternateStatus: null,
                    reason: `[E_AIRWAY_BROKEN] Leg "${leg.name}" publish_cmd failed (exit ${pRes.exitCode}): ${(pRes.stderr || pRes.stdout).trim().slice(0, 200)}`,
                  },
                };
              }
            }
            if (!isDry && opts.applyToRepo && leg.artifact) {
              const artPath = resolveContainedPath(repoDir, leg.artifact, `Leg "${leg.name}" artifact`);
              if (!fs.existsSync(artPath)) {
                releaseAirportSlot('ABORTED');
                return {
                  landedOnMain: true,
                  result: {
                    leg: leg.name,
                    airport: leg.airport,
                    status: 'ABORTED',
                    goArounds,
                    compatOk,
                    publishedArtifact: null,
                    alternateStatus: null,
                    reason: `[E_AIRWAY_BROKEN] Leg "${leg.name}" expected published artifact "${leg.artifact}" was not created`,
                  },
                };
              }
              publishedArtifact = leg.artifact;
            }

            releaseAirportSlot('LANDED');
            return {
              landedOnMain: true,
              result: {
                leg: leg.name,
                airport: leg.airport,
                status: 'LANDED',
                goArounds,
                compatOk,
                publishedArtifact,
                alternateStatus: null,
                reason: null,
              },
            };
          } catch (err) {
            // Never reject Promise.all past Step 5 compensating rollback (FIND-19)!
            releaseAirportSlot('ABORTED');
            return {
              landedOnMain,
              result: {
                leg: leg.name,
                airport: leg.airport,
                status: 'ABORTED',
                goArounds,
                compatOk: false,
                publishedArtifact: null,
                alternateStatus: null,
                reason: err instanceof Error ? err.message : String(err),
              },
            };
          }
        })
      );

      let waveFailed: AirspaceLegRunResult | null = null;
      for (const { result: r, landedOnMain } of waveRuns) {
        legResults.set(r.leg, r);
        appendAirspaceLog(logPath, { type: 'LEG_DONE', ...r, landedOnMain });
        if (landedOnMain) {
          const leg = legByName.get(r.leg);
          if (leg) landedUpstreamOrder.push(leg);
        }
        if (r.status !== 'LANDED' && waveFailed === null) {
          waveFailed = r;
        }
      }

      if (waveFailed !== null) {
        abortReason = `Wave ${wave.number} leg "${waveFailed.leg}" (${waveFailed.airport}) failed: ${waveFailed.reason ?? waveFailed.status}`;
        break;
      }
    }

    // 5. Partial-Abort Compensating Rollback (Alternate Flights in reverse topological order)
    let anyRolledBack = false;
    let allRollbacksSucceeded = true;
    const failedRollbacks: string[] = [];
    if (abortReason !== null) {
      releaseAllSlots('ABORTED');
      for (const landedLeg of [...landedUpstreamOrder].reverse()) {
        if (!landedLeg.alternatePath) continue;
        const repoDir = airportRepos.get(landedLeg.airport);
        const altIr = compiledAlternateFlights.get(landedLeg.name);
        if (!repoDir || !altIr) {
          allRollbacksSucceeded = false;
          failedRollbacks.push(landedLeg.name);
          continue;
        }
        try {
          const altRes = await runFlight(altIr, {
            repoRoot: repoDir,
            compiledMap: altIr.map ?? null,
            adapter,
            runId: `${runId}-rollback-${landedLeg.name}`,
            logDir: path.join(logDir, 'rollbacks', landedLeg.name),
            noSoak: true,
            applyToRepo: opts.applyToRepo,
            strictMap: opts.strictMap,
            requireProof: opts.requireProof,
            tower: airportTowers.get(landedLeg.airport) ?? null,
          });
          const prev = legResults.get(landedLeg.name);
          if (prev) {
            legResults.set(landedLeg.name, {
              ...prev,
              status: altRes.status === 'LANDED' ? 'ROLLED_BACK' : prev.status,
              alternateStatus: altRes.status,
            });
          }
          if (altRes.status === 'LANDED') {
            anyRolledBack = true;
          } else {
            allRollbacksSucceeded = false;
            failedRollbacks.push(landedLeg.name);
          }
          appendAirspaceLog(logPath, {
            type: 'LEG_ROLLBACK',
            leg: landedLeg.name,
            airport: landedLeg.airport,
            alternateStatus: altRes.status,
          });
        } catch (err) {
          allRollbacksSucceeded = false;
          failedRollbacks.push(landedLeg.name);
          const prev = legResults.get(landedLeg.name);
          if (prev) {
            legResults.set(landedLeg.name, {
              ...prev,
              alternateStatus: 'ABORTED',
              reason: err instanceof Error ? err.message : String(err),
            });
          }
          appendAirspaceLog(logPath, {
            type: 'LEG_ROLLBACK',
            leg: landedLeg.name,
            airport: landedLeg.airport,
            alternateStatus: 'ABORTED',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (failedRollbacks.length > 0) {
        abortReason = `${abortReason}; rollback failed on [${failedRollbacks.join(', ')}]`;
      }
    }

    const orderedLegResults: AirspaceLegRunResult[] = ir.mission.legs.map(
      (l) =>
        legResults.get(l.name) ?? {
          leg: l.name,
          airport: l.airport,
          status: 'SKIPPED',
          goArounds: 0,
          compatOk: false,
          publishedArtifact: null,
          alternateStatus: null,
          reason: 'Skipped after upstream wave abort',
        }
    );

    const finalStatus = abortReason === null ? 'LANDED' : anyRolledBack && allRollbacksSucceeded ? 'ROLLED_BACK' : 'ABORTED';
    appendAirspaceLog(logPath, {
      type: 'MISSION_COMPLETE',
      status: finalStatus,
      reason: abortReason,
    });

    return {
      status: finalStatus,
      mission: ir.mission.name,
      airspace: ir.airspace.name,
      irHash: ir.irHash,
      proofHash: liveProof.proofHash,
      slotOrder: ir.mission.slotOrder,
      legs: orderedLegResults,
      logPath,
      reason: abortReason,
    };
  } finally {
    releaseAllSlots('ABORTED');
  }
}

import crypto from 'node:crypto';
import { FbwError } from './errors.ts';
import { isEmptyOrDotPath, isUnsafeRepoPath } from './globs.ts';
import { FBW_MINOR_VERSION } from './types.ts';
import type {
  AirspaceCounterexample,
  AirspaceIr,
  AirspaceIrCore,
  AirspaceProof,
  AirspaceProofBounds,
  AirspaceTheoremResult,
  AirspaceTlaExportResult,
  CompiledAirport,
  CompiledMissionLeg,
  TheoremStatus,
} from './types.ts';

const MAX_EXPLORED_STATES = 25_000;
const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(',')}}`;
}

function computeAirspaceIrCoreHash(core: AirspaceIrCore): string {
  return crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
}

function computeAirspaceProofHash(core: Omit<AirspaceProof, 'proofHash'>): string {
  return crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
}

export function verifyAirspaceProofHash(proof: AirspaceProof): boolean {
  if (!proof || typeof proof !== 'object' || proof.schema !== 'airspace-proof/v2') return false;
  const { proofHash, ...rest } = proof;
  if (typeof proofHash !== 'string' || proofHash.length !== 64) return false;
  return computeAirspaceProofHash(rest) === proofHash;
}

function sanitizeTlaIdent(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z]/.test(cleaned) ? cleaned : `M_${cleaned}`;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function assertSafePath(raw: unknown, label: string, allowDot = false): string {
  if (typeof raw !== 'string') {
    throw new FbwError('E_IR_INVALID', `${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (allowDot && (trimmed === '.' || trimmed === './')) return '.';
  if (!trimmed || isEmptyOrDotPath(trimmed) || isUnsafeRepoPath(trimmed)) {
    throw new FbwError('E_LOCK_VIOLATION', `${label} "${raw}" must be a safe repository-relative path`);
  }
  return trimmed;
}

/**
 * Full canonical anti-forgery validator for `airspace-ir/v2`.
 * Recomputes and verifies:
 *   - canonical `irHash` over `AirspaceIrCore`
 *   - airport DAG acyclicity and exact `upstream`/`downstream` transitive closures
 *   - safe relative paths on every repo, map, envelope, flight, artifact, and alternate
 *   - exact `budgetMicro` arithmetic
 *   - exact `leg.isNonLeaf` derived from airport dependencies + `after` edges
 *   - canonical topological `mission.slotOrder`
 *   - wave ordering, single scheduling per leg, same-airport exclusivity, and topological wave legality
 */
function validateAirspaceIrCore(raw: unknown): AirspaceIr {
  if (!isRecord(raw)) {
    throw new FbwError('E_IR_INVALID', 'Airspace IR must be a JSON object');
  }
  if (raw['schema'] !== 'airspace-ir/v2') {
    throw new FbwError('E_IR_INVALID', `Unsupported airspace IR schema "${String(raw['schema'])}" (expected "airspace-ir/v2")`);
  }
  const airspaceRaw = raw['airspace'];
  const missionRaw = raw['mission'];
  if (!isRecord(airspaceRaw) || !isRecord(missionRaw)) {
    throw new FbwError('E_IR_INVALID', 'Airspace IR missing airspace or mission object');
  }
  if (typeof airspaceRaw['name'] !== 'string' || !SAFE_IDENT_RE.test(airspaceRaw['name'])) {
    throw new FbwError('E_IR_INVALID', `Invalid airspace name "${String(airspaceRaw['name'])}"`);
  }
  if (typeof missionRaw['name'] !== 'string' || !SAFE_IDENT_RE.test(missionRaw['name'])) {
    throw new FbwError('E_IR_INVALID', `Invalid mission name "${String(missionRaw['name'])}"`);
  }
  if (!Array.isArray(airspaceRaw['airports']) || airspaceRaw['airports'].length === 0) {
    throw new FbwError('E_IR_INVALID', 'Airspace IR must declare at least 1 airport');
  }
  if (!Array.isArray(missionRaw['legs']) || missionRaw['legs'].length === 0) {
    throw new FbwError('E_IR_INVALID', 'Airspace IR must declare at least 1 leg');
  }
  if (!Array.isArray(missionRaw['waves']) || missionRaw['waves'].length === 0) {
    throw new FbwError('E_IR_INVALID', 'Airspace IR must declare at least 1 wave');
  }
  if (!Array.isArray(missionRaw['slotOrder']) || !missionRaw['slotOrder'].every((s): s is string => typeof s === 'string')) {
    throw new FbwError('E_IR_INVALID', 'Airspace IR mission.slotOrder must be a string array');
  }

  const ir = raw as unknown as AirspaceIr;

  // 1. Verify cryptographic irHash first
  const expectedHash = computeAirspaceIrCoreHash({
    schema: ir.schema,
    airspace: ir.airspace,
    mission: ir.mission,
  });
  if (typeof ir.irHash !== 'string' || ir.irHash !== expectedHash) {
    throw new FbwError(
      'E_IR_TAMPERED',
      `Airspace IR hash mismatch (expected ${expectedHash.slice(0, 12)}, got ${String(ir.irHash).slice(0, 12)})`
    );
  }

  // 2. Validate mission scalar bounds
  if (
    ir.mission.budgetUsd !== null &&
    (typeof ir.mission.budgetUsd !== 'number' || !Number.isFinite(ir.mission.budgetUsd) || ir.mission.budgetUsd < 0)
  ) {
    throw new FbwError('E_IR_INVALID', 'Airspace IR mission.budgetUsd must be null or a finite non-negative number');
  }
  const expectedMissionBudgetMicro = ir.mission.budgetUsd === null ? null : Math.round(ir.mission.budgetUsd * 1_000_000);
  if (ir.mission.budgetMicro !== expectedMissionBudgetMicro) {
    throw new FbwError(
      'E_IR_TAMPERED',
      `Airspace IR mission.budgetMicro (${String(ir.mission.budgetMicro)}) disagrees with budgetUsd (${String(ir.mission.budgetUsd)})`
    );
  }
  if (!Number.isInteger(ir.mission.maxGoArounds) || ir.mission.maxGoArounds < 0) {
    throw new FbwError('E_IR_INVALID', 'Airspace IR mission.maxGoArounds must be a non-negative integer');
  }
  if (typeof ir.mission.slotTtlMs !== 'number' || !Number.isFinite(ir.mission.slotTtlMs) || ir.mission.slotTtlMs <= 0 || ir.mission.slotTtlMs > 24 * 3_600_000) {
    throw new FbwError('E_IR_INVALID', 'Airspace IR mission.slotTtlMs must be in (0, 24h]');
  }

  // 3. Recompute airport DAG, upstream/downstream closures, and verify against claimed fields
  const airportMap = new Map<string, CompiledAirport>();
  for (const a of ir.airspace.airports) {
    if (!isRecord(a) || typeof a.name !== 'string' || !SAFE_IDENT_RE.test(a.name)) {
      throw new FbwError('E_IR_INVALID', 'Airspace IR contains malformed airport entry');
    }
    if (airportMap.has(a.name)) {
      throw new FbwError('E_DUPLICATE_DECL', `Duplicate airport "${a.name}" in Airspace IR`);
    }
    assertSafePath(a.repo, `Airport "${a.name}" repo`, true);
    assertSafePath(a.mapPath, `Airport "${a.name}" map`);
    if (a.envelopePath !== null) assertSafePath(a.envelopePath, `Airport "${a.name}" envelope`);
    if (!Array.isArray(a.depends) || !Array.isArray(a.upstream) || !Array.isArray(a.downstream)) {
      throw new FbwError('E_IR_INVALID', `Airport "${a.name}" missing depends/upstream/downstream arrays`);
    }
    airportMap.set(a.name, a);
  }

  const inDeg = new Map<string, number>();
  const out = new Map<string, Set<string>>();
  for (const n of airportMap.keys()) {
    inDeg.set(n, 0);
    out.set(n, new Set());
  }
  for (const a of airportMap.values()) {
    const seen = new Set<string>();
    for (const d of a.depends) {
      if (!isRecord(d) || typeof d.airport !== 'string' || typeof d.via !== 'string' || !d.via.trim()) {
        throw new FbwError('E_AIRWAY_BROKEN', `Malformed depends entry on airport "${a.name}"`);
      }
      if (!airportMap.has(d.airport)) {
        throw new FbwError('E_UNKNOWN_REF', `Airport "${a.name}" depends on unknown airport "${d.airport}"`);
      }
      if (d.airport === a.name) {
        throw new FbwError('E_AIRSPACE_CYCLE', `Airport "${a.name}" self-dependency`);
      }
      if (!seen.has(d.airport)) {
        seen.add(d.airport);
        out.get(d.airport)?.add(a.name);
        inDeg.set(a.name, (inDeg.get(a.name) ?? 0) + 1);
      }
    }
  }

  const topoAirports: string[] = [];
  let readyAirports = [...inDeg.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([n]) => n)
    .sort();
  while (readyAirports.length > 0) {
    const nextReady: string[] = [];
    for (const cur of readyAirports) {
      topoAirports.push(cur);
      for (const nxt of out.get(cur) ?? []) {
        const d = (inDeg.get(nxt) ?? 0) - 1;
        inDeg.set(nxt, d);
        if (d === 0) nextReady.push(nxt);
      }
    }
    readyAirports = nextReady.sort();
  }
  if (topoAirports.length < airportMap.size) {
    throw new FbwError('E_AIRSPACE_CYCLE', `Airspace "${ir.airspace.name}" contains an airport dependency cycle`);
  }

  const computedUpstream = new Map<string, string[]>();
  const computedDownstream = new Map<string, Set<string>>();
  for (const n of airportMap.keys()) computedDownstream.set(n, new Set());
  for (const n of topoAirports) {
    const a = airportMap.get(n);
    const up = new Set<string>();
    for (const d of a?.depends ?? []) {
      up.add(d.airport);
      for (const t of computedUpstream.get(d.airport) ?? []) up.add(t);
    }
    const sortedUp = [...up].sort();
    computedUpstream.set(n, sortedUp);
    for (const u of sortedUp) computedDownstream.get(u)?.add(n);
  }
  for (const a of airportMap.values()) {
    const expUp = computedUpstream.get(a.name) ?? [];
    const expDn = [...(computedDownstream.get(a.name) ?? [])].sort();
    if (!arraysEqual(a.upstream, expUp) || !arraysEqual(a.downstream, expDn)) {
      throw new FbwError(
        'E_IR_TAMPERED',
        `Airport "${a.name}" upstream/downstream closures do not match declared depends topology`
      );
    }
  }

  // 4. Validate legs, recompute legDeps & isNonLeaf, verify slotOrder & waves
  const legMap = new Map<string, CompiledMissionLeg>();
  for (const l of ir.mission.legs) {
    if (!isRecord(l) || typeof l.name !== 'string' || !SAFE_IDENT_RE.test(l.name)) {
      throw new FbwError('E_IR_INVALID', 'Airspace IR contains malformed leg entry');
    }
    if (legMap.has(l.name)) {
      throw new FbwError('E_DUPLICATE_DECL', `Duplicate leg "${l.name}" in Airspace IR`);
    }
    if (!airportMap.has(l.airport)) {
      throw new FbwError('E_UNKNOWN_REF', `Leg "${l.name}" references unknown airport "${l.airport}"`);
    }
    assertSafePath(l.flightPath, `Leg "${l.name}" flight`);
    if (l.compatCmd !== null && typeof l.compatCmd !== 'string') {
      throw new FbwError('E_IR_INVALID', `Leg "${l.name}" compatCmd must be string or null`);
    }
    if (l.publishCmd !== null && typeof l.publishCmd !== 'string') {
      throw new FbwError('E_IR_INVALID', `Leg "${l.name}" publishCmd must be string or null`);
    }
    if (l.artifact !== null) assertSafePath(l.artifact, `Leg "${l.name}" artifact`);
    if (l.alternatePath !== null) assertSafePath(l.alternatePath, `Leg "${l.name}" alternate`);
    if (l.airway !== 'expand_only' && l.airway !== 'leaf' && l.airway !== 'breaking_with_alternate') {
      throw new FbwError('E_IR_INVALID', `Leg "${l.name}" has invalid airway mode "${String(l.airway)}"`);
    }
    if (typeof l.budgetUsd !== 'number' || !Number.isFinite(l.budgetUsd) || l.budgetUsd < 0) {
      throw new FbwError('E_IR_INVALID', `Leg "${l.name}" budgetUsd must be finite non-negative`);
    }
    if (l.budgetMicro !== Math.round(l.budgetUsd * 1_000_000)) {
      throw new FbwError('E_IR_TAMPERED', `Leg "${l.name}" budgetMicro disagrees with budgetUsd`);
    }
    if (!Array.isArray(l.after) || !l.after.every((s): s is string => typeof s === 'string')) {
      throw new FbwError('E_IR_INVALID', `Leg "${l.name}" after must be a string array`);
    }
    legMap.set(l.name, l);
  }

  const legDeps = new Map<string, Set<string>>();
  const legDependents = new Map<string, Set<string>>();
  for (const n of legMap.keys()) {
    legDeps.set(n, new Set());
    legDependents.set(n, new Set());
  }
  for (const l of legMap.values()) {
    for (const aLeg of l.after) {
      if (!legMap.has(aLeg)) throw new FbwError('E_UNKNOWN_REF', `Leg "${l.name}" after unknown leg "${aLeg}"`);
      if (aLeg === l.name) throw new FbwError('E_AIRSPACE_CYCLE', `Leg "${l.name}" self-dependency`);
      legDeps.get(l.name)?.add(aLeg);
      legDependents.get(aLeg)?.add(l.name);
    }
    const upAirports = new Set(computedUpstream.get(l.airport) ?? []);
    for (const other of legMap.values()) {
      if (other.name === l.name) continue;
      if (upAirports.has(other.airport)) {
        legDeps.get(l.name)?.add(other.name);
        legDependents.get(other.name)?.add(l.name);
      }
    }
  }
  for (const l of legMap.values()) {
    const expectedNonLeaf = (legDependents.get(l.name)?.size ?? 0) > 0;
    if (l.isNonLeaf !== expectedNonLeaf) {
      throw new FbwError(
        'E_IR_TAMPERED',
        `Leg "${l.name}" forged isNonLeaf=${String(l.isNonLeaf)} (expected ${String(expectedNonLeaf)})`
      );
    }
  }

  const usedAirports = new Set([...legMap.values()].map((l) => l.airport));
  const expectedSlotOrder = topoAirports.filter((a) => usedAirports.has(a));
  if (!arraysEqual(ir.mission.slotOrder, expectedSlotOrder)) {
    throw new FbwError(
      'E_IR_TAMPERED',
      `Mission "${ir.mission.name}" slotOrder [${ir.mission.slotOrder.join(', ')}] does not match canonical topological order [${expectedSlotOrder.join(', ')}]`
    );
  }

  // Verify wave legality: ascending positive numbers, exact 1x leg coverage, same-airport exclusivity, topological order
  const legWaveMap = new Map<string, number>();
  let prevWave = 0;
  for (const w of ir.mission.waves) {
    if (!isRecord(w) || !Number.isInteger(w.number) || w.number <= prevWave || !Array.isArray(w.legs) || w.legs.length === 0) {
      throw new FbwError('E_IR_INVALID', `Malformed or non-increasing wave in mission "${ir.mission.name}"`);
    }
    prevWave = w.number;
    const airportsInWave = new Set<string>();
    for (const lName of w.legs) {
      const leg = legMap.get(lName);
      if (!leg) throw new FbwError('E_UNKNOWN_REF', `Wave ${w.number} references unknown leg "${String(lName)}"`);
      if (legWaveMap.has(lName)) throw new FbwError('E_DUPLICATE_DECL', `Leg "${lName}" scheduled more than once`);
      if (airportsInWave.has(leg.airport)) {
        throw new FbwError('E_TOWER_CONFLICT', `Wave ${w.number} schedules multiple concurrent legs on airport "${leg.airport}"`);
      }
      airportsInWave.add(leg.airport);
      legWaveMap.set(lName, w.number);
    }
  }
  if (legWaveMap.size !== legMap.size) {
    throw new FbwError('E_IR_INVALID', `Mission "${ir.mission.name}" schedule omits one or more declared legs`);
  }
  for (const [lName, deps] of legDeps.entries()) {
    const myWave = legWaveMap.get(lName);
    if (myWave === undefined) continue;
    for (const dep of deps) {
      const depWave = legWaveMap.get(dep);
      if (depWave !== undefined && depWave >= myWave) {
        throw new FbwError(
          'E_AIRSPACE_CYCLE',
          `Wave schedule violation: leg "${lName}" (wave ${myWave}) depends on "${dep}" (wave ${depWave})`
        );
      }
    }
  }

  return ir;
}

function assertEmbeddedProofMatches(rawProof: unknown, ir: AirspaceIr, liveProof: AirspaceProof): void {
  if (!isRecord(rawProof)) {
    throw new FbwError('E_IR_TAMPERED', 'Airspace IR embedded proof must be an object or null');
  }
  const p = rawProof as unknown as AirspaceProof;
  const validStatus = p.status === 'PROVEN' || p.status === 'REFUTED' || p.status === 'INCONCLUSIVE';
  const reqIds = ['T7_BACKWARD_COMPAT_AIRWAY', 'T8_DEADLOCK_FREE_SLOTS', 'T9_MIXED_TRAFFIC_CONTAINMENT'] as const;
  const theoremIds = Array.isArray(p.theorems) ? new Set(p.theorems.map((t) => t?.id)) : new Set<string>();
  const hasAllTheorems = reqIds.every((id) => theoremIds.has(id));
  const statusConsistent =
    p.status !== 'PROVEN' || (Array.isArray(p.theorems) && p.theorems.every((t) => t && t.status === 'PROVEN'));
  if (
    !validStatus ||
    !verifyAirspaceProofHash(p) ||
    p.irHash !== ir.irHash ||
    p.mission !== ir.mission.name ||
    p.airspace !== ir.airspace.name ||
    !hasAllTheorems ||
    !statusConsistent ||
    p.status !== liveProof.status ||
    p.proofHash !== liveProof.proofHash
  ) {
    throw new FbwError(
      'E_IR_TAMPERED',
      `Airspace IR "${ir.mission.name}" carries a tampered or forged embedded airspace-proof/v2 certificate`
    );
  }
}

export function validateCompiledAirspaceIr(raw: unknown): AirspaceIr {
  const ir = validateAirspaceIrCore(raw);
  const rawRec = raw as Record<string, unknown>;
  if (rawRec['proof'] !== undefined && rawRec['proof'] !== null) {
    assertEmbeddedProofMatches(rawRec['proof'], ir, proveValidatedAirspace(ir));
  }
  return ir;
}

export function verifyAirspaceIrHash(ir: unknown): AirspaceIr {
  return validateCompiledAirspaceIr(ir);
}

interface ExploredState {
  readonly waveIdx: number;
  readonly status: 'RUNNING' | 'LANDED' | 'ABORTED' | 'ROLLED_BACK';
  readonly landedMask: bigint;
  readonly goAroundsUsed: number;
  readonly costMicro: number;
  readonly vfrPending: boolean;
  readonly unverifiedVfrLanded: boolean;
  readonly brokenContractStranded: boolean;
  readonly trace: string[];
}

function legIsSafeOnPartialAbort(leg: CompiledMissionLeg): boolean {
  if (!leg.isNonLeaf) return true;
  if (leg.airway === 'expand_only') {
    return leg.compatCmd !== null && leg.compatCmd.trim().length > 0;
  }
  if (leg.airway === 'breaking_with_alternate') {
    return leg.alternatePath !== null && leg.alternatePath.trim().length > 0;
  }
  return leg.alternatePath !== null && leg.alternatePath.trim().length > 0;
}

function legHasAlternateRollback(leg: CompiledMissionLeg): boolean {
  return leg.alternatePath !== null && leg.alternatePath.trim().length > 0;
}

function legHasPostLandGate(leg: CompiledMissionLeg): boolean {
  return (
    (leg.compatCmd !== null && leg.compatCmd.trim().length > 0) ||
    (leg.publishCmd !== null && leg.publishCmd.trim().length > 0) ||
    (leg.artifact !== null && leg.artifact.trim().length > 0)
  );
}

function verifyTopologicalSlotOrder(airports: readonly CompiledAirport[], slotOrder: readonly string[]): {
  readonly ok: boolean;
  readonly reason: string;
} {
  const pos = new Map<string, number>(slotOrder.map((name, idx) => [name, idx]));
  const byName = new Map<string, CompiledAirport>(airports.map((a) => [a.name, a]));
  for (const name of slotOrder) {
    const a = byName.get(name);
    if (!a) return { ok: false, reason: `slotOrder references unknown airport "${name}"` };
    const myPos = pos.get(name) ?? -1;
    for (const up of a.upstream) {
      const upPos = pos.get(up);
      if (upPos !== undefined && upPos >= myPos) {
        return {
          ok: false,
          reason: `Airport "${name}" (slot ${myPos}) is booked before upstream airport "${up}" (slot ${upPos})`,
        };
      }
    }
  }
  return { ok: true, reason: `Global topological slot booking order [${slotOrder.join(' -> ')}] is strictly acyclic` };
}

/**
 * Exhaustive finite-state En-Route Airspace Prover (Theorems T7, T8, T9).
 * Validates full canonical IR integrity first, then explores every nominal wave
 * advance, adversarial VFR disturbance + bounded GO_AROUND, and partial downstream
 * failure / compensating rollback path (including post-landing compat/publish rollback).
 */
function proveValidatedAirspace(ir: AirspaceIr): AirspaceProof {

  const legs = ir.mission.legs;
  const legIndex = new Map<string, number>(legs.map((l, i) => [l.name, i]));
  const waves = ir.mission.waves;
  const airportByName = new Map<string, CompiledAirport>(ir.airspace.airports.map((a) => [a.name, a]));

  const waveLegIndices: number[][] = waves.map((w) =>
    w.legs.map((name) => {
      const idx = legIndex.get(name);
      if (idx === undefined) throw new FbwError('E_IR_INVALID', `Wave ${w.number} references unknown leg "${name}"`);
      return idx;
    })
  );

  const slotCheck = verifyTopologicalSlotOrder(ir.airspace.airports, ir.mission.slotOrder);
  const ttlBounded = ir.mission.slotTtlMs > 0 && Number.isFinite(ir.mission.slotTtlMs) && ir.mission.slotTtlMs <= 24 * 3_600_000;
  const allMissionAirportsMapped = ir.mission.slotOrder.every((aName) => {
    const a = airportByName.get(aName);
    return Boolean(a && a.mapPath.trim().length > 0);
  });

  const airwayViolations: string[] = [];
  for (const leg of legs) {
    if (leg.airway === 'expand_only' && (!leg.compatCmd || !leg.compatCmd.trim())) {
      airwayViolations.push(`Leg "${leg.name}" declares airway expand_only without compat_cmd`);
    }
    if (leg.airway === 'breaking_with_alternate' && (!leg.alternatePath || !leg.alternatePath.trim())) {
      airwayViolations.push(`Leg "${leg.name}" declares airway breaking_with_alternate without alternate rollback flight`);
    }
    if (leg.isNonLeaf && !legIsSafeOnPartialAbort(leg)) {
      airwayViolations.push(
        `Non-leaf leg "${leg.name}" on airport "${leg.airport}" has downstream dependents but neither expand_only+compat_cmd nor alternate rollback`
      );
    }
  }

  const init: ExploredState = {
    waveIdx: 0,
    status: 'RUNNING',
    landedMask: 0n,
    goAroundsUsed: 0,
    costMicro: 0,
    vfrPending: false,
    unverifiedVfrLanded: false,
    brokenContractStranded: false,
    trace: [],
  };

  const stateKey = (s: ExploredState): string =>
    `${s.waveIdx}|${s.status}|${s.landedMask.toString(16)}|${s.goAroundsUsed}|${s.costMicro}|${s.vfrPending ? 1 : 0}|${s.unverifiedVfrLanded ? 1 : 0}|${s.brokenContractStranded ? 1 : 0}`;

  const initKey = stateKey(init);
  const visited = new Set<string>([initKey]);
  const edgeTargets = new Map<string, Set<string>>();
  const queue: ExploredState[] = [init];
  let transitionsExplored = 0;
  let maxSteps = 0;
  let worstCaseCostMicro = 0;
  let truncated = false;
  let deadlockedStates = 0;
  let shortestWitness: string[] | null = null;

  let t7Counterexample: AirspaceCounterexample | null = null;
  let t8Counterexample: AirspaceCounterexample | null = null;
  let t9Counterexample: AirspaceCounterexample | null = null;

  if (!slotCheck.ok) {
    t8Counterexample = { theorem: 'T8_DEADLOCK_FREE_SLOTS', trace: ['SLOT_BOOKING_CHECK'], detail: slotCheck.reason };
  } else if (!ttlBounded) {
    t8Counterexample = {
      theorem: 'T8_DEADLOCK_FREE_SLOTS',
      trace: ['SLOT_TTL_CHECK'],
      detail: `slot_ttl (${ir.mission.slotTtlMs}ms) is not bounded within (0s, 24h]`,
    };
  }
  if (!allMissionAirportsMapped) {
    t9Counterexample = {
      theorem: 'T9_MIXED_TRAFFIC_CONTAINMENT',
      trace: ['AIRPORT_MAP_CHECK'],
      detail: 'One or more target airports omit a grounded airspace map required for VFR traffic classification',
    };
  }

  const computeAbortOutcome = (landedMask: bigint, failingWaveIndices: readonly number[]) => {
    let stranded = false;
    let rollbackCostMicro = 0;
    let anyRollback = false;
    const isParallelWave = failingWaveIndices.length > 1;
    for (let i = 0; i < legs.length; i += 1) {
      if ((landedMask & (1n << BigInt(i))) === 0n) continue;
      const landedLeg = legs[i];
      if (!landedLeg) continue;
      if (!legIsSafeOnPartialAbort(landedLeg)) {
        stranded = true;
      }
      if (legHasAlternateRollback(landedLeg)) {
        anyRollback = true;
        rollbackCostMicro += landedLeg.budgetMicro;
      }
    }
    // Same-wave rollback: any leg in a parallel wave (>=2 legs) OR with a post-land gate (compat/publish/artifact)
    // can land before the wave fails and trigger its compensating alternate rollback!
    for (const idx of failingWaveIndices) {
      const wLeg = legs[idx];
      if (!wLeg) continue;
      if ((isParallelWave || legHasPostLandGate(wLeg)) && legHasAlternateRollback(wLeg)) {
        anyRollback = true;
        rollbackCostMicro += wLeg.budgetMicro;
      }
    }
    return { stranded, rollbackCostMicro, anyRollback };
  };

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head];
    head += 1;
    if (!cur) continue;
    const curKey = stateKey(cur);

    if (cur.costMicro > worstCaseCostMicro) worstCaseCostMicro = cur.costMicro;

    if (cur.status === 'LANDED' && shortestWitness === null) {
      shortestWitness = cur.trace;
    }

    if (cur.brokenContractStranded && t7Counterexample === null) {
      t7Counterexample = {
        theorem: 'T7_BACKWARD_COMPAT_AIRWAY',
        trace: cur.trace,
        detail: airwayViolations[0] ?? 'Downstream failure stranded an uncompensated non-expand-only upstream airway',
      };
    }

    if (ir.mission.budgetMicro !== null && cur.costMicro > ir.mission.budgetMicro && t8Counterexample === null) {
      t8Counterexample = {
        theorem: 'T8_DEADLOCK_FREE_SLOTS',
        trace: cur.trace,
        detail: `Worst-case mission spend $${(cur.costMicro / 1_000_000).toFixed(2)} exceeds budget cap $${(ir.mission.budgetMicro / 1_000_000).toFixed(2)}`,
      };
    }

    if (cur.unverifiedVfrLanded && t9Counterexample === null) {
      t9Counterexample = {
        theorem: 'T9_MIXED_TRAFFIC_CONTAINMENT',
        trace: cur.trace,
        detail: 'Mission reached LANDED state with unverified VFR disturbance taint',
      };
    }

    if (cur.status !== 'RUNNING') continue;

    const wave = waves[cur.waveIdx];
    const indices = waveLegIndices[cur.waveIdx];
    if (!wave || !indices) {
      deadlockedStates += 1;
      continue;
    }

    const waveCostMicro = indices.reduce((sum, idx) => sum + (legs[idx]?.budgetMicro ?? 0), 0);
    const waveLegNames = wave.legs.join(' || ');
    const nextStates: ExploredState[] = [];

    if (!cur.vfrPending) {
      // Transition 1: Nominal wave execution succeeds -> advance wave or LANDED
      let nextLanded = cur.landedMask;
      for (const idx of indices) nextLanded |= 1n << BigInt(idx);
      const isFinalWave = cur.waveIdx + 1 >= waves.length;
      nextStates.push({
        waveIdx: cur.waveIdx + 1,
        status: isFinalWave ? 'LANDED' : 'RUNNING',
        landedMask: nextLanded,
        goAroundsUsed: cur.goAroundsUsed,
        costMicro: cur.costMicro + waveCostMicro,
        vfrPending: false,
        unverifiedVfrLanded: false,
        brokenContractStranded: false,
        trace: [...cur.trace, `wave ${wave.number} [${waveLegNames}] -> ${isFinalWave ? 'LANDED' : 'OK'}`],
      });

      // Transition 2: Adversarial VFR traffic arrives on an airport during this wave
      nextStates.push({
        waveIdx: cur.waveIdx,
        status: 'RUNNING',
        landedMask: cur.landedMask,
        goAroundsUsed: cur.goAroundsUsed,
        costMicro: cur.costMicro,
        vfrPending: true,
        unverifiedVfrLanded: false,
        brokenContractStranded: false,
        trace: [...cur.trace, `wave ${wave.number} [${waveLegNames}] <- VFR_TRAFFIC_NOTAM`],
      });

      // Transition 3: Wave fails -> rollback all landed alternates + same-wave parallel/post-land alternates!
      const { stranded, rollbackCostMicro, anyRollback } = computeAbortOutcome(cur.landedMask, indices);
      nextStates.push({
        waveIdx: cur.waveIdx,
        status: anyRollback && !stranded ? 'ROLLED_BACK' : 'ABORTED',
        landedMask: cur.landedMask,
        goAroundsUsed: cur.goAroundsUsed,
        costMicro: cur.costMicro + waveCostMicro + rollbackCostMicro,
        vfrPending: false,
        unverifiedVfrLanded: false,
        brokenContractStranded: stranded,
        trace: [
          ...cur.trace,
          `wave ${wave.number} [${waveLegNames}] -> FAIL${
            stranded ? ' (STRANDED_BREAKING_AIRWAY)' : anyRollback ? ' -> ROLLED_BACK' : ' -> CLEAN_ABORT'
          }`,
        ],
      });
    } else {
      // VFR disturbance pending on wave `cur.waveIdx`
      if (cur.goAroundsUsed < ir.mission.maxGoArounds) {
        nextStates.push({
          waveIdx: cur.waveIdx,
          status: 'RUNNING',
          landedMask: cur.landedMask,
          goAroundsUsed: cur.goAroundsUsed + 1,
          costMicro: cur.costMicro,
          vfrPending: false,
          unverifiedVfrLanded: false,
          brokenContractStranded: false,
          trace: [
            ...cur.trace,
            `wave ${wave.number} -> GO_AROUND (${cur.goAroundsUsed + 1}/${ir.mission.maxGoArounds}) REVERIFIED`,
          ],
        });
      }
      const { stranded, rollbackCostMicro, anyRollback } = computeAbortOutcome(cur.landedMask, indices);
      nextStates.push({
        waveIdx: cur.waveIdx,
        status: anyRollback && !stranded ? 'ROLLED_BACK' : 'ABORTED',
        landedMask: cur.landedMask,
        goAroundsUsed: cur.goAroundsUsed,
        costMicro: cur.costMicro + waveCostMicro + rollbackCostMicro,
        vfrPending: false,
        unverifiedVfrLanded: false,
        brokenContractStranded: stranded,
        trace: [
          ...cur.trace,
          `wave ${wave.number} -> ${
            cur.goAroundsUsed >= ir.mission.maxGoArounds ? 'GO_AROUND_EXHAUSTED' : 'VFR_REBASE_CONFLICT'
          } -> ${anyRollback && !stranded ? 'ROLLED_BACK' : 'CLEAN_ABORT'}`,
        ],
      });
    }

    if (nextStates.length === 0) {
      deadlockedStates += 1;
      continue;
    }

    let targets = edgeTargets.get(curKey);
    if (!targets) {
      targets = new Set<string>();
      edgeTargets.set(curKey, targets);
    }

    for (const nxt of nextStates) {
      transitionsExplored += 1;
      const k = stateKey(nxt);
      targets.add(k);
      if (!visited.has(k)) {
        if (visited.size >= MAX_EXPLORED_STATES) {
          truncated = true;
          break;
        }
        visited.add(k);
        queue.push(nxt);
      }
    }
    if (truncated) break;
  }

  // Exact longest-path DAG relaxation over ALL reachable edges (prevents BFS first-discovery under-reporting on $0 waves!)
  const longestDepth = new Map<string, number>([[initKey, 0]]);
  for (let iter = 0; iter < visited.size; iter += 1) {
    let changed = false;
    for (const [u, targets] of edgeTargets.entries()) {
      const du = longestDepth.get(u);
      if (du === undefined) continue;
      for (const v of targets) {
        const dv = longestDepth.get(v) ?? -1;
        if (du + 1 > dv) {
          longestDepth.set(v, du + 1);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  for (const d of longestDepth.values()) {
    if (d > maxSteps) maxSteps = d;
  }

  if (airwayViolations.length > 0 && t7Counterexample === null) {
    t7Counterexample = {
      theorem: 'T7_BACKWARD_COMPAT_AIRWAY',
      trace: ['AIRWAY_CONTRACT_CHECK'],
      detail: airwayViolations.join('; '),
    };
  }

  if ((deadlockedStates > 0 || shortestWitness === null) && t8Counterexample === null) {
    t8Counterexample = {
      theorem: 'T8_DEADLOCK_FREE_SLOTS',
      trace: ['REACHABILITY_CHECK'],
      detail:
        deadlockedStates > 0
          ? `Found ${deadlockedStates} deadlocked non-terminal state(s)`
          : 'No reachable path to LANDED exists',
    };
  }

  const statusOf = (cx: AirspaceCounterexample | null): TheoremStatus =>
    cx !== null ? 'REFUTED' : truncated ? 'INCONCLUSIVE' : 'PROVEN';

  const theorems: AirspaceTheoremResult[] = [
    {
      id: 'T7_BACKWARD_COMPAT_AIRWAY',
      title: 'Every landed non-leaf upstream airway is expand-only (compat_cmd) or compensated by an alternate flight',
      formula: 'AG (PARTIAL_ABORT -> all_landed_nonleaf_airways_expand_only_or_compensated)',
      status: statusOf(t7Counterexample),
      evidence:
        t7Counterexample !== null
          ? t7Counterexample.detail
          : `Verified all ${legs.filter((l) => l.isNonLeaf).length} non-leaf airway leg(s) across ${visited.size} states; zero stranded breaking contracts`,
    },
    {
      id: 'T8_DEADLOCK_FREE_SLOTS',
      title: 'Acyclic topological slot ordering, bounded TTL, worst-case budget bound, and deadlock-free reachability',
      formula: 'AG (slot_order_acyclic & bounded_ttl & cost <= budget) & EF LANDED & AG (!terminal -> EX any)',
      status: statusOf(t8Counterexample),
      evidence:
        t8Counterexample !== null
          ? t8Counterexample.detail
          : `Global slot order [${ir.mission.slotOrder.join(' -> ')}] acyclic, TTL=${Math.round(ir.mission.slotTtlMs / 1000)}s, worst-case spend $${(worstCaseCostMicro / 1_000_000).toFixed(2)}${
              ir.mission.budgetUsd !== null ? ` <= $${ir.mission.budgetUsd.toFixed(2)}` : ''
            }, 0 deadlocks across ${visited.size} states`,
    },
    {
      id: 'T9_MIXED_TRAFFIC_CONTAINMENT',
      title: 'Adversarial VFR commits on any airport trigger bounded GO_AROUND re-verification or clean abort',
      formula: 'AG (VFR_DISTURBANCE -> (GO_AROUND_REVERIFIED | CLEAN_ABORT))',
      status: statusOf(t9Counterexample),
      evidence:
        t9Counterexample !== null
          ? t9Counterexample.detail
          : `All ${ir.mission.slotOrder.length} airport(s) mapped; zero VFR-tainted LANDED states across ${visited.size} states (maxGoArounds=${ir.mission.maxGoArounds})`,
    },
  ];

  const counterexamples: AirspaceCounterexample[] = [t7Counterexample, t8Counterexample, t9Counterexample].filter(
    (c): c is AirspaceCounterexample => c !== null
  );

  const overallStatus = counterexamples.length > 0 ? 'REFUTED' : truncated ? 'INCONCLUSIVE' : 'PROVEN';

  const bounds: AirspaceProofBounds = {
    statesExplored: visited.size,
    transitionsExplored,
    maxSteps,
    worstCaseCostMicro,
    worstCaseCostUsd: Number((worstCaseCostMicro / 1_000_000).toFixed(6)),
    budgetCapUsd: ir.mission.budgetUsd,
    maxGoArounds: ir.mission.maxGoArounds,
    slotOrder: ir.mission.slotOrder,
    truncated,
  };

  const core: Omit<AirspaceProof, 'proofHash'> = {
    schema: 'airspace-proof/v2',
    mission: ir.mission.name,
    airspace: ir.airspace.name,
    irHash: ir.irHash,
    status: overallStatus,
    theorems,
    counterexamples,
    shortestWitness,
    bounds,
  };

  return {
    ...core,
    proofHash: computeAirspaceProofHash(core),
  };
}

export function proveAirspace(rawIr: AirspaceIr): AirspaceProof {
  const ir = validateAirspaceIrCore(rawIr);
  const liveProof = proveValidatedAirspace(ir);
  const rawRec = rawIr as unknown as Record<string, unknown>;
  if (rawRec['proof'] !== undefined && rawRec['proof'] !== null) {
    assertEmbeddedProofMatches(rawRec['proof'], ir, liveProof);
  }
  return liveProof;
}

/**
 * Export standalone TLA+ specification + TLC config (.tla / .cfg) verifying
 * T7_BACKWARD_COMPAT_AIRWAY, T8_DEADLOCK_FREE_SLOTS, T9_MIXED_TRAFFIC_CONTAINMENT,
 * worst-case budget (including all declared alternate rollbacks), and termination.
 */
export function exportAirspaceTlaPlus(rawIr: AirspaceIr, proof: AirspaceProof): AirspaceTlaExportResult {
  const ir = validateCompiledAirspaceIr(rawIr);
  const moduleName = `${sanitizeTlaIdent(ir.mission.name)}_AirspaceProof`;
  const waves = ir.mission.waves;
  const legs = ir.mission.legs;
  const legByName = new Map(legs.map((l, idx) => [l.name, { leg: l, idx }]));

  const waveCostExprs = waves.map((w) =>
    w.legs.reduce((acc, lName) => acc + (legByName.get(lName)?.leg.budgetMicro ?? 0), 0)
  );
  const wavePostLandRollbackExprs = waves.map((w) =>
    w.legs.reduce((acc, lName) => {
      const l = legByName.get(lName)?.leg;
      return acc + (l && (w.legs.length > 1 || legHasPostLandGate(l)) && legHasAlternateRollback(l) ? l.budgetMicro : 0);
    }, 0)
  );
  const waveLegSets = waves.map((w) => {
    const ids = w.legs.map((lName) => legByName.get(lName)?.idx ?? 0);
    return `{${ids.join(', ')}}`;
  });

  const safeNonLeafLegs = legs
    .map((l, idx) => ({ idx, ok: legIsSafeOnPartialAbort(l) }))
    .filter((x) => !x.ok)
    .map((x) => x.idx);

  // Charge alternate rollback cost for EVERY leg declaring alternatePath (matches runtime 100%)
  const rollbackCostByLeg = legs.map((l) => (legHasAlternateRollback(l) ? l.budgetMicro : 0));

  const slotOrderOk = verifyTopologicalSlotOrder(ir.airspace.airports, ir.mission.slotOrder).ok;
  const ttlBounded = ir.mission.slotTtlMs > 0 && ir.mission.slotTtlMs <= 24 * 3_600_000;
  const allMapped = ir.mission.slotOrder.every((aName) => {
    const a = ir.airspace.airports.find((x) => x.name === aName);
    return Boolean(a && a.mapPath.trim().length > 0);
  });
  const airwayDeclOk = legs.every((l) => {
    if (l.airway === 'expand_only' && (!l.compatCmd || !l.compatCmd.trim())) return false;
    if (l.airway === 'breaking_with_alternate' && (!l.alternatePath || !l.alternatePath.trim())) return false;
    return legIsSafeOnPartialAbort(l);
  });

  const hasBudgetCap = ir.mission.budgetMicro !== null;
  const budgetCap = ir.mission.budgetMicro ?? 0;
  const maxW = waves.length;

  const waveCostDef =
    waves.length === 0
      ? '0'
      : waves.map((_, i) => `IF w = ${i} THEN ${waveCostExprs[i]}`).join(' ELSE ') + ' ELSE 0';
  const wavePostRbDef =
    waves.length === 0
      ? '0'
      : waves.map((_, i) => `IF w = ${i} THEN ${wavePostLandRollbackExprs[i]}`).join(' ELSE ') + ' ELSE 0';
  const waveLegsDef =
    waves.length === 0
      ? '{}'
      : waves.map((_, i) => `IF w = ${i} THEN ${waveLegSets[i]}`).join(' ELSE ') + ' ELSE {}';
  const rollbackCostExpr =
    rollbackCostByLeg.every((c) => c === 0)
      ? '0'
      : rollbackCostByLeg
          .map((c, i) => (c > 0 ? `(IF ${i} \\in landed THEN ${c} ELSE 0)` : null))
          .filter((x): x is string => x !== null)
          .join(' + ');

  const tla = `--------------------------- MODULE ${moduleName} ---------------------------
EXTENDS Integers, FiniteSets

\\* Auto-generated by @yneves/fbw ${FBW_MINOR_VERSION} En-Route Airspace Prover
\\* Mission: ${ir.mission.name}  Airspace: ${ir.airspace.name}
\\* irHash=${ir.irHash.slice(0, 12)}  proofHash=${proof.proofHash.slice(0, 12)}
\\* SlotOrder: ${ir.mission.slotOrder.join(' -> ')}

CONSTANTS MaxWaves, MaxGoArounds

VARIABLES waveIdx, status, landed, goArounds, costMicro, vfrPending, stranded

vars == <<waveIdx, status, landed, goArounds, costMicro, vfrPending, stranded>>

TerminalStates == {"LANDED", "ABORTED", "ROLLED_BACK"}
UnsafeNonLeafLegs == {${safeNonLeafLegs.join(', ')}}
SlotOrderAcyclic == ${slotOrderOk ? 'TRUE' : 'FALSE'}
SlotTtlBounded == ${ttlBounded ? 'TRUE' : 'FALSE'}
AirportsMapped == ${allMapped ? 'TRUE' : 'FALSE'}
AirwayContractsValid == ${airwayDeclOk ? 'TRUE' : 'FALSE'}
HasBudgetCap == ${hasBudgetCap ? 'TRUE' : 'FALSE'}
BudgetCapMicroUsd == ${budgetCap}

WaveCost(w) == ${waveCostDef}
WavePostLandRollback(w) == ${wavePostRbDef}
WaveLegs(w) == ${waveLegsDef}
RollbackCost == ${rollbackCostExpr}

Init ==
  /\\ waveIdx = 0
  /\\ status = "RUNNING"
  /\\ landed = {}
  /\\ goArounds = 0
  /\\ costMicro = 0
  /\\ vfrPending = FALSE
  /\\ stranded = FALSE

StepNominal ==
  /\\ status = "RUNNING"
  /\\ ~vfrPending
  /\\ waveIdx < MaxWaves
  /\\ waveIdx' = waveIdx + 1
  /\\ status' = IF waveIdx + 1 = MaxWaves THEN "LANDED" ELSE "RUNNING"
  /\\ landed' = landed \\cup WaveLegs(waveIdx)
  /\\ goArounds' = goArounds
  /\\ costMicro' = costMicro + WaveCost(waveIdx)
  /\\ vfrPending' = FALSE
  /\\ stranded' = FALSE

StepVfrArrive ==
  /\\ status = "RUNNING"
  /\\ ~vfrPending
  /\\ waveIdx < MaxWaves
  /\\ vfrPending' = TRUE
  /\\ UNCHANGED <<waveIdx, status, landed, goArounds, costMicro, stranded>>

StepGoAroundReverify ==
  /\\ status = "RUNNING"
  /\\ vfrPending
  /\\ goArounds < MaxGoArounds
  /\\ goArounds' = goArounds + 1
  /\\ vfrPending' = FALSE
  /\\ UNCHANGED <<waveIdx, status, landed, costMicro, stranded>>

StepWaveFail ==
  /\\ status = "RUNNING"
  /\\ waveIdx < MaxWaves
  /\\ LET hasUnsafe == (landed \\cap UnsafeNonLeafLegs) # {}
         totalRb == RollbackCost + WavePostLandRollback(waveIdx)
         extraCost == WaveCost(waveIdx) + totalRb
     IN
       /\\ status' = IF (~hasUnsafe /\\ totalRb > 0) THEN "ROLLED_BACK" ELSE "ABORTED"
       /\\ stranded' = hasUnsafe
       /\\ costMicro' = costMicro + extraCost
       /\\ vfrPending' = FALSE
       /\\ UNCHANGED <<waveIdx, landed, goArounds>>

StutterTerminal ==
  /\\ status \\in TerminalStates
  /\\ UNCHANGED vars

Next ==
  \\/ StepNominal
  \\/ StepVfrArrive
  \\/ StepGoAroundReverify
  \\/ StepWaveFail
  \\/ StutterTerminal

Spec == Init /\\ [][Next]_vars /\\ WF_vars(Next)

InvBackwardCompatAirway ==
  AirwayContractsValid /\\ (~stranded)

InvDeadlockFreeSlots ==
  SlotOrderAcyclic /\\ SlotTtlBounded /\\ ((~HasBudgetCap) \\/ (costMicro <= BudgetCapMicroUsd))

InvMixedTrafficContainment ==
  AirportsMapped /\\ ((status = "LANDED") => (~vfrPending)) /\\ (goArounds <= MaxGoArounds)

Termination == <>(status \\in TerminalStates)

=============================================================================
`;

  const cfg = `SPECIFICATION Spec
CONSTANTS
  MaxWaves = ${maxW}
  MaxGoArounds = ${ir.mission.maxGoArounds}
INVARIANTS
  InvBackwardCompatAirway
  InvDeadlockFreeSlots
  InvMixedTrafficContainment
PROPERTIES
  Termination
`;

  return { moduleName, tla, cfg };
}

/**
 * Export standalone SMT-LIB2 (QF_LIA) exact-horizon bounded model-checking query
 * for Z3 / CVC5. Returns `unsat` iff T7, T8 (including all alternate rollback costs),
 * T9, and termination hold across EVERY reachable execution up to horizon K = maxSteps.
 */
export function exportAirspaceSmtLib2(rawIr: AirspaceIr, proof: AirspaceProof): string {
  const ir = validateCompiledAirspaceIr(rawIr);
  const waves = ir.mission.waves;
  const legs = ir.mission.legs;
  const legByName = new Map(legs.map((l, idx) => [l.name, { leg: l, idx }]));
  const K = Math.max(1, proof.bounds.maxSteps);
  const maxW = waves.length;
  const maxGA = ir.mission.maxGoArounds;
  const budgetCap = ir.mission.budgetMicro;

  const slotOrderOk = verifyTopologicalSlotOrder(ir.airspace.airports, ir.mission.slotOrder).ok;
  const ttlBounded = ir.mission.slotTtlMs > 0 && ir.mission.slotTtlMs <= 24 * 3_600_000;
  const allMapped = ir.mission.slotOrder.every((aName) => {
    const a = ir.airspace.airports.find((x) => x.name === aName);
    return Boolean(a && a.mapPath.trim().length > 0);
  });
  const airwayDeclOk = legs.every((l) => {
    if (l.airway === 'expand_only' && (!l.compatCmd || !l.compatCmd.trim())) return false;
    if (l.airway === 'breaking_with_alternate' && (!l.alternatePath || !l.alternatePath.trim())) return false;
    return legIsSafeOnPartialAbort(l);
  });

  const waveCosts = waves.map((w) =>
    w.legs.reduce((acc, lName) => acc + (legByName.get(lName)?.leg.budgetMicro ?? 0), 0)
  );
  const waveUnsafe = waves.map((w) =>
    w.legs.some((lName) => {
      const entry = legByName.get(lName);
      return entry ? !legIsSafeOnPartialAbort(entry.leg) : true;
    })
  );
  const waveRollbackCosts = waves.map((w) =>
    w.legs.reduce((acc, lName) => {
      const l = legByName.get(lName)?.leg;
      return acc + (l && legHasAlternateRollback(l) ? l.budgetMicro : 0);
    }, 0)
  );
  const wavePostLandRbCosts = waves.map((w) =>
    w.legs.reduce((acc, lName) => {
      const l = legByName.get(lName)?.leg;
      return acc + (l && (w.legs.length > 1 || legHasPostLandGate(l)) && legHasAlternateRollback(l) ? l.budgetMicro : 0);
    }, 0)
  );

  // Status encoding: 0 = RUNNING, 1 = LANDED, 2 = ABORTED, 3 = ROLLED_BACK
  const lines: string[] = [
    `; @yneves/fbw ${FBW_MINOR_VERSION} En-Route Airspace SMT-LIB2 (QF_LIA) Exact-Horizon Proof`,
    `; Mission: ${ir.mission.name}  Airspace: ${ir.airspace.name}  irHash=${ir.irHash.slice(0, 12)}  K=${K}`,
    `; Expected Z3 result for PROVEN mission: unsat`,
    `(set-logic QF_LIA)`,
    ``,
  ];

  for (let t = 0; t <= K; t += 1) {
    lines.push(`(declare-const w_${t} Int)`);
    lines.push(`(declare-const st_${t} Int)`);
    lines.push(`(declare-const ga_${t} Int)`);
    lines.push(`(declare-const cost_${t} Int)`);
    lines.push(`(declare-const vfr_${t} Bool)`);
    lines.push(`(declare-const stranded_${t} Bool)`);
    lines.push(`(declare-const has_unsafe_${t} Bool)`);
    lines.push(`(declare-const rb_cost_${t} Int)`);
  }

  lines.push(``);
  lines.push(`; Initial state (t=0)`);
  lines.push(`(assert (= w_0 0))`);
  lines.push(`(assert (= st_0 0))`);
  lines.push(`(assert (= ga_0 0))`);
  lines.push(`(assert (= cost_0 0))`);
  lines.push(`(assert (not vfr_0))`);
  lines.push(`(assert (not stranded_0))`);
  lines.push(`(assert (not has_unsafe_0))`);
  lines.push(`(assert (= rb_cost_0 0))`);

  for (let t = 0; t < K; t += 1) {
    const n = t + 1;
    const waveBranches: string[] = [];

    for (let wi = 0; wi < maxW; wi += 1) {
      const wCost = waveCosts[wi] ?? 0;
      const wRb = waveRollbackCosts[wi] ?? 0;
      const wPostRb = wavePostLandRbCosts[wi] ?? 0;
      const isFinal = wi + 1 === maxW;
      const unsafeAfter = waveUnsafe[wi] ? 'true' : `has_unsafe_${t}`;

      // 1. Nominal advance
      waveBranches.push(
        `(and (= st_${t} 0) (= w_${t} ${wi}) (not vfr_${t}) ` +
          `(= w_${n} ${wi + 1}) (= st_${n} ${isFinal ? 1 : 0}) (= ga_${n} ga_${t}) ` +
          `(= cost_${n} (+ cost_${t} ${wCost})) (not vfr_${n}) (not stranded_${n}) ` +
          `(= has_unsafe_${n} ${unsafeAfter}) (= rb_cost_${n} (+ rb_cost_${t} ${wRb})))`
      );
      // 2. VFR arrival
      waveBranches.push(
        `(and (= st_${t} 0) (= w_${t} ${wi}) (not vfr_${t}) ` +
          `(= w_${n} w_${t}) (= st_${n} 0) (= ga_${n} ga_${t}) (= cost_${n} cost_${t}) ` +
          `vfr_${n} (not stranded_${n}) (= has_unsafe_${n} has_unsafe_${t}) (= rb_cost_${n} rb_cost_${t}))`
      );
      // 3. Bounded GO_AROUND re-verification
      waveBranches.push(
        `(and (= st_${t} 0) (= w_${t} ${wi}) vfr_${t} (< ga_${t} ${maxGA}) ` +
          `(= w_${n} w_${t}) (= st_${n} 0) (= ga_${n} (+ ga_${t} 1)) (= cost_${n} cost_${t}) ` +
          `(not vfr_${n}) (not stranded_${n}) (= has_unsafe_${n} has_unsafe_${t}) (= rb_cost_${n} rb_cost_${t}))`
      );
      // 4. Wave fail (nominal, parallel sibling, post-land, or VFR conflict) -> rollback all landed + same-wave alternates!
      waveBranches.push(
        `(and (= st_${t} 0) (= w_${t} ${wi}) ` +
          `(= w_${n} w_${t}) (= st_${n} (ite (and (not has_unsafe_${t}) (> (+ rb_cost_${t} ${wPostRb}) 0)) 3 2)) ` +
          `(= ga_${n} ga_${t}) (= cost_${n} (+ cost_${t} ${wCost} ${wPostRb} rb_cost_${t})) ` +
          `(not vfr_${n}) (= stranded_${n} has_unsafe_${t}) (= has_unsafe_${n} has_unsafe_${t}) (= rb_cost_${n} rb_cost_${t}))`
      );
    }

    // 5. Terminal stutter
    waveBranches.push(
      `(and (not (= st_${t} 0)) ` +
        `(= w_${n} w_${t}) (= st_${n} st_${t}) (= ga_${n} ga_${t}) (= cost_${n} cost_${t}) ` +
        `(= vfr_${n} vfr_${t}) (= stranded_${n} stranded_${t}) (= has_unsafe_${n} has_unsafe_${t}) (= rb_cost_${n} rb_cost_${t}))`
    );

    lines.push(`(assert (or\n  ${waveBranches.join('\n  ')}))`);
  }

  const violations: string[] = [];
  if (!slotOrderOk || !ttlBounded || !allMapped || !airwayDeclOk) {
    violations.push('true');
  }
  for (let t = 0; t <= K; t += 1) {
    violations.push(`stranded_${t}`);
    violations.push(`(and (= st_${t} 1) vfr_${t})`);
    violations.push(`(> ga_${t} ${maxGA})`);
    if (budgetCap !== null) {
      violations.push(`(> cost_${t} ${budgetCap})`);
    }
  }
  violations.push(`(= st_${K} 0)`);

  lines.push(``);
  lines.push(`; Negation of T7 + T8 + T9 + Termination (unsat => PROVEN)`);
  lines.push(`(assert (or\n  ${violations.join('\n  ')}))`);
  lines.push(`(check-sat)`);
  return `${lines.join('\n')}\n`;
}

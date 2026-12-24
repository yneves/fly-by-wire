import crypto from 'node:crypto';
import path from 'node:path';
import { checkFlight, unifyEnvelopes } from './checker.ts';
import { FbwError, makeDiagnostic } from './errors.ts';
import { expandFlight } from './expander.ts';
import { globsMayOverlap, isEmptyOrDotPath, isUnsafeRepoPath, normalizePosix } from './globs.ts';
import { loadProgramFile } from './loader.ts';
import { checkMap, groundMapToRepo, verifyCompiledMap } from './map.ts';
import { proveFlight, verifyProofHash } from './prover.ts';
import { expandTemplatesAndWaves, instantiateMaps, sanitizeQualifiedName } from './templates.ts';
import type {
  BarIr,
  CompileFlightFileOptions,
  CompileToIrOptions,
  CompiledMap,
  Diagnostic,
  EnvelopeFieldsInput,
  FlightAst,
  FlightIr,
  FlightIrCore,
  FrameIr,
  LandSpecIr,
  LaneIr,
  MapAst,
  ProofTheoremId,
  PulseIr,
  SourceLoc,
  VoteIr,
  VoteQuorum,
  WakeSpecIr,
} from './types.ts';

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x): x is string => typeof x === 'string');
}

function isValidKillRate(v: unknown): v is number | null | undefined {
  return v === null || v === undefined || (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 100);
}

function stableStringify(obj: unknown): string {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return `[${obj.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  }
  if (!isPlainObj(obj)) return JSON.stringify(obj);
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function computeIrHash(ir: FlightIrCore | FlightIr | Record<string, unknown>): string {
  const core: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ir)) {
    if (k !== 'irHash') core[k] = v;
  }
  return crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
}

export function computePreProofIrHash(ir: FlightIrCore | FlightIr | Record<string, unknown>): string {
  const core: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ir)) {
    if (k !== 'irHash' && k !== 'proof') core[k] = v;
  }
  return crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
}

const SAFE_FLIGHT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const SAFE_LANE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*(?:\[\d+\])?$/;
const VALID_ACTIONS_BY_EVENT: ReadonlyMap<string, ReadonlySet<string>> = new Map<string, ReadonlySet<string>>([
  ['flutter', new Set(['reset', 'manual', 'abort'])],
  ['shock', new Set(['split', 'manual', 'abort'])],
  ['clash', new Set(['back', 'manual', 'abort'])],
  ['limit', new Set(['manual', 'abort'])],
]);

const REQUIRED_PROOF_THEOREMS: readonly ProofTheoremId[] = [
  'T1_TERMINATION',
  'T2_WORST_CASE_BUDGET',
  'T3_NO_UNVERIFIED_LANDING',
  'T4_DESTINATION_COVERAGE',
  'T5_AIRSPACE_AND_DEPENDENCY_SAFETY',
  'T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE',
];

function assertIrShape(ir: unknown, loc: SourceLoc | null = null): asserts ir is FlightIr {
  if (!isPlainObj(ir) || ir['schemaVersion'] !== 'flight-ir/v1') {
    throw new FbwError('E_IR_INVALID', 'Invalid flight-ir/v1 object (missing or invalid schemaVersion)', loc);
  }
  const env = ir['envelope'];
  const frame = ir['frame'];
  const lanes = ir['lanes'];
  const pulses = ir['pulses'];
  const votes = ir['votes'];
  const bars = ir['bars'];
  const name = ir['name'];

  if (
    typeof name !== 'string' ||
    !SAFE_FLIGHT_NAME_RE.test(name) ||
    !isPlainObj(env) ||
    !isPlainObj(frame) ||
    !Array.isArray(lanes) ||
    !Array.isArray(pulses) ||
    !Array.isArray(votes) ||
    !Array.isArray(bars)
  ) {
    throw new FbwError(
      'E_IR_INVALID',
      'Invalid flight-ir/v1 structure (invalid name or missing required envelope, frame, lanes, pulses, votes, or bars)',
      loc
    );
  }
  if (env['locks'] !== undefined && !isStringArray(env['locks'])) {
    throw new FbwError('E_IR_INVALID', 'Invalid flight-ir/v1 envelope.locks (expected array of strings)', loc);
  }
  if (
    env['budgetUsd'] !== null &&
    env['budgetUsd'] !== undefined &&
    (typeof env['budgetUsd'] !== 'number' || !Number.isFinite(env['budgetUsd']))
  ) {
    throw new FbwError('E_IR_INVALID', 'Invalid flight-ir/v1 envelope.budgetUsd (expected finite number or null)', loc);
  }
  const dest = ir['destination'];
  if (dest !== undefined && dest !== null) {
    if (
      !isPlainObj(dest) ||
      typeof dest['name'] !== 'string' ||
      !SAFE_FLIGHT_NAME_RE.test(dest['name']) ||
      typeof dest['mapName'] !== 'string' ||
      !SAFE_FLIGHT_NAME_RE.test(dest['mapName']) ||
      !isStringArray(dest['reach']) ||
      !isStringArray(dest['preserve']) ||
      !isStringArray(dest['requireBeacons'])
    ) {
      throw new FbwError('E_IR_INVALID', 'Invalid flight-ir/v1 destination structure', loc);
    }
  }
  for (let i = 0; i < lanes.length; i += 1) {
    const l = lanes[i];
    if (
      !isPlainObj(l) ||
      typeof l['name'] !== 'string' ||
      !SAFE_LANE_NAME_RE.test(l['name']) ||
      !isStringArray(l['owns']) ||
      !isStringArray(l['reads']) ||
      (l['cmd'] !== null && l['cmd'] !== undefined && typeof l['cmd'] !== 'string') ||
      (l['budgetUsd'] !== null &&
        l['budgetUsd'] !== undefined &&
        (typeof l['budgetUsd'] !== 'number' || !Number.isFinite(l['budgetUsd'])))
    ) {
      throw new FbwError(
        'E_IR_INVALID',
        `Invalid flight-ir/v1 lane at index ${i} (expected valid lane identifier, string[] owns/reads, optional finite numeric budgetUsd, and optional string cmd)`,
        loc
      );
    }
  }
  for (let i = 0; i < pulses.length; i += 1) {
    const p = pulses[i];
    if (
      !isPlainObj(p) ||
      typeof p['name'] !== 'string' ||
      !SAFE_FLIGHT_NAME_RE.test(p['name']) ||
      typeof p['cmd'] !== 'string'
    ) {
      throw new FbwError(
        'E_IR_INVALID',
        `Invalid flight-ir/v1 pulse at index ${i} (expected valid pulse identifier and string cmd)`,
        loc
      );
    }
  }
  for (let i = 0; i < votes.length; i += 1) {
    const v = votes[i];
    if (
      !isPlainObj(v) ||
      typeof v['name'] !== 'string' ||
      !SAFE_FLIGHT_NAME_RE.test(v['name']) ||
      !Array.isArray(v['channels'])
    ) {
      throw new FbwError(
        'E_IR_INVALID',
        `Invalid flight-ir/v1 vote at index ${i} (expected valid vote identifier and channels[])`,
        loc
      );
    }
    const channels = v['channels'];
    for (let ci = 0; ci < channels.length; ci += 1) {
      const ch = channels[ci];
      if (
        !isPlainObj(ch) ||
        typeof ch['kind'] !== 'string' ||
        !SAFE_FLIGHT_NAME_RE.test(ch['kind']) ||
        typeof ch['cmd'] !== 'string' ||
        (ch['beacon'] !== null &&
          ch['beacon'] !== undefined &&
          (typeof ch['beacon'] !== 'string' || !SAFE_FLIGHT_NAME_RE.test(ch['beacon']))) ||
        !isValidKillRate(ch['minKillRate'])
      ) {
        throw new FbwError(
          'E_IR_INVALID',
          `Invalid flight-ir/v1 vote "${v['name']}" channel at index ${ci} (expected valid identifier kind/beacon, string cmd, and numeric minKillRate in (0, 100])`,
          loc
        );
      }
    }
  }
  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    const wake = isPlainObj(b) ? b['wake'] : undefined;
    if (
      !isPlainObj(b) ||
      typeof b['kind'] !== 'string' ||
      !isStringArray(b['targets']) ||
      !Array.isArray(b['handlers']) ||
      (b['pulse'] !== null &&
        b['pulse'] !== undefined &&
        (typeof b['pulse'] !== 'string' || !SAFE_FLIGHT_NAME_RE.test(b['pulse']))) ||
      (b['land'] !== null && b['land'] !== undefined && !isPlainObj(b['land'])) ||
      (wake !== null &&
        wake !== undefined &&
        (!isPlainObj(wake) || (wake['distill'] !== null && wake['distill'] !== undefined && typeof wake['distill'] !== 'string'))) ||
      (b['soakMs'] !== null &&
        b['soakMs'] !== undefined &&
        (typeof b['soakMs'] !== 'number' || !Number.isFinite(b['soakMs']) || b['soakMs'] < 0))
    ) {
      throw new FbwError(
        'E_IR_INVALID',
        `Invalid flight-ir/v1 bar at index ${i} (invalid kind, targets, pulse, land, wake, soakMs, or handlers)`,
        loc
      );
    }
    const handlers = b['handlers'];
    for (let hi = 0; hi < handlers.length; hi += 1) {
      const h = handlers[hi];
      if (!isPlainObj(h) || typeof h['event'] !== 'string' || typeof h['action'] !== 'string') {
        throw new FbwError('E_IR_INVALID', `Invalid flight-ir/v1 bar ${String(b['number'])} handler at index ${hi}`, loc);
      }
    }
  }
}

export function verifyIrHash(ir: unknown): ir is FlightIr {
  if (!isPlainObj(ir) || ir['schemaVersion'] !== 'flight-ir/v1' || typeof ir['irHash'] !== 'string') {
    throw new FbwError('E_IR_INVALID', 'Invalid flight-ir/v1 object (missing schemaVersion or irHash)');
  }
  assertIrShape(ir);
  const actual = computeIrHash(ir);
  if (actual !== ir.irHash) {
    throw new FbwError(
      'E_IR_TAMPERED',
      `Flight IR checksum mismatch (expected ${ir.irHash.slice(0, 12)}, got ${actual.slice(0, 12)})`
    );
  }
  if (ir.proof !== undefined && ir.proof !== null) {
    if (!verifyProofHash(ir.proof)) {
      throw new FbwError('E_IR_TAMPERED', 'Embedded flight-proof/v1 certificate failed proofHash verification');
    }
    const expectedPreHash = computePreProofIrHash(ir);
    if (ir.proof.irHash !== expectedPreHash) {
      throw new FbwError(
        'E_IR_TAMPERED',
        `Embedded flight-proof/v1 irHash mismatch (expected ${expectedPreHash.slice(0, 12)}, got ${String(ir.proof.irHash).slice(0, 12)})`
      );
    }
    if (ir.proof.flight !== ir.name) {
      throw new FbwError(
        'E_IR_TAMPERED',
        `Embedded flight-proof/v1 flight "${ir.proof.flight}" does not match IR flight "${ir.name}"`
      );
    }
    const expectedMapHash = ir.map?.mapHash ?? null;
    if ((ir.proof.mapHash ?? null) !== expectedMapHash) {
      throw new FbwError(
        'E_IR_TAMPERED',
        `Embedded flight-proof/v1 mapHash (${String(ir.proof.mapHash).slice(0, 12)}) does not match IR mapHash (${String(expectedMapHash).slice(0, 12)})`
      );
    }
    const expectedDest = ir.destination?.name ?? null;
    if ((ir.proof.destination ?? null) !== expectedDest) {
      throw new FbwError(
        'E_IR_TAMPERED',
        `Embedded flight-proof/v1 destination "${ir.proof.destination}" does not match IR destination "${expectedDest}"`
      );
    }
    if (
      !Array.isArray(ir.proof.theorems) ||
      ir.proof.theorems.length < 6 ||
      !ir.proof.bounds ||
      typeof ir.proof.bounds !== 'object' ||
      Array.isArray(ir.proof.bounds)
    ) {
      throw new FbwError('E_IR_TAMPERED', 'Embedded flight-proof/v1 certificate is missing required bounds or theorems T1..T6');
    }
    const theoremIds = new Set(ir.proof.theorems.map((t) => t?.id));
    for (const reqId of REQUIRED_PROOF_THEOREMS) {
      if (!theoremIds.has(reqId)) {
        throw new FbwError('E_IR_TAMPERED', `Embedded flight-proof/v1 certificate omits required theorem "${reqId}"`);
      }
    }
    if (ir.proof.status === 'PROVEN' && !ir.proof.theorems.every((t) => t && t.status === 'PROVEN')) {
      throw new FbwError('E_IR_TAMPERED', 'Embedded flight-proof/v1 claims status=PROVEN with non-PROVEN theorem entries');
    }
  }
  return true;
}

/**
 * Re-verify all static Preflight laws directly on a deserialized `flight-ir/v1`
 * object (plus authoritative map constraints when supplied) so crafted or
 * stripped `.ir.json` files cannot bypass compile-time safety laws.
 */
export function validateCompiledIr(
  ir: unknown,
  authoritativeMap: unknown = null,
  loc: SourceLoc | null = null
): ir is FlightIr {
  assertIrShape(ir, loc);
  const diags: Diagnostic[] = [];
  const env = ir.envelope;

  // Re-validate authoritativeMap when supplied programmatically (prevents poisoned downstream/locks)
  let checkedAuthMap: CompiledMap | null = null;
  if (authoritativeMap !== null && authoritativeMap !== undefined) {
    const authRes = verifyCompiledMap(authoritativeMap, loc);
    if (!authRes.ok) {
      diags.push(...authRes.diagnostics);
    } else {
      checkedAuthMap = authRes.compiledMap;
    }
  }

  // Re-validate embedded `ir.map` (catches poisoned upstream/downstream, tampered mapHash, invalid zones/beacons)
  let recheckedMap: CompiledMap | null = null;
  if (ir.map !== undefined && ir.map !== null) {
    const mapRes = verifyCompiledMap(ir.map, loc);
    if (!mapRes.ok) {
      diags.push(...mapRes.diagnostics);
    } else {
      recheckedMap = mapRes.compiledMap;
    }
  }
  const map = checkedAuthMap ?? recheckedMap ?? null;

  // 1. Envelope bounds & lock safety
  if (!Number.isInteger(env.tension) || env.tension < 1) {
    diags.push(makeDiagnostic('E_ENVELOPE_WEAKENED', `Compiled IR envelope tension must be an integer >= 1 (got ${env.tension})`, loc));
  }
  if (!Number.isInteger(env.measureLoc) || env.measureLoc < 1) {
    diags.push(makeDiagnostic('E_ENVELOPE_WEAKENED', `Compiled IR envelope measureLoc must be an integer >= 1 (got ${env.measureLoc})`, loc));
  }
  if (!Number.isInteger(env.minVoteChannels) || env.minVoteChannels < 2) {
    diags.push(
      makeDiagnostic('E_SINGLE_SENSOR', `Compiled IR envelope minVoteChannels must be an integer >= 2 (got ${env.minVoteChannels})`, loc)
    );
  }
  if (!Number.isFinite(env.staleFreezeMs) || env.staleFreezeMs < 1) {
    diags.push(makeDiagnostic('E_ENVELOPE_WEAKENED', 'Compiled IR envelope staleFreezeMs must be >= 1ms', loc));
  }
  if (env.budgetUsd !== null && env.budgetUsd !== undefined && (!Number.isFinite(env.budgetUsd) || env.budgetUsd < 0)) {
    diags.push(makeDiagnostic('E_ENVELOPE_WEAKENED', 'Compiled IR envelope budgetUsd must be >= 0', loc));
  }

  const rawLocks = Array.isArray(env.locks) ? env.locks : [];
  for (const lk of rawLocks) {
    if (isEmptyOrDotPath(lk) || isUnsafeRepoPath(lk)) {
      diags.push(
        makeDiagnostic('E_LOCK_VIOLATION', `Compiled IR lock path "${lk}" is empty, bare ".", absolute, or escapes repository root`, loc)
      );
    }
  }
  const irLocks = rawLocks.map(normalizePosix).filter(Boolean);

  // 2. Frame / destination completeness
  const hasFrame = Boolean(
    typeof ir.frame?.intent === 'string' &&
      ir.frame.intent.trim() &&
      Array.isArray(ir.frame?.exclude) &&
      ir.frame.exclude.length > 0 &&
      ir.frame.exclude.every((e) => typeof e === 'string' && e.trim().length > 0) &&
      typeof ir.frame?.disprove === 'string' &&
      ir.frame.disprove.trim()
  );
  if (!hasFrame) {
    diags.push(makeDiagnostic('E_FRAME_MISSING', 'Compiled IR is missing a complete frame { intent, exclude, disprove }', loc));
  }

  // 3. Authoritative map parity, restricted + preserve locks, destination refs
  const mapZoneByName = new Map((map?.zones ?? []).map((z) => [z.name, z]));
  const mapBeaconByName = new Map((map?.beacons ?? []).map((b) => [b.name, b]));
  const effectiveRequiredLocks = new Set(irLocks);

  if (checkedAuthMap) {
    if (ir.destination || ir.proof || ir.map) {
      if (!ir.map?.mapHash) {
        diags.push(
          makeDiagnostic('E_MAP_DRIFT', `Compiled IR is missing embedded mapHash required by authoritative map "${checkedAuthMap.name}"`, loc)
        );
      } else if (ir.map.mapHash !== checkedAuthMap.mapHash) {
        diags.push(
          makeDiagnostic(
            'E_MAP_DRIFT',
            `Compiled IR mapHash (${ir.map.mapHash.slice(0, 12)}) does not match authoritative map "${checkedAuthMap.name}" (${checkedAuthMap.mapHash.slice(0, 12)})`,
            loc
          )
        );
      }
    }
  }
  if (map) {
    for (const z of map.zones) {
      if (z.restricted) {
        for (const zg of z.globs) {
          const n = normalizePosix(zg);
          effectiveRequiredLocks.add(n);
          if (!irLocks.includes(n)) {
            diags.push(
              makeDiagnostic('E_ENVELOPE_WEAKENED', `Compiled IR is missing restricted zone lock "${n}" from map "${map.name}"`, loc)
            );
          }
        }
      }
    }
  }

  if (ir.destination) {
    const dest = ir.destination;
    if (!map || map.name !== dest.mapName) {
      diags.push(
        makeDiagnostic(
          'E_UNKNOWN_REF',
          `Compiled IR destination "${dest.name}" references map "${dest.mapName}" which is missing or mismatched`,
          loc
        )
      );
    } else {
      if (!Array.isArray(dest.reach) || dest.reach.length === 0) {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR destination "${dest.name}" requires non-empty reach`, loc));
      }
      const reqKinds = new Set<string>();
      const coveredByReq = new Set<string>();
      for (const bName of dest.requireBeacons ?? []) {
        const b = mapBeaconByName.get(bName);
        if (!b) diags.push(makeDiagnostic('E_UNKNOWN_REF', `Compiled IR destination requires unknown beacon "${bName}"`, loc));
        else {
          reqKinds.add(b.kind);
          for (const cz of b.covers) coveredByReq.add(cz);
        }
      }
      if (reqKinds.size < (env.minVoteChannels ?? 2)) {
        diags.push(
          makeDiagnostic(
            'E_SINGLE_SENSOR',
            `Compiled IR destination required beacons span fewer than ${env.minVoteChannels ?? 2} dissimilar kinds`,
            loc
          )
        );
      }
      const preserveSet = new Set(dest.preserve ?? []);
      for (const zName of dest.reach ?? []) {
        const z = mapZoneByName.get(zName);
        if (!z) diags.push(makeDiagnostic('E_UNKNOWN_REF', `Compiled IR destination reach references unknown zone "${zName}"`, loc));
        else {
          if (z.restricted) {
            diags.push(makeDiagnostic('E_LOCK_VIOLATION', `Compiled IR destination cannot reach restricted zone "${zName}"`, loc));
          }
          if (!coveredByReq.has(zName)) {
            diags.push(
              makeDiagnostic('E_SINGLE_SENSOR', `Compiled IR destination reach zone "${zName}" is not covered by required beacons`, loc)
            );
          }
        }
        if (preserveSet.has(zName)) {
          diags.push(makeDiagnostic('E_LOCK_VIOLATION', `Compiled IR destination lists "${zName}" in both reach and preserve`, loc));
        }
      }
      for (const zName of dest.preserve ?? []) {
        const z = mapZoneByName.get(zName);
        if (!z) diags.push(makeDiagnostic('E_UNKNOWN_REF', `Compiled IR destination preserve references unknown zone "${zName}"`, loc));
        else {
          for (const zg of z.globs) {
            const n = normalizePosix(zg);
            effectiveRequiredLocks.add(n);
            if (!irLocks.includes(n)) {
              diags.push(makeDiagnostic('E_ENVELOPE_WEAKENED', `Compiled IR is missing destination.preserve lock "${n}"`, loc));
            }
          }
        }
      }
    }
  }

  // 4. Lanes: unsafe paths, lock overlap, budget accounting
  const laneMap = new Map<string, LaneIr>();
  let totalBudget = 0;
  let hasAnyBudget = false;
  for (const lane of ir.lanes) {
    if (laneMap.has(lane.name)) {
      diags.push(makeDiagnostic('E_DUPLICATE_DECL', `Compiled IR has duplicate lane "${lane.name}"`, loc));
    }
    laneMap.set(lane.name, lane);
    if (lane.budgetUsd !== null && lane.budgetUsd !== undefined) {
      if (typeof lane.budgetUsd !== 'number' || !Number.isFinite(lane.budgetUsd) || lane.budgetUsd < 0) {
        diags.push(makeDiagnostic('E_ENVELOPE_WEAKENED', `Compiled IR lane "${lane.name}" budget cannot be negative`, loc));
      } else {
        totalBudget += lane.budgetUsd;
        hasAnyBudget = true;
      }
    }
    for (const ref of [...(lane.owns ?? []), ...(lane.reads ?? [])]) {
      if (isEmptyOrDotPath(ref) || isUnsafeRepoPath(ref)) {
        diags.push(
          makeDiagnostic(
            'E_LOCK_VIOLATION',
            `Compiled IR lane "${lane.name}" path "${ref}" is empty, bare ".", absolute, or escapes repository root`,
            loc
          )
        );
      }
    }
    for (const owned of lane.owns ?? []) {
      const nOwned = normalizePosix(owned);
      for (const lk of effectiveRequiredLocks) {
        if (globsMayOverlap(nOwned, lk)) {
          diags.push(makeDiagnostic('E_LOCK_VIOLATION', `Compiled IR lane "${lane.name}" owns "${owned}" overlapping lock "${lk}"`, loc));
        }
      }
    }
  }
  if (typeof env.budgetUsd === 'number' && Number.isFinite(env.budgetUsd) && hasAnyBudget && totalBudget > env.budgetUsd + 1e-9) {
    diags.push(
      makeDiagnostic(
        'E_ENVELOPE_WEAKENED',
        `Compiled IR lane budgets ($${totalBudget.toFixed(2)}) exceed envelope budget <= $${env.budgetUsd.toFixed(2)}`,
        loc
      )
    );
  }

  // 5. Pulses & Votes (unique names, dissimilar quorum + beacon kind/minKillRate against map)
  const pulseMap = new Map<string, PulseIr>();
  for (const p of ir.pulses) {
    if (pulseMap.has(p.name) || laneMap.has(p.name)) {
      diags.push(makeDiagnostic('E_DUPLICATE_DECL', `Compiled IR has duplicate/colliding pulse name "${p.name}"`, loc));
    }
    if (
      !p.cmd?.trim() ||
      !Number.isFinite(p.everyMs) ||
      p.everyMs < 1 ||
      !Number.isFinite(p.timeoutMs) ||
      p.timeoutMs < 1 ||
      !Number.isInteger(p.maxRepeatErrorHash) ||
      p.maxRepeatErrorHash < 1
    ) {
      diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR pulse "${p.name}" has invalid cmd, duration, or error_hash`, loc));
    }
    pulseMap.set(p.name, p);
  }
  const voteMap = new Map<string, VoteIr>();
  for (const v of ir.votes) {
    if (voteMap.has(v.name) || laneMap.has(v.name) || pulseMap.has(v.name)) {
      diags.push(makeDiagnostic('E_DUPLICATE_DECL', `Compiled IR has duplicate/colliding vote name "${v.name}"`, loc));
    }
    if (v.quorum !== 'unanimous' && v.quorum !== 'majority') {
      diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR vote "${v.name}" has invalid quorum "${String(v.quorum)}"`, loc));
    }
    if (v.quorum === 'majority' && (v.channels?.length ?? 0) > 12) {
      diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR vote "${v.name}" with quorum "majority" exceeds 12 channel limit`, loc));
    }
    const kinds = new Set<string>();
    for (const ch of v.channels ?? []) {
      kinds.add(ch.kind);
      if (!ch.cmd?.trim()) {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR vote "${v.name}" channel "${ch.kind}" requires non-empty cmd`, loc));
      }
      if (
        ch.minKillRate !== null &&
        ch.minKillRate !== undefined &&
        (typeof ch.minKillRate !== 'number' || !Number.isFinite(ch.minKillRate) || ch.minKillRate <= 0 || ch.minKillRate > 100)
      ) {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR vote "${v.name}" channel "${ch.kind}" has invalid minKillRate`, loc));
      }
      if (ch.beacon) {
        const b = mapBeaconByName.get(ch.beacon);
        if (!b) {
          diags.push(
            makeDiagnostic('E_UNKNOWN_REF', `Compiled IR vote "${v.name}" channel "${ch.kind}" references unknown beacon "${ch.beacon}"`, loc)
          );
        } else {
          if (b.kind !== ch.kind) {
            diags.push(
              makeDiagnostic(
                'E_SYNTAX',
                `Compiled IR vote "${v.name}" channel kind "${ch.kind}" mismatches beacon "${b.name}" kind "${b.kind}"`,
                loc
              )
            );
          }
          if (
            b.minKillRate !== null &&
            (typeof ch.minKillRate !== 'number' || !Number.isFinite(ch.minKillRate) || ch.minKillRate < b.minKillRate)
          ) {
            diags.push(
              makeDiagnostic(
                'E_ENVELOPE_WEAKENED',
                `Compiled IR vote "${v.name}" channel "${ch.kind}" weakens beacon "${b.name}" threshold (requires min ${b.minKillRate}%)`,
                loc
              )
            );
          }
        }
      }
    }
    if (kinds.size < (env.minVoteChannels ?? 2)) {
      diags.push(
        makeDiagnostic('E_SINGLE_SENSOR', `Compiled IR vote "${v.name}" has fewer than ${env.minVoteChannels ?? 2} dissimilar channels`, loc)
      );
    }
    voteMap.set(v.name, v);
  }

  // 6. Bars: increasing numbers, ownership disjointness, tension, bounded handlers, single final cadence, mandatory vote & land
  if (ir.bars.length === 0) {
    diags.push(makeDiagnostic('E_SYNTAX', 'Compiled IR sequence must contain at least 1 bar', loc));
  }
  let prevNum = -Infinity;
  let cadenceCount = 0;
  const barNums = new Set(ir.bars.map((b) => b.number));

  for (let i = 0; i < ir.bars.length; i += 1) {
    const bar = ir.bars[i];
    if (!bar) continue;
    if (!Number.isInteger(bar.number) || bar.number < 1 || bar.number <= prevNum) {
      diags.push(makeDiagnostic('E_UNBOUNDED_LOOP', `Compiled IR bar ${bar.number} is non-integer or not strictly increasing`, loc));
    }
    prevNum = bar.number;

    if (bar.kind === 'cadence') {
      cadenceCount += 1;
      if (cadenceCount > 1 || i !== ir.bars.length - 1) {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR cadence bar ${bar.number} must appear at most once as final bar`, loc));
      }
      if (bar.land && (bar.land.mode !== 'serial' || (bar.land.packet !== 'diff' && bar.land.packet !== 'ast'))) {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR bar ${bar.number} has invalid land options`, loc));
      }
      if (bar.wake) {
        if (bar.wake.subtract !== 'none' && bar.wake.subtract !== 'unused') {
          diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR bar ${bar.number} has invalid wake subtract`, loc));
        }
        if (bar.wake.distill !== null && bar.wake.distill !== undefined) {
          if (isEmptyOrDotPath(bar.wake.distill) || isUnsafeRepoPath(bar.wake.distill)) {
            diags.push(
              makeDiagnostic(
                'E_LOCK_VIOLATION',
                `Compiled IR bar ${bar.number} wake distill path "${bar.wake.distill}" is invalid or escapes repo`,
                loc
              )
            );
          } else {
            const nd = normalizePosix(bar.wake.distill);
            for (const lk of effectiveRequiredLocks) {
              if (globsMayOverlap(nd, lk) || globsMayOverlap(`${nd}/**`, lk)) {
                diags.push(
                  makeDiagnostic(
                    'E_LOCK_VIOLATION',
                    `Compiled IR bar ${bar.number} wake distill path "${bar.wake.distill}" overlaps lock "${lk}"`,
                    loc
                  )
                );
              }
            }
          }
        }
      }
      if ((bar.handlers?.length ?? 0) > 0) {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR cadence bar ${bar.number} cannot declare event handlers`, loc));
      }
      continue;
    }

    if (bar.pulse && !pulseMap.has(bar.pulse)) {
      diags.push(makeDiagnostic('E_UNKNOWN_REF', `Compiled IR bar ${bar.number} references unknown pulse "${bar.pulse}"`, loc));
    }
    if (bar.kind === 'vote') {
      const voteTarget = bar.targets[0];
      if (bar.targets.length !== 1 || voteTarget === undefined || !voteMap.has(voteTarget)) {
        diags.push(makeDiagnostic('E_UNKNOWN_REF', `Compiled IR vote bar ${bar.number} references unknown vote`, loc));
      }
      if (bar.window !== null && bar.window !== undefined) {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR vote bar ${bar.number} cannot specify window`, loc));
      }
      if (bar.pulse !== null && bar.pulse !== undefined) {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR vote bar ${bar.number} cannot attach a pulse`, loc));
      }
    } else if (bar.kind === 'freeze') {
      const laneTarget = bar.targets[0];
      if (bar.targets.length !== 1 || laneTarget === undefined || !laneMap.has(laneTarget)) {
        diags.push(makeDiagnostic('E_UNKNOWN_REF', `Compiled IR freeze bar ${bar.number} references unknown lane`, loc));
      }
      if (bar.window !== null && bar.window !== undefined) {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR freeze bar ${bar.number} cannot specify window`, loc));
      }
    } else if (bar.kind === 'parallel') {
      if (bar.targets.length === 0) {
        diags.push(makeDiagnostic('E_EMPTY_EXPANSION', `Compiled IR parallel bar ${bar.number} must target at least 1 lane`, loc));
      }
      const seenTargets = new Set<string>();
      for (const t of bar.targets) {
        if (seenTargets.has(t)) diags.push(makeDiagnostic('E_DUPLICATE_DECL', `Compiled IR bar ${bar.number} lists duplicate lane "${t}"`, loc));
        seenTargets.add(t);
        if (!laneMap.has(t)) diags.push(makeDiagnostic('E_UNKNOWN_REF', `Compiled IR bar ${bar.number} references unknown lane "${t}"`, loc));
      }
      for (let a = 0; a < bar.targets.length; a += 1) {
        const ta = bar.targets[a];
        const la = ta !== undefined ? laneMap.get(ta) : undefined;
        if (!la) continue;
        for (let b = a + 1; b < bar.targets.length; b += 1) {
          const tb = bar.targets[b];
          const lb = tb !== undefined ? laneMap.get(tb) : undefined;
          if (!lb) continue;
          for (const oa of la.owns ?? []) {
            for (const ob of lb.owns ?? []) {
              if (globsMayOverlap(oa, ob)) {
                diags.push(
                  makeDiagnostic(
                    'E_OWNERSHIP_COLLISION',
                    `Compiled IR bar ${bar.number} runs "${la.name}" (${oa}) concurrently with "${lb.name}" (${ob})`,
                    loc
                  )
                );
              }
            }
          }
        }
      }
      if (bar.window !== null && bar.window !== undefined && (!Number.isInteger(bar.window) || bar.window < 1)) {
        diags.push(makeDiagnostic('E_UNBOUNDED_LOOP', `Compiled IR bar ${bar.number} window must be integer >= 1`, loc));
      }
      const eff = bar.window ?? bar.targets.length;
      if (eff > (env.tension ?? 1)) {
        diags.push(
          makeDiagnostic('E_TENSION_EXCEEDED', `Compiled IR bar ${bar.number} concurrency (${eff}) exceeds tension <= ${env.tension}`, loc)
        );
      }
    } else {
      diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR bar ${bar.number} has unknown kind "${String(bar.kind)}"`, loc));
    }

    const seenEv = new Set<string>();
    for (const h of bar.handlers ?? []) {
      if (seenEv.has(h.event)) diags.push(makeDiagnostic('E_DUPLICATE_DECL', `Compiled IR bar ${bar.number} has duplicate handler "${h.event}"`, loc));
      seenEv.add(h.event);
      if (bar.kind === 'vote' && h.event !== 'clash') {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR vote bar ${bar.number} only allows "on clash" handlers (got "${h.event}")`, loc));
      }
      if ((bar.kind === 'freeze' || bar.kind === 'parallel') && h.event === 'clash') {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR ${bar.kind} bar ${bar.number} cannot declare "on clash" handler`, loc));
      }
      const allowed = VALID_ACTIONS_BY_EVENT.get(h.event);
      if (!allowed || !allowed.has(h.action)) {
        diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR bar ${bar.number} has invalid handler ${h.event} -> ${h.action}`, loc));
      }
      if (h.action === 'reset' && (h.targetBar !== bar.number || h.max === null || !Number.isInteger(h.max) || h.max < 1)) {
        diags.push(makeDiagnostic('E_UNBOUNDED_LOOP', `Compiled IR bar ${bar.number} has invalid reset handler`, loc));
      }
      if (
        h.action === 'back' &&
        (h.targetBar === null || !barNums.has(h.targetBar) || h.targetBar >= bar.number || h.max === null || !Number.isInteger(h.max) || h.max < 1)
      ) {
        diags.push(makeDiagnostic('E_UNBOUNDED_LOOP', `Compiled IR bar ${bar.number} has invalid back handler`, loc));
      }
      if (
        h.action === 'split' &&
        (h.splitLoc === null || !Number.isInteger(h.splitLoc) || h.splitLoc < 1 || h.splitLoc > (env.measureLoc ?? 1) || h.max === null || !Number.isInteger(h.max) || h.max < 1)
      ) {
        diags.push(makeDiagnostic('E_ENVELOPE_WEAKENED', `Compiled IR bar ${bar.number} has invalid split handler`, loc));
      }
      if (h.event === 'limit' && (h.limit === null || !Number.isInteger(h.limit) || h.limit < 1)) {
        diags.push(makeDiagnostic('E_UNBOUNDED_LOOP', `Compiled IR bar ${bar.number} has invalid limit handler`, loc));
      }
    }
  }

  const lastMut = ir.bars.reduce((acc, b, i) => (b.kind === 'freeze' || b.kind === 'parallel' ? i : acc), -1);
  const landIdx = ir.bars.findIndex((b) => b.kind === 'cadence' && b.land);
  if (ir.destination && landIdx < 0) {
    diags.push(makeDiagnostic('E_SYNTAX', `Compiled IR destination "${ir.destination.name}" requires a final cadence bar with land()`, loc));
  }
  if (lastMut >= 0) {
    const endBound = landIdx >= 0 ? landIdx : ir.bars.length;
    if (!ir.bars.slice(lastMut + 1, endBound).some((b) => b.kind === 'vote')) {
      diags.push(makeDiagnostic('E_SINGLE_SENSOR', 'Compiled IR requires a dissimilar vote bar after mutating bars and before landing', loc));
    }
  }

  const firstDiag = diags[0];
  if (firstDiag) {
    throw new FbwError(firstDiag.code, firstDiag.message, firstDiag, diags);
  }
  return true;
}

export function compileToIr(
  flightAst: FlightAst,
  envelopeAst: EnvelopeFieldsInput | null,
  repoRoot: string,
  opts: CompileToIrOptions = {}
): FlightIr {
  const needsPhase1Expansion = Boolean(
    flightAst.sequenceFrom ||
      flightAst.sequenceEntries?.some((e) => e.kind === 'waves' || Boolean(e.autoNumber)) ||
      flightAst.bars.some(
        (b) =>
          Boolean(b.autoNumber) ||
          b.handlers.some((h) => Boolean(h.targetRef)) ||
          (b.kind === 'cadence' && (Boolean(b.soakRef) || Boolean(b.wake?.distillRef)))
      )
  );
  let effectiveFlightAst = flightAst;
  if (needsPhase1Expansion) {
    const effTension = Math.min(
      envelopeAst?.tension ?? Number.POSITIVE_INFINITY,
      flightAst.envelopeOverrides?.tension ?? Number.POSITIVE_INFINITY
    );
    effectiveFlightAst = expandTemplatesAndWaves(flightAst, {
      maps: opts.mapAst ? [opts.mapAst] : [],
      maxTension: Number.isFinite(effTension) ? effTension : 3,
    });
  }

  let compiledMap: CompiledMap | null = opts.compiledMap ?? null;
  if (!compiledMap && opts.mapAst) {
    const mapRes = checkMap(opts.mapAst);
    if (!mapRes.ok) {
      const first = mapRes.diagnostics[0];
      throw new FbwError(first?.code ?? 'E_SYNTAX', first?.message ?? 'Invalid map', first ?? null, mapRes.diagnostics);
    }
    compiledMap = mapRes.compiledMap;
  }

  const { flight: expanded, diagnostics: expDiags } = expandFlight(effectiveFlightAst, repoRoot);
  const check = checkFlight(expanded, envelopeAst, expDiags, compiledMap);
  if (!check.ok) {
    const first = check.diagnostics[0];
    throw new FbwError(first?.code ?? 'E_SYNTAX', first?.message ?? 'Preflight check failed', first ?? null, check.diagnostics);
  }

  // Always ground the map against on-disk files/imports whenever a map is supplied (even without destination!)
  if (compiledMap && opts.groundMap !== false && !expanded.destination && !opts.prove) {
    const ground = groundMapToRepo(compiledMap, repoRoot, { strict: Boolean(opts.strictMap) });
    if (!ground.ok && !opts.allowRefuted) {
      const first = ground.diagnostics[0];
      throw new FbwError(first?.code ?? 'E_MAP_DRIFT', first?.message ?? 'Map grounding failed', first ?? null, ground.diagnostics);
    }
  }

  const frameIntent = expanded.frame?.intent?.trim()
    ? expanded.frame.intent
    : (expanded.destination?.intent ?? '');
  const frameExclude =
    (expanded.frame?.exclude?.length ?? 0) > 0
      ? [...(expanded.frame?.exclude ?? [])]
      : [...(expanded.destination?.exclude ?? [])];
  const frameDisprove = expanded.frame?.disprove?.trim()
    ? expanded.frame.disprove
    : (expanded.destination?.disprove?.trim()
      ? expanded.destination.disprove
      : (expanded.destination ? `required beacons: [${expanded.destination.requireBeacons.join(', ')}]` : ''));
  const frameObj: FrameIr = {
    intent: frameIntent,
    exclude: frameExclude,
    disprove: frameDisprove,
  };

  const baseCore: FlightIrCore = {
    schemaVersion: 'flight-ir/v1',
    name: expanded.name,
    envelope: check.envelope,
    frame: frameObj,
    ...(expanded.destination
      ? {
          destination: {
            name: expanded.destination.name,
            mapName: expanded.destination.mapName,
            reach: [...expanded.destination.reach],
            preserve: [...expanded.destination.preserve],
            requireBeacons: [...expanded.destination.requireBeacons],
          },
        }
      : {}),
    ...(compiledMap ? { map: compiledMap } : {}),
    lanes: expanded.expandedLanes.map((l) => ({
      name: l.name,
      agent: l.agent,
      family: l.family,
      owns: l.owns,
      reads: l.reads,
      budgetUsd: l.budgetUsd,
      cmd: l.cmd,
      expandedFrom: l.expandedFrom,
      boundPath: l.boundPath,
    })),
    expansions: Object.fromEntries(
      [...expanded.groupMembers.entries()].map(([k, v]) => [
        k,
        { matchedCount: v.matchedCount, members: v.members, source: v.source },
      ])
    ),
    pulses: expanded.pulses.map((p) => ({
      name: p.name,
      cmd: p.cmd,
      everyMs: p.everyMs,
      timeoutMs: p.timeoutMs,
      quarantineFlakes: p.quarantineFlakes,
      maxRepeatErrorHash: p.maxRepeatErrorHash,
    })),
    votes: expanded.votes.map((v) => {
      const quorum: VoteQuorum = v.quorum === 'majority' ? 'majority' : 'unanimous';
      return {
        name: v.name,
        quorum,
        channels: v.channels.map((c) => ({
          kind: c.kind,
          cmd: c.cmd,
          ...(c.beacon ? { beacon: c.beacon } : {}),
          minKillRate: c.minKillRate,
          blind: c.blind,
        })),
      };
    }),
    bars: check.resolvedBars.map((b): BarIr => {
      const handlers = b.handlers.map((h) => ({
        event: h.event,
        limit: h.limit,
        action: h.action,
        targetBar: h.targetBar,
        max: h.max,
        splitLoc: h.splitLoc,
      }));
      if (b.kind === 'cadence') {
        const land: LandSpecIr | null = b.land
          ? {
              mode: 'serial',
              packet: b.land.packet === 'ast' ? 'ast' : 'diff',
            }
          : null;
        const wake: WakeSpecIr | null = b.wake
          ? {
              subtract: b.wake.subtract === 'unused' ? 'unused' : 'none',
              distill: b.wake.distill,
            }
          : null;
        return {
          number: b.number,
          kind: b.kind,
          targets: b.resolvedTargets,
          soakMs: b.soakMs,
          soakRaw: b.soakRaw,
          land,
          wake,
          handlers,
        };
      }
      return {
        number: b.number,
        kind: b.kind,
        targets: b.resolvedTargets,
        window: b.window,
        pulse: b.pulse,
        soakMs: 0,
        soakRaw: null,
        land: null,
        wake: null,
        handlers,
      };
    }),
  };

  const preProofIr: FlightIr = { ...baseCore, irHash: computeIrHash(baseCore) };

  const shouldProve = Boolean(expanded.destination || opts.prove);
  if (!shouldProve) {
    return preProofIr;
  }

  const proof = proveFlight(preProofIr, compiledMap, {
    repoRoot: opts.groundMap === false ? null : repoRoot,
    strictMap: Boolean(opts.strictMap),
    maxStates: opts.maxStates,
  });

  if (proof.status !== 'PROVEN' && !opts.allowRefuted) {
    const code = proof.status === 'INCONCLUSIVE' ? 'E_PROOF_STATE_LIMIT' : 'E_PROOF_FAILED';
    const failedTheorems = proof.theorems.filter((t) => t.status !== 'PROVEN');
    const diags = failedTheorems.map((t) => {
      const cx = proof.counterexamples.find((c) => c.theorem === t.id);
      const traceNote = cx?.trace?.length ? ` | counterexample: ${cx.trace.join(' -> ')}` : '';
      return makeDiagnostic(code, `[${t.id}] ${t.evidence}${traceNote}`, expanded.destination?.loc ?? expanded.loc, {
        theorem: t.id,
        counterexample: cx ?? null,
      });
    });
    const first = diags[0];
    throw new FbwError(first?.code ?? code, first?.message ?? 'Flight proof failed', first ?? null, diags);
  }

  // Embed the complete flight-proof/v1 certificate verbatim so verifyProofHash(ir.proof) === true!
  const finalCore: FlightIrCore = {
    ...baseCore,
    proof,
  };
  return { ...finalCore, irHash: computeIrHash(finalCore) };
}

export function compileFlightFile(
  flightPath: string,
  {
    envelopePath = null,
    mapPath = null,
    repoRoot = process.cwd(),
    prove = false,
    allowRefuted = false,
    strictMap = false,
    groundMap = true,
  }: CompileFlightFileOptions = {}
): FlightIr {
  const absRepo = path.resolve(repoRoot);
  const absFlight = path.resolve(flightPath);
  const parsedFlight = loadProgramFile(absFlight, { repoRoot: absRepo });

  const flightAst = parsedFlight.flights[0];
  if (parsedFlight.flights.length !== 1 || !flightAst) {
    throw new FbwError(
      'E_SYNTAX',
      `Expected exactly 1 flight block in ${absFlight}, found ${parsedFlight.flights.length}`,
      { file: absFlight, line: 1, col: 1 }
    );
  }

  const flightMaps = instantiateMaps(parsedFlight);
  let envAst: EnvelopeFieldsInput | null = null;

  if (envelopePath) {
    const absEnv = path.resolve(envelopePath);
    const parsedEnv = loadProgramFile(absEnv, { repoRoot: absRepo });
    const firstEnv = parsedEnv.envelopes[0];
    if (!firstEnv) {
      throw new FbwError('E_SYNTAX', `Expected at least 1 envelope block in ${absEnv}`, { file: absEnv, line: 1, col: 1 });
    }
    let resolvedBaseEnv: EnvelopeFieldsInput;
    if (flightAst.baseEnvelope) {
      const targetEnvName = flightAst.baseEnvelope;
      const found =
        parsedEnv.envelopes.find((e) => e.name === targetEnvName) ??
        parsedEnv.envelopes.find((e) => sanitizeQualifiedName(e.name) === sanitizeQualifiedName(targetEnvName)) ??
        null;
      if (!found) {
        throw new FbwError(
          'E_UNKNOWN_REF',
          `Flight "${flightAst.name}" references envelope "${flightAst.baseEnvelope}" which was not found in authoritative ${absEnv}`,
          flightAst.loc
        );
      }
      resolvedBaseEnv = found;
    } else {
      resolvedBaseEnv = firstEnv;
    }
    envAst = resolvedBaseEnv;

    // In-file or imported envelope blocks may only tighten the authoritative --envelope, never shadow/weaken it.
    if (parsedFlight.envelopes.length > 0) {
      const inFile = flightAst.baseEnvelope
        ? (parsedFlight.envelopes.find((e) => e.name === flightAst.baseEnvelope) ??
          parsedFlight.envelopes.find((e) => e.name === resolvedBaseEnv.name))
        : (parsedFlight.envelopes.find((e) => e.name === resolvedBaseEnv.name) ?? parsedFlight.envelopes[0]);
      if (inFile) {
        const diags: Diagnostic[] = [];
        const merged = unifyEnvelopesForIr(resolvedBaseEnv, inFile, diags, inFile.loc);
        const firstMergeDiag = diags[0];
        if (firstMergeDiag) {
          throw new FbwError(firstMergeDiag.code, firstMergeDiag.message, firstMergeDiag, diags);
        }
        envAst = {
          ...merged,
          staleFreezeMs: merged.staleExplicit ? merged.staleFreezeMs : null,
          loc: resolvedBaseEnv.loc ?? null,
        };
      }
    }
  } else if (flightAst.baseEnvelope) {
    envAst = parsedFlight.envelopes.find((e) => e.name === flightAst.baseEnvelope) ?? null;
    if (!envAst) {
      throw new FbwError(
        'E_UNKNOWN_REF',
        `Flight "${flightAst.name}" references envelope "${flightAst.baseEnvelope}" which was not found`,
        flightAst.loc
      );
    }
  } else if (parsedFlight.envelopes.length > 0) {
    envAst = parsedFlight.envelopes[0] ?? null;
  }

  if (envAst?.name && envAst.name.includes('.')) {
    envAst = { ...envAst, name: sanitizeQualifiedName(envAst.name) };
  }

  let mapAst: MapAst | null = null;
  let availableMaps: MapAst[] = [...flightMaps];
  if (mapPath) {
    const absMap = path.resolve(mapPath);
    const parsedMap = loadProgramFile(absMap, { repoRoot: absRepo });
    const loadedMaps = instantiateMaps(parsedMap);
    if (loadedMaps.length === 0) {
      throw new FbwError('E_SYNTAX', `Expected at least 1 map block in ${absMap}`, { file: absMap, line: 1, col: 1 });
    }
    // Authoritative --map strictly governs map resolution (imported flight maps cannot shadow or hijack auto_waves)
    availableMaps = [...loadedMaps];
    if (flightAst.destination) {
      const targetMapName = flightAst.destination.mapName;
      mapAst =
        loadedMaps.find((m) => m.name === targetMapName) ??
        loadedMaps.find((m) => sanitizeQualifiedName(m.name) === sanitizeQualifiedName(targetMapName)) ??
        null;
      if (!mapAst) {
        throw new FbwError(
          'E_UNKNOWN_REF',
          `Destination "${flightAst.destination.name}" references map "${targetMapName}" which was not found in authoritative ${absMap}`,
          flightAst.destination.loc
        );
      }
    } else {
      mapAst = loadedMaps[0] ?? null;
    }
  } else if (flightAst.destination) {
    const targetMapName = flightAst.destination.mapName;
    mapAst = flightMaps.find((m) => m.name === targetMapName) ?? null;
    if (!mapAst) {
      throw new FbwError(
        'E_UNKNOWN_REF',
        `Destination "${flightAst.destination.name}" references map "${targetMapName}" which was not found`,
        flightAst.destination.loc
      );
    }
  } else if (flightMaps.length > 0) {
    mapAst = flightMaps[0] ?? null;
  }

  if (mapAst && mapAst.name.includes('.')) {
    mapAst = { ...mapAst, name: sanitizeQualifiedName(mapAst.name) };
  }

  const effTension = Math.min(
    envAst?.tension ?? Number.POSITIVE_INFINITY,
    flightAst.envelopeOverrides?.tension ?? Number.POSITIVE_INFINITY
  );
  const expandedFlightAst = expandTemplatesAndWaves(flightAst, {
    maps: availableMaps,
    authoritativeMap: Boolean(mapPath),
    procedures: parsedFlight.procedures,
    pulses: parsedFlight.pulses,
    votes: parsedFlight.votes,
    maxTension: Number.isFinite(effTension) ? effTension : 3,
  });

  return compileToIr(expandedFlightAst, envAst, absRepo, {
    mapAst,
    prove,
    allowRefuted,
    strictMap,
    groundMap,
  });
}

function unifyEnvelopesForIr(
  base: EnvelopeFieldsInput,
  inFile: EnvelopeFieldsInput,
  diags: Diagnostic[],
  loc: SourceLoc | null
) {
  return unifyEnvelopes(base, inFile, diags, loc);
}

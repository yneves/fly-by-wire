import crypto from 'node:crypto';
import { FbwError } from './errors.ts';
import { globCoversGlob, globsMayOverlap, listRepoFiles, matchGlob, normalizePosix } from './globs.ts';
import { groundMapToRepo, verifyCompiledMap } from './map.ts';
import type {
  BarIr,
  BarModelSpec,
  CompiledMap,
  CompiledMapBeacon,
  FlightIr,
  FlightIrCore,
  FlightModel,
  FlightProof,
  FlightProofCore,
  MapGroundingResult,
  ProgramCounter,
  ProofCounterexample,
  ProofStatus,
  ProofTheorem,
  ProveFlightOptions,
  PulseIr,
  TerminalPc,
  VoteBackBarSpec,
  VoteChannelIr,
  VoteIr,
  VoteSubsetSpec,
} from './types.ts';

const MICRO_PER_USD = 1_000_000;
const SYNTHETIC_VOTE_BEACON = '__dissimilar_vote__';
const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

type Checkpoint = readonly [coveredMask: bigint, freshMask: bigint];

interface ModelState {
  readonly pc: ProgramCounter;
  readonly backCounts: number[];
  readonly coveredMask: bigint;
  readonly freshMask: bigint;
  readonly repoMutated: boolean;
  readonly ckpts: Checkpoint[];
}

interface TransitionEdge {
  readonly to: number;
  readonly label: string;
  readonly costMicro: number;
  readonly attempts: number;
}

interface ParentEdge {
  readonly fromId: number;
  readonly label: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function stableStringify(obj: unknown): string {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return `[${obj.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  }
  if (!isRecord(obj)) return JSON.stringify(obj);
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function computeProofHash(proof: FlightProofCore | FlightProof): string {
  const core: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(proof)) {
    if (k !== 'proofHash') core[k] = v;
  }
  return crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
}

export function computePreProofIrHashForProof(ir: FlightIrCore | FlightIr): string {
  const core: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ir)) {
    if (k !== 'irHash' && k !== 'proof') core[k] = v;
  }
  return crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
}

export function verifyProofHash(proof: unknown): proof is FlightProof {
  if (!isRecord(proof) || proof['schemaVersion'] !== 'flight-proof/v1' || typeof proof['proofHash'] !== 'string') {
    return false;
  }
  const core: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(proof)) {
    if (k !== 'proofHash') core[k] = v;
  }
  const computed = crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
  return computed === proof['proofHash'];
}

export function usdToMicro(usd: number): number {
  return Math.round(Number(usd) * MICRO_PER_USD);
}

export function microToUsd(micro: number): number {
  return Number((micro / MICRO_PER_USD).toFixed(6));
}

/**
 * Exact formula matching Conductor runtime (`runtime.ts`) for maximum lane
 * attempts per bar visit.
 */
export function computeBarMaxAttempts(
  bar: Pick<BarIr, 'handlers' | 'pulse'>,
  pulseMap: ReadonlyMap<string, PulseIr>
): number {
  const flutterH = (bar.handlers ?? []).find((h) => h.event === 'flutter');
  const shockH = (bar.handlers ?? []).find((h) => h.event === 'shock');
  const limitH = (bar.handlers ?? []).find((h) => h.event === 'limit');
  const pulse = bar.pulse ? pulseMap.get(bar.pulse) : null;
  const maxRepeatHash = pulse?.maxRepeatErrorHash ?? 2;
  const defaultMax = Math.max(
    3,
    ((flutterH?.max ?? 0) + 1) * maxRepeatHash,
    (shockH?.max ?? 0) + 1
  );
  return limitH?.limit ?? defaultMax;
}

/**
 * Enumerate inclusion-minimal passing subsets for a `vote` bar (plus the full set)
 * so safety checking over `quorum majority` is sound and complete with zero silent truncation.
 */
export function computeVotePassingSubsets(vote: VoteIr, minVoteChannels: number): VoteChannelIr[][] {
  const channels = vote.channels ?? [];
  const n = channels.length;
  if (n === 0) return [];
  const reqKinds = Math.max(2, Number.isInteger(minVoteChannels) ? minVoteChannels : 2);

  const isPassing = (subset: readonly VoteChannelIr[]): boolean => {
    const distinctKinds = new Set<string>();
    for (const c of subset) {
      if (typeof c?.kind !== 'string' || !SAFE_IDENT_RE.test(c.kind)) return false;
      distinctKinds.add(c.kind);
    }
    if (distinctKinds.size < reqKinds) return false;
    if (vote.quorum === 'unanimous') return subset.length === n;
    return subset.length >= Math.floor(n / 2) + 1;
  };

  if (vote.quorum === 'unanimous') {
    return isPassing(channels) ? [channels] : [];
  }

  if (n > 12) {
    throw new FbwError(
      'E_SYNTAX',
      `Vote "${vote.name}" with quorum "majority" has ${n} channels, exceeding the exact subset verification limit of 12`
    );
  }

  const passing: Array<{ readonly mask: number; readonly subset: VoteChannelIr[] }> = [];
  const totalMasks = 1 << n;
  for (let mask = 1; mask < totalMasks; mask += 1) {
    const subset: VoteChannelIr[] = [];
    for (let i = 0; i < n; i += 1) {
      const ch = channels[i];
      if (ch !== undefined && (mask & (1 << i)) !== 0) subset.push(ch);
    }
    if (isPassing(subset)) {
      passing.push({ mask, subset });
    }
  }

  // Keep inclusion-minimal subsets (worst case for missing beacons) + full set (best case for reachability)
  const minimal = passing.filter(
    (a) => !passing.some((b) => b.mask !== a.mask && (b.mask & a.mask) === b.mask)
  );
  const out = minimal.map((m) => m.subset);
  if (isPassing(channels) && !minimal.some((m) => m.subset.length === n)) {
    out.push(channels);
  }
  return out;
}

/**
 * Build the formal finite-state transition model of a compiled Flight IR
 * over an optional Map + Destination. Shared identically by the built-in model
 * checker and both TLA+ and SMT-LIB2 formal exporters.
 */
export function buildFlightModel(ir: FlightIr, compiledMapInput?: CompiledMap | null): FlightModel {
  const rawMap: CompiledMap | null = compiledMapInput === undefined ? (ir.map ?? null) : compiledMapInput;
  let compiledMap: CompiledMap | null = null;
  if (rawMap) {
    const mapRes = verifyCompiledMap(rawMap);
    if (!mapRes.ok) {
      const firstDiag = mapRes.diagnostics[0];
      throw new FbwError(
        firstDiag?.code ?? 'E_IR_TAMPERED',
        firstDiag?.message ?? 'Invalid compiled map',
        firstDiag ?? null,
        mapRes.diagnostics
      );
    }
    compiledMap = mapRes.compiledMap;
  }

  const laneMap = new Map(ir.lanes.map((l) => [l.name, l]));
  const pulseMap = new Map(ir.pulses.map((p) => [p.name, p]));
  const voteMap = new Map(ir.votes.map((v) => [v.name, v]));

  const zones = compiledMap ? compiledMap.zones : [];
  const zoneIndex = new Map(zones.map((z, i) => [z.name, i]));
  const destination = ir.destination ?? null;
  const mapMissingOrMismatched = Boolean(destination && (!compiledMap || compiledMap.name !== destination.mapName));
  const hasDestinationOnMap = Boolean(compiledMap && destination && !mapMissingOrMismatched);

  // When a flight does NOT declare a map destination, ALWAYS include the synthetic
  // `__dissimilar_vote__` beacon so map-without-destination and map-less flights
  // verify dissimilar vote freshness consistently across prover, TLA+, and SMT-LIB2.
  const beacons: CompiledMapBeacon[] = hasDestinationOnMap && compiledMap
    ? compiledMap.beacons.map((b) => ({ ...b }))
    : [
        ...(compiledMap ? compiledMap.beacons.map((b) => ({ ...b })) : []),
        {
          name: SYNTHETIC_VOTE_BEACON,
          kind: 'vote',
          covers: zones.map((z) => z.name),
          minKillRate: null,
        },
      ];
  const beaconIndex = new Map(beacons.map((b, i) => [b.name, i]));
  const syntheticIdx = beaconIndex.get(SYNTHETIC_VOTE_BEACON);
  const syntheticBeaconBit = syntheticIdx !== undefined ? 1n << BigInt(syntheticIdx) : 0n;

  const reachZones = destination ? (destination.reach ?? []) : [];
  const preserveZones = destination ? (destination.preserve ?? []) : [];
  const restrictedZones = zones.filter((z) => z.restricted).map((z) => z.name);
  const hasMutatingBars = ir.bars.some((b) => b.kind === 'freeze' || b.kind === 'parallel');
  const requiredBeacons = hasDestinationOnMap && destination
    ? (destination.requireBeacons ?? [])
    : (destination ? (destination.requireBeacons ?? []) : (hasMutatingBars ? [SYNTHETIC_VOTE_BEACON] : []));

  const missingReachZones = destination ? reachZones.filter((z) => !zoneIndex.has(z)) : [];
  const missingPreserveZones = destination ? preserveZones.filter((z) => !zoneIndex.has(z)) : [];
  const preserveSet = new Set(preserveZones);
  const overlappingReachPreserve = destination ? reachZones.filter((z) => preserveSet.has(z)) : [];
  const emptyReach = Boolean(destination && reachZones.length === 0);
  const missingRequiredBeacons = destination ? (destination.requireBeacons ?? []).filter((b) => !beaconIndex.has(b)) : [];

  const minKindsRequired = Math.max(2, Number.isInteger(ir.envelope?.minVoteChannels) ? ir.envelope.minVoteChannels : 2);
  const validReqBeacons: CompiledMapBeacon[] = hasDestinationOnMap && destination
    ? (destination.requireBeacons ?? [])
        .map((bName) => {
          const idx = beaconIndex.get(bName);
          return idx !== undefined ? beacons[idx] : undefined;
        })
        .filter((b): b is CompiledMapBeacon => b !== undefined)
    : [];
  const reqBeaconKinds = new Set(validReqBeacons.map((b) => b.kind));
  const insufficientReqBeaconKinds = Boolean(hasDestinationOnMap && reqBeaconKinds.size < minKindsRequired);
  const reqCoveredZones = new Set(validReqBeacons.flatMap((b) => b.covers ?? []));
  const uncoveredReachByReq = hasDestinationOnMap
    ? reachZones.filter((z) => zoneIndex.has(z) && !reqCoveredZones.has(z))
    : [];

  const destinationT3Errors: string[] = [];
  const destinationT4Errors: string[] = [];
  const destinationMapErrors: string[] = [];
  if (destination && mapMissingOrMismatched) {
    const msg = `Destination "${destination.name}" requires map "${destination.mapName}", but ${compiledMap ? `mismatched map "${compiledMap.name}" was supplied` : 'no map was supplied'}`;
    destinationT3Errors.push(msg);
    destinationT4Errors.push(msg);
    destinationMapErrors.push(msg);
  } else if (destination && compiledMap) {
    if (emptyReach) {
      const msg = `Destination "${destination.name}" declares an empty reach zone list`;
      destinationT4Errors.push(msg);
      destinationMapErrors.push(msg);
    }
    if (missingReachZones.length > 0) {
      const msg = `Destination "${destination.name}" reach zone(s) missing from map "${compiledMap.name}": [${missingReachZones.join(', ')}]`;
      destinationT4Errors.push(msg);
      destinationMapErrors.push(msg);
    }
    if (missingPreserveZones.length > 0) {
      const msg = `Destination "${destination.name}" preserve zone(s) missing from map "${compiledMap.name}": [${missingPreserveZones.join(', ')}]`;
      destinationT4Errors.push(msg);
      destinationMapErrors.push(msg);
    }
    if (overlappingReachPreserve.length > 0) {
      const msg = `Destination "${destination.name}" lists zone(s) in both reach and preserve: [${overlappingReachPreserve.join(', ')}]`;
      destinationT4Errors.push(msg);
      destinationMapErrors.push(msg);
    }
    if (missingRequiredBeacons.length > 0) {
      const msg = `Destination "${destination.name}" required beacon(s) missing from map "${compiledMap.name}": [${missingRequiredBeacons.join(', ')}]`;
      destinationT3Errors.push(msg);
      destinationMapErrors.push(msg);
    }
    if (insufficientReqBeaconKinds) {
      const msg = `Destination "${destination.name}" required beacons span ${reqBeaconKinds.size} dissimilar kind(s) (< ${minKindsRequired} required)`;
      destinationT3Errors.push(msg);
      destinationMapErrors.push(msg);
    }
    if (uncoveredReachByReq.length > 0) {
      const msg = `Destination "${destination.name}" reach zone(s) not covered by any required beacon: [${uncoveredReachByReq.join(', ')}]`;
      destinationT3Errors.push(msg);
      destinationMapErrors.push(msg);
    }
  }

  const reachMask = reachZones.reduce((acc, zName) => {
    const zi = zoneIndex.get(zName);
    return zi !== undefined ? acc | (1n << BigInt(zi)) : acc;
  }, 0n);

  const requiredBeaconsMask = requiredBeacons.reduce((acc, bName) => {
    const bi = beaconIndex.get(bName);
    return bi !== undefined ? acc | (1n << BigInt(bi)) : acc;
  }, 0n);

  // Precompute bitmask of zones covered by each beacon
  const beaconCoversMasks = beacons.map((b) =>
    (b.covers ?? []).reduce((acc, zName) => {
      const zi = zoneIndex.get(zName);
      return zi !== undefined ? acc | (1n << BigInt(zi)) : acc;
    }, 0n)
  );

  // Map each lane to all map zones whose globs overlap its owns globs
  const laneZones = new Map<string, string[]>();
  for (const lane of ir.lanes) {
    const matched: string[] = [];
    for (const z of zones) {
      const overlaps = z.globs.some((zg) => lane.owns.some((lo) => globsMayOverlap(lo, zg)));
      if (overlaps) matched.push(z.name);
    }
    laneZones.set(lane.name, matched);
  }

  // Precompute per-bar metadata: mutated zones, invalidated beacons, worst-case micro-dollar cost/attempts, vote subsets
  const voteBackBars: VoteBackBarSpec[] = [];
  const backTargetBarIndices = new Set<number>();
  const barIndexByNumber = new Map(ir.bars.map((b, i) => [b.number, i]));

  const barSpecs: BarModelSpec[] = ir.bars.map((bar, idx) => {
    const clashH = (bar.handlers ?? []).find((h) => h.event === 'clash');
    const limitH = (bar.handlers ?? []).find((h) => h.event === 'limit');
    const flutterH = (bar.handlers ?? []).find((h) => h.event === 'flutter');
    const shockH = (bar.handlers ?? []).find((h) => h.event === 'shock');

    const isMutating = bar.kind === 'freeze' || bar.kind === 'parallel';
    const maxAttempts = isMutating ? computeBarMaxAttempts(bar, pulseMap) : 1;

    let mutatedZones: string[] = [];
    let affectedZones: string[] = [];
    let mutatedMask = 0n;
    let invalidatedBeaconsMask = 0n;
    let maxBarCostMicro = 0;
    let maxBarAttempts = 0;
    const unboundedBudgetLanes: string[] = [];

    if (isMutating) {
      const zSet = new Set<string>();
      for (const tName of bar.targets) {
        const lane = laneMap.get(tName);
        if (!lane) continue;
        maxBarAttempts += maxAttempts;
        if (lane.budgetUsd === null || lane.budgetUsd === undefined) {
          unboundedBudgetLanes.push(lane.name);
        } else {
          maxBarCostMicro += usdToMicro(lane.budgetUsd) * maxAttempts;
        }
        for (const zName of laneZones.get(lane.name) ?? []) zSet.add(zName);
      }
      mutatedZones = [...zSet].sort();
      for (const zName of mutatedZones) {
        const zi = zoneIndex.get(zName);
        if (zi !== undefined) mutatedMask |= 1n << BigInt(zi);
      }

      if (compiledMap) {
        const aff = new Set<string>();
        for (const zName of mutatedZones) {
          aff.add(zName);
          for (const d of compiledMap.downstream[zName] ?? []) aff.add(d);
        }
        affectedZones = [...aff].sort();
        for (const b of beacons) {
          if (b.name === SYNTHETIC_VOTE_BEACON) {
            invalidatedBeaconsMask |= syntheticBeaconBit;
          } else if (b.covers.some((cz) => aff.has(cz))) {
            const bi = beaconIndex.get(b.name);
            if (bi !== undefined) invalidatedBeaconsMask |= 1n << BigInt(bi);
          }
        }
      } else {
        invalidatedBeaconsMask = syntheticBeaconBit;
      }
    }

    let voteSubsets: VoteSubsetSpec[] = [];
    let backSlot = -1;
    let backTargetIdx = -1;
    let backMax = 0;

    if (bar.kind === 'vote') {
      const voteTarget = bar.targets[0];
      const vote = voteTarget !== undefined ? voteMap.get(voteTarget) : undefined;
      if (vote) {
        const subsets = computeVotePassingSubsets(vote, ir.envelope.minVoteChannels);
        voteSubsets = subsets.map((sub) => {
          let verifiedMask = 0n;
          const verifiedBeacons: string[] = [];
          if (compiledMap) {
            for (const ch of sub) {
              if (ch.beacon) {
                const bi = beaconIndex.get(ch.beacon);
                if (bi !== undefined) {
                  const b = beacons[bi];
                  const kindOk = Boolean(b && b.kind === ch.kind);
                  const rateOk = Boolean(
                    b &&
                      (b.minKillRate === null ||
                        (typeof ch.minKillRate === 'number' &&
                          Number.isFinite(ch.minKillRate) &&
                          ch.minKillRate >= b.minKillRate))
                  );
                  if (kindOk && rateOk) {
                    verifiedMask |= 1n << BigInt(bi);
                    verifiedBeacons.push(ch.beacon);
                  }
                }
              }
            }
          }
          if (!hasDestinationOnMap && syntheticBeaconBit !== 0n) {
            verifiedMask |= syntheticBeaconBit;
            verifiedBeacons.push(SYNTHETIC_VOTE_BEACON);
          }
          return {
            channels: sub.map((c) => `${c.kind}${c.beacon ? `:${c.beacon}` : ''}`),
            verifiedBeacons: [...new Set(verifiedBeacons)].sort(),
            verifiedMask,
          };
        });
      }
      if (
        clashH?.action === 'back' &&
        clashH.max !== null &&
        clashH.max >= 1 &&
        clashH.targetBar !== null
      ) {
        const resolvedTargetIdx = barIndexByNumber.get(clashH.targetBar);
        if (resolvedTargetIdx !== undefined) {
          backSlot = voteBackBars.length;
          backTargetIdx = resolvedTargetIdx;
          backMax = clashH.max;
          voteBackBars.push({
            barIdx: idx,
            barNumber: bar.number,
            targetIdx: backTargetIdx,
            targetBar: clashH.targetBar,
            max: backMax,
          });
          backTargetBarIndices.add(backTargetIdx);
        }
      }
    }

    const canManual =
      limitH?.action === 'manual' ||
      flutterH?.action === 'manual' ||
      shockH?.action === 'manual' ||
      clashH?.action === 'manual';

    return {
      idx,
      number: bar.number,
      kind: bar.kind,
      targets: bar.targets,
      isMutating,
      isLanding: bar.kind === 'cadence' && Boolean(bar.land),
      maxAttempts,
      maxBarAttempts,
      maxBarCostMicro,
      unboundedBudgetLanes,
      mutatedZones,
      affectedZones,
      mutatedMask,
      invalidatedBeaconsMask,
      voteSubsets,
      backSlot,
      backTargetIdx,
      backMax,
      canManual,
      clashAction: clashH?.action ?? 'abort',
    };
  });

  const sortedBackTargets = [...backTargetBarIndices].sort((a, b) => a - b);

  return {
    ir,
    compiledMap,
    hasDestinationOnMap,
    mapMissingOrMismatched,
    missingReachZones,
    missingRequiredBeacons,
    destinationT3Errors,
    destinationT4Errors,
    destinationMapErrors,
    zones,
    zoneIndex,
    beacons,
    beaconIndex,
    beaconCoversMasks,
    destination,
    reachZones,
    preserveZones,
    restrictedZones,
    requiredBeacons,
    reachMask,
    requiredBeaconsMask,
    laneZones,
    barSpecs,
    voteBackBars,
    backTargets: sortedBackTargets,
  };
}

function maskToNames(mask: bigint, list: ReadonlyArray<{ readonly name: string }>): string[] {
  const out: string[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (item !== undefined && (mask & (1n << BigInt(i))) !== 0n) out.push(item.name);
  }
  return out;
}

function computeFreshCoveredZonesMask(freshMask: bigint, beaconCoversMasks: readonly bigint[]): bigint {
  let covered = 0n;
  for (let i = 0; i < beaconCoversMasks.length; i += 1) {
    const coverMask = beaconCoversMasks[i];
    if (coverMask !== undefined && (freshMask & (1n << BigInt(i))) !== 0n) {
      covered |= coverMask;
    }
  }
  return covered;
}

/**
 * Compute all static T5 airspace & concurrent dependency violations for a model.
 * Shared by both `proveFlight` and formal exporters (`exportTlaPlus`, `exportSmtLib2`).
 */
export function evaluateAirspaceSafety(model: FlightModel, repoRoot: string | null = null): string[] {
  const { ir, compiledMap, zones, barSpecs } = model;
  const violations: string[] = [...model.destinationMapErrors];
  if (!compiledMap) return [...new Set(violations)];

  const protectedZones = new Set([...model.restrictedZones, ...model.preserveZones]);
  const mutableZoneGlobs = zones
    .filter((z) => !protectedZones.has(z.name))
    .flatMap((z) => z.globs);
  const repoFiles = repoRoot ? listRepoFiles(repoRoot) : null;

  // 1. Every individual glob in lane.owns must stay out of protected zones AND within charted mutable zones
  for (const lane of ir.lanes) {
    for (const lo of lane.owns ?? []) {
      const normLo = normalizePosix(lo);
      for (const z of zones) {
        if (!protectedZones.has(z.name)) continue;
        if (z.globs.some((zg) => globsMayOverlap(normLo, zg))) {
          violations.push(`Lane "${lane.name}" owns "${lo}" which overlaps protected zone "${z.name}"`);
        }
      }
      const staticallyCharted = mutableZoneGlobs.some((zg) => globCoversGlob(zg, normLo));
      if (!staticallyCharted) {
        violations.push(
          `Lane "${lane.name}" owns "${lo}" which is not statically contained within any mutable zone of map "${compiledMap.name}" (uncharted airspace)`
        );
      }
      if (repoFiles) {
        for (const rf of repoFiles) {
          if (!matchGlob(normLo, rf)) continue;
          const inMutableZone = mutableZoneGlobs.some((zg) => matchGlob(zg, rf));
          if (!inMutableZone) {
            violations.push(
              `Lane "${lane.name}" owns "${lo}" matching on-disk file "${rf}" outside all mutable zones of map "${compiledMap.name}"`
            );
            break;
          }
        }
      }
    }
  }

  // 2. Check no wake.distill overlaps restricted or preserve zones
  for (const bar of ir.bars) {
    if (bar.wake?.distill) {
      const nd = normalizePosix(bar.wake.distill);
      for (const z of zones) {
        if (!protectedZones.has(z.name)) continue;
        if (z.globs.some((zg) => globsMayOverlap(nd, zg) || globsMayOverlap(`${nd}/**`, zg))) {
          violations.push(`Bar ${bar.number} wake.distill "${bar.wake.distill}" overlaps protected zone "${z.name}"`);
        }
      }
    }
  }

  // 3. Check no parallel bar runs two lanes concurrently across a map `depends` edge or with colliding `owns`
  const laneMap = new Map(ir.lanes.map((l) => [l.name, l]));
  for (const bs of barSpecs) {
    if (bs.kind !== 'parallel' || bs.targets.length < 2) continue;
    for (let i = 0; i < bs.targets.length; i += 1) {
      const l1 = bs.targets[i];
      if (l1 === undefined) continue;
      for (let j = i + 1; j < bs.targets.length; j += 1) {
        const l2 = bs.targets[j];
        if (l2 === undefined) continue;
        const lane1 = laneMap.get(l1);
        const lane2 = laneMap.get(l2);
        if (lane1 && lane2) {
          for (const o1 of lane1.owns ?? []) {
            for (const o2 of lane2.owns ?? []) {
              if (globsMayOverlap(o1, o2)) {
                violations.push(`Bar ${bs.number} runs "${l1}" (${o1}) concurrently with "${l2}" (${o2}) with overlapping ownership`);
              }
            }
          }
        }
        const z1s = model.laneZones.get(l1) ?? [];
        const z2s = model.laneZones.get(l2) ?? [];
        for (const z1 of z1s) {
          const up1 = new Set(compiledMap.upstream[z1] ?? []);
          for (const z2 of z2s) {
            if (z1 === z2) continue;
            const up2 = new Set(compiledMap.upstream[z2] ?? []);
            if (up1.has(z2) || up2.has(z1)) {
              violations.push(
                `Bar ${bs.number} runs "${l1}" (${z1}) concurrently with "${l2}" (${z2}) across declared map dependency`
              );
            }
          }
        }
      }
    }
  }

  return [...new Set(violations)];
}

/**
 * Exhaustive finite-state model checker proving 6 formal airworthiness theorems
 * (plus T0 map repo grounding when `repoRoot` is supplied).
 */
export function proveFlight(
  ir: FlightIr,
  compiledMap?: CompiledMap | null,
  opts: ProveFlightOptions = {}
): FlightProof {
  const maxStates = opts.maxStates ?? 50_000;
  const strictMap = Boolean(opts.strictMap);
  const model = buildFlightModel(ir, compiledMap);
  const resolvedMap = model.compiledMap;
  const { barSpecs, voteBackBars, backTargets, zones, beacons } = model;

  const theorems: ProofTheorem[] = [];
  const counterexamples: ProofCounterexample[] = [];

  // ---------------------------------------------------------------------------
  // T0: Map Grounding against real repository files & imports (when map + repoRoot supplied)
  // ---------------------------------------------------------------------------
  let mapGrounding: MapGroundingResult | null = null;
  if (resolvedMap && opts.repoRoot) {
    mapGrounding = groundMapToRepo(resolvedMap, opts.repoRoot, { strict: strictMap });
    if (mapGrounding.ok) {
      theorems.push({
        id: 'T0_MAP_GROUNDING',
        formula: 'All on-disk cross-zone imports are declared in map.depends (zero map drift)',
        status: 'PROVEN',
        evidence: `Grounded ${mapGrounding.matchedFileCount} repo file(s) across ${zones.length} zone(s); ${mapGrounding.observedEdges.length} cross-zone edge(s), 0 undeclared`,
      });
    } else {
      theorems.push({
        id: 'T0_MAP_GROUNDING',
        formula: 'All on-disk cross-zone imports are declared in map.depends (zero map drift)',
        status: 'REFUTED',
        evidence: mapGrounding.diagnostics.map((d) => d.message).join('; '),
      });
      counterexamples.push({
        theorem: 'T0_MAP_GROUNDING',
        reason: mapGrounding.diagnostics[0]?.message ?? 'Map grounding failed',
        trace:
          mapGrounding.undeclaredEdges.length > 0
            ? mapGrounding.undeclaredEdges.map(
                (e) => `${e.fromFile}:${e.line} (${e.fromZone}) imports ${e.toFile} (${e.toZone})`
              )
            : mapGrounding.diagnostics.map((d) => d.message),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Static structural airspace, concurrent ownership, & map dependency safety (part of T5)
  // ---------------------------------------------------------------------------
  const airspaceViolations = evaluateAirspaceSafety(model, opts.repoRoot ?? null);

  // Also check concurrent ownership collision even without a map (defense-in-depth for compiled IR)
  if (!resolvedMap) {
    const laneMap = new Map(ir.lanes.map((l) => [l.name, l]));
    for (const bs of barSpecs) {
      if (bs.kind !== 'parallel' || bs.targets.length < 2) continue;
      for (let i = 0; i < bs.targets.length; i += 1) {
        const t1 = bs.targets[i];
        const lane1 = t1 !== undefined ? laneMap.get(t1) : undefined;
        if (!lane1) continue;
        for (let j = i + 1; j < bs.targets.length; j += 1) {
          const t2 = bs.targets[j];
          const lane2 = t2 !== undefined ? laneMap.get(t2) : undefined;
          if (!lane2) continue;
          for (const o1 of lane1.owns ?? []) {
            for (const o2 of lane2.owns ?? []) {
              if (globsMayOverlap(o1, o2)) {
                airspaceViolations.push(
                  `Bar ${bs.number} runs "${lane1.name}" (${o1}) concurrently with "${lane2.name}" (${o2}) with overlapping ownership`
                );
              }
            }
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Exhaustive BFS state-space construction of the finite-state Kripke structure
  // ---------------------------------------------------------------------------
  const initBackCounts = voteBackBars.map(() => 0);
  const initCkpts: Checkpoint[] = backTargets.map(() => [0n, 0n] as const);

  function makeStateKey(s: ModelState): string {
    const ck = s.ckpts.map(([c, f]) => `${c.toString(16)}:${f.toString(16)}`).join(';');
    return `${s.pc}|${s.backCounts.join(',')}|${s.coveredMask.toString(16)}|${s.freshMask.toString(16)}|${s.repoMutated ? 1 : 0}|${ck}`;
  }

  const startState: ModelState = {
    pc: barSpecs.length > 0 ? 0 : (model.destination ? 'ABORTED' : 'LANDED'),
    backCounts: initBackCounts,
    coveredMask: 0n,
    freshMask: 0n,
    repoMutated: false,
    ckpts: initCkpts,
  };

  const stateIdByKey = new Map<string, number>();
  const states: ModelState[] = [];
  const adj: TransitionEdge[][] = [];
  const parentEdge: Array<ParentEdge | null> = [];
  const queue: number[] = [];

  function internState(s: ModelState, fromId = -1, edgeLabel: string | null = null): number {
    const key = makeStateKey(s);
    const existing = stateIdByKey.get(key);
    if (existing !== undefined) return existing;
    const id = states.length;
    stateIdByKey.set(key, id);
    states.push(s);
    adj.push([]);
    parentEdge.push(fromId >= 0 && edgeLabel !== null ? { fromId, label: edgeLabel } : null);
    queue.push(id);
    return id;
  }

  const startId = internState(startState);
  let stateLimitExceeded = false;

  const backTargetSlotByBarIdx = new Map(backTargets.map((bIdx, slot) => [bIdx, slot]));

  function isTerminalPc(pc: ProgramCounter): pc is TerminalPc {
    return pc === 'LANDED' || pc === 'ABORTED' || pc === 'MANUAL_HANDOFF';
  }

  // For flights declaring a `destination`, only a cadence bar with `>> land(...)` can transition to LANDED;
  // falling off the end of sequence without `>> land` ends in ABORTED (nothing landed).
  function nextPcAfter(idx: number, isLandingStep = false): ProgramCounter {
    if (idx + 1 < barSpecs.length) return idx + 1;
    if (model.destination && !isLandingStep) return 'ABORTED';
    return 'LANDED';
  }

  let qHead = 0;
  while (qHead < queue.length) {
    const sid = queue[qHead];
    qHead += 1;
    if (sid === undefined) break;
    if (states.length > maxStates) {
      stateLimitExceeded = true;
      break;
    }

    const s = states[sid];
    if (!s || isTerminalPc(s.pc)) continue;

    const bs = barSpecs[s.pc];
    if (!bs) continue;
    const ckptsHere: Checkpoint[] = s.ckpts.map(([c, f]) => [c, f] as const);
    const ckptSlot = backTargetSlotByBarIdx.get(s.pc);
    if (ckptSlot !== undefined) {
      ckptsHere[ckptSlot] = [s.coveredMask, s.freshMask];
    }

    const addEdge = (nextState: ModelState, label: string, costMicro = 0, attempts = 0): void => {
      const to = internState(nextState, sid, label);
      adj[sid]?.push({ to, label, costMicro, attempts });
    };

    if (bs.kind === 'freeze' || bs.kind === 'parallel') {
      const nextCovered = s.coveredMask | bs.mutatedMask;
      const nextFresh = s.freshMask & ~bs.invalidatedBeaconsMask;
      addEdge(
        {
          pc: nextPcAfter(s.pc, false),
          backCounts: [...s.backCounts],
          coveredMask: nextCovered,
          freshMask: nextFresh,
          repoMutated: s.repoMutated,
          ckpts: ckptsHere,
        },
        `bar ${bs.number} [${bs.kind}] ${bs.targets.join(' || ')} -> OK`,
        bs.maxBarCostMicro,
        bs.maxBarAttempts
      );

      addEdge(
        {
          pc: 'ABORTED',
          backCounts: [...s.backCounts],
          coveredMask: s.coveredMask,
          freshMask: s.freshMask,
          repoMutated: s.repoMutated,
          ckpts: ckptsHere,
        },
        `bar ${bs.number} [${bs.kind}] -> ABORT (fault/guard)`,
        bs.maxBarCostMicro,
        bs.maxBarAttempts
      );

      if (bs.canManual) {
        addEdge(
          {
            pc: 'MANUAL_HANDOFF',
            backCounts: [...s.backCounts],
            coveredMask: s.coveredMask,
            freshMask: s.freshMask,
            repoMutated: s.repoMutated,
            ckpts: ckptsHere,
          },
          `bar ${bs.number} [${bs.kind}] -> MANUAL_HANDOFF`,
          bs.maxBarCostMicro,
          bs.maxBarAttempts
        );
      }
    } else if (bs.kind === 'vote') {
      for (const sub of bs.voteSubsets) {
        addEdge(
          {
            pc: nextPcAfter(s.pc, false),
            backCounts: [...s.backCounts],
            coveredMask: s.coveredMask,
            freshMask: s.freshMask | sub.verifiedMask,
            repoMutated: s.repoMutated,
            ckpts: ckptsHere,
          },
          `bar ${bs.number} [vote] ${bs.targets[0] ?? ''} -> PASS [${sub.channels.join(', ')}]`,
          0,
          0
        );
      }

      const curBackCount = bs.backSlot >= 0 ? (s.backCounts[bs.backSlot] ?? 0) : 0;
      if (bs.backSlot >= 0 && curBackCount < bs.backMax) {
        const nextBacks = [...s.backCounts];
        nextBacks[bs.backSlot] = curBackCount + 1;
        const tSlot = backTargetSlotByBarIdx.get(bs.backTargetIdx);
        const restored = tSlot !== undefined ? ckptsHere[tSlot] : undefined;
        const [restoredCovered, restoredFresh] = restored ?? [0n, 0n];
        const targetBarNum = barSpecs[bs.backTargetIdx]?.number ?? bs.backTargetIdx;
        addEdge(
          {
            pc: bs.backTargetIdx,
            backCounts: nextBacks,
            coveredMask: restoredCovered,
            freshMask: restoredFresh,
            repoMutated: s.repoMutated,
            ckpts: ckptsHere,
          },
          `bar ${bs.number} [vote] ${bs.targets[0] ?? ''} -> CLASH back bar ${targetBarNum} (${nextBacks[bs.backSlot]}/${bs.backMax})`,
          0,
          0
        );
      } else {
        const term: TerminalPc = bs.clashAction === 'manual' ? 'MANUAL_HANDOFF' : 'ABORTED';
        addEdge(
          {
            pc: term,
            backCounts: [...s.backCounts],
            coveredMask: s.coveredMask,
            freshMask: s.freshMask,
            repoMutated: s.repoMutated,
            ckpts: ckptsHere,
          },
          `bar ${bs.number} [vote] ${bs.targets[0] ?? ''} -> CLASH ${term}`,
          0,
          0
        );
      }
    } else if (bs.kind === 'cadence') {
      const nextPc = nextPcAfter(s.pc, bs.isLanding);
      addEdge(
        {
          pc: nextPc,
          backCounts: [...s.backCounts],
          coveredMask: s.coveredMask,
          freshMask: s.freshMask,
          repoMutated: s.repoMutated || bs.isLanding,
          ckpts: ckptsHere,
        },
        `bar ${bs.number} [cadence] -> ${bs.isLanding ? 'LAND' : 'DONE'}`,
        0,
        0
      );

      addEdge(
        {
          pc: 'ABORTED',
          backCounts: [...s.backCounts],
          coveredMask: s.coveredMask,
          freshMask: s.freshMask,
          repoMutated: s.repoMutated,
          ckpts: ckptsHere,
        },
        `bar ${bs.number} [cadence] -> ABORT (stale/ff-guard)`,
        0,
        0
      );
    }
  }

  function reconstructTrace(targetSid: number): string[] {
    const steps: string[] = [];
    let cur = targetSid;
    while (cur >= 0) {
      const pe = parentEdge[cur];
      if (!pe) break;
      steps.push(pe.label);
      cur = pe.fromId;
    }
    return steps.reverse();
  }

  // ---------------------------------------------------------------------------
  // T1: Termination (3-color DFS cycle detection + exact worst-case step/cost DP)
  // ---------------------------------------------------------------------------
  let hasCycle = false;
  let cycleTrace: string[] = [];
  const color = new Uint8Array(states.length);
  const dpSteps = new Int32Array(states.length);
  const dpAttempts = new Int32Array(states.length);
  const dpCostMicro = new Float64Array(states.length);
  const bestCostNext: Array<TransitionEdge | null> = new Array<TransitionEdge | null>(states.length).fill(null);

  function dfs(u: number, pathStack: string[]): void {
    color[u] = 1;
    let maxSt = 0;
    let maxAtt = 0;
    let maxCost = 0;
    let bestEdge: TransitionEdge | null = null;
    const stateU = states[u];

    for (const edge of adj[u] ?? []) {
      const c = color[edge.to] ?? 0;
      if (c === 1) {
        hasCycle = true;
        cycleTrace = [...pathStack, edge.label];
        continue;
      }
      if (c === 0) {
        pathStack.push(edge.label);
        dfs(edge.to, pathStack);
        pathStack.pop();
      }
      const candSt = 1 + (dpSteps[edge.to] ?? 0);
      const candAtt = edge.attempts + (dpAttempts[edge.to] ?? 0);
      const candCost = edge.costMicro + (dpCostMicro[edge.to] ?? 0);
      if (candSt > maxSt) maxSt = candSt;
      if (candAtt > maxAtt) maxAtt = candAtt;
      if (candCost > maxCost || (candCost === maxCost && bestEdge === null && stateU !== undefined && !isTerminalPc(stateU.pc))) {
        maxCost = candCost;
        bestEdge = edge;
      }
    }

    dpSteps[u] = maxSt;
    dpAttempts[u] = maxAtt;
    dpCostMicro[u] = maxCost;
    bestCostNext[u] = bestEdge;
    color[u] = 2;
  }

  if (!stateLimitExceeded) {
    dfs(startId, []);
  }

  const maxSteps = stateLimitExceeded ? null : (dpSteps[startId] ?? 0);
  const maxLaneAttempts = stateLimitExceeded ? null : (dpAttempts[startId] ?? 0);
  const worstCaseCostMicro = stateLimitExceeded ? null : Math.round(dpCostMicro[startId] ?? 0);
  const worstCaseCostUsd = worstCaseCostMicro === null ? null : microToUsd(worstCaseCostMicro);

  function reconstructWorstCostTrace(): string[] {
    const out: string[] = [];
    let cur = startId;
    const seen = new Set<number>();
    while (cur >= 0 && !seen.has(cur)) {
      const e = bestCostNext[cur];
      if (!e) break;
      seen.add(cur);
      out.push(e.costMicro > 0 ? `${e.label} (+$${microToUsd(e.costMicro)} worst-case)` : e.label);
      cur = e.to;
    }
    return out;
  }

  if (stateLimitExceeded) {
    theorems.push({
      id: 'T1_TERMINATION',
      formula: 'AF (LANDED | ABORTED | MANUAL_HANDOFF)',
      status: 'INCONCLUSIVE',
      evidence: `State space exceeded limit (${maxStates} states)`,
    });
  } else if (hasCycle) {
    theorems.push({
      id: 'T1_TERMINATION',
      formula: 'AF (LANDED | ABORTED | MANUAL_HANDOFF)',
      status: 'REFUTED',
      evidence: `Cycle detected in finite-state control graph (${cycleTrace.length} transitions)`,
    });
    counterexamples.push({ theorem: 'T1_TERMINATION', reason: 'Unbounded cycle detected', trace: cycleTrace });
  } else {
    theorems.push({
      id: 'T1_TERMINATION',
      formula: 'AF (LANDED | ABORTED | MANUAL_HANDOFF)',
      status: 'PROVEN',
      evidence: `Acyclic over ${states.length} reachable state(s); exact upper bounds: maxSteps=${maxSteps}, maxLaneAttempts=${maxLaneAttempts}`,
    });
  }

  // ---------------------------------------------------------------------------
  // T2: Exact Worst-Case Budget Bound in integer micro-dollars across ALL retries & back-jumps
  // ---------------------------------------------------------------------------
  const executedUnboundedLanes = [
    ...new Set(
      barSpecs
        .filter((bs) => bs.isMutating)
        .flatMap((bs) => bs.unboundedBudgetLanes)
    ),
  ];

  if (stateLimitExceeded || worstCaseCostMicro === null || worstCaseCostUsd === null) {
    theorems.push({
      id: 'T2_WORST_CASE_BUDGET',
      formula: 'AG (accumulated_cost <= envelope.budget)',
      status: 'INCONCLUSIVE',
      evidence: 'State limit exceeded before budget bound could be computed',
    });
  } else if (ir.envelope.budgetUsd === null || ir.envelope.budgetUsd === undefined) {
    theorems.push({
      id: 'T2_WORST_CASE_BUDGET',
      formula: 'AG (accumulated_cost <= envelope.budget)',
      status: 'PROVEN',
      evidence: `No envelope budget cap declared; computed worst-case lane spend = $${worstCaseCostUsd.toFixed(2)}`,
    });
  } else if (executedUnboundedLanes.length > 0) {
    const reason = `Lane(s) [${executedUnboundedLanes.join(', ')}] omit "budget" while envelope caps budget <= $${ir.envelope.budgetUsd.toFixed(2)}`;
    theorems.push({
      id: 'T2_WORST_CASE_BUDGET',
      formula: `AG (accumulated_cost <= $${ir.envelope.budgetUsd.toFixed(2)})`,
      status: 'REFUTED',
      evidence: reason,
    });
    counterexamples.push({
      theorem: 'T2_WORST_CASE_BUDGET',
      reason,
      trace: executedUnboundedLanes.map((l) => `lane ${l} has unbounded budget`),
    });
  } else {
    const capMicro = usdToMicro(ir.envelope.budgetUsd);
    if (worstCaseCostMicro <= capMicro) {
      theorems.push({
        id: 'T2_WORST_CASE_BUDGET',
        formula: `AG (accumulated_cost <= $${ir.envelope.budgetUsd.toFixed(2)})`,
        status: 'PROVEN',
        evidence: `Worst-case spend across all retries and back-jumps = $${worstCaseCostUsd} <= $${ir.envelope.budgetUsd.toFixed(2)}`,
      });
    } else {
      const reason = `Worst-case spend across retries & back-jumps is $${worstCaseCostUsd}, exceeding envelope cap <= $${ir.envelope.budgetUsd.toFixed(2)}`;
      theorems.push({
        id: 'T2_WORST_CASE_BUDGET',
        formula: `AG (accumulated_cost <= $${ir.envelope.budgetUsd.toFixed(2)})`,
        status: 'REFUTED',
        evidence: reason,
      });
      counterexamples.push({
        theorem: 'T2_WORST_CASE_BUDGET',
        reason,
        trace: reconstructWorstCostTrace(),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // T3–T6: Scan every reachable state
  // ---------------------------------------------------------------------------
  let unverifiedLandSid = -1;
  let unverifiedReason = '';
  let uncoveredLandSid = -1;
  let dirtyAbortSid = -1;
  let firstLandSid = -1;
  let deadlockSid = -1;

  for (let sid = 0; sid < states.length; sid += 1) {
    const s = states[sid];
    if (!s) continue;
    if (s.pc === 'LANDED') {
      if (firstLandSid < 0) firstLandSid = sid;
      if (unverifiedLandSid < 0) {
        if ((s.freshMask & model.requiredBeaconsMask) !== model.requiredBeaconsMask) {
          const missingMask = model.requiredBeaconsMask & ~s.freshMask;
          const missingNames = maskToNames(missingMask, beacons);
          unverifiedLandSid = sid;
          unverifiedReason = `Reachable LANDED state with stale/unverified required beacon(s): [${missingNames.join(', ')}]`;
        } else if (model.hasDestinationOnMap) {
          const freshRequiredMask = s.freshMask & model.requiredBeaconsMask;
          const freshCovered = computeFreshCoveredZonesMask(freshRequiredMask, model.beaconCoversMasks);
          const mustBeVerifiedZones = s.coveredMask | model.reachMask;
          if ((freshCovered & mustBeVerifiedZones) !== mustBeVerifiedZones) {
            const uncovZones = maskToNames(mustBeVerifiedZones & ~freshCovered, zones);
            unverifiedLandSid = sid;
            unverifiedReason = `Reachable LANDED state with mutated/reach zone(s) lacking fresh required-beacon coverage: [${uncovZones.join(', ')}]`;
          }
        }
      }
      if (uncoveredLandSid < 0 && (s.coveredMask & model.reachMask) !== model.reachMask) {
        uncoveredLandSid = sid;
      }
    } else if (isTerminalPc(s.pc)) {
      if (dirtyAbortSid < 0 && s.repoMutated) dirtyAbortSid = sid;
    } else {
      if (dirtyAbortSid < 0 && s.repoMutated) dirtyAbortSid = sid;
      if (deadlockSid < 0 && (adj[sid]?.length ?? 0) === 0) deadlockSid = sid;
    }
  }

  // T3: No Unverified / Stale Landing
  if (stateLimitExceeded) {
    theorems.push({
      id: 'T3_NO_UNVERIFIED_LANDING',
      formula: 'AG (LANDED -> required_beacons_fresh & mutated_zones_covered)',
      status: 'INCONCLUSIVE',
      evidence: 'State limit exceeded',
    });
  } else if (model.destinationT3Errors.length > 0) {
    const reason = model.destinationT3Errors.join('; ');
    theorems.push({
      id: 'T3_NO_UNVERIFIED_LANDING',
      formula: 'AG (LANDED -> required_beacons_fresh & mutated_zones_covered)',
      status: 'REFUTED',
      evidence: reason,
    });
    counterexamples.push({
      theorem: 'T3_NO_UNVERIFIED_LANDING',
      reason: model.destinationT3Errors[0] ?? reason,
      trace: model.destinationT3Errors,
    });
  } else if (unverifiedLandSid >= 0) {
    theorems.push({
      id: 'T3_NO_UNVERIFIED_LANDING',
      formula: 'AG (LANDED -> required_beacons_fresh & mutated_zones_covered)',
      status: 'REFUTED',
      evidence: unverifiedReason,
    });
    counterexamples.push({
      theorem: 'T3_NO_UNVERIFIED_LANDING',
      reason: unverifiedReason,
      trace: reconstructTrace(unverifiedLandSid),
    });
  } else {
    theorems.push({
      id: 'T3_NO_UNVERIFIED_LANDING',
      formula: 'AG (LANDED -> required_beacons_fresh & mutated_zones_covered)',
      status: 'PROVEN',
      evidence: `Every reachable LANDED state has all ${model.requiredBeacons.length} required dissimilar beacon(s) fresh and covering every mutated/reach zone after last mutation`,
    });
  }

  // T4: Destination Coverage
  if (stateLimitExceeded) {
    theorems.push({
      id: 'T4_DESTINATION_COVERAGE',
      formula: 'AG (LANDED -> destination_reach_covered)',
      status: 'INCONCLUSIVE',
      evidence: 'State limit exceeded',
    });
  } else if (model.destinationT4Errors.length > 0) {
    const reason = model.destinationT4Errors.join('; ');
    theorems.push({
      id: 'T4_DESTINATION_COVERAGE',
      formula: 'AG (LANDED -> destination_reach_covered)',
      status: 'REFUTED',
      evidence: reason,
    });
    counterexamples.push({
      theorem: 'T4_DESTINATION_COVERAGE',
      reason: model.destinationT4Errors[0] ?? reason,
      trace: model.destinationT4Errors,
    });
  } else if (uncoveredLandSid >= 0) {
    const uncovState = states[uncoveredLandSid];
    const missingMask = model.reachMask & ~(uncovState?.coveredMask ?? 0n);
    const missingZones = maskToNames(missingMask, zones);
    const reason = `Flight reaches LANDED without covering destination.reach zone(s): [${missingZones.join(', ')}]`;
    theorems.push({
      id: 'T4_DESTINATION_COVERAGE',
      formula: 'AG (LANDED -> destination_reach_covered)',
      status: 'REFUTED',
      evidence: reason,
    });
    counterexamples.push({
      theorem: 'T4_DESTINATION_COVERAGE',
      reason,
      trace: reconstructTrace(uncoveredLandSid),
    });
  } else {
    theorems.push({
      id: 'T4_DESTINATION_COVERAGE',
      formula: 'AG (LANDED -> destination_reach_covered)',
      status: 'PROVEN',
      evidence:
        model.reachZones.length > 0
          ? `Every reachable LANDED state covers all destination.reach zone(s): [${model.reachZones.join(', ')}]`
          : 'No map destination.reach zones declared (vacuously satisfied)',
    });
  }

  // T5: Airspace, Ownership, Dependency Ordering & Clean-Abort Safety
  if (stateLimitExceeded) {
    theorems.push({
      id: 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY',
      formula: 'AG (no_protected_touch & no_uncharted_owns & no_dep_race & (!LANDED -> repo_unmutated))',
      status: 'INCONCLUSIVE',
      evidence: 'State limit exceeded',
    });
  } else if (airspaceViolations.length > 0 || dirtyAbortSid >= 0) {
    const reasons = [...airspaceViolations];
    if (dirtyAbortSid >= 0) reasons.push('Non-landing state leaves target repository mutated');
    theorems.push({
      id: 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY',
      formula: 'AG (no_protected_touch & no_uncharted_owns & no_dep_race & (!LANDED -> repo_unmutated))',
      status: 'REFUTED',
      evidence: reasons.join('; '),
    });
    counterexamples.push({
      theorem: 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY',
      reason: reasons[0] ?? 'Airspace safety violation',
      trace: dirtyAbortSid >= 0 ? reconstructTrace(dirtyAbortSid) : reasons,
    });
  } else {
    theorems.push({
      id: 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY',
      formula: 'AG (no_protected_touch & no_uncharted_owns & no_dep_race & (!LANDED -> repo_unmutated))',
      status: 'PROVEN',
      evidence:
        'Zero restricted/preserve touches, zero uncharted owns, zero concurrent ownership/dependency races, and zero repo mutation on non-LANDED paths',
    });
  }

  // T6: Destination Reachability & Deadlock Freedom
  const witnessTrace = firstLandSid >= 0 ? reconstructTrace(firstLandSid) : [];
  if (stateLimitExceeded) {
    theorems.push({
      id: 'T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE',
      formula: 'EF LANDED & AG (!terminal -> EX any)',
      status: 'INCONCLUSIVE',
      evidence: 'State limit exceeded',
    });
  } else if (firstLandSid < 0 || deadlockSid >= 0) {
    const reason =
      firstLandSid < 0
        ? 'Destination is UNREACHABLE (no execution path reaches LANDED — check vote quorum/channels and cadence land step)'
        : 'Deadlocked non-terminal state with zero outgoing transitions';
    theorems.push({
      id: 'T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE',
      formula: 'EF LANDED & AG (!terminal -> EX any)',
      status: 'REFUTED',
      evidence: reason,
    });
    counterexamples.push({
      theorem: 'T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE',
      reason,
      trace: deadlockSid >= 0 ? reconstructTrace(deadlockSid) : ['No path to LANDED from initial state'],
    });
  } else {
    theorems.push({
      id: 'T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE',
      formula: 'EF LANDED & AG (!terminal -> EX any)',
      status: 'PROVEN',
      evidence: `Destination reachable in ${witnessTrace.length} bar transition(s); 0 deadlocked states across ${states.length} reachable states`,
    });
  }

  const anyRefuted = theorems.some((t) => t.status === 'REFUTED');
  const anyInconclusive = theorems.some((t) => t.status === 'INCONCLUSIVE');
  const status: ProofStatus = anyRefuted ? 'REFUTED' : anyInconclusive ? 'INCONCLUSIVE' : 'PROVEN';

  const core: FlightProofCore = {
    schemaVersion: 'flight-proof/v1',
    flight: ir.name,
    irHash: computePreProofIrHashForProof(ir),
    mapName: resolvedMap?.name ?? null,
    mapHash: resolvedMap?.mapHash ?? null,
    destination: ir.destination?.name ?? null,
    status,
    bounds: {
      statesExplored: states.length,
      maxStatesLimit: maxStates,
      maxSteps,
      maxLaneAttempts,
      worstCaseCostUsd,
      worstCaseCostMicro,
      envelopeBudgetUsd: ir.envelope.budgetUsd,
    },
    theorems,
    witnessTrace,
    counterexamples,
    ...(mapGrounding
      ? {
          mapGrounding: {
            matchedFileCount: mapGrounding.matchedFileCount,
            zoneFileCounts: mapGrounding.zoneFileCounts,
            emptyZones: mapGrounding.emptyZones,
            observedEdgeCount: mapGrounding.observedEdges.length,
            undeclaredEdgeCount: mapGrounding.undeclaredEdges.length,
          },
        }
      : {}),
  };

  return {
    ...core,
    proofHash: computeProofHash(core),
  };
}

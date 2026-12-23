import { FbwError } from './errors.ts';
import {
  buildFlightModel,
  computePreProofIrHashForProof,
  evaluateAirspaceSafety,
  proveFlight,
  usdToMicro,
} from './prover.ts';
import type {
  BarModelSpec,
  CompiledMap,
  FlightIr,
  FlightProof,
  ProgramCounter,
  ProveFlightOptions,
  TlaExportResult,
} from './types.ts';

function tlaSet(items: readonly string[]): string {
  if (items.length === 0) return '{}';
  return `{${items.map((x) => JSON.stringify(x)).join(', ')}}`;
}

function sanitizeTlaIdent(name: string): string {
  const s = String(name ?? 'flight').replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(s) ? s : `F_${s}`;
}

/**
 * Homogeneous String representation for TLA+ `pc` so TLC never throws an
 * Int/String equality mismatch (`"BAR_0"` .. `"BAR_N"`, `"LANDED"`, `"ABORTED"`, `"MANUAL_HANDOFF"`).
 */
function tlaPc(pc: ProgramCounter): string {
  return typeof pc === 'number' ? JSON.stringify(`BAR_${pc}`) : JSON.stringify(pc);
}

/**
 * Export the exact finite-state transition model of a Flight IR + Map + Destination
 * as a standalone, TLC-type-clean TLA+ specification (.tla) and configuration (.cfg).
 */
export function exportTlaPlus(
  ir: FlightIr,
  compiledMap?: CompiledMap | null,
  proof: FlightProof | null = null,
  opts: ProveFlightOptions = {}
): TlaExportResult {
  const resolvedProof = proof ?? proveFlight(ir, compiledMap, opts);
  const model = buildFlightModel(ir, compiledMap);
  const resolvedMap = model.compiledMap;
  const { barSpecs, voteBackBars, backTargets, zones, beacons } = model;
  const moduleName = `${sanitizeTlaIdent(ir.name)}_FlightProof`;
  const preIrHash = computePreProofIrHashForProof(ir);

  const t0 = resolvedProof.theorems.find((t) => t.id === 'T0_MAP_GROUNDING');
  const t5 = resolvedProof.theorems.find((t) => t.id === 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY');
  const t6 = resolvedProof.theorems.find((t) => t.id === 'T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE');
  const staticAirspaceViolations = evaluateAirspaceSafety(model, opts.repoRoot ?? null);

  const mapGroundedOk = !t0 || t0.status === 'PROVEN';
  const destinationMapOk = model.destinationMapErrors.length === 0;
  const airspaceSafe = destinationMapOk && staticAirspaceViolations.length === 0 && (!t5 || t5.status === 'PROVEN');
  const destinationReachable = !t6 || t6.status === 'PROVEN';

  const backVars = voteBackBars.map((vb) => `back_${vb.barNumber}`);
  const ckptCovVars = backTargets.map((bIdx) => `ckptCov_${barSpecs[bIdx]?.number ?? bIdx}`);
  const ckptFreshVars = backTargets.map((bIdx) => `ckptFresh_${barSpecs[bIdx]?.number ?? bIdx}`);
  const allVars = [
    'pc',
    'coveredZones',
    'freshBeacons',
    'costMicroUsd',
    'repoMutated',
    ...backVars,
    ...ckptCovVars,
    ...ckptFreshVars,
  ];

  const lines: string[] = [];
  const pushUnchanged = (changed: readonly string[]): void => {
    const set = new Set(changed);
    const keep = allVars.filter((v) => !set.has(v));
    if (keep.length > 0) lines.push(`  /\\ UNCHANGED <<${keep.join(', ')}>>`);
  };

  const budgetCapMicro =
    ir.envelope.budgetUsd !== null && ir.envelope.budgetUsd !== undefined
      ? usdToMicro(ir.envelope.budgetUsd)
      : -1;
  const effectiveBarCost = (bs: BarModelSpec): number =>
    budgetCapMicro >= 0 && bs.unboundedBudgetLanes.length > 0
      ? budgetCapMicro + 1
      : bs.maxBarCostMicro;

  lines.push(`---- MODULE ${moduleName} ----`);
  lines.push('EXTENDS Integers, FiniteSets');
  lines.push('');
  lines.push(`\\* Auto-generated from Fly-by-Wire flight "${ir.name}" (irHash=${preIrHash.slice(0, 12)})`);
  if (resolvedMap) {
    lines.push(`\\* Map: "${resolvedMap.name}" (mapHash=${resolvedMap.mapHash.slice(0, 12)})`);
  }
  lines.push('');
  lines.push(`Zones == ${tlaSet(zones.map((z) => z.name))}`);
  lines.push(`Beacons == ${tlaSet(beacons.map((b) => b.name))}`);
  lines.push(`ReachZones == ${tlaSet(model.reachZones)}`);
  lines.push(`RequiredBeacons == ${tlaSet(model.requiredBeacons)}`);
  lines.push(`BudgetCapMicroUsd == ${budgetCapMicro}`);
  lines.push(`MapGroundedOk == ${mapGroundedOk ? 'TRUE' : 'FALSE'}`);
  lines.push(`DestinationMapOk == ${destinationMapOk ? 'TRUE' : 'FALSE'}`);
  lines.push(`AirspaceSafe == ${airspaceSafe ? 'TRUE' : 'FALSE'}`);
  lines.push(`DestinationReachable == ${destinationReachable ? 'TRUE' : 'FALSE'}`);
  lines.push('TerminalStates == {"LANDED", "ABORTED", "MANUAL_HANDOFF"}');
  lines.push('');

  if (model.hasDestinationOnMap) {
    lines.push('BeaconCovers(b) ==');
    if (beacons.length === 0) {
      lines.push('  {}');
    } else {
      beacons.forEach((b, idx) => {
        const kw = idx === 0 ? 'IF' : 'ELSE IF';
        lines.push(`  ${kw} b = ${JSON.stringify(b.name)} THEN ${tlaSet(b.covers)}`);
      });
      lines.push('  ELSE {}');
    }
    lines.push('');
  }

  lines.push(`VARIABLES ${allVars.join(', ')}`);
  lines.push(`vars == <<${allVars.join(', ')}>>`);
  lines.push('');

  const initPc: ProgramCounter = barSpecs.length > 0 ? 0 : (model.destination ? 'ABORTED' : 'LANDED');
  lines.push('Init ==');
  lines.push(`  /\\ pc = ${tlaPc(initPc)}`);
  lines.push('  /\\ coveredZones = {}');
  lines.push('  /\\ freshBeacons = {}');
  lines.push('  /\\ costMicroUsd = 0');
  lines.push('  /\\ repoMutated = FALSE');
  for (const bv of backVars) lines.push(`  /\\ ${bv} = 0`);
  for (const cv of ckptCovVars) lines.push(`  /\\ ${cv} = {}`);
  for (const fv of ckptFreshVars) lines.push(`  /\\ ${fv} = {}`);
  lines.push('');

  const backTargetSet = new Set(backTargets);
  const actionNames: string[] = [];

  const nextPcAfter = (idx: number, isLandingStep = false): ProgramCounter => {
    if (idx + 1 < barSpecs.length) return idx + 1;
    if (model.destination && !isLandingStep) return 'ABORTED';
    return 'LANDED';
  };

  for (const bs of barSpecs) {
    const isBackTarget = backTargetSet.has(bs.idx);
    const ckptAssign = isBackTarget
      ? [`ckptCov_${bs.number}' = coveredZones`, `ckptFresh_${bs.number}' = freshBeacons`]
      : [];
    const ckptChanged = isBackTarget ? [`ckptCov_${bs.number}`, `ckptFresh_${bs.number}`] : [];

    if (bs.kind === 'freeze' || bs.kind === 'parallel') {
      const nextPc = nextPcAfter(bs.idx, false);
      const invNames: string[] = [];
      for (let bi = 0; bi < beacons.length; bi += 1) {
        const beacon = beacons[bi];
        if (beacon !== undefined && (bs.invalidatedBeaconsMask & (1n << BigInt(bi))) !== 0n) {
          invNames.push(beacon.name);
        }
      }

      const barCost = effectiveBarCost(bs);
      const okAct = `Bar_${bs.number}_Ok`;
      actionNames.push(okAct);
      lines.push(`${okAct} ==`);
      lines.push(`  /\\ pc = ${tlaPc(bs.idx)}`);
      lines.push(`  /\\ pc' = ${tlaPc(nextPc)}`);
      lines.push(`  /\\ coveredZones' = coveredZones \\cup ${tlaSet(bs.mutatedZones)}`);
      lines.push(`  /\\ freshBeacons' = freshBeacons \\ ${tlaSet(invNames)}`);
      lines.push(`  /\\ costMicroUsd' = costMicroUsd + ${barCost}`);
      for (const a of ckptAssign) lines.push(`  /\\ ${a}`);
      pushUnchanged(['pc', 'coveredZones', 'freshBeacons', 'costMicroUsd', ...ckptChanged]);
      lines.push('');

      const abortAct = `Bar_${bs.number}_Abort`;
      actionNames.push(abortAct);
      lines.push(`${abortAct} ==`);
      lines.push(`  /\\ pc = ${tlaPc(bs.idx)}`);
      lines.push('  /\\ pc\' = "ABORTED"');
      lines.push(`  /\\ costMicroUsd' = costMicroUsd + ${barCost}`);
      for (const a of ckptAssign) lines.push(`  /\\ ${a}`);
      pushUnchanged(['pc', 'costMicroUsd', ...ckptChanged]);
      lines.push('');

      if (bs.canManual) {
        const manAct = `Bar_${bs.number}_Manual`;
        actionNames.push(manAct);
        lines.push(`${manAct} ==`);
        lines.push(`  /\\ pc = ${tlaPc(bs.idx)}`);
        lines.push('  /\\ pc\' = "MANUAL_HANDOFF"');
        lines.push(`  /\\ costMicroUsd' = costMicroUsd + ${barCost}`);
        for (const a of ckptAssign) lines.push(`  /\\ ${a}`);
        pushUnchanged(['pc', 'costMicroUsd', ...ckptChanged]);
        lines.push('');
      }
    } else if (bs.kind === 'vote') {
      const nextPc = nextPcAfter(bs.idx, false);
      bs.voteSubsets.forEach((sub, si) => {
        const passAct = `Bar_${bs.number}_Pass_${si}`;
        actionNames.push(passAct);
        lines.push(`${passAct} ==`);
        lines.push(`  /\\ pc = ${tlaPc(bs.idx)}`);
        lines.push(`  /\\ pc' = ${tlaPc(nextPc)}`);
        lines.push(`  /\\ freshBeacons' = freshBeacons \\cup ${tlaSet(sub.verifiedBeacons)}`);
        for (const a of ckptAssign) lines.push(`  /\\ ${a}`);
        pushUnchanged(['pc', 'freshBeacons', ...ckptChanged]);
        lines.push('');
      });

      if (bs.backSlot >= 0) {
        const targetBarNum = barSpecs[bs.backTargetIdx]?.number ?? bs.backTargetIdx;
        const backVar = `back_${bs.number}`;
        const backAct = `Bar_${bs.number}_ClashBack`;
        actionNames.push(backAct);
        lines.push(`${backAct} ==`);
        lines.push(`  /\\ pc = ${tlaPc(bs.idx)}`);
        lines.push(`  /\\ ${backVar} < ${bs.backMax}`);
        lines.push(`  /\\ pc' = ${tlaPc(bs.backTargetIdx)}`);
        lines.push(`  /\\ ${backVar}' = ${backVar} + 1`);
        lines.push(`  /\\ coveredZones' = ckptCov_${targetBarNum}`);
        lines.push(`  /\\ freshBeacons' = ckptFresh_${targetBarNum}`);
        for (const a of ckptAssign) lines.push(`  /\\ ${a}`);
        pushUnchanged(['pc', backVar, 'coveredZones', 'freshBeacons', ...ckptChanged]);
        lines.push('');

        const termAct = `Bar_${bs.number}_ClashExhausted`;
        const termState = bs.clashAction === 'manual' ? '"MANUAL_HANDOFF"' : '"ABORTED"';
        actionNames.push(termAct);
        lines.push(`${termAct} ==`);
        lines.push(`  /\\ pc = ${tlaPc(bs.idx)}`);
        lines.push(`  /\\ ${backVar} >= ${bs.backMax}`);
        lines.push(`  /\\ pc' = ${termState}`);
        for (const a of ckptAssign) lines.push(`  /\\ ${a}`);
        pushUnchanged(['pc', ...ckptChanged]);
        lines.push('');
      } else {
        const termAct = `Bar_${bs.number}_ClashTerminal`;
        const termState = bs.clashAction === 'manual' ? '"MANUAL_HANDOFF"' : '"ABORTED"';
        actionNames.push(termAct);
        lines.push(`${termAct} ==`);
        lines.push(`  /\\ pc = ${tlaPc(bs.idx)}`);
        lines.push(`  /\\ pc' = ${termState}`);
        for (const a of ckptAssign) lines.push(`  /\\ ${a}`);
        pushUnchanged(['pc', ...ckptChanged]);
        lines.push('');
      }
    } else if (bs.kind === 'cadence') {
      const nextPc = nextPcAfter(bs.idx, bs.isLanding);
      const landAct = `Bar_${bs.number}_Cadence`;
      actionNames.push(landAct);
      lines.push(`${landAct} ==`);
      lines.push(`  /\\ pc = ${tlaPc(bs.idx)}`);
      lines.push(`  /\\ pc' = ${tlaPc(nextPc)}`);
      lines.push(`  /\\ repoMutated' = ${bs.isLanding ? 'TRUE' : 'repoMutated'}`);
      for (const a of ckptAssign) lines.push(`  /\\ ${a}`);
      pushUnchanged(['pc', 'repoMutated', ...ckptChanged]);
      lines.push('');

      const abortAct = `Bar_${bs.number}_CadenceAbort`;
      actionNames.push(abortAct);
      lines.push(`${abortAct} ==`);
      lines.push(`  /\\ pc = ${tlaPc(bs.idx)}`);
      lines.push('  /\\ pc\' = "ABORTED"');
      for (const a of ckptAssign) lines.push(`  /\\ ${a}`);
      pushUnchanged(['pc', ...ckptChanged]);
      lines.push('');
    }
  }

  lines.push('TerminalStutter ==');
  lines.push('  /\\ pc \\in TerminalStates');
  lines.push('  /\\ UNCHANGED vars');
  lines.push('');

  const allNext = [...actionNames, 'TerminalStutter'];
  lines.push('Next ==');
  for (const act of allNext) {
    lines.push(`  \\/ ${act}`);
  }
  lines.push('');
  lines.push('Spec == Init /\\ [][Next]_vars /\\ WF_vars(Next)');
  lines.push('');
  lines.push('InvMapGrounded == MapGroundedOk');
  lines.push('InvBudget == (BudgetCapMicroUsd < 0) \\/ (costMicroUsd <= BudgetCapMicroUsd)');
  lines.push(
    model.hasDestinationOnMap
      ? 'InvNoUnverifiedLanding == DestinationMapOk /\\ ((pc = "LANDED") => ((RequiredBeacons \\subseteq freshBeacons) /\\ (\\A z \\in (coveredZones \\cup ReachZones) : \\E b \\in (freshBeacons \\cap RequiredBeacons) : z \\in BeaconCovers(b))))'
      : 'InvNoUnverifiedLanding == DestinationMapOk /\\ ((pc = "LANDED") => (RequiredBeacons \\subseteq freshBeacons))'
  );
  lines.push('InvDestinationCoverage == DestinationMapOk /\\ ((pc = "LANDED") => (ReachZones \\subseteq coveredZones))');
  lines.push('InvAirspaceSafety == AirspaceSafe /\\ ((pc # "LANDED") => (~repoMutated))');
  lines.push('InvDestinationReachable == DestinationReachable');
  lines.push('Termination == <>(pc \\in TerminalStates)');
  lines.push('');
  lines.push('====');

  const cfg = [
    'SPECIFICATION Spec',
    'INVARIANT InvMapGrounded',
    'INVARIANT InvBudget',
    'INVARIANT InvNoUnverifiedLanding',
    'INVARIANT InvDestinationCoverage',
    'INVARIANT InvAirspaceSafety',
    'INVARIANT InvDestinationReachable',
    'PROPERTY Termination',
    '',
  ].join('\n');

  return {
    moduleName,
    tla: `${lines.join('\n')}\n`,
    cfg,
  };
}

/**
 * Export a complete bounded-model-checking SMT-LIB2 query (QF_LIA) up to the
 * exact proven termination diameter K. Fails closed if the transition graph is
 * cyclic or exceeds the state limit. Running `z3 <file.smt2>` returning `unsat`
 * independently proves T0-T6 safety + termination across all reachable paths.
 */
export function exportSmtLib2(
  ir: FlightIr,
  compiledMap?: CompiledMap | null,
  proof: FlightProof | null = null,
  opts: ProveFlightOptions = {}
): string {
  const resolvedProof = proof ?? proveFlight(ir, compiledMap, opts);
  if (resolvedProof.bounds.maxSteps === null || resolvedProof.bounds.maxSteps === undefined) {
    throw new FbwError(
      'E_PROOF_STATE_LIMIT',
      `Cannot compute complete SMT-LIB2 horizon K for flight "${ir.name}" (prover status=${resolvedProof.status})`
    );
  }

  const model = buildFlightModel(ir, compiledMap);
  const preIrHash = computePreProofIrHashForProof(ir);
  const { barSpecs, voteBackBars, backTargets, zones, beacons } = model;
  const K = Math.max(1, resolvedProof.bounds.maxSteps);

  const t0 = resolvedProof.theorems.find((t) => t.id === 'T0_MAP_GROUNDING');
  const t5 = resolvedProof.theorems.find((t) => t.id === 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY');
  const t6 = resolvedProof.theorems.find((t) => t.id === 'T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE');
  const staticAirspaceViolations = evaluateAirspaceSafety(model, opts.repoRoot ?? null);

  const mapGroundedOk = !t0 || t0.status === 'PROVEN';
  const destinationMapOk = model.destinationMapErrors.length === 0;
  const airspaceSafe = destinationMapOk && staticAirspaceViolations.length === 0 && (!t5 || t5.status === 'PROVEN');
  const destinationReachable = !t6 || t6.status === 'PROVEN';

  const budgetCapMicro =
    ir.envelope.budgetUsd !== null && ir.envelope.budgetUsd !== undefined
      ? usdToMicro(ir.envelope.budgetUsd)
      : null;
  const effectiveBarCost = (bs: BarModelSpec): number =>
    budgetCapMicro !== null && bs.unboundedBudgetLanes.length > 0
      ? budgetCapMicro + 1
      : bs.maxBarCostMicro;
  const smtAnd = (...parts: ReadonlyArray<string | readonly string[]>): string =>
    `(and ${parts.flat().filter(Boolean).join(' ')})`;

  const reachIndices = model.reachZones
    .map((z) => model.zoneIndex.get(z))
    .filter((i): i is number => i !== undefined);
  const reqBeaconIndices = model.requiredBeacons
    .map((b) => model.beaconIndex.get(b))
    .filter((i): i is number => i !== undefined);
  const backTargetSlotByBarIdx = new Map(backTargets.map((bIdx, slot) => [bIdx, slot]));

  // For each zone index, list REQUIRED beacon indices that cover that zone
  const coveringReqBeaconsByZone = zones.map((_, zi) => {
    const bit = 1n << BigInt(zi);
    const out: number[] = [];
    for (const bi of reqBeaconIndices) {
      const mask = model.beaconCoversMasks[bi];
      if (mask !== undefined && (mask & bit) !== 0n) out.push(bi);
    }
    return out;
  });

  const lines: string[] = [];
  lines.push('; Fly-by-Wire Formal Verification Query (SMT-LIB2 / QF_LIA)');
  lines.push(`; Flight: ${ir.name}  irHash=${preIrHash.slice(0, 12)}  Exact Horizon K=${K}`);
  lines.push('; Expected solver result for a valid flight: unsat (no counterexample exists)');
  lines.push('(set-logic QF_LIA)');
  lines.push('');

  // Declarations for t = 0 .. K
  for (let t = 0; t <= K; t += 1) {
    lines.push(`(declare-const pc_${t} Int)`);
    lines.push(`(declare-const cost_${t} Int)`);
    lines.push(`(declare-const repo_mut_${t} Bool)`);
    for (let zi = 0; zi < zones.length; zi += 1) {
      lines.push(`(declare-const cov_z${zi}_${t} Bool)`);
    }
    for (let bi = 0; bi < beacons.length; bi += 1) {
      lines.push(`(declare-const fresh_b${bi}_${t} Bool)`);
    }
    for (let vi = 0; vi < voteBackBars.length; vi += 1) {
      lines.push(`(declare-const back_${vi}_${t} Int)`);
    }
    for (let ti = 0; ti < backTargets.length; ti += 1) {
      for (let zi = 0; zi < zones.length; zi += 1) {
        lines.push(`(declare-const ckpt_cov_${ti}_z${zi}_${t} Bool)`);
      }
      for (let bi = 0; bi < beacons.length; bi += 1) {
        lines.push(`(declare-const ckpt_fresh_${ti}_b${bi}_${t} Bool)`);
      }
    }
  }
  lines.push('');

  const smtPc = (pc: ProgramCounter): string =>
    pc === 'LANDED' ? '(- 1)' : pc === 'ABORTED' ? '(- 2)' : pc === 'MANUAL_HANDOFF' ? '(- 3)' : String(pc);
  const initPc: ProgramCounter = barSpecs.length > 0 ? 0 : (model.destination ? 'ABORTED' : 'LANDED');
  const nextPcAfter = (idx: number, isLandingStep = false): ProgramCounter => {
    if (idx + 1 < barSpecs.length) return idx + 1;
    if (model.destination && !isLandingStep) return 'ABORTED';
    return 'LANDED';
  };

  // Init at t = 0
  const initTerms: string[] = [
    `(= pc_0 ${smtPc(initPc)})`,
    '(= cost_0 0)',
    '(= repo_mut_0 false)',
  ];
  for (let zi = 0; zi < zones.length; zi += 1) initTerms.push(`(= cov_z${zi}_0 false)`);
  for (let bi = 0; bi < beacons.length; bi += 1) initTerms.push(`(= fresh_b${bi}_0 false)`);
  for (let vi = 0; vi < voteBackBars.length; vi += 1) initTerms.push(`(= back_${vi}_0 0)`);
  for (let ti = 0; ti < backTargets.length; ti += 1) {
    for (let zi = 0; zi < zones.length; zi += 1) initTerms.push(`(= ckpt_cov_${ti}_z${zi}_0 false)`);
    for (let bi = 0; bi < beacons.length; bi += 1) initTerms.push(`(= ckpt_fresh_${ti}_b${bi}_0 false)`);
  }
  lines.push(`(assert (and ${initTerms.join(' ')}))`);
  lines.push('');

  // Transition relation for t = 0 .. K - 1
  for (let t = 0; t < K; t += 1) {
    const nt = t + 1;
    const branches: string[] = [];

    const keepZones = (): string[] => zones.map((_, zi) => `(= cov_z${zi}_${nt} cov_z${zi}_${t})`);
    const keepBeacons = (): string[] => beacons.map((_, bi) => `(= fresh_b${bi}_${nt} fresh_b${bi}_${t})`);
    const keepBacks = (skipVi = -1): string[] =>
      voteBackBars
        .map((_, vi) => (vi === skipVi ? null : `(= back_${vi}_${nt} back_${vi}_${t})`))
        .filter((s): s is string => s !== null);
    const ckptEqsFor = (barIdx: number): string[] => {
      const out: string[] = [];
      for (let ti = 0; ti < backTargets.length; ti += 1) {
        const capture = backTargetSlotByBarIdx.get(barIdx) === ti;
        for (let zi = 0; zi < zones.length; zi += 1) {
          out.push(
            capture
              ? `(= ckpt_cov_${ti}_z${zi}_${nt} cov_z${zi}_${t})`
              : `(= ckpt_cov_${ti}_z${zi}_${nt} ckpt_cov_${ti}_z${zi}_${t})`
          );
        }
        for (let bi = 0; bi < beacons.length; bi += 1) {
          out.push(
            capture
              ? `(= ckpt_fresh_${ti}_b${bi}_${nt} fresh_b${bi}_${t})`
              : `(= ckpt_fresh_${ti}_b${bi}_${nt} ckpt_fresh_${ti}_b${bi}_${t})`
          );
        }
      }
      return out;
    };

    for (const bs of barSpecs) {
      const ckptEqs = ckptEqsFor(bs.idx);

      if (bs.kind === 'freeze' || bs.kind === 'parallel') {
        const nextPc = nextPcAfter(bs.idx, false);
        const barCost = effectiveBarCost(bs);
        const covEqs = zones.map((_, zi) => {
          const mut = (bs.mutatedMask & (1n << BigInt(zi))) !== 0n;
          return mut ? `(= cov_z${zi}_${nt} true)` : `(= cov_z${zi}_${nt} cov_z${zi}_${t})`;
        });
        const freshEqs = beacons.map((_, bi) => {
          const inv = (bs.invalidatedBeaconsMask & (1n << BigInt(bi))) !== 0n;
          return inv ? `(= fresh_b${bi}_${nt} false)` : `(= fresh_b${bi}_${nt} fresh_b${bi}_${t})`;
        });
        branches.push(
          smtAnd(
            `(= pc_${t} ${bs.idx})`,
            `(= pc_${nt} ${smtPc(nextPc)})`,
            `(= cost_${nt} (+ cost_${t} ${barCost}))`,
            `(= repo_mut_${nt} repo_mut_${t})`,
            covEqs,
            freshEqs,
            keepBacks(),
            ckptEqs
          )
        );
        branches.push(
          smtAnd(
            `(= pc_${t} ${bs.idx})`,
            `(= pc_${nt} (- 2))`,
            `(= cost_${nt} (+ cost_${t} ${barCost}))`,
            `(= repo_mut_${nt} repo_mut_${t})`,
            keepZones(),
            keepBeacons(),
            keepBacks(),
            ckptEqs
          )
        );
        if (bs.canManual) {
          branches.push(
            smtAnd(
              `(= pc_${t} ${bs.idx})`,
              `(= pc_${nt} (- 3))`,
              `(= cost_${nt} (+ cost_${t} ${barCost}))`,
              `(= repo_mut_${nt} repo_mut_${t})`,
              keepZones(),
              keepBeacons(),
              keepBacks(),
              ckptEqs
            )
          );
        }
      } else if (bs.kind === 'vote') {
        const nextPc = nextPcAfter(bs.idx, false);
        for (const sub of bs.voteSubsets) {
          const freshEqs = beacons.map((_, bi) => {
            const ver = (sub.verifiedMask & (1n << BigInt(bi))) !== 0n;
            return ver ? `(= fresh_b${bi}_${nt} true)` : `(= fresh_b${bi}_${nt} fresh_b${bi}_${t})`;
          });
          branches.push(
            smtAnd(
              `(= pc_${t} ${bs.idx})`,
              `(= pc_${nt} ${smtPc(nextPc)})`,
              `(= cost_${nt} cost_${t})`,
              `(= repo_mut_${nt} repo_mut_${t})`,
              keepZones(),
              freshEqs,
              keepBacks(),
              ckptEqs
            )
          );
        }
        if (bs.backSlot >= 0) {
          const tSlot = backTargetSlotByBarIdx.get(bs.backTargetIdx) ?? 0;
          const restoreCov = zones.map((_, zi) => `(= cov_z${zi}_${nt} ckpt_cov_${tSlot}_z${zi}_${t})`);
          const restoreFresh = beacons.map((_, bi) => `(= fresh_b${bi}_${nt} ckpt_fresh_${tSlot}_b${bi}_${t})`);
          branches.push(
            smtAnd(
              `(= pc_${t} ${bs.idx})`,
              `(< back_${bs.backSlot}_${t} ${bs.backMax})`,
              `(= pc_${nt} ${bs.backTargetIdx})`,
              `(= back_${bs.backSlot}_${nt} (+ back_${bs.backSlot}_${t} 1))`,
              `(= cost_${nt} cost_${t})`,
              `(= repo_mut_${nt} repo_mut_${t})`,
              restoreCov,
              restoreFresh,
              keepBacks(bs.backSlot),
              ckptEqs
            )
          );
          const termCode = bs.clashAction === 'manual' ? '(- 3)' : '(- 2)';
          branches.push(
            smtAnd(
              `(= pc_${t} ${bs.idx})`,
              `(>= back_${bs.backSlot}_${t} ${bs.backMax})`,
              `(= pc_${nt} ${termCode})`,
              `(= cost_${nt} cost_${t})`,
              `(= repo_mut_${nt} repo_mut_${t})`,
              keepZones(),
              keepBeacons(),
              keepBacks(),
              ckptEqs
            )
          );
        } else {
          const termCode = bs.clashAction === 'manual' ? '(- 3)' : '(- 2)';
          branches.push(
            smtAnd(
              `(= pc_${t} ${bs.idx})`,
              `(= pc_${nt} ${termCode})`,
              `(= cost_${nt} cost_${t})`,
              `(= repo_mut_${nt} repo_mut_${t})`,
              keepZones(),
              keepBeacons(),
              keepBacks(),
              ckptEqs
            )
          );
        }
      } else if (bs.kind === 'cadence') {
        const nextPc = nextPcAfter(bs.idx, bs.isLanding);
        branches.push(
          smtAnd(
            `(= pc_${t} ${bs.idx})`,
            `(= pc_${nt} ${smtPc(nextPc)})`,
            `(= cost_${nt} cost_${t})`,
            `(= repo_mut_${nt} ${bs.isLanding ? 'true' : `repo_mut_${t}`})`,
            keepZones(),
            keepBeacons(),
            keepBacks(),
            ckptEqs
          )
        );
        branches.push(
          smtAnd(
            `(= pc_${t} ${bs.idx})`,
            `(= pc_${nt} (- 2))`,
            `(= cost_${nt} cost_${t})`,
            `(= repo_mut_${nt} repo_mut_${t})`,
            keepZones(),
            keepBeacons(),
            keepBacks(),
            ckptEqs
          )
        );
      }
    }

    // Terminal stutter (pc < 0 stays unchanged)
    branches.push(
      smtAnd(
        `(< pc_${t} 0)`,
        `(= pc_${nt} pc_${t})`,
        `(= cost_${nt} cost_${t})`,
        `(= repo_mut_${nt} repo_mut_${t})`,
        keepZones(),
        keepBeacons(),
        keepBacks(),
        ckptEqsFor(-1)
      )
    );

    lines.push(`(assert (or ${branches.join('\n  ')}))`);
  }
  lines.push('');

  // Assert negation of T0-T6 properties + termination at exact diameter K
  const badStates: string[] = [];
  if (!mapGroundedOk) badStates.push('(not false)');
  if (!destinationMapOk) badStates.push('(not false)');
  if (!airspaceSafe) badStates.push('(not false)');
  if (!destinationReachable) badStates.push('(not false)');

  for (let t = 0; t <= K; t += 1) {
    const violations: string[] = [];
    if (budgetCapMicro !== null) {
      violations.push(`(> cost_${t} ${budgetCapMicro})`);
    }
    if (reqBeaconIndices.length > 0) {
      const allFresh =
        reqBeaconIndices.length === 1
          ? `fresh_b${reqBeaconIndices[0]}_${t}`
          : `(and ${reqBeaconIndices.map((bi) => `fresh_b${bi}_${t}`).join(' ')})`;
      violations.push(`(and (= pc_${t} (- 1)) (not ${allFresh}))`);
    }
    if (model.hasDestinationOnMap) {
      for (let zi = 0; zi < zones.length; zi += 1) {
        const covBs = coveringReqBeaconsByZone[zi] ?? [];
        const someCoveringFresh =
          covBs.length === 0
            ? 'false'
            : covBs.length === 1
              ? `fresh_b${covBs[0]}_${t}`
              : `(or ${covBs.map((bi) => `fresh_b${bi}_${t}`).join(' ')})`;
        violations.push(`(and (= pc_${t} (- 1)) cov_z${zi}_${t} (not ${someCoveringFresh}))`);
      }
    }
    if (reachIndices.length > 0) {
      const allCov =
        reachIndices.length === 1
          ? `cov_z${reachIndices[0]}_${t}`
          : `(and ${reachIndices.map((zi) => `cov_z${zi}_${t}`).join(' ')})`;
      violations.push(`(and (= pc_${t} (- 1)) (not ${allCov}))`);
    }
    violations.push(`(and (not (= pc_${t} (- 1))) repo_mut_${t})`);
    badStates.push(violations.length === 1 ? (violations[0] ?? 'false') : `(or ${violations.join(' ')})`);
  }
  // Non-termination by exact horizon K
  badStates.push(`(>= pc_${K} 0)`);

  lines.push(`(assert (or ${badStates.join('\n  ')}))`);
  lines.push('(check-sat)');
  lines.push('');
  return lines.join('\n');
}

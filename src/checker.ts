import { makeDiagnostic } from './errors.ts';
import { globsMayOverlap, isEmptyOrDotPath, isUnsafeRepoPath, normalizePosix } from './globs.ts';
import type {
  CheckFlightResult,
  CompiledMap,
  Diagnostic,
  EnvelopeFieldsInput,
  ExpandedFlight,
  HandlerAction,
  HandlerEvent,
  PulseAst,
  ResolvedBar,
  SourceLoc,
  UnifiedEnvelope,
  VoteAst,
} from './types.ts';

const DEFAULT_ENVELOPE: UnifiedEnvelope = {
  name: 'default',
  tension: 3,
  measureLoc: 280,
  budgetUsd: null,
  minVoteChannels: 2,
  staleFreezeMs: 24 * 3_600_000,
  staleExplicit: false,
  locks: [],
};

const VALID_ACTIONS_BY_EVENT: ReadonlyMap<HandlerEvent, ReadonlySet<HandlerAction>> = new Map<
  HandlerEvent,
  ReadonlySet<HandlerAction>
>([
  ['flutter', new Set<HandlerAction>(['reset', 'manual', 'abort'])],
  ['shock', new Set<HandlerAction>(['split', 'manual', 'abort'])],
  ['clash', new Set<HandlerAction>(['back', 'manual', 'abort'])],
  ['limit', new Set<HandlerAction>(['manual', 'abort'])],
]);

export function unifyEnvelopes(
  repoEnv: EnvelopeFieldsInput | null | undefined,
  overrideEnv: EnvelopeFieldsInput | null | undefined,
  diagnostics: Diagnostic[],
  flightLoc: SourceLoc | null
): UnifiedEnvelope {
  for (const lk of repoEnv?.locks ?? []) {
    if (isEmptyOrDotPath(lk) || isUnsafeRepoPath(lk)) {
      diagnostics.push(
        makeDiagnostic(
          'E_LOCK_VIOLATION',
          `Envelope lock path "${lk}" is empty, bare ".", absolute, or escapes repository root`,
          repoEnv?.loc ?? flightLoc
        )
      );
    }
  }
  const base = {
    name: repoEnv?.name ?? DEFAULT_ENVELOPE.name,
    tension: repoEnv?.tension ?? DEFAULT_ENVELOPE.tension,
    measureLoc: repoEnv?.measureLoc ?? DEFAULT_ENVELOPE.measureLoc,
    budgetUsd: repoEnv?.budgetUsd ?? DEFAULT_ENVELOPE.budgetUsd,
    minVoteChannels: repoEnv?.minVoteChannels ?? DEFAULT_ENVELOPE.minVoteChannels,
    staleFreezeMs: repoEnv?.staleFreezeMs ?? DEFAULT_ENVELOPE.staleFreezeMs,
    staleExplicit: Boolean(
      repoEnv &&
        (repoEnv.staleExplicit === true ||
          (repoEnv.staleExplicit === undefined &&
            repoEnv.staleFreezeMs !== null &&
            repoEnv.staleFreezeMs !== undefined))
    ),
    locks: [...new Set((repoEnv?.locks ?? []).map(normalizePosix))],
  };

  if (!Number.isInteger(base.tension) || base.tension < 1) {
    diagnostics.push(
      makeDiagnostic(
        'E_ENVELOPE_WEAKENED',
        `Envelope tension must be an integer >= 1 (got ${base.tension})`,
        repoEnv?.loc ?? flightLoc
      )
    );
  }
  if (!Number.isInteger(base.measureLoc) || base.measureLoc < 1) {
    diagnostics.push(
      makeDiagnostic(
        'E_ENVELOPE_WEAKENED',
        `Envelope measure LOC must be an integer >= 1 (got ${base.measureLoc})`,
        repoEnv?.loc ?? flightLoc
      )
    );
  }
  if (!Number.isInteger(base.minVoteChannels) || base.minVoteChannels < 2) {
    diagnostics.push(
      makeDiagnostic(
        base.minVoteChannels < 2 ? 'E_SINGLE_SENSOR' : 'E_ENVELOPE_WEAKENED',
        `Envelope vote channels must be an integer >= 2 dissimilar channels (got ${base.minVoteChannels})`,
        repoEnv?.loc ?? flightLoc
      )
    );
  }
  if (!Number.isFinite(base.staleFreezeMs) || base.staleFreezeMs < 1) {
    diagnostics.push(
      makeDiagnostic(
        'E_ENVELOPE_WEAKENED',
        `Envelope stale duration must be >= 1ms (got ${base.staleFreezeMs})`,
        repoEnv?.loc ?? flightLoc
      )
    );
  }

  if (!overrideEnv) return base;

  const loc = overrideEnv.loc ?? flightLoc;
  if (overrideEnv.tension !== null && overrideEnv.tension !== undefined) {
    if (!Number.isInteger(overrideEnv.tension) || overrideEnv.tension < 1 || overrideEnv.tension > base.tension) {
      diagnostics.push(
        makeDiagnostic(
          'E_ENVELOPE_WEAKENED',
          `Flight tension <= ${overrideEnv.tension} must be an integer within [1, ${base.tension}]`,
          loc
        )
      );
    } else {
      base.tension = overrideEnv.tension;
    }
  }
  if (overrideEnv.measureLoc !== null && overrideEnv.measureLoc !== undefined) {
    if (!Number.isInteger(overrideEnv.measureLoc) || overrideEnv.measureLoc < 1 || overrideEnv.measureLoc > base.measureLoc) {
      diagnostics.push(
        makeDiagnostic(
          'E_ENVELOPE_WEAKENED',
          `Flight measure <= ${overrideEnv.measureLoc} LOC must be an integer within [1, ${base.measureLoc}]`,
          loc
        )
      );
    } else {
      base.measureLoc = overrideEnv.measureLoc;
    }
  }
  if (overrideEnv.budgetUsd !== null && overrideEnv.budgetUsd !== undefined) {
    if (base.budgetUsd !== null && overrideEnv.budgetUsd > base.budgetUsd) {
      diagnostics.push(
        makeDiagnostic(
          'E_ENVELOPE_WEAKENED',
          `Flight weakens budget cap from <= $${base.budgetUsd} to <= $${overrideEnv.budgetUsd}`,
          loc
        )
      );
    } else if (overrideEnv.budgetUsd < 0) {
      diagnostics.push(makeDiagnostic('E_ENVELOPE_WEAKENED', 'Flight budget must be >= $0', loc));
    } else {
      base.budgetUsd = overrideEnv.budgetUsd;
    }
  }
  if (overrideEnv.minVoteChannels !== null && overrideEnv.minVoteChannels !== undefined) {
    if (!Number.isInteger(overrideEnv.minVoteChannels) || overrideEnv.minVoteChannels < base.minVoteChannels) {
      diagnostics.push(
        makeDiagnostic(
          'E_ENVELOPE_WEAKENED',
          `Flight weakens vote quorum from >= ${base.minVoteChannels} dissimilar channels to >= ${overrideEnv.minVoteChannels}`,
          loc
        )
      );
    } else {
      base.minVoteChannels = overrideEnv.minVoteChannels;
    }
  }
  if (overrideEnv.staleFreezeMs !== null && overrideEnv.staleFreezeMs !== undefined) {
    if (!Number.isFinite(overrideEnv.staleFreezeMs) || overrideEnv.staleFreezeMs < 1) {
      diagnostics.push(
        makeDiagnostic('E_ENVELOPE_WEAKENED', `Flight stale <= ${overrideEnv.staleFreezeMs}ms must be >= 1ms`, loc)
      );
    } else if (base.staleExplicit && overrideEnv.staleFreezeMs > base.staleFreezeMs) {
      diagnostics.push(
        makeDiagnostic(
          'E_ENVELOPE_WEAKENED',
          `Flight stale <= ${overrideEnv.staleFreezeMs}ms must be within [1, ${base.staleFreezeMs}]`,
          loc
        )
      );
    } else {
      base.staleFreezeMs = overrideEnv.staleFreezeMs;
      base.staleExplicit = true;
    }
  }
  for (const lk of overrideEnv.locks ?? []) {
    if (isEmptyOrDotPath(lk) || isUnsafeRepoPath(lk)) {
      diagnostics.push(
        makeDiagnostic(
          'E_LOCK_VIOLATION',
          `Envelope lock path "${lk}" is empty, bare ".", absolute, or escapes repository root`,
          loc
        )
      );
    }
    const n = normalizePosix(lk);
    if (n && !base.locks.includes(n)) base.locks.push(n);
  }

  return base;
}

/**
 * Static Preflight Checker enforcing all Fly-by-Wire compile-time invariants.
 */
export function checkFlight(
  expandedFlight: ExpandedFlight,
  repoEnvelope: EnvelopeFieldsInput | null,
  initialDiagnostics: readonly Diagnostic[] = [],
  compiledMap: CompiledMap | null = null
): CheckFlightResult {
  const diagnostics: Diagnostic[] = [...initialDiagnostics];

  // 0. Base envelope resolution check (`flight <name> in <envelope>`)
  if (expandedFlight.baseEnvelope) {
    if (!repoEnvelope || repoEnvelope.name !== expandedFlight.baseEnvelope) {
      diagnostics.push(
        makeDiagnostic(
          'E_UNKNOWN_REF',
          `Flight "${expandedFlight.name}" declares "in ${expandedFlight.baseEnvelope}", but ${repoEnvelope ? `envelope "${repoEnvelope.name}"` : 'no matching envelope'} was supplied`,
          expandedFlight.loc
        )
      );
    }
  }

  const envelope = unifyEnvelopes(repoEnvelope, expandedFlight.envelopeOverrides, diagnostics, expandedFlight.loc);

  // 0b. Map & Destination resolution + unioning restricted/preserve zones into envelope.locks
  const dest = expandedFlight.destination ?? null;
  const mapZoneByName = new Map((compiledMap?.zones ?? []).map((z) => [z.name, z]));
  const mapBeaconByName = new Map((compiledMap?.beacons ?? []).map((b) => [b.name, b]));

  if (compiledMap) {
    for (const z of compiledMap.zones) {
      if (z.restricted) {
        for (const g of z.globs) {
          const n = normalizePosix(g);
          if (n && !envelope.locks.includes(n)) envelope.locks.push(n);
        }
      }
    }
  }

  if (dest) {
    if (!compiledMap || compiledMap.name !== dest.mapName) {
      diagnostics.push(
        makeDiagnostic(
          'E_UNKNOWN_REF',
          `Destination "${dest.name}" targets map "${dest.mapName}", but ${compiledMap ? `map "${compiledMap.name}"` : 'no matching map'} was supplied`,
          dest.loc
        )
      );
    } else {
      if (dest.reach.length === 0) {
        diagnostics.push(makeDiagnostic('E_SYNTAX', `Destination "${dest.name}" must specify at least 1 zone in "reach"`, dest.loc));
      }
      if (dest.requireBeacons.length === 0) {
        diagnostics.push(
          makeDiagnostic(
            'E_SINGLE_SENSOR',
            `Destination "${dest.name}" must specify at least ${envelope.minVoteChannels} dissimilar beacons in "require beacons"`,
            dest.loc
          )
        );
      }
      const preserveSet = new Set(dest.preserve);
      for (const zName of dest.reach) {
        const z = mapZoneByName.get(zName);
        if (!z) {
          diagnostics.push(
            makeDiagnostic(
              'E_UNKNOWN_REF',
              `Destination "${dest.name}" reach references unknown zone "${zName}" on map "${compiledMap.name}"`,
              dest.loc
            )
          );
        } else if (z.restricted) {
          diagnostics.push(makeDiagnostic('E_LOCK_VIOLATION', `Destination "${dest.name}" cannot reach restricted zone "${zName}"`, dest.loc));
        }
        if (preserveSet.has(zName)) {
          diagnostics.push(
            makeDiagnostic('E_LOCK_VIOLATION', `Destination "${dest.name}" lists zone "${zName}" in both "reach" and "preserve"`, dest.loc)
          );
        }
      }
      for (const zName of dest.preserve) {
        const z = mapZoneByName.get(zName);
        if (!z) {
          diagnostics.push(
            makeDiagnostic(
              'E_UNKNOWN_REF',
              `Destination "${dest.name}" preserve references unknown zone "${zName}" on map "${compiledMap.name}"`,
              dest.loc
            )
          );
        } else {
          for (const g of z.globs) {
            const n = normalizePosix(g);
            if (n && !envelope.locks.includes(n)) envelope.locks.push(n);
          }
        }
      }
      const reqKinds = new Set<string>();
      const coveredByReq = new Set<string>();
      for (const bName of dest.requireBeacons) {
        const b = mapBeaconByName.get(bName);
        if (!b) {
          diagnostics.push(
            makeDiagnostic(
              'E_UNKNOWN_REF',
              `Destination "${dest.name}" requires unknown beacon "${bName}" on map "${compiledMap.name}"`,
              dest.loc
            )
          );
        } else {
          reqKinds.add(b.kind);
          for (const cz of b.covers) coveredByReq.add(cz);
        }
      }
      if (dest.requireBeacons.length > 0 && reqKinds.size < envelope.minVoteChannels) {
        diagnostics.push(
          makeDiagnostic(
            'E_SINGLE_SENSOR',
            `Destination "${dest.name}" required beacons span only ${reqKinds.size} dissimilar kind(s) (${[...reqKinds].join(', ') || 'none'}); envelope requires >= ${envelope.minVoteChannels}`,
            dest.loc
          )
        );
      }
      for (const zName of dest.reach) {
        if (mapZoneByName.has(zName) && !coveredByReq.has(zName)) {
          diagnostics.push(
            makeDiagnostic(
              'E_SINGLE_SENSOR',
              `Destination "${dest.name}" reach zone "${zName}" is not covered by any required beacon in [${dest.requireBeacons.join(', ')}]`,
              dest.loc
            )
          );
        }
      }
    }
  }

  // 1. Frame / Destination intent check (Wrong-Goal / CFIT guard)
  const frame = expandedFlight.frame;
  const hasValidExclude = (arr: readonly string[] | undefined): boolean =>
    Array.isArray(arr) && arr.length > 0 && arr.every((e) => typeof e === 'string' && e.trim().length > 0);
  const hasBlankExcludeEntry = (arr: readonly string[] | undefined): boolean =>
    Array.isArray(arr) && arr.some((e) => typeof e !== 'string' || !e.trim());
  const hasCompleteFrame = Boolean(
    frame &&
      frame.intent.trim() &&
      hasValidExclude(frame.exclude) &&
      frame.disprove.trim()
  );
  const hasCompleteDestFrame = Boolean(
    dest &&
      dest.intent.trim() &&
      hasValidExclude(dest.exclude) &&
      (dest.disprove.trim() || dest.requireBeacons.length > 0)
  );
  if (hasBlankExcludeEntry(frame?.exclude) || hasBlankExcludeEntry(dest?.exclude)) {
    diagnostics.push(
      makeDiagnostic(
        'E_FRAME_MISSING',
        'Frame/destination exclude list cannot contain empty or whitespace-only entries',
        frame?.loc ?? dest?.loc ?? expandedFlight.loc
      )
    );
  } else if (!hasCompleteFrame && !hasCompleteDestFrame) {
    diagnostics.push(
      makeDiagnostic(
        'E_FRAME_MISSING',
        'Flight requires a complete frame { intent, exclude, disprove } or destination { intent, exclude, require beacons [...] } before takeoff',
        frame?.loc ?? dest?.loc ?? expandedFlight.loc
      )
    );
  }

  // 2. Duplicate / colliding declarations across lanes, groups, pulses, and votes
  const laneMap = new Map(expandedFlight.expandedLanes.map((l) => [l.name, l]));
  const pulseMap = new Map<string, PulseAst>();
  for (const p of expandedFlight.pulses) {
    if (pulseMap.has(p.name) || laneMap.has(p.name) || expandedFlight.groupMembers.has(p.name)) {
      diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Duplicate or conflicting pulse name "${p.name}"`, p.loc));
    }
    if (!p.cmd.trim()) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Pulse "${p.name}" requires a non-empty cmd`, p.loc));
    }
    if (!Number.isFinite(p.everyMs) || p.everyMs < 1) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Pulse "${p.name}" every duration must be >= 1ms (got ${p.everyMs})`, p.loc));
    }
    if (!Number.isFinite(p.timeoutMs) || p.timeoutMs < 1) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Pulse "${p.name}" timeout duration must be >= 1ms (got ${p.timeoutMs})`, p.loc));
    }
    if (!Number.isInteger(p.maxRepeatErrorHash) || p.maxRepeatErrorHash < 1) {
      diagnostics.push(makeDiagnostic('E_UNBOUNDED_LOOP', `Pulse "${p.name}" error_hash must be an integer >= 1`, p.loc));
    }
    pulseMap.set(p.name, p);
  }
  const voteMap = new Map<string, VoteAst>();
  for (const v of expandedFlight.votes) {
    if (voteMap.has(v.name) || laneMap.has(v.name) || expandedFlight.groupMembers.has(v.name) || pulseMap.has(v.name)) {
      diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Duplicate or conflicting vote name "${v.name}"`, v.loc));
    }
    voteMap.set(v.name, v);
  }

  // 3. Unresolved refs, lock protection, and budget accounting on all lanes
  let totalBudget = 0;
  let hasAnyBudget = false;
  for (const lane of expandedFlight.expandedLanes) {
    if (lane.budgetUsd !== null) {
      if (lane.budgetUsd < 0) {
        diagnostics.push(makeDiagnostic('E_ENVELOPE_WEAKENED', `Lane "${lane.name}" budget cannot be negative`, lane.loc));
      }
      totalBudget += lane.budgetUsd;
      hasAnyBudget = true;
    }
    for (const ref of [...lane.owns, ...lane.reads]) {
      if (ref.startsWith('__UNRESOLVED_REF__:')) {
        diagnostics.push(
          makeDiagnostic('E_UNKNOWN_REF', `Lane "${lane.name}" references unknown lane or group "${ref.split(':')[1] ?? ''}"`, lane.loc)
        );
      } else if (isEmptyOrDotPath(ref) || isUnsafeRepoPath(ref)) {
        diagnostics.push(
          makeDiagnostic('E_LOCK_VIOLATION', `Lane "${lane.name}" references invalid or unsafe path "${ref}"`, lane.loc)
        );
      }
    }
    for (const owned of lane.owns) {
      for (const lockGlob of envelope.locks) {
        if (globsMayOverlap(owned, lockGlob)) {
          diagnostics.push(
            makeDiagnostic(
              'E_LOCK_VIOLATION',
              `Lane "${lane.name}" owns "${owned}" which overlaps locked path "${lockGlob}"`,
              lane.loc
            )
          );
        }
      }
    }
  }

  if (envelope.budgetUsd !== null && hasAnyBudget && totalBudget > envelope.budgetUsd + 1e-9) {
    diagnostics.push(
      makeDiagnostic(
        'E_ENVELOPE_WEAKENED',
        `Total lane budgets ($${totalBudget.toFixed(2)}) exceed envelope budget <= $${envelope.budgetUsd.toFixed(2)}`,
        expandedFlight.loc
      )
    );
  }

  // 4. Dissimilar verification quorum (bans single-sensor MCAS gates)
  for (const vote of expandedFlight.votes) {
    if (vote.quorum !== 'unanimous' && vote.quorum !== 'majority') {
      diagnostics.push(
        makeDiagnostic('E_SYNTAX', `Vote "${vote.name}" has invalid quorum "${vote.quorum}" (expected unanimous or majority)`, vote.loc)
      );
    }
    if (vote.quorum === 'majority' && vote.channels.length > 12) {
      diagnostics.push(
        makeDiagnostic(
          'E_SYNTAX',
          `Vote "${vote.name}" with quorum "majority" supports at most 12 channels for exact subset verification (got ${vote.channels.length})`,
          vote.loc
        )
      );
    }
    for (const ch of vote.channels) {
      if (!ch.cmd.trim()) {
        diagnostics.push(makeDiagnostic('E_SYNTAX', `Vote "${vote.name}" channel "${ch.kind}" requires a non-empty cmd`, ch.loc));
      }
      if (ch.minKillRate !== null && (ch.minKillRate <= 0 || ch.minKillRate > 100)) {
        diagnostics.push(
          makeDiagnostic('E_SYNTAX', `Vote "${vote.name}" channel "${ch.kind}" min percentage must be in (0, 100] (got ${ch.minKillRate}%)`, ch.loc)
        );
      }
      if (ch.beacon !== null) {
        if (!compiledMap) {
          diagnostics.push(
            makeDiagnostic('E_UNKNOWN_REF', `Vote "${vote.name}" channel "${ch.kind}" references beacon "${ch.beacon}", but no map was supplied`, ch.loc)
          );
        } else {
          const b = mapBeaconByName.get(ch.beacon);
          if (!b) {
            diagnostics.push(
              makeDiagnostic(
                'E_UNKNOWN_REF',
                `Vote "${vote.name}" channel "${ch.kind}" references unknown beacon "${ch.beacon}" on map "${compiledMap.name}"`,
                ch.loc
              )
            );
          } else {
            if (b.kind !== ch.kind) {
              diagnostics.push(
                makeDiagnostic('E_SYNTAX', `Vote "${vote.name}" channel kind "${ch.kind}" does not match beacon "${b.name}" kind "${b.kind}"`, ch.loc)
              );
            }
            if (b.minKillRate !== null && (ch.minKillRate === null || ch.minKillRate < b.minKillRate)) {
              diagnostics.push(
                makeDiagnostic(
                  'E_ENVELOPE_WEAKENED',
                  `Vote "${vote.name}" channel "${ch.kind}" weakens beacon "${b.name}" minimum threshold (requires min ${b.minKillRate}%)`,
                  ch.loc
                )
              );
            }
          }
        }
      }
    }
    const distinctKinds = new Set(vote.channels.map((c) => c.kind));
    if (distinctKinds.size < envelope.minVoteChannels) {
      diagnostics.push(
        makeDiagnostic(
          'E_SINGLE_SENSOR',
          `Vote "${vote.name}" has only ${distinctKinds.size} dissimilar channel kind(s) (${[...distinctKinds].join(', ') || 'none'}); envelope requires >= ${envelope.minVoteChannels}`,
          vote.loc
        )
      );
    }
  }

  // 5. Require at least one bar in sequence
  if (expandedFlight.bars.length === 0) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', 'Flight sequence must contain at least 1 bar', expandedFlight.loc));
  }

  // 6. Bar-by-bar progression checks
  const barNumbers = new Set<number>();
  let prevBarNum = -Infinity;
  let cadenceCount = 0;
  const resolvedBars: ResolvedBar[] = [];

  for (let barIdx = 0; barIdx < expandedFlight.bars.length; barIdx += 1) {
    const bar = expandedFlight.bars[barIdx];
    if (bar === undefined) continue;

    if (!Number.isInteger(bar.number) || bar.number < 1) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Bar number must be a positive integer (got ${bar.number})`, bar.loc));
    }
    if (barNumbers.has(bar.number)) {
      diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Duplicate bar number ${bar.number} in sequence`, bar.loc));
    } else if (bar.number <= prevBarNum) {
      diagnostics.push(
        makeDiagnostic('E_UNBOUNDED_LOOP', `Bar numbers must be strictly increasing (bar ${bar.number} follows bar ${prevBarNum})`, bar.loc)
      );
    }
    barNumbers.add(bar.number);
    prevBarNum = bar.number;

    if (bar.kind === 'cadence') {
      cadenceCount += 1;
      if (cadenceCount > 1) {
        diagnostics.push(
          makeDiagnostic(
            'E_SYNTAX',
            `Sequence may contain at most 1 cadence bar (~soak >> land >> wake); duplicate at bar ${bar.number}`,
            bar.loc
          )
        );
      }
      if (barIdx !== expandedFlight.bars.length - 1) {
        diagnostics.push(
          makeDiagnostic('E_SYNTAX', `Cadence bar ${bar.number} (~soak >> land >> wake) must be the final bar in sequence`, bar.loc)
        );
      }
      if (bar.land) {
        if (bar.land.mode !== 'serial') {
          diagnostics.push(makeDiagnostic('E_SYNTAX', `Bar ${bar.number} land mode "${bar.land.mode}" invalid (expected "serial")`, bar.loc));
        }
        if (bar.land.packet !== 'diff' && bar.land.packet !== 'ast') {
          diagnostics.push(makeDiagnostic('E_SYNTAX', `Bar ${bar.number} land packet "${bar.land.packet}" invalid (expected "diff" or "ast")`, bar.loc));
        }
      }
      if (bar.soakRef) {
        diagnostics.push(
          makeDiagnostic('E_UNKNOWN_REF', `Bar ${bar.number} references unbound soak duration parameter "${bar.soakRef}"`, bar.loc)
        );
      }
      if (bar.wake) {
        if (bar.wake.distillRef) {
          diagnostics.push(
            makeDiagnostic('E_UNKNOWN_REF', `Bar ${bar.number} references unbound wake distill parameter "${bar.wake.distillRef}"`, bar.loc)
          );
        }
        if (bar.wake.subtract !== 'none' && bar.wake.subtract !== 'unused') {
          diagnostics.push(
            makeDiagnostic('E_SYNTAX', `Bar ${bar.number} wake subtract "${bar.wake.subtract}" invalid (expected "none" or "unused")`, bar.loc)
          );
        }
        if (bar.wake.distill !== null) {
          if (isEmptyOrDotPath(bar.wake.distill) || isUnsafeRepoPath(bar.wake.distill)) {
            diagnostics.push(
              makeDiagnostic(
                'E_LOCK_VIOLATION',
                `Bar ${bar.number} wake distill path "${bar.wake.distill}" is empty, bare ".", absolute, or escapes repository root`,
                bar.loc
              )
            );
          } else {
            const normDistill = normalizePosix(bar.wake.distill);
            const distillGlob = `${normDistill}/**`;
            for (const lockGlob of envelope.locks) {
              if (globsMayOverlap(normDistill, lockGlob) || globsMayOverlap(distillGlob, lockGlob)) {
                diagnostics.push(
                  makeDiagnostic(
                    'E_LOCK_VIOLATION',
                    `Bar ${bar.number} wake distill path "${bar.wake.distill}" overlaps locked path "${lockGlob}"`,
                    bar.loc
                  )
                );
              }
            }
          }
        }
      }
      resolvedBars.push({ ...bar, resolvedTargets: [] });
      continue;
    }

    if (bar.targets.length === 0) {
      diagnostics.push(makeDiagnostic('E_EMPTY_EXPANSION', `Bar ${bar.number} must target at least 1 lane or vote`, bar.loc));
    }

    let resolvedKind: 'freeze' | 'parallel' | 'vote' = bar.kind === 'single_or_vote' ? 'parallel' : bar.kind;
    const concreteTargets: string[] = [];
    for (const t of bar.targets) {
      if (bar.kind === 'freeze') {
        if (!laneMap.has(t)) {
          diagnostics.push(makeDiagnostic('E_UNKNOWN_REF', `Bar ${bar.number} freeze target "${t}" must be a single concrete lane`, bar.loc));
        } else {
          concreteTargets.push(t);
        }
      } else if (bar.kind === 'single_or_vote' && voteMap.has(t) && bar.targets.length === 1) {
        resolvedKind = 'vote';
        concreteTargets.push(t);
      } else {
        const gm = expandedFlight.groupMembers.get(t);
        if (gm !== undefined) {
          resolvedKind = 'parallel';
          concreteTargets.push(...gm.members);
        } else if (laneMap.has(t)) {
          resolvedKind = 'parallel';
          concreteTargets.push(t);
        } else if (voteMap.has(t)) {
          diagnostics.push(makeDiagnostic('E_UNKNOWN_REF', `Vote "${t}" cannot be mixed inside a parallel lane chord in bar ${bar.number}`, bar.loc));
        } else {
          diagnostics.push(makeDiagnostic('E_UNKNOWN_REF', `Bar ${bar.number} references unknown lane, group, or vote "${t}"`, bar.loc));
        }
      }
    }

    // Disallow window/under on vote bars, and window on freeze bars
    if (resolvedKind === 'vote') {
      if (bar.window !== null) {
        diagnostics.push(makeDiagnostic('E_SYNTAX', `Bar ${bar.number} vote cannot specify "window"`, bar.loc));
      }
      if (bar.pulse !== null) {
        diagnostics.push(makeDiagnostic('E_SYNTAX', `Bar ${bar.number} vote cannot specify "under <pulse>"`, bar.loc));
      }
    }
    if (resolvedKind === 'freeze' && bar.window !== null) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Bar ${bar.number} freeze cannot specify "window"`, bar.loc));
    }

    if (bar.pulse && !pulseMap.has(bar.pulse)) {
      diagnostics.push(makeDiagnostic('E_UNKNOWN_REF', `Bar ${bar.number} references unknown pulse "${bar.pulse}"`, bar.loc));
    }

    // Disjoint ownership & duplicate target check across concurrent lanes
    if (resolvedKind === 'parallel' && concreteTargets.length > 1) {
      const seenTargets = new Set<string>();
      for (const ct of concreteTargets) {
        if (seenTargets.has(ct)) {
          diagnostics.push(
            makeDiagnostic('E_DUPLICATE_DECL', `Bar ${bar.number} lists duplicate lane "${ct}" in parallel chord`, bar.loc)
          );
        }
        seenTargets.add(ct);
      }
      for (let i = 0; i < concreteTargets.length; i += 1) {
        const targetA = concreteTargets[i];
        const a = targetA !== undefined ? laneMap.get(targetA) : undefined;
        if (!a) continue;
        for (let j = i + 1; j < concreteTargets.length; j += 1) {
          const targetB = concreteTargets[j];
          const b = targetB !== undefined ? laneMap.get(targetB) : undefined;
          if (!b) continue;
          for (const oa of a.owns) {
            for (const ob of b.owns) {
              if (globsMayOverlap(oa, ob)) {
                diagnostics.push(
                  makeDiagnostic(
                    'E_OWNERSHIP_COLLISION',
                    `Bar ${bar.number} runs "${a.name}" (${oa}) concurrently with "${b.name}" (${ob}); overlapping mutable ownership is forbidden`,
                    bar.loc
                  )
                );
              }
            }
          }
        }
      }
    }

    // Tension ceiling check (concurrency <= envelope.tension)
    if (resolvedKind === 'parallel') {
      if (bar.window !== null && (!Number.isInteger(bar.window) || bar.window < 1)) {
        diagnostics.push(makeDiagnostic('E_UNBOUNDED_LOOP', `Bar ${bar.number} window must be an integer >= 1 (got ${bar.window})`, bar.loc));
      }
      const effectiveConcurrency = bar.window ?? concreteTargets.length;
      if (effectiveConcurrency > envelope.tension) {
        diagnostics.push(
          makeDiagnostic(
            'E_TENSION_EXCEEDED',
            `Bar ${bar.number} concurrency (${effectiveConcurrency}) exceeds envelope tension <= ${envelope.tension}; add "window <= ${envelope.tension}" or split bars`,
            bar.loc
          )
        );
      }
    }

    // Bounded volta / recovery handler checks (bar-kind scoped + duplicate detection)
    const seenEvents = new Set<HandlerEvent>();
    for (const h of bar.handlers) {
      if (seenEvents.has(h.event)) {
        diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Bar ${bar.number} has duplicate handler for event "${h.event}"`, h.loc));
      }
      seenEvents.add(h.event);

      const allowedActions = VALID_ACTIONS_BY_EVENT.get(h.event);
      if (!allowedActions) {
        diagnostics.push(makeDiagnostic('E_SYNTAX', `Bar ${bar.number} has unknown handler event "${h.event}"`, h.loc));
        continue;
      }
      if (resolvedKind === 'vote' && h.event !== 'clash') {
        diagnostics.push(makeDiagnostic('E_SYNTAX', `Bar ${bar.number} vote cannot handle event "${h.event}" (only "clash")`, h.loc));
      }
      if ((resolvedKind === 'freeze' || resolvedKind === 'parallel') && h.event === 'clash') {
        diagnostics.push(makeDiagnostic('E_SYNTAX', `Bar ${bar.number} ${resolvedKind} bar cannot handle event "clash" (only on vote bars)`, h.loc));
      }
      if (!allowedActions.has(h.action)) {
        diagnostics.push(makeDiagnostic('E_SYNTAX', `Bar ${bar.number} action "${h.action}" is not valid for event "${h.event}"`, h.loc));
      }

      if (h.action === 'reset') {
        if (!expandedFlight.bars.some((b) => b.number === h.targetBar)) {
          diagnostics.push(makeDiagnostic('E_UNKNOWN_REF', `Bar ${bar.number} handler references nonexistent bar ${h.targetBar}`, h.loc));
        } else if (h.targetBar !== bar.number) {
          diagnostics.push(
            makeDiagnostic('E_UNBOUNDED_LOOP', `Bar ${bar.number} "reset bar ${h.targetBar}" must reset the current bar (${bar.number})`, h.loc)
          );
        }
        if (h.max === null || !Number.isInteger(h.max) || h.max < 1) {
          diagnostics.push(
            makeDiagnostic('E_UNBOUNDED_LOOP', `Bar ${bar.number} handler "on ${h.event} -> reset bar ${h.targetBar}" requires a finite integer "max >= 1"`, h.loc)
          );
        }
      } else if (h.action === 'back') {
        if (!expandedFlight.bars.some((b) => b.number === h.targetBar)) {
          diagnostics.push(makeDiagnostic('E_UNKNOWN_REF', `Bar ${bar.number} handler references nonexistent bar ${h.targetBar}`, h.loc));
        } else if (h.targetBar === null || h.targetBar >= bar.number) {
          diagnostics.push(
            makeDiagnostic('E_UNBOUNDED_LOOP', `Bar ${bar.number} "back bar ${h.targetBar}" must jump to an earlier bar (< ${bar.number})`, h.loc)
          );
        }
        if (h.max === null || !Number.isInteger(h.max) || h.max < 1) {
          diagnostics.push(
            makeDiagnostic('E_UNBOUNDED_LOOP', `Bar ${bar.number} handler "on ${h.event} -> back bar ${h.targetBar}" requires a finite integer "max >= 1"`, h.loc)
          );
        }
      } else if (h.action === 'split') {
        if (h.splitLoc === null || !Number.isInteger(h.splitLoc) || h.splitLoc < 1 || h.splitLoc > envelope.measureLoc) {
          diagnostics.push(
            makeDiagnostic('E_ENVELOPE_WEAKENED', `Bar ${bar.number} "split <= ${h.splitLoc}" must be an integer within [1, ${envelope.measureLoc}]`, h.loc)
          );
        }
        if (h.max === null || !Number.isInteger(h.max) || h.max < 1) {
          diagnostics.push(
            makeDiagnostic('E_UNBOUNDED_LOOP', `Bar ${bar.number} "on ${h.event} -> split" requires a finite integer "max >= 1"`, h.loc)
          );
        }
      } else if (h.event === 'limit' && (h.limit === null || !Number.isInteger(h.limit) || h.limit < 1)) {
        diagnostics.push(makeDiagnostic('E_UNBOUNDED_LOOP', `Bar ${bar.number} "on limit(...)" requires a finite integer limit >= 1`, h.loc));
      }
    }

    resolvedBars.push({
      kind: resolvedKind,
      number: bar.number,
      targets: bar.targets,
      resolvedTargets: concreteTargets,
      loc: bar.loc,
      window: bar.window,
      pulse: bar.pulse,
      handlers: bar.handlers,
    });
  }

  // 7. Mandatory dissimilar vote bar after mutating lane bars and before landing
  const lastMutatingIdx = resolvedBars.reduce(
    (acc, b, i) => (b.kind === 'freeze' || b.kind === 'parallel' ? i : acc),
    -1
  );
  const landIdx = resolvedBars.findIndex((b) => b.kind === 'cadence' && b.land);
  if (dest && landIdx < 0) {
    diagnostics.push(
      makeDiagnostic(
        'E_SYNTAX',
        `Destination "${dest.name}" requires a final cadence bar with ">> land(serial, ...)" to complete arrival`,
        dest.loc
      )
    );
  }
  if (lastMutatingIdx >= 0 && envelope.minVoteChannels >= 1) {
    const endBound = landIdx >= 0 ? landIdx : resolvedBars.length;
    const hasVoteAfterMutations = resolvedBars
      .slice(lastMutatingIdx + 1, endBound)
      .some((b) => b.kind === 'vote');
    if (!hasVoteAfterMutations) {
      const lastMutBar = resolvedBars[lastMutatingIdx];
      const landBar = landIdx >= 0 ? resolvedBars[landIdx] : undefined;
      diagnostics.push(
        makeDiagnostic(
          'E_SINGLE_SENSOR',
          `Sequence must include a dissimilar vote bar after bar ${lastMutBar?.number ?? '?'}${landBar ? ` and before landing at bar ${landBar.number}` : ''}`,
          expandedFlight.loc
        )
      );
    }
  }

  return {
    ok: diagnostics.length === 0,
    diagnostics,
    envelope,
    resolvedBars,
  };
}

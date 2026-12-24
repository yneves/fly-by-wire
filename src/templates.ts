import { FbwError } from './errors.ts';
import { globsMayOverlap, normalizePosix } from './globs.ts';
import type {
  ActionBarAst,
  AutoWavesSpecAst,
  BarAst,
  CadenceBarAst,
  FlightAst,
  HandlerAst,
  MapAst,
  MapBeaconAst,
  MapInstantiationAst,
  MapTemplateAst,
  MapZoneAst,
  ProcedureArgValue,
  ProcedureAst,
  ProgramAst,
  PulseAst,
  SequenceEntryAst,
  SourceLoc,
  VoteAst,
  WavesBarAst,
} from './types.ts';

export interface ExpandTemplatesOptions {
  readonly maps?: readonly MapAst[];
  readonly authoritativeMap?: boolean;
  readonly procedures?: readonly ProcedureAst[];
  readonly pulses?: readonly PulseAst[];
  readonly votes?: readonly VoteAst[];
  readonly maxTension?: number;
}

function getOwn<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Converts a qualified import identifier (e.g. "gates.fast") into a safe IR
 * identifier matching /^[A-Za-z_][A-Za-z0-9_-]*$/. Plain names pass through unchanged.
 */
export function sanitizeQualifiedName(name: string): string {
  return name.includes('.') ? name.replaceAll('.', '__') : name;
}

/**
 * Instantiates all `map <name> from <template>(...)` declarations into standard
 * MapAst values. Strictly non-recursive and purely declarative.
 */
export function instantiateMaps(program: Pick<ProgramAst, 'maps' | 'mapTemplates' | 'mapInstantiations'>): MapAst[] {
  const templates = new Map<string, MapTemplateAst>();
  for (const t of program.mapTemplates) {
    templates.set(t.name, t);
  }

  const out: MapAst[] = [...program.maps];
  const seenNames = new Set(out.map((m) => m.name));

  for (const inst of program.mapInstantiations) {
    if (seenNames.has(inst.name)) {
      throw new FbwError('E_DUPLICATE_DECL', `Duplicate map "${inst.name}"`, inst.loc);
    }
    const instantiated = instantiateSingleMap(inst, templates);
    seenNames.add(instantiated.name);
    out.push(instantiated);
  }

  return out;
}

function instantiateSingleMap(inst: MapInstantiationAst, templates: ReadonlyMap<string, MapTemplateAst>): MapAst {
  const tmpl = templates.get(inst.templateName);
  if (!tmpl) {
    throw new FbwError(
      'E_UNKNOWN_REF',
      `Map "${inst.name}" references unknown map_template "${inst.templateName}"`,
      inst.loc
    );
  }

  const paramSet = new Set(tmpl.params);
  for (const argKey of Object.keys(inst.args)) {
    if (!paramSet.has(argKey)) {
      throw new FbwError(
        'E_TEMPLATE_ERROR',
        `Unknown argument "${argKey}" for map_template "${tmpl.name}" (expected: ${tmpl.params.join(', ') || 'none'})`,
        inst.loc
      );
    }
  }
  for (const p of tmpl.params) {
    const val = getOwn(inst.args, p);
    if (!val) {
      throw new FbwError(
        'E_TEMPLATE_ERROR',
        `Missing required argument "${p}" for map_template "${tmpl.name}"`,
        inst.loc
      );
    }
    if (val.length === 0) {
      throw new FbwError(
        'E_TEMPLATE_ERROR',
        `Argument "${p}" for map_template "${tmpl.name}" cannot be empty`,
        inst.loc
      );
    }
  }

  const zones: MapZoneAst[] = [];
  const seenZones = new Set<string>();
  for (const tz of tmpl.zones) {
    const resolvedGlobs: string[] = [];
    for (const ref of tz.globs) {
      if (ref.kind === 'literal') {
        resolvedGlobs.push(ref.value);
      } else {
        const bound = getOwn(inst.args, ref.value);
        if (!bound) {
          throw new FbwError(
            'E_UNKNOWN_REF',
            `Zone "${tz.name}" in map_template "${tmpl.name}" references unbound parameter "${ref.value}"`,
            ref.loc
          );
        }
        resolvedGlobs.push(...bound);
      }
    }
    seenZones.add(tz.name);
    zones.push({
      name: tz.name,
      globs: resolvedGlobs,
      tier: tz.tier,
      depends: [...tz.depends],
      restricted: tz.restricted,
      loc: inst.loc,
    });
  }

  for (const ez of inst.extraZones) {
    if (seenZones.has(ez.name)) {
      throw new FbwError('E_DUPLICATE_DECL', `Duplicate zone "${ez.name}" in map "${inst.name}"`, ez.loc);
    }
    seenZones.add(ez.name);
    zones.push(ez);
  }

  const beacons: MapBeaconAst[] = [...tmpl.beacons];
  const seenBeacons = new Set(beacons.map((b) => b.name));
  for (const eb of inst.extraBeacons) {
    if (seenBeacons.has(eb.name)) {
      throw new FbwError('E_DUPLICATE_DECL', `Duplicate beacon "${eb.name}" in map "${inst.name}"`, eb.loc);
    }
    seenBeacons.add(eb.name);
    beacons.push(eb);
  }

  return {
    kind: 'map',
    name: inst.name,
    loc: inst.loc,
    zones,
    beacons,
  };
}

/**
 * Expands `sequence from proc(...)`, `waves auto_waves(...)`, auto-numbered
 * `bar:` entries, symbolic `reset bar` / `back prev` handlers, and imported
 * top-level `pulse`/`vote` references into a standard concrete FlightAst.
 */
export function expandTemplatesAndWaves(flight: FlightAst, opts: ExpandTemplatesOptions = {}): FlightAst {
  const isAuthMap = Boolean(opts.authoritativeMap);
  const mapsByName = new Map<string, MapAst>();
  for (const m of opts.maps ?? []) {
    mapsByName.set(m.name, m);
  }
  if (isAuthMap) {
    for (const m of opts.maps ?? []) {
      const san = sanitizeQualifiedName(m.name);
      if (san !== m.name && !mapsByName.has(san)) mapsByName.set(san, m);
    }
  }

  const procByName = new Map<string, ProcedureAst>();
  for (const p of opts.procedures ?? []) procByName.set(p.name, p);

  const importedPulses = new Map<string, PulseAst>();
  for (const p of opts.pulses ?? []) importedPulses.set(p.name, p);

  const importedVotes = new Map<string, VoteAst>();
  for (const v of opts.votes ?? []) importedVotes.set(v.name, v);

  // 1. Obtain raw sequence entries (either from `sequence from proc(...)` or inline `sequence { ... }`)
  // and track lexical bindings captured on any invoked imported procedure (hygienic closure).
  const lexicalPulsesByRef = new Map<string, PulseAst>();
  const lexicalVotesByRef = new Map<string, VoteAst>();
  const lexicalMapsByName = new Map<string, MapAst>();

  let rawEntries: SequenceEntryAst[];
  if (flight.sequenceFrom) {
    const expanded = expandProcedureCall(
      flight.sequenceFrom.name,
      flight.sequenceFrom.args,
      flight.sequenceFrom.loc,
      procByName,
      Boolean(opts.authoritativeMap)
    );
    rawEntries = expanded.entries;
    for (const [k, v] of expanded.lexicalPulses) lexicalPulsesByRef.set(k, v);
    for (const [k, v] of expanded.lexicalVotes) lexicalVotesByRef.set(k, v);
    for (const [k, v] of expanded.lexicalMaps) lexicalMapsByName.set(k, v);
  } else if (flight.sequenceEntries && flight.sequenceEntries.length > 0) {
    rawEntries = [...flight.sequenceEntries];
  } else {
    rawEntries = [...flight.bars];
  }

  // Merge procedure lexical maps ahead of caller maps ONLY for non-authoritative runs when referenced
  const effectiveMapsByName = new Map<string, MapAst>(mapsByName);
  for (const [k, v] of lexicalMapsByName) {
    effectiveMapsByName.set(k, v);
  }

  // Collect lanes explicitly referenced by non-waves bars so auto_waves excludes them by default
  const explicitlyScheduledLanes = new Set<string>();
  const staticLaneNames = new Set(flight.lanes.map((l) => l.name));
  const laneGroupNames = new Set(flight.laneGroups.map((g) => g.name));
  for (const entry of rawEntries) {
    if (entry.kind !== 'waves' && entry.kind !== 'cadence') {
      for (const t of entry.targets) {
        if (staticLaneNames.has(t)) explicitlyScheduledLanes.add(t);
      }
    }
  }

  const maxTension = opts.maxTension ?? flight.envelopeOverrides?.tension ?? 3;

  // 2. Expand `waves` entries into concrete ActionBarAst[] via Kahn layering on MapAst
  const expandedBars: BarAst[] = [];
  for (const entry of rawEntries) {
    if (entry.kind === 'waves') {
      const waveBars = synthesizeWavesBar(entry, flight, effectiveMapsByName, explicitlyScheduledLanes, maxTension, isAuthMap);
      expandedBars.push(...waveBars);
    } else {
      expandedBars.push(entry);
    }
  }

  // 3. Assign concrete sequential bar numbers and resolve symbolic handler targets
  const numberedBars: BarAst[] = [];
  let nextBarNum = 1;
  for (const bar of expandedBars) {
    const concreteNum = bar.autoNumber ? nextBarNum : bar.number;
    nextBarNum = Math.max(nextBarNum, concreteNum) + 1;
    numberedBars.push({ ...bar, number: concreteNum, autoNumber: false });
  }

  const resolvedBars: BarAst[] = numberedBars.map((bar, idx) => {
    const prevBar = idx > 0 ? numberedBars[idx - 1] : undefined;
    const handlers: HandlerAst[] = bar.handlers.map((h) => {
      if (h.targetRef === 'current') {
        return { ...h, targetBar: bar.number, targetRef: null };
      }
      if (h.targetRef === 'prev') {
        if (!prevBar) {
          throw new FbwError(
            'E_TEMPLATE_ERROR',
            `Handler "${h.action} prev" on bar ${bar.number} has no preceding bar`,
            h.loc
          );
        }
        return { ...h, targetBar: prevBar.number, targetRef: null };
      }
      return h;
    });
    if (bar.kind === 'cadence') {
      return { ...bar, handlers };
    }
    return { ...bar, handlers };
  });

  // 4. Pull referenced top-level/imported pulses and votes into the flight, sanitizing qualified names
  const pulses: PulseAst[] = [...flight.pulses];
  const localPulseNames = new Set(pulses.map((p) => p.name));
  const pulseNames = new Set(localPulseNames);
  const votes: VoteAst[] = [...flight.votes];
  const localVoteNames = new Set(votes.map((v) => v.name));
  const voteNames = new Set(localVoteNames);

  const pulseRemap = new Map<string, string>();
  const voteRemap = new Map<string, string>();

  // Unified flight-wide namespace across local declarations AND every non-lexical
  // bar pulse/target reference (declared or undeclared) so hygienic lexical
  // alpha-renaming can NEVER collide with or silently capture caller references.
  const occupiedNames = new Set<string>([
    ...localPulseNames,
    ...localVoteNames,
    ...staticLaneNames,
    ...laneGroupNames,
  ]);
  for (const bar of resolvedBars) {
    if (bar.kind === 'cadence') continue;
    if (bar.pulse !== null && !lexicalPulsesByRef.has(bar.pulse)) {
      occupiedNames.add(bar.pulse);
      occupiedNames.add(sanitizeQualifiedName(bar.pulse));
    }
    for (const target of bar.targets) {
      if (!lexicalVotesByRef.has(target)) {
        occupiedNames.add(target);
        occupiedNames.add(sanitizeQualifiedName(target));
      }
    }
  }

  const allocateUniqueName = (base: string, existing: ReadonlySet<string>): string => {
    const safeBase = sanitizeQualifiedName(base);
    if (!existing.has(safeBase)) return safeBase;
    let idx = 1;
    while (existing.has(`${safeBase}__lex${idx}`)) idx += 1;
    return `${safeBase}__lex${idx}`;
  };

  const pullPulse = (refName: string | null, loc: SourceLoc): string | null => {
    if (refName === null) return null;
    const mapped = pulseRemap.get(refName);
    if (mapped) return mapped;
    // Hygienic procedure lexical binding takes precedence over caller-scope pulse of the same name
    const lexFound = lexicalPulsesByRef.get(refName);
    if (lexFound) {
      const safeName = allocateUniqueName(lexFound.name, occupiedNames);
      pulses.push(safeName === lexFound.name ? lexFound : { ...lexFound, name: safeName });
      pulseNames.add(safeName);
      occupiedNames.add(safeName);
      pulseRemap.set(refName, safeName);
      return safeName;
    }
    if (localPulseNames.has(refName)) return refName;
    const found = importedPulses.get(refName);
    if (!found) {
      throw new FbwError(
        'E_UNKNOWN_REF',
        `Bar references unknown pulse "${refName}" in flight "${flight.name}"`,
        loc
      );
    }
    const safeName = sanitizeQualifiedName(found.name);
    if (pulseNames.has(safeName)) {
      throw new FbwError(
        'E_DUPLICATE_DECL',
        `Imported pulse "${refName}" collides with existing pulse "${safeName}" in flight "${flight.name}"`,
        found.loc
      );
    }
    pulses.push(safeName === found.name ? found : { ...found, name: safeName });
    pulseNames.add(safeName);
    occupiedNames.add(safeName);
    pulseRemap.set(refName, safeName);
    return safeName;
  };

  const pullVote = (refName: string, loc: SourceLoc): string => {
    const mapped = voteRemap.get(refName);
    if (mapped) return mapped;
    // Hygienic procedure lexical vote takes precedence over caller-scope vote or lane hijacking
    const lexFound = lexicalVotesByRef.get(refName);
    if (lexFound) {
      const safeName = allocateUniqueName(lexFound.name, occupiedNames);
      votes.push(safeName === lexFound.name ? lexFound : { ...lexFound, name: safeName });
      voteNames.add(safeName);
      occupiedNames.add(safeName);
      voteRemap.set(refName, safeName);
      return safeName;
    }
    // Never pull an imported vote if a local lane or laneGroup has the same name
    if (staticLaneNames.has(refName) || laneGroupNames.has(refName)) return refName;
    if (localVoteNames.has(refName)) return refName;
    const found = importedVotes.get(refName);
    if (!found) {
      throw new FbwError(
        'E_UNKNOWN_REF',
        `Bar references unknown lane, group, or vote "${refName}" in flight "${flight.name}"`,
        loc
      );
    }
    const safeName = sanitizeQualifiedName(found.name);
    if (voteNames.has(safeName)) {
      throw new FbwError(
        'E_DUPLICATE_DECL',
        `Imported vote "${refName}" collides with existing vote "${safeName}" in flight "${flight.name}"`,
        found.loc
      );
    }
    votes.push(safeName === found.name ? found : { ...found, name: safeName });
    voteNames.add(safeName);
    occupiedNames.add(safeName);
    voteRemap.set(refName, safeName);
    return safeName;
  };

  const finalBars: BarAst[] = resolvedBars.map((bar) => {
    if (bar.kind === 'cadence') {
      if (bar.soakRef) {
        throw new FbwError(
          'E_UNKNOWN_REF',
          `Bar ${bar.number} references unbound soak duration parameter "${bar.soakRef}" outside a procedure`,
          bar.loc
        );
      }
      if (bar.wake?.distillRef) {
        throw new FbwError(
          'E_UNKNOWN_REF',
          `Bar ${bar.number} references unbound wake distill parameter "${bar.wake.distillRef}" outside a procedure`,
          bar.loc
        );
      }
      return bar;
    }
    const nextPulse = pullPulse(bar.pulse, bar.loc);
    const nextTargets =
      bar.kind === 'single_or_vote' && bar.targets.length === 1 && bar.targets[0] !== undefined
        ? [pullVote(bar.targets[0], bar.loc)]
        : bar.targets;
    return {
      ...bar,
      pulse: nextPulse,
      targets: nextTargets,
    };
  });

  const nextDestination = flight.destination
    ? { ...flight.destination, mapName: sanitizeQualifiedName(flight.destination.mapName) }
    : null;
  const nextBaseEnvelope = flight.baseEnvelope ? sanitizeQualifiedName(flight.baseEnvelope) : null;

  return {
    ...flight,
    baseEnvelope: nextBaseEnvelope,
    destination: nextDestination,
    pulses,
    votes,
    bars: finalBars,
    sequenceEntries: finalBars,
    sequenceFrom: null,
  };
}

interface ExpandedProcedureResult {
  readonly entries: SequenceEntryAst[];
  readonly lexicalPulses: Map<string, PulseAst>;
  readonly lexicalVotes: Map<string, VoteAst>;
  readonly lexicalMaps: Map<string, MapAst>;
}

function expandProcedureCall(
  procName: string,
  args: Readonly<Record<string, ProcedureArgValue>>,
  callLoc: SourceLoc,
  procByName: ReadonlyMap<string, ProcedureAst>,
  authoritativeMap: boolean
): ExpandedProcedureResult {
  const proc = procByName.get(procName);
  if (!proc) {
    throw new FbwError('E_UNKNOWN_REF', `Unknown procedure "${procName}"`, callLoc);
  }

  const paramSet = new Set(proc.params);
  for (const key of Object.keys(args)) {
    if (!paramSet.has(key)) {
      throw new FbwError(
        'E_TEMPLATE_ERROR',
        `Unknown argument "${key}" for procedure "${proc.name}" (expected: ${proc.params.join(', ') || 'none'})`,
        callLoc
      );
    }
  }
  for (const p of proc.params) {
    if (!Object.hasOwn(args, p)) {
      throw new FbwError('E_TEMPLATE_ERROR', `Missing required argument "${p}" for procedure "${proc.name}"`, callLoc);
    }
  }

  // Index defining module's lexical declarations for free (non-parameter) references inside proc.body
  const procLexPulses = new Map<string, PulseAst>();
  const procLexVotes = new Map<string, VoteAst>();
  const procLexMaps = new Map<string, MapAst>();
  for (const lp of proc.lexicalScope?.pulses ?? []) procLexPulses.set(lp.name, lp);
  for (const lv of proc.lexicalScope?.votes ?? []) procLexVotes.set(lv.name, lv);
  for (const lm of proc.lexicalScope?.maps ?? []) procLexMaps.set(lm.name, lm);

  const lexicalPulses = new Map<string, PulseAst>();
  const lexicalVotes = new Map<string, VoteAst>();
  const lexicalMaps = new Map<string, MapAst>();
  // NUL-prefixed sentinel cannot be produced by the .fbw lexer (unforgeable internal key)
  const lexTag = `\0lex:${proc.name}:`;

  const resolveFreePulse = (rawPulse: string | null, loc: SourceLoc): string | null => {
    if (rawPulse === null) return null;
    if (Object.hasOwn(args, rawPulse)) return bindIdent(rawPulse, loc);
    const lex = procLexPulses.get(rawPulse);
    if (lex) {
      const key = `${lexTag}pulse_${rawPulse}`;
      lexicalPulses.set(key, lex);
      return key;
    }
    return rawPulse;
  };

  const resolveFreeMap = (rawMap: string | null, loc: SourceLoc): string | null => {
    if (rawMap === null) return null;
    if (Object.hasOwn(args, rawMap)) return bindIdent(rawMap, loc);
    if (authoritativeMap) return rawMap;
    const lex = procLexMaps.get(rawMap);
    if (lex) {
      const key = `${lexTag}map_${rawMap}`;
      lexicalMaps.set(key, lex);
      return key;
    }
    return rawMap;
  };

  const bindIdent = (name: string, loc: SourceLoc): string => {
    const arg = getOwn(args, name);
    if (!arg) return name;
    if (arg.kind !== 'ident') {
      throw new FbwError(
        'E_TEMPLATE_ERROR',
        `Procedure "${proc.name}" expected an identifier for parameter "${name}", got ${arg.kind}`,
        loc
      );
    }
    return arg.value;
  };

  const bindTargets = (targets: readonly string[], loc: SourceLoc): string[] => {
    const result: string[] = [];
    for (const t of targets) {
      const arg = getOwn(args, t);
      if (!arg) {
        result.push(t);
      } else if (arg.kind === 'ident') {
        result.push(arg.value);
      } else if (arg.kind === 'ident_list') {
        result.push(...arg.values);
      } else {
        throw new FbwError(
          'E_TEMPLATE_ERROR',
          `Procedure "${proc.name}" expected identifier or list for target parameter "${t}", got ${arg.kind}`,
          loc
        );
      }
    }
    return result;
  };

  const out: SequenceEntryAst[] = [];
  for (const entry of proc.body) {
    if (entry.kind === 'waves') {
      let source: AutoWavesSpecAst;
      if (entry.source.kind === 'auto_waves') {
        const s = entry.source;
        source = {
          ...s,
          mapName: resolveFreeMap(s.mapName, s.loc),
          lanes: s.lanes ? bindTargets(s.lanes, s.loc) : null,
          exclude: bindTargets(s.exclude, s.loc),
        };
      } else {
        const arg = getOwn(args, entry.source.value);
        if (!arg) {
          throw new FbwError(
            'E_UNKNOWN_REF',
            `Procedure "${proc.name}" references unbound waves parameter "${entry.source.value}"`,
            entry.source.loc
          );
        }
        if (arg.kind === 'auto_waves') {
          source = arg.spec;
        } else if (arg.kind === 'ident_list') {
          source = {
            kind: 'auto_waves',
            mapName: null,
            lanes: arg.values,
            exclude: [],
            window: null,
            mode: 'parallel',
            loc: arg.loc,
          };
        } else {
          throw new FbwError(
            'E_TEMPLATE_ERROR',
            `Procedure "${proc.name}" expected auto_waves(...) or lane list for parameter "${entry.source.value}", got ${arg.kind}`,
            entry.source.loc
          );
        }
      }
      out.push({
        ...entry,
        source,
        pulse: resolveFreePulse(entry.pulse, entry.loc),
      });
      continue;
    }

    if (entry.kind === 'cadence') {
      let soakMs = entry.soakMs;
      let soakRaw = entry.soakRaw;
      if (entry.soakRef) {
        const arg = getOwn(args, entry.soakRef);
        if (!arg) {
          throw new FbwError(
            'E_UNKNOWN_REF',
            `Procedure "${proc.name}" references unbound soak parameter "${entry.soakRef}"`,
            entry.loc
          );
        }
        if (arg.kind !== 'duration') {
          throw new FbwError(
            'E_TEMPLATE_ERROR',
            `Procedure "${proc.name}" expected duration for soak parameter "${entry.soakRef}", got ${arg.kind}`,
            entry.loc
          );
        }
        soakMs = arg.value.ms;
        soakRaw = arg.value.raw;
      }

      let wake = entry.wake;
      if (wake?.distillRef) {
        const arg = getOwn(args, wake.distillRef);
        if (!arg) {
          throw new FbwError(
            'E_UNKNOWN_REF',
            `Procedure "${proc.name}" references unbound distill parameter "${wake.distillRef}"`,
            entry.loc
          );
        }
        if (arg.kind !== 'string') {
          throw new FbwError(
            'E_TEMPLATE_ERROR',
            `Procedure "${proc.name}" expected string for distill parameter "${wake.distillRef}", got ${arg.kind}`,
            entry.loc
          );
        }
        wake = { subtract: wake.subtract, distill: arg.value, distillRef: null };
      }

      const cadenceBar: CadenceBarAst = {
        ...entry,
        soakMs,
        soakRaw,
        soakRef: null,
        wake,
      };
      out.push(cadenceBar);
      continue;
    }

    const rawFirst = entry.targets[0];
    const isFreeSingleVote =
      entry.kind === 'single_or_vote' &&
      entry.targets.length === 1 &&
      rawFirst !== undefined &&
      !Object.hasOwn(args, rawFirst) &&
      procLexVotes.has(rawFirst);

    let targets: string[];
    if (isFreeSingleVote && rawFirst !== undefined) {
      const lexVote = procLexVotes.get(rawFirst);
      if (lexVote) {
        const key = `${lexTag}vote_${rawFirst}`;
        lexicalVotes.set(key, lexVote);
        targets = [key];
      } else {
        targets = bindTargets(entry.targets, entry.loc);
      }
    } else {
      targets = bindTargets(entry.targets, entry.loc);
    }

    if (targets.length === 0) {
      throw new FbwError(
        'E_EMPTY_EXPANSION',
        `Bar in procedure "${proc.name}" resolved to 0 targets`,
        entry.loc
      );
    }
    const pulse = resolveFreePulse(entry.pulse, entry.loc);
    if (entry.kind === 'freeze') {
      if (targets.length !== 1) {
        throw new FbwError(
          'E_TEMPLATE_ERROR',
          `Freeze bar in procedure "${proc.name}" requires exactly 1 lane target (got ${targets.length})`,
          entry.loc
        );
      }
      out.push({ ...entry, targets, pulse });
    } else if (entry.kind === 'single_or_vote' && targets.length > 1) {
      out.push({
        kind: 'parallel',
        number: entry.number,
        autoNumber: Boolean(entry.autoNumber),
        targets,
        loc: entry.loc,
        window: entry.window,
        pulse,
        handlers: entry.handlers,
      });
    } else {
      out.push({ ...entry, targets, pulse });
    }
  }
  return { entries: out, lexicalPulses, lexicalVotes, lexicalMaps };
}

function synthesizeWavesBar(
  wavesBar: WavesBarAst,
  flight: FlightAst,
  mapsByName: ReadonlyMap<string, MapAst>,
  explicitlyScheduledLanes: ReadonlySet<string>,
  maxTension: number,
  authoritativeMap: boolean
): ActionBarAst[] {
  if (wavesBar.source.kind !== 'auto_waves') {
    throw new FbwError(
      'E_TEMPLATE_ERROR',
      `Unbound waves reference "${wavesBar.source.value}" outside a procedure`,
      wavesBar.source.loc
    );
  }
  const spec = wavesBar.source;
  const mapName = spec.mapName ?? flight.destination?.mapName ?? null;
  if (!mapName) {
    throw new FbwError(
      'E_TEMPLATE_ERROR',
      'auto_waves() requires either "from: <map>" or a flight destination bound to a map',
      spec.loc
    );
  }
  const mapAst =
    mapsByName.get(mapName) ??
    (authoritativeMap ? mapsByName.get(sanitizeQualifiedName(mapName)) : undefined);
  if (!mapAst) {
    throw new FbwError('E_UNKNOWN_REF', `auto_waves() references unknown map "${mapName}"`, spec.loc);
  }

  // Validate zone graph acyclicity & build transitive zone dependency closure
  const zoneByName = new Map<string, MapZoneAst>();
  for (const z of mapAst.zones) zoneByName.set(z.name, z);

  for (const z of mapAst.zones) {
    for (const dep of z.depends) {
      if (!zoneByName.has(dep)) {
        throw new FbwError('E_UNKNOWN_REF', `Map "${mapAst.name}" zone "${z.name}" depends on unknown zone "${dep}"`, z.loc);
      }
    }
  }

  const zoneDepsClosure = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function dfsZone(zName: string): Set<string> {
    const cached = zoneDepsClosure.get(zName);
    if (cached) return cached;
    if (visiting.has(zName)) {
      throw new FbwError('E_MAP_CYCLE', `Circular zone dependency involving "${zName}" in map "${mapAst?.name ?? mapName}"`, spec.loc);
    }
    visiting.add(zName);
    const deps = new Set<string>();
    const z = zoneByName.get(zName);
    for (const d of z?.depends ?? []) {
      deps.add(d);
      for (const td of dfsZone(d)) deps.add(td);
    }
    visiting.delete(zName);
    visited.add(zName);
    zoneDepsClosure.set(zName, deps);
    return deps;
  }

  for (const z of mapAst.zones) {
    if (!visited.has(z.name)) dfsZone(z.name);
  }

  // Determine candidate lanes in original declaration order (rejecting duplicate static lane names early)
  const laneByName = new Map<string, { readonly lane: (typeof flight.lanes)[number]; readonly idx: number }>();
  for (let idx = 0; idx < flight.lanes.length; idx += 1) {
    const lane = flight.lanes[idx];
    if (!lane) continue;
    if (laneByName.has(lane.name)) {
      throw new FbwError('E_DUPLICATE_DECL', `Duplicate lane declaration "${lane.name}"`, lane.loc);
    }
    laneByName.set(lane.name, { lane, idx });
  }
  const excludeSet = new Set(spec.exclude);
  for (const ex of excludeSet) {
    if (!laneByName.has(ex)) {
      throw new FbwError('E_UNKNOWN_REF', `auto_waves() exclude references unknown lane "${ex}"`, spec.loc);
    }
  }

  let candidateNames: string[];
  if (spec.lanes !== null) {
    const seenSpecified = new Set<string>();
    for (const ln of spec.lanes) {
      if (!laneByName.has(ln)) {
        throw new FbwError('E_UNKNOWN_REF', `auto_waves() lanes references unknown lane "${ln}"`, spec.loc);
      }
      if (seenSpecified.has(ln)) {
        throw new FbwError('E_DUPLICATE_DECL', `auto_waves() lanes lists duplicate lane "${ln}"`, spec.loc);
      }
      seenSpecified.add(ln);
    }
    candidateNames = spec.lanes.filter((ln) => !excludeSet.has(ln));
  } else {
    candidateNames = flight.lanes
      .map((l) => l.name)
      .filter((ln) => !excludeSet.has(ln) && !explicitlyScheduledLanes.has(ln));
  }

  if (candidateNames.length === 0) {
    throw new FbwError('E_EMPTY_EXPANSION', 'auto_waves() resolved 0 candidate lanes to schedule', spec.loc);
  }

  // Map each candidate lane's owned globs to map zones
  const laneZones = new Map<string, Set<string>>();
  for (const ln of candidateNames) {
    const entry = laneByName.get(ln);
    if (!entry) continue;
    const zSet = new Set<string>();
    for (const ref of entry.lane.owns) {
      if (ref.kind !== 'literal') {
        throw new FbwError(
          'E_TEMPLATE_ERROR',
          `auto_waves() lane "${ln}" uses non-literal owns ref "${ref.value}"; use concrete globs for DAG scheduling`,
          ref.loc
        );
      }
      const normOwned = normalizePosix(ref.value);
      let matchedAny = false;
      for (const z of mapAst.zones) {
        if (z.globs.some((zg) => globsMayOverlap(normOwned, normalizePosix(zg)))) {
          zSet.add(z.name);
          matchedAny = true;
        }
      }
      if (!matchedAny) {
        throw new FbwError(
          'E_TEMPLATE_ERROR',
          `auto_waves(): lane "${ln}" owns "${normOwned}" which does not match any zone in map "${mapAst.name}"`,
          ref.loc
        );
      }
    }
    laneZones.set(ln, zSet);
  }

  // Build lane-to-lane dependency DAG from transitive zone dependencies
  const depsOf = new Map<string, Set<string>>();
  const dependentsOf = new Map<string, Set<string>>();
  for (const ln of candidateNames) {
    depsOf.set(ln, new Set());
    dependentsOf.set(ln, new Set());
  }

  for (const cur of candidateNames) {
    const curZones = laneZones.get(cur) ?? new Set<string>();
    for (const other of candidateNames) {
      if (cur === other) continue;
      const otherZones = laneZones.get(other) ?? new Set<string>();
      let curDependsOnOther = false;
      for (const cz of curZones) {
        const trans = zoneDepsClosure.get(cz);
        if (!trans) continue;
        for (const oz of otherZones) {
          if (trans.has(oz)) {
            curDependsOnOther = true;
            break;
          }
        }
        if (curDependsOnOther) break;
      }
      if (curDependsOnOther) {
        depsOf.get(cur)?.add(other);
        dependentsOf.get(other)?.add(cur);
      }
    }
  }

  // Check for mutual lane cycle before Kahn layering
  for (const a of candidateNames) {
    for (const b of depsOf.get(a) ?? []) {
      if (depsOf.get(b)?.has(a)) {
        throw new FbwError(
          'E_MAP_CYCLE',
          `auto_waves(): lanes "${a}" and "${b}" have a cyclic dependency across map "${mapAst.name}" zones`,
          spec.loc
        );
      }
    }
  }

  // Deterministic Kahn topological layering
  const inDegree = new Map<string, number>();
  for (const ln of candidateNames) {
    inDegree.set(ln, depsOf.get(ln)?.size ?? 0);
  }

  const orderIndex = (ln: string): number => laneByName.get(ln)?.idx ?? 0;
  let frontier = candidateNames.filter((ln) => (inDegree.get(ln) ?? 0) === 0).sort((a, b) => orderIndex(a) - orderIndex(b));
  const waves: string[][] = [];
  let scheduledCount = 0;

  while (frontier.length > 0) {
    waves.push(frontier);
    scheduledCount += frontier.length;
    const nextFrontier: string[] = [];
    for (const u of frontier) {
      for (const v of dependentsOf.get(u) ?? []) {
        const nextDeg = (inDegree.get(v) ?? 0) - 1;
        inDegree.set(v, nextDeg);
        if (nextDeg === 0) nextFrontier.push(v);
      }
    }
    frontier = nextFrontier.sort((a, b) => orderIndex(a) - orderIndex(b));
  }

  if (scheduledCount !== candidateNames.length) {
    throw new FbwError(
      'E_MAP_CYCLE',
      `auto_waves(): dependency cycle prevented scheduling ${candidateNames.length - scheduledCount} lane(s)`,
      spec.loc
    );
  }

  if (spec.window !== null && (!Number.isInteger(spec.window) || spec.window < 1)) {
    throw new FbwError('E_TEMPLATE_ERROR', `auto_waves() window must be an integer >= 1 (got ${spec.window})`, spec.loc);
  }
  if (wavesBar.window !== null && (!Number.isInteger(wavesBar.window) || wavesBar.window < 1)) {
    throw new FbwError('E_TEMPLATE_ERROR', `waves window <= must be an integer >= 1 (got ${wavesBar.window})`, wavesBar.loc);
  }
  const cappedWindow = Math.min(spec.window ?? maxTension, wavesBar.window ?? maxTension, maxTension);

  return waves.map((waveLanes, waveIdx): ActionBarAst => {
    if (spec.mode === 'freeze_roots' && waveIdx === 0 && waveLanes.length === 1) {
      return {
        kind: 'freeze',
        number: 0,
        autoNumber: true,
        targets: waveLanes,
        loc: wavesBar.loc,
        window: null,
        pulse: wavesBar.pulse,
        handlers: wavesBar.handlers,
      };
    }
    if (waveLanes.length === 1) {
      return {
        kind: 'single_or_vote',
        number: 0,
        autoNumber: true,
        targets: waveLanes,
        loc: wavesBar.loc,
        window: null,
        pulse: wavesBar.pulse,
        handlers: wavesBar.handlers,
      };
    }
    return {
      kind: 'parallel',
      number: 0,
      autoNumber: true,
      targets: waveLanes,
      loc: wavesBar.loc,
      window: Math.min(waveLanes.length, cappedWindow),
      pulse: wavesBar.pulse,
      handlers: wavesBar.handlers,
    };
  });
}

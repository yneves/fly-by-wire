import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FbwError, makeDiagnostic } from './errors.ts';
import { isEmptyOrDotPath, isUnsafeRepoPath, normalizePosix } from './globs.ts';
import { tokenize } from './lexer.ts';
import type {
  AirportAst,
  AirportDependencyAst,
  AirspaceAst,
  AirspaceIr,
  AirspaceIrCore,
  AirwayMode,
  CompiledAirport,
  CompiledMissionLeg,
  CompiledMissionWave,
  Diagnostic,
  MissionAst,
  MissionExplicitWaveAst,
  MissionLegAst,
  MissionScheduleAst,
  ParsedAirspaceProgram,
  SourceLoc,
  Token,
} from './types.ts';

const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const DEFAULT_SLOT_TTL_MS = 15 * 60_000;
const DEFAULT_MAX_GO_AROUNDS = 2;

function toMicroUsd(dollars: number): number {
  return Math.round(dollars * 1_000_000);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(',')}}`;
}

function locOf(tok: Token): SourceLoc {
  return { file: tok.file, line: tok.line, col: tok.col };
}

class AirspaceParser {
  private readonly tokens: readonly Token[];
  private pos = 0;

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
  }

  private peek(offset = 0): Token {
    const t = this.tokens[this.pos + offset] ?? this.tokens[this.tokens.length - 1];
    if (!t) throw new FbwError('E_SYNTAX', 'Unexpected end of input');
    return t;
  }

  private next(): Token {
    const t = this.peek();
    if (t.type !== 'EOF') this.pos += 1;
    return t;
  }

  private matchOp(op: string): boolean {
    const t = this.peek();
    if (t.type === 'OP' && t.value === op) {
      this.next();
      return true;
    }
    return false;
  }

  private expectOp(op: string): Token {
    const t = this.peek();
    if (t.type === 'OP' && t.value === op) return this.next();
    throw new FbwError('E_SYNTAX', `Expected "${op}", got "${t.raw || t.type}"`, locOf(t));
  }

  private matchKeyword(kw: string): boolean {
    const t = this.peek();
    if (t.type === 'IDENT' && t.value === kw) {
      this.next();
      return true;
    }
    return false;
  }

  private expectKeyword(kw: string): Token {
    const t = this.peek();
    if (t.type === 'IDENT' && t.value === kw) return this.next();
    throw new FbwError('E_SYNTAX', `Expected keyword "${kw}", got "${t.raw || t.type}"`, locOf(t));
  }

  private expectIdent(label = 'identifier'): string {
    const t = this.peek();
    if (t.type === 'IDENT') {
      this.next();
      return t.value;
    }
    throw new FbwError('E_SYNTAX', `Expected ${label}, got "${t.raw || t.type}"`, locOf(t));
  }

  private expectString(label = 'string'): string {
    const t = this.peek();
    if (t.type === 'STRING') {
      this.next();
      return t.value;
    }
    throw new FbwError('E_SYNTAX', `Expected ${label}, got "${t.raw || t.type}"`, locOf(t));
  }

  private expectNumber(label = 'number'): number {
    const t = this.peek();
    if (t.type === 'NUMBER') {
      this.next();
      return t.value;
    }
    throw new FbwError('E_SYNTAX', `Expected ${label}, got "${t.raw || t.type}"`, locOf(t));
  }

  private expectBudget(): number {
    const t = this.peek();
    if (t.type === 'BUDGET') {
      this.next();
      return t.value;
    }
    throw new FbwError('E_SYNTAX', `Expected budget ($amount), got "${t.raw || t.type}"`, locOf(t));
  }

  private expectDurationMs(): number {
    const t = this.peek();
    if (t.type === 'DURATION') {
      this.next();
      return t.value.ms;
    }
    throw new FbwError('E_SYNTAX', `Expected duration (e.g. 15m), got "${t.raw || t.type}"`, locOf(t));
  }

  private parseIdentList(): string[] {
    this.expectOp('[');
    const items: string[] = [];
    while (!this.matchOp(']')) {
      items.push(this.expectIdent('identifier'));
      if (!this.matchOp(',')) {
        this.expectOp(']');
        break;
      }
    }
    return items;
  }

  private parseIdentOrList(): string[] {
    if (this.peek().type === 'OP' && this.peek().value === '[') {
      return this.parseIdentList();
    }
    return [this.expectIdent('identifier')];
  }

  parseProgram(): ParsedAirspaceProgram {
    const airspaces: AirspaceAst[] = [];
    const missions: MissionAst[] = [];
    while (this.peek().type !== 'EOF') {
      const t = this.peek();
      if (t.type === 'IDENT' && t.value === 'airspace') {
        airspaces.push(this.parseAirspace());
      } else if (t.type === 'IDENT' && t.value === 'mission') {
        missions.push(this.parseMission());
      } else {
        throw new FbwError(
          'E_SYNTAX',
          `Unexpected top-level token "${t.raw || t.type}" in airspace file (expected "airspace" or "mission")`,
          locOf(t)
        );
      }
    }
    return { airspaces, missions };
  }

  private parseAirspace(): AirspaceAst {
    const kw = this.expectKeyword('airspace');
    const name = this.expectIdent('airspace name');
    this.expectOp('{');
    const airports: AirportAst[] = [];
    while (!this.matchOp('}')) {
      const aKw = this.expectKeyword('airport');
      const aName = this.expectIdent('airport name');
      let repo = '';
      let mapPath = '';
      let envelopePath: string | null = null;
      const depends: AirportDependencyAst[] = [];

      while (true) {
        const cur = this.peek();
        if (cur.type !== 'IDENT') break;
        if (cur.value === 'airport') break;
        if (cur.value === 'repo') {
          this.next();
          repo = this.expectString('airport repo path');
        } else if (cur.value === 'map') {
          this.next();
          mapPath = this.expectString('airport map path');
        } else if (cur.value === 'envelope') {
          this.next();
          envelopePath = this.expectString('airport envelope path');
        } else if (cur.value === 'depends') {
          this.next();
          this.expectOp('[');
          while (!this.matchOp(']')) {
            const depTok = this.peek();
            const targetAirport = this.expectIdent('upstream airport name');
            this.expectKeyword('via');
            const via = this.expectString('airway contract string');
            depends.push({ airport: targetAirport, via, loc: locOf(depTok) });
            if (!this.matchOp(',')) {
              this.expectOp(']');
              break;
            }
          }
        } else {
          throw new FbwError('E_SYNTAX', `Unexpected airport attribute "${cur.value}"`, locOf(cur));
        }
      }

      if (!repo) {
        throw new FbwError('E_SYNTAX', `Airport "${aName}" must specify repo "<path>"`, locOf(aKw));
      }
      if (!mapPath) {
        throw new FbwError('E_SYNTAX', `Airport "${aName}" must specify map "<path>"`, locOf(aKw));
      }
      airports.push({
        name: aName,
        repo,
        mapPath,
        envelopePath,
        depends,
        loc: locOf(aKw),
      });
    }
    return {
      kind: 'airspace',
      name,
      airports,
      loc: locOf(kw),
    };
  }

  private parseMission(): MissionAst {
    const kw = this.expectKeyword('mission');
    const name = this.expectIdent('mission name');
    this.expectKeyword('over');
    const airspaceName = this.expectIdent('airspace name');
    this.expectOp('{');

    let budgetUsd: number | null = null;
    let maxGoArounds = DEFAULT_MAX_GO_AROUNDS;
    let slotTtlMs = DEFAULT_SLOT_TTL_MS;
    const legs: MissionLegAst[] = [];
    let schedule: MissionScheduleAst | null = null;

    while (!this.matchOp('}')) {
      const t = this.peek();
      if (t.type !== 'IDENT') {
        throw new FbwError('E_SYNTAX', `Expected mission directive, got "${t.raw || t.type}"`, locOf(t));
      }
      if (t.value === 'budget') {
        this.next();
        this.expectOp('<=');
        budgetUsd = this.expectBudget();
      } else if (t.value === 'max_go_arounds') {
        this.next();
        this.expectOp('<=');
        const n = this.expectNumber('max_go_arounds');
        if (!Number.isInteger(n) || n < 0) {
          throw new FbwError('E_SYNTAX', `max_go_arounds must be a non-negative integer (got ${n})`, locOf(t));
        }
        maxGoArounds = n;
      } else if (t.value === 'slot_ttl') {
        this.next();
        slotTtlMs = this.expectDurationMs();
      } else if (t.value === 'leg') {
        legs.push(this.parseLeg());
      } else if (t.value === 'schedule') {
        if (schedule !== null) {
          throw new FbwError('E_DUPLICATE_DECL', `Duplicate schedule block in mission "${name}"`, locOf(t));
        }
        schedule = this.parseSchedule();
      } else {
        throw new FbwError('E_SYNTAX', `Unexpected directive "${t.value}" in mission "${name}"`, locOf(t));
      }
    }

    if (schedule === null) {
      schedule = { kind: 'auto_waves', mode: 'topological', loc: locOf(kw) };
    }

    return {
      kind: 'mission',
      name,
      airspaceName,
      budgetUsd,
      maxGoArounds,
      slotTtlMs,
      legs,
      schedule,
      loc: locOf(kw),
    };
  }

  private parseLeg(): MissionLegAst {
    const kw = this.expectKeyword('leg');
    const name = this.expectIdent('leg name');
    this.expectKeyword('on');
    const airport = this.expectIdent('airport name');
    this.expectOp('{');

    let flightPath = '';
    let airway: AirwayMode = 'leaf';
    let compatCmd: string | null = null;
    let publishCmd: string | null = null;
    let artifact: string | null = null;
    let alternatePath: string | null = null;
    let after: string[] = [];
    let budgetUsd = 0;

    while (!this.matchOp('}')) {
      const t = this.peek();
      if (t.type !== 'IDENT') {
        throw new FbwError('E_SYNTAX', `Expected leg field, got "${t.raw || t.type}"`, locOf(t));
      }
      if (t.value === 'flight') {
        this.next();
        flightPath = this.expectString('flight path');
      } else if (t.value === 'airway') {
        this.next();
        const mode = this.expectIdent('airway mode');
        if (mode !== 'expand_only' && mode !== 'leaf' && mode !== 'breaking_with_alternate') {
          throw new FbwError(
            'E_SYNTAX',
            `Invalid airway mode "${mode}" (expected expand_only, leaf, or breaking_with_alternate)`,
            locOf(t)
          );
        }
        airway = mode;
      } else if (t.value === 'compat_cmd') {
        this.next();
        compatCmd = this.expectString('compat_cmd');
      } else if (t.value === 'publish_cmd') {
        this.next();
        publishCmd = this.expectString('publish_cmd');
      } else if (t.value === 'artifact') {
        this.next();
        artifact = this.expectString('artifact path');
      } else if (t.value === 'alternate') {
        this.next();
        alternatePath = this.expectString('alternate flight path');
      } else if (t.value === 'after') {
        this.next();
        after = this.parseIdentOrList();
      } else if (t.value === 'budget') {
        this.next();
        budgetUsd = this.expectBudget();
      } else {
        throw new FbwError('E_SYNTAX', `Unexpected field "${t.value}" in leg "${name}"`, locOf(t));
      }
    }

    if (!flightPath) {
      throw new FbwError('E_SYNTAX', `Leg "${name}" must specify flight "<path>"`, locOf(kw));
    }

    return {
      name,
      airport,
      flightPath,
      airway,
      compatCmd,
      publishCmd,
      artifact,
      alternatePath,
      after,
      budgetUsd,
      loc: locOf(kw),
    };
  }

  private parseSchedule(): MissionScheduleAst {
    const kw = this.expectKeyword('schedule');
    if (this.matchKeyword('auto_waves')) {
      if (this.matchOp('(')) {
        while (!this.matchOp(')')) {
          const arg = this.expectIdent('auto_waves option');
          this.expectOp(':');
          if (arg === 'mode') {
            const val = this.expectIdent('schedule mode');
            if (val !== 'topological') {
              throw new FbwError('E_SYNTAX', `Unsupported auto_waves mode "${val}" (expected "topological")`, locOf(kw));
            }
          } else {
            throw new FbwError('E_SYNTAX', `Unknown schedule auto_waves option "${arg}"`, locOf(kw));
          }
          if (!this.matchOp(',')) {
            this.expectOp(')');
            break;
          }
        }
      }
      return { kind: 'auto_waves', mode: 'topological', loc: locOf(kw) };
    }

    this.expectOp('{');
    const waves: MissionExplicitWaveAst[] = [];
    while (!this.matchOp('}')) {
      const wKw = this.expectKeyword('wave');
      const num = this.expectNumber('wave number');
      if (!Number.isInteger(num) || num <= 0) {
        throw new FbwError('E_SYNTAX', `Wave number must be a positive integer (got ${num})`, locOf(wKw));
      }
      this.expectOp(':');
      const legs: string[] = [];
      const hasParen = this.matchOp('(');
      legs.push(this.expectIdent('leg name'));
      while (this.matchOp('||')) {
        legs.push(this.expectIdent('leg name'));
      }
      if (hasParen) this.expectOp(')');
      waves.push({ number: num, legs, loc: locOf(wKw) });
    }
    return { kind: 'explicit', waves, loc: locOf(kw) };
  }
}

export function parseAirspaceSource(source: string, file = '<inline>'): ParsedAirspaceProgram {
  const tokens = tokenize(source, file);
  const parser = new AirspaceParser(tokens);
  return parser.parseProgram();
}

export function computePreProofAirspaceIrHash(ir: AirspaceIrCore | AirspaceIr): string {
  const core: AirspaceIrCore = {
    schema: ir.schema,
    airspace: ir.airspace,
    mission: ir.mission,
  };
  return crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
}

function validateSafeRelativePath(
  raw: string,
  label: string,
  loc: SourceLoc,
  diagnostics: Diagnostic[],
  allowDot = false
): string {
  const trimmed = raw.trim();
  if (allowDot && (trimmed === '.' || trimmed === './')) {
    return '.';
  }
  if (!trimmed || isEmptyOrDotPath(trimmed) || isUnsafeRepoPath(trimmed)) {
    diagnostics.push(makeDiagnostic('E_LOCK_VIOLATION', `${label} "${raw}" must be a safe repository-relative path`, loc));
    return trimmed;
  }
  return normalizePosix(trimmed);
}

/**
 * Validate and compile an AirspaceAst + MissionAst into canonical `airspace-ir/v2`,
 * computing topological slot booking order (upstream -> downstream) and Kahn waves.
 */
export function compileAirspaceMission(airspace: AirspaceAst, mission: MissionAst): AirspaceIr {
  const diagnostics: Diagnostic[] = [];

  if (!SAFE_IDENT_RE.test(airspace.name)) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', `Invalid airspace name "${airspace.name}"`, airspace.loc));
  }
  if (!SAFE_IDENT_RE.test(mission.name)) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', `Invalid mission name "${mission.name}"`, mission.loc));
  }
  if (mission.airspaceName !== airspace.name) {
    diagnostics.push(
      makeDiagnostic(
        'E_UNKNOWN_REF',
        `Mission "${mission.name}" targets airspace "${mission.airspaceName}", got "${airspace.name}"`,
        mission.loc
      )
    );
  }
  if (airspace.airports.length === 0) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', `Airspace "${airspace.name}" must declare at least 1 airport`, airspace.loc));
  }
  if (mission.legs.length === 0) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', `Mission "${mission.name}" must declare at least 1 leg`, mission.loc));
  }
  if (mission.slotTtlMs <= 0 || !Number.isFinite(mission.slotTtlMs) || mission.slotTtlMs > 24 * 3_600_000) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', `Mission "${mission.name}" slot_ttl must be in (0s, 24h]`, mission.loc));
  }
  if (mission.budgetUsd !== null && (!Number.isFinite(mission.budgetUsd) || mission.budgetUsd < 0)) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', `Mission "${mission.name}" budget must be non-negative`, mission.loc));
  }

  // 1. Validate airports & compute airport dependency DAG (Kahn)
  const airportByName = new Map<string, AirportAst>();
  for (const a of airspace.airports) {
    if (!SAFE_IDENT_RE.test(a.name)) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Invalid airport name "${a.name}"`, a.loc));
    }
    if (airportByName.has(a.name)) {
      diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Duplicate airport "${a.name}" in airspace "${airspace.name}"`, a.loc));
      continue;
    }
    validateSafeRelativePath(a.repo, `Airport "${a.name}" repo`, a.loc, diagnostics, true);
    validateSafeRelativePath(a.mapPath, `Airport "${a.name}" map`, a.loc, diagnostics);
    if (a.envelopePath !== null) {
      validateSafeRelativePath(a.envelopePath, `Airport "${a.name}" envelope`, a.loc, diagnostics);
    }
    airportByName.set(a.name, a);
  }

  const airportInDeg = new Map<string, number>();
  const airportOut = new Map<string, Set<string>>();
  for (const name of airportByName.keys()) {
    airportInDeg.set(name, 0);
    airportOut.set(name, new Set());
  }

  for (const a of airportByName.values()) {
    const seenDep = new Set<string>();
    for (const d of a.depends) {
      if (!airportByName.has(d.airport)) {
        diagnostics.push(
          makeDiagnostic('E_UNKNOWN_REF', `Airport "${a.name}" depends on unknown airport "${d.airport}"`, d.loc)
        );
        continue;
      }
      if (d.airport === a.name) {
        diagnostics.push(makeDiagnostic('E_AIRSPACE_CYCLE', `Airport "${a.name}" cannot depend on itself`, d.loc));
        continue;
      }
      if (!d.via.trim()) {
        diagnostics.push(makeDiagnostic('E_AIRWAY_BROKEN', `Airport "${a.name}" dependency on "${d.airport}" requires non-empty via contract`, d.loc));
      }
      if (!seenDep.has(d.airport)) {
        seenDep.add(d.airport);
        airportOut.get(d.airport)?.add(a.name);
        airportInDeg.set(a.name, (airportInDeg.get(a.name) ?? 0) + 1);
      }
    }
  }

  // Kahn topological ordering of airports (canonical global slot booking order!)
  const topoAirports: string[] = [];
  let readyAirports = [...airportInDeg.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([n]) => n)
    .sort();
  while (readyAirports.length > 0) {
    const nextReady: string[] = [];
    for (const cur of readyAirports) {
      topoAirports.push(cur);
      for (const nxt of airportOut.get(cur) ?? []) {
        const d = (airportInDeg.get(nxt) ?? 0) - 1;
        airportInDeg.set(nxt, d);
        if (d === 0) nextReady.push(nxt);
      }
    }
    readyAirports = nextReady.sort();
  }
  if (topoAirports.length < airportByName.size) {
    const cyc = [...airportByName.keys()].filter((k) => !topoAirports.includes(k)).sort();
    diagnostics.push(
      makeDiagnostic(
        'E_AIRSPACE_CYCLE',
        `Airspace "${airspace.name}" contains a dependency cycle involving airports: [${cyc.join(', ')}]`,
        airspace.loc
      )
    );
  }

  // Compute transitive upstream/downstream airport closures
  const upstreamByAirport = new Map<string, string[]>();
  const downstreamByAirport = new Map<string, Set<string>>();
  for (const name of airportByName.keys()) downstreamByAirport.set(name, new Set());
  for (const name of topoAirports) {
    const a = airportByName.get(name);
    const up = new Set<string>();
    for (const d of a?.depends ?? []) {
      up.add(d.airport);
      for (const t of upstreamByAirport.get(d.airport) ?? []) up.add(t);
    }
    const sortedUp = [...up].sort();
    upstreamByAirport.set(name, sortedUp);
    for (const u of sortedUp) downstreamByAirport.get(u)?.add(name);
  }

  const compiledAirports: CompiledAirport[] = [...airportByName.values()].map((a) => ({
    name: a.name,
    repo: a.repo.trim() === '.' || a.repo.trim() === './' ? '.' : normalizePosix(a.repo),
    mapPath: normalizePosix(a.mapPath),
    envelopePath: a.envelopePath ? normalizePosix(a.envelopePath) : null,
    depends: a.depends.map((d) => ({ airport: d.airport, via: d.via })),
    upstream: upstreamByAirport.get(a.name) ?? [],
    downstream: [...(downstreamByAirport.get(a.name) ?? [])].sort(),
  }));

  // 2. Validate mission legs
  const legByName = new Map<string, MissionLegAst>();
  for (const leg of mission.legs) {
    if (!SAFE_IDENT_RE.test(leg.name)) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Invalid leg name "${leg.name}"`, leg.loc));
    }
    if (legByName.has(leg.name)) {
      diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Duplicate leg "${leg.name}" in mission "${mission.name}"`, leg.loc));
      continue;
    }
    if (!airportByName.has(leg.airport)) {
      diagnostics.push(makeDiagnostic('E_UNKNOWN_REF', `Leg "${leg.name}" references unknown airport "${leg.airport}"`, leg.loc));
    }
    validateSafeRelativePath(leg.flightPath, `Leg "${leg.name}" flight`, leg.loc, diagnostics);
    if (leg.artifact !== null) {
      validateSafeRelativePath(leg.artifact, `Leg "${leg.name}" artifact`, leg.loc, diagnostics);
    }
    if (leg.alternatePath !== null) {
      validateSafeRelativePath(leg.alternatePath, `Leg "${leg.name}" alternate`, leg.loc, diagnostics);
    }
    if (!Number.isFinite(leg.budgetUsd) || leg.budgetUsd < 0) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Leg "${leg.name}" budget must be non-negative`, leg.loc));
    }
    legByName.set(leg.name, leg);
  }

  // Build leg dependency edges (airport causal depends + explicit `after`)
  const legDeps = new Map<string, Set<string>>();
  const legDependents = new Map<string, Set<string>>();
  for (const name of legByName.keys()) {
    legDeps.set(name, new Set());
    legDependents.set(name, new Set());
  }

  for (const leg of legByName.values()) {
    for (const afterLeg of leg.after) {
      if (!legByName.has(afterLeg)) {
        diagnostics.push(makeDiagnostic('E_UNKNOWN_REF', `Leg "${leg.name}" after references unknown leg "${afterLeg}"`, leg.loc));
        continue;
      }
      if (afterLeg === leg.name) {
        diagnostics.push(makeDiagnostic('E_AIRSPACE_CYCLE', `Leg "${leg.name}" cannot depend on itself`, leg.loc));
        continue;
      }
      legDeps.get(leg.name)?.add(afterLeg);
      legDependents.get(afterLeg)?.add(leg.name);
    }
    const upAirports = new Set(upstreamByAirport.get(leg.airport) ?? []);
    for (const other of legByName.values()) {
      if (other.name === leg.name) continue;
      if (upAirports.has(other.airport)) {
        legDeps.get(leg.name)?.add(other.name);
        legDependents.get(other.name)?.add(leg.name);
      }
    }
  }

  // 3. Synthesize or verify mission waves
  const waves: CompiledMissionWave[] = [];
  if (mission.schedule.kind === 'auto_waves') {
    const inDeg = new Map<string, number>();
    for (const [lName, deps] of legDeps.entries()) inDeg.set(lName, deps.size);
    let ready = [...inDeg.entries()]
      .filter(([, deg]) => deg === 0)
      .map(([n]) => n)
      .sort();
    let placed = 0;
    let waveNum = 1;
    while (ready.length > 0) {
      // Prevent two legs on the same airport in the same wave by splitting deterministic sub-waves
      const buckets: string[][] = [];
      for (const lName of ready) {
        const leg = legByName.get(lName);
        if (!leg) continue;
        let placedBucket = false;
        for (const bucket of buckets) {
          const sameAirport = bucket.some((existing) => legByName.get(existing)?.airport === leg.airport);
          if (!sameAirport) {
            bucket.push(lName);
            placedBucket = true;
            break;
          }
        }
        if (!placedBucket) buckets.push([lName]);
      }
      for (const bucket of buckets) {
        waves.push({ number: waveNum, legs: bucket });
        waveNum += 1;
      }
      placed += ready.length;
      const nextReady: string[] = [];
      for (const cur of ready) {
        for (const dep of legDependents.get(cur) ?? []) {
          const d = (inDeg.get(dep) ?? 0) - 1;
          inDeg.set(dep, d);
          if (d === 0) nextReady.push(dep);
        }
      }
      ready = nextReady.sort();
    }
    if (placed < legByName.size) {
      const cyc = [...legByName.keys()].filter((k) => (inDeg.get(k) ?? 0) > 0).sort();
      diagnostics.push(
        makeDiagnostic(
          'E_AIRSPACE_CYCLE',
          `Mission "${mission.name}" contains a cyclic leg dependency: [${cyc.join(', ')}]`,
          mission.schedule.loc
        )
      );
    }
  } else {
    const seenLegWave = new Map<string, number>();
    let prevWaveNum = 0;
    for (const w of mission.schedule.waves) {
      if (w.number <= prevWaveNum) {
        diagnostics.push(
          makeDiagnostic('E_SYNTAX', `Mission "${mission.name}" wave numbers must be strictly increasing (got ${w.number} after ${prevWaveNum})`, w.loc)
        );
      }
      prevWaveNum = w.number;
      const seenAirportsInWave = new Set<string>();
      for (const lName of w.legs) {
        const leg = legByName.get(lName);
        if (!leg) {
          diagnostics.push(makeDiagnostic('E_UNKNOWN_REF', `Wave ${w.number} references unknown leg "${lName}"`, w.loc));
          continue;
        }
        if (seenLegWave.has(lName)) {
          diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Leg "${lName}" scheduled more than once in mission "${mission.name}"`, w.loc));
          continue;
        }
        if (seenAirportsInWave.has(leg.airport)) {
          diagnostics.push(
            makeDiagnostic(
              'E_TOWER_CONFLICT',
              `Wave ${w.number} schedules multiple legs concurrently on the same airport "${leg.airport}"`,
              w.loc
            )
          );
        }
        seenAirportsInWave.add(leg.airport);
        seenLegWave.set(lName, w.number);
      }
      waves.push({ number: w.number, legs: [...w.legs] });
    }
    for (const lName of legByName.keys()) {
      if (!seenLegWave.has(lName)) {
        diagnostics.push(makeDiagnostic('E_SYNTAX', `Leg "${lName}" is declared in mission "${mission.name}" but omitted from schedule`, mission.schedule.loc));
      }
    }
    // Check topological order of explicit waves
    for (const [lName, deps] of legDeps.entries()) {
      const wNum = seenLegWave.get(lName);
      if (wNum === undefined) continue;
      for (const dep of deps) {
        const depWave = seenLegWave.get(dep);
        if (depWave !== undefined && depWave >= wNum) {
          diagnostics.push(
            makeDiagnostic(
              'E_AIRSPACE_CYCLE',
              `Leg "${lName}" (wave ${wNum}) depends on "${dep}" (wave ${depWave}), violating topological order`,
              mission.schedule.loc
            )
          );
        }
      }
    }
  }

  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    throw new FbwError(first?.code ?? 'E_SYNTAX', first?.message ?? 'Invalid airspace mission', first ?? null, diagnostics);
  }

  // Canonical global slot booking order: upstream airports strictly before downstream airports!
  const usedAirports = new Set([...legByName.values()].map((l) => l.airport));
  const slotOrder = topoAirports.filter((a) => usedAirports.has(a));

  const compiledLegs: CompiledMissionLeg[] = [...legByName.values()].map((l) => ({
    name: l.name,
    airport: l.airport,
    flightPath: normalizePosix(l.flightPath),
    airway: l.airway,
    compatCmd: l.compatCmd,
    publishCmd: l.publishCmd,
    artifact: l.artifact ? normalizePosix(l.artifact) : null,
    alternatePath: l.alternatePath ? normalizePosix(l.alternatePath) : null,
    after: [...new Set(l.after)].sort(),
    budgetUsd: l.budgetUsd,
    budgetMicro: toMicroUsd(l.budgetUsd),
    isNonLeaf: (legDependents.get(l.name)?.size ?? 0) > 0,
  }));

  const core: AirspaceIrCore = {
    schema: 'airspace-ir/v2',
    airspace: {
      name: airspace.name,
      airports: compiledAirports,
    },
    mission: {
      name: mission.name,
      budgetUsd: mission.budgetUsd,
      budgetMicro: mission.budgetUsd !== null ? toMicroUsd(mission.budgetUsd) : null,
      maxGoArounds: mission.maxGoArounds,
      slotTtlMs: mission.slotTtlMs,
      slotOrder,
      legs: compiledLegs,
      waves,
    },
  };

  return {
    ...core,
    irHash: computePreProofAirspaceIrHash(core),
  };
}

export function compileAirspaceFile(filePath: string): AirspaceIr {
  const abs = path.resolve(filePath);
  const src = fs.readFileSync(abs, 'utf8');
  const parsed = parseAirspaceSource(src, abs);
  const airspace = parsed.airspaces[0];
  const mission = parsed.missions[0];
  if (!airspace) {
    throw new FbwError('E_SYNTAX', `Expected at least 1 airspace block in ${abs}`, { file: abs, line: 1, col: 1 });
  }
  if (!mission) {
    throw new FbwError('E_SYNTAX', `Expected at least 1 mission block in ${abs}`, { file: abs, line: 1, col: 1 });
  }
  const matchedAirspace = parsed.airspaces.find((a) => a.name === mission.airspaceName) ?? airspace;
  return compileAirspaceMission(matchedAirspace, mission);
}

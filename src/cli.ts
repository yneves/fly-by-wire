import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { FbwError, formatDiagnostics } from './errors.ts';
import { globsMayOverlap, isEmptyOrDotPath, isUnsafeRepoPath, normalizePosix } from './globs.ts';
import { FBW_MINOR_VERSION, FBW_VERSION } from './types.ts';
import type {
  AdapterName,
  AgentPresetName,
  AirspaceIr,
  AirspaceProof,
  CompiledMap,
  Diagnostic,
  EnvelopeAst,
  FlightIr,
  FlightProof,
  MapGroundingResult,
  SourceLoc,
  TowerNotamKind,
} from './types.ts';

const VALID_AGENT_PRESETS: readonly AgentPresetName[] = ['agy', 'claude', 'grok', 'codex', 'shell'];
function isValidAgentPreset(value: string): value is AgentPresetName {
  return (VALID_AGENT_PRESETS as readonly string[]).includes(value);
}

interface CliOptions {
  envelope: string | null;
  map: string | null;
  repo: string;
  out: string | null;
  tlaDir: string | null;
  smtOut: string | null;
  adapter: AdapterName;
  logDir: string | null;
  noSoak: boolean;
  applyToRepo: boolean;
  enforceStale: boolean;
  strictMap: boolean;
  strictLoc: boolean;
  requireProof: boolean;
  json: boolean;
  tower: boolean;
  maxGoArounds: number;
  leaseTtlMs: number | undefined;
  maxHoldMs: number | undefined;
  wait: boolean;
  noWait: boolean;
  waitTimeoutMs: number;
  pollMs: number | undefined;
  replace: string[];
  limit: number;
  flightFilter: string | null;
  message: string | null;
  push: boolean;
  noRebase: boolean;
  allowLarge: boolean;
  owner: string | null;
  to: string | null;
  toOwner: string | null;
  pid: number | undefined;
  bindPid: boolean;
  verifyCmd: string | null;
  auditHash: string | null;
  receipt: boolean;
  attest: boolean;
  attestCmd: string | null;
  gatesPath: string | null;
  allGates: boolean;
  sign: boolean;
  noSign: boolean;
  signKey: string | null;
  principal: string | null;
  envTag: string | null;
  pushNotes: boolean;
  requireSigned: boolean;
  allowedSigners: string | null;
  requireCmd: string | null;
  base: string;
  baseExplicit: boolean;
  repoExplicit: boolean;
  worktreePath: string | null;
  ciVerify: boolean;
  keepWorktree: boolean;
  pruneExpired: boolean;
  all: boolean;
  maxDepth: number;
  root: string | null;
  host: string;
  port: number;
  token: string | null;
  zones: string[];
  upstream: string[];
  kind: TowerNotamKind;
  agent: AgentPresetName;
  coldAgent: AgentPresetName | undefined;
  outDir: string;
  outDirExplicit: boolean;
  force: boolean;
  hooks: boolean;
  gitAttributes: boolean;
  remote: string | null;
  forceLocal: boolean;
  globalScope: boolean;
  fetchNotes: boolean;
  towerRemote: string | null;
  allowOverride: boolean;
  noGitNotes: boolean;
  prove?: boolean;
  allowRefuted?: boolean;
}

interface ParsedCliArgs {
  readonly cmd: string;
  readonly positional: string[];
  readonly passthrough: string[];
  readonly opts: CliOptions;
}

type MapCheckEntry =
  | {
      readonly ok: boolean;
      readonly map: string;
      readonly mapHash: string;
      readonly zones: number;
      readonly beacons: number;
      readonly grounding: MapGroundingResult;
    }
  | {
      readonly ok: false;
      readonly map: string;
      readonly diagnostics: Diagnostic[];
    };

const GIT_TRANSPORT_FAILURE_RE =
  /could not read from remote repository|unix_listener:|connection reset|connection refused|connection closed|permission denied \(publickey\)|host key verification failed|authentication failed|broken pipe|early eof|the remote end hung up unexpectedly|repository .* not found|network is unreachable|no route to host|could not resolve hostname|kex_exchange_identification|operation timed out|connection timed out|unable to access/i;

function isGitTransportFailure(stderr: string): boolean {
  return GIT_TRANSPORT_FAILURE_RE.test(stderr);
}

function resolveMapCommandRepoRoot(rawRepo: string, repoExplicit: boolean, mapTargetPath: string): string {
  const absRepo = path.resolve(rawRepo);
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: absRepo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!top) return rawRepo;
    const absTop = path.resolve(top);
    if (!repoExplicit) return absTop;
    const absMap = path.resolve(mapTargetPath);
    const repoPrefix = absRepo.endsWith(path.sep) ? absRepo : `${absRepo}${path.sep}`;
    const topPrefix = absTop.endsWith(path.sep) ? absTop : `${absTop}${path.sep}`;
    if (absRepo !== absTop && absRepo.startsWith(topPrefix) && absMap.startsWith(topPrefix) && !absMap.startsWith(repoPrefix)) {
      return absTop;
    }
  } catch {
    // Not inside a git worktree — use rawRepo as given
  }
  return rawRepo;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const cmd = argv[2] ?? 'help';
  const positional: string[] = [];
  const passthrough: string[] = [];
  let rawAdapter = 'shell';
  const opts: CliOptions = {
    envelope: null,
    map: null,
    repo: process.cwd(),
    out: null,
    tlaDir: null,
    smtOut: null,
    adapter: 'shell',
    logDir: null,
    noSoak: false,
    applyToRepo: false,
    enforceStale: false,
    strictMap: false,
    strictLoc: false,
    requireProof: false,
    json: false,
    tower: false,
    maxGoArounds: 2,
    leaseTtlMs: undefined,
    maxHoldMs: undefined,
    wait: false,
    noWait: false,
    waitTimeoutMs: 180_000,
    pollMs: undefined,
    replace: [],
    limit: 20,
    flightFilter: null,
    message: null,
    push: false,
    noRebase: false,
    allowLarge: false,
    owner: null,
    to: null,
    toOwner: null,
    pid: undefined,
    bindPid: false,
    verifyCmd: null,
    auditHash: null,
    receipt: false,
    attest: false,
    attestCmd: null,
    gatesPath: null,
    allGates: false,
    sign: false,
    noSign: false,
    signKey: null,
    principal: null,
    envTag: null,
    pushNotes: false,
    requireSigned: false,
    allowedSigners: null,
    requireCmd: null,
    base: 'HEAD',
    baseExplicit: false,
    repoExplicit: false,
    worktreePath: null,
    ciVerify: false,
    keepWorktree: false,
    pruneExpired: false,
    all: false,
    maxDepth: 2,
    root: null,
    host: '127.0.0.1',
    port: 4720,
    token: null,
    zones: [],
    upstream: [],
    kind: 'ADVISORY',
    agent: 'agy',
    coldAgent: undefined,
    outDir: '.fly',
    outDirExplicit: false,
    force: false,
    hooks: false,
    gitAttributes: false,
    remote: null,
    forceLocal: false,
    globalScope: false,
    fetchNotes: false,
    towerRemote: null,
    allowOverride: false,
    noGitNotes: false,
  };

  const requireValue = (flag: string, idx: number): string => {
    const v = argv[idx + 1];
    if (v === undefined || v.startsWith('-')) {
      throw new FbwError('E_CLI', `Flag "${flag}" requires a value`);
    }
    return v;
  };

  for (let i = 3; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a === '--') {
      passthrough.push(...argv.slice(i + 1));
      break;
    }
    if (a === '--envelope' || a === '-e') {
      opts.envelope = requireValue(a, i);
      i += 1;
    } else if (a === '--map' || a === '-m') {
      opts.map = requireValue(a, i);
      i += 1;
    } else if (a === '--repo' || a === '-r') {
      opts.repo = requireValue(a, i);
      opts.repoExplicit = true;
      i += 1;
    } else if (a === '--out' || a === '-o') {
      opts.out = requireValue(a, i);
      i += 1;
    } else if (a === '--tla') {
      opts.tlaDir = requireValue(a, i);
      i += 1;
    } else if (a === '--smt') {
      opts.smtOut = requireValue(a, i);
      i += 1;
    } else if (a === '--adapter' || a === '-a') {
      rawAdapter = requireValue(a, i);
      i += 1;
    } else if (a === '--log') {
      opts.logDir = requireValue(a, i);
      i += 1;
    } else if (a === '--no-soak') opts.noSoak = true;
    else if (a === '--apply') opts.applyToRepo = true;
    else if (a === '--enforce-stale') opts.enforceStale = true;
    else if (a === '--strict-map' || a === '--strict') opts.strictMap = true;
    else if (a === '--strict-loc') opts.strictLoc = true;
    else if (a === '--require-proof') opts.requireProof = true;
    else if (a === '--tower') opts.tower = true;
    else if (a === '--max-go-arounds') {
      const n = Number(requireValue(a, i));
      if (!Number.isInteger(n) || n < 0) throw new FbwError('E_CLI', `--max-go-arounds must be a non-negative integer`);
      opts.maxGoArounds = n;
      i += 1;
    } else if (a === '--lease-ttl') {
      const n = Number(requireValue(a, i));
      if (!Number.isFinite(n) || n <= 0) throw new FbwError('E_CLI', `--lease-ttl must be positive milliseconds`);
      opts.leaseTtlMs = n;
      i += 1;
    } else if (a === '--max-hold') {
      const n = Number(requireValue(a, i));
      if (!Number.isFinite(n) || n <= 0) throw new FbwError('E_CLI', `--max-hold must be positive milliseconds`);
      opts.maxHoldMs = n;
      i += 1;
    } else if (a === '--replace') {
      opts.replace = requireValue(a, i)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (a === '--limit') {
      const n = Number(requireValue(a, i));
      if (!Number.isInteger(n) || n <= 0) throw new FbwError('E_CLI', `--limit must be a positive integer`);
      opts.limit = n;
      i += 1;
    } else if (a === '--flight') {
      opts.flightFilter = requireValue(a, i);
      i += 1;
    } else if (a === '--message') {
      opts.message = requireValue(a, i);
      i += 1;
    } else if (a === '--push') {
      opts.push = true;
    } else if (a === '--no-rebase') {
      opts.noRebase = true;
    } else if (a === '--allow-large') {
      opts.allowLarge = true;
    } else if (a === '--owner') {
      opts.owner = requireValue(a, i);
      i += 1;
    } else if (a === '--to') {
      opts.to = requireValue(a, i);
      i += 1;
    } else if (a === '--to-owner') {
      opts.toOwner = requireValue(a, i);
      i += 1;
    } else if (a === '--pid') {
      const n = Number(requireValue(a, i));
      if (!Number.isInteger(n) || n <= 0) throw new FbwError('E_CLI', `--pid must be a positive integer`);
      opts.pid = n;
      i += 1;
    } else if (a === '--bind-pid') {
      opts.bindPid = true;
    } else if (a === '--verify-cmd') {
      opts.verifyCmd = requireValue(a, i);
      i += 1;
    } else if (a === '--audit-hash') {
      opts.auditHash = requireValue(a, i);
      i += 1;
    } else if (a === '--receipt') {
      opts.receipt = true;
    } else if (a === '--attest') {
      opts.attest = true;
    } else if (a === '--cmd') {
      opts.attestCmd = requireValue(a, i);
      i += 1;
    } else if (a === '--gates') {
      opts.gatesPath = requireValue(a, i);
      i += 1;
    } else if (a === '--all-gates') {
      opts.allGates = true;
    } else if (a === '--sign') {
      opts.sign = true;
    } else if (a === '--no-sign') {
      opts.noSign = true;
    } else if (a === '--sign-key') {
      opts.signKey = requireValue(a, i);
      i += 1;
    } else if (a === '--principal') {
      opts.principal = requireValue(a, i);
      i += 1;
    } else if (a === '--env-tag') {
      opts.envTag = requireValue(a, i);
      i += 1;
    } else if (a === '--push-notes') {
      opts.pushNotes = true;
    } else if (a === '--require-signed') {
      opts.requireSigned = true;
    } else if (a === '--allowed-signers') {
      opts.allowedSigners = requireValue(a, i);
      i += 1;
    } else if (a === '--require-cmd') {
      opts.requireCmd = requireValue(a, i);
      i += 1;
    } else if (a === '--base') {
      opts.base = requireValue(a, i);
      opts.baseExplicit = true;
      i += 1;
    } else if (a === '--worktree') {
      opts.worktreePath = requireValue(a, i);
      i += 1;
    } else if (a === '--ci-verify') {
      opts.ciVerify = true;
    } else if (a === '--keep-worktree') {
      opts.keepWorktree = true;
    } else if (a === '--prune-expired') {
      opts.pruneExpired = true;
    } else if (a === '--all') {
      opts.all = true;
    } else if (a === '--max-depth') {
      const n = Number(requireValue(a, i));
      if (!Number.isInteger(n) || n < 0) throw new FbwError('E_CLI', `--max-depth must be a non-negative integer`);
      opts.maxDepth = n;
      i += 1;
    } else if (a === '--wait') {
      opts.wait = true;
    } else if (a === '--no-wait') {
      opts.noWait = true;
    } else if (a === '--wait-timeout') {
      const n = Number(requireValue(a, i));
      if (!Number.isFinite(n) || n < 0) throw new FbwError('E_CLI', `--wait-timeout must be non-negative milliseconds`);
      opts.waitTimeoutMs = n;
      i += 1;
    } else if (a === '--poll-ms') {
      const n = Number(requireValue(a, i));
      if (!Number.isFinite(n) || n <= 0) throw new FbwError('E_CLI', `--poll-ms must be positive milliseconds`);
      opts.pollMs = n;
      i += 1;
    } else if (a === '--root') {
      opts.root = requireValue(a, i);
      i += 1;
    } else if (a === '--host') {
      opts.host = requireValue(a, i);
      i += 1;
    } else if (a === '--port') {
      const p = Number(requireValue(a, i));
      if (!Number.isInteger(p) || p < 0 || p > 65535) throw new FbwError('E_CLI', `--port must be an integer in [0, 65535]`);
      opts.port = p;
      i += 1;
    } else if (a === '--token') {
      const tok = requireValue(a, i);
      if (tok.trim().length === 0) throw new FbwError('E_CLI', `--token must be non-empty`);
      opts.token = tok;
      i += 1;
    } else if (a === '--zones') {
      opts.zones = requireValue(a, i)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (a === '--upstream') {
      opts.upstream = requireValue(a, i)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (a === '--kind') {
      const k = requireValue(a, i);
      if (k !== 'LANDED' && k !== 'VFR_TRAFFIC' && k !== 'FREEZE' && k !== 'ADVISORY') {
        throw new FbwError('E_CLI', `Invalid NOTAM --kind "${k}"`);
      }
      opts.kind = k;
      i += 1;
    } else if (a === '--agent') {
      const ag = requireValue(a, i);
      if (!isValidAgentPreset(ag)) {
        throw new FbwError('E_CLI', `Unknown --agent "${ag}" (expected ${VALID_AGENT_PRESETS.join('|')})`);
      }
      opts.agent = ag;
      i += 1;
    } else if (a === '--cold') {
      const ag = requireValue(a, i);
      if (!isValidAgentPreset(ag)) {
        throw new FbwError('E_CLI', `Unknown --cold "${ag}" (expected ${VALID_AGENT_PRESETS.join('|')})`);
      }
      opts.coldAgent = ag;
      i += 1;
    } else if (a === '--out-dir') {
      opts.outDir = requireValue(a, i);
      opts.outDirExplicit = true;
      i += 1;
    } else if (a === '--force') {
      opts.force = true;
    } else if (a === '--hooks') {
      opts.hooks = true;
    } else if (a === '--gitattributes') {
      opts.gitAttributes = true;
    } else if (a === '--remote') {
      opts.remote = requireValue(a, i);
      i += 1;
    } else if (a === '--local') {
      opts.forceLocal = true;
    } else if (a === '--global') {
      opts.globalScope = true;
    } else if (a === '--fetch-notes') {
      opts.fetchNotes = true;
    } else if (a === '--tower-remote') {
      opts.towerRemote = requireValue(a, i);
      opts.tower = true;
      i += 1;
    } else if (a === '--allow-override') {
      opts.allowOverride = true;
    } else if (a === '--no-git-notes') {
      opts.noGitNotes = true;
    } else if (a === '--json') opts.json = true;
    else if (a === '--version' || a === '-v') return { cmd: 'version', positional, passthrough, opts };
    else if (a === '--help' || a === '-h') return { cmd: 'help', positional, passthrough, opts };
    else if (a.startsWith('-')) throw new FbwError('E_CLI', `Unknown flag "${a}"`);
    else positional.push(a);
  }

  if (rawAdapter !== 'shell' && rawAdapter !== 'dry-run') {
    throw new FbwError('E_CLI', `Unknown adapter "${rawAdapter}" (expected "shell" or "dry-run")`);
  }
  opts.adapter = rawAdapter;

  return { cmd, positional, passthrough, opts };
}

async function loadAuthoritativeMap(
  mapPath: string,
  expectedName: string | null = null,
  loc: SourceLoc | null = null,
  repoRoot: string = process.cwd()
): Promise<CompiledMap> {
  const [{ loadProgramFile }, { instantiateMaps, sanitizeQualifiedName }, { checkMap }] = await Promise.all([
    import('./loader.ts'),
    import('./templates.ts'),
    import('./map.ts'),
  ]);
  const absMap = path.resolve(mapPath);
  const parsedMap = loadProgramFile(absMap, { repoRoot: path.resolve(repoRoot) });
  const maps = instantiateMaps(parsedMap);
  if (maps.length === 0) {
    throw new FbwError('E_SYNTAX', `Expected at least 1 map block in ${absMap}`, { file: absMap, line: 1, col: 1 });
  }
  const mapAst = expectedName
    ? (maps.find((m) => m.name === expectedName) ??
      maps.find((m) => sanitizeQualifiedName(m.name) === sanitizeQualifiedName(expectedName)) ??
      null)
    : (maps[0] ?? null);
  if (!mapAst) {
    throw new FbwError(
      'E_UNKNOWN_REF',
      `Map "${expectedName}" was not found in authoritative ${absMap}`,
      loc ?? { file: absMap, line: 1, col: 1 }
    );
  }
  const normalizedMap = mapAst.name.includes('.') ? { ...mapAst, name: sanitizeQualifiedName(mapAst.name) } : mapAst;
  const checked = checkMap(normalizedMap);
  if (!checked.ok) {
    const first = checked.diagnostics[0];
    throw new FbwError(first?.code ?? 'E_SYNTAX', first?.message ?? 'Invalid map', first ?? null, checked.diagnostics);
  }
  return checked.compiledMap;
}

async function loadFlightOrIr(
  targetPath: string,
  opts: CliOptions
): Promise<{ readonly ir: FlightIr; readonly compiledMap: CompiledMap | null }> {
  const [{ compileFlightFile, validateCompiledIr, verifyIrHash }, { loadProgramFile }, { sanitizeQualifiedName }, { unifyEnvelopes }] =
    await Promise.all([import('./ir.ts'), import('./loader.ts'), import('./templates.ts'), import('./checker.ts')]);
  const abs = path.resolve(targetPath);
  const raw = fs.readFileSync(abs, 'utf8');
  if (abs.endsWith('.json') || raw.trimStart().startsWith('{')) {
    const parsedIr: unknown = JSON.parse(raw);
    if (!verifyIrHash(parsedIr)) {
      throw new FbwError('E_IR_INVALID', 'Invalid flight-ir/v1 object');
    }
    const ir = parsedIr;
    const irDiags: Diagnostic[] = [];
    const loc: SourceLoc = { file: abs, line: 1, col: 1 };
    for (const lk of ir.envelope?.locks ?? []) {
      if (isEmptyOrDotPath(lk) || isUnsafeRepoPath(lk)) {
        irDiags.push({
          code: 'E_LOCK_VIOLATION',
          severity: 'error',
          message: `Compiled IR lock path "${lk}" is empty, bare ".", absolute, or escapes repository root`,
          ...loc,
        });
      }
    }
    for (const lane of ir.lanes) {
      for (const ref of [...(lane.owns ?? []), ...(lane.reads ?? [])]) {
        if (isEmptyOrDotPath(ref) || isUnsafeRepoPath(ref)) {
          irDiags.push({
            code: 'E_LOCK_VIOLATION',
            severity: 'error',
            message: `Compiled IR lane "${lane.name}" path "${ref}" is empty, bare ".", absolute, or escapes repository root`,
            ...loc,
          });
        }
      }
    }
    for (const bar of ir.bars) {
      if (bar.wake?.distill !== null && bar.wake?.distill !== undefined) {
        if (isEmptyOrDotPath(bar.wake.distill) || isUnsafeRepoPath(bar.wake.distill)) {
          irDiags.push({
            code: 'E_LOCK_VIOLATION',
            severity: 'error',
            message: `Compiled IR bar ${bar.number} wake distill path "${bar.wake.distill}" is empty, bare ".", absolute, or escapes repository root`,
            ...loc,
          });
        } else {
          const normDistill = normalizePosix(bar.wake.distill);
          for (const lk of ir.envelope?.locks ?? []) {
            const normLk = normalizePosix(lk);
            if (normLk && (globsMayOverlap(normDistill, normLk) || globsMayOverlap(`${normDistill}/**`, normLk))) {
              irDiags.push({
                code: 'E_LOCK_VIOLATION',
                severity: 'error',
                message: `Compiled IR bar ${bar.number} wake distill path "${bar.wake.distill}" overlaps locked path "${normLk}"`,
                ...loc,
              });
            }
          }
        }
      }
    }
    const firstIrDiag = irDiags[0];
    if (firstIrDiag) {
      throw new FbwError(firstIrDiag.code, firstIrDiag.message, firstIrDiag, irDiags);
    }
    if (opts.envelope) {
      const absEnv = path.resolve(opts.envelope);
      const parsedEnv = loadProgramFile(absEnv, { repoRoot: path.resolve(opts.repo) });
      if (parsedEnv.envelopes.length === 0) {
        throw new FbwError('E_SYNTAX', `Expected at least 1 envelope block in ${absEnv}`, { file: absEnv, line: 1, col: 1 });
      }
      let repoEnv: EnvelopeAst | null;
      if (ir.envelope?.name && ir.envelope.name !== 'default') {
        repoEnv =
          parsedEnv.envelopes.find((e) => e.name === ir.envelope.name) ??
          parsedEnv.envelopes.find((e) => sanitizeQualifiedName(e.name) === ir.envelope.name) ??
          null;
        if (!repoEnv) {
          throw new FbwError(
            'E_UNKNOWN_REF',
            `Compiled IR references envelope "${ir.envelope.name}" which was not found in authoritative ${absEnv}`,
            loc
          );
        }
      } else {
        repoEnv = parsedEnv.envelopes[0] ?? null;
      }
      if (!repoEnv) {
        throw new FbwError('E_SYNTAX', `Expected at least 1 envelope block in ${absEnv}`, { file: absEnv, line: 1, col: 1 });
      }
      const diags: Diagnostic[] = [];
      unifyEnvelopes(repoEnv, ir.envelope, diags, loc);

      if (repoEnv.budgetUsd !== null && repoEnv.budgetUsd !== undefined) {
        if (ir.envelope.budgetUsd === null || ir.envelope.budgetUsd === undefined) {
          diags.push({
            code: 'E_ENVELOPE_WEAKENED',
            severity: 'error',
            message: `Compiled IR lacks budget cap required by envelope "${repoEnv.name}" (budget <= $${repoEnv.budgetUsd.toFixed(2)})`,
            ...loc,
          });
        }
        const totalLaneBudget = ir.lanes.reduce((sum, l) => sum + (typeof l.budgetUsd === 'number' ? l.budgetUsd : 0), 0);
        if (totalLaneBudget > repoEnv.budgetUsd + 1e-9) {
          diags.push({
            code: 'E_ENVELOPE_WEAKENED',
            severity: 'error',
            message: `Compiled IR total lane budgets ($${totalLaneBudget.toFixed(2)}) exceed envelope budget <= $${repoEnv.budgetUsd.toFixed(2)}`,
            ...loc,
          });
        }
      }

      if (repoEnv.staleFreezeMs !== null && repoEnv.staleFreezeMs !== undefined && !ir.envelope.staleExplicit) {
        diags.push({
          code: 'E_ENVELOPE_WEAKENED',
          severity: 'error',
          message: `Compiled IR does not enforce stale <= ${repoEnv.staleFreezeMs}ms required by envelope "${repoEnv.name}"`,
          ...loc,
        });
      }

      const requiredLocks = (repoEnv.locks ?? []).map(normalizePosix);
      const irLocks = (ir.envelope?.locks ?? []).map(normalizePosix);
      for (const lk of requiredLocks) {
        if (!irLocks.includes(lk)) {
          diags.push({
            code: 'E_ENVELOPE_WEAKENED',
            severity: 'error',
            message: `Compiled IR is missing required envelope lock "${lk}"`,
            ...loc,
          });
        }
      }
      for (const lane of ir.lanes) {
        for (const owned of lane.owns ?? []) {
          const normOwned = normalizePosix(owned);
          for (const lk of requiredLocks) {
            if (globsMayOverlap(normOwned, lk)) {
              diags.push({
                code: 'E_LOCK_VIOLATION',
                severity: 'error',
                message: `Compiled IR lane "${lane.name}" owns "${normOwned}" which overlaps locked path "${lk}"`,
                ...loc,
              });
            }
          }
        }
      }
      for (const bar of ir.bars) {
        if (bar.wake?.distill !== null && bar.wake?.distill !== undefined) {
          const normDistill = normalizePosix(bar.wake.distill);
          for (const lk of requiredLocks) {
            if (globsMayOverlap(normDistill, lk) || globsMayOverlap(`${normDistill}/**`, lk)) {
              diags.push({
                code: 'E_LOCK_VIOLATION',
                severity: 'error',
                message: `Compiled IR bar ${bar.number} wake distill path "${bar.wake.distill}" overlaps required envelope lock "${lk}"`,
                ...loc,
              });
            }
          }
        }
      }
      const firstDiag = diags[0];
      if (firstDiag) {
        throw new FbwError(firstDiag.code, firstDiag.message, firstDiag, diags);
      }
    }

    let authoritativeMap: CompiledMap | null = ir.map ?? null;
    if (opts.map) {
      authoritativeMap = await loadAuthoritativeMap(opts.map, ir.destination?.mapName ?? ir.map?.name ?? null, loc, opts.repo);
    }

    // Re-verify ALL static preflight invariants & authoritative map constraints on compiled IR!
    validateCompiledIr(ir, opts.map ? authoritativeMap : null, loc);

    return { ir, compiledMap: authoritativeMap };
  }
  const ir = compileFlightFile(abs, {
    envelopePath: opts.envelope,
    mapPath: opts.map,
    repoRoot: opts.repo,
    prove: Boolean(opts.prove || opts.requireProof),
    allowRefuted: Boolean(opts.allowRefuted),
    strictMap: Boolean(opts.strictMap),
  });
  return { ir, compiledMap: ir.map ?? null };
}

function formatProofReport(proof: FlightProof): string {
  const lines: string[] = [];
  lines.push(
    `PROOF ${proof.status}  flight=${proof.flight}  ir=${proof.irHash.slice(0, 12)}  proof=${proof.proofHash.slice(0, 12)}`
  );
  if (proof.mapName) {
    lines.push(`  map=${proof.mapName} (${String(proof.mapHash ?? '').slice(0, 12)})  destination=${proof.destination ?? 'none'}`);
  }
  lines.push(
    `  states=${proof.bounds.statesExplored}  maxSteps=${proof.bounds.maxSteps ?? '?'}  maxLaneAttempts=${proof.bounds.maxLaneAttempts ?? '?'}  worstCaseCost=$${proof.bounds.worstCaseCostUsd !== null ? proof.bounds.worstCaseCostUsd.toFixed(2) : '?'}` +
      (proof.bounds.envelopeBudgetUsd !== null ? ` / $${proof.bounds.envelopeBudgetUsd.toFixed(2)}` : '')
  );
  lines.push('-'.repeat(72));
  for (const t of proof.theorems) {
    lines.push(`  [${t.status.padEnd(12)}] ${t.id}`);
    lines.push(`                 ${t.formula}`);
    lines.push(`                 ${t.evidence}`);
  }
  if (proof.witnessTrace.length > 0 && proof.status === 'PROVEN') {
    lines.push('-'.repeat(72));
    lines.push('  Shortest witness to LANDED:');
    for (const step of proof.witnessTrace) lines.push(`    -> ${step}`);
  }
  if (proof.counterexamples.length > 0) {
    lines.push('-'.repeat(72));
    lines.push('  Counterexamples:');
    for (const cx of proof.counterexamples) {
      lines.push(`    ! ${cx.theorem}: ${cx.reason}`);
      for (const step of cx.trace) lines.push(`        ${step}`);
    }
  }
  return lines.join('\n');
}

function formatAirspaceProofReport(proof: AirspaceProof): string {
  const lines: string[] = [];
  lines.push(
    `AIRSPACE PROOF ${proof.status}  mission=${proof.mission}  airspace=${proof.airspace}  ir=${proof.irHash.slice(0, 12)}  proof=${proof.proofHash.slice(0, 12)}`
  );
  lines.push(
    `  slotOrder=[${proof.bounds.slotOrder.join(' -> ')}]  states=${proof.bounds.statesExplored}  maxSteps=${proof.bounds.maxSteps}  maxGoArounds=${proof.bounds.maxGoArounds}  worstCaseCost=$${proof.bounds.worstCaseCostUsd.toFixed(2)}` +
      (proof.bounds.budgetCapUsd !== null ? ` / $${proof.bounds.budgetCapUsd.toFixed(2)}` : '')
  );
  lines.push('-'.repeat(72));
  for (const t of proof.theorems) {
    lines.push(`  [${t.status.padEnd(12)}] ${t.id}`);
    lines.push(`                 ${t.formula}`);
    lines.push(`                 ${t.evidence}`);
  }
  if (proof.shortestWitness && proof.status === 'PROVEN') {
    lines.push('-'.repeat(72));
    lines.push('  Shortest witness to LANDED:');
    for (const step of proof.shortestWitness) lines.push(`    -> ${step}`);
  }
  if (proof.counterexamples.length > 0) {
    lines.push('-'.repeat(72));
    lines.push('  Counterexamples:');
    for (const cx of proof.counterexamples) {
      lines.push(`    ! ${cx.theorem}: ${cx.detail}`);
      for (const step of cx.trace) lines.push(`        ${step}`);
    }
  }
  return lines.join('\n');
}

async function loadAirspaceOrIr(targetPath: string): Promise<AirspaceIr> {
  const abs = path.resolve(targetPath);
  if (abs.endsWith('.json')) {
    const { verifyAirspaceIrHash } = await import('./airspace-prover.ts');
    const raw: unknown = JSON.parse(fs.readFileSync(abs, 'utf8'));
    return verifyAirspaceIrHash(raw);
  }
  const { compileAirspaceFile } = await import('./airspace.ts');
  return compileAirspaceFile(abs);
}

async function loadOptionalRepoPolicy(
  repoRoot: string,
  envelopeArg: string | null,
  mapArg: string | null,
  fbwDir?: string | null
): Promise<{ readonly locks: string[]; readonly measureLoc: number | null; readonly compiledMap: CompiledMap | null }> {
  const { resolveEffectiveFbwDir } = await import('./git-native.ts');
  const absRoot = path.resolve(repoRoot);
  const safeDir = resolveEffectiveFbwDir(absRoot, fbwDir);
  const envFile = envelopeArg
    ? path.resolve(absRoot, envelopeArg)
    : path.join(absRoot, safeDir, 'repo.envelope.fbw');
  const mapFile = mapArg
    ? path.resolve(absRoot, mapArg)
    : path.join(absRoot, safeDir, 'repo.map.fbw');

  if (envelopeArg !== null && !fs.existsSync(envFile)) {
    throw new FbwError('E_CLI', `Explicit envelope file not found: ${envFile}`);
  }
  if (mapArg !== null && !fs.existsSync(mapFile)) {
    throw new FbwError('E_CLI', `Explicit map file not found: ${mapFile}`);
  }

  let locks: string[] = [];
  let measureLoc: number | null = null;
  if (fs.existsSync(envFile)) {
    const { loadProgramFile } = await import('./loader.ts');
    const parsedEnv = loadProgramFile(envFile, { repoRoot: absRoot });
    const env0 = parsedEnv.envelopes[0];
    if (env0) {
      locks = (env0.locks ?? []).map(normalizePosix).filter(Boolean);
      measureLoc = env0.measureLoc ?? null;
    }
  }

  let compiledMap: CompiledMap | null = null;
  if (fs.existsSync(mapFile)) {
    compiledMap = await loadAuthoritativeMap(mapFile, null, null, absRoot);
  }
  return { locks, measureLoc, compiledMap };
}

function printHelp(progName = 'git fly'): void {
  console.log(`${progName} — Fly-by-Wire ${FBW_MINOR_VERSION} (${FBW_VERSION}) · Git-native flight control for agentic coding

Usage:
  ${progName} --version [--json]
  ${progName} <flight.fbw|mission.airspace.fbw> [run flags...]

Setup & Git Hooks:
  ${progName} init      [--repo <dir>] [--agent agy|claude|grok|codex|shell] [--cold agy|claude|grok|codex|shell] [--out-dir .fly] [--hooks] [--gitattributes] [--attest] [--ci-verify] [--sign-key <path>] [--principal <id>] [--force] [--json]
  ${progName} hooks     install|status|uninstall|pre-commit|pre-push [--repo <dir>] [--out-dir .fly] [--gitattributes] [--remote origin] [--require-proof] [--strict-loc] [--force] [--json]
  ${progName} verify    [rev-range] [--repo <dir>] [--remote <origin>] [--fetch-notes] [--require-signed] [--allowed-signers <file>] [--gates <file>] [--require-cmd <cmd>] [--envelope <env.fbw>] [--map <map.fbw>] [--out-dir .fly] [--require-proof] [--allow-override] [--json]
  ${progName} attest    [rev] [--cmd <cmd>] [--gates <file>] [--all-gates] [--sign] [--no-sign] [--sign-key <path>] [--principal <id>] [--env-tag <tag>] [--push-notes] [--remote <origin>] [--local] [--repo <dir>] [--json]

Airspace Grounding & Formal Prover:
  ${progName} map-check <map.fbw> [--repo <dir>] [--strict] [--json]
  ${progName} map-sync  <map.fbw> [--repo <dir>] [--apply] [--json]
  ${progName} prove     <flight.fbw|ir.json> [--map <map.fbw>] [--envelope <env.fbw>] [--repo <dir>] [--strict-map] [--out <proof.json>] [--tla <dir>] [--smt <file.smt2>] [--json]
  ${progName} check     <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--json]
  ${progName} compile   <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--out <ir.json>]

Execution, Worktree Lanes, Control Tower & Multi-Repo Federation:
  ${progName} run       <flight.fbw|ir.json> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--adapter shell|dry-run] [--tower] [--tower-remote origin] [--max-go-arounds <n>] [--lease-ttl <ms>] [--no-git-notes] [--log <dir>] [--no-soak] [--apply] [--enforce-stale] [--strict-map] [--require-proof] [--json]
  ${progName} trace     <flight-log.ndjson>
  ${progName} lane      open|adopt|list|land|clean [id] [--zones z1,z2] [--worktree <path>] [--base HEAD] [--message <msg>] [--verify-cmd <cmd>] [--audit-hash <h>] [--receipt] [--attest] [--sign] [--sign-key <path>] [--principal <id>] [--env-tag <tag>] [--gates <file>] [--push] [--no-rebase] [--allow-large] [--keep-worktree] [--owner <tok>] [--pid <n>] [--bind-pid] [--lease-ttl <ms>] [--remote <origin>] [--local] [--force] [--repo <dir>] [--json]
  ${progName} tower     status|clear|renew|handoff|check|run|land|log|fleet|remote|notam|release|serve [arg] [--repo <dir>] [--remote <origin>] [--local] [--global] [--root <dir>] [--host 127.0.0.1] [--port 4720] [--token <secret>] [--zones z1,z2] [--upstream u1,u2] [--replace id1,id2] [--owner <tok>] [--to <id>] [--to-owner <tok>] [--pid <n>] [--bind-pid] [--lease-ttl <ms>] [--max-hold <ms>] [--wait] [--no-wait] [--wait-timeout <ms>] [--poll-ms <ms>] [--message <msg>] [--verify-cmd <cmd>] [--audit-hash <h>] [--receipt] [--attest] [--sign] [--sign-key <path>] [--principal <id>] [--env-tag <tag>] [--gates <file>] [--push] [--no-rebase] [--allow-large] [--limit <n>] [--flight <id>] [--prune-expired] [--all] [--max-depth <n>] [--strict] [--force] [--kind ADVISORY] [--json] [-- <cmd...>]
  ${progName} airspace  check|prove|compile|run <airspace.fbw|ir.json> [--root <dir>] [--out <file>] [--tla <dir>] [--smt <file.smt2>] [--adapter shell|dry-run] [--apply] [--no-soak] [--strict-map] [--require-proof] [--log <dir>] [--json]`);
}

export async function main(
  argv: readonly string[] = process.argv,
  cliMeta: { readonly progName?: string } = {}
): Promise<number> {
  const progName = cliMeta.progName ?? 'git fly';
  let jsonOutput = argv.includes('--json');
  try {
    const parsed = parseCliArgs(argv);
    let { cmd, positional } = parsed;
    const { passthrough, opts } = parsed;
    jsonOutput = opts.json;

    // Ergonomic `git fly <flight.fbw>` / `git fly <mission.airspace.fbw>` shorthand
    if (cmd.endsWith('.airspace.fbw')) {
      positional = ['run', cmd, ...positional];
      cmd = 'airspace';
    } else if (cmd.endsWith('.fbw') && !cmd.endsWith('.map.fbw') && !cmd.endsWith('.envelope.fbw')) {
      positional = [cmd, ...positional];
      cmd = 'run';
    }

    if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
      if (opts.json) {
        console.log(JSON.stringify({ name: '@yneves/fbw', version: FBW_VERSION, minor: FBW_MINOR_VERSION }, null, 2));
      } else {
        console.log(`@yneves/fbw ${FBW_VERSION}`);
      }
      return 0;
    }

    if (cmd !== 'help' && cmd !== '--help' && cmd !== '-h') {
      const { checkExcludedRepoPath } = await import('./tower.ts');
      const reposToCheck: string[] = [];
      if (cmd === 'tower' && positional[0] === 'fleet' && opts.root) {
        reposToCheck.push(opts.root);
      } else {
        reposToCheck.push(cmd === 'init' ? (positional[0] ?? opts.repo) : opts.repo);
      }
      if (cmd === 'airspace' && opts.root) {
        reposToCheck.push(opts.root);
      }
      for (const repoToCheck of reposToCheck) {
        const excl = checkExcludedRepoPath(repoToCheck);
        if (excl.excluded) {
          throw new FbwError(
            'E_EXCLUDED_REPO',
            `Repository "${path.resolve(repoToCheck)}" is excluded by ${excl.source} (rule: "${excl.matchedRule}"); refusing to run ${progName} ${cmd}`
          );
        }
      }
    }

    if (cmd === 'init') {
      const { initRepository } = await import('./init.ts');
      const targetRepo = positional[0] ?? opts.repo;
      const res = initRepository({
        repoRoot: targetRepo,
        agent: opts.agent,
        coldAgent: opts.coldAgent,
        outDir: opts.outDir,
        force: opts.force,
        installHooks: opts.hooks,
        syncGitAttributes: opts.gitAttributes,
        attest: opts.attest,
        ciVerify: opts.ciVerify,
        signKey: opts.signKey ?? undefined,
        principal: opts.principal ?? undefined,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `FBW INIT ${res.ok ? 'OK' : 'WARN'}  repo=${res.repoRoot}  map=${res.mapName}  zones=${res.zones.length}  files=${res.groundingFileCount}  undeclared=${res.undeclaredEdges}  agent=${res.agent}  cold=${res.coldAgent}`
        );
        for (const f of res.filesWritten) console.log(`  + ${f}`);
        for (const f of res.filesSkipped) console.log(`  = ${f} (kept; pass --force to overwrite)`);
        if (res.hooksInstalled && res.hooksInstalled.length > 0) {
          console.log(`  + git hooks: ${res.hooksInstalled.join(', ')}`);
        }
        if (res.gitAttributesUpdated) console.log('  + .gitattributes (zone & lock attributes synced)');
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'attest') {
      const { attestCommit, loadGatesConfig, resolveEffectiveFbwDir, syncNotesWithRemote } = await import('./git-native.ts');
      const rev = positional[0] ?? 'HEAD';
      const gatesConfig = opts.attestCmd && !opts.gatesPath ? null : loadGatesConfig(opts.repo, opts.gatesPath);
      let compiledMap: CompiledMap | null = null;
      const mapCandidate = opts.map ?? gatesConfig?.map ?? null;
      if (mapCandidate) {
        const absMap = path.resolve(opts.repo, mapCandidate);
        if (fs.existsSync(absMap)) {
          compiledMap = await loadAuthoritativeMap(absMap, null, null, opts.repo);
        }
      } else if (gatesConfig?.gates.some((g) => g.zones && g.zones.length > 0)) {
        const effDir = resolveEffectiveFbwDir(opts.repo, opts.outDirExplicit ? opts.outDir : null);
        const defaultMap = path.join(path.resolve(opts.repo), effDir, 'repo.map.fbw');
        if (fs.existsSync(defaultMap)) {
          compiledMap = await loadAuthoritativeMap(defaultMap, null, null, opts.repo);
        }
      }
      const shouldSign = opts.noSign ? false : Boolean(opts.sign || gatesConfig?.requireSigned);
      const effectiveOwner = opts.owner ?? (process.env['FBW_SESSION_ID']?.trim() || null);
      const res = attestCommit(opts.repo, rev, {
        cmd: opts.attestCmd,
        gatesConfig,
        compiledMap,
        allGates: opts.allGates,
        sign: shouldSign,
        signKey: opts.signKey,
        principal: opts.principal,
        envTag: opts.envTag,
        auditHash: opts.auditHash,
        owner: effectiveOwner,
        writeNote: !opts.noGitNotes,
        quiet: opts.json,
      });
      let notesSynced = false;
      if (res.ok && opts.pushNotes && res.noteWritten) {
        const { resolveEffectiveTowerRemote } = await import('./tower.ts');
        let resolved = resolveEffectiveTowerRemote(opts.repo, {
          cliRemote: opts.remote,
          forceLocal: opts.forceLocal,
        });
        if (!resolved.remote && !opts.forceLocal) {
          resolved = resolveEffectiveTowerRemote(opts.repo, { cliRemote: 'auto' });
        }
        if (resolved.remote) {
          const syncRes = syncNotesWithRemote(opts.repo, resolved.remote);
          notesSynced = syncRes.ok && syncRes.pushed;
          if (!syncRes.ok && !opts.json) {
            console.error(`[git-fly attest] WARN: failed syncing refs/notes/fbw to ${resolved.remote}: ${syncRes.error ?? 'unknown error'}`);
          }
        }
      }
      if (opts.json) {
        console.log(JSON.stringify({ ...res, notesSynced }, null, 2));
      } else if (res.ok) {
        const gateSummary = res.gatesRun.map((g) => `${g.id}:${g.exitCode}`).join(', ');
        console.log(
          `[ATTEST OK] commit=${res.commitSha.slice(0, 12)}  tree=${res.treeSha.slice(0, 12)}  gates=[${gateSummary}]  signed=${res.signed}${res.signer ? `(${res.signer})` : ''}${notesSynced ? '  notes=synced' : ''}`
        );
      } else {
        console.error(`[ATTEST FAIL] commit=${res.commitSha.slice(0, 12)}  ${res.error ?? 'verification gate failed'}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'verify') {
      const { fetchNotesFromRemote, loadGatesConfig, verifyCommitRange } = await import('./git-native.ts');
      const range = positional[0] ?? 'HEAD';
      if (opts.remote || opts.fetchNotes) {
        const { resolveEffectiveTowerRemote } = await import('./tower.ts');
        let resolved = resolveEffectiveTowerRemote(opts.repo, {
          cliRemote: opts.remote,
          forceLocal: opts.forceLocal,
        });
        if (!resolved.remote && opts.fetchNotes && !opts.forceLocal) {
          resolved = resolveEffectiveTowerRemote(opts.repo, { cliRemote: 'auto' });
        }
        if (resolved.remote) {
          const noteRes = fetchNotesFromRemote(opts.repo, resolved.remote);
          if (!noteRes.ok && !opts.json) {
            console.error(`[git-fly verify] WARN: failed fetching refs/notes/fbw from ${resolved.remote}: ${noteRes.error ?? 'unknown error'}`);
          }
        }
      }
      const gatesConfig = loadGatesConfig(opts.repo, opts.gatesPath);
      const mapArgForVerify = opts.map ?? gatesConfig?.map ?? null;
      const policy = await loadOptionalRepoPolicy(opts.repo, opts.envelope, mapArgForVerify, opts.outDirExplicit ? opts.outDir : null);
      const res = verifyCommitRange(opts.repo, range, {
        locks: policy.locks,
        measureLoc: policy.measureLoc,
        compiledMap: policy.compiledMap,
        requireProof: opts.requireProof,
        allowOverride: opts.allowOverride,
        requireSigned: opts.requireSigned,
        allowedSignersPath: opts.allowedSigners,
        gatesConfig,
        requireCmd: opts.requireCmd,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `VERIFY ${res.ok ? 'PASS' : 'FAIL'}  range=${res.range}  commits=${res.commitsChecked}  proven=${res.provenCommits}  failed=${res.failedCommits}` +
            (res.mapGrounded !== null ? `  map=${res.mapGrounded ? 'GROUNDED' : 'DRIFT'}` : '')
        );
        for (const c of res.results) {
          console.log(
            `  [${c.ok ? 'PASS' : 'FAIL'}] ${c.shortSha}  ${c.subject}  (trailers=${c.hasTrailers ? 'yes' : 'no'}, note=${c.hasNote ? 'yes' : 'no'}, loc=${c.diffLoc})`
          );
          for (const e of c.errors) console.error(`         ! ${e}`);
        }
        if (res.mapError) console.error(`  ! ${res.mapError}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'hooks') {
      const { getGitHooksStatus, installGitHooks, runPreCommitGuard, runPrePushGuard, uninstallGitHooks } = await import(
        './git-native.ts'
      );
      const sub = positional[0] ?? 'status';
      if (sub === 'install') {
        const { resolveEffectiveFbwDir } = await import('./git-native.ts');
        const effOutDir = resolveEffectiveFbwDir(opts.repo, opts.outDirExplicit ? opts.outDir : null);
        const policy = await loadOptionalRepoPolicy(opts.repo, opts.envelope, opts.map, effOutDir);
        const res = installGitHooks(
          {
            repoRoot: opts.repo,
            force: opts.force,
            syncGitAttributes: opts.gitAttributes,
            fbwDir: effOutDir,
          },
          policy.compiledMap,
          policy.locks
        );
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(
            `HOOKS INSTALLED  dir=${res.hooksDir}  installed=[${res.installed.join(', ')}]  skipped=[${res.skipped.join(', ')}]  gitattributes=${res.gitAttributesUpdated}`
          );
        }
        return 0;
      }
      if (sub === 'status') {
        const st = getGitHooksStatus(opts.repo);
        if (opts.json) console.log(JSON.stringify(st, null, 2));
        else {
          console.log(
            `HOOKS STATUS  dir=${st.hooksDir}  pre-commit=${st.preCommitInstalled}  pre-push=${st.prePushInstalled}  gitattributes=${st.gitAttributesManaged}`
          );
        }
        return 0;
      }
      if (sub === 'uninstall') {
        const res = uninstallGitHooks(opts.repo);
        if (opts.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`HOOKS UNINSTALLED  removed=[${res.removed.join(', ')}]  kept=[${res.kept.join(', ')}]`);
        return 0;
      }
      if (sub === 'pre-commit') {
        const policy = await loadOptionalRepoPolicy(opts.repo, opts.envelope, opts.map, opts.outDirExplicit ? opts.outDir : null);
        const res = runPreCommitGuard(opts.repo, { ...policy, strictMap: opts.strictMap, strictLoc: opts.strictLoc });
        if (opts.json) console.log(JSON.stringify(res, null, 2));
        else {
          for (const w of res.warnings ?? []) console.error(`[git-fly pre-commit] WARN: ${w}`);
          if (!res.ok) {
            for (const e of res.errors) console.error(`[git-fly pre-commit] ${e}`);
          }
        }
        return res.ok ? 0 : 1;
      }
      if (sub === 'pre-push') {
        const policy = await loadOptionalRepoPolicy(opts.repo, opts.envelope, opts.map, opts.outDirExplicit ? opts.outDir : null);
        let stdinText: string | undefined;
        if (!process.stdin.isTTY) {
          try {
            stdinText = fs.readFileSync(0, 'utf8');
          } catch {
            stdinText = undefined;
          }
        }
        const { resolveEffectiveTowerRemote } = await import('./tower.ts');
        const effectiveRemote =
          resolveEffectiveTowerRemote(opts.repo, { cliRemote: opts.remote, forceLocal: opts.forceLocal }).remote ?? undefined;
        const res = runPrePushGuard(opts.repo, {
          remote: effectiveRemote,
          locks: policy.locks,
          measureLoc: policy.measureLoc,
          compiledMap: policy.compiledMap,
          requireProof: opts.requireProof,
          stdinText,
        });
        if (opts.json) console.log(JSON.stringify(res, null, 2));
        else if (!res.ok) {
          for (const e of res.errors) console.error(`[git-fly pre-push] ${e}`);
        }
        return res.ok ? 0 : 1;
      }
      throw new FbwError('E_CLI', `Unknown hooks subcommand "${sub}" (expected install, status, uninstall, pre-commit, pre-push)`);
    }

    const firstTarget = positional[0];
    if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
      printHelp(progName);
      return 0;
    }
    if (!firstTarget && cmd !== 'tower' && cmd !== 'lane') {
      printHelp(progName);
      return 1;
    }

    const effectiveOwner = opts.owner ?? (process.env['FBW_SESSION_ID']?.trim() || null);
    const effectivePid = opts.pid ?? (opts.bindPid ? process.pid : undefined);
    const resolvePushRemote = (repoDir: string, towerRemote: string | null): string | null => {
      if (towerRemote) return towerRemote;
      try {
        const br = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: repoDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (br && br !== 'HEAD') {
          const brRemote = execFileSync('git', ['config', '--get', `branch.${br}.remote`], {
            cwd: repoDir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          if (brRemote) return brRemote;
        }
      } catch {}
      try {
        const originUrl = execFileSync('git', ['config', '--get', 'remote.origin.url'], {
          cwd: repoDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (originUrl) return 'origin';
      } catch {}
      return null;
    };

    const resolveUpstreamRemoteAndBranch = (
      repoDir: string
    ): { readonly remote: string; readonly branch: string } | null => {
      try {
        const cur = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: repoDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (cur && cur !== 'HEAD') {
          const remote = execFileSync('git', ['config', '--get', `branch.${cur}.remote`], {
            cwd: repoDir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          const merge = execFileSync('git', ['config', '--get', `branch.${cur}.merge`], {
            cwd: repoDir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          if (remote && merge) {
            const branch = merge.startsWith('refs/heads/') ? merge.slice('refs/heads/'.length) : merge;
            if (branch) return { remote, branch };
          }
        }
      } catch {}
      try {
        const upstream = execFileSync('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], {
          cwd: repoDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        const slash = upstream.indexOf('/');
        if (slash > 0 && slash < upstream.length - 1) {
          return { remote: upstream.slice(0, slash), branch: upstream.slice(slash + 1) };
        }
      } catch {}
      return null;
    };

    if (cmd === 'lane') {
      const {
        buildGitSshMuxEnv,
        ControlTower,
        GitRemoteCasTowerStore,
        isBlanketTopLevelZone,
        resolveCanonicalRepoRoot,
        resolveEffectiveTowerRemote,
        validateLaneId,
        WorktreeLaneRegistry,
      } = await import('./tower.ts');
      const sub = firstTarget ?? 'list';
      const canonicalRepo = resolveCanonicalRepoRoot(opts.repo);
      const resolvedTowerRemote = resolveEffectiveTowerRemote(canonicalRepo, {
        cliRemote: opts.remote,
        forceLocal: opts.forceLocal,
      });
      const tower = resolvedTowerRemote.remote
        ? new ControlTower(canonicalRepo, new GitRemoteCasTowerStore(canonicalRepo, { remote: resolvedTowerRemote.remote }))
        : new ControlTower(canonicalRepo);
      const registry = new WorktreeLaneRegistry(canonicalRepo);

      const runGitIn = (
        cwd: string,
        args: string[],
        inheritIo: boolean,
        extraEnv?: Record<string, string>
      ): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } => {
        try {
          const baseEnv = extraEnv ? { ...process.env, ...extraEnv } : process.env;
          const isRemoteOp = args[0] === 'pull' || args[0] === 'push' || args[0] === 'fetch';
          const out = execFileSync('git', args, {
            cwd,
            env: isRemoteOp ? buildGitSshMuxEnv(baseEnv) : baseEnv,
            encoding: 'utf8',
            stdio: inheritIo ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
          });
          return { ok: true, stdout: out ?? '', stderr: '' };
        } catch (err) {
          const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
          return { ok: false, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? e.message ?? '') };
        }
      };

      if (sub === 'list') {
        const lanes = registry.list();
        const status = tower.getStatus();
        const activeByFlight = new Map(status.clearances.map((c) => [c.flightId, c]));
        const enriched = lanes.map((l) => {
          const clr = activeByFlight.get(l.id) ?? null;
          return {
            ...l,
            existsOnDisk: fs.existsSync(l.worktreePath),
            clearanceActive: clr !== null,
            clearanceExpiresAt: clr?.expiresAt ?? null,
          };
        });
        if (opts.json) {
          console.log(JSON.stringify({ repoRoot: canonicalRepo, lanes: enriched }, null, 2));
        } else if (enriched.length === 0) {
          console.log(`LANES  repo=${canonicalRepo}  count=0`);
        } else {
          console.log(`LANES  repo=${canonicalRepo}  count=${enriched.length}`);
          for (const l of enriched) {
            console.log(
              `  [${l.clearanceActive ? 'ACTIVE' : 'EXPIRED'}] ${l.id}  branch=${l.branch}  zones=[${l.zones.join(', ')}]${l.owner ? `  owner=${l.owner}` : ''}  worktree=${l.worktreePath}`
            );
          }
        }
        return 0;
      }

      if (sub === 'open') {
        const laneId = validateLaneId(positional[1] ?? '');
        if (opts.zones.length === 0) {
          throw new FbwError('E_CLI', `${progName} lane open requires --zones <f1,f2>`);
        }
        if (registry.get(laneId)) {
          throw new FbwError('E_TOWER_CONFLICT', `Lane "${laneId}" already exists (run "${progName} lane clean ${laneId}" first)`);
        }
        if (!opts.json) {
          const blanket = opts.zones.filter((z) => isBlanketTopLevelZone(z));
          if (blanket.length > 0) {
            console.error(
              `[ADVISORY] Blanket top-level zone(s) [${blanket.join(', ')}] serialize the entire directory; prefer exact file paths or leaf directories.`
            );
          }
        }
        const baseBranchRes = runGitIn(canonicalRepo, ['rev-parse', '--abbrev-ref', 'HEAD'], false);
        const baseBranch = baseBranchRes.ok ? baseBranchRes.stdout.trim() : 'main';
        const baseShaRes = runGitIn(canonicalRepo, ['rev-parse', '--verify', `${opts.base}^{commit}`], false);
        if (!baseShaRes.ok) {
          throw new FbwError('E_CLI', `Cannot resolve base commit "${opts.base}": ${baseShaRes.stderr.trim()}`);
        }
        const baseSha = baseShaRes.stdout.trim();
        const req = {
          flightId: laneId,
          flightName: laneId,
          irHash: '0'.repeat(64),
          mapHash: null,
          zones: opts.zones,
          upstreamZones: opts.upstream,
          baseSha,
          ...(opts.leaseTtlMs !== undefined ? { ttlMs: opts.leaseTtlMs } : {}),
          ...(effectiveOwner ? { owner: effectiveOwner } : {}),
          ...(effectivePid !== undefined ? { ownerPid: effectivePid } : {}),
        };
        const decision = !opts.noWait
          ? await tower.waitForClearance(req, { timeoutMs: opts.waitTimeoutMs, pollMs: opts.pollMs })
          : tower.requestClearance(req);
        if (decision.decision !== 'CLEARED' || !decision.clearance) {
          if (opts.json) console.log(JSON.stringify({ ok: false, decision }, null, 2));
          else console.error(`[${decision.decision}] lane=${laneId}  ${decision.reason}`);
          return 1;
        }
        const wtPath = path.join(registry.lanesBaseDir, laneId);
        const branch = `fbw-lane/${laneId}`;
        fs.mkdirSync(registry.lanesBaseDir, { recursive: true });
        const wtRes = runGitIn(canonicalRepo, ['worktree', 'add', '-b', branch, wtPath, baseSha], false);
        if (!wtRes.ok) {
          tower.releaseClearance(laneId, 'RELEASED', null, [], { owner: effectiveOwner, force: true });
          throw new FbwError('E_CLI', `Failed to create lane worktree at ${wtPath}: ${wtRes.stderr.trim()}`);
        }
        const record = {
          id: laneId,
          branch,
          worktreePath: wtPath,
          baseBranch,
          baseSha,
          zones: decision.clearance.zones,
          owner: effectiveOwner,
          clearanceId: decision.clearance.id,
          createdAt: new Date().toISOString(),
        };
        registry.upsert(record);
        if (opts.json) {
          console.log(JSON.stringify({ ok: true, lane: record, clearance: decision.clearance }, null, 2));
        } else {
          console.log(
            `[LANE OPEN] id=${laneId}  branch=${branch}  clearance=${decision.clearance.id}  zones=[${record.zones.join(', ')}]  worktree=${wtPath}`
          );
        }
        return 0;
      }

      if (sub === 'adopt') {
        const laneId = validateLaneId(positional[1] ?? '');
        if (opts.zones.length === 0) {
          throw new FbwError('E_CLI', `${progName} lane adopt requires --zones <f1,f2>`);
        }
        if (registry.get(laneId)) {
          throw new FbwError('E_TOWER_CONFLICT', `Lane "${laneId}" already exists (run "${progName} lane clean ${laneId}" first)`);
        }
        const resolvedRepoArg = fs.existsSync(path.resolve(opts.repo))
          ? fs.realpathSync(path.resolve(opts.repo))
          : path.resolve(opts.repo);
        const realCanonical = fs.existsSync(canonicalRepo) ? fs.realpathSync(canonicalRepo) : canonicalRepo;
        const rawWt = opts.worktreePath
          ? path.resolve(opts.worktreePath)
          : resolvedRepoArg !== realCanonical
            ? resolvedRepoArg
            : null;
        if (!rawWt) {
          throw new FbwError('E_CLI', `${progName} lane adopt requires --worktree <path> (or run from inside a linked git worktree)`);
        }
        if (!fs.existsSync(rawWt) || !fs.statSync(rawWt).isDirectory()) {
          throw new FbwError('E_CLI', `Worktree path does not exist: ${rawWt}`);
        }
        const rawRealWt = fs.realpathSync(rawWt);
        const toplevelRes = runGitIn(rawRealWt, ['rev-parse', '--show-toplevel'], false);
        if (!toplevelRes.ok || !toplevelRes.stdout.trim()) {
          throw new FbwError('E_CLI', `Path "${rawRealWt}" is not inside a git worktree`);
        }
        const realWt = fs.realpathSync(toplevelRes.stdout.trim());
        const gitPointerPath = path.join(realWt, '.git');
        const isLinkedWorktree = fs.existsSync(gitPointerPath) && fs.statSync(gitPointerPath).isFile();
        if (realWt === realCanonical || !isLinkedWorktree) {
          throw new FbwError(
            'E_CLI',
            `Cannot adopt primary repository path "${rawRealWt}" as a lane; pass an actual linked git worktree`
          );
        }
        const wtCanonicalRaw = resolveCanonicalRepoRoot(realWt);
        const wtCanonical = fs.existsSync(wtCanonicalRaw) ? fs.realpathSync(wtCanonicalRaw) : wtCanonicalRaw;
        if (wtCanonical !== realCanonical) {
          throw new FbwError('E_CLI', `Worktree "${realWt}" does not belong to canonical repository "${realCanonical}"`);
        }
        if (!opts.json) {
          const blanket = opts.zones.filter((z) => isBlanketTopLevelZone(z));
          if (blanket.length > 0) {
            console.error(
              `[ADVISORY] Blanket top-level zone(s) [${blanket.join(', ')}] serialize the entire directory; prefer exact file paths or leaf directories.`
            );
          }
        }
        const wtBranchRes = runGitIn(realWt, ['rev-parse', '--abbrev-ref', 'HEAD'], false);
        const branch = wtBranchRes.ok && wtBranchRes.stdout.trim() ? wtBranchRes.stdout.trim() : 'HEAD';
        const baseBranchRes = runGitIn(canonicalRepo, ['rev-parse', '--abbrev-ref', 'HEAD'], false);
        const baseBranch = baseBranchRes.ok && baseBranchRes.stdout.trim() ? baseBranchRes.stdout.trim() : 'main';
        let baseSha = '';
        if (opts.baseExplicit) {
          const baseShaRes = runGitIn(realWt, ['rev-parse', '--verify', `${opts.base}^{commit}`], false);
          if (!baseShaRes.ok) {
            throw new FbwError('E_CLI', `Cannot resolve base commit "${opts.base}": ${baseShaRes.stderr.trim()}`);
          }
          baseSha = baseShaRes.stdout.trim();
        } else {
          const mbRes = runGitIn(realWt, ['merge-base', 'HEAD', baseBranch], false);
          const fallbackRes = runGitIn(canonicalRepo, ['rev-parse', '--verify', 'HEAD^{commit}'], false);
          baseSha = (mbRes.ok ? mbRes.stdout.trim() : '') || (fallbackRes.ok ? fallbackRes.stdout.trim() : '');
          if (!baseSha) {
            throw new FbwError('E_CLI', `Cannot determine base commit for adopted worktree "${realWt}"`);
          }
        }
        const req = {
          flightId: laneId,
          flightName: laneId,
          irHash: '0'.repeat(64),
          mapHash: null,
          zones: opts.zones,
          upstreamZones: opts.upstream,
          baseSha,
          ...(opts.leaseTtlMs !== undefined ? { ttlMs: opts.leaseTtlMs } : {}),
          ...(effectiveOwner ? { owner: effectiveOwner } : {}),
          ...(effectivePid !== undefined ? { ownerPid: effectivePid } : {}),
        };
        const decision = !opts.noWait
          ? await tower.waitForClearance(req, { timeoutMs: opts.waitTimeoutMs, pollMs: opts.pollMs })
          : tower.requestClearance(req);
        if (decision.decision !== 'CLEARED' || !decision.clearance) {
          if (opts.json) console.log(JSON.stringify({ ok: false, decision }, null, 2));
          else console.error(`[${decision.decision}] lane=${laneId}  zones=[${opts.zones.join(', ')}]  ${decision.reason}`);
          return 1;
        }
        const rec = {
          id: laneId,
          branch,
          worktreePath: realWt,
          baseBranch,
          baseSha,
          zones: [...opts.zones],
          owner: effectiveOwner,
          clearanceId: decision.clearance?.id ?? null,
          createdAt: new Date().toISOString(),
          adopted: true,
        };
        registry.upsert(rec);
        if (opts.json) {
          console.log(JSON.stringify({ ok: true, lane: rec, clearance: decision.clearance }, null, 2));
        } else {
          console.log(
            `[LANE ADOPTED] id=${laneId}  branch=${branch}  worktree=${realWt}  zones=[${opts.zones.join(', ')}]  clearance=${rec.clearanceId ?? 'none'}`
          );
        }
        return 0;
      }

      if (sub === 'clean') {
        const laneId = validateLaneId(positional[1] ?? '');
        const lane = registry.get(laneId);
        if (lane && lane.owner && !opts.force && effectiveOwner !== lane.owner) {
          throw new FbwError(
            'E_TOWER_CONFLICT',
            `Ownership mismatch: lane "${laneId}" is owned by "${lane.owner}" (pass matching --owner or --force)`
          );
        }
        const wtPath = lane?.worktreePath ?? path.join(registry.lanesBaseDir, laneId);
        const branch = lane?.branch ?? `fbw-lane/${laneId}`;
        const preserveAdopted = Boolean(lane?.adopted && !opts.force);
        if (!preserveAdopted) {
          if (fs.existsSync(wtPath)) {
            runGitIn(canonicalRepo, ['worktree', 'remove', '--force', wtPath], false);
            if (fs.existsSync(wtPath)) fs.rmSync(wtPath, { recursive: true, force: true });
          }
          runGitIn(canonicalRepo, ['worktree', 'prune'], false);
          runGitIn(canonicalRepo, ['branch', '-D', branch], false);
        }
        registry.remove(laneId);
        tower.releaseClearance(laneId, 'RELEASED', null, [], { owner: effectiveOwner, force: opts.force });
        if (opts.json) {
          console.log(JSON.stringify({ ok: true, id: laneId, cleaned: true, worktreePreserved: preserveAdopted }, null, 2));
        } else {
          console.log(`[LANE CLEANED] id=${laneId}  branch=${branch}${preserveAdopted ? '  worktree=preserved (adopted)' : ''}`);
        }
        return 0;
      }

      if (sub === 'land') {
        const laneId = validateLaneId(positional[1] ?? '');
        const commitMsg = opts.message ?? opts.map;
        if (!commitMsg || commitMsg.trim().length === 0) {
          throw new FbwError('E_CLI', `${progName} lane land requires --message "<msg>" (or -m "<msg>")`);
        }
        const lane = registry.get(laneId);
        if (!lane) {
          throw new FbwError('E_CLI', `Unknown lane "${laneId}" (run "${progName} lane list" to inspect active lanes)`);
        }
        if (lane.owner && !opts.force && effectiveOwner !== lane.owner) {
          throw new FbwError(
            'E_TOWER_CONFLICT',
            `Ownership mismatch: lane "${laneId}" is owned by "${lane.owner}" (pass matching --owner or --force)`
          );
        }
        if (!fs.existsSync(lane.worktreePath)) {
          throw new FbwError('E_CLI', `Lane "${laneId}" worktree missing at ${lane.worktreePath}`);
        }
        const zones = opts.zones.length > 0 ? opts.zones : lane.zones;
        const effectiveTtlMs = opts.leaseTtlMs ?? 300_000;
        // ControlTower.requestClearance preserves existing same-flight ownerPid atomically when req.ownerPid is undefined,
        // avoiding an extra remote-CAS getStatus() round-trip before landing.
        const req = {
          flightId: laneId,
          flightName: laneId,
          irHash: '0'.repeat(64),
          mapHash: null,
          zones,
          upstreamZones: opts.upstream,
          baseSha: lane.baseSha,
          ttlMs: effectiveTtlMs,
          ...(effectiveOwner ? { owner: effectiveOwner } : {}),
          ...(effectivePid !== undefined ? { ownerPid: effectivePid } : {}),
          ...(opts.force ? { forceReplace: true } : {}),
        };
        const decision = !opts.noWait
          ? await tower.waitForClearance(req, { timeoutMs: opts.waitTimeoutMs, pollMs: opts.pollMs })
          : tower.requestClearance(req);
        if (decision.decision !== 'CLEARED' || !decision.clearance) {
          if (opts.json) console.log(JSON.stringify({ ok: false, decision }, null, 2));
          else console.error(`[${decision.decision}] lane=${laneId}  ${decision.reason}`);
          return 1;
        }
        const heartbeatMs = Math.max(1_000, Math.min(Math.floor(effectiveTtlMs / 3), 60_000));
        const heartbeat = setInterval(() => {
          try {
            tower.renewClearanceDetailed(laneId, effectiveTtlMs, { force: true });
          } catch {}
        }, heartbeatMs);
        heartbeat.unref();

        let landedSha: string | null = null;
        try {
          // 1. Strict map-check inside lane worktree if .fly/repo.map.fbw (or legacy fbw/repo.map.fbw) exists
          let mapHash: string | null = null;
          const { resolveEffectiveFbwDir } = await import('./git-native.ts');
          const effLaneDir = resolveEffectiveFbwDir(lane.worktreePath, opts.outDirExplicit ? opts.outDir : null);
          const mapFile = path.join(lane.worktreePath, effLaneDir, 'repo.map.fbw');
          const hasMapFile = fs.existsSync(mapFile);
          if (hasMapFile) {
            const compiledMap = await loadAuthoritativeMap(mapFile, null, null, lane.worktreePath);
            const { groundMapToRepo } = await import('./map.ts');
            const ground = groundMapToRepo(compiledMap, lane.worktreePath, { strict: true });
            if (!ground.ok) {
              if (opts.json) console.log(JSON.stringify({ ok: false, step: 'map-check', diagnostics: ground.diagnostics }, null, 2));
              else console.error(formatDiagnostics(ground.diagnostics));
              return 1;
            }
            mapHash = compiledMap.mapHash;
          }

          // 2. Optional --verify-cmd gate inside lane worktree
          let verifyExitCode: number | null = null;
          if (opts.verifyCmd) {
            try {
              execFileSync('sh', ['-c', opts.verifyCmd], {
                cwd: lane.worktreePath,
                stdio: opts.json ? 'pipe' : 'inherit',
              });
              verifyExitCode = 0;
            } catch (err) {
              const code = (err as { status?: number } | null)?.status ?? 1;
              if (opts.json) console.log(JSON.stringify({ ok: false, step: 'verify-cmd', exitCode: code }, null, 2));
              else console.error(`[git-fly lane land] --verify-cmd exited with code ${code}`);
              return 1;
            }
          }

          // 3. Emit zero-DSL receipt trailers automatically when repo map exists or --receipt/--attest/--sign/--verify-cmd/--audit-hash is passed
          const wantReceipt = Boolean(opts.receipt || opts.attest || opts.sign || opts.verifyCmd || opts.auditHash || hasMapFile);
          let finalMsg = commitMsg;
          if (wantReceipt) {
            const { formatReceiptTrailers } = await import('./git-native.ts');
            const trailers = formatReceiptTrailers({
              clearanceId: decision.clearance.id,
              mapHash,
              auditHash: opts.auditHash,
            });
            if (trailers) finalMsg = `${commitMsg.trimEnd()}\n\n${trailers}`;
          }

          // 4. Commit ONLY lane zones in the lane worktree (if there are uncommitted edits)
          const extraEnv = opts.allowLarge ? { FBW_ALLOW_LARGE_COMMIT: '1' } : undefined;
          const intentAdded: string[] = [];
          const untrackedRes = runGitIn(
            lane.worktreePath,
            ['ls-files', '--others', '--exclude-standard', '-z', '--', ...zones],
            false
          );
          if (untrackedRes.ok && untrackedRes.stdout) {
            for (const fp of untrackedRes.stdout.split('\0')) {
              if (fp) intentAdded.push(fp);
            }
          }
          if (intentAdded.length > 0) {
            const addRes = runGitIn(lane.worktreePath, ['add', '-N', '--', ...intentAdded], !opts.json, extraEnv);
            if (!addRes.ok) {
              if (opts.json) console.log(JSON.stringify({ ok: false, step: 'git add -N', error: addRes.stderr }, null, 2));
              else if (addRes.stderr) console.error(addRes.stderr.trim());
              return 1;
            }
          }
          const wtDirty = runGitIn(lane.worktreePath, ['status', '--porcelain', '--', ...zones], false);
          if (wtDirty.ok && wtDirty.stdout.trim().length > 0) {
            const commitRes = runGitIn(lane.worktreePath, ['commit', '--only', '-m', finalMsg, '--', ...zones], !opts.json, extraEnv);
            if (!commitRes.ok) {
              if (intentAdded.length > 0) runGitIn(lane.worktreePath, ['reset', '--', ...intentAdded], false);
              if (opts.json) console.log(JSON.stringify({ ok: false, step: 'git commit', error: commitRes.stderr || commitRes.stdout }, null, 2));
              else if (commitRes.stderr) console.error(commitRes.stderr.trim());
              return 1;
            }
          }
          const laneCommitsRes = runGitIn(lane.worktreePath, ['rev-list', '--reverse', `${lane.baseSha}..HEAD`], false);
          const laneCommits = laneCommitsRes.ok ? laneCommitsRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
          if (laneCommits.length === 0) {
            if (opts.json) console.log(JSON.stringify({ ok: false, step: 'lane-commits', error: 'No commits or zone edits to land in lane' }, null, 2));
            else console.error(`[git-fly lane land] No commits or zone edits to land in lane "${laneId}".`);
            return 1;
          }

          // 5. Serialize landing onto primary branch under Tower runway lock
          const landResult = await tower.withRunwayLock(async () => {
            const cpRes = runGitIn(canonicalRepo, ['cherry-pick', ...laneCommits], !opts.json, extraEnv);
            if (!cpRes.ok) {
              runGitIn(canonicalRepo, ['cherry-pick', '--abort'], false);
              return { ok: false as const, step: 'git cherry-pick', aborted: true, error: cpRes.stderr || cpRes.stdout };
            }
            const upstream = resolveUpstreamRemoteAndBranch(canonicalRepo);
            if (!opts.noRebase && upstream) {
              // Always capture stdout/stderr so transport errors are reliably classified in both JSON and non-JSON modes
              const pullRes = runGitIn(
                canonicalRepo,
                ['pull', '--rebase', '--autostash', upstream.remote, upstream.branch],
                false,
                extraEnv
              );
              if (!pullRes.ok) {
                const errText = [pullRes.stderr, pullRes.stdout].filter(Boolean).join('\n').trim();
                const isTransport = isGitTransportFailure(errText);
                const abortRes = runGitIn(canonicalRepo, ['rebase', '--abort'], false);
                return {
                  ok: false as const,
                  step: isTransport ? 'git fetch/pull (transport)' : 'git pull --rebase',
                  aborted: abortRes.ok,
                  transportError: isTransport,
                  error: errText,
                };
              }
              if (!opts.json) {
                if (pullRes.stdout) process.stdout.write(pullRes.stdout);
                if (pullRes.stderr) process.stderr.write(pullRes.stderr);
              }
            }
            const headRes = runGitIn(canonicalRepo, ['rev-parse', 'HEAD'], false);
            const finalSha = headRes.ok ? headRes.stdout.trim() : null;
            if (finalSha && wantReceipt && !opts.noGitNotes) {
              if (opts.attest) {
                const { attestCommit, loadGatesConfig } = await import('./git-native.ts');
                const gatesConfig = opts.verifyCmd && !opts.gatesPath ? null : loadGatesConfig(canonicalRepo, opts.gatesPath);
                const mapForAttest = hasMapFile
                  ? await loadAuthoritativeMap(path.join(canonicalRepo, effLaneDir, 'repo.map.fbw'), null, null, canonicalRepo)
                  : gatesConfig?.map && fs.existsSync(path.resolve(canonicalRepo, gatesConfig.map))
                    ? await loadAuthoritativeMap(path.resolve(canonicalRepo, gatesConfig.map), null, null, canonicalRepo)
                    : null;
                const attRes = attestCommit(canonicalRepo, finalSha, {
                  cmd: opts.verifyCmd,
                  gatesConfig,
                  compiledMap: mapForAttest,
                  allGates: opts.allGates,
                  sign: !opts.noSign && Boolean(opts.sign || gatesConfig?.requireSigned),
                  signKey: opts.signKey,
                  principal: opts.principal,
                  envTag: opts.envTag,
                  flight: laneId,
                  clearanceId: decision.clearance!.id,
                  zones,
                  auditHash: opts.auditHash,
                  owner: effectiveOwner,
                  writeNote: true,
                  quiet: opts.json,
                });
                if (!attRes.ok) {
                  return { ok: false as const, step: 'attest', aborted: false, error: attRes.error ?? 'Attestation gate failed' };
                }
              } else {
                const { computeCmdSha256, signReceiptPayload, writeCommitReceiptNote } = await import('./git-native.ts');
                const treeRes = runGitIn(canonicalRepo, ['rev-parse', `${finalSha}^{tree}`], false);
                const treeSha = treeRes.ok ? treeRes.stdout.trim() : null;
                let payload = {
                  schema: 'fbw-receipt/v1' as const,
                  flight: laneId,
                  clearanceId: decision.clearance!.id,
                  commitSha: finalSha,
                  treeSha,
                  zones,
                  mapHash,
                  verifyCmd: opts.verifyCmd,
                  verifyExitCode,
                  auditHash: opts.auditHash,
                  owner: effectiveOwner,
                  ...(opts.envTag ? { envTag: opts.envTag } : {}),
                  ...(opts.verifyCmd && verifyExitCode !== null
                    ? {
                        gates: [
                          {
                            id: 'verify',
                            cmd: opts.verifyCmd,
                            cmdSha256: computeCmdSha256(opts.verifyCmd),
                            exitCode: verifyExitCode,
                            durationMs: 0,
                            ...(opts.envTag ? { envTag: opts.envTag } : {}),
                          },
                        ],
                      }
                    : {}),
                  landedAt: new Date().toISOString(),
                };
                if (opts.sign && !opts.noSign) {
                  payload = signReceiptPayload(payload, {
                    repoRoot: canonicalRepo,
                    signKey: opts.signKey,
                    principal: opts.principal,
                  }) as typeof payload;
                }
                writeCommitReceiptNote(canonicalRepo, finalSha, payload);
              }
            }
            let notesSynced = false;
            if (opts.push) {
              const pushRemoteForBranch = !upstream ? resolvePushRemote(canonicalRepo, resolvedTowerRemote.remote) : null;
              const pushArgs = upstream ? ['push'] : pushRemoteForBranch ? ['push', '-u', pushRemoteForBranch, 'HEAD'] : ['push'];
              const pushRes = runGitIn(canonicalRepo, pushArgs, !opts.json, extraEnv);
              if (!pushRes.ok) {
                return { ok: false as const, step: 'git push', aborted: false, error: pushRes.stderr || pushRes.stdout };
              }
              if (finalSha && wantReceipt && !opts.noGitNotes) {
                const pushRemote = resolvePushRemote(canonicalRepo, resolvedTowerRemote.remote);
                if (pushRemote) {
                  const { syncNotesWithRemote } = await import('./git-native.ts');
                  const syncRes = syncNotesWithRemote(canonicalRepo, pushRemote);
                  notesSynced = syncRes.ok && syncRes.pushed;
                  if (!syncRes.ok && !opts.json) {
                    console.error(`[git-fly lane land] WARN: failed syncing refs/notes/fbw to ${pushRemote}: ${syncRes.error ?? 'unknown error'}`);
                  }
                }
              }
            }
            return { ok: true as const, sha: finalSha, notesSynced };
          });

          if (!landResult.ok) {
            if (opts.json) console.log(JSON.stringify(landResult, null, 2));
            else if ('transportError' in landResult && landResult.transportError) {
              console.error(
                `[git-fly lane land] Remote fetch/pull failed due to Git transport/SSH error (commit preserved on primary branch; retry push once remote is reachable): ${landResult.error.trim()}`
              );
            } else {
              console.error(`[git-fly lane land] ${landResult.step} failed${landResult.aborted ? ' (cleanly aborted)' : ''}: ${landResult.error.trim()}`);
            }
            return 1;
          }

          landedSha = landResult.sha;
          const preserveAdopted = Boolean(lane.adopted && !opts.force);
          if (!opts.keepWorktree && !preserveAdopted) {
            runGitIn(canonicalRepo, ['worktree', 'remove', '--force', lane.worktreePath], false);
            if (fs.existsSync(lane.worktreePath)) fs.rmSync(lane.worktreePath, { recursive: true, force: true });
            runGitIn(canonicalRepo, ['worktree', 'prune'], false);
            runGitIn(canonicalRepo, ['branch', '-D', lane.branch], false);
          }
          if (!opts.keepWorktree || preserveAdopted) {
            registry.remove(laneId);
          }
          if (opts.json) {
            console.log(
              JSON.stringify(
                {
                  ok: true,
                  lane: laneId,
                  sha: landedSha,
                  zones,
                  receipt: wantReceipt && !opts.noGitNotes,
                  notesSynced: landResult.notesSynced,
                  pushed: opts.push,
                },
                null,
                2
              )
            );
          } else {
            console.log(
              `[LANE LANDED] id=${laneId}  sha=${landedSha?.slice(0, 8) ?? 'unknown'}  zones=[${zones.join(', ')}]${opts.push ? '  pushed=true' : ''}${landResult.notesSynced ? '  notes=synced' : ''}`
            );
          }
          return 0;
        } finally {
          clearInterval(heartbeat);
          if (landedSha) {
            tower.releaseClearance(laneId, 'LANDED', landedSha, zones, {
              owner: effectiveOwner,
              force: true,
            });
          }
        }
      }

      throw new FbwError('E_CLI', `Unknown lane subcommand "${sub}" (expected open, list, land, clean)`);
    }

    if (cmd === 'tower') {
      const {
        ControlTower,
        getCurrentHostId,
        GitRemoteCasTowerStore,
        isBlanketTopLevelZone,
        resolveEffectiveTowerRemote,
        scanTowerFleet,
        startTowerServer,
        validateGitRemoteName,
      } = await import('./tower.ts');
      const sub = firstTarget ?? 'status';
      const localHost = getCurrentHostId();

      if (sub === 'remote') {
        const arg = positional[1]?.trim() ?? '';
        const scopeFlag = opts.globalScope ? '--global' : '--local';
        if (arg) {
          const lower = arg.toLowerCase();
          if (lower === 'off' || lower === 'none' || lower === 'local' || lower === 'false') {
            if (opts.globalScope) {
              try {
                execFileSync('git', ['config', '--global', '--unset-all', 'fbw.towerRemote'], {
                  cwd: process.cwd(),
                  stdio: ['ignore', 'pipe', 'pipe'],
                });
              } catch {
                // Already unset (exit code 5) is idempotent
              }
            } else {
              // Persist an explicit repo-local `off` override so it shadows any global `fbw.towerRemote`
              execFileSync('git', ['config', '--local', 'fbw.towerRemote', 'off'], {
                cwd: opts.repo,
                stdio: ['ignore', 'pipe', 'pipe'],
              });
            }
          } else {
            const val = lower === 'auto' ? 'auto' : validateGitRemoteName(arg);
            execFileSync('git', ['config', scopeFlag, 'fbw.towerRemote', val], {
              cwd: opts.globalScope ? process.cwd() : opts.repo,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
          }
        }
        const resolved = resolveEffectiveTowerRemote(opts.repo, {
          cliRemote: opts.remote,
          forceLocal: opts.forceLocal,
        });
        if (opts.json) {
          console.log(JSON.stringify({ ok: true, scope: opts.globalScope ? 'global' : 'local', ...resolved }, null, 2));
        } else {
          console.log(
            `TOWER REMOTE  mode=${resolved.mode}  remote=${resolved.remote ?? 'none'}  configured=${resolved.configured ?? 'none'}  source=${resolved.source}`
          );
        }
        return 0;
      }

      if (sub === 'fleet') {
        const rootDir = opts.root ?? opts.repo;
        const entries = scanTowerFleet(rootDir, {
          pruneExpired: opts.pruneExpired,
          maxDepth: opts.maxDepth,
          remote: opts.remote,
          forceLocal: opts.forceLocal,
        });
        const shown = opts.all
          ? entries
          : entries.filter((e) => e.hasTowerState || e.clearances.length > 0 || e.waiters.length > 0 || Boolean(e.remoteError));
        if (opts.json) {
          console.log(JSON.stringify({ root: path.resolve(rootDir), totalRepos: entries.length, repos: shown }, null, 2));
        } else {
          console.log(`TOWER FLEET  root=${path.resolve(rootDir)}  scanned=${entries.length}  shown=${shown.length}`);
          for (const e of shown) {
            const flag = e.freezeCount > 0 ? `  FREEZE=${e.freezeCount}` : '';
            const modeTag = e.towerMode === 'remote' && e.remote ? `  remote=${e.remote}` : '';
            const errTag = e.remoteError ? `  ERR=${e.remoteError}` : '';
            console.log(
              `  ${e.repoRoot}  clearances=${e.clearances.length}  waiters=${e.waiters.length}  notams=${e.notams.length}${modeTag}${flag}  seq=${e.seq}${errTag}`
            );
            for (const c of e.clearances) {
              const hostTag = c.ownerHost && c.ownerHost !== localHost ? `@${c.ownerHost}` : '';
              console.log(`    [CLEARED] ${c.id}  flight=${c.flightId}${hostTag}${c.owner ? `  owner=${c.owner}` : ''}  zones=[${c.zones.join(', ')}]  expires=${c.expiresAt}`);
            }
            for (const w of e.waiters) {
              const hostTag = w.host && w.host !== localHost ? `@${w.host}` : '';
              console.log(`    [WAITING] ${w.id}  flight=${w.flightId}${hostTag}  zones=[${w.zones.join(', ')}]  pid=${w.pid}`);
            }
          }
        }
        return 0;
      }

      const resolvedTowerRemote = resolveEffectiveTowerRemote(opts.repo, {
        cliRemote: opts.remote,
        forceLocal: opts.forceLocal,
      });
      const tower = resolvedTowerRemote.remote
        ? new ControlTower(opts.repo, new GitRemoteCasTowerStore(opts.repo, { remote: resolvedTowerRemote.remote }))
        : new ControlTower(opts.repo);
      const formatBlockerSummary = (
        blockers: ReadonlyArray<{
          readonly flightId: string;
          readonly ownerHost?: string | null | undefined;
          readonly expiresAt: string;
          readonly acquiredAt: string;
          readonly initialAcquiredAtMs?: number | undefined;
        }>
      ): string => {
        const now = Date.now();
        return blockers
          .map((b) => {
            const startMs = b.initialAcquiredAtMs ?? (Date.parse(b.acquiredAt) || now);
            const heldSec = Math.max(0, Math.round((now - startMs) / 1000));
            const expShort = b.expiresAt.length >= 19 ? `${b.expiresAt.slice(11, 19)}Z` : b.expiresAt;
            const hostTag = b.ownerHost && b.ownerHost !== localHost ? `@${b.ownerHost}` : '';
            return `${b.flightId}${hostTag}(expires=${expShort}, held=${heldSec}s)`;
          })
          .join(', ');
      };
      const warnBlanketZones = (zones: readonly string[]): void => {
        if (opts.json) return;
        const blanket = zones.filter((z) => isBlanketTopLevelZone(z));
        if (blanket.length > 0) {
          console.error(
            `[ADVISORY] Blanket top-level zone(s) [${blanket.join(', ')}] serialize the entire directory; prefer exact file paths or leaf directories.`
          );
        }
      };
      const makeWaitOnHold = (flightId: string, zones: readonly string[]) => {
        let lastHoldKey = '';
        let lastBlockerIdsKey = '';
        return (decision: {
          readonly blockers: ReadonlyArray<{
            readonly flightId: string;
            readonly expiresAt: string;
            readonly acquiredAt: string;
            readonly initialAcquiredAtMs?: number | undefined;
          }>;
        }): void => {
          if (opts.json) return;
          const blockerIdsKey = decision.blockers.map((b) => b.flightId).sort().join(',');
          const holdKey = decision.blockers.map((b) => `${b.flightId}@${b.expiresAt}`).sort().join(',');
          if (holdKey === lastHoldKey) return;
          const isRenewal = lastHoldKey !== '' && blockerIdsKey === lastBlockerIdsKey;
          lastHoldKey = holdKey;
          lastBlockerIdsKey = blockerIdsKey;
          const tag = isRenewal ? '[WAITING: BLOCKER RENEWED]' : '[WAITING]';
          console.error(
            `${tag} flight=${flightId}  zones=[${zones.join(', ')}]  blockers=[${formatBlockerSummary(decision.blockers)}]  waiting up to ${Math.round(opts.waitTimeoutMs / 1000)}s...`
          );
        };
      };

      if (sub === 'status' || sub === 'list') {
        const state = tower.getStatus();
        const activeWaiters = state.waiters ?? [];
        if (opts.json) {
          console.log(JSON.stringify(state, null, 2));
        } else {
          const waiterPart = activeWaiters.length > 0 ? `  waiters=${activeWaiters.length}` : '';
          const modePart = resolvedTowerRemote.remote ? `  remote=${resolvedTowerRemote.remote}` : '';
          console.log(
            `TOWER STATUS  repo=${state.repoRoot}${modePart}  clearances=${state.clearances.length}  notams=${state.notams.length}${waiterPart}  seq=${state.seq}`
          );
          const now = Date.now();
          for (const c of state.clearances) {
            const startMs = c.initialAcquiredAtMs ?? (Date.parse(c.acquiredAt) || now);
            const heldSec = Math.max(0, Math.round((now - startMs) / 1000));
            const renews = c.renewCount ?? 0;
            const ownerPart = c.owner ? `  owner=${c.owner}` : '';
            const hostTag = c.ownerHost && c.ownerHost !== localHost ? `@${c.ownerHost}` : '';
            const meta = renews > 0 ? `  held=${heldSec}s  renews=${renews}` : `  held=${heldSec}s`;
            console.log(`  [CLEARED] ${c.id}  flight=${c.flightId}${hostTag}${ownerPart}  zones=[${c.zones.join(', ')}]  expires=${c.expiresAt}${meta}`);
          }
          for (const w of activeWaiters) {
            const waitSec = Math.max(0, Math.round((now - w.sinceMs) / 1000));
            const hostTag = w.host && w.host !== localHost ? `@${w.host}` : '';
            console.log(`  [WAITING] ${w.id}  flight=${w.flightId}${hostTag}  zones=[${w.zones.join(', ')}]  pid=${w.pid}  waiting=${waitSec}s`);
          }
          for (const n of state.notams.slice(-5)) {
            console.log(`  [NOTAM ${n.kind}] ${n.id}  zones=[${n.zones.join(', ')}]  ${n.summary}`);
          }
        }
        return 0;
      }
      if (sub === 'log') {
        let events = tower.store.readLog();
        if (opts.flightFilter) {
          events = events.filter((e) => e.flightId === opts.flightFilter);
        }
        const sliced = events.slice(-opts.limit);
        if (opts.json) {
          console.log(JSON.stringify(sliced, null, 2));
        } else {
          if (sliced.length === 0) {
            console.log('TOWER LOG  (empty)');
          } else {
            for (const ev of sliced) {
              const summary = Object.entries(ev.data)
                .map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(',')}]` : String(v)}`)
                .join('  ');
              console.log(`#${ev.seq}  ${ev.ts}  ${ev.type}  flight=${ev.flightId ?? '-'}  ${summary}`);
            }
          }
        }
        return 0;
      }
      if (sub === 'check') {
        const rawPaths =
          opts.zones.length > 0
            ? opts.zones
            : positional
                .slice(1)
                .flatMap((tok) => tok.split(','))
                .map((s) => s.trim())
                .filter(Boolean);
        if (rawPaths.length === 0) {
          throw new FbwError('E_CLI', `${progName} tower check requires one or more file paths (e.g. ${progName} tower check src/a.ts,src/b.ts)`);
        }
        const checkRes = tower.checkPathsCleared(rawPaths, {
          flightId: opts.flightFilter,
          owner: opts.owner ?? null,
        });
        if (opts.json) {
          console.log(JSON.stringify(checkRes, null, 2));
        } else if (checkRes.ok) {
          console.log(
            `[CHECK OK] covered=[${checkRes.covered.join(', ')}]  clearances=[${checkRes.matchingClearances.map((c) => c.flightId).join(', ')}]`
          );
        } else {
          console.error(
            `[CHECK FAIL] uncovered=[${checkRes.uncovered.join(', ')}]  covered=[${checkRes.covered.join(', ')}]`
          );
        }
        return checkRes.ok ? 0 : 1;
      }
      if (sub === 'handoff') {
        const fromId = positional[1]?.trim() ?? '';
        const toId = (opts.to ?? positional[2] ?? '').trim();
        if (!fromId || !toId) {
          throw new FbwError('E_CLI', `${progName} tower handoff requires <from-flight-id> --to <new-flight-id>`);
        }
        const res = tower.handoffClearance(fromId, toId, {
          owner: effectiveOwner,
          toOwner: opts.toOwner !== null ? opts.toOwner : undefined,
          toPid: effectivePid,
          ttlMs: opts.leaseTtlMs,
          force: opts.force,
        });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.ok && res.clearance) {
          console.log(
            `[HANDOFF] id=${res.clearance.id}  from=${res.fromFlightId}  to=${res.clearance.flightId}${res.clearance.owner ? `  owner=${res.clearance.owner}` : ''}  expires=${res.clearance.expiresAt}`
          );
        } else {
          console.error(res.reason);
        }
        return res.ok ? 0 : 1;
      }
      if (sub === 'clear' || sub === 'acquire') {
        const flightId = positional[1]?.trim() ?? '';
        if (!flightId) {
          throw new FbwError('E_CLI', `${progName} tower ${sub} requires a flightId (e.g. ${progName} tower clear my-task --zones src/file.ts --lease-ttl 300000)`);
        }
        if (opts.zones.length === 0) {
          throw new FbwError('E_CLI', `${progName} tower ${sub} requires --zones <z1,z2>`);
        }
        warnBlanketZones(opts.zones);
        const req = {
          flightId,
          flightName: flightId,
          irHash: '0'.repeat(64),
          mapHash: null,
          zones: opts.zones,
          upstreamZones: opts.upstream,
          baseSha: 'HEAD',
          ...(opts.leaseTtlMs !== undefined ? { ttlMs: opts.leaseTtlMs } : {}),
          ...(opts.replace.length > 0 ? { replaceFlightIds: opts.replace } : {}),
          ...(effectiveOwner ? { owner: effectiveOwner } : {}),
          ...(effectivePid !== undefined ? { ownerPid: effectivePid } : {}),
          ...(opts.force ? { forceReplace: true } : {}),
        };
        const shouldWait = !opts.noWait;
        const res = shouldWait
          ? await tower.waitForClearance(req, {
              timeoutMs: opts.waitTimeoutMs,
              pollMs: opts.pollMs,
              onHold: makeWaitOnHold(flightId, opts.zones),
            })
          : tower.requestClearance(req);
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.decision === 'CLEARED' && res.clearance) {
          console.log(
            `[CLEARED] id=${res.clearance.id}  flight=${res.clearance.flightId}  zones=[${res.clearance.zones.join(', ')}]  expires=${res.clearance.expiresAt}`
          );
        } else {
          console.error(
            `[${res.decision}] flight=${flightId}  zones=[${opts.zones.join(', ')}]  blockers=[${formatBlockerSummary(res.blockers)}]  ${res.reason}`
          );
        }
        return res.decision === 'CLEARED' ? 0 : 1;
      }
      if (sub === 'renew') {
        const targetId = positional[1]?.trim() ?? '';
        if (!targetId) {
          throw new FbwError('E_CLI', `${progName} tower renew requires a flightId or clearanceId`);
        }
        const detailed = tower.renewClearanceDetailed(targetId, opts.leaseTtlMs, {
          maxHoldMs: opts.maxHoldMs,
          force: opts.force,
          owner: effectiveOwner,
        });
        const isOwnerErr = detailed.reason.startsWith('Ownership mismatch:');
        if (!detailed.ok && !detailed.blockedByFairness && !isOwnerErr && opts.zones.length > 0) {
          // Seamless re-acquire when an expired lease is renewed with --zones
          warnBlanketZones(opts.zones);
          const req = {
            flightId: targetId,
            flightName: targetId,
            irHash: '0'.repeat(64),
            mapHash: null,
            zones: opts.zones,
            upstreamZones: opts.upstream,
            baseSha: 'HEAD',
            ...(opts.leaseTtlMs !== undefined ? { ttlMs: opts.leaseTtlMs } : {}),
            ...(opts.replace.length > 0 ? { replaceFlightIds: opts.replace } : {}),
            ...(effectiveOwner ? { owner: effectiveOwner } : {}),
            ...(effectivePid !== undefined ? { ownerPid: effectivePid } : {}),
            ...(opts.force ? { forceReplace: true } : {}),
          };
          const reacquired = !opts.noWait
            ? await tower.waitForClearance(req, {
                timeoutMs: opts.waitTimeoutMs,
                pollMs: opts.pollMs,
                onHold: makeWaitOnHold(targetId, opts.zones),
              })
            : tower.requestClearance(req);
          if (opts.json) {
            console.log(
              JSON.stringify(
                { ok: reacquired.decision === 'CLEARED', reacquired: true, clearance: reacquired.clearance, decision: reacquired },
                null,
                2
              )
            );
          } else if (reacquired.decision === 'CLEARED' && reacquired.clearance) {
            console.log(
              `[CLEARED (re-acquired)] id=${reacquired.clearance.id}  flight=${reacquired.clearance.flightId}  zones=[${reacquired.clearance.zones.join(', ')}]  expires=${reacquired.clearance.expiresAt}`
            );
          } else {
            console.error(
              `[${reacquired.decision}] flight=${targetId}  zones=[${opts.zones.join(', ')}]  blockers=[${formatBlockerSummary(reacquired.blockers)}]  ${reacquired.reason}`
            );
          }
          return reacquired.decision === 'CLEARED' ? 0 : 1;
        }
        if (opts.json) {
          console.log(JSON.stringify(detailed, null, 2));
        } else if (detailed.ok && detailed.clearance) {
          const heldSec = Math.round(detailed.heldMs / 1000);
          console.log(
            `[RENEWED] id=${detailed.clearance.id}  flight=${detailed.clearance.flightId}  zones=[${detailed.clearance.zones.join(', ')}]  expires=${detailed.clearance.expiresAt}  held=${heldSec}s`
          );
          if (detailed.waiters.length > 0) {
            const wIds = detailed.waiters.map((w) => `${w.flightId}(${w.zones.join(',')})`).join('; ');
            console.error(
              `[WAITERS] ${detailed.waiters.length} session(s) queued on overlapping zones: ${wIds} — release promptly when edits finish`
            );
          }
        } else {
          console.error(detailed.reason);
        }
        return detailed.ok ? 0 : 1;
      }
      if (sub === 'run' || sub === 'exec') {
        const flightId = positional[1]?.trim() ?? '';
        if (!flightId) {
          throw new FbwError('E_CLI', `${progName} tower ${sub} requires a flightId (e.g. ${progName} tower run land-1 --zones src/file.ts -- git commit -m "...")`);
        }
        if (opts.zones.length === 0) {
          throw new FbwError('E_CLI', `${progName} tower ${sub} requires --zones <z1,z2>`);
        }
        if (passthrough.length === 0) {
          throw new FbwError('E_CLI', `${progName} tower ${sub} requires a command after "--"`);
        }
        warnBlanketZones(opts.zones);
        const effectiveTtlMs = opts.leaseTtlMs ?? 300_000;
        const req = {
          flightId,
          flightName: flightId,
          irHash: '0'.repeat(64),
          mapHash: null,
          zones: opts.zones,
          upstreamZones: opts.upstream,
          baseSha: 'HEAD',
          ttlMs: effectiveTtlMs,
          ...(opts.replace.length > 0 ? { replaceFlightIds: opts.replace } : {}),
          ...(effectiveOwner ? { owner: effectiveOwner } : {}),
          ownerPid: opts.pid ?? process.pid,
          ...(opts.force ? { forceReplace: true } : {}),
        };
        const shouldWait = !opts.noWait;
        const res = shouldWait
          ? await tower.waitForClearance(req, {
              timeoutMs: opts.waitTimeoutMs,
              pollMs: opts.pollMs,
              onHold: makeWaitOnHold(flightId, opts.zones),
            })
          : tower.requestClearance(req);
        if (res.decision !== 'CLEARED' || !res.clearance) {
          console.error(
            `[${res.decision}] flight=${flightId}  zones=[${opts.zones.join(', ')}]  blockers=[${formatBlockerSummary(res.blockers)}]  ${res.reason}`
          );
          return 1;
        }
        const [cmdBin, ...cmdArgs] = passthrough;
        if (!cmdBin) {
          tower.releaseClearance(flightId, 'RELEASED', null, []);
          throw new FbwError('E_CLI', `${progName} tower ${sub} requires a non-empty command after "--"`);
        }
        // Keep lease alive while child process runs; stop cleanly in finally
        const heartbeatMs = Math.max(1_000, Math.min(Math.floor(effectiveTtlMs / 3), 60_000));
        const heartbeat = setInterval(() => {
          try {
            tower.renewClearanceDetailed(flightId, effectiveTtlMs, { force: true });
          } catch {}
        }, heartbeatMs);
        heartbeat.unref();
        let childExit = 1;
        try {
          childExit = await new Promise<number>((resolve, reject) => {
            const child = spawn(cmdBin, cmdArgs, { cwd: opts.repo, stdio: 'inherit' });
            const forwardSig = (sig: NodeJS.Signals): void => {
              try {
                child.kill(sig);
              } catch {}
            };
            const onSigInt = (): void => forwardSig('SIGINT');
            const onSigTerm = (): void => forwardSig('SIGTERM');
            process.once('SIGINT', onSigInt);
            process.once('SIGTERM', onSigTerm);
            const cleanup = (): void => {
              process.removeListener('SIGINT', onSigInt);
              process.removeListener('SIGTERM', onSigTerm);
            };
            child.once('error', (err) => {
              cleanup();
              reject(err);
            });
            child.once('close', (code, signal) => {
              cleanup();
              if (signal) resolve(128);
              else resolve(code ?? 1);
            });
          });
        } finally {
          clearInterval(heartbeat);
          tower.releaseClearance(flightId, 'RELEASED', null, [], { owner: effectiveOwner, force: true });
        }
        return childExit;
      }
      if (sub === 'land') {
        const flightId = positional[1]?.trim() ?? '';
        const commitMsg = opts.message ?? opts.map;
        if (!flightId) {
          throw new FbwError('E_CLI', `${progName} tower land requires a flightId (e.g. ${progName} tower land land-1 --zones src/file.ts --message "fix: ..." --push)`);
        }
        if (opts.zones.length === 0) {
          throw new FbwError('E_CLI', `${progName} tower land requires --zones <file1,file2>`);
        }
        if (!commitMsg || commitMsg.trim().length === 0) {
          throw new FbwError('E_CLI', `${progName} tower land requires --message "<msg>" (or -m "<msg>")`);
        }
        warnBlanketZones(opts.zones);
        const effectiveTtlMs = opts.leaseTtlMs ?? 300_000;
        const req = {
          flightId,
          flightName: flightId,
          irHash: '0'.repeat(64),
          mapHash: null,
          zones: opts.zones,
          upstreamZones: opts.upstream,
          baseSha: 'HEAD',
          ttlMs: effectiveTtlMs,
          ...(opts.replace.length > 0 ? { replaceFlightIds: opts.replace } : {}),
          ...(effectiveOwner ? { owner: effectiveOwner } : {}),
          ownerPid: opts.pid ?? process.pid,
          ...(opts.force ? { forceReplace: true } : {}),
        };
        const shouldWait = !opts.noWait;
        const res = shouldWait
          ? await tower.waitForClearance(req, {
              timeoutMs: opts.waitTimeoutMs,
              pollMs: opts.pollMs,
              onHold: makeWaitOnHold(flightId, opts.zones),
            })
          : tower.requestClearance(req);
        if (res.decision !== 'CLEARED' || !res.clearance) {
          if (opts.json) console.log(JSON.stringify({ ok: false, decision: res }, null, 2));
          else {
            console.error(
              `[${res.decision}] flight=${flightId}  zones=[${opts.zones.join(', ')}]  blockers=[${formatBlockerSummary(res.blockers)}]  ${res.reason}`
            );
          }
          return 1;
        }
        const heartbeatMs = Math.max(1_000, Math.min(Math.floor(effectiveTtlMs / 3), 60_000));
        const heartbeat = setInterval(() => {
          try {
            tower.renewClearanceDetailed(flightId, effectiveTtlMs, { force: true });
          } catch {}
        }, heartbeatMs);
        heartbeat.unref();
        const { buildGitSshMuxEnv } = await import('./tower.ts');
        const gitEnv = opts.allowLarge ? { ...process.env, FBW_ALLOW_LARGE_COMMIT: '1' } : process.env;
        const gitRemoteEnv = buildGitSshMuxEnv(gitEnv);
        const runGitStep = (args: string[], inheritIo: boolean): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } => {
          try {
            const isRemoteOp = args[0] === 'pull' || args[0] === 'push' || args[0] === 'fetch';
            const out = execFileSync('git', args, {
              cwd: opts.repo,
              env: isRemoteOp ? gitRemoteEnv : gitEnv,
              encoding: 'utf8',
              stdio: inheritIo ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
            });
            return { ok: true, stdout: out ?? '', stderr: '' };
          } catch (err) {
            const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
            return {
              ok: false,
              stdout: String(e.stdout ?? ''),
              stderr: String(e.stderr ?? e.message ?? ''),
            };
          }
        };
        let landedSha: string | null = null;
        const intentAdded: string[] = [];
        try {
          // Optional --verify-cmd gate before staging/committing
          let verifyExitCode: number | null = null;
          if (opts.verifyCmd) {
            try {
              execFileSync('sh', ['-c', opts.verifyCmd], {
                cwd: opts.repo,
                stdio: opts.json ? 'pipe' : 'inherit',
              });
              verifyExitCode = 0;
            } catch (err) {
              const code = (err as { status?: number } | null)?.status ?? 1;
              if (opts.json) console.log(JSON.stringify({ ok: false, step: 'verify-cmd', exitCode: code }, null, 2));
              else console.error(`[git-fly tower land] --verify-cmd exited with code ${code}`);
              return 1;
            }
          }

          // Automatic zero-DSL receipt trailers & note when repo map exists OR --receipt/--attest/--sign/--verify-cmd/--audit-hash is passed
          const { resolveEffectiveFbwDir } = await import('./git-native.ts');
          const effTowerDir = resolveEffectiveFbwDir(opts.repo, opts.outDirExplicit ? opts.outDir : null);
          const mapFile = path.join(path.resolve(opts.repo), effTowerDir, 'repo.map.fbw');
          const hasMapFile = fs.existsSync(mapFile);
          const wantReceipt = Boolean(opts.receipt || opts.attest || opts.sign || opts.verifyCmd || opts.auditHash || hasMapFile);
          let mapHash: string | null = null;
          let finalCommitMsg = commitMsg;
          if (wantReceipt) {
            if (hasMapFile) {
              const compiledMap = await loadAuthoritativeMap(mapFile, null, null, opts.repo);
              mapHash = compiledMap.mapHash;
            }
            const { formatReceiptTrailers } = await import('./git-native.ts');
            const trailers = formatReceiptTrailers({
              clearanceId: res.clearance.id,
              mapHash,
              auditHash: opts.auditHash,
            });
            if (trailers) finalCommitMsg = `${commitMsg.trimEnd()}\n\n${trailers}`;
          }

          // Track only untracked files within `--zones` via intent-to-add (`-N`), then commit with `--only -- <zones>`
          // so unrelated pre-staged index entries from concurrent sessions are NEVER accidentally committed.
          const untrackedRes = runGitStep(['ls-files', '--others', '--exclude-standard', '-z', '--', ...opts.zones], false);
          if (untrackedRes.ok && untrackedRes.stdout) {
            for (const fp of untrackedRes.stdout.split('\0')) {
              if (fp) intentAdded.push(fp);
            }
          }
          if (intentAdded.length > 0) {
            const addRes = runGitStep(['add', '-N', '--', ...intentAdded], !opts.json);
            if (!addRes.ok) {
              if (opts.json) console.log(JSON.stringify({ ok: false, step: 'git add -N', error: addRes.stderr || addRes.stdout }, null, 2));
              else if (addRes.stderr) console.error(addRes.stderr.trim());
              return 1;
            }
          }
          const committableZones: string[] = [];
          const skippedZones: string[] = [];
          for (const z of opts.zones) {
            const trackedInIndex = runGitStep(['ls-files', '--', z], false);
            const hasIndexMatch = trackedInIndex.ok && trackedInIndex.stdout.trim().length > 0;
            const hasHeadMatch = !hasIndexMatch && runGitStep(['cat-file', '-e', `HEAD:${z}`], false).ok;
            if (hasIndexMatch || hasHeadMatch) {
              committableZones.push(z);
            } else {
              skippedZones.push(z);
            }
          }
          if (skippedZones.length > 0 && !opts.json) {
            console.error(`[git-fly tower land] WARN: skipping unmatched/ignored pathspec(s): [${skippedZones.join(', ')}]`);
          }
          if (committableZones.length === 0) {
            const msg = `No tracked or unignored files matched --zones [${opts.zones.join(', ')}]`;
            if (opts.json) console.log(JSON.stringify({ ok: false, step: 'git commit', error: msg, skippedZones }, null, 2));
            else console.error(`[git-fly tower land] ${msg}`);
            return 1;
          }
          const commitRes = runGitStep(['commit', '--only', '-m', finalCommitMsg, '--', ...committableZones], !opts.json);
          if (!commitRes.ok) {
            if (intentAdded.length > 0) {
              runGitStep(['reset', '--', ...intentAdded], false);
            }
            if (opts.json) console.log(JSON.stringify({ ok: false, step: 'git commit', error: commitRes.stderr || commitRes.stdout }, null, 2));
            else if (commitRes.stderr) console.error(commitRes.stderr.trim());
            return 1;
          }
          const upstream = resolveUpstreamRemoteAndBranch(opts.repo);
          if (!opts.noRebase && upstream) {
            // Always capture stdout/stderr so transport errors are reliably classified in both JSON and non-JSON modes
            const pullRes = runGitStep(['pull', '--rebase', '--autostash', upstream.remote, upstream.branch], false);
            if (!pullRes.ok) {
              const errText = [pullRes.stderr, pullRes.stdout].filter(Boolean).join('\n').trim();
              const isTransport = isGitTransportFailure(errText);
              // Never leave a shared repository stuck mid-rebase
              const abortRes = runGitStep(['rebase', '--abort'], false);
              if (opts.json) {
                console.log(
                  JSON.stringify(
                    {
                      ok: false,
                      step: isTransport ? 'git fetch/pull (transport)' : 'git pull --rebase',
                      abortedRebase: abortRes.ok,
                      transportError: isTransport,
                      error: errText,
                    },
                    null,
                    2
                  )
                );
              } else if (isTransport) {
                console.error(
                  `[git-fly tower land] Remote fetch/pull failed due to Git transport/SSH error (local commit preserved; retry push once remote is reachable).`
                );
                if (errText) console.error(errText);
              } else if (abortRes.ok) {
                console.error(`[git-fly tower land] Rebase failed and was cleanly aborted via 'git rebase --abort'.`);
                if (errText) console.error(errText);
              } else {
                console.error(`[git-fly tower land] git pull --rebase failed (no rebase was in progress).`);
                if (errText) console.error(errText);
              }
              return 1;
            }
            if (!opts.json) {
              if (pullRes.stdout) process.stdout.write(pullRes.stdout);
              if (pullRes.stderr) process.stderr.write(pullRes.stderr);
            }
          }
          const shaRes = runGitStep(['rev-parse', 'HEAD'], false);
          landedSha = shaRes.ok ? shaRes.stdout.trim() : null;
          if (landedSha && wantReceipt && !opts.noGitNotes) {
            if (opts.attest) {
              const { attestCommit, loadGatesConfig } = await import('./git-native.ts');
              const gatesConfig = opts.verifyCmd && !opts.gatesPath ? null : loadGatesConfig(opts.repo, opts.gatesPath);
              const mapForAttest = hasMapFile
                ? await loadAuthoritativeMap(mapFile, null, null, opts.repo)
                : gatesConfig?.map && fs.existsSync(path.resolve(opts.repo, gatesConfig.map))
                  ? await loadAuthoritativeMap(path.resolve(opts.repo, gatesConfig.map), null, null, opts.repo)
                  : null;
              const attRes = attestCommit(opts.repo, landedSha, {
                cmd: opts.verifyCmd,
                gatesConfig,
                compiledMap: mapForAttest,
                allGates: opts.allGates,
                sign: !opts.noSign && Boolean(opts.sign || gatesConfig?.requireSigned),
                signKey: opts.signKey,
                principal: opts.principal,
                envTag: opts.envTag,
                flight: flightId,
                clearanceId: res.clearance.id,
                zones: opts.zones,
                auditHash: opts.auditHash,
                owner: effectiveOwner,
                writeNote: true,
                quiet: opts.json,
              });
              if (!attRes.ok) {
                if (opts.json) console.log(JSON.stringify({ ok: false, step: 'attest', error: attRes.error ?? 'Attestation gate failed' }, null, 2));
                else console.error(`[git-fly tower land] attestation failed: ${attRes.error ?? 'gate failed'}`);
                return 1;
              }
            } else {
              const { computeCmdSha256, signReceiptPayload, writeCommitReceiptNote } = await import('./git-native.ts');
              const treeRes = runGitStep(['rev-parse', `${landedSha}^{tree}`], false);
              const treeSha = treeRes.ok ? treeRes.stdout.trim() : null;
              let payload = {
                schema: 'fbw-receipt/v1' as const,
                flight: flightId,
                clearanceId: res.clearance.id,
                commitSha: landedSha,
                treeSha,
                zones: opts.zones,
                mapHash,
                verifyCmd: opts.verifyCmd,
                verifyExitCode,
                auditHash: opts.auditHash,
                owner: effectiveOwner,
                ...(opts.envTag ? { envTag: opts.envTag } : {}),
                ...(opts.verifyCmd && verifyExitCode !== null
                  ? {
                      gates: [
                        {
                          id: 'verify',
                          cmd: opts.verifyCmd,
                          cmdSha256: computeCmdSha256(opts.verifyCmd),
                          exitCode: verifyExitCode,
                          durationMs: 0,
                          ...(opts.envTag ? { envTag: opts.envTag } : {}),
                        },
                      ],
                    }
                  : {}),
                landedAt: new Date().toISOString(),
              };
              if (opts.sign && !opts.noSign) {
                payload = signReceiptPayload(payload, {
                  repoRoot: opts.repo,
                  signKey: opts.signKey,
                  principal: opts.principal,
                }) as typeof payload;
              }
              writeCommitReceiptNote(opts.repo, landedSha, payload);
            }
          }
          let notesSynced = false;
          if (opts.push) {
            const pushRemoteForBranch = !upstream ? resolvePushRemote(opts.repo, resolvedTowerRemote.remote) : null;
            const pushArgs = upstream ? ['push'] : pushRemoteForBranch ? ['push', '-u', pushRemoteForBranch, 'HEAD'] : ['push'];
            const pushRes = runGitStep(pushArgs, !opts.json);
            if (!pushRes.ok) {
              if (opts.json) console.log(JSON.stringify({ ok: false, step: 'git push', error: pushRes.stderr || pushRes.stdout }, null, 2));
              else if (pushRes.stderr) console.error(pushRes.stderr.trim());
              return 1;
            }
            if (landedSha && wantReceipt && !opts.noGitNotes) {
              const pushRemote = resolvePushRemote(opts.repo, resolvedTowerRemote.remote);
              if (pushRemote) {
                const { syncNotesWithRemote } = await import('./git-native.ts');
                const syncRes = syncNotesWithRemote(opts.repo, pushRemote);
                notesSynced = syncRes.ok && syncRes.pushed;
                if (!syncRes.ok && !opts.json) {
                  console.error(`[git-fly tower land] WARN: failed syncing refs/notes/fbw to ${pushRemote}: ${syncRes.error ?? 'unknown error'}`);
                }
              }
            }
          }
          if (opts.json) {
            console.log(
              JSON.stringify(
                {
                  ok: true,
                  flightId,
                  sha: landedSha,
                  zones: opts.zones,
                  receipt: wantReceipt && !opts.noGitNotes,
                  notesSynced,
                  pushed: opts.push,
                },
                null,
                2
              )
            );
          } else {
            console.log(
              `[LANDED] flight=${flightId}  sha=${landedSha?.slice(0, 8) ?? 'unknown'}  zones=[${opts.zones.join(', ')}]${opts.push ? '  pushed=true' : ''}${notesSynced ? '  notes=synced' : ''}`
            );
          }
          return 0;
        } finally {
          clearInterval(heartbeat);
          tower.releaseClearance(flightId, landedSha ? 'LANDED' : 'RELEASED', landedSha, opts.zones, {
            owner: effectiveOwner,
            force: true,
          });
        }
      }
      if (sub === 'notam') {
        const summary = positional.slice(1).join(' ').trim();
        if (!summary) throw new FbwError('E_CLI', `${progName} tower notam requires a message string`);
        const created = tower.postNotam({
          kind: opts.kind,
          flightId: null,
          headSha: null,
          zones: opts.zones,
          summary,
        });
        if (opts.json) console.log(JSON.stringify(created, null, 2));
        else console.log(`NOTAM POSTED  id=${created.id}  kind=${created.kind}  zones=[${created.zones.join(', ')}]`);
        return 0;
      }
      if (sub === 'release') {
        const targetId = positional[1];
        if (!targetId) throw new FbwError('E_CLI', `${progName} tower release requires a flightId or clearanceId`);
        const released = tower.releaseClearance(targetId, 'RELEASED', null, [], {
          owner: effectiveOwner,
          force: opts.force,
        });
        if (released) {
          if (opts.json) console.log(JSON.stringify({ ok: true, alreadyReleased: false, released }, null, 2));
          else console.log(`RELEASED  id=${released.id}  flight=${released.flightId}`);
          return 0;
        }
        if (opts.strictMap) {
          if (opts.json) console.log(JSON.stringify({ ok: false, alreadyReleased: true, released: null }, null, 2));
          else console.error(`NO ACTIVE CLEARANCE FOR ${targetId}`);
          return 1;
        }
        if (opts.json) console.log(JSON.stringify({ ok: true, alreadyReleased: true, released: null }, null, 2));
        else console.log(`ALREADY RELEASED/EXPIRED  flight=${targetId}`);
        return 0;
      }
      if (sub === 'serve') {
        const token = opts.token ?? process.env['FBW_TOWER_TOKEN'] ?? null;
        const handle = await startTowerServer(tower, { host: opts.host, port: opts.port, token });
        console.log(`FBW TOWER LISTENING  url=${handle.url}  repo=${tower.repoRoot}  auth=${token ? 'bearer' : 'none'}`);
        await new Promise<void>((resolve) => {
          const shutdown = (): void => {
            void handle.close().finally(resolve);
          };
          process.once('SIGINT', shutdown);
          process.once('SIGTERM', shutdown);
        });
        return 0;
      }
      throw new FbwError(
        'E_CLI',
        `Unknown tower subcommand "${sub}" (expected status, clear, renew, handoff, check, run, land, log, fleet, remote, notam, release, serve)`
      );
    }

    if (cmd === 'airspace') {
      const [{ exportAirspaceSmtLib2, exportAirspaceTlaPlus, proveAirspace }, { runAirspaceMission }] = await Promise.all([
        import('./airspace-prover.ts'),
        import('./airspace-runtime.ts'),
      ]);
      const sub = positional[0];
      const target = positional[1];
      if (!sub || !target) {
        printHelp(progName);
        return 1;
      }
      const ir = await loadAirspaceOrIr(target);
      if (sub === 'check') {
        const proof = opts.requireProof ? proveAirspace(ir) : null;
        if (proof && proof.status !== 'PROVEN') {
          throw new FbwError('E_AIRSPACE_PROOF_FAILED', `Airspace mission "${ir.mission.name}" proof ${proof.status}`);
        }
        if (opts.json) {
          console.log(
            JSON.stringify(
              {
                ok: true,
                airspace: ir.airspace.name,
                mission: ir.mission.name,
                irHash: ir.irHash,
                slotOrder: ir.mission.slotOrder,
                waves: ir.mission.waves,
                ...(proof ? { proofStatus: proof.status, proofHash: proof.proofHash } : {}),
              },
              null,
              2
            )
          );
        } else {
          console.log(
            `AIRSPACE OK  mission=${ir.mission.name}  airspace=${ir.airspace.name}  airports=${ir.airspace.airports.length}  legs=${ir.mission.legs.length}  waves=${ir.mission.waves.length}  slotOrder=[${ir.mission.slotOrder.join(' -> ')}]  ir=${ir.irHash.slice(0, 12)}` +
              (proof ? `  proof=${proof.status}:${proof.proofHash.slice(0, 12)}` : '')
          );
        }
        return 0;
      }
      if (sub === 'prove') {
        const proof = proveAirspace(ir);
        const exported: Record<string, string> = {};
        if (opts.tlaDir) {
          const tlaRes = exportAirspaceTlaPlus(ir, proof);
          const dir = path.resolve(opts.tlaDir);
          fs.mkdirSync(dir, { recursive: true });
          const tlaPath = path.join(dir, `${tlaRes.moduleName}.tla`);
          const cfgPath = path.join(dir, `${tlaRes.moduleName}.cfg`);
          fs.writeFileSync(tlaPath, tlaRes.tla, 'utf8');
          fs.writeFileSync(cfgPath, tlaRes.cfg, 'utf8');
          exported['tla'] = tlaPath;
          exported['cfg'] = cfgPath;
        }
        if (opts.smtOut) {
          const smt = exportAirspaceSmtLib2(ir, proof);
          const smtPath = path.resolve(opts.smtOut);
          fs.mkdirSync(path.dirname(smtPath), { recursive: true });
          fs.writeFileSync(smtPath, smt, 'utf8');
          exported['smt'] = smtPath;
        }
        if (opts.out) {
          const outPath = path.resolve(opts.out);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
          exported['proof'] = outPath;
        }
        if (opts.json) {
          console.log(JSON.stringify({ ...proof, ...(Object.keys(exported).length > 0 ? { exported } : {}) }, null, 2));
        } else {
          console.log(formatAirspaceProofReport(proof));
          for (const [k, v] of Object.entries(exported)) console.log(`Exported ${k}: ${v}`);
        }
        return proof.status === 'PROVEN' ? 0 : 1;
      }
      if (sub === 'compile') {
        const proof = opts.requireProof ? proveAirspace(ir) : null;
        if (proof && proof.status !== 'PROVEN') {
          throw new FbwError('E_AIRSPACE_PROOF_FAILED', `Airspace mission "${ir.mission.name}" proof ${proof.status}`);
        }
        const outIr: AirspaceIr = proof ? { ...ir, proof } : ir;
        const json = `${JSON.stringify(outIr, null, 2)}\n`;
        if (opts.out) {
          const outPath = path.resolve(opts.out);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, json, 'utf8');
          console.log(`Compiled airspace ${ir.mission.name} -> ${outPath} (ir=${ir.irHash.slice(0, 12)})`);
        } else {
          process.stdout.write(json);
        }
        return 0;
      }
      if (sub === 'run') {
        const res = await runAirspaceMission(ir, {
          airspaceRoot: opts.root ?? path.dirname(path.resolve(target)),
          adapter: opts.adapter,
          applyToRepo: opts.applyToRepo,
          noSoak: opts.noSoak,
          strictMap: opts.strictMap,
          requireProof: opts.requireProof,
          logDir: opts.logDir,
        });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(
            `AIRSPACE ${res.status}  mission=${res.mission}  airspace=${res.airspace}  slotOrder=[${res.slotOrder.join(' -> ')}]`
          );
          for (const l of res.legs) {
            console.log(`  [${l.status.padEnd(11)}] ${l.leg} @ ${l.airport}  goArounds=${l.goArounds}${l.reason ? `  (${l.reason})` : ''}`);
          }
          console.log(`Log: ${res.logPath}`);
        }
        return res.status === 'LANDED' ? 0 : 1;
      }
      throw new FbwError('E_CLI', `Unknown airspace subcommand "${sub}" (expected check, prove, compile, run)`);
    }

    if (cmd === 'map-sync') {
      if (!firstTarget) {
        printHelp(progName);
        return 1;
      }
      const effectiveMapRepo = resolveMapCommandRepoRoot(opts.repo, opts.repoExplicit, firstTarget);
      const { applyMapSyncToFile, computeMapSyncReport, groundMapToRepo } = await import('./map.ts');
      const mapCompiled = await loadAuthoritativeMap(firstTarget, null, null, effectiveMapRepo);
      if (opts.applyToRepo) {
        const { parseSource } = await import('./parser.ts');
        const applied = applyMapSyncToFile(firstTarget, mapCompiled, effectiveMapRepo, {
          validateSource: (nextSource) => {
            parseSource(nextSource, path.resolve(firstTarget));
          },
        });
        // Re-verify updated map on disk with strict grounding
        const recompiled = await loadAuthoritativeMap(firstTarget, null, null, effectiveMapRepo);
        const recheck = groundMapToRepo(recompiled, effectiveMapRepo, { strict: true });
        const finalReport = {
          ...applied,
          ok: applied.ok && recheck.ok,
          mapHash: recompiled.mapHash,
          remainingUndeclared: recheck.undeclaredEdges.length,
        };
        if (opts.json) {
          console.log(JSON.stringify(finalReport, null, 2));
        } else {
          console.log(
            `MAP SYNC APPLY ${finalReport.ok ? 'OK' : 'PARTIAL'}  map=${finalReport.mapName}  changed=${finalReport.changed}  filesAdded=${finalReport.filesAdded.length}  depsAdded=${finalReport.dependsAdded.length}  skippedRestricted=${finalReport.skippedRestricted.length}  skippedCycles=${finalReport.skippedCycles.length}  hash=${finalReport.mapHash.slice(0, 12)}`
          );
          for (const f of finalReport.filesAdded) console.log(`  + file ${f.file} -> zone ${f.zone}`);
          for (const d of finalReport.dependsAdded) console.log(`  + depends ${d.fromZone} -> ${d.toZone}`);
          for (const s of finalReport.skippedRestricted) console.error(`  ! [restricted] ${s.detail}`);
          for (const c of finalReport.skippedCycles) console.error(`  ! [cycle] ${c.fromZone} -> ${c.toZone}`);
        }
        return finalReport.ok ? 0 : 1;
      }
      const report = computeMapSyncReport(mapCompiled, effectiveMapRepo);
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `MAP SYNC ${report.ok ? 'CLEAN' : 'DRIFT'}  map=${report.map}  matched=${report.matchedFileCount}  unmapped=${report.unmappedCodeFiles.length}  undeclared=${report.undeclaredEdges.length}  unusedDeps=${report.unusedDeclaredEdges.length}  emptyZones=${report.emptyZones.length}`
        );
        for (const s of report.suggestions) {
          console.log(`  [${s.kind}] ${s.detail}`);
        }
      }
      return report.ok ? 0 : 1;
    }

    if (!firstTarget) {
      printHelp(progName);
      return 1;
    }

    if (cmd === 'map-check') {
      const [{ loadProgramFile }, { instantiateMaps, sanitizeQualifiedName }, { checkMap, groundMapToRepo }] = await Promise.all([
        import('./loader.ts'),
        import('./templates.ts'),
        import('./map.ts'),
      ]);
      const absMap = path.resolve(firstTarget);
      const effectiveMapRepo = resolveMapCommandRepoRoot(opts.repo, opts.repoExplicit, absMap);
      const parsedMap = loadProgramFile(absMap, { repoRoot: path.resolve(effectiveMapRepo) });
      const allInstantiated = instantiateMaps(parsedMap);
      const realAbsMap = fs.realpathSync(absMap);
      const localMaps = allInstantiated.filter((m) => m.loc.file === realAbsMap);
      const mapsToCheck = localMaps.length > 0 ? localMaps : allInstantiated;
      if (mapsToCheck.length === 0) {
        throw new FbwError('E_SYNTAX', `Expected at least 1 map block in ${absMap}`, { file: absMap, line: 1, col: 1 });
      }
      const results: MapCheckEntry[] = [];
      const allDiags: Diagnostic[] = [];
      for (const mAst of mapsToCheck) {
        const normalizedMap = mAst.name.includes('.') ? { ...mAst, name: sanitizeQualifiedName(mAst.name) } : mAst;
        const checked = checkMap(normalizedMap);
        if (!checked.ok) {
          allDiags.push(...checked.diagnostics);
          results.push({ ok: false, map: mAst.name, diagnostics: checked.diagnostics });
          continue;
        }
        const ground = groundMapToRepo(checked.compiledMap, effectiveMapRepo, { strict: opts.strictMap });
        if (!ground.ok) allDiags.push(...ground.diagnostics);
        results.push({
          ok: ground.ok,
          map: checked.compiledMap.name,
          mapHash: checked.compiledMap.mapHash,
          zones: checked.compiledMap.zones.length,
          beacons: checked.compiledMap.beacons.length,
          grounding: ground,
        });
      }
      const allOk = allDiags.length === 0;
      if (opts.json) {
        const primary = results[0];
        console.log(
          JSON.stringify(
            results.length === 1 && primary !== undefined
              ? { ...primary, ok: allOk }
              : { ok: allOk, maps: results, diagnostics: allDiags },
            null,
            2
          )
        );
      } else {
        for (const r of results) {
          if ('grounding' in r) {
            console.log(
              `MAP ${r.ok ? 'OK' : 'DRIFT'}  map=${r.map}  zones=${r.zones}  beacons=${r.beacons}  files=${r.grounding.matchedFileCount}  edges=${r.grounding.observedEdges.length}  undeclared=${r.grounding.undeclaredEdges.length}  hash=${r.mapHash.slice(0, 12)}`
            );
          } else {
            console.log(`MAP INVALID  map=${r.map}`);
          }
        }
        if (!allOk) console.error(formatDiagnostics(allDiags));
      }
      return allOk ? 0 : 1;
    }

    if (cmd === 'prove') {
      const [{ proveFlight }, { exportSmtLib2, exportTlaPlus }] = await Promise.all([
        import('./prover.ts'),
        import('./exporters.ts'),
      ]);
      const { ir, compiledMap } = await loadFlightOrIr(firstTarget, { ...opts, prove: true, allowRefuted: true });
      const proof = proveFlight(ir, compiledMap, {
        repoRoot: compiledMap ? opts.repo : null,
        strictMap: opts.strictMap,
      });

      const exported: Record<string, string> = {};
      if (opts.tlaDir) {
        const tlaRes = exportTlaPlus(ir, compiledMap, proof, {
          repoRoot: compiledMap ? opts.repo : null,
          strictMap: opts.strictMap,
        });
        const dir = path.resolve(opts.tlaDir);
        fs.mkdirSync(dir, { recursive: true });
        const tlaPath = path.join(dir, `${tlaRes.moduleName}.tla`);
        const cfgPath = path.join(dir, `${tlaRes.moduleName}.cfg`);
        fs.writeFileSync(tlaPath, tlaRes.tla, 'utf8');
        fs.writeFileSync(cfgPath, tlaRes.cfg, 'utf8');
        exported['tla'] = tlaPath;
        exported['cfg'] = cfgPath;
      }
      if (opts.smtOut) {
        const smt = exportSmtLib2(ir, compiledMap, proof, {
          repoRoot: compiledMap ? opts.repo : null,
          strictMap: opts.strictMap,
        });
        const smtPath = path.resolve(opts.smtOut);
        fs.mkdirSync(path.dirname(smtPath), { recursive: true });
        fs.writeFileSync(smtPath, smt, 'utf8');
        exported['smt'] = smtPath;
      }
      if (opts.out) {
        const outPath = path.resolve(opts.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
        exported['proof'] = outPath;
      }

      if (opts.json) {
        console.log(JSON.stringify({ ...proof, ...(Object.keys(exported).length > 0 ? { exported } : {}) }, null, 2));
      } else {
        console.log(formatProofReport(proof));
        for (const [k, v] of Object.entries(exported)) console.log(`Exported ${k}: ${v}`);
      }
      return proof.status === 'PROVEN' ? 0 : 1;
    }

    if (cmd === 'check') {
      const { compileFlightFile } = await import('./ir.ts');
      const ir = compileFlightFile(firstTarget, {
        envelopePath: opts.envelope,
        mapPath: opts.map,
        repoRoot: opts.repo,
        prove: Boolean(opts.requireProof),
        strictMap: opts.strictMap,
      });
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              flight: ir.name,
              irHash: ir.irHash,
              lanes: ir.lanes.length,
              bars: ir.bars.length,
              expansions: ir.expansions,
              ...(ir.proof ? { proofStatus: ir.proof.status, proofHash: ir.proof.proofHash } : {}),
            },
            null,
            2
          )
        );
      } else {
        console.log(
          `PREFLIGHT OK  flight=${ir.name}  lanes=${ir.lanes.length}  bars=${ir.bars.length}  ir=${ir.irHash.slice(0, 12)}` +
            (ir.proof ? `  proof=${ir.proof.status}:${ir.proof.proofHash.slice(0, 12)}` : '')
        );
      }
      return 0;
    }

    if (cmd === 'compile') {
      const { compileFlightFile } = await import('./ir.ts');
      const ir = compileFlightFile(firstTarget, {
        envelopePath: opts.envelope,
        mapPath: opts.map,
        repoRoot: opts.repo,
        prove: Boolean(opts.requireProof),
        strictMap: opts.strictMap,
      });
      const json = `${JSON.stringify(ir, null, 2)}\n`;
      if (opts.out) {
        const outPath = path.resolve(opts.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, json, 'utf8');
        console.log(`Compiled ${ir.name} -> ${outPath} (ir=${ir.irHash.slice(0, 12)})`);
      } else {
        process.stdout.write(json);
      }
      return 0;
    }

    if (cmd === 'run') {
      const [{ runFlight }, { renderTrace }, { resolveEffectiveTowerRemote }] = await Promise.all([
        import('./runtime.ts'),
        import('./trace.ts'),
        import('./tower.ts'),
      ]);
      const { ir, compiledMap } = await loadFlightOrIr(firstTarget, opts);
      const effectiveTowerRemote = opts.tower
        ? resolveEffectiveTowerRemote(opts.repo, {
            cliRemote: opts.towerRemote ?? opts.remote,
            forceLocal: opts.forceLocal,
          }).remote
        : null;
      const result = await runFlight(ir, {
        repoRoot: opts.repo,
        compiledMap,
        strictMap: opts.strictMap,
        requireProof: opts.requireProof,
        adapter: opts.adapter,
        logDir: opts.logDir,
        noSoak: opts.noSoak,
        applyToRepo: opts.applyToRepo,
        enforceStale: opts.enforceStale,
        tower: opts.tower ? 'local' : null,
        towerRemote: effectiveTowerRemote,
        gitNotes: !opts.noGitNotes,
        maxGoArounds: opts.maxGoArounds,
        leaseTtlMs: opts.leaseTtlMs,
      });
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(renderTrace(result.events));
        console.log(`Log: ${result.logPath}`);
      }
      return result.status === 'LANDED' ? 0 : 1;
    }

    if (cmd === 'trace') {
      const [{ readFlightLog }, { renderTrace }] = await Promise.all([import('./recorder.ts'), import('./trace.ts')]);
      const events = readFlightLog(path.resolve(firstTarget));
      console.log(renderTrace(events));
      return 0;
    }

    console.error(`Unknown subcommand "${cmd}"`);
    printHelp(progName);
    return 1;
  } catch (err) {
    const diagnostics = err instanceof FbwError ? err.diagnostics : null;
    const message = err instanceof Error ? err.message : String(err);
    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            error: message,
            diagnostics: diagnostics ?? [],
          },
          null,
          2
        )
      );
    } else if (diagnostics) {
      console.error(formatDiagnostics(diagnostics));
    } else {
      console.error(message);
    }
    return 1;
  }
}

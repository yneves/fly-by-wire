import fs from 'node:fs';
import path from 'node:path';
import { compileAirspaceFile } from './airspace.ts';
import { exportAirspaceSmtLib2, exportAirspaceTlaPlus, proveAirspace } from './airspace-prover.ts';
import { runAirspaceMission } from './airspace-runtime.ts';
import { FbwError } from './errors.ts';
import { exportSmtLib2, exportTlaPlus } from './exporters.ts';
import { getGitHooksStatus, installGitHooks, uninstallGitHooks, validateSafeFbwDir, verifyCommitRange } from './git-native.ts';
import { normalizePosix } from './globs.ts';
import { initRepository, isAgentPreset } from './init.ts';
import { compileFlightFile } from './ir.ts';
import { loadProgramFile } from './loader.ts';
import { checkMap, computeMapSyncReport, groundMapToRepo } from './map.ts';
import { proveFlight } from './prover.ts';
import { readFlightLog } from './recorder.ts';
import { runFlight } from './runtime.ts';
import { instantiateMaps, sanitizeQualifiedName } from './templates.ts';
import { ControlTower, GitRemoteCasTowerStore } from './tower.ts';
import { renderTrace } from './trace.ts';
import { FBW_VERSION } from './types.ts';
import type {
  AgentPresetName,
  CompiledMap,
  McpJsonRpcRequest,
  McpJsonRpcResponse,
  McpToolDefinition,
  TowerNotamKind,
} from './types.ts';

const MCP_SERVER_NAME = 'fly-by-wire-mcp';
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export const FBW_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'fbw_init',
    description:
      'Auto-bootstrap Fly-by-Wire on an existing or new Git repository: scans on-disk imports to generate an acyclic grounded fbw/repo.map.fbw, fbw/repo.envelope.fbw, starter flight, and agy/claude/grok/codex adapter runners.',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: { type: 'string', description: 'Absolute path to target repository root (defaults to cwd).' },
        agent: {
          type: 'string',
          enum: ['agy', 'claude', 'grok', 'codex', 'shell'],
          description: 'Primary lane execution agent preset (default: agy).',
        },
        coldAgent: {
          type: 'string',
          enum: ['agy', 'claude', 'grok', 'codex', 'shell'],
          description: 'Dissimilar blind cold-audit agent preset (defaults to opposite family).',
        },
        outDir: { type: 'string', description: 'Relative directory for generated .fbw files (default: fbw).' },
        force: { type: 'boolean', description: 'Overwrite existing fbw/* files if true.' },
        installHooks: { type: 'boolean', description: 'Install Git pre-commit and pre-push enforcement hooks.' },
        syncGitAttributes: { type: 'boolean', description: 'Sync zone/tier/lock annotations into .gitattributes.' },
      },
    },
  },
  {
    name: 'fbw_hooks_install',
    description:
      'Install, inspect, or uninstall Git-native pre-commit & pre-push enforcement hooks (`git fly hooks`) and optional `.gitattributes` zone/lock sync.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['install', 'status', 'uninstall'], description: 'Hook management action (default: status).' },
        repoRoot: { type: 'string', description: 'Repository root directory (defaults to cwd).' },
        fbwDir: { type: 'string', description: 'Relative directory containing repo.map.fbw and repo.envelope.fbw (default: fbw).' },
        syncGitAttributes: { type: 'boolean', description: 'Sync managed zone/lock attributes into .gitattributes on install.' },
        force: { type: 'boolean', description: 'Overwrite existing non-managed hooks if true.' },
      },
    },
  },
  {
    name: 'fbw_verify_commit',
    description:
      'Offline cryptographic and policy verification of a Git commit or range (`git fly verify`): checks FBW-* commit trailers, refs/notes/fbw proof certificates, envelope locks, Area-Rule LOC cap, and T0 map grounding.',
    inputSchema: {
      type: 'object',
      properties: {
        range: { type: 'string', description: 'Git commit SHA, ref, or range like main..HEAD (default: HEAD).' },
        repoRoot: { type: 'string', description: 'Repository root directory (defaults to cwd).' },
        envelopePath: { type: 'string', description: 'Optional path to repo.envelope.fbw (auto-discovers fbw/repo.envelope.fbw).' },
        mapPath: { type: 'string', description: 'Optional path to repo.map.fbw (auto-discovers fbw/repo.map.fbw).' },
        requireProof: { type: 'boolean', description: 'Fail if commits lack FBW-* trailers and refs/notes/fbw proof note.' },
        allowOverride: { type: 'boolean', description: 'Honor explicit FBW-Override: lock trailer.' },
      },
    },
  },
  {
    name: 'fbw_map_check',
    description:
      'Ground a *.map.fbw airspace chart against real on-disk polyglot imports (JS/TS/JSX/TSX, Python, Go, Rust) (T0_MAP_GROUNDING). Returns matched files, observed cross-zone edges, and any undeclared drift.',
    inputSchema: {
      type: 'object',
      properties: {
        mapPath: { type: 'string', description: 'Path to *.map.fbw file.' },
        repoRoot: { type: 'string', description: 'Repository root directory (defaults to cwd).' },
        strict: { type: 'boolean', description: 'Fail on any undeclared cross-zone edge (default: true).' },
      },
      required: ['mapPath'],
    },
  },
  {
    name: 'fbw_map_sync',
    description:
      'Closed-loop airspace chart advisor: compares a *.map.fbw chart against real on-disk code files and imports, reporting unmapped files, undeclared edges, unused dependencies, empty zones, and patch suggestions.',
    inputSchema: {
      type: 'object',
      properties: {
        mapPath: { type: 'string', description: 'Path to *.map.fbw file.' },
        repoRoot: { type: 'string', description: 'Repository root directory (defaults to cwd).' },
      },
      required: ['mapPath'],
    },
  },
  {
    name: 'fbw_prove',
    description:
      'Exhaustively verify single-airport airworthiness theorems T0-T6 on a *.fbw flight before spending agent tokens, with optional TLA+ and SMT-LIB2 exports.',
    inputSchema: {
      type: 'object',
      properties: {
        flightPath: { type: 'string', description: 'Path to *.fbw flight file.' },
        envelopePath: { type: 'string', description: 'Optional path to repo.envelope.fbw.' },
        mapPath: { type: 'string', description: 'Optional path to repo.map.fbw.' },
        repoRoot: { type: 'string', description: 'Repository root directory (defaults to cwd).' },
        strictMap: { type: 'boolean', description: 'Enforce strict T0 map grounding (default: true).' },
        tlaDir: { type: 'string', description: 'Optional directory to export standalone TLA+ (.tla/.cfg).' },
        smtOut: { type: 'string', description: 'Optional file path to export SMT-LIB2 (QF_LIA).' },
      },
      required: ['flightPath'],
    },
  },
  {
    name: 'fbw_airspace_prove',
    description:
      'Exhaustively verify multi-airport En-Route airworthiness theorems T7-T9 on a *.airspace.fbw mission (backward-compatible airways, deadlock-free EDCT slots, VFR containment), with optional TLA+ and SMT-LIB2 exports.',
    inputSchema: {
      type: 'object',
      properties: {
        airspacePath: { type: 'string', description: 'Path to *.airspace.fbw file.' },
        tlaDir: { type: 'string', description: 'Optional directory to export standalone TLA+ (.tla/.cfg).' },
        smtOut: { type: 'string', description: 'Optional file path to export SMT-LIB2 (QF_LIA).' },
      },
      required: ['airspacePath'],
    },
  },
  {
    name: 'fbw_airspace_run',
    description:
      'Compile, prove (T7-T9), and execute a multi-airport *.airspace.fbw mission with atomic topological EDCT slot booking. Defaults to adapter="dry-run" and applyToRepo=false for safety.',
    inputSchema: {
      type: 'object',
      properties: {
        airspacePath: { type: 'string', description: 'Path to *.airspace.fbw file.' },
        airspaceRoot: { type: 'string', description: 'Base directory for relative airport repos (defaults to airspace file directory).' },
        adapter: { type: 'string', enum: ['dry-run', 'shell'], description: 'Execution adapter (default: dry-run).' },
        applyToRepo: { type: 'boolean', description: 'Fast-forward landed leg commits onto each airport repo (default: false).' },
        strictMap: { type: 'boolean', description: 'Enforce strict T0 map grounding on every airport (default: true).' },
        requireProof: { type: 'boolean', description: 'Require PROVEN T7-T9 certificate before takeoff (default: true).' },
        noSoak: { type: 'boolean', description: 'Skip soak timer waits (default: true).' },
      },
      required: ['airspacePath'],
    },
  },
  {
    name: 'fbw_tower_status',
    description:
      'Inspect live Control Tower state (.git/fbw-tower + refs/fbw/tower) for a repository: active zone clearances, runway lock, NOTAMs, and wake records.',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: { type: 'string', description: 'Repository root directory (defaults to cwd).' },
        remote: { type: 'string', description: 'Optional Git remote name (e.g. origin) for serverless remote-CAS refs/fbw/tower.' },
      },
    },
  },
  {
    name: 'fbw_tower_notam',
    description:
      'Broadcast an operational NOTAM (ADVISORY, VFR_TRAFFIC, FREEZE, LANDED) to the repository Control Tower for active flights.',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: { type: 'string', description: 'Repository root directory (defaults to cwd).' },
        remote: { type: 'string', description: 'Optional Git remote name (e.g. origin) for serverless remote-CAS refs/fbw/tower.' },
        message: { type: 'string', description: 'Human-readable NOTAM notice.' },
        kind: {
          type: 'string',
          enum: ['ADVISORY', 'VFR_TRAFFIC', 'FREEZE', 'LANDED'],
          description: 'NOTAM category (default: ADVISORY).',
        },
        zones: {
          type: 'array',
          items: { type: 'string' },
          description: 'Affected map zone names.',
        },
      },
      required: ['message'],
    },
  },
  {
    name: 'fbw_tower_release',
    description:
      'Release an active Control Tower zone clearance by flightId or clearanceId (mirrors `fbw tower release`).',
    inputSchema: {
      type: 'object',
      properties: {
        repoRoot: { type: 'string', description: 'Repository root directory (defaults to cwd).' },
        remote: { type: 'string', description: 'Optional Git remote name (e.g. origin) for serverless remote-CAS refs/fbw/tower.' },
        targetId: { type: 'string', description: 'Flight ID or clearance ID to release.' },
        outcome: {
          type: 'string',
          enum: ['RELEASED', 'LANDED', 'ABORTED'],
          description: 'Release outcome recorded in the tower log (default: RELEASED).',
        },
      },
      required: ['targetId'],
    },
  },
  {
    name: 'fbw_run',
    description:
      'Compile and execute a proven *.fbw flight through the isolated Git worktree Conductor. Defaults to adapter="dry-run" and applyToRepo=false for safety; set adapter="shell", tower=true, applyToRepo=true for live execution.',
    inputSchema: {
      type: 'object',
      properties: {
        flightPath: { type: 'string', description: 'Path to *.fbw flight file.' },
        envelopePath: { type: 'string', description: 'Optional path to repo.envelope.fbw.' },
        mapPath: { type: 'string', description: 'Optional path to repo.map.fbw.' },
        repoRoot: { type: 'string', description: 'Repository root directory (defaults to cwd).' },
        adapter: { type: 'string', enum: ['dry-run', 'shell'], description: 'Execution adapter (default: dry-run).' },
        applyToRepo: { type: 'boolean', description: 'Fast-forward landed commits onto repo HEAD (default: false).' },
        tower: { type: 'boolean', description: 'Enable Control Tower clearance + VFR GO_AROUND (default: true).' },
        towerRemote: { type: 'string', description: 'Optional Git remote name (e.g. origin) for serverless remote-CAS Tower.' },
        gitNotes: { type: 'boolean', description: 'Attach fbw-commit-proof/v1 notes to refs/notes/fbw on landed commits (default: true).' },
        maxGoArounds: { type: 'number', description: 'Maximum autonomous GO_AROUND attempts (default: 2).' },
        strictMap: { type: 'boolean', description: 'Enforce strict T0 map grounding (default: true).' },
        requireProof: { type: 'boolean', description: 'Require PROVEN T0-T6 certificate before takeoff (default: true).' },
        noSoak: { type: 'boolean', description: 'Skip soak timer waits (default: true).' },
      },
      required: ['flightPath'],
    },
  },
  {
    name: 'fbw_trace',
    description: 'Render the Flight Data Recorder timeline from an append-only flight-log.ndjson file.',
    inputSchema: {
      type: 'object',
      properties: {
        logPath: { type: 'string', description: 'Path to flight-log.ndjson.' },
      },
      required: ['logPath'],
    },
  },
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function getString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

function getBool(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const v = args[key];
  return typeof v === 'boolean' ? v : fallback;
}

function loadMapFromFile(mapPath: string, repoRoot: string, expectedName: string | null = null): CompiledMap {
  const absMap = path.resolve(repoRoot, mapPath);
  const parsed = loadProgramFile(absMap, { repoRoot });
  const maps = instantiateMaps(parsed);
  if (maps.length === 0) {
    throw new FbwError('E_SYNTAX', `Expected at least 1 map block in ${absMap}`);
  }
  const selected = expectedName
    ? (maps.find((m) => m.name === expectedName) ??
      maps.find((m) => sanitizeQualifiedName(m.name) === sanitizeQualifiedName(expectedName)) ??
      null)
    : (maps[0] ?? null);
  if (!selected) {
    throw new FbwError('E_UNKNOWN_REF', `Map "${expectedName}" was not found in authoritative ${absMap}`);
  }
  const normalized = selected.name.includes('.') ? { ...selected, name: sanitizeQualifiedName(selected.name) } : selected;
  const checked = checkMap(normalized);
  if (!checked.ok) {
    const d0 = checked.diagnostics[0];
    throw new FbwError(d0?.code ?? 'E_SYNTAX', d0?.message ?? 'Invalid map', d0 ?? null, checked.diagnostics);
  }
  return checked.compiledMap;
}

async function executeMcpTool(name: string, rawArgs: unknown): Promise<{ readonly text: string; readonly isError?: boolean }> {
  const args = isRecord(rawArgs) ? rawArgs : {};

  try {
    if (name === 'fbw_init') {
      const rawAgent = getString(args, 'agent');
      const rawCold = getString(args, 'coldAgent');
      let agent: AgentPresetName | undefined;
      if (rawAgent !== undefined) {
        if (!isAgentPreset(rawAgent)) throw new FbwError('E_CLI', `Unknown agent preset "${rawAgent}"`);
        agent = rawAgent;
      }
      let coldAgent: AgentPresetName | undefined;
      if (rawCold !== undefined) {
        if (!isAgentPreset(rawCold)) throw new FbwError('E_CLI', `Unknown coldAgent preset "${rawCold}"`);
        coldAgent = rawCold;
      }
      const res = initRepository({
        repoRoot: getString(args, 'repoRoot'),
        agent,
        coldAgent,
        outDir: getString(args, 'outDir'),
        force: getBool(args, 'force', false),
        installHooks: getBool(args, 'installHooks', false),
        syncGitAttributes: getBool(args, 'syncGitAttributes', false),
      });
      return { text: JSON.stringify(res, null, 2) };
    }

    if (name === 'fbw_hooks_install') {
      const action = getString(args, 'action') ?? 'status';
      const repoRoot = path.resolve(getString(args, 'repoRoot') ?? process.cwd());
      if (action === 'status') {
        return { text: JSON.stringify(getGitHooksStatus(repoRoot), null, 2) };
      }
      if (action === 'uninstall') {
        return { text: JSON.stringify(uninstallGitHooks(repoRoot), null, 2) };
      }
      if (action === 'install') {
        const fbwDir = validateSafeFbwDir(getString(args, 'fbwDir') ?? 'fbw');
        const envPath = path.join(repoRoot, fbwDir, 'repo.envelope.fbw');
        const mapPath = path.join(repoRoot, fbwDir, 'repo.map.fbw');
        let locks: string[] = [];
        if (fs.existsSync(envPath)) {
          const parsedEnv = loadProgramFile(envPath, { repoRoot });
          locks = (parsedEnv.envelopes[0]?.locks ?? []).map(normalizePosix).filter(Boolean);
        }
        const compiledMap = fs.existsSync(mapPath) ? loadMapFromFile(mapPath, repoRoot) : null;
        const res = installGitHooks(
          {
            repoRoot,
            force: getBool(args, 'force', false),
            syncGitAttributes: getBool(args, 'syncGitAttributes', false),
            fbwDir,
          },
          compiledMap,
          locks
        );
        return { text: JSON.stringify(res, null, 2) };
      }
      throw new FbwError('E_CLI', `Unknown action "${action}" (expected install|status|uninstall)`);
    }

    if (name === 'fbw_verify_commit') {
      const repoRoot = path.resolve(getString(args, 'repoRoot') ?? process.cwd());
      const range = getString(args, 'range') ?? 'HEAD';
      const envArg = getString(args, 'envelopePath');
      const mapArg = getString(args, 'mapPath');
      const envFile = envArg ? path.resolve(repoRoot, envArg) : path.join(repoRoot, 'fbw', 'repo.envelope.fbw');
      const mapFile = mapArg ? path.resolve(repoRoot, mapArg) : path.join(repoRoot, 'fbw', 'repo.map.fbw');
      if (envArg !== undefined && !fs.existsSync(envFile)) {
        throw new FbwError('E_CLI', `Explicit envelopePath not found: ${envFile}`);
      }
      if (mapArg !== undefined && !fs.existsSync(mapFile)) {
        throw new FbwError('E_CLI', `Explicit mapPath not found: ${mapFile}`);
      }
      let locks: string[] = [];
      let measureLoc: number | null = null;
      if (fs.existsSync(envFile)) {
        const parsedEnv = loadProgramFile(envFile, { repoRoot });
        const env0 = parsedEnv.envelopes[0];
        if (env0) {
          locks = (env0.locks ?? []).map(normalizePosix).filter(Boolean);
          measureLoc = env0.measureLoc ?? null;
        }
      }
      const compiledMap = fs.existsSync(mapFile) ? loadMapFromFile(mapFile, repoRoot) : null;
      const res = verifyCommitRange(repoRoot, range, {
        locks,
        measureLoc,
        compiledMap,
        requireProof: getBool(args, 'requireProof', false),
        allowOverride: getBool(args, 'allowOverride', false),
      });
      return { text: JSON.stringify(res, null, 2), isError: !res.ok };
    }

    if (name === 'fbw_map_check') {
      const mapPath = getString(args, 'mapPath');
      if (!mapPath) throw new FbwError('E_CLI', 'Missing required argument "mapPath"');
      const repoRoot = path.resolve(getString(args, 'repoRoot') ?? process.cwd());
      const strict = getBool(args, 'strict', true);
      const compiled = loadMapFromFile(mapPath, repoRoot);
      const grounding = groundMapToRepo(compiled, repoRoot, { strict });
      return {
        text: JSON.stringify(
          {
            ok: grounding.ok,
            map: compiled.name,
            mapHash: compiled.mapHash,
            zones: compiled.zones.length,
            beacons: compiled.beacons.length,
            grounding,
          },
          null,
          2
        ),
        isError: !grounding.ok,
      };
    }

    if (name === 'fbw_map_sync') {
      const mapPath = getString(args, 'mapPath');
      if (!mapPath) throw new FbwError('E_CLI', 'Missing required argument "mapPath"');
      const repoRoot = path.resolve(getString(args, 'repoRoot') ?? process.cwd());
      const compiled = loadMapFromFile(mapPath, repoRoot);
      const report = computeMapSyncReport(compiled, repoRoot);
      return { text: JSON.stringify(report, null, 2) };
    }

    if (name === 'fbw_prove') {
      const flightPath = getString(args, 'flightPath');
      if (!flightPath) throw new FbwError('E_CLI', 'Missing required argument "flightPath"');
      const repoRoot = path.resolve(getString(args, 'repoRoot') ?? process.cwd());
      const absFlight = path.resolve(repoRoot, flightPath);
      const envArg = getString(args, 'envelopePath');
      const mapArg = getString(args, 'mapPath');
      const strictMap = getBool(args, 'strictMap', true);
      const ir = compileFlightFile(absFlight, {
        repoRoot,
        envelopePath: envArg ? path.resolve(repoRoot, envArg) : null,
        mapPath: mapArg ? path.resolve(repoRoot, mapArg) : null,
        prove: true,
        allowRefuted: true,
        strictMap,
      });
      const compiledMap = mapArg
        ? loadMapFromFile(mapArg, repoRoot, ir.destination?.mapName ?? ir.map?.name ?? null)
        : (ir.map ?? null);
      const proof = proveFlight(ir, compiledMap, { repoRoot: compiledMap ? repoRoot : null, strictMap });
      const exported: Record<string, string> = {};
      const tlaDir = getString(args, 'tlaDir');
      if (tlaDir) {
        const tla = exportTlaPlus(ir, compiledMap, proof, { repoRoot: compiledMap ? repoRoot : null, strictMap });
        const absTla = path.resolve(repoRoot, tlaDir);
        fs.mkdirSync(absTla, { recursive: true });
        fs.writeFileSync(path.join(absTla, `${tla.moduleName}.tla`), tla.tla, 'utf8');
        fs.writeFileSync(path.join(absTla, `${tla.moduleName}.cfg`), tla.cfg, 'utf8');
        exported['tla'] = path.join(absTla, `${tla.moduleName}.tla`);
        exported['cfg'] = path.join(absTla, `${tla.moduleName}.cfg`);
      }
      const smtOut = getString(args, 'smtOut');
      if (smtOut) {
        const smt = exportSmtLib2(ir, compiledMap, proof, { repoRoot: compiledMap ? repoRoot : null, strictMap });
        const absSmt = path.resolve(repoRoot, smtOut);
        fs.mkdirSync(path.dirname(absSmt), { recursive: true });
        fs.writeFileSync(absSmt, smt, 'utf8');
        exported['smt'] = absSmt;
      }
      return {
        text: JSON.stringify({ ...proof, ...(Object.keys(exported).length > 0 ? { exported } : {}) }, null, 2),
        isError: proof.status !== 'PROVEN',
      };
    }

    if (name === 'fbw_airspace_prove') {
      const airspacePath = getString(args, 'airspacePath');
      if (!airspacePath) throw new FbwError('E_CLI', 'Missing required argument "airspacePath"');
      const absAirspace = path.resolve(airspacePath);
      const ir = compileAirspaceFile(absAirspace);
      const proof = proveAirspace(ir);
      const exported: Record<string, string> = {};
      const tlaDir = getString(args, 'tlaDir');
      if (tlaDir) {
        const tla = exportAirspaceTlaPlus(ir, proof);
        const absTla = path.resolve(tlaDir);
        fs.mkdirSync(absTla, { recursive: true });
        fs.writeFileSync(path.join(absTla, `${tla.moduleName}.tla`), tla.tla, 'utf8');
        fs.writeFileSync(path.join(absTla, `${tla.moduleName}.cfg`), tla.cfg, 'utf8');
        exported['tla'] = path.join(absTla, `${tla.moduleName}.tla`);
        exported['cfg'] = path.join(absTla, `${tla.moduleName}.cfg`);
      }
      const smtOut = getString(args, 'smtOut');
      if (smtOut) {
        const smt = exportAirspaceSmtLib2(ir, proof);
        const absSmt = path.resolve(smtOut);
        fs.mkdirSync(path.dirname(absSmt), { recursive: true });
        fs.writeFileSync(absSmt, smt, 'utf8');
        exported['smt'] = absSmt;
      }
      return {
        text: JSON.stringify({ ...proof, ...(Object.keys(exported).length > 0 ? { exported } : {}) }, null, 2),
        isError: proof.status !== 'PROVEN',
      };
    }

    if (name === 'fbw_airspace_run') {
      const airspacePath = getString(args, 'airspacePath');
      if (!airspacePath) throw new FbwError('E_CLI', 'Missing required argument "airspacePath"');
      const airspaceRootArg = getString(args, 'airspaceRoot');
      const resolvedRoot = airspaceRootArg ? path.resolve(airspaceRootArg) : null;
      const absAirspace = resolvedRoot ? path.resolve(resolvedRoot, airspacePath) : path.resolve(airspacePath);
      const ir = compileAirspaceFile(absAirspace);
      const adapterRaw = getString(args, 'adapter') ?? 'dry-run';
      if (adapterRaw !== 'dry-run' && adapterRaw !== 'shell') {
        throw new FbwError('E_CLI', `Invalid adapter "${adapterRaw}" (expected "dry-run" or "shell")`);
      }
      const res = await runAirspaceMission(ir, {
        airspaceRoot: resolvedRoot ?? path.dirname(absAirspace),
        adapter: adapterRaw,
        applyToRepo: getBool(args, 'applyToRepo', false),
        strictMap: getBool(args, 'strictMap', true),
        requireProof: getBool(args, 'requireProof', true),
        noSoak: getBool(args, 'noSoak', true),
      });
      return {
        text: JSON.stringify(res, null, 2),
        isError: res.status !== 'LANDED',
      };
    }

    if (name === 'fbw_tower_status') {
      const repoRoot = path.resolve(getString(args, 'repoRoot') ?? process.cwd());
      const remote = getString(args, 'remote');
      const tower = remote
        ? new ControlTower(repoRoot, new GitRemoteCasTowerStore(repoRoot, { remote }))
        : new ControlTower(repoRoot);
      return { text: JSON.stringify(tower.getStatus(), null, 2) };
    }

    if (name === 'fbw_tower_notam') {
      const message = getString(args, 'message');
      if (!message) throw new FbwError('E_CLI', 'Missing required argument "message"');
      const repoRoot = path.resolve(getString(args, 'repoRoot') ?? process.cwd());
      const rawKind = getString(args, 'kind') ?? 'ADVISORY';
      if (rawKind !== 'ADVISORY' && rawKind !== 'VFR_TRAFFIC' && rawKind !== 'FREEZE' && rawKind !== 'LANDED') {
        throw new FbwError('E_CLI', `Invalid NOTAM kind "${rawKind}"`);
      }
      const kind: TowerNotamKind = rawKind;
      const zones = Array.isArray(args['zones'])
        ? args['zones'].filter((z): z is string => typeof z === 'string' && z.trim().length > 0)
        : [];
      const remote = getString(args, 'remote');
      const tower = remote
        ? new ControlTower(repoRoot, new GitRemoteCasTowerStore(repoRoot, { remote }))
        : new ControlTower(repoRoot);
      const notam = tower.postNotam({
        kind,
        flightId: null,
        headSha: null,
        zones,
        summary: message,
      });
      return { text: JSON.stringify(notam, null, 2) };
    }

    if (name === 'fbw_tower_release') {
      const targetId = getString(args, 'targetId');
      if (!targetId) throw new FbwError('E_CLI', 'Missing required argument "targetId"');
      const repoRoot = path.resolve(getString(args, 'repoRoot') ?? process.cwd());
      const rawOutcome = getString(args, 'outcome') ?? 'RELEASED';
      if (rawOutcome !== 'RELEASED' && rawOutcome !== 'LANDED' && rawOutcome !== 'ABORTED') {
        throw new FbwError('E_CLI', `Invalid outcome "${rawOutcome}" (expected RELEASED|LANDED|ABORTED)`);
      }
      const remote = getString(args, 'remote');
      const tower = remote
        ? new ControlTower(repoRoot, new GitRemoteCasTowerStore(repoRoot, { remote }))
        : new ControlTower(repoRoot);
      const released = tower.releaseClearance(targetId, rawOutcome, null, []);
      return {
        text: JSON.stringify({ ok: Boolean(released), released }, null, 2),
        isError: !released,
      };
    }

    if (name === 'fbw_run') {
      const flightPath = getString(args, 'flightPath');
      if (!flightPath) throw new FbwError('E_CLI', 'Missing required argument "flightPath"');
      const repoRoot = path.resolve(getString(args, 'repoRoot') ?? process.cwd());
      const absFlight = path.resolve(repoRoot, flightPath);
      const envArg = getString(args, 'envelopePath');
      const mapArg = getString(args, 'mapPath');
      const strictMap = getBool(args, 'strictMap', true);
      const requireProof = getBool(args, 'requireProof', true);
      const adapterRaw = getString(args, 'adapter') ?? 'dry-run';
      if (adapterRaw !== 'dry-run' && adapterRaw !== 'shell') {
        throw new FbwError('E_CLI', `Invalid adapter "${adapterRaw}" (expected "dry-run" or "shell")`);
      }
      const ir = compileFlightFile(absFlight, {
        repoRoot,
        envelopePath: envArg ? path.resolve(repoRoot, envArg) : null,
        mapPath: mapArg ? path.resolve(repoRoot, mapArg) : null,
        prove: requireProof,
        strictMap,
      });
      const compiledMap = mapArg
        ? loadMapFromFile(mapArg, repoRoot, ir.destination?.mapName ?? ir.map?.name ?? null)
        : (ir.map ?? null);
      const maxGoArounds =
        typeof args['maxGoArounds'] === 'number' && Number.isInteger(args['maxGoArounds']) && args['maxGoArounds'] >= 0
          ? args['maxGoArounds']
          : 2;
      const result = await runFlight(ir, {
        repoRoot,
        compiledMap,
        strictMap,
        requireProof,
        adapter: adapterRaw,
        applyToRepo: getBool(args, 'applyToRepo', false),
        noSoak: getBool(args, 'noSoak', true),
        tower: getBool(args, 'tower', true) ? 'local' : null,
        towerRemote: getString(args, 'towerRemote') ?? null,
        gitNotes: getBool(args, 'gitNotes', true),
        maxGoArounds,
      });
      return {
        text: JSON.stringify({ status: result.status, logPath: result.logPath, trace: renderTrace(result.events), result }, null, 2),
        isError: result.status !== 'LANDED',
      };
    }

    if (name === 'fbw_trace') {
      const logPath = getString(args, 'logPath');
      if (!logPath) throw new FbwError('E_CLI', 'Missing required argument "logPath"');
      const events = readFlightLog(path.resolve(logPath));
      return { text: renderTrace(events) };
    }

    return { text: `Unknown MCP tool "${name}"`, isError: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { text: message, isError: true };
  }
}

/**
 * Pure JSON-RPC 2.0 dispatcher for Fly-by-Wire MCP requests (returns `null` for notifications).
 */
export async function handleMcpRequest(req: McpJsonRpcRequest): Promise<McpJsonRpcResponse | null> {
  const isNotification = req.id === undefined;
  const id = req.id ?? null;

  if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
    return null;
  }
  if (req.method === 'initialize') {
    const clientVersion =
      req.params && typeof req.params['protocolVersion'] === 'string'
        ? req.params['protocolVersion']
        : DEFAULT_PROTOCOL_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: clientVersion,
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER_NAME, version: FBW_VERSION },
      },
    };
  }
  if (req.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  if (req.method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: FBW_MCP_TOOLS } };
  }
  if (req.method === 'tools/call') {
    const toolName = req.params && typeof req.params['name'] === 'string' ? req.params['name'] : '';
    const toolArgs = req.params ? req.params['arguments'] : {};
    if (!toolName) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing params.name in tools/call' } };
    }
    const out = await executeMcpTool(toolName, toolArgs);
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: out.text }],
        ...(out.isError ? { isError: true } : {}),
      },
    };
  }
  if (isNotification) return null;
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

/**
 * Start the zero-dependency Fly-by-Wire MCP stdio server (`fbw mcp`).
 * Supports both newline-delimited JSON-RPC (MCP standard) and `Content-Length:` framing.
 */
export async function startMcpStdioServer(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout
): Promise<void> {
  let framing: 'ndjson' | 'content-length' = 'ndjson';
  let buffer = Buffer.alloc(0);

  const writeResponse = (resp: McpJsonRpcResponse): void => {
    const payload = JSON.stringify(resp);
    if (framing === 'content-length') {
      const byteLen = Buffer.byteLength(payload, 'utf8');
      output.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`);
    } else {
      output.write(`${payload}\n`);
    }
  };

  const dispatchPayload = async (rawJson: string): Promise<void> => {
    const trimmed = rawJson.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (!isRecord(parsed) || typeof parsed['method'] !== 'string') {
      writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } });
      return;
    }
    const resp = await handleMcpRequest(parsed as unknown as McpJsonRpcRequest);
    if (resp !== null) writeResponse(resp);
  };

  let chain: Promise<void> = Promise.resolve();

  const drainBuffer = (): void => {
    while (buffer.length > 0) {
      // Skip leading whitespace in ndjson mode
      const headerProbe = buffer.subarray(0, Math.min(buffer.length, 32)).toString('utf8');
      if (/^Content-Length:/i.test(headerProbe)) {
        framing = 'content-length';
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerText = buffer.subarray(0, sepIdx).toString('utf8');
        const m = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const len = Number(m[1]);
        const bodyStart = sepIdx + 4;
        if (buffer.length < bodyStart + len) return;
        const body = buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
        buffer = buffer.subarray(bodyStart + len);
        chain = chain.then(() => dispatchPayload(body));
        continue;
      }

      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString('utf8');
      buffer = buffer.subarray(nlIdx + 1);
      if (line.trim().length > 0) {
        chain = chain.then(() => dispatchPayload(line));
      }
    }
  };

  await new Promise<void>((resolve) => {
    input.on('data', (chunk: Buffer | string) => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      buffer = Buffer.concat([buffer, b]);
      drainBuffer();
    });
    input.on('end', () => {
      if (buffer.toString('utf8').trim().length > 0) {
        const rest = buffer.toString('utf8');
        buffer = Buffer.alloc(0);
        chain = chain.then(() => dispatchPayload(rest));
      }
      chain.finally(() => resolve());
    });
    input.on('error', () => {
      chain.finally(() => resolve());
    });
  });
}
